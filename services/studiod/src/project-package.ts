// RFC 0054: portable project packages. Export copies space.db with the SQLite backup API and strips it to portable
// content; import treats a package as hostile input and rebuilds a brand-new space.db from validated rows.
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import {
  PACKAGE_COLUMNS, PACKAGE_CONTENT_TABLES, PACKAGE_CONTENT_TYPE, PROJECT_PACKAGE_FORMAT_VERSION, PROJECT_PACKAGE_LIMITS, PROJECT_PACKAGE_SUFFIX, ProjectPackageManifest,
  type EntityRef, type PrevizDoc, type SceneDoc, type TimelineDoc,
} from '@vis/protocol'
import { latestSpaceMigration, openSpaceDb, openSpaceDbAtMigration, openSqliteFile, type SpaceDb, type SqliteClient } from '@vis/storage'

export const PACKAGE_LOCAL_TABLES = [
  'work_items', 'sessions', 'work_messages', 'agent_instances', 'messages', 'message_refs', 'turns', 'transcript_entries',
  'library_state', 'library_runs', 'library_run_changes', 'entity_proposals', 'input_snapshots', 'snapshot_items',
  'generation_jobs', 'media_tasks', 'job_inputs', 'generation_attempts', 'generation_outputs', 'delivery_bindings',
  'idempotency_keys', 'contract_migrations', 'script_batches', 'events', 'undo_entries', 'text_proposals', 'scene_proposals', 'organize_proposals',
] as const
// Present in every space.db: migrations are compared with the product's own, sqlite_sequence is never read.
export const PACKAGE_BOOKKEEPING_TABLES = ['__drizzle_migrations', 'sqlite_sequence'] as const

type Check = 'manifest' | 'files' | 'database' | 'schema' | 'migrations' | 'local_rows' | 'rows' | 'references' | 'blobs' | 'counts'
type Problem = { reason: 'space.package_invalid' | 'space.package_too_new' | 'space.package_too_large'; check: string }

export class PackageRefused extends Error {
  constructor(readonly problem: Problem) { super(`Project package refused (${problem.reason}: ${problem.check})`) }
}
const refuse = (check: Check, detail?: string): never => { throw new PackageRefused({ reason: 'space.package_invalid', check: detail ? `${check}:${detail}` : check }) }
const tooNew = (check: string): never => { throw new PackageRefused({ reason: 'space.package_too_new', check }) }
const tooLarge = (check: string): never => { throw new PackageRefused({ reason: 'space.package_too_large', check }) }

/** The stable error a refused import surfaces through the gateway. */
export function packageError(problem: Problem): VisError {
  const message = problem.reason === 'space.package_too_new' ? 'This project package was made by a newer version'
    : problem.reason === 'space.package_too_large' ? 'This project package exceeds the import limits'
      : 'This is not a valid project package'
  return VisError.of('invalid_params', problem.reason, { check: problem.check }, message)
}

// -- Export ---------------------------------------------------------

/**
 * One path segment derived from an untrusted project name, safe on every platform: no separators, no drive or stream
 * colons, no control characters, no dot-only or reserved Windows device names. Used for package and project folders.
 */
export function safeDirectoryName(name: string): string {
  let safe = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120).replace(/[.\s]+$/, '')
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(safe)) safe = `_${safe}`
  return safe || 'project'
}

function uniquePath(dir: string, base: string, suffix: string) {
  for (let n = 1; ; n++) {
    const path = join(dir, n === 1 ? `${base}${suffix}` : `${base} (${n})${suffix}`)
    if (!existsSync(path)) return path
  }
}

const blobFile = (root: string, hash: string) => join(root, 'blobs', hash.slice(0, 2), hash)

// Order matters only for readability: foreign keys are off while the copy is stripped.
function stripStatements(includeHistory: boolean): string[] {
  return [
    ...PACKAGE_LOCAL_TABLES.map(table => `DELETE FROM "${table}"`),
    // Deleted canvas content only serves the local undo stack, which stays behind.
    `DELETE FROM node_inputs WHERE node_id IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL) OR input_node_id IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL)`,
    `DELETE FROM slot_revisions WHERE slot_id IN (SELECT s.id FROM slots s JOIN nodes n ON n.id = s.node_id WHERE s.deleted_at IS NOT NULL OR n.deleted_at IS NOT NULL)`,
    `DELETE FROM slots WHERE deleted_at IS NOT NULL OR node_id IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL)`,
    `UPDATE nodes SET frame_id = NULL WHERE frame_id IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL)`,
    `DELETE FROM nodes WHERE deleted_at IS NOT NULL`,
    ...(includeHistory ? [] : [`DELETE FROM slot_revisions WHERE revision <> (SELECT current_revision FROM slots WHERE slots.id = slot_revisions.slot_id)`]),
    // Job, binding, session and person links point at local state; content and the writer kind stay.
    `UPDATE slots SET accepted_binding_id = NULL`,
    `UPDATE slot_revisions SET actor_user_id = NULL`,
    `UPDATE slot_revisions SET script_doc = json_set(script_doc, '$.sessionId', NULL) WHERE script_doc IS NOT NULL AND json_type(script_doc, '$.sessionId') IS NOT NULL`,
    `DELETE FROM operations WHERE id NOT IN (SELECT operation_id FROM slot_revisions)`,
    `UPDATE operations SET actor_session_id = NULL, actor_user_id = NULL, description = NULL`,
    `UPDATE asset_versions SET source_job_id = NULL`,
    `DELETE FROM entity_assets WHERE entity_id IN (SELECT id FROM entities WHERE deleted_at IS NOT NULL)`,
    `DELETE FROM entities WHERE deleted_at IS NOT NULL`,
    // Linked series settings already hold project copies of their media; the package keeps them as standalone settings.
    `UPDATE entities SET series_entity_id = NULL, series_revision = NULL, series_base_revision = NULL, series_member_asset_ids = '[]'`,
    `UPDATE entities SET pending_source_node_id = NULL WHERE pending_source_node_id NOT IN (SELECT id FROM nodes)`,
    `UPDATE entity_assets SET added_by_proposal_id = NULL`,
    `DELETE FROM blobs WHERE hash NOT IN (SELECT blob_hash FROM asset_versions)`,
    `DELETE FROM sqlite_sequence`,
  ]
}

export type ExportOptions = {
  db: SpaceDb
  blobPath(hash: string): string
  projectName: string
  targetDir: string
  includeHistory: boolean
  productVersion: string
  now?: () => number
}

export async function exportProjectPackage(opts: ExportOptions): Promise<{ path: string; manifest: ProjectPackageManifest }> {
  const now = opts.now ?? Date.now
  if (!isAbsolute(opts.targetDir)) throw VisError.of('invalid_params', 'space.absolute_path_required', {}, 'Project directory must be an absolute path')
  const targetDir = resolve(opts.targetDir)
  if (!statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) throw VisError.of('invalid_params', 'space.export_target_invalid', {}, 'Choose an existing folder to export into')
  const staging = join(targetDir, `.visproject-${randomUUID()}.partial`)
  mkdirSync(staging)
  try {
    const dbFile = join(staging, 'project.db')
    await opts.db.$client.backup(dbFile)
    const copy = openSqliteFile(dbFile)
    let blobs: { hash: string; size: number }[]
    let counts: ProjectPackageManifest['counts']
    try {
      copy.pragma('journal_mode = DELETE')
      copy.pragma('foreign_keys = OFF')
      copy.transaction(() => { for (const statement of stripStatements(opts.includeHistory)) copy.prepare(statement).run() })()
      if (copy.prepare('PRAGMA foreign_key_check').get()) throw new Error('Stripped package copy failed its foreign key check')
      for (const table of ['sqlite_stat1', 'sqlite_stat4']) copy.prepare(`DROP TABLE IF EXISTS ${table}`).run()
      // Rewrite every page so stripped rows do not survive in free pages.
      copy.exec('VACUUM')
      blobs = (copy.prepare('SELECT hash, byte_size AS size FROM blobs ORDER BY hash').all() as { hash: string; size: number }[])
      const n = (query: string) => (copy.prepare(query).get() as { n: number }).n
      counts = { nodes: n('SELECT count(*) AS n FROM nodes'), assets: n('SELECT count(*) AS n FROM assets'), versions: n('SELECT count(*) AS n FROM slot_revisions') }
    } finally {
      copy.close()
    }
    for (const blob of blobs) {
      const source = opts.blobPath(blob.hash)
      if (statSync(source, { throwIfNoEntry: false })?.size !== blob.size) throw VisError.of('unavailable', 'space.package_blob_missing', {}, 'An asset file of this project is missing or damaged')
      mkdirSync(join(staging, 'blobs', blob.hash.slice(0, 2)), { recursive: true })
      copyFileSync(source, blobFile(staging, blob.hash))
    }
    const manifest: ProjectPackageManifest = {
      formatVersion: PROJECT_PACKAGE_FORMAT_VERSION,
      productVersion: opts.productVersion.slice(0, 64) || 'unknown',
      // openSpaceDb migrated the open project to this build's latest level.
      storageMigration: latestSpaceMigration(),
      projectName: opts.projectName,
      exportedAt: now(),
      counts,
      blobs: blobs.map(blob => ({ sha256: blob.hash, size: blob.size })),
      totalSize: statSync(dbFile).size + blobs.reduce((sum, blob) => sum + blob.size, 0),
      options: { includeHistory: opts.includeHistory },
    }
    writeFileSync(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const path = uniquePath(targetDir, safeDirectoryName(opts.projectName), PROJECT_PACKAGE_SUFFIX)
    const rel = relative(targetDir, path)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Package path escaped the export folder')
    renameSync(staging, path)
    return { path, manifest }
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

// -- Import validation ------------------------------------------------

type SchemaEntry = { type: string; name: string; tbl_name: string; sql: string | null }
const schemaCache = new Map<number, { schema: SchemaEntry[]; migrations: { hash: string; created_at: unknown }[] }>()

function readSchema(client: SqliteClient): SchemaEntry[] {
  return (client.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all() as SchemaEntry[])
    .map(entry => ({ ...entry, sql: entry.sql === null ? null : entry.sql.replace(/\s+/g, ' ').trim() }))
}

/** The exact schema this build produces at a migration level, built once per level from the shipped migrations. */
function expectedSchema(level: number) {
  const cached = schemaCache.get(level)
  if (cached) return cached
  const db = openSpaceDbAtMigration(':memory:', level)
  try {
    const entry = { schema: readSchema(db.$client), migrations: db.$client.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id').all() as { hash: string; created_at: unknown }[] }
    schemaCache.set(level, entry)
    return entry
  } finally {
    db.$client.close()
  }
}

const CONTENT_COLUMN: Record<(typeof PACKAGE_CONTENT_TYPE.options)[number], string> = {
  image: 'asset_version_id', video: 'asset_version_id', audio: 'asset_version_id', text: 'text_body',
  script: 'script_doc', timeline: 'timeline_doc', previz: 'previz_doc', scene: 'scene_doc',
}
const CONTENT_COLUMNS = ['asset_version_id', 'text_body', 'script_doc', 'timeline_doc', 'previz_doc', 'scene_doc']

function readHeader(file: string): Buffer {
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(100)
    readSync(fd, header, 0, 100, 0)
    return header
  } finally { closeSync(fd) }
}

function regularFile(path: string, check: Check, limit?: { bytes: number; tooLarge: string }) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile()) refuse(check, 'missing')
  if (limit && stat!.size > limit.bytes) tooLarge(limit.tooLarge)
  return stat!
}

/**
 * Stream a package file into the import directory, stopping as soon as it grows past `max` bytes: a file can change
 * after it was measured, so the earlier size check alone never bounds what is read or written.
 */
export async function copyBounded(source: string, target: string, max: number, onExceed: () => PackageRefused): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256')
  let size = 0
  await pipeline(createReadStream(source), new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > max) { done(onExceed()); return }
      hash.update(chunk)
      done(null, chunk)
    },
  }), createWriteStream(target, { flags: 'wx' }))
  return { size, sha256: hash.digest('hex') }
}

async function copyVerified(source: string, target: string, expected: { sha256: string; size: number }) {
  const stat = lstatSync(source, { throwIfNoEntry: false })
  if (!stat?.isFile()) refuse('blobs', 'missing')
  if (stat!.size !== expected.size) refuse('blobs', 'size')
  const copied = await copyBounded(source, target, expected.size, () => new PackageRefused({ reason: 'space.package_invalid', check: 'blobs:size' }))
  if (copied.size !== expected.size) refuse('blobs', 'size')
  if (copied.sha256 !== expected.sha256) refuse('blobs', 'hash')
}

const PREFIX = /^[a-f0-9]{2}$/
const HASH = /^[a-f0-9]{64}$/

/**
 * The package directory holds exactly manifest.json, project.db and the listed blobs: no links, no SQLite side files,
 * no strays. Entries are read without following links, so nothing outside the package is ever opened.
 */
function checkFiles(packageDir: string, manifest: ProjectPackageManifest) {
  let hasBlobs = false
  let hasDatabase = false
  for (const entry of readdirSync(packageDir, { withFileTypes: true })) {
    if (entry.name === 'manifest.json' && entry.isFile()) continue
    if (entry.name === 'project.db' && entry.isFile()) { hasDatabase = true; continue }
    if (entry.name === 'blobs' && entry.isDirectory()) { hasBlobs = true; continue }
    refuse('files', 'unexpected')
  }
  if (!hasDatabase) refuse('database', 'missing')
  const listed = new Set(manifest.blobs.map(blob => blob.sha256))
  const found = new Set<string>()
  if (hasBlobs) {
    for (const prefix of readdirSync(join(packageDir, 'blobs'), { withFileTypes: true })) {
      if (!prefix.isDirectory() || !PREFIX.test(prefix.name)) refuse('files', 'unexpected')
      for (const file of readdirSync(join(packageDir, 'blobs', prefix.name), { withFileTypes: true })) {
        if (!file.isFile() || !HASH.test(file.name) || !file.name.startsWith(prefix.name)) refuse('files', 'unexpected')
        found.add(file.name)
      }
    }
  }
  if ([...listed].some(hash => !found.has(hash))) refuse('blobs', 'missing')
  if ([...found].some(hash => !listed.has(hash))) refuse('files', 'unexpected')
}

const errnoPath = (error: unknown): string | undefined => {
  const value = error && typeof error === 'object' && 'code' in error && 'path' in error ? (error as { path: unknown }).path : undefined
  return typeof value === 'string' ? value : undefined
}
const inside = (dir: string, path: string) => { const rel = relative(dir, resolve(path)); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) }

function readManifest(packageDir: string): ProjectPackageManifest {
  const path = join(packageDir, 'manifest.json')
  regularFile(path, 'manifest', { bytes: PROJECT_PACKAGE_LIMITS.maxManifestBytes, tooLarge: 'manifest' })
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch { return refuse('manifest', 'json') }
  // Version gates come first so a newer package says so instead of failing the shape check.
  if (raw && typeof raw === 'object') {
    const { formatVersion, storageMigration } = raw as Record<string, unknown>
    if (typeof formatVersion === 'number' && formatVersion > PROJECT_PACKAGE_FORMAT_VERSION) tooNew('format')
    if (typeof storageMigration === 'number' && storageMigration > latestSpaceMigration()) tooNew('storage')
  }
  const parsed = ProjectPackageManifest.safeParse(raw)
  if (!parsed.success) return refuse('manifest', 'shape')
  const manifest = parsed.data
  if (manifest.formatVersion !== PROJECT_PACKAGE_FORMAT_VERSION) refuse('manifest', 'format')
  if (manifest.storageMigration < PROJECT_PACKAGE_LIMITS.minStorageMigration) refuse('manifest', 'storage')
  if (manifest.counts.nodes > PROJECT_PACKAGE_LIMITS.maxNodes) tooLarge('nodes')
  if (new Set(manifest.blobs.map(blob => blob.sha256)).size !== manifest.blobs.length) refuse('manifest', 'blobs')
  return manifest
}

type Rows = Map<string, { columns: string[]; rows: unknown[][] }>

/** Read and validate every portable row of an opened, schema-checked package database. */
function readRows(client: SqliteClient): Rows {
  const rows: Rows = new Map()
  for (const table of PACKAGE_CONTENT_TABLES) {
    const columns = (client.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as { name: string }[]).map(column => column.name)
    const rules = PACKAGE_COLUMNS[table]
    for (const column of columns) if (!Object.hasOwn(rules, column)) refuse('rows', `${table}.${column}`)
    const validated: unknown[][] = []
    const statement = client.prepare(`SELECT ${columns.map(column => `"${column}"`).join(', ')} FROM "${table}"`).raw(true)
    for (const row of statement.iterate() as Iterable<unknown[]>) {
      validated.push(row.map((value, index) => {
        const column = columns[index]!
        const result = rules[column]!.safeParse(value)
        if (!result.success) refuse('rows', `${table}.${column}`)
        return result.data
      }))
    }
    rows.set(table, { columns, rows: validated })
  }
  return rows
}

function column(rows: Rows, table: string, name: string) {
  const entry = rows.get(table)!
  const index = entry.columns.indexOf(name)
  return (row: unknown[]) => row[index]
}

/**
 * Cross-row rules the schema cannot state: content matches its slot and its current revision, frames form a forest,
 * and every document and setting points at nodes and asset versions of this package.
 */
function checkContent(rows: Rows) {
  const versions = new Set(rows.get('asset_versions')!.rows.map(column(rows, 'asset_versions', 'id')) as string[])
  const needVersions = (ids: Iterable<string | null | undefined>, check: string) => { for (const id of ids) if (id != null && !versions.has(id)) refuse('references', check) }

  // Frames: only frame nodes carry a frame document, membership points at a live frame, and following it never loops.
  const nodeId = column(rows, 'nodes', 'id')
  const nodeKind = column(rows, 'nodes', 'kind')
  const nodeFrame = column(rows, 'nodes', 'frame')
  const nodeFrameId = column(rows, 'nodes', 'frame_id')
  const kinds = new Map<string, string>()
  const parents = new Map<string, string | null>()
  for (const row of rows.get('nodes')!.rows) {
    const id = nodeId(row) as string
    if ((nodeKind(row) === 'frame') !== (nodeFrame(row) !== null)) refuse('rows', 'nodes.frame')
    kinds.set(id, nodeKind(row) as string)
    parents.set(id, nodeFrameId(row) as string | null)
  }
  for (const [id, parent] of parents) {
    if (parent === null) continue
    if (parent === id || kinds.get(parent) !== 'frame') refuse('references', 'frame')
    // Frames may sit inside larger frames; a chain longer than the node count can only be a cycle.
    let steps = 0
    for (let at: string | null = parent; at !== null; at = parents.get(at) ?? null) if (at === id || ++steps > parents.size) refuse('references', 'frame')
  }
  const inputNode = column(rows, 'node_inputs', 'node_id')
  const inputSource = column(rows, 'node_inputs', 'input_node_id')
  for (const row of rows.get('node_inputs')!.rows) if (inputNode(row) === inputSource(row)) refuse('references', 'inputs')

  const slotType = new Map<string, string>()
  const current = new Map<string, number>()
  const slotId = column(rows, 'slots', 'id')
  const contentType = column(rows, 'slots', 'content_type')
  const currentRevision = column(rows, 'slots', 'current_revision')
  for (const row of rows.get('slots')!.rows) {
    slotType.set(slotId(row) as string, contentType(row) as string)
    current.set(slotId(row) as string, currentRevision(row) as number)
  }
  const revisions = rows.get('slot_revisions')!
  const at = (name: string) => revisions.columns.indexOf(name)
  const newest = new Map<string, number>()
  const present = new Set<string>()
  for (const row of revisions.rows) {
    const slot = row[at('slot_id')] as string
    const type = slotType.get(slot)
    if (!type) refuse('references', 'slot')
    const revision = row[at('revision')] as number
    newest.set(slot, Math.max(newest.get(slot) ?? 0, revision))
    present.add(`${slot}\0${revision}`)
    const allowed = CONTENT_COLUMN[type as keyof typeof CONTENT_COLUMN]
    for (const name of CONTENT_COLUMNS) {
      const index = at(name)
      if (index >= 0 && name !== allowed && row[index] !== null) refuse('rows', `slot_revisions.${name}`)
    }
    const timeline = row[at('timeline_doc')]
    if (typeof timeline === 'string') {
      const doc = JSON.parse(timeline) as TimelineDoc
      needVersions([
        ...doc.tracks.flatMap(track => track.clips.map(clip => clip.source.assetVersionId)),
        ...(doc.textTracks ?? []).flatMap(track => track.clips.flatMap(clip => clip.style.font && 'assetVersionId' in clip.style.font ? [clip.style.font.assetVersionId] : [])),
      ], 'timeline')
    }
    const previz = row[at('previz_doc')]
    if (typeof previz === 'string') {
      const doc = JSON.parse(previz) as PrevizDoc
      needVersions(doc.panels.flatMap(panel => [panel.underlay, panel.sketch, panel.image, panel.blockout]), 'previz')
    }
    const scene = row[at('scene_doc')]
    if (typeof scene === 'string') {
      const doc = JSON.parse(scene) as SceneDoc
      needVersions([...doc.objects.map(object => object.source.type === 'model' ? object.source.assetVersionId : null), ...doc.views.map(view => view.still)], 'scene')
    }
  }
  // The product writes revisions 1, 2, … and points the slot at the newest one; a package must say the same.
  for (const [slot, revision] of current) {
    if (revision === 0 ? newest.has(slot) : !present.has(`${slot}\0${revision}`) || newest.get(slot) !== revision) refuse('rows', 'slots.current_revision')
  }

  const refs = column(rows, 'entities', 'refs')
  const pending = column(rows, 'entities', 'pending_source_node_id')
  for (const row of rows.get('entities')!.rows) {
    needVersions((JSON.parse(refs(row) as string) as EntityRef[]).map(ref => ref.assetVersionId), 'entity')
    const source = pending(row) as string | null
    if (source !== null && !kinds.has(source)) refuse('references', 'entity')
  }

  // Blobs exist only for asset versions; anything else would be unreviewable bytes riding along.
  const used = new Set(rows.get('asset_versions')!.rows.map(column(rows, 'asset_versions', 'blob_hash')) as string[])
  if (rows.get('blobs')!.rows.map(column(rows, 'blobs', 'hash')).some(hash => !used.has(hash as string))) refuse('blobs', 'unreferenced')
}

const count = (rows: Rows, table: string) => rows.get(table)!.rows.length

export type ImportOptions = {
  packageDir: string
  /** Directory the rebuilt project is written to; it must not exist yet and is removed again on any failure. */
  targetDir: string
}

/**
 * Validate an untrusted package and rebuild it as a fresh project directory (space.db + blobs). Throws PackageRefused
 * with a stable reason; on any failure nothing is left at targetDir.
 */
export async function importProjectPackage(opts: ImportOptions): Promise<{ manifest: ProjectPackageManifest }> {
  if (!isAbsolute(opts.packageDir)) throw VisError.of('invalid_params', 'space.absolute_path_required', {}, 'Project directory must be an absolute path')
  const packageDir = resolve(opts.packageDir)
  let isDirectory = false
  try { isDirectory = statSync(packageDir, { throwIfNoEntry: false })?.isDirectory() ?? false } catch { refuse('files', 'unreadable') }
  if (!isDirectory) refuse('manifest', 'missing')
  if (existsSync(opts.targetDir)) throw new Error('Import target already exists')
  mkdirSync(opts.targetDir, { recursive: true })
  let packageDb: SqliteClient | undefined
  try {
    const manifest = readManifest(packageDir)
    const level = manifest.storageMigration
    checkFiles(packageDir, manifest)
    const source = join(packageDir, 'project.db')
    const dbStat = regularFile(source, 'database', { bytes: PROJECT_PACKAGE_LIMITS.maxDatabaseBytes, tooLarge: 'database' })
    const blobBytes = manifest.blobs.reduce((sum, blob) => sum + blob.size, 0)
    if (manifest.totalSize > PROJECT_PACKAGE_LIMITS.maxTotalBytes || dbStat.size + blobBytes > PROJECT_PACKAGE_LIMITS.maxTotalBytes) tooLarge('total')
    // Work on a private copy so the package cannot change between the checks and the rebuild.
    const staging = join(opts.targetDir, '.package')
    mkdirSync(staging)
    const copy = join(staging, 'project.db')
    const dbLimit = Math.min(PROJECT_PACKAGE_LIMITS.maxDatabaseBytes, PROJECT_PACKAGE_LIMITS.maxTotalBytes - blobBytes)
    await copyBounded(source, copy, dbLimit, () => new PackageRefused({ reason: 'space.package_too_large', check: 'database' }))
    if (statSync(copy).size > dbLimit) tooLarge('database')
    const header = readHeader(copy)
    // A rollback-journal database only: a WAL header would make a read-only open depend on side files.
    if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1) refuse('database', 'header')

    let rows: Rows
    try {
      packageDb = openSqliteFile(copy, { readonly: true, fileMustExist: true })
      packageDb.pragma('trusted_schema = OFF')
      packageDb.pragma('query_only = ON')
      // One error is enough to refuse; a hostile file could otherwise produce a huge report.
      const integrity = packageDb.pragma('integrity_check(1)') as { integrity_check: string }[]
      if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') refuse('database', 'integrity')
      const expected = expectedSchema(level)
      if (JSON.stringify(readSchema(packageDb)) !== JSON.stringify(expected.schema)) refuse('schema')
      const migrations = packageDb.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id').all()
      if (JSON.stringify(migrations) !== JSON.stringify(expected.migrations)) refuse('migrations')
      for (const table of PACKAGE_LOCAL_TABLES) if (packageDb.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) refuse('local_rows', table)
      const nodes = (packageDb.prepare('SELECT count(*) AS n FROM nodes').get() as { n: number }).n
      if (nodes > PROJECT_PACKAGE_LIMITS.maxNodes) tooLarge('nodes')
      if (packageDb.prepare('PRAGMA foreign_key_check').get()) refuse('references')
      rows = readRows(packageDb)
    } catch (error) {
      if (error instanceof PackageRefused) throw error
      // Corrupt files fail inside SQLite: while opening, reading the schema or scanning pages.
      return refuse('database', 'unreadable')
    } finally {
      packageDb?.close()
      packageDb = undefined
    }
    checkContent(rows)
    if (count(rows, 'nodes') !== manifest.counts.nodes || count(rows, 'assets') !== manifest.counts.assets || count(rows, 'slot_revisions') !== manifest.counts.versions) refuse('counts')

    const hash = column(rows, 'blobs', 'hash')
    const size = column(rows, 'blobs', 'byte_size')
    const blobs = new Map(rows.get('blobs')!.rows.map(row => [hash(row) as string, size(row) as number]))
    if (blobs.size !== manifest.blobs.length || manifest.blobs.some(blob => blobs.get(blob.sha256) !== blob.size)) refuse('blobs', 'manifest')
    if (statSync(copy).size + blobBytes !== manifest.totalSize) refuse('counts', 'size')
    for (const blob of manifest.blobs) {
      mkdirSync(join(opts.targetDir, 'blobs', blob.sha256.slice(0, 2)), { recursive: true })
      await copyVerified(blobFile(packageDir, blob.sha256), blobFile(opts.targetDir, blob.sha256), blob)
    }

    // Rebuild at the package's own level, then let the normal open migrate it forward.
    const spaceFile = join(opts.targetDir, 'space.db')
    const target = openSpaceDbAtMigration(spaceFile, level)
    try {
      const client = target.$client
      client.transaction(() => {
        client.pragma('defer_foreign_keys = ON')
        for (const table of PACKAGE_CONTENT_TABLES) {
          const { columns, rows: values } = rows.get(table)!
          if (!values.length) continue
          const insert = client.prepare(`INSERT INTO "${table}" (${columns.map(name => `"${name}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
          for (const row of values) insert.run(...row)
        }
      })()
    } catch {
      return refuse('references', 'rebuild')
    } finally {
      target.$client.close()
    }
    rmSync(staging, { recursive: true, force: true })
    try { openSpaceDb(spaceFile).$client.close() } catch { return refuse('references', 'migrate') }
    return { manifest }
  } catch (error) {
    packageDb?.close()
    rmSync(opts.targetDir, { recursive: true, force: true })
    // A file of the package that cannot be read (permissions, a directory where a file belongs, a link loop) is a bad
    // package, not a studiod failure; errors on our own import directory still surface as they are.
    const path = errnoPath(error)
    if (!(error instanceof PackageRefused) && path !== undefined && inside(packageDir, path)) refuse('files', 'unreadable')
    throw error
  }
}
