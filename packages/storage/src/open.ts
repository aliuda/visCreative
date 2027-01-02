import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { fileURLToPath } from 'node:url'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as appSchema from './schema/app'
import * as spaceSchema from './schema/space'
import * as seriesSchema from './schema/series'
import * as telemetrySchema from './schema/telemetry'
import { migrateWorkspaces } from './migrate-workspaces'

export type SpaceDb = BetterSQLite3Database<typeof spaceSchema> & { $client: Database.Database }
export type AppDb = BetterSQLite3Database<typeof appSchema> & { $client: Database.Database }
export type SeriesDb = BetterSQLite3Database<typeof seriesSchema> & { $client: Database.Database }
export type TelemetryDb = BetterSQLite3Database<typeof telemetrySchema> & { $client: Database.Database }

export type DatabaseKind = 'space' | 'app' | 'series' | 'telemetry'

export class DatabaseTooNewError extends Error {
  readonly code = 'DATABASE_TOO_NEW'
  constructor(
    readonly kind: DatabaseKind,
    readonly file: string,
    readonly appliedAt: number | null,
    readonly latestSupportedAt: number,
    readonly appliedCount: number,
    readonly supportedCount: number,
  ) {
    super(
      `Refusing to open ${kind} database ${file}: it was migrated by a newer version of visCreative `
      + `(applied ${appliedCount} migrations up to ${appliedAt ?? 'unknown'}, this build supports ${supportedCount} up to ${latestSupportedAt})`,
    )
    this.name = 'DatabaseTooNewError'
  }
}

// Ship the migrations directory with the package; copy it when bundling into Electron.
const migrationsDir = (name: DatabaseKind) => fileURLToPath(new URL(`../migrations/${name}`, import.meta.url))

function openClient(file: string): Database.Database {
  const client = new Database(file)
  try {
    // See RFC 0002 "Conventions": return success only after the commit decision is durable, hence FULL.
    client.pragma('journal_mode = WAL')
    client.pragma('synchronous = FULL')
    client.pragma('foreign_keys = ON')
    client.pragma('busy_timeout = 5000')
  } catch (error) {
    // Corrupt databases fail while setting pragmas; unclosed handles on Windows lock files and prevent directory deletion.
    client.close()
    throw error
  }
  return client
}

/**
 * Reconcile a space database that ran the pre-merge /compact branch's divergent 0049 migration
 * (`0049_lovely_steve_rogers`, adding only `messages.command` at a timestamp newer than `0049_dapper_wrecking_crew`).
 * Applies the missing 0049 hand-over migration and rewrites the journal rows to match 0049 + 0050 without touching data.
 */
function reconcilePreMergeCompactMigration(client: Database.Database): void {
  const hasJournal = client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get()
  if (!hasJournal) return
  const hasHandOvers = client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hand_overs'").get()
  if (hasHandOvers) return
  const columns = client.prepare('PRAGMA table_info(messages)').all() as { name: string }[]
  if (!columns.some(col => col.name === 'command')) return
  // Match the exact divergent 0049_lovely_steve_rogers entry (timestamp 1798204052154, adding messages.command).
  // Drizzle defines `id SERIAL PRIMARY KEY` in SQLite, leaving `id` NULL on every row, so key the deletion by rowid.
  const divergent = client.prepare('SELECT rowid FROM __drizzle_migrations WHERE created_at = 1798204052154').get() as { rowid: number } | undefined
  if (!divergent) return
  const latest = client.prepare('SELECT max(created_at) AS at FROM __drizzle_migrations').get() as { at: number | null }
  if (latest.at !== null && Number(latest.at) > 1798204052154) return
  const journal = readSpaceJournal()
  const handOverEntry = journal.entries.find(entry => entry.idx === 49)
  const compactEntry = journal.entries.find(entry => entry.idx === 50)
  if (!handOverEntry || !compactEntry) return
  const dir = migrationsDir('space')
  const handOverSql = readFileSync(join(dir, `${handOverEntry.tag}.sql`), 'utf8')
  const compactSql = readFileSync(join(dir, `${compactEntry.tag}.sql`), 'utf8')
  const hashOf = (sqlText: string) => createHash('sha256').update(sqlText).digest('hex')
  client.transaction(() => {
    // Preserve any saved command values, drop the out-of-order column, then run 0049 and 0050 in canonical order so
    // sqlite_master matches a freshly migrated database byte-for-byte for project package export/import verification.
    const savedCommands = client.prepare('SELECT id, command FROM messages WHERE command IS NOT NULL').all() as { id: string; command: string }[]
    client.exec('ALTER TABLE `messages` DROP COLUMN `command`;')
    client.prepare('DELETE FROM __drizzle_migrations WHERE rowid = ?').run(divergent.rowid)
    for (const statement of handOverSql.split('--> statement-breakpoint')) {
      if (statement.trim()) client.exec(statement)
    }
    for (const statement of compactSql.split('--> statement-breakpoint')) {
      if (statement.trim()) client.exec(statement)
    }
    if (savedCommands.length) {
      const restore = client.prepare('UPDATE messages SET command = ? WHERE id = ?')
      for (const row of savedCommands) restore.run(row.command, row.id)
    }
    const insert = client.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
    insert.run(hashOf(handOverSql), handOverEntry.when)
    insert.run(hashOf(compactSql), compactEntry.when)
  })()
}

/**
 * RFC 0065: refuse to open a database whose migration journal is ahead of this build. Drizzle's migrate() only applies
 * migrations newer than the database's latest timestamp and otherwise returns silently, which would let an older build
 * run against a newer schema after a manual downgrade.
 */
function assertDatabaseNotNewer(client: Database.Database, kind: DatabaseKind, file: string): void {
  if (!client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get()) return
  const journal = readJournal(kind)
  const latestSupportedAt = Math.max(...journal.entries.map(entry => entry.when))
  const supportedCount = journal.entries.length
  const summary = client.prepare('SELECT max(created_at) AS latest, count(*) AS applied FROM __drizzle_migrations').get() as { latest: number | string | null; applied: number }
  const appliedAt = summary.latest === null ? null : Number(summary.latest)
  if ((appliedAt !== null && appliedAt > latestSupportedAt) || summary.applied > supportedCount) {
    throw new DatabaseTooNewError(kind, file, appliedAt, latestSupportedAt, summary.applied, supportedCount)
  }
}

/** Whether an existing space.db is older than this build; false for a new file. */
function hasPendingSpaceMigration(client: Database.Database): boolean {
  if (!client.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get()) return false
  const applied = client.prepare('SELECT max(created_at) AS at FROM __drizzle_migrations').get() as { at: number | null }
  return applied.at !== null && Number(applied.at) < readSpaceJournal().entries.at(-1)!.when
}

/**
 * Open a space's space.db and run migrations. Only studiod should call this; `:memory:` is for tests. onMigrated runs once
 * when an existing file had migrations to apply: without an argument after they committed, with the error when they failed.
 */
export function openSpaceDb(file: string, onMigrated?: (error?: unknown) => void): SpaceDb {
  const db = drizzle(openClient(file), { schema: spaceSchema })
  let migrating = false
  try {
    migrating = onMigrated !== undefined && hasPendingSpaceMigration(db.$client)
    // drizzle table-rebuild migrations run in transactions; SQLite only allows toggling foreign key checks outside transactions.
    db.$client.pragma('foreign_keys = OFF')
    try {
      reconcilePreMergeCompactMigration(db.$client)
      assertDatabaseNotNewer(db.$client, 'space', file)
      migrate(db, { migrationsFolder: migrationsDir('space') })
    } finally {
      db.$client.pragma('foreign_keys = ON')
    }
    if (db.$client.prepare('PRAGMA foreign_key_check').get()) throw new Error('Space database foreign key validation failed after migration')
    migrateWorkspaces(db)
  } catch (error) {
    db.$client.close()
    if (migrating && !(error instanceof DatabaseTooNewError)) onMigrated!(error)
    throw error
  }
  if (migrating) onMigrated!()
  return db
}

/** Open the global app.db and run migrations. */
export function openAppDb(file: string): AppDb {
  const db = drizzle(openClient(file), { schema: appSchema })
  try {
    assertDatabaseNotNewer(db.$client, 'app', file)
    migrate(db, { migrationsFolder: migrationsDir('app') })
  } catch (error) {
    db.$client.close()
    throw error
  }
  return db
}

export function openSeriesDb(file: string): SeriesDb {
  const db = drizzle(openClient(file), { schema: seriesSchema })
  try {
    assertDatabaseNotNewer(db.$client, 'series', file)
    migrate(db, { migrationsFolder: migrationsDir('series') })
    return db
  } catch (error) {
    db.$client.close()
    throw error
  }
}

/**
 * RFC 0063: telemetry.db. Losing its last rows in a power cut is fine, and another process holding it must not make a
 * product operation wait, so sync is NORMAL and there is no busy wait. Checkpoints sync the disk, so the owner runs them
 * outside product operations.
 */
export function openTelemetryDb(file: string): TelemetryDb {
  const client = new Database(file, { timeout: 0 })
  try {
    client.pragma('journal_mode = WAL')
    client.pragma('synchronous = NORMAL')
    client.pragma('wal_autocheckpoint = 0')
    assertDatabaseNotNewer(client, 'telemetry', file)
    const db = drizzle(client, { schema: telemetrySchema })
    migrate(db, { migrationsFolder: migrationsDir('telemetry') })
    return db
  } catch (error) {
    client.close()
    throw error
  }
}

/** Read an episode without migrating it or changing its runtime state. */
export function openSpaceDbReadOnly(file: string): SpaceDb {
  const client = new Database(file, { readonly: true, fileMustExist: true })
  client.pragma('busy_timeout = 5000')
  return drizzle(client, { schema: spaceSchema })
}

type MigrationJournal = { entries: { idx: number; tag: string; when: number }[] }
// The shipped journals never change while the process runs; read each once.
const journals = new Map<DatabaseKind, MigrationJournal>()
function readJournal(kind: DatabaseKind): MigrationJournal {
  let journal = journals.get(kind)
  if (!journal) {
    journal = JSON.parse(readFileSync(join(migrationsDir(kind), 'meta', '_journal.json'), 'utf8')) as MigrationJournal
    journals.set(kind, journal)
  }
  return journal
}
const readSpaceJournal = () => readJournal('space')

/** idx of the newest space.db migration this build ships (RFC 0054 manifest.storageMigration). */
export function latestSpaceMigration(): number {
  return Math.max(...readSpaceJournal().entries.map(entry => entry.idx))
}

/**
 * Open a new space.db migrated only up to `level`, without the data upgrades of openSpaceDb. Project packages (RFC 0054)
 * compare an untrusted schema against it and rebuild an older package at its own level before migrating forward.
 */
export function openSpaceDbAtMigration(file: string, level: number): SpaceDb {
  const journal = readSpaceJournal()
  const entries = journal.entries.filter(entry => entry.idx <= level)
  if (!entries.length || level > latestSpaceMigration()) throw new Error(`Unknown space migration level ${level}`)
  // drizzle reads a whole migrations folder, so stage a copy that ends at the requested level.
  const folder = mkdtempSync(join(tmpdir(), 'vis-space-migrations-'))
  try {
    mkdirSync(join(folder, 'meta'))
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }))
    for (const entry of entries) copyFileSync(join(migrationsDir('space'), `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`))
    const client = new Database(file)
    const db = drizzle(client, { schema: spaceSchema })
    try {
      client.pragma('foreign_keys = OFF')
      migrate(db, { migrationsFolder: folder })
      client.pragma('foreign_keys = ON')
      return db
    } catch (error) {
      client.close()
      throw error
    }
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

export type SqliteClient = Database.Database

/**
 * RFC 0065: move the WAL into the database file before an update. It is extra safety, never a condition: the next open reads
 * a WAL that is left. A busy checkpoint does not throw, it says so in its row, so the row is read.
 */
export function checkpointWal(client: SqliteClient): 'done' | 'busy' | 'failed' {
  try {
    client.pragma('busy_timeout = 0')
    const [row] = client.pragma('wal_checkpoint(TRUNCATE)') as { busy: number }[]
    return row?.busy === 0 ? 'done' : 'busy'
  } catch { return 'failed' }
}

/** A bare SQLite connection without pragmas or migrations, for files that are not live project databases (RFC 0054). */
export function openSqliteFile(file: string, options?: Database.Options): SqliteClient {
  return new Database(file, options)
}
