import { measureTimelineExport, renderProjectTimeline, type TimelineTools } from '@vis/hosting'
import type { AssetStore, MediaRunOptions, ProcessedMedia } from '@vis/assets'
import type { SpaceTx } from '@vis/storage'
import { builtinFontPath } from './fonts'

export type TimelineExportTools = Omit<TimelineTools, 'builtinFontPath'>
export function exportTimeline(db: SpaceTx, assets: AssetStore, task: { slotId: string; expectedRevision: number; params?: Record<string, unknown> | null }, options: MediaRunOptions, tools: TimelineExportTools = {}) {
  return renderProjectTimeline(db, assets, task, options, { builtinFontPath, ...tools })
}

/** RFC 0058 2.3: measure what exportTimeline wrote. Only the task service calls it, so other renders stay unmeasured. */
export function measureExport(db: SpaceTx, assets: AssetStore, task: { slotId: string; expectedRevision: number; params?: Record<string, unknown> | null }, output: ProcessedMedia, opts: { signal: AbortSignal; timeoutMs: number }, tools: TimelineExportTools = {}) {
  return measureTimelineExport(db, assets, task, output, opts, { builtinFontPath, ...tools })
}
