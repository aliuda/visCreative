import { renderProjectTimeline, type TimelineTools } from '@vis/hosting'
import type { AssetStore, MediaRunOptions } from '@vis/assets'
import type { SpaceTx } from '@vis/storage'
import { builtinFontPath } from './fonts'

export type TimelineExportTools = Omit<TimelineTools, 'builtinFontPath'>
export function exportTimeline(db: SpaceTx, assets: AssetStore, task: { slotId: string; expectedRevision: number; params?: Record<string, unknown> | null }, options: MediaRunOptions, tools: TimelineExportTools = {}) {
  return renderProjectTimeline(db, assets, task, options, { builtinFontPath, ...tools })
}
