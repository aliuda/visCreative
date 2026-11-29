import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { fileURLToPath } from 'node:url'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as appSchema from './schema/app'
import * as spaceSchema from './schema/space'
import * as seriesSchema from './schema/series'
import { migrateWorkspaces } from './migrate-workspaces'

export type SpaceDb = BetterSQLite3Database<typeof spaceSchema> & { $client: Database.Database }
export type AppDb = BetterSQLite3Database<typeof appSchema> & { $client: Database.Database }
export type SeriesDb = BetterSQLite3Database<typeof seriesSchema> & { $client: Database.Database }

// Ship the migrations directory with the package; copy it when bundling into Electron.
const migrationsDir = (name: 'space' | 'app' | 'series') => fileURLToPath(new URL(`../migrations/${name}`, import.meta.url))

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

/** Open a space's space.db and run migrations. Only studiod should call this; `:memory:` is for tests. */
export function openSpaceDb(file: string): SpaceDb {
  const db = drizzle(openClient(file), { schema: spaceSchema })
  try {
    // drizzle table-rebuild migrations run in transactions; SQLite only allows toggling foreign key checks outside transactions.
    db.$client.pragma('foreign_keys = OFF')
    try {
      migrate(db, { migrationsFolder: migrationsDir('space') })
    } finally {
      db.$client.pragma('foreign_keys = ON')
    }
    if (db.$client.prepare('PRAGMA foreign_key_check').get()) throw new Error('Space database foreign key validation failed after migration')
    migrateWorkspaces(db)
    return db
  } catch (error) {
    db.$client.close()
    throw error
  }
}

/** Open the global app.db and run migrations. */
export function openAppDb(file: string): AppDb {
  const db = drizzle(openClient(file), { schema: appSchema })
  try {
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
    migrate(db, { migrationsFolder: migrationsDir('series') })
    return db
  } catch (error) {
    db.$client.close()
    throw error
  }
}


/** Read an episode without migrating it or changing its runtime state. */
export function openSpaceDbReadOnly(file: string): SpaceDb {
  const client = new Database(file, { readonly: true, fileMustExist: true })
  client.pragma('busy_timeout = 5000')
  return drizzle(client, { schema: spaceSchema })
}

type MigrationJournal = { entries: { idx: number; tag: string }[] }
// The shipped journal never changes while the process runs; read it once.
let spaceJournal: MigrationJournal | undefined
const readSpaceJournal = () => spaceJournal ??= JSON.parse(readFileSync(join(migrationsDir('space'), 'meta', '_journal.json'), 'utf8')) as MigrationJournal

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
/** A bare SQLite connection without pragmas or migrations, for files that are not live project databases (RFC 0054). */
export function openSqliteFile(file: string, options?: Database.Options): SqliteClient {
  return new Database(file, options)
}
