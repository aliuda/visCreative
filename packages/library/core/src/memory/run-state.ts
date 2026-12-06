import { VisError } from '@vis/domain'
import { MEMORY_REASONS } from '@vis/protocol'
import { appendEvent, eq, spaceSchema as s, type SpaceTx } from '@vis/storage'

export type RunRow = typeof s.memoryRuns.$inferSelect

export function runRow(tx: SpaceTx, runId: string): RunRow {
  const run = tx.select().from(s.memoryRuns).where(eq(s.memoryRuns.id, runId)).get()
  if (!run) throw VisError.of('not_found', 'memory.run_not_found', { runId }, 'The Organize memory run does not exist')
  return run
}

/**
 * Agent writes that carry a runId must belong to the caller's own run, and only while it is open: once the author
 * accepts or reverts it, the run's exception to the per-turn limit closes.
 */
export function requireActiveMemoryRun(tx: SpaceTx, runId: string, sessionId: string): RunRow {
  const run = runRow(tx, runId)
  if (run.sessionId !== sessionId) throw VisError.of('forbidden', 'memory.run_session_mismatch', {}, 'The Organize memory run belongs to another session')
  if (run.revertedAt !== null) throw VisError.of('invalid_transition', MEMORY_REASONS.runReverted, { runId }, 'The Organize memory run was reverted')
  if (run.acceptedAt !== null) throw VisError.of('invalid_transition', MEMORY_REASONS.runNotActive, { runId }, 'The Organize memory run was already accepted')
  return run
}

export function emitRun(tx: SpaceTx, runId: string, at: number) {
  appendEvent(tx, { type: 'memory.runChanged', entityType: 'memoryRun', entityId: runId, payload: { runId } }, at)
}
