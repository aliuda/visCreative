import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { latestSpaceMigration, openSpaceDb, openSpaceDbAtMigration } from './open'

it('upgrades a level-36 project to the memory tables and leaves old messages unable to certify quotes (RFC 0057)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-memory-migration-'))
  try {
    const file = join(dir, 'space.db')
    const old = openSpaceDbAtMigration(file, 36)
    old.$client.prepare("INSERT INTO sessions (id, agent_kind, title, created_at) VALUES ('s', 'codex', 'Old', 1)").run()
    old.$client.prepare("INSERT INTO messages (id, session_id, text, delivery_state, created_at) VALUES ('m', 's', 'typed long ago', 'delivered', 1)").run()
    old.$client.close()
    const upgraded = openSpaceDb(file)
    try {
      expect(upgraded.$client.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
      expect(upgraded.$client.prepare('SELECT author_input FROM messages').get()).toEqual({ author_input: 0 })
      for (const table of ['memory_entries', 'memory_revisions', 'memory_anchors', 'memory_proposals', 'memory_telemetry', 'memory_state']) {
        expect(upgraded.$client.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
      }
      // The singleton cannot hold a second row
      expect(() => upgraded.$client.prepare('INSERT INTO memory_state (id, confirmed_at) VALUES (2, 1)').run()).toThrow()
      expect(upgraded.$client.pragma('foreign_key_check')).toEqual([])
    } finally { upgraded.$client.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('upgrades level-37 memory to Phase 2 runs and links, keeping rows and a clean foreign key check (RFC 0057)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vis-memory-migration-'))
  try {
    const file = join(dir, 'space.db')
    const old = openSpaceDbAtMigration(file, 37)
    const run = (sql: string) => old.$client.prepare(sql).run()
    run("INSERT INTO sessions (id, agent_kind, title, created_at) VALUES ('s', 'codex', 'Old', 1)")
    run("INSERT INTO operations (id, actor_kind, description, created_at) VALUES ('op', 'user', 'x', 1)")
    run(`INSERT INTO memory_entries (id, kind, title, statement, rationale, rejected_options, scope_tags, status, locked, origin, revision, created_at, updated_at)
      VALUES ('mem_a', 'do_not', 'No dusk', 'Never dusk light', '', '[]', '[]', 'pinned', 0, 'author', 1, 1, 1)`)
    run("INSERT INTO memory_state (id, confirmed_at) VALUES (1, 5)")
    run(`INSERT INTO memory_proposals (id, request_id, session_id, action, payload, reason, fingerprint, status, endorsements, created_at)
      VALUES ('memprop_1', 'r', 's', 'demote', '{}', 'why', 'fp', 'pending', '[]', 1)`)
    old.$client.close()
    const upgraded = openSpaceDb(file)
    try {
      const db = upgraded.$client
      expect(db.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
      expect(db.pragma('user_version', { simple: true })).toBe(0)
      for (const table of ['memory_links', 'memory_runs', 'memory_run_changes']) expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 })
      // Existing proposals are online ones; the state row keeps its confirmation with no organizer settings
      expect(db.prepare('SELECT run_id, "group" FROM memory_proposals').get()).toEqual({ run_id: null, group: null })
      expect(db.prepare('SELECT confirmed_at, session_id, auto_organize FROM memory_state').get()).toEqual({ confirmed_at: 5, session_id: null, auto_organize: null })
      // A link never joins an entry to itself
      expect(() => db.prepare("INSERT INTO memory_links (from_id, to_id, relation, created_at) VALUES ('mem_a', 'mem_a', 'refines', 1)").run()).toThrow()
      expect(db.pragma('foreign_key_check')).toEqual([])
    } finally { upgraded.$client.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('creates the Phase 2 memory tables on a fresh project with user_version 0', () => {
  const fresh = openSpaceDb(':memory:')
  try {
    const db = fresh.$client
    expect(db.prepare('SELECT count(*) - 1 AS level FROM __drizzle_migrations').get()).toEqual({ level: latestSpaceMigration() })
    expect(db.pragma('user_version', { simple: true })).toBe(0)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()
    expect(tables).toEqual(expect.arrayContaining(['memory_links', 'memory_runs', 'memory_run_changes']))
    expect(db.pragma('foreign_key_check')).toEqual([])
  } finally { fresh.$client.close() }
})
