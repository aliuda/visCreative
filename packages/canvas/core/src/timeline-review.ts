import { and, eq, gt, inArray, isNull, ne, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { VisError } from '@vis/domain'
import type { CanvasOp } from '@vis/protocol'
import { checkHistoryEntry, type History } from './undo'
import { validateTimeline } from './timeline'

export type TimelineReviewReason = 'author_edited' | 'history_missing'

/** Return the review state for a live timeline. Missing rows are left to the caller's normal not-found checks. */
export function timelineReviewState(tx: SpaceTx, slotId: string): TimelineReviewReason | null {
  // Bind the id: drizzle renders a column unqualified in the select list, where `"id"` would mean the revision's own id
  const row = tx.select({
    current: s.slots.currentRevision,
    kept: sql<number>`(SELECT count(*) FROM slot_revisions r WHERE r.slot_id = ${slotId})`,
    authored: sql<number>`EXISTS (SELECT 1 FROM slot_revisions r JOIN operations o ON o.id = r.operation_id WHERE r.slot_id = ${slotId} AND o.actor_kind = 'user')`,
  }).from(s.slots)
    .where(and(eq(s.slots.id, slotId), isNull(s.slots.deletedAt), eq(s.slots.contentType, 'timeline')))
    .get()
  if (!row) return null
  if (Number(row.authored) !== 0) return 'author_edited'
  if (Number(row.kept) < row.current) return 'history_missing'
  return null
}

function timelineSlotsForNode(tx: SpaceTx, nodeId: string): string[] {
  return tx.select({ id: s.slots.id }).from(s.slots)
    .where(and(eq(s.slots.nodeId, nodeId), eq(s.slots.contentType, 'timeline'), isNull(s.slots.deletedAt)))
    .all().map(row => row.id)
}

/** Refuse an entire Agent batch when it changes a timeline that crossed an author cut. */
export function assertAgentTimelineWrites(tx: SpaceTx, ops: readonly CanvasOp[]): void {
  const refused: Array<{ index: number; op: CanvasOp['op']; nodeId?: string; slotId?: string; revision?: number; reason: TimelineReviewReason }> = []
  for (const [index, op] of ops.entries()) {
    const slotIds = op.op === 'timeline.set' || op.op === 'timeline.patch'
      ? [op.slotId]
      : op.op === 'node.delete' || op.op === 'node.setInputs' ? timelineSlotsForNode(tx, op.nodeId) : []
    for (const slotId of slotIds) {
      const reason = timelineReviewState(tx, slotId)
      if (!reason) continue
      const revision = tx.select({ revision: s.slots.currentRevision }).from(s.slots).where(eq(s.slots.id, slotId)).get()?.revision
      refused.push({ index, op: op.op, ...(op.op === 'timeline.set' || op.op === 'timeline.patch' ? { slotId } : op.op === 'node.delete' || op.op === 'node.setInputs' ? { nodeId: op.nodeId, slotId } : {}), ...(revision === undefined ? {} : { revision }), reason })
      if (refused.length >= 20) break
    }
    if (refused.length >= 20) break
  }
  if (refused.length === 0) return
  throw VisError.of('forbidden', 'timeline.review_required', { more: refused.length >= 20 ? 1 : 0 },
    'This timeline has author edits, so Agent changes go through review. Validate the whole candidate with timeline_validate, then submit it with timeline_propose (slotId, baseRevision = revision, doc or ops).', undefined, undefined, { refused })
}

type RevertGuardInput = {
  operationId: string
  slotId: string
  nodeId: string
  firstRevision: number
  lastRevision: number
  expectedRevision: number
}

/** Check every baseline that an inverse of an Agent timeline operation would restore before mutating anything. */
export function revertGuard(tx: SpaceTx, input: RevertGuardInput): void {
  const baseline = tx.select({ seq: s.events.seq }).from(s.events)
    .where(and(eq(s.events.operationId, input.operationId), eq(s.events.entityType, 'node'), eq(s.events.entityId, input.nodeId)))
    .orderBy(sql`${s.events.seq} DESC`).limit(1).get()
  if (!baseline) throw VisError.of('revision_conflict', 'canvas.history_conflict', { reason: 'history_missing' }, 'The Agent operation history is unavailable; the edit cannot be reverted safely')

  // An earlier Undo Agent edit of this operation, and any author undo or redo of that revert, only remove or bring back
  // the Agent's own result. Only that lineage is skipped; every other author event still counts.
  const reverts = tx.select({ operationId: s.events.operationId }).from(s.events)
    .where(and(eq(s.events.type, 'timeline.agentEditReverted'), eq(s.events.entityId, input.operationId))).all()
    .flatMap(row => row.operationId ? [row.operationId] : [])
  const lineage = new Set(reverts)
  if (reverts.length) {
    for (const row of tx.select({ operationId: s.events.operationId }).from(s.events)
      .where(and(eq(s.events.type, 'canvas.historyApplied'), inArray(s.events.entityId, reverts))).all()) if (row.operationId) lineage.add(row.operationId)
  }

  // Every other non-Agent node event after the Agent operation is an author change unless it is one of the slot
  // revisions explicitly confirmed for overwrite. This also catches metadata, layout, inputs and frame membership changes.
  const later = tx.select({ seq: s.events.seq, operationId: s.events.operationId }).from(s.events)
    .innerJoin(s.operations, eq(s.operations.id, s.events.operationId))
    .where(and(eq(s.events.entityType, 'node'), eq(s.events.entityId, input.nodeId), gt(s.events.seq, baseline.seq), ne(s.operations.actorKind, 'agent')))
    .all()
  for (const event of later) {
    if (lineage.has(event.operationId!)) continue
    const excluded = tx.select({ revision: s.slotRevisions.revision }).from(s.slotRevisions)
      .where(and(eq(s.slotRevisions.slotId, input.slotId), eq(s.slotRevisions.operationId, event.operationId!), gt(s.slotRevisions.revision, input.lastRevision))).get()
    if (!excluded) throw VisError.of('revision_conflict', 'canvas.history_conflict', { reason: 'node_changed' }, 'The timeline node changed after the Agent edit and cannot be reverted safely')
  }

  const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, input.nodeId), isNull(s.nodes.deletedAt))).get()
  if (!node) throw VisError.of('revision_conflict', 'canvas.history_conflict', { reason: 'changed' }, 'The timeline node is no longer available')
  const history: History = input.firstRevision === 1
    ? {
        steps: [{ kind: 'presence', nodeId: input.nodeId, deleted: true }],
        nodes: { [input.nodeId]: false },
        slots: { [input.slotId]: input.expectedRevision },
        createdSlots: { [input.nodeId]: tx.select({ id: s.slots.id }).from(s.slots).where(and(eq(s.slots.nodeId, input.nodeId), isNull(s.slots.deletedAt))).all().map(row => row.id).sort() },
        createdRefs: { [input.nodeId]: [] },
        refRevisions: {},
      }
    : (() => {
        const current = tx.select({ doc: s.slotRevisions.timelineDoc }).from(s.slotRevisions)
          .where(and(eq(s.slotRevisions.slotId, input.slotId), eq(s.slotRevisions.revision, input.expectedRevision))).get()?.doc
        if (!current) throw VisError.of('revision_conflict', 'canvas.history_conflict', { reason: 'history_missing' }, 'The current timeline revision is unavailable')
        const inputs = validateTimeline(tx, current, input.nodeId)
        const step = tx.select().from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, input.slotId), eq(s.slotRevisions.revision, input.firstRevision - 1))).get()
        if (!step?.timelineDoc) throw VisError.of('revision_conflict', 'canvas.history_conflict', { reason: 'history_missing' }, 'The predecessor timeline revision is unavailable')
        return {
          steps: [{ kind: 'slot', nodeId: input.nodeId, slotId: input.slotId, revision: input.firstRevision - 1, content: { timeline: step.timelineDoc } }],
          nodes: { [input.nodeId]: false },
          slots: { [input.slotId]: input.expectedRevision },
          fields: { [input.nodeId]: { inputs } },
        } as History
      })()
  try {
    checkHistoryEntry(tx, history)
  } catch (error) {
    if (error instanceof VisError && error.details?.reason === 'canvas.history_conflict') throw error
    throw VisError.of('revision_conflict', 'canvas.history_conflict', { reason: 'changed' }, 'The timeline changed after the Agent edit and cannot be reverted safely')
  }
}
