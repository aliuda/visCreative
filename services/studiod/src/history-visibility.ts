// RFC 0057 Phase 2: what a history.search caller may read. Visibility follows the work-item relationships the gateway
// already enforces, never prompt wording, and is handed to the index query so nothing outside it is ever scored.
import { bindRunTurn, organizerRun, runLowerBound, type RunRow } from '@vis/library-core'
import { eq, spaceSchema as s, type SpaceTx } from '@vis/storage'
import type { HistoryVisibility } from './history-search'

export const UI_VISIBILITY: HistoryVisibility = { sessionIds: null, workItemIds: null, proposalSessionIds: null }

const sessionsOf = (tx: SpaceTx, workItemId: string) => tx.select({ id: s.sessions.id }).from(s.sessions).where(eq(s.sessions.workItemId, workItemId)).all().map(row => row.id)

/**
 * An agent normally reads transcripts of sessions in its own work item (only its own transcript without one), its own
 * work item's messages and, for a root, its direct children's messages, plus its own session's proposal reasons. The
 * organizer turn of an open run reads the scope the author chose for that run instead, and is charged to its budget.
 */
export function agentVisibility(tx: SpaceTx, sessionId: string, turnId: string): { visibility: HistoryVisibility; run?: RunRow } {
  // The memory hook binds the turn when it is packed; bind here as well in case packing was skipped
  bindRunTurn(tx, { sessionId, turnId })
  const run = organizerRun(tx, turnId)
  if (run && run.sessionId === sessionId) {
    if (run.scope.kind === 'work_item') {
      const sessions = sessionsOf(tx, run.scope.workItemId)
      return { run, visibility: { sessionIds: sessions, workItemIds: [run.scope.workItemId], proposalSessionIds: sessions } }
    }
    return { run, visibility: { sessionIds: null, workItemIds: null, proposalSessionIds: null, since: runLowerBound(tx, run) } }
  }
  const session = tx.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()
  const workItemId = session?.workItemId
  if (!workItemId) return { visibility: { sessionIds: [sessionId], workItemIds: [], proposalSessionIds: [sessionId] } }
  const item = tx.select().from(s.workItems).where(eq(s.workItems.id, workItemId)).get()
  const children = item && item.parentId === null ? tx.select({ id: s.workItems.id }).from(s.workItems).where(eq(s.workItems.parentId, workItemId)).all().map(row => row.id) : []
  return { visibility: { sessionIds: sessionsOf(tx, workItemId), workItemIds: [workItemId, ...children], proposalSessionIds: [sessionId] } }
}
