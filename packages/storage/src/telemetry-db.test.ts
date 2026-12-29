import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { latestSpaceMigration, openSpaceDb, openSpaceDbAtMigration, openSqliteFile, openTelemetryDb } from './open'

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
