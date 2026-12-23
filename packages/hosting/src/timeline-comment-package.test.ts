// RFC 0058 2.6 in project packages: review notes travel with their timeline, with or without history, while proposals
// and their citations stay behind. Hostile notes are refused and projects from before migration 47 still open.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest'
import { createAssetStore } from '@vis/assets'
import type { ProjectPackageManifest } from '@vis/protocol'
import { latestSpaceMigration, openSpaceDb, openSpaceDbAtMigration, openSqliteFile, spaceSchema as s } from '@vis/storage'
import { exportProjectPackage, importProjectPackage } from './index'

const root = mkdtempSync(join(tmpdir(), 'hosting-timeline-comments-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let dir: string
beforeEach(() => { dir = mkdtempSync(join(root, 'case-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const at = 1_800_000_000_000
const note = { contentRevision: 1, revision: 1, createdAt: at, updatedAt: at }

async function exported(includeHistory = true) {
  const db = openSpaceDb(join(dir, 'source.db'))
  const assets = createAssetStore({ blobsDir: join(dir, 'source-blobs') })
  db.insert(s.sessions).values({ id: 'session-local', agentKind: 'codex', title: 'Cutter', createdAt: at }).run()
  db.insert(s.operations).values({ id: 'op', actorKind: 'user', createdAt: at }).run()
  for (const [id, deletedAt] of [['cut', null], ['gone', at]] as const) {
    db.insert(s.nodes).values({ id, kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: at, deletedAt }).run()
    db.insert(s.slots).values({ id: `slot-${id}`, nodeId: id, slotKey: 'main', contentType: 'timeline', currentRevision: 2, deletedAt }).run()
    for (const revision of [1, 2]) db.insert(s.slotRevisions).values({ slotId: `slot-${id}`, revision, timelineDoc: { version: 1, tracks: [] }, operationId: 'op', createdAt: at }).run()
  }
  db.insert(s.nodes).values({ id: 'words', kind: 'text', x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: at }).run()
  db.insert(s.slots).values({ id: 'slot-words', nodeId: 'words', slotKey: 'main', contentType: 'text' }).run()
  db.insert(s.timelineComments).values([
    { ...note, id: 'moment', slotId: 'slot-cut', startMs: 1200, body: 'Hold this longer' },
    { ...note, id: 'span', slotId: 'slot-cut', startMs: 2000, endMs: 3500, body: 'Too dark', resolvedAt: at, revision: 2 },
    { ...note, id: 'orphan', slotId: 'slot-gone', startMs: 0, body: 'Note on a deleted cut' },
  ]).run()
  db.insert(s.timelineProposals).values({ id: 'proposal', slotId: 'slot-cut', sessionId: 'session-local', baseRevision: 2, summary: 'Held', timelineDoc: { version: 1, tracks: [] }, status: 'pending', createdAt: at, commentThreadIds: ['moment'] }).run()
  mkdirSync(join(dir, 'out'))
  const { path } = await exportProjectPackage({ db, blobPath: hash => assets.blobPath(hash), projectName: 'Pier', targetDir: join(dir, 'out'), includeHistory, productVersion: 'test' })
  db.$client.close()
  return path
}

/** Change the packaged database and keep the manifest consistent, as a hostile package would */
function tamper(path: string, sql: string) {
  const file = join(path, 'project.db')
  const before = statSync(file).size
  const db = openSqliteFile(file)
  db.pragma('foreign_keys = OFF')
  db.exec(sql)
  db.close()
  const manifest = JSON.parse(readFileSync(join(path, 'manifest.json'), 'utf8')) as ProjectPackageManifest
  writeFileSync(join(path, 'manifest.json'), JSON.stringify({ ...manifest, totalSize: manifest.totalSize - before + statSync(file).size }))
}

it.each([true, false])('moves notes with their timeline and leaves proposals and sessions behind, with history %s', async includeHistory => {
  const path = await exported(includeHistory)
  const bytes = readFileSync(join(path, 'project.db'))
  for (const local of ['session-local', 'Note on a deleted cut']) expect(bytes.includes(local), local).toBe(false)
  await importProjectPackage({ packageDir: path, targetDir: join(dir, 'imported') })
  const db = openSpaceDb(join(dir, 'imported', 'space.db'))
  try {
    expect(db.select().from(s.timelineComments).orderBy(s.timelineComments.startMs).all()).toEqual([
      { ...note, id: 'moment', slotId: 'slot-cut', startMs: 1200, endMs: null, body: 'Hold this longer', resolvedAt: null },
      { ...note, id: 'span', slotId: 'slot-cut', startMs: 2000, endMs: 3500, body: 'Too dark', resolvedAt: at, revision: 2 },
    ])
    expect(db.select().from(s.timelineProposals).all()).toEqual([])
  } finally { db.$client.close() }
})

it.each([
  ['a span that ends before it starts', 'UPDATE timeline_comments SET end_ms = 1', 'end_ms'],
  ['a time past the timeline limit', "UPDATE timeline_comments SET start_ms = 99999999 WHERE id = 'moment'", 'start_ms'],
  ['a note on something that is not a timeline', "UPDATE timeline_comments SET slot_id = 'slot-words', content_revision = 0", 'slot'],
  ['a note on a revision that never existed', 'UPDATE timeline_comments SET content_revision = 3', 'content_revision'],
  ['an oversized body', "UPDATE timeline_comments SET body = printf('%.*c', 4001, 'x')", 'body'],
  ['more notes than a timeline keeps', "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO timeline_comments SELECT 'extra-' || i, 'slot-cut', i, NULL, 'x', 1, NULL, 1, 1, 1 FROM n", 'limit'],
])('refuses %s', async (_name, sql, where) => {
  const path = await exported()
  tamper(path, sql)
  await expect(importProjectPackage({ packageDir: path, targetDir: join(dir, 'imported') })).rejects.toMatchObject({ problem: { reason: 'space.package_invalid', check: `rows:timeline_comments.${where}` } })
})

it.each([45, 46])('opens a level %i project with its proposals citing nothing', level => {
  const file = join(dir, 'old.db')
  const old = openSpaceDbAtMigration(file, level)
  old.$client.exec(`INSERT INTO sessions (id, agent_kind, title, created_at) VALUES ('kept', 'codex', 'Kept', 1);
    INSERT INTO nodes (id, kind, x, y, w, h, z, created_at) VALUES ('cut', 'timeline', 0, 0, 1, 1, 0, 1);
    INSERT INTO slots (id, node_id, slot_key, content_type) VALUES ('slot', 'cut', 'main', 'timeline');
    INSERT INTO timeline_proposals (id, slot_id, session_id, base_revision, summary, timeline_doc, status, created_at) VALUES ('proposal', 'slot', 'kept', 1, 'Older', '{"version":1,"tracks":[]}', 'pending', 1)`)
  // Migration 46 (RFC 0058 2.4) added these columns; what they hold must survive the step to 47
  if (level === 46) old.$client.exec(`INSERT INTO blobs (hash, byte_size, created_at) VALUES ('${'a'.repeat(64)}', 1, 1);
    INSERT INTO assets (id, kind, origin, created_at) VALUES ('asset', 'video', 'import', 1);
    INSERT INTO asset_versions (id, asset_id, version, blob_hash, mime, source_filename, start_timecode, created_at) VALUES ('take', 'asset', 1, '${'a'.repeat(64)}', 'video/mp4', 'A001.mov', '01:00:00:00', 1)`)
  expect(old.$client.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level })
  old.$client.close()
  const db = openSpaceDb(file)
  try {
    expect(db.select().from(s.timelineProposals).get()).toMatchObject({ id: 'proposal', summary: 'Older', commentThreadIds: [] })
    expect(db.select().from(s.timelineComments).all()).toEqual([])
    expect(db.select().from(s.assetVersions).all()).toEqual(level === 46 ? [expect.objectContaining({ id: 'take', sourceFilename: 'A001.mov', startTimecode: '01:00:00:00' })] : [])
    expect(db.$client.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
    expect(db.$client.pragma('foreign_key_check')).toEqual([])
  } finally { db.$client.close() }
})
