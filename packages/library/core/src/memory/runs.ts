import { ulid, VisError } from '@vis/domain'
import {
  MEMORY_REASONS, MEMORY_RUN_LIMITS, memoryLinkKey, parseMemoryEntry,
  type MemoryAutoOrganize, type MemoryEntrySnapshot, type MemoryLinkRow, type MemoryQuoteSource, type MemoryRunBudget, type MemoryRunView, type MethodParams, type MethodResult,
} from '@vis/protocol'
import { and, assertOrganizable, desc, eq, handOverKeeps, inArray, or, spaceSchema as s, sql, type SpaceDb, type SpaceTx } from '@vis/storage'
import { requireAgentWriteSession } from '../state'
import { canonicalJson, memoryContentDigest } from './digest'
import {
  assertPrefixBudget, bump, changeEntry, emitState, entryRow, recordReferences, snapshotOf, visibleToAgents, worstCasePrefix, type EntryRow, type MemoryActor,
} from './entries'
import { forgetEntry } from './forget'
import { deleteLink, insertLink, readLink } from './links'
import { applyProposal, assertAcceptable, OPEN, participantsOf, proposalEvent, readProposalView, reviewOnly, writtenBy, type ProposalRow } from './proposals'
import { emitRun, runRow, type RunRow } from './run-state'
import { idList, rows } from './rows'

// -- The memory session ------------------------------------------------------------

/** Organize memory runs in a session linked to a work item, chosen like the library session. */
function requireMemorySession(tx: SpaceTx, sessionId: string) {
  const exists = tx.select({ id: s.sessions.id }).from(s.sessions).where(eq(s.sessions.id, sessionId)).get()
  if (!exists) throw VisError.of('not_found', 'memory.session_not_found', { sessionId }, 'The memory session does not exist in this project')
  // The same eligibility as the library session: unarchived, linked to a work item that is not being deleted
  return requireAgentWriteSession(tx, sessionId)
}

/** The configured memory session, or null when it is unset, archived or unlinked. */
export function usableMemorySession(tx: SpaceTx): string | null {
  const sessionId = tx.select().from(s.memoryState).get()?.sessionId
  if (!sessionId) return null
  try {
    requireMemorySession(tx, sessionId)
    return sessionId
  } catch (error) {
    if (error instanceof VisError) return null
    throw error
  }
}

function upsertState(tx: SpaceTx, set: Partial<Pick<typeof s.memoryState.$inferInsert, 'sessionId' | 'autoOrganize'>>) {
  // The row also holds confirmation: creating it here must leave confirmedAt null
  tx.insert(s.memoryState).values({ id: 1, confirmedAt: null, ...set }).onConflictDoUpdate({ target: s.memoryState.id, set }).run()
}

export function setMemorySession(tx: SpaceTx, sessionId: string | null, at: number) {
  if (sessionId !== null) requireMemorySession(tx, sessionId)
  upsertState(tx, { sessionId })
  emitState(tx, at)
}

// -- Milestone trigger -------------------------------------------------------------

function milestoneCounts(tx: SpaceTx, since: number) {
  const done = rows<{ n: number }>(tx, ['n'], sql`select count(*) as n from work_items where status = 'done' and status_changed_at > ${since}`)[0]!.n
  const accepted = tx.select({ n: sql<number>`count(*)` }).from(s.memoryProposals).where(sql`${s.memoryProposals.status} = 'accepted' and ${s.memoryProposals.resolvedAt} > ${since}`).get()!.n
  return { done, accepted }
}

/**
 * Enabling names the agent and model the run uses. The run happens in the memory session, so both must match it now:
 * the trigger never changes the session's configuration behind the author's back.
 */
export function setAutoOrganize(tx: SpaceTx, config: MethodParams<'memory.setAutoOrganize'>['autoOrganize'], at: number) {
  if (config === null) {
    upsertState(tx, { autoOrganize: null })
  } else {
    const sessionId = usableMemorySession(tx)
    if (!sessionId) throw VisError.of('invalid_params', 'memory.session_required', {}, 'Choose a memory session before enabling automatic runs')
    const session = tx.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()!
    if (session.agentKind !== config.agentKind || session.agentModel !== config.model) {
      throw VisError.of('invalid_params', 'memory.auto_session_mismatch', { agentKind: session.agentKind, model: session.agentModel ?? '' }, 'The memory session must use the chosen agent and model')
    }
    const previous = tx.select().from(s.memoryState).get()?.autoOrganize
    const stored: MemoryAutoOrganize = { ...config, since: { done: 0, accepted: 0, at }, ...(previous?.lastRunAt !== undefined ? { lastRunAt: previous.lastRunAt } : {}) }
    upsertState(tx, { autoOrganize: stored })
  }
  emitState(tx, at)
}

/**
 * Whether the milestone trigger is due now, from SQLite alone: N work items moved to done or M accepted proposals since
 * it was enabled or last ran, at most one run per project per day, and the memory session still matching the settings.
 * Idleness and the execution slot are the caller's to check, since they live outside space.db.
 */
export function dueAutoOrganize(tx: SpaceTx, at: number): { sessionId: string; config: MemoryAutoOrganize } | null {
  const config = tx.select().from(s.memoryState).get()?.autoOrganize
  if (!config) return null
  // The daily cap reads the runs themselves, reverted ones included, so switching the trigger off and on cannot reset it
  const recent = tx.select({ id: s.memoryRuns.id }).from(s.memoryRuns)
    .where(sql`${s.memoryRuns.trigger} = 'milestone' and ${s.memoryRuns.startedAt} > ${at - MEMORY_RUN_LIMITS.autoPerDayMs}`).get()
  if (recent || openRun(tx)) return null
  const sessionId = usableMemorySession(tx)
  if (!sessionId) return null
  const session = tx.select().from(s.sessions).where(eq(s.sessions.id, sessionId)).get()!
  if (session.agentKind !== config.agentKind || session.agentModel !== config.model) return null
  // A paused queue would keep the task message waiting, leaving a run open with no turn; a hand-over keeps the session for its task
  if (session.queuePaused || handOverKeeps(tx, sessionId)) return null
  const counts = milestoneCounts(tx, config.since.at)
  const due = (config.everyDone !== undefined && counts.done >= config.everyDone) || (config.everyAccepted !== undefined && counts.accepted >= config.everyAccepted)
  return due ? { sessionId, config } : null
}

/** Start a milestone run and restart the counters, in one transaction with the check. */
export function startAutoOrganizeRun(tx: SpaceTx, at: number): MemoryRunView | null {
  const due = dueAutoOrganize(tx, at)
  if (!due) return null
  const run = startMemoryRun(tx, { sessionId: due.sessionId, scope: { kind: 'since_last_run' }, budget: due.config.budget }, 'milestone', at)
  upsertState(tx, { autoOrganize: { ...due.config, since: { done: 0, accepted: 0, at }, lastRunAt: at } })
  return run
}

// -- Runs ---------------------------------------------------------------------------

export function readRunView(tx: SpaceTx, runId: string): MemoryRunView {
  const run = runRow(tx, runId)
  const proposals = tx.select().from(s.memoryProposals).where(eq(s.memoryProposals.runId, runId)).orderBy(desc(s.memoryProposals.createdAt), desc(s.memoryProposals.id)).all()
  const groups = rows<{ n: number }>(tx, ['n'], sql`select count(distinct group_id) as n from memory_run_changes where run_id = ${runId}`)[0]!.n
  return {
    runId: run.id, sessionId: run.sessionId, trigger: run.trigger, scope: run.scope, ...(run.turnId ? { turnId: run.turnId } : {}), budget: run.budget,
    startedAt: run.startedAt, ...(run.acceptedAt !== null ? { acceptedAt: run.acceptedAt } : {}), ...(run.revertedAt !== null ? { revertedAt: run.revertedAt } : {}),
    proposals: proposals.map(row => readProposalView(tx, row, 'ui')), changeGroups: groups,
  }
}

/** A run still open for proposals: neither accepted nor reverted. At most one exists per project. */
export function openRun(tx: SpaceTx): RunRow | undefined {
  return tx.select().from(s.memoryRuns).where(sql`${s.memoryRuns.acceptedAt} is null and ${s.memoryRuns.revertedAt} is null`).orderBy(desc(s.memoryRuns.startedAt)).get()
}

/**
 * The run starts in the session the author chose. Both checks happen in the creating transaction, so a second window
 * that changed the memory session or started its own run first gets a clear refusal instead of a run in another session.
 */
export function startMemoryRun(tx: SpaceTx, params: Pick<MethodParams<'memory.runStart'>, 'sessionId' | 'scope' | 'budget'>, trigger: RunRow['trigger'], at: number): MemoryRunView {
  const sessionId = usableMemorySession(tx)
  if (!sessionId) throw VisError.of('invalid_params', 'memory.session_required', {}, 'Choose a memory session before starting an Organize memory run')
  if (params.sessionId !== sessionId) throw VisError.of('revision_conflict', MEMORY_REASONS.sessionMismatch, {}, 'The memory session changed in another window; choose the session again')
  assertOrganizable(tx, sessionId)
  if (openRun(tx)) throw VisError.of('busy', MEMORY_REASONS.runAlreadyActive, {}, 'An Organize memory run is already open; accept or revert it first')
  // No work item id in the error: the author sees a plain message and never an internal id
  if (params.scope.kind === 'work_item' && !tx.select({ id: s.workItems.id }).from(s.workItems).where(eq(s.workItems.id, params.scope.workItemId)).get()) {
    throw VisError.of('not_found', 'memory.work_item_not_found', {}, 'The selected work item no longer exists')
  }
  const budget: MemoryRunBudget = {
    maxItems: params.budget.maxItems ?? MEMORY_RUN_LIMITS.maxItems, maxChars: params.budget.maxChars ?? MEMORY_RUN_LIMITS.maxChars,
    ...(params.budget.tokenCap !== undefined ? { tokenCap: params.budget.tokenCap } : {}), turnMs: MEMORY_RUN_LIMITS.turnMs, usedItems: 0, usedChars: 0,
  }
  const id = `mrun_${ulid(at)}`
  tx.insert(s.memoryRuns).values({ id, sessionId, trigger, scope: params.scope, budget, startedAt: at }).run()
  emitRun(tx, id, at)
  emitState(tx, at)
  return readRunView(tx, id)
}

export function listMemoryRuns(tx: SpaceTx, params: MethodParams<'memory.runList'>): MethodResult<'memory.runList'> {
  // Runs with open proposals are listed whatever their age, so an older bundle never drops out of review
  const open = params.open ? sql`exists (select 1 from memory_proposals p where p.run_id = ${s.memoryRuns.id} and p.status in ('pending', 'conflict'))` : undefined
  const anchor = params.before ? tx.select().from(s.memoryRuns).where(eq(s.memoryRuns.id, params.before)).get() : undefined
  if (params.before && !anchor) return { runs: [] }
  const older = anchor ? sql`(${s.memoryRuns.startedAt} < ${anchor.startedAt} or (${s.memoryRuns.startedAt} = ${anchor.startedAt} and ${s.memoryRuns.id} < ${anchor.id}))` : undefined
  const found = tx.select({ id: s.memoryRuns.id }).from(s.memoryRuns).where(and(open, older)).orderBy(desc(s.memoryRuns.startedAt), desc(s.memoryRuns.id)).limit(params.limit).all()
  return { runs: found.map(row => readRunView(tx, row.id)) }
}

/** The request id the UI (or the milestone trigger) sends a run's task message with. */
export const memoryRunMessageRequestId = (runId: string) => `memory-message-${runId}`
/** Whether a message is sent for a run: the author pressed Organize, but the turn is the organizer's (RFC 0062). */
export const isMemoryRunMessage = (tx: SpaceTx, sessionId: string, requestId: string) => tx.select({ id: s.memoryRuns.id }).from(s.memoryRuns).where(eq(s.memoryRuns.sessionId, sessionId)).all().some(run => memoryRunMessageRequestId(run.id) === requestId)

/**
 * Bind the organizer turn: the turn started by the run's own task message or a retry of it. Called when a turn is
 * packed, so the broader read scope applies from the turn's first tool call and never to any other turn of the session.
 * A run already bound to an earlier turn of the same chain moves to the new one: Retry exists only because that turn's
 * dispatch failed, and the retried turn must carry the scope and the time limit. Returns the run only when the binding
 * changed, so the caller installs one timer per bound turn.
 */
export function bindRunTurn(tx: SpaceTx, input: { sessionId: string; turnId: string }): RunRow | undefined {
  const turn = tx.select({ messageId: s.turns.messageId }).from(s.turns).where(eq(s.turns.id, input.turnId)).get()
  if (!turn?.messageId) return undefined
  const open = tx.select().from(s.memoryRuns).where(and(eq(s.memoryRuns.sessionId, input.sessionId), sql`${s.memoryRuns.revertedAt} is null and ${s.memoryRuns.acceptedAt} is null`)).all()
  const run = runOfMessage(tx, turn.messageId, open)
  if (!run || run.turnId === input.turnId) return undefined
  tx.update(s.memoryRuns).set({ turnId: input.turnId }).where(eq(s.memoryRuns.id, run.id)).run()
  return { ...run, turnId: input.turnId }
}

function runOfMessage(tx: SpaceTx, messageId: string, runs: RunRow[]): RunRow | undefined {
  const root = runs.length ? rootMessageId(tx, messageId) : undefined
  return root === undefined ? undefined : runs.find(run => {
    const sent = tx.select().from(s.idempotencyKeys).where(and(eq(s.idempotencyKeys.requestId, memoryRunMessageRequestId(run.id)), eq(s.idempotencyKeys.method, 'session.sendMessage'))).get()
    return (sent?.result as { messageId?: string } | null)?.messageId === root
  })
}

/** Whether this message is the task of any run, or a retried copy of one: it never becomes part of a hand-over (RFC 0062). */
export const isOrganizerMessage = (tx: SpaceTx, sessionId: string, messageId: string) =>
  runOfMessage(tx, messageId, tx.select().from(s.memoryRuns).where(eq(s.memoryRuns.sessionId, sessionId)).all()) !== undefined

/** Hops a retry chain may take back to its first message; far beyond any author's patience, short of a corrupt loop. */
const RETRY_CHAIN_LIMIT = 500

/**
 * The first message of a retry chain: Retry withdraws a message and queues a copy under a new id, recorded in its
 * receipt. The receipts are read once and walked in memory, so a long chain costs one query.
 */
export function rootMessageId(tx: SpaceTx, messageId: string): string | undefined {
  const withdrawnBy = new Map(rows<{ messageId: string; withdrawn: string }>(tx, ['messageId', 'withdrawn'], sql`select json_extract(result, '$.messageId') as messageId,
    json_extract(result, '$.withdrawnMessageId') as withdrawn from idempotency_keys where method = 'session.retryMessage'`).map(row => [row.messageId, row.withdrawn]))
  const seen = new Set<string>()
  let id = messageId
  while (withdrawnBy.has(id)) {
    if (seen.has(id) || seen.size >= RETRY_CHAIN_LIMIT) return undefined
    seen.add(id)
    id = withdrawnBy.get(id)!
  }
  return id
}

/** The open run whose organizer turn this is; any other turn of the session reads with normal visibility. */
export function organizerRun(tx: SpaceTx, turnId: string): RunRow | undefined {
  return tx.select().from(s.memoryRuns).where(and(eq(s.memoryRuns.turnId, turnId), sql`${s.memoryRuns.acceptedAt} is null and ${s.memoryRuns.revertedAt} is null`)).get()
}

/** Refuse a read once the run's input allowance is spent, before anything is searched. */
export function assertRunBudgetLeft(run: RunRow) {
  const budget = run.budget
  if (budget.usedItems >= budget.maxItems || budget.usedChars >= budget.maxChars) {
    throw VisError.of('quota_exceeded', MEMORY_REASONS.runBudget, { maxItems: budget.maxItems, maxChars: budget.maxChars, usedItems: budget.usedItems, usedChars: budget.usedChars },
      'The Organize memory run has used its input allowance; propose from what you have read')
  }
}

/** Charge one read to the run's input allowance; a read past it is refused and charges nothing. */
export function chargeRunBudget(tx: SpaceTx, run: RunRow, items: number, chars: number): MemoryRunBudget {
  const budget = runRow(tx, run.id).budget
  const next = { ...budget, usedItems: budget.usedItems + items, usedChars: budget.usedChars + chars }
  if (next.usedItems > budget.maxItems || next.usedChars > budget.maxChars) {
    throw VisError.of('quota_exceeded', MEMORY_REASONS.runBudget, { maxItems: budget.maxItems, maxChars: budget.maxChars, usedItems: budget.usedItems, usedChars: budget.usedChars },
      'The Organize memory run has used its input allowance; propose from what you have read')
  }
  tx.update(s.memoryRuns).set({ budget: next }).where(eq(s.memoryRuns.id, run.id)).run()
  return next
}

/**
 * Charge one search to the run: keep hits, newest first, while they fit what is left of the allowance, and charge only
 * those. A read that matched something but can keep nothing is refused, so the organizer learns the allowance is spent.
 */
export function chargeRunRead(tx: SpaceTx, runId: string, snippets: readonly string[]): { kept: number; budget: MemoryRunBudget } {
  const run = runRow(tx, runId)
  const { budget } = run
  let kept = 0
  let chars = 0
  for (const snippet of snippets) {
    if (budget.usedItems + kept + 1 > budget.maxItems || budget.usedChars + chars + snippet.length > budget.maxChars) break
    kept += 1
    chars += snippet.length
  }
  if (snippets.length && !kept) assertRunBudgetLeft({ ...run, budget: { ...budget, usedItems: budget.maxItems } })
  return { kept, budget: chargeRunBudget(tx, run, kept, chars) }
}

/** Lower time bound of a since_last_run scope: the previous accepted run's start, or none. */
export function runLowerBound(tx: SpaceTx, run: RunRow): number | null {
  if (run.scope.kind !== 'since_last_run') return null
  return tx.select({ at: s.memoryRuns.startedAt }).from(s.memoryRuns)
    .where(sql`${s.memoryRuns.acceptedAt} is not null and ${s.memoryRuns.revertedAt} is null and ${s.memoryRuns.startedAt} < ${run.startedAt}`)
    .orderBy(desc(s.memoryRuns.startedAt)).get()?.at ?? null
}

// -- Accept -------------------------------------------------------------------------

/**
 * Run changes are local, so an entry's before and after also keep its verified quote source; a revert then restores the
 * provenance with the words. Revisions stay portable and never carry it.
 */
type RunEntrySnapshot = MemoryEntrySnapshot & { authorQuoteSource?: MemoryQuoteSource | null }
type Snapshot = RunEntrySnapshot | MemoryLinkRow | null
const runSnapshot = (tx: SpaceTx, row: EntryRow): RunEntrySnapshot => ({ ...snapshotOf(tx, row), authorQuoteSource: row.authorQuoteSource ?? null })
// A change recorded before quote sources were kept compares as if it had none
const normalized = (a: Snapshot) => (a && 'kind' in a ? { ...a, authorQuoteSource: a.authorQuoteSource ?? null } : a)
const same = (a: Snapshot, b: Snapshot) => canonicalJson(normalized(a)) === canonicalJson(normalized(b))

function linksTouching(tx: SpaceTx, entryIds: readonly string[]): Map<string, MemoryLinkRow> {
  if (!entryIds.length) return new Map()
  const found = tx.select().from(s.memoryLinks).where(or(inArray(s.memoryLinks.fromId, [...entryIds]), inArray(s.memoryLinks.toId, [...entryIds]))).all()
  return new Map(found.map(link => [memoryLinkKey(link), link]))
}

function recordChange(tx: SpaceTx, runId: string, groupId: string, subjectKind: 'entry' | 'link', subjectId: string, before: Snapshot, after: Snapshot) {
  // One row per subject per run: a subject changed twice in one run could not revert as two independent units
  const taken = tx.select({ id: s.memoryRunChanges.groupId }).from(s.memoryRunChanges)
    .where(and(eq(s.memoryRunChanges.runId, runId), eq(s.memoryRunChanges.subjectKind, subjectKind), eq(s.memoryRunChanges.subjectId, subjectId))).get()
  if (taken) throw VisError.of('invalid_params', MEMORY_REASONS.runOverlap, { subjectKind, subjectId, groupId: taken.id }, 'Two accepted proposals of this run touch the same entry or link; accept one of them')
  tx.insert(s.memoryRunChanges).values({ runId, groupId, subjectKind, subjectId, before: before as MemoryEntrySnapshot | MemoryLinkRow | null, after: after as MemoryEntrySnapshot | MemoryLinkRow | null }).run()
}

type AcceptItem = MethodParams<'memory.runAccept'>['items'][number]

/**
 * Apply one run proposal and record it as one change group: before and after of every entry and every link it touched,
 * including the edges a merge moved. Overlap with another group of the run is refused, so revert units stay independent.
 */
function acceptRunProposal(tx: SpaceTx, run: RunRow, row: ProposalRow, item: Omit<AcceptItem, 'proposalId'>, actor: MemoryActor, at: number, changedInBatch: Set<string> = new Set()) {
  const input = { edits: item.edits ?? {}, status: item.status, reviewed: item.reviewed ?? [] }
  const { edited } = assertAcceptable(tx, row, input, at, changedInBatch)
  const participants = participantsOf(row)
  const written = new Set(writtenBy(row))
  const before = new Map(participants.map(id => [id, runSnapshot(tx, entryRow(tx, id))]))
  const linksBefore = linksTouching(tx, participants)
  const resolved = applyProposal(tx, row, input, actor, at)
  const touched = [...new Set([...participants, resolved.id])]
  for (const id of touched) {
    const was = before.get(id) ?? null
    const now = runSnapshot(tx, entryRow(tx, id))
    // Every entry the proposal wrote gets a drift guard, also a merge target whose wording stayed the same: editing it
    // afterwards must keep the whole merge, or a revert would revive the duplicates behind the author's edit
    if (!same(was, now) || written.has(id)) {
      recordChange(tx, run.id, row.id, 'entry', id, was, now)
      changedInBatch.add(id)
    }
  }
  const linksAfter = linksTouching(tx, touched)
  for (const key of new Set([...linksBefore.keys(), ...linksAfter.keys()])) {
    const was = linksBefore.get(key) ?? null
    const now = linksAfter.get(key) ?? null
    if (!same(was, now)) recordChange(tx, run.id, row.id, 'link', key, was, now)
  }
  if (resolved.status === 'pinned') recordReferences(tx, [resolved.id], at, 'referenced')
  tx.update(s.memoryProposals).set({ status: 'accepted', resolvedAt: at, resolvedEntryId: resolved.id }).where(eq(s.memoryProposals.id, row.id)).run()
  proposalEvent(tx, row.id, 'accepted', at)
  bump(tx, 'proposal', 'run', edited ? 'edited_accepted' : 'accepted', at)
  return { proposalId: row.id, entryId: resolved.id }
}

function runProposal(tx: SpaceTx, runId: string, proposalId: string): ProposalRow {
  const row = tx.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, proposalId)).get()
  if (!row || row.runId !== runId) throw VisError.of('not_found', 'memory.proposal_not_found', { proposalId }, 'The proposal is not part of this Organize memory run')
  if (!(OPEN as readonly string[]).includes(row.status)) throw VisError.of('already_resolved', MEMORY_REASONS.proposalResolved, { status: row.status }, 'The memory proposal is no longer open')
  return row
}

/**
 * Bundle accept: every selected proposal applies, or none does. The first accept closes the run to new proposals.
 * Individual review is explicit: a bulk request is refused whole when any item needs it now, judged from current locks,
 * kinds, the author's edits and the edges a merge would move, never from what the bundle showed when it loaded.
 */
export function acceptMemoryRun(tx: SpaceTx, params: MethodParams<'memory.runAccept'>, at: number) {
  const run = runRow(tx, params.runId)
  if (run.revertedAt !== null) throw VisError.of('invalid_transition', MEMORY_REASONS.runReverted, { runId: run.id }, 'The Organize memory run was reverted')
  const ids = params.items.map(item => item.proposalId)
  if (new Set(ids).size !== ids.length) throw VisError.of('invalid_params', MEMORY_REASONS.runOverlap, {}, 'A proposal is selected twice')
  const selected = params.items.map(item => ({ item, row: runProposal(tx, run.id, item.proposalId) }))
  if (params.mode === 'bulk' && selected.some(({ item, row }) => reviewOnly(tx, row, item.edits ?? {}))) {
    throw VisError.of('forbidden', MEMORY_REASONS.reviewOnlyRequired, {}, 'A selected proposal now touches a do_not or locked entry; review and accept it on its own')
  }
  // Every item is checked against what the author saw for it before the first one applies
  for (const { item, row } of selected) assertAcceptable(tx, row, { edits: item.edits ?? {}, status: item.status, reviewed: item.reviewed ?? [] }, at)
  const changed = new Set<string>()
  const accepted = selected.map(({ item, row }) => acceptRunProposal(tx, run, row, item, { kind: 'user' }, at, changed))
  if (run.acceptedAt === null) tx.update(s.memoryRuns).set({ acceptedAt: at }).where(eq(s.memoryRuns.id, run.id)).run()
  emitRun(tx, run.id, at)
  return accepted
}

/**
 * The power-user option: duplicate merges where every participant and the result are production_note entries apply as
 * they arrive, as system revisions, and stay in the run so a revert undoes them. Anything else, including anything the
 * hard locks make review-only, waits for the author. A merge that cannot apply as proposed stays pending.
 */
export function autoApplyProductionMerges(tx: SpaceTx, runId: string, proposalIds: readonly string[], at: number, habits = 0): string[] {
  const run = runRow(tx, runId)
  if (run.trigger !== 'milestone' || !tx.select().from(s.memoryState).get()?.autoOrganize?.autoMergeProductionNotes) return []
  const applied: string[] = []
  for (const id of new Set(proposalIds)) {
    const row = tx.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, id)).get()
    if (!row || row.runId !== run.id || row.action !== 'merge' || row.status !== 'pending' || row.payload.entry?.kind !== 'production_note' || reviewOnly(tx, row)) continue
    const participants = participantsOf(row).map(pid => entryRow(tx, pid))
    if (participants.some(entry => entry.kind !== 'production_note')) continue
    const reviewed = participants.map(entry => ({ entryId: entry.id, contentDigest: memoryContentDigest(snapshotOf(tx, entry)) }))
    try {
      // A nested transaction is a savepoint: a merge that fails half way, or one that would push the always-loaded block
      // past its hard cap, leaves nothing behind and stays pending for the author
      nested(tx)(inner => {
        const before = visibleToAgents(inner) ? worstCasePrefix(inner, habits) : Infinity
        acceptRunProposal(inner, run, row, { reviewed }, { kind: 'system' }, at)
        assertPrefixBudget(inner, before, habits)
      })
      applied.push(id)
    } catch (error) {
      if (!(error instanceof VisError)) throw error
    }
  }
  if (applied.length) emitRun(tx, run.id, at)
  return applied
}

// -- Revert -------------------------------------------------------------------------

function nested(tx: SpaceTx): SpaceDb['transaction'] {
  const { transaction } = tx as SpaceTx & Partial<Pick<SpaceDb, 'transaction'>>
  if (!transaction) throw new Error('Auto-apply requires a SQLite transaction')
  return transaction.bind(tx) as SpaceDb['transaction']
}

type ChangeRow = typeof s.memoryRunChanges.$inferSelect

function currentOf(tx: SpaceTx, change: ChangeRow): Snapshot {
  if (change.subjectKind === 'link') {
    const after = (change.after ?? change.before) as MemoryLinkRow | null
    return after ? readLink(tx, after) ?? null : null
  }
  const row = tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, change.subjectId)).get()
  return row ? runSnapshot(tx, row) : null
}

/** Something built on an entry the group created that the group itself did not record: the author's work since. */
function hasDependents(tx: SpaceTx, entryId: string, group: readonly ChangeRow[]): boolean {
  const recordedLinks = new Set(group.filter(change => change.subjectKind === 'link' && change.after).map(change => change.subjectId))
  if ([...linksTouching(tx, [entryId]).keys()].some(key => !recordedLinks.has(key))) return true
  const recordedEntries = new Set(group.filter(change => change.subjectKind === 'entry').map(change => change.subjectId))
  if (tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries).where(eq(s.memoryEntries.supersededBy, entryId)).all().some(row => !recordedEntries.has(row.id))) return true
  const { groupId, runId } = group[0]!
  // Any other proposal about the entry, resolved ones included, is review history the Forget cleanup would erase; only
  // this run's own proposals that the revert just withdrew do not count
  return rows<{ id: string }>(tx, ['id'], sql`select id from memory_proposals where id <> ${groupId}
    and not (run_id is not null and run_id = ${runId} and status = 'withdrawn')
    and (target_entry_id = ${entryId} or resolved_entry_id = ${entryId} or json_extract(payload, '$.link.toId') = ${entryId}
      or exists (select 1 from json_each(payload, '$.mergeEntryIds') m where json_extract(m.value, '$.entryId') = ${entryId}))`).length > 0
}

function restoreEntry(tx: SpaceTx, id: string, snap: RunEntrySnapshot, at: number) {
  const content = parseMemoryEntry({ kind: snap.kind, title: snap.title, statement: snap.statement, rationale: snap.rationale, ...(snap.authorQuote ? { authorQuote: snap.authorQuote } : {}),
    rejectedOptions: snap.rejectedOptions, scopeTags: snap.scopeTags })
  changeEntry(tx, entryRow(tx, id), {
    content, anchors: snap.anchors, status: snap.status, locked: snap.locked, supersededBy: snap.supersededBy,
    authorQuoteSource: snap.authorQuote ? snap.authorQuoteSource ?? null : null,
  }, { kind: 'user' }, at, 'Revert Organize memory run')
}

/**
 * One-click undo. Pending proposals are withdrawn; accepted groups undo newest first, each as a unit, and only when
 * every subject still equals its after, none was forgotten, and nothing was built on an entry the group created.
 * Skipped groups are reported; online proposals are never touched.
 */
export function revertMemoryRun(tx: SpaceTx, params: MethodParams<'memory.runRevert'>, at: number) {
  const run = runRow(tx, params.runId)
  if (run.revertedAt !== null) throw VisError.of('invalid_transition', MEMORY_REASONS.runReverted, { runId: run.id }, 'The Organize memory run was already reverted')
  const withdrawn = tx.select({ id: s.memoryProposals.id }).from(s.memoryProposals).where(and(eq(s.memoryProposals.runId, run.id), inArray(s.memoryProposals.status, [...OPEN]))).all().map(row => row.id)
  for (const id of withdrawn) {
    tx.update(s.memoryProposals).set({ status: 'withdrawn', resolvedAt: at }).where(eq(s.memoryProposals.id, id)).run()
    proposalEvent(tx, id, 'withdrawn', at)
    bump(tx, 'proposal', 'run', 'withdrawn', at)
  }
  const changes = tx.select().from(s.memoryRunChanges).where(eq(s.memoryRunChanges.runId, run.id)).all()
  const groups = [...new Set(changes.map(change => change.groupId))].sort().reverse()
  const reverted: string[] = []
  const skipped: { groupId: string; reason: 'drifted' | 'forgotten' | 'dependents' }[] = []
  for (const groupId of groups) {
    const group = changes.filter(change => change.groupId === groupId)
    if (group.some(change => change.forgotten)) { skipped.push({ groupId, reason: 'forgotten' }); continue }
    if (group.some(change => !same(currentOf(tx, change), change.after as Snapshot))) { skipped.push({ groupId, reason: 'drifted' }); continue }
    const created = group.filter(change => change.subjectKind === 'entry' && change.before === null)
    if (created.some(change => hasDependents(tx, change.subjectId, group))) { skipped.push({ groupId, reason: 'dependents' }); continue }
    // Links the group created go first, then entries return to their before, then run-created entries leave through
    // the Forget cleanup, and finally removed links come back where both ends still exist
    for (const change of group.filter(c => c.subjectKind === 'link' && c.before === null)) deleteLink(tx, change.after as MemoryLinkRow, at)
    for (const change of group.filter(c => c.subjectKind === 'entry' && c.before !== null)) restoreEntry(tx, change.subjectId, change.before as RunEntrySnapshot, at)
    for (const change of created) forgetEntry(tx, change.subjectId, at)
    for (const change of group.filter(c => c.subjectKind === 'link' && c.before !== null)) {
      const link = change.before as MemoryLinkRow
      const ends = tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries).where(sql`${s.memoryEntries.id} in (${idList([link.fromId, link.toId])})`).all()
      if (change.after !== null) deleteLink(tx, change.after as MemoryLinkRow, at)
      if (ends.length === 2) insertLink(tx, link, at)
    }
    reverted.push(groupId)
  }
  tx.update(s.memoryRuns).set({ revertedAt: at }).where(eq(s.memoryRuns.id, run.id)).run()
  emitRun(tx, run.id, at)
  return { withdrawn, reverted, skipped }
}

