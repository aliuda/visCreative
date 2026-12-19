import { copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { composeTimelineSheet, makeTempDir, renderTimelineFrames } from '@vis/assets'
import { VisError } from '@vis/domain'
import { builtinFontPath } from './fonts'
import { artifactKey, type CachedArtifact } from './inspect-cache'
import type { InspectRun } from './timeline-inspect'

const FRAME_TIMEOUT = 5 * 60_000
const SHEET_TIMEOUT = 10 * 60_000

/** One rendered composite frame: its real index (the last emitted one for a nominal index past the end) */
export type FrameArtifact = { frameIndex: number; frameStartMs: number; path: string; width: number; height: number }

export type SheetArtifact = {
  path: string
  width: number
  height: number
  columns: number
  rows: number
  /** Row-major, one per requested tile, repeats kept */
  tiles: { frameIndex: number; frameStartMs: number; label: string }[]
}

type FrameMeta = Omit<FrameArtifact, 'path'> & { files: string[]; fps: number }
type SheetMeta = Omit<SheetArtifact, 'path'> & { files: string[] }

const frameKey = (run: InspectRun, index: number) => artifactKey(run.prep.keyBase, 'frame', index)
const tailKey = (run: InspectRun) => artifactKey(run.prep.keyBase, 'tail')
const frameTime = (index: number, fps: number) => Math.round(index * 1000 / fps)
const timecode = (ms: number) => new Date(ms).toISOString().slice(11, 23)
// Named by timecode, since the name is what the author sees on a viewed tile and gets in the library after an import.
// Colons become dashes so the name is valid on Windows.
const frameFile = (ms: number) => `frame-${timecode(ms).replaceAll(':', '-')}.jpg`
const sheetFile = (tiles: readonly { label: string }[]) => `sheet-${tiles[0]!.label.replaceAll(':', '-')}-to-${tiles.at(-1)!.label.replaceAll(':', '-')}.jpg`

function frameArtifact({ dir, meta }: CachedArtifact<FrameMeta>): FrameArtifact {
  const { frameIndex, frameStartMs, width, height } = meta
  // The recorded file, so entries cached under the earlier fixed name still answer
  return { frameIndex, frameStartMs, width, height, path: join(dir, meta.files[0]!) }
}

// Only a run that ended before the requested index proves the last frame. Remember that index separately so a
// repeat can find the real frame's one JPEG. It must still pass the normal payload check, even with a known tail.
async function lastIndex(run: InspectRun) {
  run.signal.throwIfAborted()
  const tail = await run.cache.lookup<{ files: string[]; lastEmitted: number }>(tailKey(run))
  return tail?.meta.lastEmitted ?? Infinity
}

async function cachedFrames(run: InspectRun, nominalIndices: readonly number[]) {
  const last = await lastIndex(run)
  const found = new Map<number, FrameArtifact>()
  const missing: number[] = []
  for (const nominal of nominalIndices) {
    const hit = await run.cache.lookup<FrameMeta>(frameKey(run, Math.min(nominal, last)))
    if (hit) found.set(nominal, frameArtifact(hit))
    else missing.push(nominal)
  }
  return { found, missing }
}

async function framesFor(run: InspectRun, nominalIndices: readonly number[], timeoutMs: number) {
  const cached = await cachedFrames(run, nominalIndices)
  if (!cached.missing.length) return cached.found
  return run.limit(async () => {
    const { found, missing } = await cachedFrames(run, nominalIndices)
    if (!missing.length) return found
    const { prep, cache, signal } = run
    const outDir = await makeTempDir('vis-inspect-frames-')
    try {
      const { fps, width, height, emitted, lastEmitted } = await renderTimelineFrames(prep.doc, prep.sources, {
        nominalIndices: missing, maxSide: 960, outDir, fonts: prep.fonts, signal, timeoutMs,
        ffmpegPath: prep.ffmpegPath, ...(prep.spawn ? { spawn: prep.spawn } : {}), onProgress: run.progress,
      })
      // The tail window may include a second of unrequested frames. Only admit what a caller needs.
      for (const nominal of missing) {
        signal.throwIfAborted()
        const frameIndex = Math.min(nominal, lastEmitted)
        const file = emitted.get(frameIndex)
        if (!file) throw VisError.of('unavailable', 'media.inspect_failed', {}, 'The timeline did not emit a requested frame')
        const frame = found.get(frameIndex) ?? frameArtifact(await cache.publish<FrameMeta>(frameKey(run, frameIndex), async dir => {
          const frameStartMs = frameTime(frameIndex, fps)
          const name = frameFile(frameStartMs)
          await copyFile(file, join(dir, name))
          return { files: [name], frameIndex, frameStartMs, width, height, fps }
        }))
        found.set(nominal, frame)
      }
      if (lastEmitted < missing.at(-1)!) await cache.publish(tailKey(run), async () => ({ files: [], lastEmitted }))
      return found
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })
}

/** Resolve each nominal composite frame index (unique, ascending) to its frame artifact. */
export async function inspectFrames(run: InspectRun, nominalIndices: readonly number[]): Promise<ReadonlyMap<number, FrameArtifact>> {
  return framesFor(run, nominalIndices, FRAME_TIMEOUT)
}

function sheetLayout(run: InspectRun, indices: readonly number[]) {
  const columns = Math.min(6, Math.ceil(Math.sqrt(indices.length)))
  const rows = Math.ceil(indices.length / columns)
  const tiles = indices.map(frameIndex => {
    const frameStartMs = frameTime(frameIndex, run.prep.picture!.fps)
    return { frameIndex, frameStartMs, label: timecode(frameStartMs) }
  })
  const key = artifactKey(run.prep.keyBase, 'sheet-with-timecode-strip', indices, tiles.map(tile => tile.label), columns)
  return { key, columns, rows, tiles }
}

function sheetArtifact({ dir, meta }: CachedArtifact<SheetMeta>): SheetArtifact {
  const { width, height, columns, rows, tiles } = meta
  return { path: join(dir, meta.files[0]!), width, height, columns, rows, tiles }
}

/** Compose one sheet from the tiles' nominal composite frame indices, row-major, repeats allowed. */
export async function inspectSheet(run: InspectRun, nominalIndices: readonly number[]): Promise<SheetArtifact> {
  const { cache, prep, signal } = run
  const last = await lastIndex(run)
  const known = sheetLayout(run, nominalIndices.map(index => Math.min(index, last)))
  const hit = await cache.lookup<SheetMeta>(known.key)
  if (hit) return sheetArtifact(hit)

  // Resolve frames outside the composition slot: a frame miss needs that same single render slot.
  const unique = [...new Set(nominalIndices)].sort((a, b) => a - b)
  const frames = await framesFor({ ...run, progress: value => run.progress(value * 0.9) }, unique, SHEET_TIMEOUT)
  const ordered = nominalIndices.map(index => frames.get(index)!)
  const { key, columns, rows, tiles } = sheetLayout(run, ordered.map(frame => frame.frameIndex))
  return run.limit(async () => {
    signal.throwIfAborted()
    const cached = await cache.lookup<SheetMeta>(key)
    if (cached) return sheetArtifact(cached)
    const entry = await cache.publish<SheetMeta>(key, async dir => {
      const inputs = ordered.map(({ path }, i) => ({ file: path, label: tiles[i]!.label }))
      const size = await composeTimelineSheet(inputs, {
        columns, tileMaxSide: 320, uiFontPath: builtinFontPath('noto-sans-sc'), out: join(dir, sheetFile(tiles)),
        signal, timeoutMs: SHEET_TIMEOUT, ffmpegPath: prep.ffmpegPath, ...(prep.spawn ? { spawn: prep.spawn } : {}),
      })
      return { files: [sheetFile(tiles)], ...size, columns, rows, tiles }
    })
    run.progress(1)
    return sheetArtifact(entry)
  })
}
