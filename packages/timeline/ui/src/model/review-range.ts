// Issue #35: In/Out marks and loop playback for reviewing a cut. All of this is ephemeral editor state: nothing here
// is written to the TimelineDoc, so closing the editor forgets it and no document migration exists (reversible seam).
import type { TimelineExportParams } from '@vis/protocol'

/** Marks on the timeline clock in integer milliseconds; null is an unset mark */
export type ReviewRange = { inMs: number | null; outMs: number | null }
export type TimeSpan = { startMs: number; endMs: number }

export const NO_RANGE: ReviewRange = { inMs: null, outMs: null }

const mark = (at: number, durationMs: number) => Math.max(0, Math.min(Math.max(0, Math.floor(durationMs)), Math.round(Number.isFinite(at) ? at : 0)))

/** I sets In at the playhead; an Out at or before it no longer bounds anything and is cleared */
export function markIn(range: ReviewRange, at: number, durationMs: number): ReviewRange {
  const inMs = mark(at, durationMs)
  return { inMs, outMs: range.outMs !== null && inMs >= range.outMs ? null : range.outMs }
}

/** O sets Out at the playhead; an In at or after it is cleared */
export function markOut(range: ReviewRange, at: number, durationMs: number): ReviewRange {
  const outMs = mark(at, durationMs)
  return { inMs: range.inMs !== null && outMs <= range.inMs ? null : range.inMs, outMs }
}

/**
 * F2: keep marks valid when the timeline shrinks (a clip deleted or shortened). An In at or past the end is cleared,
 * an Out past the end moves to the end, and an Out that no longer follows In is cleared. Returns the same object when
 * nothing changes, so React state stays stable.
 */
export function clampRange(range: ReviewRange, durationMs: number): ReviewRange {
  const end = Math.max(0, Math.floor(durationMs))
  const inMs = range.inMs !== null && range.inMs < end ? range.inMs : null
  let outMs = range.outMs !== null && end > 0 ? Math.min(range.outMs, end) : null
  if (outMs !== null && (outMs <= 0 || (inMs !== null && outMs <= inMs))) outMs = null
  return inMs === range.inMs && outMs === range.outMs ? range : { inMs, outMs }
}

/** The span between In and Out, when both are set and In comes first */
export function activeSpan(range: ReviewRange): TimeSpan | null {
  return range.inMs !== null && range.outMs !== null && range.inMs < range.outMs ? { startMs: range.inMs, endMs: range.outMs } : null
}

/** What loop playback repeats: the In/Out span, or the whole timeline without one; null when loop is off */
export function loopRegion(range: ReviewRange, loop: boolean, durationMs: number): TimeSpan | null {
  if (!loop || durationMs <= 0) return null
  const span = activeSpan(clampRange(range, durationMs))
  return span ?? { startMs: 0, endMs: durationMs }
}

/** The span a range export renders, or undefined when the marks select nothing narrower than the whole timeline */
export function exportSpan(range: ReviewRange, durationMs: number): TimeSpan | undefined {
  const span = activeSpan(clampRange(range, durationMs))
  if (!span || (span.startMs === 0 && span.endMs >= Math.floor(durationMs))) return undefined
  return span
}

/**
 * How the clock moves at a loop boundary. `anchor` is where the current run started (play, seek, wrap or a rebase).
 * Playback wraps from the region end to its start. Only an explicit seek past the end (`seekedPastEnd`) plays on to
 * the timeline end before wrapping; a rebase at the end (a live Out mark, a rate change) wraps instead (F2).
 * Without a region it stops at the timeline end, as before.
 */
export function loopBounds(region: TimeSpan | null, anchor: number, durationMs: number, seekedPastEnd = false): { endMs: number; wrapMs?: number } {
  if (!region) return { endMs: durationMs }
  const endMs = Math.min(region.endMs, durationMs)
  const startMs = Math.max(0, region.startMs)
  if (startMs >= endMs) return { endMs: durationMs, wrapMs: 0 }
  return { endMs: anchor >= endMs && seekedPastEnd ? durationMs : endMs, wrapMs: startMs }
}

/** Where play starts with loop on: from outside the region it jumps to the region start first */
export function loopStart(region: TimeSpan | null, position: number, durationMs: number): number {
  if (!region) return position >= durationMs ? 0 : position
  const endMs = Math.min(region.endMs, durationMs)
  if (region.startMs >= endMs) return position >= durationMs ? 0 : position
  return position < region.startMs || position >= endMs ? region.startMs : position
}

/** What Retry repeats after a failed export: the failed task and its In/Out window, absent for a full export */
/** What Retry repeats: the failed task, its window and the export options it was submitted with */
export type ExportRetry = { taskId?: string; range?: TimeSpan; options?: TimelineExportParams }

/**
 * Bind Retry to the failed task's own record, not to editor state: the task view keeps its range (issue #35), so an
 * editor reopened while a range export ran still retries the same window instead of the whole timeline.
 */
export function failedExportRetry(task: { taskId: string; operation: string; status: string; range?: TimeSpan | undefined; exportOptions?: TimelineExportParams | undefined } | undefined): ExportRetry {
  if (!task || task.operation !== 'timeline.export' || task.status !== 'failed') return {}
  return { taskId: task.taskId, ...(task.range ? { range: { startMs: task.range.startMs, endMs: task.range.endMs } } : {}), ...(task.exportOptions ? { options: { ...task.exportOptions } } : {}) }
}
