import { readFile } from 'node:fs/promises'
import { measureCaptions, measureExportedFile, readFontMetrics, scanTimelineGaps, type AssetStore, type FontMetrics, type ProcessedMedia } from '@vis/assets'
import { VisError } from '@vis/domain'
import { clipEndMs, fontKey, isMainVideoTrack, overlayTracks, QC_LIMITS, TEXT_PRESETS, TimelineDoc, visibleTextTracks, type FontRef, type QcSpan, type TimelineExportQcReport, type TimelineExportRange } from '@vis/protocol'
import { and, eq, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { taskExportRange, type TimelineExportTools } from './render'

const { items: MAX_ITEMS, ...settings } = QC_LIMITS
const listed = <T>(all: T[]) => ({ items: all.slice(0, MAX_ITEMS), total: all.length })
const overlaps = (a: QcSpan, b: QcSpan) => a.startMs < b.endMs && b.startMs < a.endMs

/** Metrics per caption font key; null where the font cannot be read, which the report states instead of guessing */
async function captionMetrics(tx: SpaceTx, assets: AssetStore, doc: TimelineDoc, tools: Pick<TimelineExportTools, 'builtinFontPath'>, signal: AbortSignal) {
  const fonts = new Map<string, FontMetrics | null>()
  const pathOf = async (font: FontRef) => {
    if ('builtin' in font) return tools.builtinFontPath(font.builtin)
    const version = assets.getVersion(tx, font.assetVersionId)
    return version && await assets.resolveBlob(version.blobHash)
  }
  for (const track of visibleTextTracks(doc)) for (const clip of track.clips) {
    signal.throwIfAborted()
    const font = clip.style.font ?? { builtin: TEXT_PRESETS[clip.style.preset].font }
    const key = fontKey(font)
    if (fonts.has(key)) continue
    let metrics: FontMetrics | null = null
    try {
      const path = await pathOf(font)
      if (path) metrics = readFontMetrics(await readFile(path))
    } catch { /* stays unreadable */ }
    fonts.set(key, metrics)
  }
  return fonts
}

/** Where a still image is on screen, on the exported file's clock */
function stillSpans(tx: SpaceTx, assets: AssetStore, doc: TimelineDoc, range: TimelineExportRange | undefined): QcSpan[] {
  const from = range?.startMs ?? 0
  return [...doc.tracks.filter(isMainVideoTrack), ...overlayTracks(doc)].flatMap(track => track.clips)
    .filter(clip => assets.getVersion(tx, clip.source.assetVersionId)?.kind === 'image')
    .map(clip => ({ startMs: clip.startMs - from, endMs: clipEndMs(clip) - from }))
}

/**
 * RFC 0058 2.3: what a finished export measures, as facts on the exported file's own clock. Kept out of exportTimeline
 * because reference renders and hosted renders use that too. Parts that cannot be measured are named in `unavailable`;
 * once the export succeeded, this rejects only when the signal is aborted.
 */
export async function measureTimelineExport(tx: SpaceTx, assets: AssetStore, task: { slotId: string; expectedRevision: number; params?: Record<string, unknown> | null },
  output: ProcessedMedia, opts: { signal: AbortSignal; timeoutMs: number }, tools: TimelineExportTools): Promise<TimelineExportQcReport> {
  const { signal, timeoutMs } = opts
  signal.throwIfAborted()
  const revision = tx.select().from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, task.slotId), eq(s.slotRevisions.revision, task.expectedRevision))).get()
  const parsed = TimelineDoc.safeParse(revision?.timelineDoc)
  const file = output.outputs[0]
  // The render read the same immutable revision, so neither can happen after a real export
  if (!parsed.success || !file) throw VisError.of('invalid_params', 'timeline.invalid_doc', {}, 'The exported timeline revision is invalid')
  const doc = parsed.data
  const range = taskExportRange(task.params)
  const window = range ? { range } : {}
  // Also true for a timeline that only has sound
  const audioOnly = file.kind === 'audio'
  const durationMs = Math.round(file.durationMs ?? 0)

  const measured = await measureExportedFile(file.path, {
    kind: audioOnly ? 'audio' : 'video', durationMs, signal, timeoutMs,
    ...(tools.ffmpegPath ? { ffmpegPath: tools.ffmpegPath } : {}), ...(tools.spawn ? { spawn: tools.spawn } : {}),
  })
  const unavailable: TimelineExportQcReport['unavailable'] = [...measured.unavailable]

  let captions: TimelineExportQcReport['captions'] = null
  if (!audioOnly) {
    const { width, height } = file
    const result = width && height
      ? measureCaptions(doc, { width, height }, await captionMetrics(tx, assets, doc, tools, signal), { ...window, safeWidthPct: settings.safeWidthPct })
      : { items: [], complete: false }
    captions = listed(result.items)
    if (!result.complete) unavailable.push('captionMetrics')
  }

  const { black, frozen } = measured
  const stills = frozen?.length ? stillSpans(tx, assets, doc, range) : []
  signal.throwIfAborted()
  return {
    version: 1, timelineRevision: task.expectedRevision, durationMs, settings,
    audio: measured.audio,
    video: black || frozen ? {
      black: black && listed(black),
      frozen: frozen && listed(frozen.map(span => ({ ...span, overlapsStill: stills.some(still => overlaps(span, still)), overlapsBlack: !!black?.some(dark => overlaps(span, dark)) }))),
    } : null,
    captions,
    gaps: listed(scanTimelineGaps(doc, { ...window, audioOnly, maxMs: settings.gapMaxMs })),
    unavailable,
  }
}
