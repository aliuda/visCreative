import { readFile, stat } from 'node:fs/promises'
import { captureTool, detectVideoEncoder, type ToolSpawner, readAssFontFamily, renderTimeline, type AssetStore, type MediaRunOptions, type ProcessedMedia, type TimelineSource, type VideoEncoder, type CaptionFonts } from '@vis/assets'
import { VisError } from '@vis/domain'
import { type BuiltinFontId, TEXT_PRESETS, TimelineExportRange, fontKey, isMediaKind, overlayTracks, timelineExportOptions, visibleTextTracks, TimelineDoc } from '@vis/protocol'
import { and, eq, spaceSchema as s, type SpaceTx } from '@vis/storage'

export type TimelineExportTools = {
  builtinFontPath: (id: BuiltinFontId) => string
  spawn?: ToolSpawner
  plan?: 'encode-only'
  ffmpegPath?: string
  ffprobePath?: string
  detectEncoder?: typeof detectVideoEncoder
  render?: typeof renderTimeline
}

const AUDIO_ONLY_ENCODER: VideoEncoder = { name: 'none', args: [], hardware: false }

/** The optional In/Out window stored in a timeline.export task's params (issue #35); absent exports the whole timeline */
export function taskExportRange(params: Record<string, unknown> | null | undefined): TimelineExportRange | undefined {
  if (params?.range === undefined) return undefined
  const parsed = TimelineExportRange.safeParse(params.range)
  if (!parsed.success) throw VisError.of('invalid_params', 'timeline.range_outside', {}, 'The export range is invalid')
  return parsed.data
}

/**
 * Resolve every pinned clip source and caption font of a document to local files in this project's store: the blob
 * must exist and be a media file, fonts must be readable with a family name. Export and inspection share it; an
 * audio-only render draws no captions, so it neither needs nor checks their fonts.
 */
export async function resolveTimelineInputs(tx: SpaceTx, assets: AssetStore, doc: TimelineDoc, opts: { audioOnly?: boolean; signal?: AbortSignal }, tools: Pick<TimelineExportTools, 'builtinFontPath'>): Promise<{ sources: Map<string, TimelineSource>; fonts: CaptionFonts }> {
  const { audioOnly } = opts
  const sources = new Map<string, TimelineSource>()
  for (const clip of doc.tracks.flatMap(track => track.clips)) {
    opts.signal?.throwIfAborted()
    const id = clip.source.assetVersionId
    if (sources.has(id)) continue
    // Asset IDs are project scoped because each project has its own database and blob store.
    const version = assets.getVersion(tx, id)
    const path = version ? await assets.resolveBlob(version.blobHash) : undefined
    if (!version || !path || !(await stat(path).catch(() => undefined))?.isFile()) {
      throw VisError.of('invalid_params', 'timeline.source_missing', { assetVersionId: id }, 'A referenced timeline asset version or blob no longer exists in this project')
    }
    if (!isMediaKind(version.kind)) throw VisError.of('invalid_params', 'timeline.source_kind', { assetVersionId: id, kind: version.kind }, 'Font assets cannot be timeline clip sources')
    sources.set(id, {
      kind: version.kind, path,
      ...(version.durationMs !== null ? { durationMs: version.durationMs } : {}),
      ...(version.width !== null ? { width: version.width } : {}),
      ...(version.height !== null ? { height: version.height } : {}),
    })
  }
  const fonts = new Map<string, { path: string; family: string }>()
  // An audio-only export draws no captions, so it neither needs nor checks their fonts.
  for (const track of audioOnly ? [] : visibleTextTracks(doc)) for (const clip of track.clips) {
    const font = clip.style.font ?? { builtin: TEXT_PRESETS[clip.style.preset].font }
    const key = fontKey(font)
    if (fonts.has(key)) continue
    if ('builtin' in font) {
      const path = tools.builtinFontPath(font.builtin)
      if (!(await stat(path).catch(() => undefined))?.isFile()) throw VisError.of('unavailable', 'media.font_missing', { font: font.builtin }, 'A bundled font is missing; run pnpm fonts:fetch')
      fonts.set(key, { path, family: readAssFontFamily(await readFile(path)) })
    } else {
      const version = assets.getVersion(tx, font.assetVersionId)
      const path = version ? await assets.resolveBlob(version.blobHash) : undefined
      if (version?.kind !== 'font' || !version.fontFamily || !path || !(await stat(path).catch(() => undefined))?.isFile()) {
        throw VisError.of('invalid_params', 'timeline.font_missing', { assetVersionId: font.assetVersionId }, 'The caption font is not available in this project')
      }
      fonts.set(key, { path, family: readAssFontFamily(await readFile(path)) })
    }
  }
  return { sources, fonts }
}

/**
 * Resolve the submitted revision in the project's own database, never the current slot content. The task's params
 * carry the export options and range; a task without them (or a grant's `{ origin }`) exports exactly as before.
 */
export async function exportTimeline(tx: SpaceTx, assets: AssetStore, task: { slotId: string; expectedRevision: number; params?: Record<string, unknown> | null }, opts: MediaRunOptions, tools: TimelineExportTools): Promise<ProcessedMedia> {
  // A task cancelled while queued exits before any disk or encoder work.
  opts.signal?.throwIfAborted()
  const { audioOnly, quality } = timelineExportOptions(task.params)
  const revision = tx.select().from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, task.slotId), eq(s.slotRevisions.revision, task.expectedRevision))).get()
  const parsed = TimelineDoc.safeParse(revision?.timelineDoc)
  if (!parsed.success) throw VisError.of('invalid_params', 'timeline.invalid_doc', {}, 'The submitted timeline revision is invalid')
  const range = taskExportRange(task.params)
  const { sources, fonts } = await resolveTimelineInputs(tx, assets, parsed.data, { audioOnly, ...(opts.signal ? { signal: opts.signal } : {}) }, tools)
  const paths = {
    ...(tools.spawn ? { spawn: tools.spawn, exec: (exe: string, args: string[], options: { timeoutMs: number }) =>
      captureTool('ffmpeg', exe, args, { inputs: [], timeoutMs: options.timeoutMs, maxOutputBytes: 1024 ** 2 }, tools.spawn, opts.signal) } : {}),
    ...(tools.plan ? { plan: tools.plan } : {}),
    ...(tools.ffmpegPath ? { ffmpegPath: tools.ffmpegPath } : {}),
    ...(tools.ffprobePath ? { ffprobePath: tools.ffprobePath } : {}),
  }
  // The encoder probe spawns ffmpeg, so a cancel during font loading stops here rather than after it.
  opts.signal?.throwIfAborted()
  // Audio-only documents never reach the video encoder, so a machine without H.264 can still export them.
  const hasVideo = !audioOnly && (parsed.data.tracks.some(track => track.kind === 'video' && track.clips.length > 0) || overlayTracks(parsed.data).length > 0 || visibleTextTracks(parsed.data).length > 0)
  const encoder = hasVideo ? await (tools.detectEncoder ?? detectVideoEncoder)(paths) : AUDIO_ONLY_ENCODER
  opts.signal?.throwIfAborted()
  // The renderer probes the resolved blobs, plans copy/encode, and owns its temporary files.
  const rendered = await (tools.render ?? renderTimeline)(parsed.data, sources, { ...paths, ...opts, encoder, fonts, ...(range ? { range } : {}),
    // Only non-default options are passed, so a default export calls the renderer exactly as before.
    ...(audioOnly ? { audioOnly } : {}), ...(quality !== 'standard' ? { quality } : {}) })
  return { outputs: [rendered], dispose: () => rendered.dispose() }
}
