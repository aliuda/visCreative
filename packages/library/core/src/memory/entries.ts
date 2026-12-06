import { newId, ulid, VisError } from '@vis/domain'
import {
  admittedToMemoryPrefix, containsSecretLike, MEMORY_BUDGET, MEMORY_REASONS, memoryHabitsOmitted, memoryPrefixLineTokens,
  type MemoryAnchorSnapshot, type MemoryEntryContent, type MemoryEntrySnapshot, type MemoryEntryView, type MemoryQuoteSource, type MemoryStateView, type MemoryStatus, type MemoryTelemetryDetail,
} from '@vis/protocol'
import { and, appendEvent, asc, desc, eq, gte, inArray, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { refreshAnchorHealth, resolveAnchors } from './anchors'
import { memoryContentDigest } from './digest'

export type EntryRow = typeof s.memoryEntries.$inferSelect
export type MemoryCaller = 'ui' | 'agent'
export type MemoryActor = { kind: 'user' } | { kind: 'system' }

export const KIND_ORDER = ['do_not', 'decision_log', 'visual_directive', 'continuity_fact', 'world_rule', 'production_note'] as const

export function readAnchors(tx: SpaceTx, entryId: string) {
  return tx.select().from(s.memoryAnchors).where(eq(s.memoryAnchors.entryId, entryId)).orderBy(asc(s.memoryAnchors.ordinal)).all()
}

function anchorSnapshot(row: typeof s.memoryAnchors.$inferSelect): MemoryAnchorSnapshot {
  return { role: row.role, optionIndex: row.optionIndex, targetKind: row.targetKind, targetId: row.targetId, pinnedRevision: row.pinnedRevision, quote: row.quote ?? null, frozen: row.frozen }
}

export function snapshotOf(tx: SpaceTx, row: EntryRow): MemoryEntrySnapshot {
  return {
    kind: row.kind, title: row.title, statement: row.statement, rationale: row.rationale, authorQuote: row.authorQuote,
    rejectedOptions: row.rejectedOptions, scopeTags: row.scopeTags, status: row.status, locked: row.locked, supersededBy: row.supersededBy,
    anchors: readAnchors(tx, row.id).map(anchorSnapshot),
  }
}

export function entryRow(tx: SpaceTx, entryId: string): EntryRow {
  const row = tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, entryId)).get()
  if (!row) throw VisError.of('not_found', 'memory.entry_not_found', { entryId }, 'The memory entry does not exist')
  return row
}

export function readEntryView(tx: SpaceTx, row: EntryRow, caller: MemoryCaller): MemoryEntryView {
  const anchors = readAnchors(tx, row.id)
  const snapshot = { ...row, authorQuote: row.authorQuote, anchors: anchors.map(anchorSnapshot) }
  return {
    entryId: row.id, kind: row.kind, title: row.title, statement: row.statement, rationale: row.rationale,
    ...(row.authorQuote !== null ? { authorQuote: row.authorQuote } : {}),
    ...(caller === 'ui' && row.authorQuoteSource ? { authorQuoteSource: row.authorQuoteSource } : {}),
    rejectedOptions: row.rejectedOptions, scopeTags: row.scopeTags, status: row.status,
    ...(row.staleReason ? { staleReason: row.staleReason } : {}),
    locked: row.locked, ...(row.supersededBy ? { supersededBy: row.supersededBy } : {}), origin: row.origin,
    ...(row.proposedBy ? { proposedBy: row.proposedBy } : {}), revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt,
    anchors: anchors.map(anchor => ({ ...anchorSnapshot(anchor), ordinal: anchor.ordinal, ...(anchor.staleReason ? { staleReason: anchor.staleReason } : {}) })),
    contentDigest: memoryContentDigest(snapshot),
    // Series pins are local to this machine's series library: never shown to agents or external readers
    ...(caller === 'ui' && row.seriesMemoryId !== null && row.seriesRevision !== null && row.seriesBaseRevision !== null ? {
      series: { seriesMemoryId: row.seriesMemoryId, seriesRevision: row.seriesRevision, seriesBaseRevision: row.seriesBaseRevision, modifiedLocally: modifiedSinceSeriesCopy(tx, row) },
    } : {}),
  }
}

/** The portable content a series revision holds, in a stable shape for comparison. */
export function seriesContentKey(content: Pick<EntryRow, 'kind' | 'title' | 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions' | 'scopeTags'>): string {
  return JSON.stringify([content.kind, content.title, content.statement, content.rationale, content.authorQuote ?? null, content.rejectedOptions, content.scopeTags])
}

/**
 * A copy is modified when its content differs from the revision written by the copy. Status, lock and anchors are the
 * project's own, so pinning or locking a copy never counts; a missing base snapshot falls back to the revision number.
 */
function modifiedSinceSeriesCopy(tx: SpaceTx, row: EntryRow): boolean {
  if (row.seriesBaseRevision === null || row.revision === row.seriesBaseRevision) return false
  const base = tx.select({ snapshot: s.memoryRevisions.snapshot }).from(s.memoryRevisions)
    .where(and(eq(s.memoryRevisions.entryId, row.id), eq(s.memoryRevisions.revision, row.seriesBaseRevision))).get()
  return !base || seriesContentKey(base.snapshot) !== seriesContentKey(row)
}

export function emitEntry(tx: SpaceTx, entryId: string, at: number, payload: { revision: number } | { forgotten: true }) {
  appendEvent(tx, { type: 'memory.entryChanged', entityType: 'memoryEntry', entityId: entryId, payload: { entryId, ...payload } }, at)
}

export function emitState(tx: SpaceTx, at: number) {
  appendEvent(tx, { type: 'memory.stateChanged', entityType: 'memory', entityId: 'memory', payload: {} }, at)
}

// -- Telemetry: local counters that never leave the machine ----------------

type Subject = typeof s.memoryTelemetry.$inferSelect['subjectKind']
export function telemetry(tx: SpaceTx, subjectKind: Subject, subjectId: string, metric: string) {
  return tx.select().from(s.memoryTelemetry).where(and(eq(s.memoryTelemetry.subjectKind, subjectKind), eq(s.memoryTelemetry.subjectId, subjectId), eq(s.memoryTelemetry.metric, metric))).get()
}

export function bump(tx: SpaceTx, subjectKind: Subject, subjectId: string, metric: string, at: number, change: { count?: number; total?: number; lastValue?: number; lastTurn?: number; detail?: MemoryTelemetryDetail } = {}) {
  const count = change.count ?? 1
  const total = change.total ?? 0
  tx.insert(s.memoryTelemetry).values({ subjectKind, subjectId, metric, count, total, lastValue: change.lastValue ?? null, lastAt: at, lastTurn: change.lastTurn ?? null, detail: change.detail ?? null })
    .onConflictDoUpdate({
      target: [s.memoryTelemetry.subjectKind, s.memoryTelemetry.subjectId, s.memoryTelemetry.metric],
      set: {
        count: sql`${s.memoryTelemetry.count} + ${count}`, total: sql`${s.memoryTelemetry.total} + ${total}`, lastAt: at,
        ...(change.lastValue !== undefined ? { lastValue: change.lastValue } : {}),
        ...(change.lastTurn !== undefined ? { lastTurn: change.lastTurn } : {}),
        ...(change.detail !== undefined ? { detail: change.detail } : {}),
      },
    }).run()
}

/** Project counters for LRU: turns dispatched and work items moved to done. */
export function projectCounter(tx: SpaceTx, metric: 'turns' | 'done'): number {
  return telemetry(tx, 'prefix', 'project', metric)?.count ?? 0
}

/** A reference keeps a pinned entry in the prefix: slice inclusion, an agent read, a proposal citing it, a pin or an Undo. */
export function recordReferences(tx: SpaceTx, entryIds: readonly string[], at: number, source: string) {
  if (!entryIds.length) return
  const turn = projectCounter(tx, 'turns')
  const done = projectCounter(tx, 'done')
  for (const id of new Set(entryIds)) {
    bump(tx, 'entry', id, 'referenced', at, { lastTurn: turn, lastValue: done })
    if (source !== 'referenced') bump(tx, 'entry', id, source, at)
  }
}

// -- Confirmation ------------------------------------------------------------

export function memoryConfirmed(tx: SpaceTx): boolean {
  return tx.select().from(s.memoryState).get()?.confirmedAt != null
}

export function entryCount(tx: SpaceTx): number {
  return tx.select({ n: sql<number>`count(*)` }).from(s.memoryEntries).get()!.n
}

/** Agents see entries only when the author has confirmed, or when there is nothing to hide. */
export function visibleToAgents(tx: SpaceTx): boolean {
  return memoryConfirmed(tx) || entryCount(tx) === 0
}

/** A native project's first author write confirms its memory; imported unconfirmed entries stay unconfirmed. */
export function confirmOnFirstWrite(tx: SpaceTx, at: number) {
  // The state row can exist unconfirmed since Phase 2 keeps the memory session in it, so only confirmedAt decides
  if (entryCount(tx) > 0 || memoryConfirmed(tx)) return
  tx.insert(s.memoryState).values({ id: 1, confirmedAt: at }).onConflictDoUpdate({ target: s.memoryState.id, set: { confirmedAt: at } }).run()
}

// -- Budget -------------------------------------------------------------------

export function admittedRows(tx: SpaceTx): EntryRow[] {
  return tx.select().from(s.memoryEntries).where(inArray(s.memoryEntries.status, ['active', 'pinned'])).all()
    .filter(row => admittedToMemoryPrefix(row))
}

/** Worst-case memory lines: every admitted line with its stale marker. */
export function prefixLineTokens(rows: readonly EntryRow[]): number {
  return rows.reduce((sum, row) => sum + memoryPrefixLineTokens({ entryId: row.id, kind: row.kind, title: row.title }), 0)
}

/**
 * Worst case of the whole block: memory lines with their markers, the fixed reserve, and the rendered Working habits
 * section (Phase 3) the author has enabled on this machine, zero without any. Habits are measured, not reserved, so a
 * project without habits keeps its full 1,200-token line room.
 */
export function worstCasePrefix(tx: SpaceTx, habits = 0): number {
  return prefixLineTokens(admittedRows(tx)) + MEMORY_BUDGET.prefixReserve + habits
}

/**
 * The memory-line room the sweep keeps pins within: the soft target, lowered when habits leave less than that under the
 * hard cap, so a pre-existing full project moves its least recently used pins to on demand instead of overflowing.
 */
export function prefixLineTarget(habits = 0): number {
  return Math.min(MEMORY_BUDGET.prefixSoft, MEMORY_BUDGET.prefixHard - MEMORY_BUDGET.prefixReserve - habits)
}

/** Refuse an author action that grows the always-loaded block past the hard cap; shrinking is always allowed. */
export function assertPrefixBudget(tx: SpaceTx, before: number, habits = 0) {
  const after = worstCasePrefix(tx, habits)
  if (after <= MEMORY_BUDGET.prefixHard || after <= before) return
  const unpin = admittedRows(tx).filter(row => row.kind !== 'do_not' && row.status === 'pinned').map(row => row.id)
  // Error params are scalars only; entry ids never contain a comma
  throw VisError.of('invalid_params', MEMORY_REASONS.prefixFull, { tokens: after, hard: MEMORY_BUDGET.prefixHard, unpin: unpin.join(',') },'The always-loaded memory would exceed its budget; unpin or archive entries first')
}

/**
 * Aggregates over what the caller may see. An agent counts only its own session's proposals, and while imported
 * memory awaits confirmation it learns nothing about the hidden entries: no count, no staleness, no prefix size.
 */
export function readState(tx: SpaceTx, caller: MemoryCaller = 'ui', sessionId?: string, habits = 0): MemoryStateView {
  const agent = caller === 'agent'
  const scope = agent ? sql` and ${s.memoryProposals.sessionId} = ${sessionId ?? null}` : sql``
  const count = (where: ReturnType<typeof sql>) => tx.select({ n: sql<number>`count(*)` }).from(s.memoryProposals).where(sql`${where}${scope}`).get()!.n
  const confirmed = visibleToAgents(tx)
  const hidden = agent && !confirmed
  // The renderer's decision on the lines a turn actually carries: none while imported memory awaits confirmation
  const lines = prefixLineTokens(admittedRows(tx))
  const habitsOmitted = memoryHabitsOmitted(confirmed ? lines : 0, habits)
  const included = habitsOmitted ? 0 : habits
  return {
    confirmed,
    entries: hidden ? 0 : entryCount(tx),
    pendingProposals: count(sql`${s.memoryProposals.status} in ('pending', 'conflict')`),
    conflicts: count(sql`${s.memoryProposals.status} = 'conflict'`),
    stale: hidden ? 0 : tx.select({ n: sql<number>`count(*)` }).from(s.memoryEntries).where(sql`${s.memoryEntries.staleReason} is not null and ${s.memoryEntries.status} not in ('superseded', 'archived')`).get()!.n,
    prefix: { tokens: (hidden ? 0 : lines) + MEMORY_BUDGET.prefixReserve + included, soft: MEMORY_BUDGET.prefixSoft, hard: MEMORY_BUDGET.prefixHard, reserve: MEMORY_BUDGET.prefixReserve, habits,
      ...(habitsOmitted ? { habitsOmitted } : {}) },
    demoted: caller === 'ui' ? demotedEntries(tx) : [],
    ...(caller === 'ui' ? { organizer: organizerState(tx) } : {}),
  }
}

/** UI only: the Organize memory session, the milestone settings without their counters, and the run open for proposals. */
function organizerState(tx: SpaceTx): NonNullable<MemoryStateView['organizer']> {
  const state = tx.select().from(s.memoryState).get()
  const auto = state?.autoOrganize
  const active = tx.select({ id: s.memoryRuns.id }).from(s.memoryRuns).where(sql`${s.memoryRuns.acceptedAt} is null and ${s.memoryRuns.revertedAt} is null`)
    .orderBy(desc(s.memoryRuns.startedAt), desc(s.memoryRuns.id)).get()
  return {
    sessionId: state?.sessionId ?? null,
    autoOrganize: auto ? {
      agentKind: auto.agentKind, model: auto.model, ...(auto.everyDone !== undefined ? { everyDone: auto.everyDone } : {}),
      ...(auto.everyAccepted !== undefined ? { everyAccepted: auto.everyAccepted } : {}), budget: auto.budget, autoMergeProductionNotes: auto.autoMergeProductionNotes,
    } : null,
    ...(active ? { activeRunId: active.id } : {}),
  }
}

/** Cold entries whose newest revision is a system one: Tier A moved them and nobody has changed them since. */
function demotedEntries(tx: SpaceTx): string[] {
  // Only this project's own sweeps: a package keeps its newest revisions, and demotions made before the author confirmed
  // here (an import confirms after it lands) belong to another project's history
  const confirmedAt = tx.select().from(s.memoryState).get()?.confirmedAt
  if (confirmedAt == null) return []
  return tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries)
    .innerJoin(s.memoryRevisions, and(eq(s.memoryRevisions.entryId, s.memoryEntries.id), eq(s.memoryRevisions.revision, s.memoryEntries.revision)))
    .innerJoin(s.operations, eq(s.operations.id, s.memoryRevisions.operationId))
    .where(and(eq(s.memoryEntries.status, 'cold'), eq(s.operations.actorKind, 'system'), gte(s.memoryRevisions.createdAt, confirmedAt)))
    .orderBy(desc(s.memoryEntries.updatedAt), asc(s.memoryEntries.id)).limit(200).all().map(row => row.id)
}

// -- Writes --------------------------------------------------------------------

/** Every memory write, from the author or a proposal, is refused when it looks like a secret; the match is never echoed. */
export function assertNoSecret(texts: readonly (string | null | undefined)[]) {
  if (texts.some(text => text && containsSecretLike(text))) throw VisError.of('invalid_params', MEMORY_REASONS.secretLike, {}, 'Memory text looks like a key or token; remove it and try again')
}

export function entryTexts(content: Pick<MemoryEntryContent, 'title' | 'statement' | 'rationale' | 'authorQuote' | 'rejectedOptions' | 'scopeTags' | 'anchors'>): (string | undefined)[] {
  return [content.title, content.statement, content.rationale, content.authorQuote, ...content.rejectedOptions.flatMap(option => [option.label, option.reason]), ...content.scopeTags,
    ...content.anchors.flatMap(anchor => anchor.quote ? [anchor.quote.find, anchor.quote.before, anchor.quote.after] : []).filter((text): text is string => !!text)]
}

export function assertRevision(row: EntryRow, expectedRevision: number) {
  if (row.revision !== expectedRevision) throw VisError.of('revision_conflict', MEMORY_REASONS.revisionConflict, { entryId: row.id, currentRevision: row.revision }, 'The memory entry changed; reread it and try again')
}

export function assertUnlocked(row: EntryRow) {
  if (row.locked) throw VisError.of('forbidden', MEMORY_REASONS.locked, { entryId: row.id }, 'The memory entry is locked; unlock it first')
}

/** Append the row's current state as a revision under its own operation. */
function writeRevision(tx: SpaceTx, entryId: string, actor: MemoryActor, at: number, description: string) {
  const row = entryRow(tx, entryId)
  const operationId = newId('operation', at)
  tx.insert(s.operations).values({ id: operationId, actorKind: actor.kind, description, createdAt: at }).run()
  tx.insert(s.memoryRevisions).values({ entryId, revision: row.revision, snapshot: snapshotOf(tx, row), operationId, createdAt: at }).run()
}

function writeAnchors(tx: SpaceTx, entryId: string, anchors: readonly MemoryAnchorSnapshot[]) {
  tx.delete(s.memoryAnchors).where(eq(s.memoryAnchors.entryId, entryId)).run()
  for (const [ordinal, anchor] of anchors.entries()) {
    tx.insert(s.memoryAnchors).values({ entryId, ordinal, role: anchor.role, optionIndex: anchor.optionIndex, targetKind: anchor.targetKind, targetId: anchor.targetId,
      pinnedRevision: anchor.pinnedRevision, quote: anchor.quote, frozen: anchor.frozen }).run()
  }
}

export type NewEntry = {
  content: MemoryEntryContent
  status: MemoryStatus
  locked?: boolean
  origin: EntryRow['origin']
  proposedBy?: string | null
  authorQuoteSource?: MemoryQuoteSource | null
}

export function insertEntry(tx: SpaceTx, entry: NewEntry, actor: MemoryActor, at: number): EntryRow {
  const { content } = entry
  const anchors = resolveAnchors(tx, content.anchors)
  const id = `mem_${ulid(at)}`
  tx.insert(s.memoryEntries).values({
    id, kind: content.kind, title: content.title, statement: content.statement, rationale: content.rationale, authorQuote: content.authorQuote ?? null,
    authorQuoteSource: content.authorQuote ? entry.authorQuoteSource ?? null : null, rejectedOptions: content.rejectedOptions, scopeTags: content.scopeTags,
    status: entry.status, locked: entry.locked ?? false, origin: entry.origin, proposedBy: entry.proposedBy ?? null, revision: 1, createdAt: at, updatedAt: at,
  }).run()
  writeAnchors(tx, id, anchors)
  refreshAnchorHealth(tx, [id])
  writeRevision(tx, id, actor, at, 'Create memory entry')
  emitEntry(tx, id, at, { revision: 1 })
  return entryRow(tx, id)
}

export type EntryChange = {
  content?: MemoryEntryContent
  // Anchors already resolved, e.g. restored from a snapshot
  anchors?: MemoryAnchorSnapshot[]
  status?: MemoryStatus
  locked?: boolean
  supersededBy?: string | null
  authorQuoteSource?: MemoryQuoteSource | null
}

/** One new revision of an existing entry. Content changes re-pin anchors; status-only changes keep them. */
export function changeEntry(tx: SpaceTx, row: EntryRow, change: EntryChange, actor: MemoryActor, at: number, description: string): EntryRow {
  const content = change.content
  const anchors = change.anchors ?? (content ? resolveAnchors(tx, content.anchors) : undefined)
  const quoteChanged = content !== undefined && (content.authorQuote ?? null) !== row.authorQuote
  tx.update(s.memoryEntries).set({
    ...(content ? {
      kind: content.kind, title: content.title, statement: content.statement, rationale: content.rationale, authorQuote: content.authorQuote ?? null,
      rejectedOptions: content.rejectedOptions, scopeTags: content.scopeTags,
    } : {}),
    // A quote the author typed or edited needs no source; a kept quote keeps its verified one
    ...(change.authorQuoteSource !== undefined ? { authorQuoteSource: change.authorQuoteSource } : quoteChanged ? { authorQuoteSource: null } : {}),
    ...(change.status !== undefined ? { status: change.status } : {}),
    ...(change.locked !== undefined ? { locked: change.locked } : {}),
    ...(change.supersededBy !== undefined ? { supersededBy: change.supersededBy } : {}),
    revision: row.revision + 1, updatedAt: at,
  }).where(eq(s.memoryEntries.id, row.id)).run()
  if (anchors) {
    writeAnchors(tx, row.id, anchors)
    refreshAnchorHealth(tx, [row.id])
  }
  writeRevision(tx, row.id, actor, at, description)
  emitEntry(tx, row.id, at, { revision: row.revision + 1 })
  return entryRow(tx, row.id)
}

/** The content fields of a stored row, as an input that can be merged with edits and parsed again. */
export function contentOf(tx: SpaceTx, row: EntryRow) {
  return {
    kind: row.kind, title: row.title, statement: row.statement, rationale: row.rationale, ...(row.authorQuote !== null ? { authorQuote: row.authorQuote } : {}),
    rejectedOptions: row.rejectedOptions, scopeTags: row.scopeTags,
    anchors: readAnchors(tx, row.id).map(anchor => ({
      role: anchor.role, targetKind: anchor.targetKind, targetId: anchor.targetId,
      ...(anchor.optionIndex !== null ? { optionIndex: anchor.optionIndex } : {}),
      ...(anchor.targetKind === 'slot' && anchor.pinnedRevision !== null ? { revision: anchor.pinnedRevision } : {}),
      ...(anchor.quote ? { quote: anchor.quote } : {}),
    })),
  }
}

/** Anchors kept exactly as stored when content edits leave them alone, so a stale pin is not silently repaired. */
export function storedAnchors(tx: SpaceTx, entryId: string): MemoryAnchorSnapshot[] {
  return readAnchors(tx, entryId).map(anchorSnapshot)
}
