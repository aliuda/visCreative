import { VisError } from '@vis/domain'
import { MEMORY_LIMITS, type MemoryEntryView, type MemoryStatus, type MethodParams, type MethodResult } from '@vis/protocol'
import { and, asc, desc, eq, inArray, or, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { linksOf } from './links'
import { bump, entryRow, KIND_ORDER, readEntryView, readState, recordReferences, visibleToAgents, type EntryRow, type MemoryCaller } from './entries'

// Agents list only effective entries; superseded and archived ones are read one at a time with memory.get
const AGENT_LIST: MemoryStatus[] = ['active', 'pinned', 'cold']

const kindRank = (kind: EntryRow['kind']) => KIND_ORDER.indexOf(kind)

export function listEntries(tx: SpaceTx, params: MethodParams<'memory.list'>, caller: MemoryCaller, sessionId?: string, habits = 0): MethodResult<'memory.list'> {
  const state = readState(tx, caller, sessionId, habits)
  if (caller === 'agent' && !visibleToAgents(tx)) return { items: [], state }
  const statuses = caller === 'agent' ? (params.status ?? AGENT_LIST).filter(status => AGENT_LIST.includes(status)) : params.status
  const [cursorAt, cursorId] = params.cursor ? [Number(params.cursor.split(':')[0]), params.cursor.slice(params.cursor.indexOf(':') + 1)] : []
  const where = and(
    statuses ? inArray(s.memoryEntries.status, statuses.length ? statuses : ['active']) : undefined,
    params.kind?.length ? inArray(s.memoryEntries.kind, params.kind) : undefined,
    params.stale === undefined ? undefined : params.stale ? sql`${s.memoryEntries.staleReason} is not null` : sql`${s.memoryEntries.staleReason} is null`,
    cursorId !== undefined && Number.isSafeInteger(cursorAt) ? sql`(${s.memoryEntries.createdAt} < ${cursorAt} or (${s.memoryEntries.createdAt} = ${cursorAt} and ${s.memoryEntries.id} < ${cursorId}))` : undefined,
  )
  const page = tx.select().from(s.memoryEntries).where(where).orderBy(desc(s.memoryEntries.createdAt), desc(s.memoryEntries.id)).limit(params.limit + 1).all()
  const items = page.slice(0, params.limit)
  const last = items.at(-1)
  return {
    items: items.map(row => readEntryView(tx, row, caller)), ...(page.length > params.limit && last ? { nextCursor: `${last.createdAt}:${last.id}` } : {}), state,
    // The Memory tab shows links in both directions on every card; agents read them per entry with memory.get
    ...(caller === 'ui' ? { links: pageLinks(tx, items.map(row => row.id)) } : {}),
  }
}

/** Links from or to any entry on the page, each once, in a stable order. */
function pageLinks(tx: SpaceTx, ids: readonly string[]) {
  if (!ids.length) return []
  return tx.select().from(s.memoryLinks).where(or(inArray(s.memoryLinks.fromId, [...ids]), inArray(s.memoryLinks.toId, [...ids])))
    .orderBy(asc(s.memoryLinks.fromId), asc(s.memoryLinks.toId), asc(s.memoryLinks.relation)).all()
}

export function getEntry(tx: SpaceTx, params: MethodParams<'memory.get'>, caller: MemoryCaller, at: number): MethodResult<'memory.get'> {
  if (caller === 'agent' && !visibleToAgents(tx)) throw VisError.of('not_found', 'memory.entry_not_found', { entryId: params.entryId }, 'The memory entry does not exist')
  const row = entryRow(tx, params.entryId)
  const entry = readEntryView(tx, row, caller)
  if (caller === 'agent') {
    recordReferences(tx, [row.id], at, 'read')
    return { entry, links: linksOf(tx, row.id) }
  }
  const revisions = tx.select({ revision: s.memoryRevisions.revision, snapshot: s.memoryRevisions.snapshot, actorKind: s.operations.actorKind, createdAt: s.memoryRevisions.createdAt })
    .from(s.memoryRevisions).innerJoin(s.operations, eq(s.operations.id, s.memoryRevisions.operationId))
    .where(eq(s.memoryRevisions.entryId, row.id)).orderBy(desc(s.memoryRevisions.revision)).all()
  return { entry, links: linksOf(tx, row.id), revisions }
}

/** Deterministic pull: anchors, scope tags, kinds and text over effective entries; at most 20 results and 16 KiB. */
export function queryEntries(tx: SpaceTx, params: MethodParams<'memory.query'>, caller: MemoryCaller, at: number, agentKind?: string): MethodResult<'memory.query'> {
  if (caller === 'agent') bump(tx, 'agent', agentKind ?? 'unknown', 'query', at)
  if (caller === 'agent' && !visibleToAgents(tx)) return { items: [], truncated: false }
  let candidates = tx.select().from(s.memoryEntries).where(and(
    inArray(s.memoryEntries.status, AGENT_LIST),
    params.kinds?.length ? inArray(s.memoryEntries.kind, params.kinds) : undefined,
  )).orderBy(asc(s.memoryEntries.createdAt), asc(s.memoryEntries.id)).all()
  if (params.anchors?.length) {
    const hits = new Set(tx.select({ id: s.memoryAnchors.entryId }).from(s.memoryAnchors)
      .where(sql`(${s.memoryAnchors.targetKind}, ${s.memoryAnchors.targetId}) in (values ${sql.join(params.anchors.map(anchor => sql`(${anchor.targetKind}, ${anchor.targetId})`), sql`, `)})`).all().map(row => row.id))
    candidates = candidates.filter(row => hits.has(row.id))
  }
  if (params.scopeTags?.length) {
    const wanted = new Set(params.scopeTags.map(tag => tag.toLowerCase()))
    candidates = candidates.filter(row => row.scopeTags.some(tag => wanted.has(tag.toLowerCase())))
  }
  if (params.text) {
    // Bounded lexical match; JavaScript folds case beyond ASCII, which SQLite lower() does not
    const needle = params.text.toLowerCase()
    candidates = candidates.filter(row => [row.title, row.statement, row.rationale, row.authorQuote ?? '', ...row.scopeTags, ...row.rejectedOptions.flatMap(option => [option.label, option.reason])]
      .some(text => text.toLowerCase().includes(needle)))
  }
  candidates.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  const items: MemoryEntryView[] = []
  let bytes = 0
  let truncated = false
  for (const row of candidates) {
    const view = readEntryView(tx, row, caller)
    const size = Buffer.byteLength(JSON.stringify(view))
    if (items.length >= params.limit || bytes + size > MEMORY_LIMITS.queryBytes) { truncated = true; break }
    items.push(view)
    bytes += size
  }
  if (caller === 'agent') recordReferences(tx, items.map(item => item.entryId), at, 'read')
  return { items, truncated }
}
