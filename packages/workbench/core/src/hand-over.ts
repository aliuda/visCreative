import type { HandOverSummary } from '@vis/protocol'
import {
  activeHandOver, and, appendEvent, countHandOverOutputs, currentSeq, deliverableWork, desc, eq, type HandOverRow, inArray, isNotNull, openJobs, preparedHandOver, readWorkMessageBatch, sessionHandOver, spaceSchema as s, type SpaceTx,
} from '@vis/storage'

export function handOverSummary(t: SpaceTx, row: HandOverRow): HandOverSummary {
  return {
    handOverId: row.id, leadSessionId: row.leadSessionId, status: row.status === 'ended' ? 'ended' : 'active', awaitingTask: row.status === 'prepared', endReason: row.endReason, startedAt: row.startedAt, endedAt: row.endedAt,
    limits: row.limits, used: countHandOverOutputs(t, row.id), refused: row.refusals.reduce((sum, refusal) => sum + refusal.count, 0),
  }
}

/**
 * What rules this session now: the hand-over it belongs to while that runs, also when it led one before. Otherwise the last
 * one it led, or else the one it belonged to. Report cards read theirs by its own ID.
 */
export function sessionHandOverSummary(t: SpaceTx, sessionId: string): HandOverSummary | undefined {
  const row = activeHandOver(t, sessionId) ?? t.select().from(s.handOvers).where(eq(s.handOvers.leadSessionId, sessionId)).orderBy(desc(s.handOvers.startedAt), desc(s.handOvers.id)).get() ?? sessionHandOver(t, sessionId)
  return row && handOverSummary(t, row)
}

/**
 * The author acts on this session, which is the only thing that lifts a hold. Call it from their own methods, never from code
 * that a failure, a freed slot, a timer or an Agent also runs.
 */
export const releaseHold = (t: SpaceTx, sessionId: string) => t.update(s.sessions).set({ held: false }).where(eq(s.sessions.id, sessionId)).run()

/** The messages that may start a turn here now. While a hand-over waits for its task, only what the author sent may. */
export const startable = (t: SpaceTx, sessionId: string) => and(eq(s.messages.sessionId, sessionId), eq(s.messages.deliveryState, 'draft'), preparedHandOver(t, sessionId) ? eq(s.messages.authorSent, true) : undefined)

/** Something waits that starts a turn of this session: a message, or mail it may have now. */
export const queued = (t: SpaceTx, sessionId: string) => !!t.select({ id: s.messages.id }).from(s.messages).where(startable(t, sessionId)).get()
  || !!t.select({ id: s.workMessages.id }).from(s.workMessages).where(deliverableWork(t, sessionId)).get()

/** A turn runs here, or will start without anybody doing anything. */
export function goesOn(t: SpaceTx, sessionId: string): boolean {
  if (t.select({ id: s.turns.id }).from(s.turns).where(and(eq(s.turns.sessionId, sessionId), inArray(s.turns.status, ['running', 'waiting_user']))).get()) return true
  const session = t.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()
  const item = session?.workItemId ? t.select().from(s.workItems).where(eq(s.workItems.id, session.workItemId)).get() : undefined
  return !!session && session.archivedAt === null && !session.queuePaused && !session.held && item?.archivedAt === null && item.status === 'in_progress' && queued(t, sessionId)
}

/** Takes back mail that waits as a draft, so it is claimed again when the session may have it. */
export function returnMail(t: SpaceTx, sessionId: string, at: number) {
  for (const draft of t.select().from(s.messages).where(and(eq(s.messages.sessionId, sessionId), eq(s.messages.deliveryState, 'draft'), isNotNull(s.messages.workDeliveryId))).all()) {
    t.update(s.workMessages).set({ deliveryId: null, deliveredAt: null }).where(eq(s.workMessages.deliveryId, draft.workDeliveryId!)).run()
    t.update(s.messages).set({ deliveryState: 'withdrawn' }).where(eq(s.messages.id, draft.id)).run()
    appendEvent(t, { type: 'message.stateChanged', entityType: 'message', entityId: draft.id, payload: { messageId: draft.id, deliveryState: 'withdrawn' } }, at)
  }
}

/**
 * RFC 0062, in the transaction that starts a turn. Whatever starts in a session that a hand-over waits in belongs to it, and
 * `startable` lets only the author's task start there. After one, a message the author typed, or sent with a button of the
 * page, lifts what it left on the session. No other message does, and mail from work that is still restricted brings the
 * restriction with it, so a late report cannot start new spending in a session the author has taken back.
 */
export function handOverAtTurn(t: SpaceTx, sessionId: string, message: Pick<typeof s.messages.$inferSelect, 'createdAt' | 'authorSent' | 'workDeliveryId'>, at: number): void {
  const mail = message.workDeliveryId ? readWorkMessageBatch(t, sessionId, message.workDeliveryId) : undefined
  const belongsTo = (handOverId: string | null) => t.update(s.sessions).set({ handOverId }).where(eq(s.sessions.id, sessionId)).run()
  const current = sessionHandOver(t, sessionId)
  const prepared = preparedHandOver(t, sessionId)
  if (prepared) {
    t.update(s.handOvers).set({ status: 'active', startSeq: currentSeq(t), startedAt: message.createdAt, knownJobs: openJobs(t, sessionId) }).where(eq(s.handOvers.id, prepared.id)).run()
    belongsTo(prepared.id)
    returnMail(t, sessionId, at)
  } else if (mail ? mail.some(item => item.authorInput) : message.authorSent) {
    if (current?.status === 'ended') belongsTo(null)
  } else if (!current && mail?.length) {
    const from = t.select({ id: s.handOvers.id }).from(s.sessions).innerJoin(s.handOvers, eq(s.handOvers.id, s.sessions.handOverId))
      .where(and(inArray(s.sessions.workItemId, mail.map(item => item.workItemId)), eq(s.handOvers.status, 'ended'))).get()
    if (from) belongsTo(from.id)
  }
}
