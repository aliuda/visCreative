// RFC 0057 Phase 2: lexical history search. The FTS5 index is derived local data in its own file next to space.db, so
// its shadow tables never enter the package schema, and it is rebuilt from space.db whenever it is missing or broken.
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { HISTORY_LIMITS, type HistoryHit, type MemoryQuoteSource, type MethodParams } from '@vis/protocol'
import { openSqliteFile, type SpaceDb, type SqliteClient } from '@vis/storage'
import { maskText } from './project-package-privacy'

export const HISTORY_INDEX_FILE = 'history-index.db'
const SCHEMA_VERSION = 1

type Source = HistoryHit['source']
const SOURCES: readonly Source[] = ['transcript', 'work_message', 'proposal']

/**
 * What a caller may read, applied inside the query before any snippet or count exists. null means unrestricted on
 * that axis; an empty list means nothing.
 */
export type HistoryVisibility = {
  sessionIds: readonly string[] | null
  workItemIds: readonly string[] | null
  proposalSessionIds: readonly string[] | null
  // since_last_run: nothing older than this
  since?: number | null
}

type Doc = { ref: string; source: Source; kind: string; sessionId: string | null; workItemId: string | null; at: number; body: string; quote: string | null }
type Row = { ref: string; source: Source; kind: string; session_id: string | null; work_item_id: string | null; at: number; body: string; quote: string | null }

export interface HistorySearch {
  search(params: MethodParams<'history.search'>, visibility: HistoryVisibility): { hits: HistoryHit[]; truncated: boolean }
  close(): void
}

export const historyIndexFiles = (dir: string) => [HISTORY_INDEX_FILE, `${HISTORY_INDEX_FILE}-wal`, `${HISTORY_INDEX_FILE}-shm`].map(name => join(dir, name))

/** Forget the derived index; the next search rebuilds it in full. */
export function removeHistoryIndex(dir: string) {
  for (const file of historyIndexFiles(dir)) rmSync(file, { force: true })
}

// Every table and column the queries below use; docs must also be the FTS5 table, not a plain one of the same name
const REQUIRED: Record<string, readonly string[]> = {
  docs: ['body', 'ref', 'source', 'kind', 'session_id', 'work_item_id', 'at', 'quote'],
  refs: ['ref', 'doc'],
  marks: ['source', 'value'],
}

// The single-column primary key each upsert's on conflict clause names; without it SQLite refuses the upsert
const KEYS: Record<string, string> = { refs: 'ref', marks: 'source' }

function hasSchema(db: SqliteClient): boolean {
  const fts = db.prepare("select sql from sqlite_master where type = 'table' and name = 'docs'").get() as { sql: string | null } | undefined
  if (!fts?.sql || !/^create virtual table\b[\s\S]*\bfts5\b/i.test(fts.sql)) return false
  return Object.entries(REQUIRED).every(([table, columns]) => {
    const info = db.prepare('select name, pk from pragma_table_info(?)').all(table) as { name: string; pk: number }[]
    const found = new Set(info.map(row => row.name))
    if (!columns.every(column => found.has(column))) return false
    const key = KEYS[table]
    if (!key) return true
    const primary = info.filter(row => row.pk > 0).map(row => row.name)
    return primary.length === 1 && primary[0] === key
  })
}

// Transcript kinds that are history: what the author typed and what the agent answered in text. Reasoning, tool calls
// and tool results never are, and an item revised into one of them loses its posting.
const TRANSCRIPT_KINDS = new Set(['user', 'assistant_text'])

const corrupt = (error: unknown) => {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || code === 'SQLITE_CANTOPEN')
}

function snippetOf(body: string, query: string): string {
  const max = HISTORY_LIMITS.snippet
  if (body.length <= max) return body
  const at = Math.max(0, body.toLowerCase().indexOf(query.toLowerCase()))
  const start = Math.max(0, Math.min(at - Math.floor((max - query.length) / 2), body.length - max))
  return body.slice(start, start + max)
}

export function createHistorySearch(deps: { dir: string; space: SpaceDb }): HistorySearch {
  const file = join(deps.dir, HISTORY_INDEX_FILE)
  let index: SqliteClient | undefined

  function open(): SqliteClient {
    if (index) return index
    let db = prepare()
    if (!db) {
      // Our version mark on a file without our tables: a foreign or half-built file. It is derived data, so it starts
      // over once; a file that still does not match after that is a real error and surfaces
      removeHistoryIndex(deps.dir)
      db = prepare()
      if (!db) throw new Error('The history index does not have the expected tables after a rebuild')
    }
    index = db
    return db
  }

  /** Open and migrate the index file; undefined when it carries our version but not our tables. */
  function prepare(): SqliteClient | undefined {
    const fresh = !existsSync(file)
    const db = openSqliteFile(file)
    try {
      db.pragma('journal_mode = WAL')
      db.pragma('busy_timeout = 5000')
      const version = db.pragma('user_version', { simple: true }) as number
      if (fresh || version !== SCHEMA_VERSION) {
        db.exec(`drop table if exists docs; drop table if exists refs; drop table if exists marks;
          create virtual table docs using fts5(body, ref unindexed, source unindexed, kind unindexed, session_id unindexed, work_item_id unindexed, at unindexed, quote unindexed, tokenize = 'trigram');
          create table refs(ref text primary key, doc integer not null);
          create table marks(source text primary key, value integer not null);
          pragma user_version = ${SCHEMA_VERSION};`)
      }
      if (!hasSchema(db)) {
        db.close()
        return undefined
      }
      db.prepare('select count(*) from refs').get()
    } catch (error) {
      db.close()
      throw error
    }
    return db
  }

  function reset() {
    index?.close()
    index = undefined
    removeHistoryIndex(deps.dir)
  }

  const raw = () => deps.space.$client

  /** Index everything that changed since each source's watermark. Text is redacted before it is stored. */
  function catchUp(db: SqliteClient) {
    const mark = (source: string) => (db.prepare('select value from marks where source = ?').get(source) as { value: number } | undefined)?.value ?? -1
    const docs: Doc[] = []
    // Refs whose source now has nothing to index, such as a transcript item revised to empty text: old words must go
    const emptied: string[] = []
    const marks: Record<string, number> = {}
    // Transcript items gain revisions as they stream, so the watermark follows updated_at and an item is replaced
    const sinceTranscript = mark('transcript')
    let top = sinceTranscript
    for (const row of raw().prepare(`select t.session_id as sessionId, t.item_id as itemId, t.kind, t.updated_at as at, json_extract(t.payload, '$.text') as text,
        json_extract(t.payload, '$.messageId') as messageId, s.work_item_id as workItemId, m.author_input as authorInput
      from transcript_entries t join sessions s on s.id = t.session_id left join messages m on m.id = json_extract(t.payload, '$.messageId')
      where t.updated_at >= ? order by t.updated_at`).iterate(sinceTranscript) as Iterable<{ sessionId: string; itemId: string; kind: string; at: number; text: unknown; messageId: unknown; workItemId: string | null; authorInput: number | null }>) {
      top = Math.max(top, row.at)
      if (!TRANSCRIPT_KINDS.has(row.kind) || typeof row.text !== 'string' || !row.text) { emptied.push(`transcript:${row.sessionId}/${row.itemId}`); continue }
      // Only an author-typed body can certify a memory quote; work deliveries and product task messages cannot
      const quote = row.kind === 'user' && row.authorInput === 1 && typeof row.messageId === 'string' ? `message:${row.messageId}` : null
      docs.push({ ref: `transcript:${row.sessionId}/${row.itemId}`, source: 'transcript', kind: row.kind, sessionId: row.sessionId, workItemId: row.workItemId, at: row.at, body: row.text, quote })
    }
    marks.transcript = top
    const sinceMessages = mark('work_message')
    top = sinceMessages
    for (const row of raw().prepare(`select id, work_item_id as workItemId, kind, body, author_input as authorInput, created_at as at, target_session_id as sessionId
      from work_messages where created_at >= ? order by created_at`).iterate(sinceMessages) as Iterable<{ id: string; workItemId: string; kind: string; body: string; authorInput: number; at: number; sessionId: string | null }>) {
      top = Math.max(top, row.at)
      if (!row.body) { emptied.push(`work_message:${row.id}`); continue }
      docs.push({ ref: `work_message:${row.id}`, source: 'work_message', kind: row.kind, sessionId: row.sessionId, workItemId: row.workItemId, at: row.at, body: row.body, quote: row.authorInput === 1 ? `work_message:${row.id}` : null })
    }
    marks.work_message = top
    // Reasons of resolved proposals, and the author's reject reasons; open proposals are not history yet
    const sinceProposals = mark('proposal')
    top = sinceProposals
    for (const row of raw().prepare(`select p.id, p.session_id as sessionId, s.work_item_id as workItemId, p.reason, p.reject_reason as rejectReason, p.resolved_at as at
      from memory_proposals p join sessions s on s.id = p.session_id where p.status not in ('pending', 'conflict') and p.resolved_at >= ? order by p.resolved_at`).iterate(sinceProposals) as Iterable<{ id: string; sessionId: string; workItemId: string | null; reason: string; rejectReason: string | null; at: number }>) {
      top = Math.max(top, row.at)
      docs.push({ ref: `proposal:${row.id}:reason`, source: 'proposal', kind: 'reason', sessionId: row.sessionId, workItemId: row.workItemId, at: row.at, body: row.reason, quote: null })
      if (row.rejectReason) docs.push({ ref: `proposal:${row.id}:reject`, source: 'proposal', kind: 'reject_reason', sessionId: row.sessionId, workItemId: row.workItemId, at: row.at, body: row.rejectReason, quote: null })
    }
    marks.proposal = top
    const find = db.prepare('select doc from refs where ref = ?')
    const drop = db.prepare('delete from docs where rowid = ?')
    const insert = db.prepare('insert into docs(body, ref, source, kind, session_id, work_item_id, at, quote) values (?, ?, ?, ?, ?, ?, ?, ?)')
    const link = db.prepare('insert into refs(ref, doc) values (?, ?) on conflict(ref) do update set doc = excluded.doc')
    const setMark = db.prepare('insert into marks(source, value) values (?, ?) on conflict(source) do update set value = excluded.value')
    db.transaction(() => {
      for (const ref of emptied) forgetRef(db, ref)
      for (const doc of docs) {
        const old = find.get(doc.ref) as { doc: number } | undefined
        if (old) drop.run(old.doc)
        const info = insert.run(maskText(doc.body), doc.ref, doc.source, doc.kind, doc.sessionId, doc.workItemId, doc.at, doc.quote)
        link.run(doc.ref, info.lastInsertRowid)
      }
      for (const [source, value] of Object.entries(marks)) setMark.run(source, value)
    })()
  }

  /** The source row still exists in space.db and is still history; any other index row is removed instead of returned. */
  function stillThere(row: Row): boolean {
    const [kind, rest] = [row.ref.slice(0, row.ref.indexOf(':')), row.ref.slice(row.ref.indexOf(':') + 1)]
    if (kind === 'transcript') {
      const slash = rest.indexOf('/')
      const entry = raw().prepare('select kind from transcript_entries where session_id = ? and item_id = ?').get(rest.slice(0, slash), rest.slice(slash + 1)) as { kind: string } | undefined
      return !!entry && TRANSCRIPT_KINDS.has(entry.kind)
    }
    if (kind === 'work_message') return !!raw().prepare('select 1 from work_messages where id = ?').get(rest)
    return !!raw().prepare('select 1 from memory_proposals where id = ?').get(rest.slice(0, rest.lastIndexOf(':')))
  }

  function query(db: SqliteClient, params: MethodParams<'history.search'>, visibility: HistoryVisibility) {
    const sources = params.sources ?? SOURCES
    const where: string[] = [`source in (${sources.map(() => '?').join(', ')})`]
    const args: unknown[] = [...sources]
    // Visibility per source: transcripts by session, work messages by work item, proposal reasons by session
    const axis = (column: string, ids: readonly string[] | null) => {
      if (ids === null) return '1'
      if (!ids.length) return '0'
      args.push(...ids)
      return `${column} in (${ids.map(() => '?').join(', ')})`
    }
    const transcript = axis('session_id', visibility.sessionIds)
    const messages = axis('work_item_id', visibility.workItemIds)
    const proposals = axis('session_id', visibility.proposalSessionIds)
    where.push(`((source = 'transcript' and ${transcript}) or (source = 'work_message' and ${messages}) or (source = 'proposal' and ${proposals}))`)
    if (visibility.since != null) { where.push('at >= ?'); args.push(visibility.since) }
    const visible = where.join(' and ')
    const columns = 'ref, source, kind, session_id, work_item_id, at, body, quote'
    const limit = params.limit + 1
    // Shorter than a trigram: a bounded case-folded scan of the newest visible rows
    if ([...params.query].length < HISTORY_LIMITS.trigram) {
      return db.prepare(`select ${columns} from (select ${columns} from docs where ${visible} order by at desc limit ${HISTORY_LIMITS.fallbackRows})
        where instr(lower(body), lower(?)) > 0 order by at desc limit ${limit}`).all(...args, params.query) as Row[]
    }
    const phrase = `"${params.query.replaceAll('"', '""')}"`
    return db.prepare(`select ${columns} from docs where docs match ? and ${visible} order by at desc limit ${limit}`).all(phrase, ...args) as Row[]
  }

  /** Session titles come straight from space.db, so they get the same masking as indexed bodies. */
  function titles(ids: readonly string[]): Map<string, string> {
    if (!ids.length) return new Map()
    const found = raw().prepare(`select id, title from sessions where id in (${ids.map(() => '?').join(', ')})`).all(...ids) as { id: string; title: string }[]
    return new Map(found.map(row => [row.id, maskText(row.title)]))
  }

  function forgetRef(db: SqliteClient, ref: string) {
    const old = db.prepare('select doc from refs where ref = ?').get(ref) as { doc: number } | undefined
    if (old) db.prepare('delete from docs where rowid = ?').run(old.doc)
    db.prepare('delete from refs where ref = ?').run(ref)
  }

  function run(params: MethodParams<'history.search'>, visibility: HistoryVisibility) {
    const db = open()
    catchUp(db)
    // Every candidate is checked against space.db, replacement pages included; each round removes at least one index
    // row, so this ends, and truncation is judged only from rows that survived
    let found = query(db, params, visibility)
    for (let gone = found.filter(row => !stillThere(row)); gone.length; gone = found.filter(row => !stillThere(row))) {
      db.transaction(() => { for (const row of gone) forgetRef(db, row.ref) })()
      found = query(db, params, visibility)
    }
    const names = titles([...new Set(found.map(row => row.session_id).filter((id): id is string => !!id))])
    const hits: HistoryHit[] = []
    let bytes = 0
    let truncated = found.length > params.limit
    for (const row of found.slice(0, params.limit)) {
      const [quoteKind, quoteId] = row.quote ? [row.quote.slice(0, row.quote.indexOf(':')), row.quote.slice(row.quote.indexOf(':') + 1)] : []
      const quoteSource: MemoryQuoteSource | undefined = quoteKind === 'message' || quoteKind === 'work_message' ? { source: quoteKind, id: quoteId! } : undefined
      const hit: HistoryHit = {
        source: row.source, id: row.ref.slice(row.ref.indexOf(':') + 1), kind: row.kind,
        ...(row.session_id ? { sessionId: row.session_id, ...(names.has(row.session_id) ? { sessionTitle: names.get(row.session_id)! } : {}) } : {}),
        ...(row.work_item_id ? { workItemId: row.work_item_id } : {}), at: row.at, snippet: snippetOf(row.body, params.query),
        ...(quoteSource ? { quoteSource } : {}),
      }
      const size = Buffer.byteLength(JSON.stringify(hit))
      if (bytes + size > HISTORY_LIMITS.bytes) { truncated = true; break }
      hits.push(hit)
      bytes += size
    }
    return { hits, truncated }
  }

  return {
    search(params, visibility) {
      try {
        return run(params, visibility)
      } catch (error) {
        if (!corrupt(error)) throw error
        // A damaged or foreign file is derived data: drop it and rebuild once from space.db
        reset()
        return run(params, visibility)
      }
    },
    close() {
      index?.close()
      index = undefined
    },
  }
}
