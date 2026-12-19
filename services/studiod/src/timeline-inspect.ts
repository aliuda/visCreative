import { statSync } from 'node:fs'
import { detectFfmpegVersion, planTimelineInspect, prepareTimelineRender, probeTimelineSource, type AssetStore, type CaptionFonts, type ProbedStreams, type TimelineMixOverview, type TimelineSource, type ToolSpawner } from '@vis/assets'
import { validateTimelineRequest } from '@vis/canvas-core'
import { VisError } from '@vis/domain'
import { resolveTimelineInputs } from '@vis/hosting'
import { TEXT_PRESETS, TimelineDoc, timelineDurationMs, visibleTextTracks, type MethodParams, type MethodResult } from '@vis/protocol'
import { and, eq, fingerprint, isNull, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { builtinFontPath } from './fonts'
import { artifactKey, type InspectCache } from './inspect-cache'
import { inspectMix, type MixRequest } from './inspect-mix'
import { inspectFrames, inspectSheet, type FrameArtifact, type SheetArtifact } from './inspect-picture'
import { MediaScheduler, createMediaLimiter } from './media-tasks'
import { snapshotRow } from './timeline-snapshots'
import type { FlightProgress, OwnedFlights } from './owned-flights'

// RFC 0058 1.1 timeline.inspect. Everything known without I/O is captured at call time (the document, its pinned blob
// hashes, the flight key); files, probes, validation and rendering run inside the flight under its signal. Each caller
// assembles its own answer from the flight's artifacts, so callers sharing a flight keep their own order and duplicates.

type Params = MethodParams<'timeline.inspect'>
type Result = MethodResult<'timeline.inspect'>
type Source = { nodeId: string; slotId: string; revision: number } | { snapshotId: string } | { candidate: true }

const FRAME_MAX_SIDE = 960
const DEFAULT_WAIT_MS = 20_000
// Includes queue time. Each runner applies its own deadline once it holds the render slot.
const TIMEOUT_MS = 30 * 60_000
const RETRY_AFTER_MS = { frames: 2000, sheet: 2000, audio: 5000 } as const
const PROBE_MEMO = 256

/** What a runner gets: the prepared document and the per-space services it renders with */
export type InspectPrep = {
  doc: TimelineDoc
  docHash: string
  /** Leading part of every artifact key of this document and its pinned content */
  keyBase: string
  durationMs: number
  /** Probed sources by asset version, as planTimelineInspect takes them */
  sources: ReadonlyMap<string, TimelineSource & ProbedStreams>
  /** Distinct source files, for stageTimelinePlan's sourcePaths */
  paths: string[]
  fonts: CaptionFonts
  /** Effective output picture (picture modes only) */
  picture?: { fps: number; frameRate: string; width: number; height: number }
  ffmpegPath: string
  ffprobePath?: string
  spawn?: ToolSpawner
}

export type InspectRun = {
  prep: InspectPrep
  cache: InspectCache
  signal: AbortSignal
  progress: FlightProgress
  /** Run one FFmpeg job in this project's render slot (one at a time) */
  limit<T>(task: () => Promise<T>): Promise<T>
}

type FlightValue = { prep: InspectPrep; frames?: ReadonlyMap<number, FrameArtifact>; sheet?: SheetArtifact; mix?: TimelineMixOverview }

export type InspectRunners = {
  frames: typeof inspectFrames
  sheet: typeof inspectSheet
  mix: typeof inspectMix
}

export type TimelineInspectService = {
  inspect(p: Params, caller: { owner: string; signal?: AbortSignal }): Promise<Result>
}

const invalid = (reason: string, message: string) => VisError.of('invalid_params', reason, {}, message)

/** Composite frame shown at T on the sequence clock (the frameTrim rule) */
export const frameAt = (atMs: number, fps: number) => Math.floor(atMs * fps / 1000 + 1e-6)

/** Mix window length: whole half seconds, at least one second, at most 240 windows */
export const mixWindowMs = (lengthMs: number) => Math.max(1000, Math.ceil(lengthMs / 240 / 500) * 500)

/** Sheet instants: midpoints of count equal segments of range */
export function sheetInstants(range: { startMs: number; endMs: number }, count: number) {
  const step = (range.endMs - range.startMs) / count
  return Array.from({ length: count }, (_, i) => Math.floor(range.startMs + (i + 0.5) * step))
}

export function createTimelineInspect(deps: {
  db: SpaceDb
  assets: AssetStore
  flights: OwnedFlights
  cache: InspectCache
  tools?: { ffmpegPath?: string; ffprobePath?: string; spawn?: ToolSpawner }
  runners?: Partial<InspectRunners>
  probe?: typeof probeTimelineSource
}): TimelineInspectService {
  const { db, assets, flights, cache } = deps
  const tools = deps.tools ?? {}
  const runners: InspectRunners = { frames: inspectFrames, sheet: inspectSheet, mix: inspectMix, ...deps.runners }
  const limiter = createMediaLimiter(new MediaScheduler(1), {}, () => false, () => VisError.of('unavailable', 'media.interrupted', {}, 'Local media processing was interrupted'))
  // Blob paths are content addresses, so a probe result stays true for as long as the file exists.
  const probes = new Map<string, ProbedStreams>()
  const probe: typeof probeTimelineSource = async (path, opts) => {
    const known = probes.get(path)
    if (known) {
      probes.delete(path)
      probes.set(path, known)
      return known
    }
    const streams = await (deps.probe ?? probeTimelineSource)(path, opts)
    probes.set(path, streams)
    if (probes.size > PROBE_MEMO) probes.delete(probes.keys().next().value!)
    return streams
  }
  let ffmpegChecked: Promise<void> | undefined
  const ffmpegPath = tools.ffmpegPath ?? 'ffmpeg'

  /** Synchronous: one read of the document and its pins. No file, probe or process. */
  function capture(p: Params) {
    let source: Source
    let raw: unknown
    if (p.doc !== undefined) {
      source = { candidate: true }
      raw = p.doc
    } else if (p.snapshotId !== undefined) {
      source = { snapshotId: p.snapshotId }
      raw = snapshotRow(db, p.snapshotId).row.timelineDoc
    } else {
      const slot = db.select().from(s.slots).where(and(eq(s.slots.id, p.slotId!), eq(s.slots.nodeId, p.nodeId!), isNull(s.slots.deletedAt))).get()
      if (!slot) throw VisError.of('not_found', 'canvas.slot_not_found', { slotId: p.slotId! }, 'The timeline slot does not exist or has been deleted')
      if (slot.contentType !== 'timeline') throw invalid('timeline.slot_required', 'Timeline operations require a timeline slot. See guide "timeline".')
      const revision = p.revision ?? slot.currentRevision
      const row = db.select({ doc: s.slotRevisions.timelineDoc }).from(s.slotRevisions)
        .where(and(eq(s.slotRevisions.slotId, slot.id), eq(s.slotRevisions.revision, revision))).get()
      if (!row?.doc) throw VisError.of('not_found', 'timeline.revision_missing', { revision }, 'The timeline revision does not exist')
      source = { nodeId: slot.nodeId, slotId: slot.id, revision }
      raw = row.doc
    }
    const parsed = TimelineDoc.safeParse(raw)
    if (!parsed.success) throw invalid('timeline.invalid_doc', 'The timeline document is invalid')
    const doc = parsed.data
    const durationMs = timelineDurationMs(doc)
    const range = p.range ?? { startMs: 0, endMs: durationMs }
    if (p.atMs?.some(t => t >= durationMs) || range.endMs > durationMs) throw invalid('timeline.range_outside', 'The requested time lies outside the timeline')
    // Content addresses of everything rendered: equal keys mean equal pixels and samples. A candidate is validated in
    // its flight, so it never shares one with a stored document of the same content.
    const versions = new Set(doc.tracks.flatMap(track => track.clips.map(clip => clip.source.assetVersionId)))
    const fonts = new Set<string>()
    for (const track of visibleTextTracks(doc)) for (const clip of track.clips) {
      const font = clip.style.font ?? { builtin: TEXT_PRESETS[clip.style.preset].font }
      if ('builtin' in font) fonts.add(`builtin:${font.builtin}`)
      else versions.add(font.assetVersionId)
    }
    const pins = [...[...versions].sort().map(id => `${id}:${assets.getVersion(db, id)?.blobHash ?? 'missing'}`), ...[...fonts].sort()]
    const docHash = fingerprint('timeline.doc', doc).slice(0, 16)
    const request = p.mode === 'frames' ? { atMs: [...new Set(p.atMs)].sort((a, b) => a - b) }
      : p.mode === 'sheet' ? { range, count: p.count ?? 12 }
      : { range, windowMs: mixWindowMs(range.endMs - range.startMs), silence: { thresholdDb: p.silence?.thresholdDb ?? -35, minSilenceMs: p.silence?.minSilenceMs ?? 500 } }
    return { source, doc, docHash, durationMs, keyBase: artifactKey(docHash, pins), key: artifactKey('flight', p.mode, 'candidate' in source, docHash, pins, request), request }
  }

  /** Inside the flight: files, validation and probes, under the flight's signal */
  async function prepare(captured: ReturnType<typeof capture>, candidate: boolean, audioOnly: boolean, signal: AbortSignal): Promise<InspectPrep> {
    ffmpegChecked ??= detectFfmpegVersion(ffmpegPath, tools.spawn).then(version => cache.useFfmpeg(version ?? 'unknown')).catch(error => {
      ffmpegChecked = undefined
      throw error
    })
    await ffmpegChecked
    const { doc } = captured
    if (candidate) {
      const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
      const checked = db.transaction(tx => validateTimelineRequest(tx, { doc: doc as unknown as Record<string, unknown> }, {
        blobExists: hash => { try { return isFile(assets.blobPath(hash)) } catch { return false } },
        builtinFontExists: id => isFile(builtinFontPath(id)),
      }))
      if (!checked.valid) throw invalid('timeline.inspect_invalid', 'The candidate does not pass validation; call timeline_validate with this doc for the issues.')
    }
    const { sources, fonts } = await resolveTimelineInputs(db, assets, doc, { audioOnly, signal }, { builtinFontPath })
    const prepared = await prepareTimelineRender(doc, sources, { audioOnly, signal, probe, ffmpegPath, ...(tools.ffprobePath ? { ffprobePath: tools.ffprobePath } : {}), ...(tools.spawn ? { spawn: tools.spawn } : {}) })
    // The same compiler as an export decides the picture and its rate; a doc without picture is refused here.
    const plan = audioOnly ? undefined : planTimelineInspect(doc, prepared.probed, { fonts, sink: { kind: 'frames', frames: [0], maxSide: FRAME_MAX_SIDE } })
    return {
      doc, docHash: captured.docHash, keyBase: captured.keyBase, durationMs: captured.durationMs,
      sources: prepared.probed, paths: prepared.paths, fonts,
      ...(plan ? { picture: { fps: plan.fps!, frameRate: plan.frameRate!, width: plan.width!, height: plan.height! } } : {}),
      ffmpegPath: prepared.ffmpeg,
      ...(tools.ffprobePath ? { ffprobePath: tools.ffprobePath } : {}),
      ...(tools.spawn ? { spawn: tools.spawn } : {}),
    }
  }

  return {
    async inspect(p, caller) {
      const captured = capture(p)
      const { mode } = p
      const flight = await flights.run(captured.key, caller.owner, async (signal, progress): Promise<FlightValue> => {
        const prep = await prepare(captured, 'candidate' in captured.source, mode === 'audio', signal)
        const run: InspectRun = { prep, cache, signal, progress, limit: task => limiter.limit(task) }
        const fps = prep.picture?.fps ?? 0
        if (mode === 'frames') {
          const nominal = [...new Set(p.atMs!.map(t => frameAt(t, fps)))].sort((a, b) => a - b)
          return { prep, frames: await runners.frames(run, nominal) }
        }
        if (mode === 'sheet') {
          const { range, count } = captured.request as { range: { startMs: number; endMs: number }; count: number }
          return { prep, sheet: await runners.sheet(run, sheetInstants(range, count).map(t => frameAt(t, fps))) }
        }
        return { prep, mix: await runners.mix(run, captured.request as MixRequest) }
      }, { waitMs: p.waitMs ?? DEFAULT_WAIT_MS, timeoutMs: TIMEOUT_MS, ...(caller.signal ? { signal: caller.signal } : {}) })
      const { source } = captured
      if (flight.status === 'pending') {
        return { status: 'pending', mode, source, retryAfterMs: RETRY_AFTER_MS[mode], ...(flight.progress !== undefined ? { progress: flight.progress } : {}) }
      }
      const { prep } = flight.value
      const common = { status: 'ready' as const, source, docHash: prep.docHash, durationMs: prep.durationMs }
      if (mode === 'frames') {
        const artifacts = flight.value.frames!
        const frame = (atMs: number): FrameArtifact => {
          const found = artifacts.get(frameAt(atMs, prep.picture!.fps))
          if (!found) throw VisError.of('unavailable', 'media.inspect_failed', {}, 'A requested frame was not rendered')
          return found
        }
        const first = frame(p.atMs![0]!)
        return {
          ...common, mode, fps: prep.picture!.fps, width: first.width, height: first.height,
          frames: p.atMs!.map(atMs => {
            const { frameIndex, frameStartMs, path } = frame(atMs)
            return { atMs, frameIndex, frameStartMs, path }
          }),
        }
      }
      if (mode === 'sheet') {
        const { range, count } = captured.request as { range: { startMs: number; endMs: number }; count: number }
        const sheet = flight.value.sheet!
        const instants = sheetInstants(range, count)
        return {
          ...common, mode, range, path: sheet.path, width: sheet.width, height: sheet.height, columns: sheet.columns, rows: sheet.rows,
          tiles: sheet.tiles.map((tile, i) => ({ atMs: instants[i]!, ...tile })),
        }
      }
      const request = captured.request as MixRequest
      return { ...common, mode, range: request.range, measuredAt: 'mix', windowMs: request.windowMs, ...flight.value.mix! }
    },
  }
}
