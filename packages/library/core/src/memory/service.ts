import { VisError } from '@vis/domain'
import { applyMemoryEdits, MEMORY_BUDGET, memory as memorySpec, parseMemoryEntry, type MemoryEntryView, type MethodInput, type MethodParams, type MethodResult } from '@vis/protocol'
import { and, eq, runIdempotent, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import { repinInputs, resolveAnchors } from './anchors'
import {
  assertNoSecret, assertPrefixBudget, assertRevision, assertUnlocked, changeEntry, confirmOnFirstWrite, contentOf, emitState, entryRow, entryTexts,
  insertEntry, readEntryView, readState, recordReferences, storedAnchors, visibleToAgents, worstCasePrefix, type MemoryCaller,
} from './entries'
import { renderMemoryMarkdown } from './export'
import { forgetEntry } from './forget'
import { deleteLink, insertLink } from './links'
import { listProposals, proposeMemory, resolveProposal, type ProposeContext } from './proposals'
import { getEntry, listEntries, queryEntries } from './reads'
import {
  acceptMemoryRun, autoApplyProductionMerges, listMemoryRuns, readRunView, revertMemoryRun, setAutoOrganize, setMemorySession, startMemoryRun,
} from './runs'
import { linkSeriesMemory, listSeriesMemory, publishSeriesMemory, replaceFromSeries, requireSeries, seriesMemoryDiff, type SeriesMemoryDeps } from './series'
import { sweepMemory, sweepProposals } from './sweep'
import { readUsage, resetUsage } from './usage'

export interface MemoryService {
  /** sessionId scopes an agent's proposal counts to its own session. */
  list(params: MethodInput<'memory.list'>, caller: MemoryCaller, sessionId?: string): MethodResult<'memory.list'>
  get(params: MethodInput<'memory.get'>, caller: MemoryCaller): MethodResult<'memory.get'>
  query(params: MethodInput<'memory.query'>, caller: MemoryCaller, agentKind?: string): MethodResult<'memory.query'>
  proposalList(params: MethodInput<'memory.proposalList'>, caller: MemoryCaller, sessionId?: string): MethodResult<'memory.proposalList'>
  /** guard runs first inside the write transaction (the gateway's linked-session check). */
  propose(ctx: ProposeContext, params: MethodInput<'memory.propose'>, guard?: (tx: SpaceTx) => void): MethodResult<'memory.propose'>
  proposalResolve(params: MethodInput<'memory.proposalResolve'>): MethodResult<'memory.proposalResolve'>
  create(params: MethodInput<'memory.create'>): MethodResult<'memory.create'>
  update(params: MethodInput<'memory.update'>): MethodResult<'memory.update'>
  setStatus(params: MethodInput<'memory.setStatus'>): MethodResult<'memory.setStatus'>
  setLocked(params: MethodInput<'memory.setLocked'>): MethodResult<'memory.setLocked'>
  supersede(params: MethodInput<'memory.supersede'>): MethodResult<'memory.supersede'>
  restoreRevision(params: MethodInput<'memory.restoreRevision'>): MethodResult<'memory.restoreRevision'>
  forget(params: MethodInput<'memory.forget'>): MethodResult<'memory.forget'>
  confirm(params: MethodInput<'memory.confirm'>): MethodResult<'memory.confirm'>
  export(params: MethodInput<'memory.export'>): MethodResult<'memory.export'>
  usage(params: MethodInput<'memory.usage'>): MethodResult<'memory.usage'>
  usageReset(params: MethodInput<'memory.usageReset'>): MethodResult<'memory.usageReset'>
  // Phase 2: Organize memory runs and links, all author actions
  setSession(params: MethodInput<'memory.setSession'>): MethodResult<'memory.setSession'>
  runStart(params: MethodInput<'memory.runStart'>): MethodResult<'memory.runStart'>
  runList(params: MethodInput<'memory.runList'>): MethodResult<'memory.runList'>
  runAccept(params: MethodInput<'memory.runAccept'>): MethodResult<'memory.runAccept'>
  runRevert(params: MethodInput<'memory.runRevert'>): MethodResult<'memory.runRevert'>
  link(params: MethodInput<'memory.link'>): MethodResult<'memory.link'>
  unlink(params: MethodInput<'memory.unlink'>): MethodResult<'memory.unlink'>
  setAutoOrganize(params: MethodInput<'memory.setAutoOrganize'>): MethodResult<'memory.setAutoOrganize'>
  // Phase 3: series memory, all author actions
  seriesList(params: MethodInput<'memory.seriesList'>): MethodResult<'memory.seriesList'>
  linkSeries(params: MethodInput<'memory.linkSeries'>): MethodResult<'memory.linkSeries'>
  seriesDiff(params: MethodInput<'memory.seriesDiff'>): MethodResult<'memory.seriesDiff'>
  updateFromSeries(params: MethodInput<'memory.updateFromSeries'>): MethodResult<'memory.updateFromSeries'>
  publish(params: MethodInput<'memory.publish'>): MethodResult<'memory.publish'>
  resetToSeries(params: MethodInput<'memory.resetToSeries'>): MethodResult<'memory.resetToSeries'>
}

/** The always-loaded block agents would get: nothing while imported memory awaits confirmation. */
function effectivePrefix(tx: SpaceTx, habits: number): number {
  return visibleToAgents(tx) ? worstCasePrefix(tx, habits) : MEMORY_BUDGET.prefixReserve
}

const closed = (status: string) => status === 'superseded' || status === 'archived'

export function createMemoryService(deps: {
  db: SpaceDb
  now?: () => number
  // Phase 3: rendered tokens of the author's enabled Working habits, which share the block's hard cap
  habitTokens?: () => number
  // Phase 3: the series library and this project's membership, for series memory
  series?: SeriesMemoryDeps
}): MemoryService {
  const { db } = deps
  const now = deps.now ?? Date.now
  const habits = () => deps.habitTokens?.() ?? 0

  /**
   * One author mutation: idempotent by requestId, swept by Tier A in the same transaction, and refused when it grows
   * the worst-case always-loaded block past the hard cap. The result is read after the sweep.
   */
  function mutate<M extends 'memory.proposalResolve' | 'memory.create' | 'memory.update' | 'memory.setStatus' | 'memory.setLocked' | 'memory.supersede' | 'memory.restoreRevision' | 'memory.forget' | 'memory.confirm'
    | 'memory.setSession' | 'memory.runStart' | 'memory.runAccept' | 'memory.runRevert' | 'memory.link' | 'memory.unlink' | 'memory.setAutoOrganize'
    | 'memory.linkSeries' | 'memory.updateFromSeries' | 'memory.publish' | 'memory.resetToSeries'>(
    method: M, params: MethodInput<M>, fn: (tx: SpaceTx, at: number, params: MethodParams<M>) => () => MethodResult<M>,
  ): MethodResult<M> {
    const p = memorySpec[method.slice('memory.'.length) as keyof typeof memorySpec].params.parse(params) as MethodParams<M>
    return runIdempotent(db, { requestId: (p as { requestId: string }).requestId, method, params: p }, tx => {
      const at = now()
      const tokens = habits()
      const before = effectivePrefix(tx, tokens)
      // Closures read the parsed params, so zod defaults such as edits: {} are always present
      const result = fn(tx, at, p)
      sweepMemory(tx, at, { habits: tokens })
      assertPrefixBudget(tx, visibleToAgents(tx) ? before : Infinity, tokens)
      emitState(tx, at)
      return result()
    }, now)
  }

  /** The newest series revision of each series memory, read once per call; empty for a standalone project. */
  function latestSeries(): Map<string, number> {
    const series = deps.series?.series()
    if (!deps.series || !series) return new Map()
    try { return deps.series.libraries.latestMemoryRevisions(series.seriesId) } catch { return new Map() }
  }
  /** UI views of series copies carry the newest series revision, so the tab can count copies with an update waiting. */
  function withLatest<T extends MemoryEntryView>(entry: T, latest: Map<string, number>): T {
    const known = entry.series && latest.get(entry.series.seriesMemoryId)
    return known ? { ...entry, series: { ...entry.series!, latestSeriesRevision: known } } : entry
  }
  const view = (tx: SpaceTx, id: string) => withLatest(readEntryView(tx, entryRow(tx, id), 'ui'), latestSeries())
  const state = (tx: SpaceTx) => readState(tx, 'ui', undefined, habits())
  const write = <T>(fn: (tx: SpaceTx) => T) => db.transaction(fn, { behavior: 'immediate' })

  return {
    list(p, caller, sessionId) {
      const result = db.transaction(tx => listEntries(tx, memorySpec.list.params.parse(p), caller, sessionId, habits()))
      if (caller !== 'ui') return result
      const latest = latestSeries()
      return { ...result, items: result.items.map(item => withLatest(item, latest)) }
    },
    get(p, caller) {
      const result = (caller === 'agent' ? write : db.transaction.bind(db))(tx => getEntry(tx, memorySpec.get.params.parse(p), caller, now()))
      return caller === 'ui' ? { ...result, entry: withLatest(result.entry, latestSeries()) } : result
    },
    query: (p, caller, agentKind) => (caller === 'agent' ? write : db.transaction.bind(db))(tx => queryEntries(tx, memorySpec.query.params.parse(p), caller, now(), agentKind)),
    proposalList: (p, caller, sessionId) => db.transaction(tx => listProposals(tx, memorySpec.proposalList.params.parse(p), caller, sessionId)),

    propose(ctx, params, guard) {
      const p = memorySpec.propose.params.parse(params)
      return runIdempotent(db, { requestId: p.requestId, method: 'memory.propose', params: { ...p, sessionId: ctx.sessionId } }, tx => {
        guard?.(tx)
        const at = now()
        const tokens = habits()
        sweepMemory(tx, at, { habits: tokens })
        const result = proposeMemory(tx, ctx, p, at)
        // Opt-in milestone runs may apply production_note duplicate merges at once; they stay in the run and revert with it
        if (p.runId) autoApplyProductionMerges(tx, p.runId, result.proposals.map(item => item.proposalId), at, tokens)
        // Again after the insert, so the shared cap holds on commit and an endorsement's left-over conflict clears
        sweepProposals(tx, at)
        emitState(tx, at)
        const statusOf = (id: string) => tx.select({ status: s.memoryProposals.status }).from(s.memoryProposals).where(eq(s.memoryProposals.id, id)).get()!.status
        return { proposals: result.proposals.map(item => ({ ...item, status: statusOf(item.proposalId) })) }
      }, now)
    },

    proposalResolve: raw => mutate('memory.proposalResolve', raw, (tx, at, params) => {
      const result = resolveProposal(tx, params, at)
      return () => result.entry && tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.id, result.entry.entryId)).get() ? { ...result, entry: view(tx, result.entry.entryId) } : result
    }),

    create: raw => mutate('memory.create', raw, (tx, at, params) => {
      const content = parseMemoryEntry(params.entry)
      assertNoSecret(entryTexts(content))
      confirmOnFirstWrite(tx, at)
      const status = params.status ?? (content.kind === 'do_not' ? 'pinned' : 'active')
      const row = insertEntry(tx, { content, status, locked: params.locked ?? false, origin: 'author' }, { kind: 'user' }, at)
      if (status === 'pinned') recordReferences(tx, [row.id], at, 'referenced')
      return () => view(tx, row.id)
    }),

    update: raw => mutate('memory.update', raw, (tx, at, params) => {
      const row = entryRow(tx, params.entryId)
      assertRevision(row, params.expectedRevision)
      const content = parseMemoryEntry(applyMemoryEdits(contentOf(tx, row), params.edits))
      assertNoSecret(entryTexts(content))
      // Repair pins the anchors to their targets again; ordinary edits keep stored pins exactly, stale or not
      const anchors = params.repinAnchors ? resolveAnchors(tx, params.edits.anchors ? content.anchors : repinInputs(tx, storedAnchors(tx, row.id)))
        : params.edits.anchors === undefined ? storedAnchors(tx, row.id) : undefined
      changeEntry(tx, row, { content, ...(anchors ? { anchors } : {}) }, { kind: 'user' }, at, 'Edit memory entry')
      return () => view(tx, row.id)
    }),

    setStatus: raw => mutate('memory.setStatus', raw, (tx, at, params) => {
      const row = entryRow(tx, params.entryId)
      assertRevision(row, params.expectedRevision)
      if (row.status === 'superseded') throw VisError.of('invalid_transition', 'memory.superseded', { entryId: row.id }, 'A superseded entry stays in its history chain; restore its successor instead')
      if (params.status === 'archived') assertUnlocked(row)
      if (row.status !== params.status) changeEntry(tx, row, { status: params.status }, { kind: 'user' }, at, 'Change memory status')
      // A pin, a re-pin or an Undo of a demotion counts as a reference, so the next sweep keeps it
      if (params.status === 'pinned') recordReferences(tx, [row.id], at, 'referenced')
      return () => view(tx, row.id)
    }),

    setLocked: raw => mutate('memory.setLocked', raw, (tx, at, params) => {
      const row = entryRow(tx, params.entryId)
      assertRevision(row, params.expectedRevision)
      if (row.locked !== params.locked) changeEntry(tx, row, { locked: params.locked }, { kind: 'user' }, at, params.locked ? 'Lock memory entry' : 'Unlock memory entry')
      return () => view(tx, row.id)
    }),

    supersede: raw => mutate('memory.supersede', raw, (tx, at, params) => {
      const row = entryRow(tx, params.entryId)
      assertRevision(row, params.expectedRevision)
      assertUnlocked(row)
      if (closed(row.status)) throw VisError.of('invalid_transition', 'memory.target_closed', { entryId: row.id }, 'The memory entry is already superseded or archived')
      const content = parseMemoryEntry(params.entry)
      assertNoSecret(entryTexts(content))
      const next = insertEntry(tx, { content, status: params.status ?? (content.kind === 'do_not' || row.status === 'pinned' ? 'pinned' : 'active'), origin: 'author' }, { kind: 'user' }, at)
      changeEntry(tx, row, { status: 'superseded', supersededBy: next.id }, { kind: 'user' }, at, 'Supersede memory entry')
      if (next.status === 'pinned') recordReferences(tx, [next.id], at, 'referenced')
      return () => ({ entry: view(tx, next.id), superseded: view(tx, row.id) })
    }),

    restoreRevision: raw => mutate('memory.restoreRevision', raw, (tx, at, params) => {
      const row = entryRow(tx, params.entryId)
      assertRevision(row, params.expectedRevision)
      const old = tx.select().from(s.memoryRevisions).where(and(eq(s.memoryRevisions.entryId, row.id), eq(s.memoryRevisions.revision, params.revision))).get()
      if (!old) throw VisError.of('not_found', 'memory.revision_not_found', { revision: params.revision }, 'That memory revision does not exist')
      const snap = old.snapshot
      const content = parseMemoryEntry({ kind: snap.kind, title: snap.title, statement: snap.statement, rationale: snap.rationale, ...(snap.authorQuote ? { authorQuote: snap.authorQuote } : {}),
        rejectedOptions: snap.rejectedOptions, scopeTags: snap.scopeTags })
      assertNoSecret(entryTexts(content))
      // Content and anchors come back as they were; status and lock stay as they are now
      changeEntry(tx, row, { content, anchors: snap.anchors }, { kind: 'user' }, at, `Restore memory revision ${params.revision}`)
      return () => view(tx, row.id)
    }),

    forget: raw => mutate('memory.forget', raw, (tx, at, params) => {
      const row = entryRow(tx, params.entryId)
      assertRevision(row, params.expectedRevision)
      assertUnlocked(row)
      forgetEntry(tx, row.id, at)
      const id = row.id
      return () => ({ entryId: id, forgotten: true as const })
    }),

    confirm: raw => mutate('memory.confirm', raw, (tx, at, params) => {
      tx.insert(s.memoryState).values({ id: 1, confirmedAt: at }).onConflictDoUpdate({ target: s.memoryState.id, set: { confirmedAt: at } }).run()
      // Freshly confirmed pins start as referenced, so the next boundary does not demote them at once
      recordReferences(tx, tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries).where(eq(s.memoryEntries.status, 'pinned')).all().map(r => r.id), at, 'referenced')
      return () => state(tx)
    }),

    setSession: raw => mutate('memory.setSession', raw, (tx, at, params) => {
      setMemorySession(tx, params.sessionId, at)
      return () => state(tx)
    }),

    runStart: raw => mutate('memory.runStart', raw, (tx, at, params) => {
      const run = startMemoryRun(tx, params, 'manual', at)
      return () => readRunView(tx, run.runId)
    }),

    runList: p => db.transaction(tx => listMemoryRuns(tx, memorySpec.runList.params.parse(p))),

    runAccept: raw => mutate('memory.runAccept', raw, (tx, at, params) => {
      const accepted = acceptMemoryRun(tx, params, at)
      return () => ({ run: readRunView(tx, params.runId), accepted })
    }),

    runRevert: raw => mutate('memory.runRevert', raw, (tx, at, params) => {
      const result = revertMemoryRun(tx, params, at)
      return () => ({ run: readRunView(tx, params.runId), ...result })
    }),

    link: raw => mutate('memory.link', raw, (tx, at, params) => {
      // Rechecked in the writing transaction: the picker may have listed an entry another window archived or merged since
      for (const id of [params.fromId, params.toId]) {
        const row = entryRow(tx, id)
        if (closed(row.status)) throw VisError.of('invalid_transition', 'memory.target_closed', { entryId: row.id }, 'The memory entry is superseded or archived')
      }
      const link = insertLink(tx, params, at)
      return () => ({ link })
    }),

    unlink: raw => mutate('memory.unlink', raw, (tx, at, params) => {
      const removed = deleteLink(tx, params, at)
      return () => ({ removed })
    }),

    setAutoOrganize: raw => mutate('memory.setAutoOrganize', raw, (tx, at, params) => {
      setAutoOrganize(tx, params.autoOrganize, at)
      return () => state(tx)
    }),

    seriesList: p => listSeriesMemory(db, deps.series, memorySpec.seriesList.params.parse(p)),

    linkSeries: raw => mutate('memory.linkSeries', raw, (tx, at, params) => {
      const id = linkSeriesMemory(tx, deps.series, params, at)
      return () => view(tx, id)
    }),

    seriesDiff(p) {
      const params = memorySpec.seriesDiff.params.parse(p)
      requireSeries(deps.series)
      return db.transaction(tx => ({ entry: view(tx, params.entryId), ...seriesMemoryDiff(tx, deps.series, params.entryId) }))
    },

    updateFromSeries: raw => mutate('memory.updateFromSeries', raw, (tx, at, params) => {
      const id = replaceFromSeries(tx, deps.series, params, false, at)
      return () => view(tx, id)
    }),

    resetToSeries: raw => mutate('memory.resetToSeries', raw, (tx, at, params) => {
      const id = replaceFromSeries(tx, deps.series, params, true, at)
      return () => view(tx, id)
    }),

    publish: raw => mutate('memory.publish', raw, (tx, at, params) => {
      const result = publishSeriesMemory(tx, deps.series, params, at)
      return () => ({ entry: view(tx, result.entryId), seriesMemoryId: result.seriesMemoryId, seriesRevision: result.seriesRevision })
    }),

    export: () => db.transaction(tx => ({ fileName: 'MEMORY.md' as const, markdown: renderMemoryMarkdown(tx) })),
    usage: p => db.transaction(tx => { memorySpec.usage.params.parse(p); return readUsage(tx) }),
    usageReset(params) {
      const p = memorySpec.usageReset.params.parse(params)
      return runIdempotent(db, { requestId: p.requestId, method: 'memory.usageReset', params: p }, tx => {
        resetUsage(tx, now())
        return readUsage(tx)
      }, now)
    },
  }
}
