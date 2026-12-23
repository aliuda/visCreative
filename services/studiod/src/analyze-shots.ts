import { copyFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { analyzeShots as detectShots, detectFfmpegVersion, extractShotKeyframes, makeTempDir, type ToolSpawner } from '@vis/assets'
import { VisError } from '@vis/domain'
import { SHOT_LIMITS, SHOT_REFERENCE, ShotAnalysis, shotFlags } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'
import { artifactKey, type InspectCache } from './inspect-cache'
import type { EvidenceResult } from './media-evidence'
import { MediaScheduler } from './media-tasks'
import { MAX_FLIGHT_WAIT_MS, type OwnedFlights } from './owned-flights'
import { readShotAnalysis, saveShotAnalysis } from './shot-analysis-store'
import { readShotLabels } from './shot-labels'

// RFC 0058 2.2 video.shots. A source is always analyzed whole and kept in the database, so a range or a page never
// starts another decode. Keyframes are extracted per page, only for Agents, into the project's one inspection cache.

const KEYFRAME_MAX_SIDE = 960
// Includes queue time, as for timeline.inspect
const FLIGHT_TIMEOUT_MS = 30 * 60_000
const RETRY_AFTER_MS = 5000

/** One decode of a source at a time across studiod, apart from the preview, export and scrub slots */
const decodes = new MediaScheduler(1)

/** What shot detection needs beyond the shared evidence context */
export type ShotTools = {
  /** The project's only inspection cache: it accounts its size in memory, so a second instance would break its limits */
  cache: InspectCache
  /** Asks the file for a duration the asset version does not record */
  probe?: (path: string, mime: string, signal: AbortSignal) => Promise<{ durationMs?: number | undefined }>
  ffmpegPath?: string
  spawn?: ToolSpawner
}

export type ShotsRequest = {
  /** The authorized video file */
  source: { path: string; mime: string; durationMs?: number }
  assetVersionId: string
  range?: { startMs: number; endMs: number }
  cursor?: string
  /** Local image paths are for Agents; callers must not set this for the UI */
  keyframes?: boolean
  owner: string
  waitMs: number
  signal?: AbortSignal
}

/** Run task in the decode slot. An abort leaves the queue at once, so closing one project never waits for another's decode. */
async function inDecodeSlot<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const owner = {}
  const leave = () => decodes.remove(owner)
  signal.addEventListener('abort', leave, { once: true })
  let outcome: { value: T } | { error: unknown } | undefined
  try {
    await decodes.enqueue(owner, async () => {
      if (signal.aborted) return
      try { outcome = { value: await task() } } catch (error) { outcome = { error } }
    })
  } finally {
    signal.removeEventListener('abort', leave)
  }
  if (!outcome) throw signal.reason
  if ('error' in outcome) throw outcome.error
  return outcome.value
}

// Named by timecode, like inspection frames; colons are not valid in Windows file names
const keyframeFile = (ms: number) => `shot-${new Date(ms).toISOString().slice(11, 23).replaceAll(':', '-')}.jpg`
const keyframeKey = (assetVersionId: string, atMs: number) => artifactKey('shot-keyframe', assetVersionId, atMs, KEYFRAME_MAX_SIDE)

export function createShotAnalyzer(ctx: { db: SpaceDb; flights: OwnedFlights; tools: ShotTools }) {
  const { db, flights, tools } = ctx
  const run = { ...(tools.ffmpegPath ? { ffmpegPath: tools.ffmpegPath } : {}), ...(tools.spawn ? { spawn: tools.spawn } : {}) }
  let ffmpegChecked: Promise<void> | undefined

  async function analysisOf({ source, assetVersionId }: ShotsRequest, signal: AbortSignal): Promise<ShotAnalysis> {
    return inDecodeSlot(signal, async () => {
      // An earlier flight can have stored the row while this one queued
      const stored = readShotAnalysis(db, assetVersionId)
      if (stored) return stored
      const durationMs = source.durationMs ?? (await tools.probe?.(source.path, source.mime, signal))?.durationMs
      if (!durationMs) throw VisError.of('invalid_params', 'media.duration_unknown', {}, 'The source duration is unknown')
      const analysis = ShotAnalysis.parse(await detectShots(source.path, { durationMs, signal, timeoutMs: FLIGHT_TIMEOUT_MS, ...run }))
      signal.throwIfAborted()
      saveShotAnalysis(db, assetVersionId, analysis)
      return analysis
    })
  }

  async function keyframesOf({ source, assetVersionId }: ShotsRequest, atMs: readonly number[], signal: AbortSignal): Promise<ReadonlyMap<number, string>> {
    // A changed FFmpeg empties the cache, so this must come before the first lookup
    ffmpegChecked ??= detectFfmpegVersion(tools.ffmpegPath ?? 'ffmpeg', tools.spawn).then(version => tools.cache.useFfmpeg(version ?? 'unknown')).catch(error => {
      ffmpegChecked = undefined
      throw error
    })
    await ffmpegChecked
    const paths = new Map<number, string>()
    const lookup = async () => {
      for (const ms of atMs) {
        if (paths.has(ms)) continue
        const hit = await tools.cache.lookup(keyframeKey(assetVersionId, ms))
        if (hit) paths.set(ms, join(hit.dir, hit.meta.files[0]!))
      }
      return atMs.filter(ms => !paths.has(ms))
    }
    if (!(await lookup()).length) return paths
    return inDecodeSlot(signal, async () => {
      const missing = await lookup()
      if (!missing.length) return paths
      const dir = await makeTempDir('vis-shot-keyframes-')
      try {
        const files = await extractShotKeyframes(source.path, missing, { dir, maxSize: KEYFRAME_MAX_SIDE, signal, timeoutMs: FLIGHT_TIMEOUT_MS, ...run })
        for (const [i, ms] of missing.entries()) {
          signal.throwIfAborted()
          const file = files[i]
          if (!file) throw VisError.of('unavailable', 'media.inspect_failed', {}, 'A shot keyframe was not extracted')
          const entry = await tools.cache.publish(keyframeKey(assetVersionId, ms), async target => {
            const name = keyframeFile(ms)
            await copyFile(join(dir, file), join(target, name))
            return { files: [name] }
          })
          paths.set(ms, join(entry.dir, entry.meta.files[0]!))
        }
        return paths
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })
  }

  return async function analyzeShots(request: ShotsRequest): Promise<EvidenceResult> {
    const { assetVersionId, range, cursor, owner, waitMs, signal } = request
    signal?.throwIfAborted()
    let index = 0
    if (cursor !== undefined) {
      index = Number(cursor.slice(assetVersionId.length + 1))
      if (!Number.isSafeInteger(index) || index < 0 || cursor !== `${assetVersionId}.${index}`) {
        throw VisError.of('invalid_params', 'media.cursor_stale', {}, 'Restart shot analysis without a cursor')
      }
    }
    // Detection and keyframes are two flights that share one wait, which keeps the call under the client deadline
    const deadline = performance.now() + Math.min(waitMs, MAX_FLIGHT_WAIT_MS)
    const opts = () => ({ waitMs: Math.max(0, deadline - performance.now()), timeoutMs: FLIGHT_TIMEOUT_MS, ...(signal ? { signal } : {}) })
    const common = { operation: 'video.shots', assetVersionId } as const
    const pending = { ...common, status: 'pending', retryAfterMs: RETRY_AFTER_MS } as const

    let analysis = readShotAnalysis(db, assetVersionId)
    if (!analysis) {
      const flight = await flights.run(`shots:${assetVersionId}`, owner, flightSignal => analysisOf(request, flightSignal), opts())
      if (flight.status === 'pending') return pending
      analysis = flight.value
    }
    const selected = range ? analysis.shots.filter(shot => shot.startMs < range.endMs && shot.endMs > range.startMs) : analysis.shots
    const end = index + SHOT_LIMITS.page
    const page = selected.slice(index, end)

    let keyframes: ReadonlyMap<number, string> | undefined
    if (request.keyframes && page.length) {
      const atMs = [...new Set(page.map(shot => shot.keyframeMs))]
      const flight = await flights.run(`shot-keyframes:${artifactKey(assetVersionId, atMs)}`, owner, flightSignal => keyframesOf(request, atMs, flightSignal), opts())
      if (flight.status === 'pending') return pending
      keyframes = flight.value
    }
    // Read last, so labels written while this call waited are included
    const labels = readShotLabels(db, assetVersionId).filter(label => page.some(shot => label.startMs < shot.endMs && label.endMs > shot.startMs))
    return {
      ...common, status: 'ready', durationMs: analysis.durationMs, truncated: analysis.truncated,
      reference: { ...SHOT_REFERENCE }, unavailable: analysis.unavailable,
      shots: page.map(shot => {
        const keyframePath = keyframes?.get(shot.keyframeMs)
        return { ...shot, flags: shotFlags(shot), ...(keyframePath ? { keyframePath } : {}) }
      }),
      labels,
      ...(end < selected.length ? { nextCursor: `${assetVersionId}.${end}` } : {}),
    }
  }
}
