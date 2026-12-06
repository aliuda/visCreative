import { MEMORY_BUDGET, MEMORY_LIMITS } from '@vis/protocol'
import { appendEvent, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { refreshAnchorHealth } from './anchors'
import { admittedRows, bump, changeEntry, emitEntry, emitState, prefixLineTarget, prefixLineTokens, projectCounter, telemetry, type EntryRow } from './entries'
import { seedHealthWatermark } from './health'
import { conflictKey } from './proposals-shared'
import { idList, rows } from './rows'

export type SweepResult = { staleChanged: string[]; expired: string[]; demoted: string[] }

function proposalEvent(tx: SpaceTx, id: string, status: string, at: number) {
  appendEvent(tx, { type: 'memory.proposalChanged', entityType: 'memoryProposal', entityId: id, payload: { proposalId: id, status } }, at)
}

/**
 * Advance the done watermark: work items that moved to done since the last sweep. Derived from SQLite, so it needs no
 * hook in the work service and a restart changes nothing. Returns whether a done boundary passed.
 */
function advanceDone(tx: SpaceTx, at: number): boolean {
  const mark = telemetry(tx, 'prefix', 'project', 'done')
  const since = mark?.lastValue ?? 0
  const moved = rows<{ n: number; latest: number | null }>(tx, ['n', 'latest'], sql`select count(*) as n, max(status_changed_at) as latest from work_items where status = 'done' and status_changed_at > ${since}`)[0]!
  if (!moved.n) {
    // First sweep of a project: start counting from now, without treating old work as a fresh boundary
    if (!mark) bump(tx, 'prefix', 'project', 'done', at, { count: 0, lastValue: 0 })
    return false
  }
  if (!mark) {
    bump(tx, 'prefix', 'project', 'done', at, { count: 0, lastValue: moved.latest! })
    return false
  }
  bump(tx, 'prefix', 'project', 'done', at, { count: moved.n, lastValue: moved.latest! })
  return true
}

function expire(tx: SpaceTx, expired: readonly ProposalRow[], at: number) {
  for (const row of expired) {
    tx.update(s.memoryProposals).set({ status: 'expired', resolvedAt: at }).where(sql`${s.memoryProposals.id} = ${row.id}`).run()
    proposalEvent(tx, row.id, 'expired', at)
    // Expired unreviewed: the "ignored" outcome
    bump(tx, 'proposal', row.runId ? 'run' : 'online', 'expired', at)
  }
}

/** Demote one pinned entry to on demand: a system revision and an event, content untouched. */
function demote(tx: SpaceTx, row: EntryRow, at: number) {
  changeEntry(tx, row, { status: 'cold' }, { kind: 'system' }, at, 'Move memory to on demand')
  bump(tx, 'entry', row.id, 'demoted', at)
}

type ProposalRow = typeof s.memoryProposals.$inferSelect

/**
 * Why an open proposal can no longer take effect: older than 14 days, its session archived, or its target closed.
 * The sweep expires such proposals; resolution checks the same rule first, because accepting would otherwise take the
 * proposal out of the sweep's reach before it ever ran.
 */
export function proposalLapsed(tx: SpaceTx, row: ProposalRow, at: number): boolean {
  if (row.createdAt <= at - MEMORY_LIMITS.proposalTtlMs) return true
  if (tx.select({ id: s.sessions.id }).from(s.sessions).where(sql`${s.sessions.id} = ${row.sessionId} and ${s.sessions.archivedAt} is not null`).get()) return true
  // Phase 2 participants close the proposal the same way: a merged duplicate or the far end of a link
  const named = [row.targetEntryId, ...(row.payload.mergeEntryIds ?? []).map(source => source.entryId), row.payload.link?.toId].filter((id): id is string => !!id)
  if (!named.length) return false
  return !!tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries).where(sql`${s.memoryEntries.id} in (${idList(named)}) and ${s.memoryEntries.status} in ('superseded', 'archived')`).get()
}

/**
 * Proposal hygiene: lapsed proposals expire, then the oldest go until the shared cap holds. Submission runs it again
 * after inserting, so the cap is never exceeded even for a moment.
 */
export function sweepProposals(tx: SpaceTx, at: number): string[] {
  const open = tx.select().from(s.memoryProposals).where(sql`${s.memoryProposals.status} in ('pending', 'conflict')`).orderBy(s.memoryProposals.createdAt, s.memoryProposals.id).all()
  const expired = open.filter(row => proposalLapsed(tx, row, at))
  // The shared cap counts online proposals only; a run's bundle has its own cap of 30 and leaves with its run
  const live = open.filter(row => !expired.includes(row) && row.runId === null)
  const over = live.length - MEMORY_LIMITS.openProposals
  if (over > 0) expired.push(...live.slice(0, over))
  expire(tx, expired, at)
  // A conflict whose counterpart is gone is an ordinary pending proposal again; rivals are only ever in the same lane
  const remaining = open.filter(row => !expired.includes(row))
  for (const row of remaining.filter(row => row.status === 'conflict')) {
    const key = conflictKey(row)
    const rival = remaining.some(other => other.id !== row.id && other.runId === row.runId && other.sessionId !== row.sessionId && conflictKey(other).some(k => key.includes(k)))
    if (!rival) {
      tx.update(s.memoryProposals).set({ status: 'pending' }).where(sql`${s.memoryProposals.id} = ${row.id}`).run()
      proposalEvent(tx, row.id, 'pending', at)
    }
  }
  return expired.map(row => row.id)
}

/**
 * Tier A: deterministic upkeep inside every memory mutation and at turn dispatch. Running it twice at the same `at`
 * changes nothing. It never edits content, never deletes, never promotes, and never touches do_not or locked entries.
 */
export function sweepMemory(tx: SpaceTx, at: number, opts: { boundary?: boolean; habits?: number } = {}): SweepResult {
  // Freshness and orphan quarantine
  const staleChanged = refreshAnchorHealth(tx)
  for (const id of staleChanged) {
    const row = tx.select({ revision: s.memoryEntries.revision }).from(s.memoryEntries).where(sql`${s.memoryEntries.id} = ${id}`).get()!
    emitEntry(tx, id, at, { revision: row.revision })
  }
  seedHealthWatermark(tx, at)

  const expired = sweepProposals(tx, at)

  // Demotion to on demand, batched at clean boundaries or forced by the soft budget
  const boundary = advanceDone(tx, at) || opts.boundary === true
  const demoted: string[] = []
  const demotable = () => admittedRows(tx).filter(row => row.status === 'pinned' && !row.locked && row.kind !== 'do_not')
  const lastRef = (id: string) => telemetry(tx, 'entry', id, 'referenced')
  if (boundary) {
    const turn = projectCounter(tx, 'turns')
    const done = projectCounter(tx, 'done')
    for (const row of demotable()) {
      const ref = lastRef(row.id)
      if (turn - (ref?.lastTurn ?? 0) >= MEMORY_BUDGET.demoteAfterTurns && done - (ref?.lastValue ?? 0) >= MEMORY_BUDGET.demoteAfterDone) {
        demote(tx, row, at)
        demoted.push(row.id)
      }
    }
  }
  // Phase 3: enabled Working habits share the hard cap, so the target shrinks by whatever they leave short of the soft one
  const target = prefixLineTarget(opts.habits)
  if (prefixLineTokens(admittedRows(tx)) > target) {
    // Least recently referenced first; never-referenced entries count as oldest
    const order = demotable().map(row => ({ row, ref: lastRef(row.id) }))
      .sort((a, b) => (a.ref?.lastTurn ?? -1) - (b.ref?.lastTurn ?? -1) || (a.ref?.lastAt ?? 0) - (b.ref?.lastAt ?? 0) || a.row.updatedAt - b.row.updatedAt || a.row.id.localeCompare(b.row.id))
    for (const { row } of order) {
      if (prefixLineTokens(admittedRows(tx)) <= target) break
      demote(tx, row, at)
      demoted.push(row.id)
    }
  }
  if (expired.length || demoted.length || staleChanged.length) emitState(tx, at)
  return { staleChanged, expired, demoted }
}
