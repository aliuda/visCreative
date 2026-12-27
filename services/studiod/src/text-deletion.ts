import { textDeletionApprovals as approvals, currentTextDeletion as current, nodeState, updateTextDeletion as update, refreshReviews, refreshTextDeletionApprovals } from './reviews'
export { refreshTextDeletionApprovals } from './reviews'
import { applyOps, assertAgentMediaWrite, isChapter, type SpaceRole } from '@vis/canvas-core'
import { newId, VisError } from '@vis/domain'
import { ApprovalPayload, isMediaKind, type ApprovalDecision, type MethodParams } from '@vis/protocol'
import { and, appendEvent, eq, isNull, runIdempotent, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { readSessionSummary, upsertItem } from '@vis/workbench-core'
import { refuseWhileHandedOver } from './work-deletion'

const TTL_MS = 10 * 60_000
export function createTextDeletionService(db: SpaceDb, role: SpaceRole, now = Date.now) {
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    clearTimeout(timer)
    const deadlines = approvals(db).flatMap(row => {
      const payload = ApprovalPayload.safeParse(row.payload)
      return payload.success && payload.data.status === 'pending' && payload.data.textDelete ? [payload.data.textDelete.expiresAt] : []
    })
    if (!deadlines.length) return
    timer = setTimeout(() => { expire(); schedule() }, Math.max(1, Math.min(...deadlines) - now()))
    timer.unref()
  }
  function expire() { db.transaction(tx => refreshTextDeletionApprovals(tx, now()), { behavior: 'immediate' }) }
  return {
    request(params: MethodParams<'text.requestDelete'>, sessionId: string, turnId: string) {
      const result = runIdempotent(db, { requestId: params.requestId, method: 'text.requestDelete', params: { ...params, sessionId } }, tx => {
        refuseWhileHandedOver(tx, sessionId, { nodeId: params.nodeId })
        const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, params.nodeId), isNull(s.nodes.deletedAt))).get()
        const slot = tx.select().from(s.slots).where(and(eq(s.slots.nodeId, params.nodeId), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt))).get()
        if (!node || !(isMediaKind(node.kind) || (node.kind === 'text' && node.format !== 'code')) || !slot) throw VisError.of('invalid_params', 'writing.manuscript_required', {}, 'A live manuscript or media node is required')
        if (slot.currentRevision !== params.expectedRevision) throw VisError.of('revision_conflict', 'canvas.revision_conflict', {}, 'The node content changed; reread before requesting deletion')
        assertAgentMediaWrite(tx, slot.id, true)
        // G3: a chapter leaves a work only through the author's own chapter deletion; approval would then refuse it anyway (G4)
        if (role.spaceKind === 'work' && isChapter(tx, node.id)) throw VisError.of('forbidden', 'writing.chapter_proposal_only', { nodeId: node.id }, 'Chapters belong to the author; only they can delete one, from the chapter list')
        const at = now()
        const approvalId = newId('transcriptItem', at)
        // A client from before RFC 0061 calls every text_delete a manuscript. As 'other' it shows this summary instead; newer ones go by textDelete
        const media = isMediaKind(node.kind)
        const payload: ApprovalPayload = { approvalId, kind: media ? 'other' : 'text_delete', detail: '', status: 'pending',
          summary: media ? `Delete ${node.kind}${node.title ? ` “${node.title}”` : ''}` : node.title ?? node.id,
          textDelete: { nodeId: node.id, slotId: slot.id, revision: slot.currentRevision, title: node.title ?? node.id, expiresAt: at + TTL_MS, state: nodeState(tx, node.id)! } }
        upsertItem(tx, { sessionId, turnId, itemId: approvalId, revision: 1, kind: 'approval', payload }, at)
        appendEvent(tx, { type: 'session.updated', entityType: 'session', entityId: sessionId, payload: readSessionSummary(tx, sessionId) }, at)
        return { approvalId, status: 'pending' as const }
      }, now)
      schedule()
      return result
    },
    respond(params: MethodParams<'session.respondApproval'>) {
      const row = db.select().from(s.transcriptEntries).where(and(eq(s.transcriptEntries.itemId, params.approvalId), eq(s.transcriptEntries.kind, 'approval'))).get()
      const parsed = ApprovalPayload.safeParse(row?.payload)
      if (!row || !parsed.success || !parsed.data.textDelete) return undefined
      return runIdempotent(db, { requestId: params.requestId, method: 'session.respondApproval', params }, tx => {
        const fresh = tx.select().from(s.transcriptEntries).where(and(eq(s.transcriptEntries.sessionId, row.sessionId), eq(s.transcriptEntries.itemId, row.itemId))).get()!
        const payload = ApprovalPayload.parse(fresh.payload)
        if (payload.status !== 'pending') return { status: payload.status }
        if (params.decision === 'allow_session') throw VisError.of('invalid_params', 'writing.delete_once_only', {}, 'Deletion can only be authorized once, for this node as it is')
        const target = payload.textDelete
        const status = !target || target.expiresAt <= now() || !current(tx, target) ? 'expired' as const : params.decision === 'deny' ? 'denied' as const : 'approved' as const
        update(tx, fresh, { ...payload, status, ...(status === 'expired' ? {} : { decision: params.decision as ApprovalDecision }) }, now())
        if (status === 'approved') {
          applyOps(tx, { ...role, actor: { kind: 'user' } }, { requestId: params.requestId, ops: [{ op: 'node.delete', nodeId: target!.nodeId }] }, now())
          refreshReviews(tx, now())
        }
        return { status }
      }, now)
    },
    expire,
    close() { clearTimeout(timer) },
  }
}
