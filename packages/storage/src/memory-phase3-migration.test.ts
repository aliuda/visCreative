import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { latestSpaceMigration, openAppDb, openSeriesDb, openSpaceDb, openSpaceDbAtMigration } from './open'

// RFC 0057 Phase 3: app 0009 (Working habits), series 0001 (series memory) and space 0039 (series memory pins).

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-memory-phase3-migration-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Migrate a fresh file only up to journal index `level` of one migrations folder, the way an older build left it. */
function migrateTo(name: 'app' | 'series', file: string, level: number) {
  const source = fileURLToPath(new URL(`../migrations/${name}`, import.meta.url))
  const journal = JSON.parse(readFileSync(join(source, 'meta', '_journal.json'), 'utf8')) as { entries: { idx: number; tag: string }[] }
  const entries = journal.entries.filter(entry => entry.idx <= level)
  const folder = join(dir, `${name}-migrations`)
  mkdirSync(join(folder, 'meta'), { recursive: true })
  writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
  for (const entry of entries) copyFileSync(join(source, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`))
  const client = new Database(file)
  migrate(drizzle(client), { migrationsFolder: folder })
  return client
}
const tables = (client: Database.Database) => client.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()

it('upgrades an app.db from level 8 to the Working habits tables, keeping series membership', () => {
  const file = join(dir, 'app.db')
  const old = migrateTo('app', file, 8)
  expect(tables(old)).not.toContain('working_habits')
  old.prepare("INSERT INTO series (id, name, created_at) VALUES ('series_one', 'Series', 1)").run()
  old.close()
  const upgraded = openAppDb(file)
  try {
    const db = upgraded.$client
    expect(tables(db)).toEqual(expect.arrayContaining(['working_habits', 'working_habit_drafts', 'working_habit_events']))
    expect(db.prepare('SELECT id FROM series').pluck().all()).toEqual(['series_one'])
    db.prepare("INSERT INTO working_habits (id, category, text, revision, created_at, updated_at) VALUES ('habit_1', 'language', 'Report in English', 1, 1, 1)").run()
    // A habit is enabled unless the author turns it off; a draft waits for the author
    expect(db.prepare('SELECT enabled, deleted_at FROM working_habits').get()).toEqual({ enabled: 1, deleted_at: null })
    db.prepare("INSERT INTO working_habit_drafts (id, revision, category, text, space_id, session_id, created_at) VALUES ('d', 1, 'naming', 'x', 's', 'x', 1)").run()
    expect(db.prepare('SELECT status FROM working_habit_drafts').pluck().get()).toBe('draft')
    expect(db.pragma('user_version', { simple: true })).toBe(0)
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { upgraded.$client.close() }
})

it('upgrades a series library.db from level 0 to series memory, keeping published settings', () => {
  const file = join(dir, 'library.db')
  const old = migrateTo('series', file, 0)
  expect(tables(old)).not.toContain('series_memory_entries')
  old.prepare("INSERT INTO series_entities (id, kind, name, created_at) VALUES ('seriesEntity_1', 'character', 'Hero', 1)").run()
  old.close()
  const upgraded = openSeriesDb(file)
  try {
    const db = upgraded.$client
    expect(tables(db)).toEqual(expect.arrayContaining(['series_memory_entries', 'series_memory_revisions', 'series_memory_publish_requests']))
    expect(db.prepare('SELECT id FROM series_entities').pluck().all()).toEqual(['seriesEntity_1'])
    // A revision and a receipt need their series memory
    expect(() => db.prepare("INSERT INTO series_memory_publish_requests (request_id, fingerprint, series_memory_id, revision) VALUES ('r', 'f', 'missing', 1)").run()).toThrow()
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { upgraded.$client.close() }
})

it('upgrades level-38 project memory to unpinned entries with null series columns', () => {
  const file = join(dir, 'space.db')
  const old = openSpaceDbAtMigration(file, 38)
  old.$client.prepare(`INSERT INTO memory_entries (id, kind, title, statement, rationale, rejected_options, scope_tags, status, locked, origin, revision, created_at, updated_at)
    VALUES ('mem_a', 'do_not', 'No dusk', 'Never dusk light', '', '[]', '[]', 'pinned', 0, 'author', 3, 1, 1)`).run()
  old.$client.close()
  const upgraded = openSpaceDb(file)
  try {
    const db = upgraded.$client
    // Later migrations (0040 timeline snapshots, #45) apply on top; the upgrade reaches the latest level either way
    expect(latestSpaceMigration()).toBeGreaterThanOrEqual(39)
    expect(db.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
    expect(db.prepare('SELECT revision, series_memory_id, series_revision, series_base_revision FROM memory_entries').get())
      .toEqual({ revision: 3, series_memory_id: null, series_revision: null, series_base_revision: null })
    expect(db.pragma('user_version', { simple: true })).toBe(0)
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { upgraded.$client.close() }
})
