import { ulid, VisError } from '@vis/domain'
import {
  applyMemoryEdits, MEMORY_LIMITS, MEMORY_REASONS, parseMemoryEntry,
  type MemoryEntryContent, type MemoryEntryEdits, type MemoryEntryView, type MemoryForgotten, type MemoryProposalView, type MemoryQuoteSource, type MemoryStatus,
  type MethodParams, type MethodResult,
} from '@vis/protocol'
import { and, appendEvent, desc, eq, inArray, isNull, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { resolveAnchors } from './anchors'
import { memoryContentDigest, proposalFingerprint } from './digest'
import {
  assertNoSecret, assertUnlocked, bump, changeEntry, confirmOnFirstWrite, contentOf, entryRow, entryTexts, insertEntry, readEntryView, recordReferences, snapshotOf,
  visibleToAgents, type EntryRow, type MemoryActor, type MemoryCaller,
} from './entries'
import { deleteLink, insertLink, linksOf, readLink } from './links'
import { conflictKey } from './proposals-shared'
import { emitRun, requireActiveMemoryRun } from './run-state'
import { rows } from './rows'
import { proposalLapsed } from './sweep'

export type ProposalRow = typeof s.memoryProposals.$inferSelect
export const OPEN = ['pending', 'conflict'] as const
const isOpen = (status: string) => (OPEN as readonly string[]).includes(status)

/** Telemetry lane: online proposals and run proposals are counted apart. */
export const laneOf = (row: { runId: string | null }) => (row.runId ? 'run' : 'online')

export function proposalEvent(tx: SpaceTx, id: string, status: ProposalRow['status'], at: number) {
  appendEvent(tx, { type: 'memory.proposalChanged', entityType: 'memoryProposal', entityId: id, payload: { proposalId: id, status } }, at)
}

function openProposals(tx: SpaceTx, runId?: string | null): ProposalRow[] {
  const lane = runId === undefined ? undefined : runId === null ? isNull(s.memoryProposals.runId) : eq(s.memoryProposals.runId, runId)
  return tx.select().from(s.memoryProposals).where(and(inArray(s.memoryProposals.status, [...OPEN]), lane)).orderBy(s.memoryProposals.createdAt, s.memoryProposals.id).all()
}

/** Every existing entry a proposal names: its target, the duplicates a merge folds in, and the far end of a link. */
export function participantsOf(row: Pick<ProposalRow, 'targetEntryId' | 'payload'>): string[] {
  return [...new Set([row.targetEntryId, ...(row.payload.mergeEntryIds ?? []).map(source => source.entryId), row.payload.link?.toId].filter((id): id is string => !!id))]
}

/** Entries whose content the proposal writes or whose status it changes; a link writes neither of its ends. */
export function writtenBy(row: Pick<ProposalRow, 'action' | 'targetEntryId' | 'payload'>): string[] {
  if (row.action === 'link' || !row.targetEntryId) return []
  return [row.targetEntryId, ...(row.payload.mergeEntryIds ?? []).map(source => source.entryId)]
}

/** Content changed after the revision the proposer read; status-only changes such as a demotion do not count. */
function contentDrifted(tx: SpaceTx, entryId: string, baseRevision: number | null): boolean {
  const target = tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, entryId)).get()
  if (!target || baseRevision === null) return true
  if (target.revision === baseRevision) return false
  const base = tx.select().from(s.memoryRevisions).where(and(eq(s.memoryRevisions.entryId, target.id), eq(s.memoryRevisions.revision, baseRevision))).get()
  return !base || memoryContentDigest(base.snapshot) !== memoryContentDigest(snapshotOf(tx, target))
}

/** A link leaves both entries' content alone, so only content-writing proposals need a recheck. */
function needsRecheck(tx: SpaceTx, row: ProposalRow): boolean {
  if (!isOpen(row.status) || row.action === 'create' || row.action === 'link') return false
  if (!row.targetEntryId) return true
  return contentDrifted(tx, row.targetEntryId, row.baseRevision) || (row.payload.mergeEntryIds ?? []).some(source => contentDrifted(tx, source.entryId, source.baseRevision))
}

/**
 * Entries at the far end of an edge a merge would move: a duplicate's links are rewritten onto the target, so the
 * entry on the other side gets a changed dependency without being a participant.
 */
function movedEdgeEnds(tx: SpaceTx, row: Pick<ProposalRow, 'action' | 'targetEntryId' | 'payload'>): string[] {
  if (row.action !== 'merge') return []
  const duplicates = new Set((row.payload.mergeEntryIds ?? []).map(source => source.entryId))
  return [...duplicates].flatMap(id => linksOf(tx, id).map(link => (link.fromId === id ? link.toId : link.fromId)))
    .filter(id => !duplicates.has(id) && id !== row.targetEntryId)
}

/**
 * Tier B hard lock: anything touching a do_not or locked entry is never preselected and never auto-applied. Touching
 * covers the participants, an author edit that turns the result into a do_not, and every edge a merge would move,
 * judged from the current locks and kinds each time it is asked.
 */
export function reviewOnly(tx: SpaceTx, row: Pick<ProposalRow, 'action' | 'targetEntryId' | 'payload'>, edits: MemoryEntryEdits = {}): boolean {
  if (row.payload.entry?.kind === 'do_not' || edits.kind === 'do_not') return true
  const ids = [...new Set([...participantsOf(row), ...movedEdgeEnds(tx, row)])]
  if (!ids.length) return false
  return !!tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries)
    .where(and(inArray(s.memoryEntries.id, ids), sql`(${s.memoryEntries.kind} = 'do_not' or ${s.memoryEntries.locked} = 1)`)).get()
}

export function readProposalView(tx: SpaceTx, row: ProposalRow, caller: MemoryCaller): MemoryProposalView {
  let conflictsWith: string[] | undefined
  if (caller === 'ui' && row.status === 'conflict') {
    const key = conflictKey(row)
    conflictsWith = openProposals(tx, row.runId).filter(other => other.id !== row.id && other.sessionId !== row.sessionId && conflictKey(other).some(k => key.includes(k))).map(other => other.id)
  }
  return {
    proposalId: row.id, sessionId: row.sessionId, ...(row.turnId ? { turnId: row.turnId } : {}), action: row.action,
    ...(row.targetEntryId ? { targetEntryId: row.targetEntryId } : {}), ...(row.baseRevision !== null ? { baseRevision: row.baseRevision } : {}),
    ...(row.payload.entry ? { entry: row.payload.entry } : {}), ...(row.payload.authorQuoteSource ? { authorQuoteSource: row.payload.authorQuoteSource } : {}),
    reason: row.reason, status: row.status, endorsements: row.endorsements.length, needsRecheck: needsRecheck(tx, row),
    ...(conflictsWith ? { conflictsWith } : {}),
    ...(row.runId ? { runId: row.runId, reviewOnly: reviewOnly(tx, row) } : {}), ...(row.group ? { group: row.group } : {}),
    ...(row.payload.mergeEntryIds ? { mergeEntryIds: row.payload.mergeEntryIds } : {}), ...(row.payload.link ? { link: row.payload.link } : {}),
    ...(row.resolvedEntryId ? { resolvedEntryId: row.resolvedEntryId } : {}), ...(row.rejectReason ? { rejectReason: row.rejectReason } : {}),
    createdAt: row.createdAt, ...(row.resolvedAt !== null ? { resolvedAt: row.resolvedAt } : {}),
  }
}

/**
 * An agent's quote must be a verbatim part of a body the author typed themselves. Work deliveries, product task
 * messages and generated notices are recorded as not author input at send time, so they can never certify a quote.
 */
function verifyQuote(tx: SpaceTx, quote: string, source: MemoryQuoteSource | undefined) {
  const body = !source ? undefined : source.source === 'message'
    ? tx.select({ body: s.messages.text }).from(s.messages).where(and(eq(s.messages.id, source.id), eq(s.messages.authorInput, true))).get()?.body
    : tx.select({ body: s.workMessages.body }).from(s.workMessages).where(and(eq(s.workMessages.id, source.id), eq(s.workMessages.authorInput, true))).get()?.body
  if (body === undefined || !body.includes(quote)) throw VisError.of('invalid_params', MEMORY_REASONS.quoteUnverified, {}, 'The quote is not a verbatim part of a message the author wrote')
}

/** Online proposals and endorsements this turn; run proposals have their own per-run cap. */
function turnUsage(tx: SpaceTx, turnId: string): number {
  const created = tx.select({ n: sql<number>`count(*)` }).from(s.memoryProposals).where(and(eq(s.memoryProposals.turnId, turnId), isNull(s.memoryProposals.runId))).get()!.n
  const endorsed = rows<{ n: number }>(tx, ['n'], sql`select count(*) as n from memory_proposals p, json_each(p.endorsements) e where json_extract(e.value, '$.turnId') = ${turnId}`)[0]!.n
  return created + endorsed
}

/** An existing entry an agent may name in a proposal: visible, and neither superseded nor archived. */
function openEntry(tx: SpaceTx, entryId: string): EntryRow {
  const row = tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, entryId)).get()
  if (!row || !visibleToAgents(tx)) throw VisError.of('not_found', 'memory.entry_not_found', { entryId }, 'The memory entry does not exist')
  if (row.status === 'superseded' || row.status === 'archived') throw VisError.of('invalid_transition', 'memory.target_closed', { entryId: row.id }, 'The memory entry is superseded or archived')
  return row
}

export type ProposeContext = { sessionId: string; turnId: string; agentKind: string }

export function proposeMemory(tx: SpaceTx, ctx: ProposeContext, params: MethodParams<'memory.propose'>, at: number): MethodResult<'memory.propose'> {
  const run = params.runId ? requireActiveMemoryRun(tx, params.runId, ctx.sessionId) : undefined
  const runId = run?.id ?? null
  if (run) {
    if (params.proposals.some(input => !input.group)) throw VisError.of('invalid_params', 'memory.group_required', {}, 'Every proposal of an Organize memory run needs a group')
    // Every proposal the run ever received counts, superseded ones included, so revising cannot grow the bundle
    const used = tx.select({ n: sql<number>`count(*)` }).from(s.memoryProposals).where(eq(s.memoryProposals.runId, run.id)).get()!.n
    if (used + params.proposals.length > MEMORY_LIMITS.runProposals) {
      throw VisError.of('quota_exceeded', MEMORY_REASONS.proposalLimit, { limit: MEMORY_LIMITS.runProposals }, 'An Organize memory run holds at most 30 proposals')
    }
  } else {
    if (params.proposals.some(input => input.group)) throw VisError.of('invalid_params', 'memory.group_outside_run', {}, 'group is only for proposals of an Organize memory run')
    // Outside a run, at most one proposal per turn, counting endorsements folded into another session's proposal
    if (turnUsage(tx, ctx.turnId) + params.proposals.length > MEMORY_LIMITS.proposalsPerTurn) {
      throw VisError.of('quota_exceeded', MEMORY_REASONS.proposalLimit, { limit: MEMORY_LIMITS.proposalsPerTurn }, 'Only one memory proposal per turn; propose the most important change')
    }
  }
  const lane = run ? 'run' : 'online'
  const results: MethodResult<'memory.propose'>['proposals'] = []
  for (const input of params.proposals) {
    const entry: MemoryEntryContent | undefined = input.entry ? parseMemoryEntry(input.entry) : undefined
    assertNoSecret([input.reason, ...(entry ? entryTexts(entry) : [])])
    if (entry?.authorQuote !== undefined) verifyQuote(tx, entry.authorQuote, input.authorQuoteSource)
    if (input.targetEntryId) {
      const target = openEntry(tx, input.targetEntryId)
      if (input.action === 'archive' && target.locked) throw VisError.of('forbidden', MEMORY_REASONS.locked, { entryId: target.id }, 'The author locked this memory entry')
    }
    // A merge closes its duplicates as superseded, which a locked entry refuses, so it is refused now like archive
    for (const source of input.mergeEntryIds ?? []) {
      const duplicate = openEntry(tx, source.entryId)
      if (duplicate.locked) throw VisError.of('forbidden', MEMORY_REASONS.locked, { entryId: duplicate.id }, 'The author locked this memory entry')
    }
    if (input.link) openEntry(tx, input.link.toId)
    // Anchors must point at real targets now; resolution happens again on accept
    if (entry) resolveAnchors(tx, entry.anchors)
    const fingerprint = proposalFingerprint({ action: input.action, targetEntryId: input.targetEntryId, entry, mergeEntryIds: input.mergeEntryIds, link: input.link })
    const open = openProposals(tx, runId)
    const payload = {
      ...(entry ? { entry } : {}), ...(input.authorQuoteSource ? { authorQuoteSource: input.authorQuoteSource } : {}),
      ...(input.mergeEntryIds ? { mergeEntryIds: input.mergeEntryIds } : {}), ...(input.link ? { link: input.link } : {}),
    }
    const cited = participantsOf({ targetEntryId: input.targetEntryId ?? null, payload })
    if (cited.length) recordReferences(tx, cited, at, 'cited')
    bump(tx, 'agent', ctx.agentKind, 'propose', at)

    const keys = conflictKey({ action: input.action, targetEntryId: input.targetEntryId ?? null, payload })
    // Within one session the newer proposal replaces the older one on the same target, also when the newer one
    // endorses another session's wording: the session changed its mind, so its old alternative leaves the conflict.
    // Lanes never mix: a run proposal does not replace an online one, so reverting the run leaves online work alone.
    for (const old of open.filter(row => row.sessionId === ctx.sessionId && (row.fingerprint === fingerprint || conflictKey(row).some(k => keys.includes(k))))) {
      tx.update(s.memoryProposals).set({ status: 'superseded', resolvedAt: at }).where(eq(s.memoryProposals.id, old.id)).run()
      proposalEvent(tx, old.id, 'superseded', at)
    }
    const twin = open.find(row => row.fingerprint === fingerprint && row.sessionId !== ctx.sessionId)
    if (twin) {
      tx.update(s.memoryProposals).set({ endorsements: [...twin.endorsements, { sessionId: ctx.sessionId, turnId: ctx.turnId, at }] }).where(eq(s.memoryProposals.id, twin.id)).run()
      proposalEvent(tx, twin.id, twin.status, at)
      bump(tx, 'proposal', lane, 'endorsed', at)
      results.push({ proposalId: twin.id, status: twin.status, endorsed: true })
      continue
    }
    // Across sessions nothing is last-write-wins: both sides become conflicts for the author to choose
    const rivals = open.filter(row => row.sessionId !== ctx.sessionId && conflictKey(row).some(k => keys.includes(k)))
    for (const rival of rivals.filter(row => row.status === 'pending')) {
      tx.update(s.memoryProposals).set({ status: 'conflict' }).where(eq(s.memoryProposals.id, rival.id)).run()
      proposalEvent(tx, rival.id, 'conflict', at)
    }
    const id = `memprop_${ulid(at)}`
    const status = rivals.length ? 'conflict' as const : 'pending' as const
    tx.insert(s.memoryProposals).values({
      id, requestId: params.requestId, sessionId: ctx.sessionId, turnId: ctx.turnId, runId, group: input.group ?? null, action: input.action,
      targetEntryId: input.targetEntryId ?? null, baseRevision: input.baseRevision ?? null, payload, reason: input.reason, fingerprint, status, createdAt: at,
    }).run()
    proposalEvent(tx, id, status, at)
    bump(tx, 'proposal', lane, 'proposed', at)
    results.push({ proposalId: id, status, endorsed: false })
  }
  if (run) emitRun(tx, run.id, at)
  return { proposals: results }
}

export function listProposals(tx: SpaceTx, params: MethodParams<'memory.proposalList'>, caller: MemoryCaller, sessionId?: string): MethodResult<'memory.proposalList'> {
  const statuses = params.status === 'open' ? [...OPEN] : params.status === 'all' ? undefined : [params.status]
  const where = and(
    statuses ? sql`${s.memoryProposals.status} in (${sql.join(statuses.map(status => sql`${status}`), sql`, `)})` : undefined,
    // An agent sees only its own session's proposals: never another session's payload, not even in a conflict
    caller === 'agent' ? eq(s.memoryProposals.sessionId, sessionId!) : undefined,
  )
  const items = tx.select().from(s.memoryProposals).where(where).orderBy(desc(s.memoryProposals.createdAt), desc(s.memoryProposals.id)).limit(MEMORY_LIMITS.proposalList).all()
  return { items: items.map(row => readProposalView(tx, row, caller)) }
}

function sessionAgentKind(tx: SpaceTx, sessionId: string): string | null {
  return tx.select({ kind: s.sessions.agentKind }).from(s.sessions).where(eq(s.sessions.id, sessionId)).get()?.kind ?? null
}

export type AcceptInput = { edits: MemoryEntryEdits; status?: MemoryStatus | undefined; reviewed: readonly { entryId: string; contentDigest: string }[] }

/**
 * Everything that must hold before a proposal takes effect, checked the same way for proposalResolve and runAccept:
 * not lapsed, every participant present, locked participants refused before freshness, and every entry it writes
 * reviewed at its current content. alreadyChanged names entries an earlier item of the same bundle accept changed after
 * every item was checked against what the author saw; those are left to the run's overlap rule.
 */
export function assertAcceptable(tx: SpaceTx, row: ProposalRow, input: AcceptInput, at: number, alreadyChanged: ReadonlySet<string> = new Set()) {
  if (proposalLapsed(tx, row, at)) throw VisError.of('invalid_transition', MEMORY_REASONS.proposalExpired, {}, 'The memory proposal expired, its session was archived or its target closed')
  if (row.action !== 'create' && !row.targetEntryId) throw VisError.of('not_found', 'memory.entry_not_found', {}, 'The memory entry no longer exists')
  const participants = participantsOf(row).map(id => {
    const found = tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, id)).get()
    if (!found) throw VisError.of('not_found', 'memory.entry_not_found', { entryId: id }, 'The memory entry no longer exists')
    return found
  })
  const written = new Set(writtenBy(row))
  // Authorization before freshness: a participant the author locked is refused outright
  for (const participant of participants) if (written.has(participant.id)) assertUnlocked(participant)
  // The target is always reviewed, as in Phase 1; a merge's duplicates too, since accepting closes them
  for (const participant of participants.filter(p => (written.has(p.id) || p.id === row.targetEntryId) && !alreadyChanged.has(p.id))) {
    const seen = input.reviewed.find(item => item.entryId === participant.id)
    if (!seen || seen.contentDigest !== memoryContentDigest(snapshotOf(tx, participant))) {
      throw VisError.of('revision_conflict', MEMORY_REASONS.reviewedChanged, { entryId: participant.id }, 'The memory entry changed since you reviewed it; reread it first')
    }
  }
  const edited = Object.values(input.edits).some(value => value !== undefined)
  if (needsRecheck(tx, row) && !edited) throw VisError.of('invalid_params', 'memory.recheck_required', {}, 'The entry changed after this proposal; review and edit it before accepting')
  return { edited }
}

/** Move every link of a merged duplicate onto the target; a link that would join the target to itself or repeat one goes. */
function moveLinks(tx: SpaceTx, fromEntry: string, toEntry: string, at: number) {
  for (const link of linksOf(tx, fromEntry)) {
    deleteLink(tx, link, at)
    const moved = { fromId: link.fromId === fromEntry ? toEntry : link.fromId, toId: link.toId === fromEntry ? toEntry : link.toId, relation: link.relation }
    if (moved.fromId === moved.toId || readLink(tx, moved)) continue
    insertLink(tx, { ...moved, createdAt: link.createdAt }, at)
  }
}

/** Apply one accepted proposal and return the entry it resolved to. Checks are the caller's (assertAcceptable). */
export function applyProposal(tx: SpaceTx, row: ProposalRow, input: AcceptInput, actor: MemoryActor, at: number): EntryRow {
  const target = row.targetEntryId ? entryRow(tx, row.targetEntryId) : undefined
  const merged = (base: object) => parseMemoryEntry(applyMemoryEdits({ ...base, ...row.payload.entry }, input.edits))
  // The verified source travels only with the agent's own quote; an author-edited quote needs none
  const source = input.edits.authorQuote === undefined ? row.payload.authorQuoteSource ?? null : null
  const proposedBy = sessionAgentKind(tx, row.sessionId)
  const description = row.runId ? 'Accept Organize memory proposal' : 'Accept memory proposal'
  switch (row.action) {
    case 'create': {
      const content = merged({})
      assertNoSecret(entryTexts(content))
      confirmOnFirstWrite(tx, at)
      return insertEntry(tx, { content, status: input.status ?? (content.kind === 'do_not' ? 'pinned' : 'active'), origin: 'proposal', proposedBy, authorQuoteSource: source }, actor, at)
    }
    case 'update':
    case 'merge': {
      const content = merged(contentOf(tx, target!))
      assertNoSecret(entryTexts(content))
      const resolved = changeEntry(tx, target!, {
        content, ...(content.authorQuote !== undefined && source ? { authorQuoteSource: source } : {}),
        ...(row.action === 'merge' && input.status ? { status: input.status } : {}),
      }, actor, at, row.action === 'merge' ? 'Merge memory entries' : description)
      for (const duplicate of row.payload.mergeEntryIds ?? []) {
        changeEntry(tx, entryRow(tx, duplicate.entryId), { status: 'superseded', supersededBy: resolved.id }, actor, at, 'Merge memory entry')
        moveLinks(tx, duplicate.entryId, resolved.id, at)
      }
      return entryRow(tx, resolved.id)
    }
    case 'supersede': {
      const content = merged({})
      assertNoSecret(entryTexts(content))
      const next = insertEntry(tx, { content, status: input.status ?? (content.kind === 'do_not' || target!.status === 'pinned' ? 'pinned' : 'active'), origin: 'proposal', proposedBy, authorQuoteSource: source }, actor, at)
      changeEntry(tx, target!, { status: 'superseded', supersededBy: next.id }, actor, at, 'Supersede memory entry')
      return next
    }
    case 'demote':
      return changeEntry(tx, target!, { status: 'cold' }, actor, at, description)
    case 'archive':
      return changeEntry(tx, target!, { status: 'archived' }, actor, at, description)
    case 'link':
      insertLink(tx, { fromId: target!.id, toId: row.payload.link!.toId, relation: row.payload.link!.relation }, at)
      return target!
  }
}

export function resolveProposal(tx: SpaceTx, params: MethodParams<'memory.proposalResolve'>, at: number): Exclude<MethodResult<'memory.proposalResolve'>, MemoryForgotten> {
  const row = tx.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, params.proposalId)).get()
  if (!row) throw VisError.of('not_found', 'memory.proposal_not_found', {}, 'The memory proposal does not exist')
  if (!isOpen(row.status)) throw VisError.of('already_resolved', MEMORY_REASONS.proposalResolved, { status: row.status }, 'The memory proposal is no longer open')
  let entry: MemoryEntryView | undefined
  if (!params.accept) {
    // The proposing agent reads this reason back, so it gets the same refusal as anything else agents see
    if (params.rejectReason) assertNoSecret([params.rejectReason])
    tx.update(s.memoryProposals).set({ status: 'rejected', resolvedAt: at, rejectReason: params.rejectReason ?? null }).where(eq(s.memoryProposals.id, row.id)).run()
    bump(tx, 'proposal', laneOf(row), 'rejected', at)
    if (row.runId) emitRun(tx, row.runId, at)
  } else {
    // A run proposal must become a change group of its run, or a revert could not undo it
    if (row.runId) throw VisError.of('invalid_params', 'memory.run_accept_required', { runId: row.runId }, 'Accept Organize memory proposals with memory.runAccept')
    const input = { edits: params.edits ?? {}, status: params.status, reviewed: params.reviewed }
    const { edited } = assertAcceptable(tx, row, input, at)
    const resolved = applyProposal(tx, row, input, { kind: 'user' }, at)
    if (resolved.status === 'pinned') recordReferences(tx, [resolved.id], at, 'referenced')
    tx.update(s.memoryProposals).set({ status: 'accepted', resolvedAt: at, resolvedEntryId: resolved.id }).where(eq(s.memoryProposals.id, row.id)).run()
    bump(tx, 'proposal', 'online', edited ? 'edited_accepted' : 'accepted', at)
    entry = readEntryView(tx, entryRow(tx, resolved.id), 'ui')
  }
  const status = params.accept ? 'accepted' as const : 'rejected' as const
  proposalEvent(tx, row.id, status, at)
  const after = tx.select().from(s.memoryProposals).where(eq(s.memoryProposals.id, row.id)).get()!
  return { proposal: readProposalView(tx, after, 'ui'), ...(entry ? { entry } : {}) }
}

