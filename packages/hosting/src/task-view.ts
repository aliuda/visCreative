import { InterchangeOutput, TimelineExportParams, TimelineExportQcReport, TimelineExportRange, type MediaTaskView } from '@vis/protocol'
import { VisError } from '@vis/domain'
import { eq, spaceSchema as s, type SpaceTx } from '@vis/storage'

export function readMediaTask(tx: SpaceTx, taskId: string): MediaTaskView {
  const task = tx.select().from(s.mediaTasks).where(eq(s.mediaTasks.id, taskId)).get()
  if (!task) throw VisError.of('not_found', 'media.task_not_found', {}, 'Local media task does not exist')
  // Issue #35: a range export keeps its window in the view, so the editor can retry it after being reopened
  const range = task.operation === 'timeline.export' ? TimelineExportRange.safeParse(task.params.range) : undefined
  // The same for the author's export options; a grant's other keys (`origin`) read as none
  const { range: _range, qcReport: _qcReport, ...rest } = task.params
  const options = task.operation === 'timeline.export' ? TimelineExportParams.safeParse(rest) : undefined
  // RFC 0058 2.3: measurements of the finished file; a stored report this build cannot read is left out
  const qcReport = task.operation === 'timeline.export' ? TimelineExportQcReport.safeParse(task.params.qcReport) : undefined
  // RFC 0058 1.4: the bundle a finished editable export wrote; its target and staging keys never leave studiod
  const interchange = task.operation === 'timeline.exportInterchange' ? InterchangeOutput.safeParse(task.params.output) : undefined
  return {
    taskId: task.id, ...(task.sessionId ? { sessionId: task.sessionId } : {}), status: task.status, operation: task.operation, nodeId: task.nodeId, slotId: task.slotId, createdAt: task.createdAt,
    ...(task.progress !== null ? { progress: task.progress } : {}),
    ...(task.assetVersionIds ? { assetVersionIds: task.assetVersionIds } : {}),
    ...(task.nodeIds ? { nodeIds: task.nodeIds } : {}),
    ...(task.download ? { download: task.download } : {}),
    ...(task.operationId ? { operationId: task.operationId } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(range?.success ? { range: range.data } : {}),
    ...(options?.success && Object.keys(options.data).length ? { exportOptions: options.data } : {}),
    ...(qcReport?.success ? { qcReport: qcReport.data } : {}),
    ...(interchange?.success ? { interchange: interchange.data } : {}),
  }
}
