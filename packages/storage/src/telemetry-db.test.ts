import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DatabaseTooNewError, latestSpaceMigration, openSpaceDb, openSpaceDbAtMigration, openSqliteFile, openTelemetryDb } from './open'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-telemetry-db-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

it('opens telemetry.db with NORMAL sync and no busy wait (RFC 0063)', () => {
  const file = join(dir, 'telemetry.db')
  const db = openTelemetryDb(file)
  const read = (name: string) => db.$client.pragma(name, { simple: true })
  expect([read('journal_mode'), read('synchronous'), read('busy_timeout'), read('wal_autocheckpoint')]).toEqual(['wal', 1, 0, 0])
  const other = openSqliteFile(file)
  other.exec('BEGIN IMMEDIATE')
  const began = performance.now()
  expect(() => db.$client.exec("INSERT INTO telemetry_meta VALUES ('a', 'b')")).toThrow('locked')
  expect(performance.now() - began).toBeLessThan(1000)
  other.close()
  db.$client.close()
})

it('reports a space migration once it has committed, or its error, and says nothing for a new or current file', () => {
  const file = join(dir, 'space.db')
  const migrated = vi.fn()
  openSpaceDb(join(dir, 'new.db'), migrated).$client.close()
  openSpaceDb(join(dir, 'new.db'), migrated).$client.close()
  expect(migrated).not.toHaveBeenCalled()
  openSpaceDbAtMigration(file, latestSpaceMigration() - 1).$client.close()
  openSpaceDb(file, migrated).$client.close()
  expect(migrated.mock.calls).toEqual([[]])
  const broken = join(dir, 'broken.db')
  const old = openSpaceDbAtMigration(broken, 36)
  old.$client.exec('DROP TABLE messages')
  old.$client.close()
  expect(() => openSpaceDb(broken, migrated)).toThrow()
  expect(migrated.mock.calls[1]?.[0]).toBeInstanceOf(Error)
})

it('refuses a telemetry.db migrated by a newer build with code DATABASE_TOO_NEW and closes the handle', () => {
  const file = join(dir, 'telemetry.db')
  openTelemetryDb(file).$client.close()
  const journal = JSON.parse(readFileSync(new URL('../migrations/telemetry/meta/_journal.json', import.meta.url), 'utf8')) as { entries: { when: number }[] }
  const futureWhen = Math.max(...journal.entries.map(entry => entry.when)) + 10_000
  const raw = openSqliteFile(file)
  raw.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run('future-telemetry', futureWhen)
  raw.close()

  expect(() => openTelemetryDb(file)).toThrow(DatabaseTooNewError)
  try { openTelemetryDb(file) } catch (error) {
    expect(error).toBeInstanceOf(DatabaseTooNewError)
    expect((error as DatabaseTooNewError).code).toBe('DATABASE_TOO_NEW')
  }
  expect(existsSync(`${file}-shm`)).toBe(false)
})
