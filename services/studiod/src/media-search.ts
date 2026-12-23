// RFC 0058 2.2: search over transcripts, shot labels and timeline captions. Like the history index, the FTS5 index is
// derived local data in its own file next to space.db. Unlike it, there are no watermarks: every search compares the ids
// and revisions the project holds with the ones indexed, so a clock that moves backwards cannot hide or keep text.
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { VisError } from '@vis/domain'
import { MEDIA_SEARCH_LIMITS, Transcript, type MediaSearchHit, type MediaSearchKind, type MethodParams, type MethodResult, type TimelineDoc } from '@vis/protocol'
import { openSqliteFile, type SpaceDb, type SqliteClient } from '@vis/storage'

export const MEDIA_INDEX_FILE = 'media-index.db'
const SCHEMA_VERSION = 1
const KINDS: readonly MediaSearchKind[] = ['transcript', 'label', 'caption']
/** Rows a query too short for the trigram index reads at most; a scan that stops here says truncated */
export const MEDIA_SCAN_ROWS = 20_000

const REQUIRED: Record<string, readonly string[]> = {
  docs: ['body'],
  entries: ['doc', 'ref', 'kind', 'asset_version_id', 'slot_id', 'start_ms', 'end_ms', 'item', 'edited_by'],
  sources: ['ref', 'tag'],
}

type Slot = { slotId: string; nodeId: string; title: string | null; revision: number }
type Entry = { kind: MediaSearchKind; assetVersionId: string | null; slotId: string | null; startMs: number; endMs: number; item: string | null; editedBy: 'user' | 'agent' | null; body: string }
type Params = MethodParams<'media.search'>

export interface MediaSearch {
  search(params: Params): MethodResult<'media.search'>
  close(): void
}

export const mediaIndexFiles = (dir: string) => [MEDIA_INDEX_FILE, `${MEDIA_INDEX_FILE}-wal`, `${MEDIA_INDEX_FILE}-shm`].map(name => join(dir, name))

/** Forget the derived index; the next search rebuilds it in full. */
export function removeMediaIndex(dir: string) {
  for (const file of mediaIndexFiles(dir)) rmSync(file, { force: true })
}

const corrupt = (error: unknown) => {
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB' || code === 'SQLITE_CANTOPEN')
}

function hasSchema(db: SqliteClient): boolean {
  if (db.pragma('user_version', { simple: true }) !== SCHEMA_VERSION) return false
  const fts = db.prepare("select sql from sqlite_master where type = 'table' and name = 'docs'").get() as { sql: string | null } | undefined
  if (!fts?.sql || !/^create virtual table\b[\s\S]*\bfts5\b[\s\S]*trigram/i.test(fts.sql)) return false
  return Object.entries(REQUIRED).every(([table, columns]) => {
    const found = new Set((db.prepare('select name from pragma_table_info(?)').all(table) as { name: string }[]).map(row => row.name))
    return columns.every(column => found.has(column))
  })
}

function snippetOf(body: string, query: string): string {
  const max = MEDIA_SEARCH_LIMITS.snippet
  if (body.length <= max) return body
  const at = Math.max(0, body.toLowerCase().indexOf(query.toLowerCase()))
  const start = Math.max(0, Math.min(at - Math.floor((max - query.length) / 2), body.length - max))
  // The window may cut an emoji or a rare character in half
  return body.slice(start, start + max).replace(/^[\uDC00-\uDFFF]/, '').replace(/[\uD800-\uDBFF]$/, '')
}

export function createMediaSearch(deps: { dir: string; space: SpaceDb }): MediaSearch {
  const file = join(deps.dir, MEDIA_INDEX_FILE)
  let index: SqliteClient | undefined
  let closed = false
  const raw = () => deps.space.$client

  function reset() {
    index?.close()
    index = undefined
    removeMediaIndex(deps.dir)
  }

  function open(): SqliteClient {
    // Someone may delete the derived file while it is open; the old handle would keep writing to a file nobody can find
    if (index && existsSync(file)) return index
    if (index || !existsSync(file)) reset()
    index = prepare()
    if (!index) {
      // A foreign, older or half-built file. It is derived data, so it starts over once
      reset()
      index = prepare()
      if (!index) throw new Error('The media index does not have the expected tables after a rebuild')
    }
    return index
  }

  /** Open the index, creating a missing one; undefined when an existing file is not this index. */
  function prepare(): SqliteClient | undefined {
    const fresh = !existsSync(file)
    const db = openSqliteFile(file)
    try {
      db.pragma('journal_mode = WAL')
      db.pragma('busy_timeout = 5000')
      if (fresh) {
        db.transaction(() => db.exec(`create virtual table docs using fts5(body, tokenize = 'trigram');
          create table entries(doc integer primary key, ref text not null, kind text not null, asset_version_id text, slot_id text, start_ms integer not null, end_ms integer not null, item text, edited_by text);
          create index entries_ref on entries(ref);
          create table sources(ref text primary key, tag text not null);
          pragma user_version = ${SCHEMA_VERSION};`))()
      }
      if (hasSchema(db)) return db
    } catch (error) {
      db.close()
      throw error
    }
    db.close()
    return undefined
  }

  /** Live timelines at their current revision; hidden text tracks count, since their text is still in the cut */
  const timelines = () => raw().prepare(`select s.id as slotId, s.node_id as nodeId, n.title, s.current_revision as revision
    from slots s join nodes n on n.id = s.node_id
    where s.content_type = 'timeline' and s.current_revision > 0 and s.deleted_at is null and n.deleted_at is null`).all() as Slot[]

  /** Everything searchable now: a stable ref, and a tag that differs whenever its text can differ */
  function sources(slots: readonly Slot[]): Map<string, string> {
    const found = new Map<string, string>()
    // A transcript run again replaces its row under a new id
    for (const { id } of raw().prepare('select id from media_transcripts').all() as { id: string }[]) found.set(`transcript:${id}`, '')
    for (const { id, revision } of raw().prepare('select id, revision from media_shot_labels').all() as { id: string; revision: number }[]) found.set(`label:${id}`, String(revision))
    for (const { slotId, revision } of slots) found.set(`caption:${slotId}`, String(revision))
    return found
  }

  function entriesOf(ref: string): Entry[] {
    const kind = ref.slice(0, ref.indexOf(':'))
    const id = ref.slice(kind.length + 1)
    const base = { assetVersionId: null, slotId: null, item: null, editedBy: null }
    if (kind === 'transcript') {
      const row = raw().prepare('select asset_version_id as assetVersionId, transcript from media_transcripts where id = ?').get(id) as { assetVersionId: string; transcript: string }
      const transcript = Transcript.safeParse(JSON.parse(row.transcript))
      // A row of another transcript format is as unreadable here as it is to media.analyze
      if (!transcript.success) return []
      return transcript.data.segments.map(({ startMs, endMs, text }) => ({ ...base, kind, assetVersionId: row.assetVersionId, startMs, endMs, body: text }))
    }
    if (kind === 'label') {
      const row = raw().prepare('select asset_version_id as assetVersionId, start_ms as startMs, end_ms as endMs, text as body, edited_by as editedBy from media_shot_labels where id = ?').get(id) as Pick<Entry, 'assetVersionId' | 'startMs' | 'endMs' | 'body' | 'editedBy'>
      return [{ ...base, ...row, kind, item: id }]
    }
    const row = raw().prepare(`select r.timeline_doc as doc from slots s join slot_revisions r on r.slot_id = s.id and r.revision = s.current_revision where s.id = ?`).get(id) as { doc: string | null } | undefined
    const doc = row?.doc ? JSON.parse(row.doc) as TimelineDoc : undefined
    return (doc?.textTracks ?? []).flatMap(track => track.clips.map(clip => ({
      ...base, kind: 'caption' as const, slotId: id, item: clip.id, startMs: clip.startMs, endMs: clip.startMs + clip.durationMs, body: clip.text,
    })))
  }

  /** Bring the index to exactly the current set of sources, in one transaction. */
  function catchUp(db: SqliteClient, wanted: ReadonlyMap<string, string>) {
    const indexed = new Map((db.prepare('select ref, tag from sources').all() as { ref: string; tag: string }[]).map(row => [row.ref, row.tag]))
    const gone = [...indexed].filter(([ref, tag]) => wanted.get(ref) !== tag).map(([ref]) => ref)
    const added = [...wanted].filter(([ref, tag]) => indexed.get(ref) !== tag)
    if (!gone.length && !added.length) return
    const dropDocs = db.prepare('delete from docs where rowid in (select doc from entries where ref = ?)')
    const dropEntries = db.prepare('delete from entries where ref = ?')
    const dropSource = db.prepare('delete from sources where ref = ?')
    const addDoc = db.prepare('insert into docs(body) values (?)')
    const addEntry = db.prepare('insert into entries(doc, ref, kind, asset_version_id, slot_id, start_ms, end_ms, item, edited_by) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const addSource = db.prepare('insert into sources(ref, tag) values (?, ?)')
    db.transaction(() => {
      for (const ref of gone) { dropDocs.run(ref); dropEntries.run(ref); dropSource.run(ref) }
      for (const [ref, tag] of added) {
        for (const entry of entriesOf(ref)) {
          if (!entry.body.trim() || entry.endMs <= entry.startMs) continue
          const { lastInsertRowid } = addDoc.run(entry.body)
          addEntry.run(lastInsertRowid, ref, entry.kind, entry.assetVersionId, entry.slotId, entry.startMs, entry.endMs, entry.item, entry.editedBy)
        }
        addSource.run(ref, tag)
      }
    })()
  }

  function query(db: SqliteClient, params: Params): { rows: Entry[]; truncated: boolean } {
    const kinds = [...new Set(params.kinds ?? KINDS)]
    const where = [`e.kind in (${kinds.map(() => '?').join(', ')})`]
    const args: unknown[] = [...kinds]
    // Captions belong to a timeline, not to a source version, so naming a version leaves them out
    if (params.assetVersionId) { where.push('e.asset_version_id = ?'); args.push(params.assetVersionId) }
    const columns = 'e.kind, e.asset_version_id as assetVersionId, e.slot_id as slotId, e.start_ms as startMs, e.end_ms as endMs, e.item, e.edited_by as editedBy, docs.body'
    // Descriptions first: they are few and written on purpose, while speech can fill any limit
    const order = "case e.kind when 'label' then 0 when 'transcript' then 1 else 2 end, coalesce(e.asset_version_id, e.slot_id), e.start_ms, e.end_ms, e.doc"
    const from = `from docs join entries e on e.doc = docs.rowid where ${where.join(' and ')}`
    const rows: Entry[] = []
    // Overlapping transcripts of one source repeat the same segment; it is one hit
    const seen = new Set<string>()
    /** False once one hit past the limit is known */
    const take = (row: Entry) => {
      const key = JSON.stringify([row.kind, row.assetVersionId, row.slotId, row.startMs, row.endMs, row.item, row.body])
      if (!seen.has(key)) { seen.add(key); rows.push(row) }
      return rows.length <= params.limit
    }
    const done = (cut: boolean) => ({ rows: rows.slice(0, params.limit), truncated: cut || rows.length > params.limit })
    if ([...params.query].length < MEDIA_SEARCH_LIMITS.trigram) {
      const needle = params.query.toLowerCase()
      let scanned = 0
      for (const row of db.prepare(`select ${columns} ${from} order by ${order} limit ${MEDIA_SCAN_ROWS + 1}`).iterate(...args) as Iterable<Entry>) {
        if (++scanned > MEDIA_SCAN_ROWS) return done(true)
        if (row.body.toLowerCase().includes(needle) && !take(row)) break
      }
      return done(false)
    }
    const phrase = `"${params.query.replaceAll('"', '""')}"`
    for (const row of db.prepare(`select ${columns} ${from} and docs match ? order by ${order}`).iterate(...args, phrase) as Iterable<Entry>) {
      if (!take(row)) break
    }
    return done(false)
  }

  /** Per version, a live slot to cut from: one that holds it now before one that held it, then the oldest node. */
  function holders(ids: readonly string[]) {
    const found = new Map<string, { nodeId?: string; slotId?: string; title?: string }>()
    if (!ids.length) return found
    const marks = ids.map(() => '?').join(', ')
    for (const row of raw().prepare(`select v.id, a.display_name as name from asset_versions v join assets a on a.id = v.asset_id where v.id in (${marks})`).all(...ids) as { id: string; name: string | null }[]) {
      found.set(row.id, row.name ? { title: row.name } : {})
    }
    const slots = raw().prepare(`select r.asset_version_id as id, s.id as slotId, n.id as nodeId, n.title from slot_revisions r
      join slots s on s.id = r.slot_id join nodes n on n.id = s.node_id
      where r.asset_version_id in (${marks}) and s.deleted_at is null and n.deleted_at is null
      order by r.revision = s.current_revision desc, n.created_at, n.id, s.id`).all(...ids) as { id: string; slotId: string; nodeId: string; title: string | null }[]
    for (const { id, slotId, nodeId, title } of slots) {
      const known = found.get(id)
      if (known?.slotId) continue
      found.set(id, { ...known, nodeId, slotId, ...(title ? { title } : {}) })
    }
    return found
  }

  function run(params: Params): MethodResult<'media.search'> {
    // Read space.db first: a project that has closed fails here, before an index file is created again
    const slots = timelines()
    const wanted = sources(slots)
    const db = open()
    catchUp(db, wanted)
    const { rows, truncated: more } = query(db, params)
    const versions = holders([...new Set(rows.flatMap(row => row.assetVersionId ?? []))])
    const cuts = new Map(slots.map(slot => [slot.slotId, slot]))
    const hits: MediaSearchHit[] = []
    let bytes = 0
    let truncated = more
    for (const row of rows) {
      const span = { startMs: row.startMs, endMs: row.endMs, snippet: snippetOf(row.body, params.query) }
      let hit: MediaSearchHit
      if (row.kind === 'caption') {
        const { nodeId, slotId, title, revision } = cuts.get(row.slotId!)!
        hit = { kind: 'caption', ...span, nodeId, slotId, ...(title ? { title } : {}), revision, clipId: row.item! }
      } else {
        const source = { assetVersionId: row.assetVersionId!, ...versions.get(row.assetVersionId!) }
        hit = row.kind === 'label' ? { kind: 'label', ...span, ...source, labelId: row.item!, editedBy: row.editedBy! } : { kind: 'transcript', ...span, ...source }
      }
      const size = Buffer.byteLength(JSON.stringify(hit))
      if (bytes + size > MEDIA_SEARCH_LIMITS.bytes) { truncated = true; break }
      hits.push(hit)
      bytes += size
    }
    return { status: 'ready', hits, truncated }
  }

  return {
    search(params) {
      if (closed) throw VisError.of('unavailable', 'media.interrupted', {}, 'The project is closing')
      try {
        return run(params)
      } catch (error) {
        // Only a damaged index is dropped and rebuilt, once; an error from space.db itself repeats and surfaces
        if (!corrupt(error)) throw error
        reset()
        return run(params)
      }
    },
    close() {
      closed = true
      index?.close()
      index = undefined
    },
  }
}
