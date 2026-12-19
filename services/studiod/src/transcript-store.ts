import { ulid, VisError } from '@vis/domain'
import { Transcript, type TranscriptSegment } from '@vis/protocol'
import { and, asc, desc, eq, gt, gte, lt, lte, or, spaceSchema, sql, type SpaceDb } from '@vis/storage'

const table = spaceSchema.mediaTranscripts
const schemaVersion = 1
const slackMs = 50

type Row = typeof table.$inferSelect
export type StoredTranscript = Omit<Row, 'createdAt' | 'schemaVersion' | 'language'> & { language?: string }
type Query = { assetVersionId: string; startMs: number; endMs: number; language?: string }

export function upsert(db: SpaceDb, row: Omit<StoredTranscript, 'id'>): string {
  const transcript = Transcript.parse(row.transcript)
  const now = Date.now()
  const id = `speech_${ulid(now)}`
  // Replace assigns a fresh SQLite rowid even on a rerun, breaking ties between writes in the same millisecond.
  db.run(sql`INSERT OR REPLACE INTO ${table}
    (id, asset_version_id, start_ms, end_ms, engine, language_hint, language, truncated, transcript, schema_version, created_at)
    VALUES (${id}, ${row.assetVersionId}, ${row.startMs}, ${row.endMs}, ${row.engine}, ${row.languageHint},
      ${row.language ?? null}, ${Number(row.truncated)}, ${JSON.stringify(transcript)}, ${schemaVersion}, ${now})`)
  return id
}

function stored(row: Row | undefined): StoredTranscript | undefined {
  if (!row) return undefined
  const { createdAt, schemaVersion, language, ...rest } = row
  return language === null ? rest : { ...rest, language }
}

export function getById(db: SpaceDb, id: string): StoredTranscript | undefined {
  return stored(db.select().from(table).where(and(eq(table.id, id), eq(table.schemaVersion, schemaVersion))).get())
}

function covering(query: Query) {
  return and(
    eq(table.schemaVersion, schemaVersion),
    eq(table.assetVersionId, query.assetVersionId),
    lt(table.startMs, query.endMs),
    gt(table.endMs, query.startMs),
    lte(table.startMs, query.startMs + slackMs),
    gte(table.endMs, query.endMs - slackMs),
    query.language ? or(eq(table.languageHint, query.language), eq(table.language, query.language)) : undefined,
  )
}

export function findCovering(db: SpaceDb, query: Query): StoredTranscript | undefined {
  return stored(db.select().from(table).where(covering(query))
    .orderBy(asc(table.truncated), desc(table.createdAt), desc(sql`rowid`)).limit(1).get())
}

function stale(): never {
  throw VisError.of('invalid_params', 'media.cursor_stale', {}, 'Restart transcript paging without a cursor')
}

export function pageTranscript(db: SpaceDb, query: Query & { cursor?: string }) {
  let row: StoredTranscript | undefined
  let index = 0
  if (query.cursor === undefined) {
    row = findCovering(db, query)
    if (!row) return undefined
  } else {
    // A continuation must never become a recognition miss or switch to another covering row.
    const [id, offset, extra] = query.cursor.split('.')
    if (!id || !offset || extra !== undefined || !/^[1-9]\d*$/.test(offset)) stale()
    index = Number(offset)
    row = stored(db.select().from(table).where(and(eq(table.id, id), covering(query))).get())
    if (!row || index >= row.transcript.segments.length) stale()
  }

  // Keep the unpaged transcript out of the result, even if a caller spreads the page into a response.
  const { transcript, ...metadata } = row
  const segments: TranscriptSegment[] = []
  let chars = 0
  let words = 0
  for (let i = index; i < transcript.segments.length; i++) {
    const segment = transcript.segments[i]!
    if (segment.endMs <= query.startMs || segment.startMs >= query.endMs) continue
    chars += segment.text.length
    words += segment.words?.length ?? 0
    if (segments.length === 300 || words > 3000 || chars > 48_000) {
      return { row: metadata, segments, nextCursor: `${row.id}.${i}` }
    }
    segments.push(segment)
  }
  return { row: metadata, segments }
}
