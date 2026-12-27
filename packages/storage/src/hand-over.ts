// RFC 0062: reads shared by the session, generation and studiod layers. One place decides what a hand-over has spent.
import { and, asc, count, eq, inArray, isNull, lt, notExists, or, sql } from 'drizzle-orm'
import { VisError } from '@vis/domain'
import type { HandOverCounts, HandOverGeneration, HandOverOutcome } from '@vis/protocol'
import type { SpaceTx } from './events'
import { deliveryBindings, generationAttempts, generationJobs as jobs, generationOutputs, handOvers, sessions, workItems } from './schema/space'

export type HandOverRow = typeof handOvers.$inferSelect

export function readHandOver(tx: SpaceTx, handOverId: string): HandOverRow | undefined {
  return tx.select().from(handOvers).where(eq(handOvers.id, handOverId)).get()
}

/**
 * The hand-over a session belongs to, active or ended. An ended one still matters: until a turn starts with the author's own
 * message, paid generation from the session stays refused. Undefined for every ordinary session.
 */
export function sessionHandOver(tx: SpaceTx, sessionId: string): HandOverRow | undefined {
  return tx.select({ handOver: handOvers }).from(sessions).innerJoin(handOvers, eq(handOvers.id, sessions.handOverId)).where(eq(sessions.id, sessionId)).get()?.handOver
}

/** The same while it runs. Whatever a hand-over relaxes asks this at the moment it acts, never a remembered value. */
export function activeHandOver(tx: SpaceTx, sessionId: string): HandOverRow | undefined {
  const row = sessionHandOver(tx, sessionId)
  return row?.status === 'active' ? row : undefined
}

/** The one that waits here for the author's task. Until that comes, nothing else starts in this session. */
export function preparedHandOver(tx: SpaceTx, sessionId: string): HandOverRow | undefined {
  return tx.select().from(handOvers).where(and(eq(handOvers.leadSessionId, sessionId), eq(handOvers.status, 'prepared'))).get()
}

/** A session in a hand-over, prepared or running, or on hold after one. */
export function handOverKeeps(tx: SpaceTx, sessionId: string): boolean {
  return activeHandOver(tx, sessionId) !== undefined || !!tx.select({ held: sessions.held }).from(sessions).where(eq(sessions.id, sessionId)).get()?.held
    || preparedHandOver(tx, sessionId) !== undefined
}

/** The memory organizer has a scope of its own and is never the author's task, so it works in another session meanwhile. */
export function assertOrganizable(tx: SpaceTx, sessionId: string): void {
  if (handOverKeeps(tx, sessionId)) throw VisError.of('busy', 'memory.session_handed_over', {}, 'The session is handed over, or waits for the author after a hand-over')
}

/**
 * Requests that are still open, or whose fate is unknown, when a hand-over begins: those of its lead, of the lead's children,
 * whatever became of them, and the author's. Read once, in the transaction that begins it: afterwards sessions may leave,
 * jobs settle, and two things can carry the same time.
 */
export function openJobs(tx: SpaceTx, leadSessionId: string): string[] {
  const item = tx.select({ id: sql<string>`${sessions.workItemId}` }).from(sessions).where(eq(sessions.id, leadSessionId))
  const children = tx.select({ id: sessions.id }).from(sessions).innerJoin(workItems, eq(workItems.id, sessions.workItemId)).where(inArray(workItems.parentId, item))
  return tx.select({ id: jobs.id }).from(jobs).where(and(inArray(jobs.status, ['queued', 'running', 'finalizing', 'unknown']),
    or(isNull(jobs.sessionId), eq(jobs.sessionId, leadSessionId), inArray(jobs.sessionId, children)))).all().map(job => job.id)
}

// Correlate by job so neither multiple attempts nor partial deliveries multiply the request.
function outputs(tx: SpaceTx, handOverId: string) {
  const requested = sql<number>`coalesce(json_extract(${jobs.params}, '$.n'), 1)`
  return tx.select({
    id: jobs.id,
    prompt: sql<string | null>`json_extract(${jobs.params}, '$.prompt')`,
    createdAt: jobs.createdAt,
    kind: jobs.kind,
    status: jobs.status,
    // Only paid jobs take part in the daily quota
    paid: sql<number>`${jobs.quotaDate} is not null`,
    requested,
    unsent: sql<number>`${jobs.status} = 'cancelled' and ${notExists(
      tx.select().from(generationAttempts).where(eq(generationAttempts.jobId, jobs.id)),
    )}`,
    arrived: sql<number>`(${tx.select({ n: count() }).from(generationOutputs).where(eq(generationOutputs.jobId, jobs.id))})`,
    library: sql<number>`(${tx.select({ n: count() }).from(deliveryBindings).where(and(eq(deliveryBindings.jobId, jobs.id), lt(deliveryBindings.outputIndex, requested), inArray(deliveryBindings.status, ['conflict', 'target_missing'])))})`,
  }).from(jobs).where(eq(jobs.handOverId, handOverId)).orderBy(asc(jobs.createdAt), asc(jobs.id)).all()
}

function outcome(job: ReturnType<typeof outputs>[number]): HandOverOutcome {
  const arrived = Math.min(job.arrived, job.requested)
  const library = Math.min(job.library, arrived)
  const missing = job.requested - arrived
  // A local render that was stopped is known to have made nothing
  const as = job.unsent || (job.status === 'cancelled' && !job.paid) ? 'cancelled' : ['cancelled', 'unknown'].includes(job.status) ? 'unknown' : ['failed', 'succeeded'].includes(job.status) ? 'failed' : 'pending'
  return { requested: job.requested, delivered: arrived - library, library, failed: 0, unknown: 0, cancelled: 0, pending: 0, [as]: missing, extra: job.arrived - arrived }
}

/**
 * Outputs requested from paid services by the jobs of this hand-over, by kind. Failed and unknown jobs stay counted, because
 * they may have been charged. Only a job that provably was never sent is given back.
 */
export function countHandOverOutputs(tx: SpaceTx, handOverId: string): HandOverCounts {
  const used = { image: 0, video: 0, audio: 0 }
  for (const job of outputs(tx, handOverId)) if (job.paid && !job.unsent) used[job.kind] += job.requested
  return used
}

/** What became of everything asked for, for the report. */
export function handOverGeneration(tx: SpaceTx, handOverId: string): HandOverGeneration {
  const empty = () => ({ requested: 0, delivered: 0, library: 0, failed: 0, unknown: 0, cancelled: 0, pending: 0, extra: 0 })
  const report = { image: empty(), video: empty(), audio: empty() }
  for (const job of outputs(tx, handOverId)) {
    for (const [key, value] of Object.entries(outcome(job))) report[job.kind][key as keyof HandOverOutcome] += value
  }
  return report
}

/** Outputs that did not reach the canvas, oldest first. */
export function handOverLosses(tx: SpaceTx, handOverId: string) {
  return outputs(tx, handOverId).flatMap(job => {
    const result = outcome(job)
    return (['failed', 'unknown', 'library'] as const).flatMap(as => result[as] ? [{ jobId: job.id, kind: job.kind, prompt: job.prompt, createdAt: job.createdAt, as, count: result[as] }] : [])
  })
}
