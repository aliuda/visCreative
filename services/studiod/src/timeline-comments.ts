// RFC 0058 2.6: the author's review notes on a timeline. Notes are not canvas content: a write makes no canvas revision,
// operation or undo entry, and no Agent path writes them. An Agent reads them and cites them in timeline.propose.
import { ulid, VisError } from '@vis/domain'
import { TIMELINE_COMMENT_LIMITS, type MethodParams, type MethodResult, type TimelineCommentThread } from '@vis/protocol'
import { and, appendEvent, asc, eq, inArray, isNull, runIdempotent, spaceSchema as s, sql, type SpaceDb, type SpaceTx } from '@vis/storage'

type Row = typeof s.timelineComments.$inferSelect

/** A live timeline slot; notes of a deleted timeline are kept for undo but not served */
function timelineSlot(tx: SpaceTx, slotId: string) {
  const row = tx.select({ slot: s.slots, nodeDeletedAt: s.nodes.deletedAt }).from(s.slots).innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
    .where(and(eq(s.slots.id, slotId), isNull(s.slots.deletedAt))).get()
  if (!row || row.nodeDeletedAt !== null) throw VisError.of('not_found', 'canvas.slot_not_found', { slotId }, 'The timeline slot does not exist or has been deleted')
  if (row.slot.contentType !== 'timeline') throw VisError.of('invalid_params', 'timeline.slot_required', {}, 'Timeline comments require a timeline slot. See guide "timeline".')
  return row.slot
}

const view = (row: Row, nodeId: string): TimelineCommentThread => ({
  threadId: row.id, slotId: row.slotId, nodeId,
  ...(row.endMs === null ? { timeMs: row.startMs } : { range: { startMs: row.startMs, endMs: row.endMs } }),
  body: row.body, contentRevision: row.contentRevision, resolvedAt: row.resolvedAt, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt,
})

const notFound = (threadId: string) => VisError.of('not_found', 'timeline.comment_not_found', { threadId }, 'The timeline comment does not exist on this timeline')

function thread(tx: SpaceTx, threadId: string, expectedRevision: number) {
  const row = tx.select().from(s.timelineComments).where(eq(s.timelineComments.id, threadId)).get()
  if (!row) throw notFound(threadId)
  const slot = timelineSlot(tx, row.slotId)
  if (row.revision !== expectedRevision) throw VisError.of('revision_conflict', 'timeline.comment_changed', { threadId, currentRevision: row.revision }, 'The timeline comment has changed; read it again and retry')
  return { row, slot }
}

function changed(tx: SpaceTx, slotId: string, at: number) {
  appendEvent(tx, { type: 'timeline.commentsChanged', entityType: 'slot', entityId: slotId, payload: { slotId } }, at)
}

/** Every id must name a note of this timeline, resolved or not. A note deleted later only leaves the citation dangling. */
export function requireCitedComments(tx: SpaceTx, slotId: string, threadIds: readonly string[]): string[] {
  const ids = [...new Set(threadIds)]
  if (!ids.length) return ids
  const found = new Set(tx.select({ id: s.timelineComments.id }).from(s.timelineComments)
    .where(and(eq(s.timelineComments.slotId, slotId), inArray(s.timelineComments.id, ids))).all().map(row => row.id))
  const missing = ids.find(id => !found.has(id))
  if (missing) throw notFound(missing)
  return ids
}

export function createTimelineCommentService(db: SpaceDb, now = Date.now) {
  const write = (method: string, params: { requestId: string; threadId: string; expectedRevision: number }, change: (row: Row, at: number) => Partial<Row>) =>
    runIdempotent(db, { requestId: params.requestId, method, params }, tx => {
      const at = now()
      const { row, slot } = thread(tx, params.threadId, params.expectedRevision)
      const next = { ...row, ...change(row, at), revision: row.revision + 1, updatedAt: at }
      tx.update(s.timelineComments).set(next).where(eq(s.timelineComments.id, row.id)).run()
      changed(tx, row.slotId, at)
      return { thread: view(next, slot.nodeId) }
    }, now)
  return {
    list(p: MethodParams<'timeline.comment.list'>): MethodResult<'timeline.comment.list'> {
      return db.transaction(tx => {
        const slot = timelineSlot(tx, p.slotId)
        const t = s.timelineComments
        const at = p.cursor?.indexOf(':') ?? -1
        const after = p.cursor ? { startMs: Number(p.cursor.slice(0, at)), id: p.cursor.slice(at + 1) } : undefined
        const rows = tx.select().from(t).where(and(
          eq(t.slotId, p.slotId), p.includeResolved ? undefined : isNull(t.resolvedAt),
          after ? sql`(${t.startMs}, ${t.id}) > (${after.startMs}, ${after.id})` : undefined,
        )).orderBy(asc(t.startMs), asc(t.id)).limit(TIMELINE_COMMENT_LIMITS.page + 1).all()
        const page: Row[] = []
        let chars = 0
        for (const row of rows.slice(0, TIMELINE_COMMENT_LIMITS.page)) {
          chars += row.body.length
          if (page.length && chars > TIMELINE_COMMENT_LIMITS.pageChars) break
          page.push(row)
        }
        const last = page.at(-1)
        return {
          status: 'ready' as const, revision: slot.currentRevision, threads: page.map(row => view(row, slot.nodeId)),
          ...(last && page.length < rows.length ? { nextCursor: `${last.startMs}:${last.id}` } : {}),
        }
      })
    },
    create(p: MethodParams<'timeline.comment.create'>): MethodResult<'timeline.comment.create'> {
      return runIdempotent(db, { requestId: p.requestId, method: 'timeline.comment.create', params: p }, tx => {
        const slot = timelineSlot(tx, p.slotId)
        const count = tx.select({ n: sql<number>`count(*)` }).from(s.timelineComments).where(eq(s.timelineComments.slotId, slot.id)).get()!.n
        if (count >= TIMELINE_COMMENT_LIMITS.perTimeline) throw VisError.of('invalid_params', 'timeline.comment_limit', { limit: TIMELINE_COMMENT_LIMITS.perTimeline }, 'This timeline has reached its comment limit')
        const at = now()
        // The time is not held against the committed length: the author may note a moment of a draft that is not saved yet
        const row: Row = {
          id: `timelineComment_${ulid(at)}`, slotId: slot.id, startMs: p.range?.startMs ?? p.timeMs!, endMs: p.range?.endMs ?? null, body: p.body,
          contentRevision: slot.currentRevision, resolvedAt: null, revision: 1, createdAt: at, updatedAt: at,
        }
        tx.insert(s.timelineComments).values(row).run()
        changed(tx, slot.id, at)
        return { thread: view(row, slot.nodeId) }
      }, now)
    },
    edit: (p: MethodParams<'timeline.comment.edit'>): MethodResult<'timeline.comment.edit'> => write('timeline.comment.edit', p, () => ({ body: p.body })),
    setResolved: (p: MethodParams<'timeline.comment.setResolved'>): MethodResult<'timeline.comment.setResolved'> =>
      write('timeline.comment.setResolved', p, (row, at) => ({ resolvedAt: p.resolved ? row.resolvedAt ?? at : null })),
    delete(p: MethodParams<'timeline.comment.delete'>): MethodResult<'timeline.comment.delete'> {
      return runIdempotent(db, { requestId: p.requestId, method: 'timeline.comment.delete', params: p }, tx => {
        const { row } = thread(tx, p.threadId, p.expectedRevision)
        tx.delete(s.timelineComments).where(eq(s.timelineComments.id, row.id)).run()
        changed(tx, row.slotId, now())
        return { threadId: row.id }
      }, now)
    },
  }
}

export type TimelineCommentService = ReturnType<typeof createTimelineCommentService>
