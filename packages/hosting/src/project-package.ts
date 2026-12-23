// RFC 0054: portable project packages. Export copies space.db with the SQLite backup API and strips it to portable
// content; import treats a package as hostile input and rebuilds a brand-new space.db from validated rows.
import { createHash, randomUUID } from 'node:crypto'
import { constants, fstatSync, realpathSync, createReadStream, createWriteStream, copyFileSync, linkSync, mkdtempSync, existsSync, lstatSync, mkdirSync, openSync, readSync, closeSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import {
  PACKAGE_COLUMNS, PACKAGE_CONTENT_TABLES, PACKAGE_CONTENT_TYPE, PROJECT_PACKAGE_FORMAT_VERSION, PROJECT_PACKAGE_LIMITS, PROJECT_PACKAGE_SUFFIX, ProjectPackageManifest, SHOT_LIMITS, TIMELINE_COMMENT_LIMITS, TIMELINE_SNAPSHOT_LIMITS, UserId,
  type AssetKind, type EntityRef, type PrevizDoc, type SceneDoc, type TimelineDoc,
} from '@vis/protocol'
import { latestSpaceMigration, openSpaceDbReadOnly, openSpaceDb, openSpaceDbAtMigration, openSqliteFile, type SpaceDb, type SqliteClient } from '@vis/storage'

export const PACKAGE_LOCAL_TABLES = [
  'work_items', 'sessions', 'work_messages', 'agent_instances', 'messages', 'message_refs', 'turns', 'transcript_entries',
  'library_state', 'library_runs', 'library_run_changes', 'entity_proposals', 'input_snapshots', 'snapshot_items',
  'generation_jobs', 'media_tasks', 'media_transcripts', 'media_shot_analyses', 'job_inputs', 'generation_attempts', 'generation_outputs', 'delivery_bindings',
  'idempotency_keys', 'contract_migrations', 'script_batches', 'events', 'undo_entries', 'text_proposals', 'scene_proposals', 'organize_proposals',
  // RFC 0058 1.3: timeline proposals cite local sessions and are never portable content
  'timeline_proposals',
  // RFC 0057: proposals cite sessions and turns, telemetry is per machine, and confirmation is the importer's own act.
  'memory_proposals', 'memory_telemetry', 'memory_state',
  // RFC 0057 Phase 2: Organize memory runs belong to this machine's sessions; links travel as content
  'memory_runs', 'memory_run_changes',
  // RFC 0059: chapters exist only in works, which never package; a project package that carries one is refused
  'chapters',
] as const
// Present in every space.db: migrations are compared with the product's own, rebuilt sequence state is compared with a fresh database.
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

export function uniquePath(dir: string, base: string, suffix: string) {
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
    // Foreign keys are off here, so the snapshot cascade does not fire: snapshots of a deleted timeline go first.
    `DELETE FROM timeline_snapshots WHERE slot_id IN (SELECT s.id FROM slots s JOIN nodes n ON n.id = s.node_id WHERE s.deleted_at IS NOT NULL OR n.deleted_at IS NOT NULL)`,
    `DELETE FROM timeline_comments WHERE slot_id IN (SELECT s.id FROM slots s JOIN nodes n ON n.id = s.node_id WHERE s.deleted_at IS NOT NULL OR n.deleted_at IS NOT NULL)`,
    `DELETE FROM slots WHERE deleted_at IS NOT NULL OR node_id IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL)`,
    `UPDATE nodes SET frame_id = NULL WHERE frame_id IN (SELECT id FROM nodes WHERE deleted_at IS NOT NULL)`,
    `DELETE FROM nodes WHERE deleted_at IS NOT NULL`,
    ...(includeHistory ? [] : [
      `DELETE FROM slot_revisions WHERE revision <> (SELECT current_revision FROM slots WHERE slots.id = slot_revisions.slot_id)`,
      // Named snapshots are timeline history (RFC 0024 #45); a package without history carries none
      `DELETE FROM timeline_snapshots`,
      // Memory history goes with canvas history; the current revision stays so the entry can still be restored to itself.
      `DELETE FROM memory_revisions WHERE revision <> (SELECT revision FROM memory_entries WHERE memory_entries.id = memory_revisions.entry_id)`,
    ]),
    // Job, binding, session and person links point at local state; content and the writer kind stay.
    `UPDATE slots SET accepted_binding_id = NULL`,
    `UPDATE slot_revisions SET actor_user_id = NULL`,
    `UPDATE slot_revisions SET script_doc = json_set(script_doc, '$.sessionId', NULL) WHERE script_doc IS NOT NULL AND json_type(script_doc, '$.sessionId') IS NOT NULL`,
    // The quote source names a local message; the quote text itself is content and stays.
    `UPDATE memory_entries SET author_quote_source = NULL`,
    // Series memory copies hold their content already; the package keeps them as standalone entries (RFC 0057 Phase 3).
    `UPDATE memory_entries SET series_memory_id = NULL, series_revision = NULL, series_base_revision = NULL`,
    `UPDATE memory_revisions SET actor_user_id = NULL`,
    // Runs after both revision prunes, so an operation kept only by a memory revision survives.
    `DELETE FROM operations WHERE id NOT IN (SELECT operation_id FROM slot_revisions UNION SELECT operation_id FROM memory_revisions)`,
    `UPDATE operations SET actor_session_id = NULL, actor_user_id = NULL, description = NULL`,
    `UPDATE asset_versions SET source_job_id = NULL`,
    `UPDATE media_shot_labels SET session_id = NULL`,
    `DELETE FROM entity_assets WHERE entity_id IN (SELECT id FROM entities WHERE deleted_at IS NOT NULL)`,
    `DELETE FROM entities WHERE deleted_at IS NOT NULL`,
    // Linked series settings already hold project copies of their media; the package keeps them as standalone settings.
    `UPDATE entities SET series_entity_id = NULL, series_revision = NULL, series_base_revision = NULL, series_member_asset_ids = '[]'`,
    `UPDATE entities SET pending_source_node_id = NULL WHERE pending_source_node_id NOT IN (SELECT id FROM nodes)`,
    `UPDATE entity_assets SET added_by_proposal_id = NULL`,
    // Memory anchors whose target did not travel are marked gone, never dropped: the entry keeps its frozen labels.
    `UPDATE memory_anchors SET stale_reason = 'gone' WHERE
      (target_kind = 'node' AND target_id NOT IN (SELECT id FROM nodes)) OR
      (target_kind IN ('slot', 'quote') AND target_id NOT IN (SELECT id FROM slots)) OR
      (target_kind = 'entity' AND target_id NOT IN (SELECT id FROM entities)) OR
      (target_kind = 'asset_version' AND target_id NOT IN (SELECT id FROM asset_versions)) OR
      (target_kind = 'slot' AND role <> 'subject' AND NOT EXISTS (SELECT 1 FROM slot_revisions r WHERE r.slot_id = memory_anchors.target_id AND r.revision = memory_anchors.pinned_revision))`,
    // The same rules as the desktop sweep (refreshAnchorHealth): a pinned version that did not travel is gone for a
    // reference and changed for a subject, so a history-free package never shows an old pin as healthy.
    `UPDATE memory_anchors SET stale_reason = 'changed' WHERE stale_reason IS NULL AND target_kind = 'slot' AND role = 'subject'
      AND pinned_revision IS NOT (SELECT current_revision FROM slots WHERE slots.id = memory_anchors.target_id)`,
    `UPDATE memory_entries SET stale_reason = CASE
      WHEN NOT EXISTS (SELECT 1 FROM memory_anchors a WHERE a.entry_id = memory_entries.id) THEN NULL
      WHEN NOT EXISTS (SELECT 1 FROM memory_anchors a WHERE a.entry_id = memory_entries.id AND a.stale_reason IS NOT 'gone') THEN 'anchor_gone'
      WHEN EXISTS (SELECT 1 FROM memory_anchors a WHERE a.entry_id = memory_entries.id AND a.stale_reason IS NOT NULL) THEN 'anchor_changed'
      ELSE NULL END`,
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
  return writePackage(opts)
}

export const SUPPORTED_STORAGE_MIGRATION = latestSpaceMigration()
/** Migration 0037 adds the project memory tables (RFC 0057); older packages have none. */
const MEMORY_STORAGE_MIGRATION = 37

export async function buildPackage(opts: {
  dbPath: string; outDir: string; includeHistory: boolean; actorPolicy?: 'clear'; copyBlobs?: boolean
  projectName?: string; productVersion?: string
}) {
  const db = openSpaceDbReadOnly(opts.dbPath)
  try {
    if (db.$client.prepare('SELECT count(*) - 1 FROM __drizzle_migrations').pluck().get() !== SUPPORTED_STORAGE_MIGRATION) refuse('migrations')
    if (existsSync(opts.outDir)) throw new Error('Package output already exists')
    return await writePackage({
      ...(opts.copyBlobs === false ? {} : { blobPath: (hash: string) => blobFile(dirname(opts.dbPath), hash) }),
      db, includeHistory: opts.includeHistory, projectName: opts.projectName ?? 'Project',
      targetDir: dirname(opts.outDir), productVersion: opts.productVersion ?? 'unknown',
    }, opts.outDir)
  } finally { db.$client.close() }
}

// The destination can be a shared drive. Only the vacuumed copy may cross that boundary.
async function stageDatabase(opts: Pick<ExportOptions, 'db' | 'includeHistory'>, dbFile: string) {
  const dir = mkdtempSync(join(tmpdir(), 'vis-package-'))
  try {
    const local = join(dir, 'project.db')
    await opts.db.$client.backup(local)
    const copy = openSqliteFile(local)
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
    copyFileSync(local, dbFile)
    return { blobs, counts }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function writePackage(opts: Omit<ExportOptions, 'blobPath'> & Partial<Pick<ExportOptions, 'blobPath'>>, outDir?: string) {
  const now = opts.now ?? Date.now
  if (!isAbsolute(opts.targetDir)) throw VisError.of('invalid_params', 'space.absolute_path_required', {}, 'Project directory must be an absolute path')
  const targetDir = resolve(opts.targetDir)
  if (!statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) throw VisError.of('invalid_params', 'space.export_target_invalid', {}, 'Choose an existing folder to export into')
  const staging = join(targetDir, `.visproject-${randomUUID()}.partial`)
  mkdirSync(staging)
  try {
    const dbFile = join(staging, 'project.db')
    const { blobs, counts } = await stageDatabase(opts, dbFile)
    if (opts.blobPath) for (const blob of blobs) {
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
    const path = outDir ?? uniquePath(targetDir, safeDirectoryName(opts.projectName), PROJECT_PACKAGE_SUFFIX)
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
const schemaCache = new Map<number, { schema: SchemaEntry[]; migrations: { hash: string; created_at: unknown }[]; sequences: { name: string; seq: number }[] }>()

function readSchema(client: SqliteClient): SchemaEntry[] {
  return client.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all() as SchemaEntry[]
}

/** The exact schema this build produces at a migration level, built once per level from the shipped migrations. */
function expectedSchema(level: number) {
  const cached = schemaCache.get(level)
  if (cached) return cached
  const db = openSpaceDbAtMigration(':memory:', level)
  try {
    const entry = { schema: readSchema(db.$client), sequences: db.$client.prepare('SELECT name, seq FROM sqlite_sequence').all() as { name: string; seq: number }[], migrations: db.$client.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id').all() as { hash: string; created_at: unknown }[] }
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

function openRegular(path: string, check: Check, root?: string) {
  const expected = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!expected?.isFile()) return refuse(check, 'missing')
  const rootStat = root ? lstatSync(root, { bigint: true }) : undefined
  if (rootStat && !rootStat.isDirectory()) refuse('files', 'link')
  const canonical = root && join(realpathSync.native(root), relative(root, path))
  const checkPath = () => {
    if (!root || !rootStat) return
    const current = lstatSync(root, { bigint: true })
    if (!current.isDirectory() || current.dev !== rootStat.dev || current.ino !== rootStat.ino || realpathSync.native(path) !== canonical) refuse('files', 'link')
  }
  checkPath()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const actual = fstatSync(fd, { bigint: true })
    checkPath()
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino) refuse(check, 'changed')
    return fd
  } catch (error) { closeSync(fd); throw error }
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
export async function copyBounded(source: string, target: string, max: number, onExceed: () => PackageRefused, root?: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256')
  let size = 0
  const fd = openRegular(source, 'files', root)
  // A fresh stream destination takes its mode from the umask, independently of the source's mode.
  await pipeline(createReadStream(source, { fd }), new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length
      if (size > max) { done(onExceed()); return }
      hash.update(chunk)
      done(null, chunk)
    },
  }), createWriteStream(target, { flags: 'wx' }))
  return { size, sha256: hash.digest('hex') }
}

async function copyVerified(source: string, target: string, expected: { sha256: string; size: number }, root?: string) {
  const stat = lstatSync(source, { throwIfNoEntry: false })
  if (!stat?.isFile()) refuse('blobs', 'missing')
  if (stat!.size !== expected.size) refuse('blobs', 'size')
  const copied = await copyBounded(source, target, expected.size, () => new PackageRefused({ reason: 'space.package_invalid', check: 'blobs:size' }), root)
  if (copied.size !== expected.size) refuse('blobs', 'size')
  if (copied.sha256 !== expected.sha256) refuse('blobs', 'hash')
}

const PREFIX = /^[a-f0-9]{2}$/
const HASH = /^[a-f0-9]{64}$/

/**
 * The package directory holds exactly manifest.json, project.db and the listed blobs: no links, no SQLite side files,
 * no strays. Entries are read without following links, so nothing outside the package is ever opened.
 */
function checkFiles(packageDir: string, manifest: ProjectPackageManifest, external: boolean) {
  let hasBlobs = false
  let hasDatabase = false
  for (const entry of readdirSync(packageDir, { withFileTypes: true })) {
    if (entry.name === 'manifest.json' && entry.isFile()) continue
    if (entry.name === 'project.db' && entry.isFile()) { hasDatabase = true; continue }
    if (!external && entry.name === 'blobs' && entry.isDirectory()) { hasBlobs = true; continue }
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
  if (!external && [...listed].some(hash => !found.has(hash))) refuse('blobs', 'missing')
  if ([...found].some(hash => !listed.has(hash))) refuse('files', 'unexpected')
}

const errnoPath = (error: unknown): string | undefined => {
  const value = error && typeof error === 'object' && 'code' in error && 'path' in error ? (error as { path: unknown }).path : undefined
  return typeof value === 'string' ? value : undefined
}
const inside = (dir: string, path: string) => { const rel = relative(dir, resolve(path)); return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)) }

function readManifest(packageDir: string): ProjectPackageManifest {
  const path = join(packageDir, 'manifest.json')
  const fd = openRegular(path, 'manifest', packageDir)
  let raw: unknown
  try {
    const limit = PROJECT_PACKAGE_LIMITS.maxManifestBytes
    if (fstatSync(fd).size > limit) tooLarge('manifest')
    const chunks: Buffer[] = []
    let size = 0
    for (;;) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, limit - size + 1))
      const n = readSync(fd, buffer)
      if (!n) break
      size += n
      if (size > limit) tooLarge('manifest')
      chunks.push(buffer.subarray(0, n))
    }
    try { raw = JSON.parse(Buffer.concat(chunks, size).toString('utf8')) } catch { return refuse('manifest', 'json') }
  } finally { closeSync(fd) }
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

/**
 * Tables that exist at the database's own level. Called only after the schema matched the expected one, so an older
 * package (level 36 has no memory tables) is scanned for exactly the tables its level defines.
 */
function tablesOf(db: SqliteClient): ReadonlySet<string> {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[])
}

/** Each cursor retains one portable row. Reference lookups use the schema's indexed IDs. */
function scanRows(db: SqliteClient, actor?: ActorPolicy, target?: SqliteClient) {
  const version = db.prepare('SELECT 1 FROM asset_versions WHERE id = ?')
  const need = (id: string | null | undefined, check: string) => {
    if (id != null && !version.get(id)) refuse('references', check)
  }
  const tables = tablesOf(db)
  for (const table of PACKAGE_CONTENT_TABLES) {
    if (!tables.has(table)) continue
    const rules = PACKAGE_COLUMNS[table]
    const columns = (db.prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid').all(table) as { name: string }[]).map(c => c.name)
    for (const c of columns) if (!Object.hasOwn(rules, c)) refuse('rows', table + '.' + c)
    const names = columns.map(c => '"' + c + '"').join(', ')
    const insert = target?.prepare('INSERT INTO "' + table + '" (' + names + ') VALUES (' + columns.map(() => '?').join(', ') + ')')
    // A hostile SQLite TEXT or BLOB can exceed the limit of every product column before it reaches Zod.
    // octet_length reads SQLite's stored byte count without sending the payload across the JS boundary.
    const bytes = columns.map(c => 'coalesce(octet_length("' + c + '"), 0)').join(' + ')
    if (db.prepare('SELECT 1 FROM "' + table + '" WHERE ' + bytes + ' > ? LIMIT 1').get(PROJECT_PACKAGE_LIMITS.maxRowBytes)) refuse('rows', 'row_size')
    for (const row of db.prepare('SELECT ' + names + ' FROM "' + table + '"').raw(true).iterate() as Iterable<unknown[]>) {
      for (const [i, c] of columns.entries()) {
        const result = rules[c]!.safeParse(row[i])
        if (!result.success || (actor && c !== 'actor_user_id' && result.data !== row[i])) refuse('rows', table + '.' + c)
        row[i] = result.data
        if (typeof result.data !== 'string') continue
        if (c === 'timeline_doc') {
          const doc = JSON.parse(result.data) as TimelineDoc
          for (const track of doc.tracks) for (const clip of track.clips) need(clip.source.assetVersionId, 'timeline')
          for (const track of doc.textTracks ?? []) for (const clip of track.clips) {
            const font = clip.style.font
            if (font && 'assetVersionId' in font) need(font.assetVersionId, 'timeline')
          }
        } else if (c === 'previz_doc') {
          for (const panel of (JSON.parse(result.data) as PrevizDoc).panels) {
            for (const id of [panel.underlay, panel.sketch, panel.image, panel.blockout]) need(id, 'previz')
          }
        } else if (c === 'scene_doc') {
          const doc = JSON.parse(result.data) as SceneDoc
          for (const object of doc.objects) if (object.source.type === 'model') need(object.source.assetVersionId, 'scene')
          for (const view of doc.views) need(view.still, 'scene')
        } else if (c === 'refs' && table === 'entities') {
          for (const ref of JSON.parse(result.data) as EntityRef[]) need(ref.assetVersionId, 'entity')
        }
      }
      insert?.run(...row)
    }
  }
}

function checkMemoryRelations(db: SqliteClient) {
  const any = (sql: string) => !!db.prepare(sql + ' LIMIT 1').get()
  // Every entry carries its current revision and nothing beyond it, so restore and history stay coherent.
  if (any('SELECT 1 FROM memory_entries e WHERE NOT EXISTS (SELECT 1 FROM memory_revisions r WHERE r.entry_id = e.id AND r.revision = e.revision)')) refuse('rows', 'memory_entries.revision')
  if (any('SELECT 1 FROM memory_revisions r JOIN memory_entries e ON e.id = r.entry_id WHERE r.revision > e.revision')) refuse('rows', 'memory_revisions.revision')
  // The current snapshot agrees with the row. superseded_by is left out: forgetting a successor clears the link without a revision.
  if (any(`SELECT 1 FROM memory_entries e JOIN memory_revisions r ON r.entry_id = e.id AND r.revision = e.revision WHERE
      json_extract(r.snapshot, '$.kind') IS NOT e.kind OR json_extract(r.snapshot, '$.title') IS NOT e.title
      OR json_extract(r.snapshot, '$.statement') IS NOT e.statement OR json_extract(r.snapshot, '$.rationale') IS NOT e.rationale
      OR json_extract(r.snapshot, '$.authorQuote') IS NOT e.author_quote OR json_extract(r.snapshot, '$.status') IS NOT e.status
      OR json_extract(r.snapshot, '$.locked') IS NOT e.locked
      OR json(json_extract(r.snapshot, '$.rejectedOptions')) IS NOT json(e.rejected_options) OR json(json_extract(r.snapshot, '$.scopeTags')) IS NOT json(e.scope_tags)
      OR json_array_length(r.snapshot, '$.anchors') IS NOT (SELECT count(*) FROM memory_anchors a WHERE a.entry_id = e.id)`)) refuse('rows', 'memory_revisions.snapshot')
  // Every canonical anchor field agrees too, field by field so JSON key order never matters: restore applies the
  // snapshot, and the privacy preview reads both, so neither may carry content the other does not.
  const anchorField = (path: string, column: string) => `json_extract(r.snapshot, '$.anchors[' || a.ordinal || ']${path}') IS NOT ${column}`
  const anchorFields = [
    anchorField('.targetKind', 'a.target_kind'), anchorField('.targetId', 'a.target_id'), anchorField('.role', 'a.role'),
    anchorField('.optionIndex', 'a.option_index'), anchorField('.pinnedRevision', 'a.pinned_revision'),
    anchorField('.quote.find', "json_extract(a.quote, '$.find')"), anchorField('.quote.before', "json_extract(a.quote, '$.before')"), anchorField('.quote.after', "json_extract(a.quote, '$.after')"),
    `json_type(r.snapshot, '$.anchors[' || a.ordinal || '].quote') IS NOT json_type(coalesce(a.quote, 'null'))`,
    ...['label', 'kind', 'name', 'description', 'coverAssetVersionId', 'title'].map(key => anchorField(`.frozen.${key}`, `json_extract(a.frozen, '$.${key}')`)),
    `(SELECT count(*) FROM json_each(r.snapshot, '$.anchors[' || a.ordinal || '].frozen')) IS NOT (SELECT count(*) FROM json_each(a.frozen))`,
    `(SELECT count(*) FROM json_each(r.snapshot, '$.anchors[' || a.ordinal || '].quote')) IS NOT (SELECT count(*) FROM json_each(coalesce(a.quote, 'null')))`,
  ]
  if (any(`SELECT 1 FROM memory_anchors a JOIN memory_entries e ON e.id = a.entry_id JOIN memory_revisions r ON r.entry_id = e.id AND r.revision = e.revision
      WHERE ${anchorFields.join('\n        OR ')}`)) refuse('rows', 'memory_anchors.snapshot')
  // A superseded entry may lose its link when the successor is forgotten, but a link always means superseded.
  if (any("SELECT 1 FROM memory_entries WHERE superseded_by IS NOT NULL AND status <> 'superseded'")) refuse('rows', 'memory_entries.superseded_by')
  // Phase 2 (level 38): a link joins two distinct entries; the foreign key check covers missing ends
  if (tablesOf(db).has('memory_links') && any('SELECT 1 FROM memory_links WHERE from_id = to_id')) refuse('rows', 'memory_links.to_id')
}

function checkRelations(db: SqliteClient) {
  if (tablesOf(db).has('memory_entries')) checkMemoryRelations(db)
  const any = (sql: string) => !!db.prepare(sql + ' LIMIT 1').get()
  if (any("SELECT 1 FROM nodes WHERE (kind = 'frame') <> (frame IS NOT NULL)")) refuse('rows', 'nodes.frame')
  if (any("SELECT 1 FROM nodes n LEFT JOIN nodes p ON p.id = n.frame_id WHERE n.frame_id IS NOT NULL AND p.kind IS NOT 'frame'")) refuse('references', 'frame')
  // Every node has at most one parent. Counting descendants of the roots excludes cycles in one traversal.
  if (any(`WITH RECURSIVE forest(id) AS (
      SELECT id FROM nodes WHERE frame_id IS NULL UNION ALL SELECT n.id FROM nodes n JOIN forest f ON n.frame_id = f.id
    ) SELECT 1 WHERE (SELECT count(*) FROM forest) <> (SELECT count(*) FROM nodes)`)) refuse('references', 'frame')
  if (any('SELECT 1 FROM node_inputs WHERE node_id = input_node_id')) refuse('references', 'inputs')
  // Level 43 (RFC 0059 1B): a source copy names all three, on a text node with a text main slot; otherwise none
  if ((db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'source_work_id'").get())) {
    if (any('SELECT 1 FROM nodes WHERE (source_work_id IS NULL) <> (source_chapter_id IS NULL) OR (source_work_id IS NULL) <> (source_revision IS NULL)')) refuse('rows', 'nodes.source')
    if (any("SELECT 1 FROM nodes n WHERE n.source_work_id IS NOT NULL AND (n.kind <> 'text' OR NOT EXISTS (SELECT 1 FROM slots s WHERE s.node_id = n.id AND s.slot_key = 'main' AND s.content_type = 'text'))")) refuse('rows', 'nodes.source')
    // A copy carries its text: a main slot at revision 1 or later whose current revision holds a body. G5 refuses every
    // write to a copy, so one imported empty could never be filled in, and an empty one must not arrive at all
    if (any("SELECT 1 FROM nodes n WHERE n.source_work_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM slots s JOIN slot_revisions r ON r.slot_id = s.id AND r.revision = s.current_revision WHERE s.node_id = n.id AND s.slot_key = 'main' AND s.current_revision >= 1 AND r.text_body IS NOT NULL)")) refuse('rows', 'nodes.source')
  }
  for (const c of CONTENT_COLUMNS) {
    const types = Object.entries(CONTENT_COLUMN).filter(([, column]) => column === c).map(([type]) => "'" + type + "'")
    if (any('SELECT 1 FROM slot_revisions r JOIN slots s ON s.id = r.slot_id WHERE r.' + c + ' IS NOT NULL AND s.content_type NOT IN (' + types.join(', ') + ')')) refuse('rows', 'slot_revisions.' + c)
  }
  if (any('SELECT 1 FROM slots s WHERE s.current_revision <> COALESCE((SELECT max(revision) FROM slot_revisions WHERE slot_id = s.id), 0)')) refuse('rows', 'slots.current_revision')
  if (any('SELECT 1 FROM entities e WHERE pending_source_node_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM nodes WHERE id = e.pending_source_node_id)')) refuse('references', 'entity')
  if (any('SELECT hash FROM blobs EXCEPT SELECT blob_hash FROM asset_versions')) refuse('blobs', 'unreferenced')
  // Level 40 (RFC 0024 #45): snapshots belong to timeline slots and stay within the per-timeline cap
  if (tablesOf(db).has('timeline_snapshots')) {
    if (any("SELECT 1 FROM timeline_snapshots t JOIN slots s ON s.id = t.slot_id WHERE s.content_type <> 'timeline'")) refuse('rows', 'timeline_snapshots.slot')
    if (any('SELECT 1 FROM timeline_snapshots GROUP BY slot_id HAVING count(*) > ' + TIMELINE_SNAPSHOT_LIMITS.perTimeline)) refuse('rows', 'timeline_snapshots.limit')
  }
  // RFC 0058 2.6: notes belong to timeline slots, span forward, name a revision that existed and stay within the cap
  if (tablesOf(db).has('timeline_comments')) {
    if (any("SELECT 1 FROM timeline_comments c JOIN slots s ON s.id = c.slot_id WHERE s.content_type <> 'timeline'")) refuse('rows', 'timeline_comments.slot')
    if (any('SELECT 1 FROM timeline_comments WHERE end_ms <= start_ms')) refuse('rows', 'timeline_comments.end_ms')
    if (any('SELECT 1 FROM timeline_comments c JOIN slots s ON s.id = c.slot_id WHERE c.content_revision > s.current_revision')) refuse('rows', 'timeline_comments.content_revision')
    if (any('SELECT 1 FROM timeline_comments GROUP BY slot_id HAVING count(*) > ' + TIMELINE_COMMENT_LIMITS.perTimeline)) refuse('rows', 'timeline_comments.limit')
  }
  // Level 45 (RFC 0058 2.2): labels span time on a video version and stay within the per-version cap
  if (tablesOf(db).has('media_shot_labels')) {
    if (any('SELECT 1 FROM media_shot_labels WHERE end_ms <= start_ms')) refuse('rows', 'media_shot_labels.end_ms')
    if (any("SELECT 1 FROM media_shot_labels l JOIN asset_versions v ON v.id = l.asset_version_id JOIN assets a ON a.id = v.asset_id WHERE a.kind <> 'video'")) refuse('rows', 'media_shot_labels.asset_version_id')
    if (any('SELECT 1 FROM media_shot_labels GROUP BY asset_version_id HAVING count(*) > ' + SHOT_LIMITS.labelsPerVersion)) refuse('rows', 'media_shot_labels.limit')
  }
}

export type ActorPolicy = { kind: 'local' } | { kind: 'author'; userId: string }
type BlobSpec = { sha256: string; size: number }
type BlobSource = { mode: 'copy'; blobsDir: string } | { mode: 'external'; present(sha256: string, size: number): boolean | Promise<boolean> }

function withPackageDb<T>(copy: string, level: number, actor: ActorPolicy | undefined, scan: (db: SqliteClient) => T): T {
  let packageDb: SqliteClient | undefined
  const header = readHeader(copy)
  // A rollback-journal database only: a WAL header would make a read-only open depend on side files.
  if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1) refuse('database', 'header')

  try {
    packageDb = openSqliteFile(copy, { readonly: true, fileMustExist: true })
    packageDb.pragma('trusted_schema = OFF')
    packageDb.pragma('temp_store = FILE')
    packageDb.pragma('query_only = ON')
    // One error is enough to refuse; a hostile file could otherwise produce a huge report.
    const integrity = packageDb.pragma('integrity_check(1)') as { integrity_check: string }[]
    if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') refuse('database', 'integrity')
    const expected = expectedSchema(level)
    if (packageDb.prepare('SELECT count(*) FROM sqlite_master').pluck().get() !== expected.schema.length) refuse('schema')
    const sqlLimit = Math.max(...expected.schema.map(entry => Buffer.byteLength(entry.sql ?? '')))
    if (packageDb.prepare('SELECT 1 FROM sqlite_master WHERE octet_length(sql) > ? OR octet_length(name) > 255 OR octet_length(tbl_name) > 255 LIMIT 1').get(sqlLimit)) refuse('schema')
    if (JSON.stringify(readSchema(packageDb)) !== JSON.stringify(expected.schema)) refuse('schema')
    if (packageDb.prepare("SELECT 1 FROM __drizzle_migrations WHERE octet_length(hash) > 128 OR typeof(created_at) <> 'integer' LIMIT 1").get()) refuse('migrations')
    const migrations = packageDb.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id LIMIT ?').all(expected.migrations.length + 1)
    if (JSON.stringify(migrations) !== JSON.stringify(expected.migrations)) refuse('migrations')
    // Only the tables this level defines: a level-36 package has no memory tables to check.
    const tables = new Set(expected.schema.filter(entry => entry.type === 'table').map(entry => entry.name))
    for (const table of PACKAGE_LOCAL_TABLES) if (tables.has(table) && packageDb.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) refuse('local_rows', table)
    const nodes = (packageDb.prepare('SELECT count(*) AS n FROM nodes').get() as { n: number }).n
    if (nodes > PROJECT_PACKAGE_LIMITS.maxNodes) tooLarge('nodes')
    if (packageDb.prepare('PRAGMA foreign_key_check').get()) refuse('references')
    if (actor) {
      const sequence = packageDb.prepare("SELECT 1 FROM sqlite_sequence WHERE name = ? AND seq = ? AND typeof(seq) = 'integer'")
      if (packageDb.prepare('SELECT count(*) FROM sqlite_sequence').pluck().get() !== expected.sequences.length ||
        expected.sequences.some(row => !sequence.get(row.name, row.seq))) refuse('rows', 'sqlite_sequence')
      const userId = actor.kind === 'author' ? actor.userId : null
      if (packageDb.prepare("SELECT 1 FROM operations WHERE actor_user_id IS NOT CASE WHEN actor_kind = 'user' THEN ? ELSE NULL END LIMIT 1").get(userId)
        || packageDb.prepare('SELECT 1 FROM slot_revisions r JOIN operations o ON r.operation_id = o.id WHERE r.actor_user_id IS NOT o.actor_user_id LIMIT 1').get()
        || (tables.has('memory_revisions') && packageDb.prepare('SELECT 1 FROM memory_revisions r JOIN operations o ON r.operation_id = o.id WHERE r.actor_user_id IS NOT o.actor_user_id LIMIT 1').get())) refuse('rows', 'actor')
    }
    checkRelations(packageDb)
    return scan(packageDb)
  } catch (error) {
    if (error instanceof PackageRefused) throw error
    // Corrupt files fail inside SQLite: while opening, reading the schema or scanning pages.
    return refuse('database', 'unreadable')
  } finally {
    packageDb?.close()
    packageDb = undefined
  }
}

function checkBlobList(db: SqliteClient, expected: readonly BlobSpec[]) {
  if (new Set(expected.map(blob => blob.sha256)).size !== expected.length ||
    db.prepare('SELECT count(*) FROM blobs').pluck().get() !== expected.length) refuse('blobs', 'manifest')
  const match = db.prepare('SELECT 1 FROM blobs WHERE hash = ? AND byte_size = ?')
  for (const blob of expected) if (!match.get(blob.sha256, blob.size)) refuse('blobs', 'manifest')
}

export function validateRebuiltProject(dbPath: string, opts: { expectedBlobs: readonly BlobSpec[]; actor: ActorPolicy }) {
  regularFile(dbPath, 'database', { bytes: PROJECT_PACKAGE_LIMITS.maxDatabaseBytes, tooLarge: 'database' })
  if (['-wal', '-shm', '-journal'].some(suffix => lstatSync(dbPath + suffix, { throwIfNoEntry: false }))) refuse('files', 'sidecar')
  if (opts.actor.kind === 'author' && !UserId.safeParse(opts.actor.userId).success) refuse('rows', 'actor')
  const emptyHash = createHash('sha256').digest('hex')
  if (opts.expectedBlobs.some(blob => blob.size === 0 && blob.sha256 !== emptyHash)) refuse('blobs', 'hash')
  if (opts.expectedBlobs.length > PROJECT_PACKAGE_LIMITS.maxBlobs) tooLarge('blobs')
  if (opts.expectedBlobs.some(blob => blob.size > PROJECT_PACKAGE_LIMITS.maxDatabaseBytes)) tooLarge('blob_size')
  if (opts.expectedBlobs.reduce((n, blob) => n + blob.size, statSync(dbPath).size) > PROJECT_PACKAGE_LIMITS.maxTotalBytes) tooLarge('total')
  return withPackageDb(dbPath, SUPPORTED_STORAGE_MIGRATION, opts.actor, db => {
    checkBlobList(db, opts.expectedBlobs)
    scanRows(db, opts.actor)
    const descriptors = `SELECT DISTINCT b.hash AS sha256, b.byte_size AS size, a.kind, v.mime
      FROM asset_versions v JOIN assets a ON a.id = v.asset_id JOIN blobs b ON b.hash = v.blob_hash`
    // Count the bounded, disk-backed projection before any descriptor strings enter the JS heap.
    if (db.prepare('SELECT 1 FROM (' + descriptors + ' LIMIT 1 OFFSET ?)').get(PROJECT_PACKAGE_LIMITS.maxBlobMetadataTuples)) refuse('blobs', 'metadata_count')
    const blobs = db.prepare(descriptors + ' LIMIT ?').all(PROJECT_PACKAGE_LIMITS.maxBlobMetadataTuples) as (BlobSpec & { kind: AssetKind; mime: string })[]
    return { ok: true as const, blobs }
  })
}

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
  return readPackage(opts, { kind: 'local' })
}

async function readPackage(opts: ImportOptions, actor: ActorPolicy, sourceBlobs?: BlobSource): Promise<{ manifest: ProjectPackageManifest }> {
  if (!isAbsolute(opts.packageDir)) throw VisError.of('invalid_params', 'space.absolute_path_required', {}, 'Project directory must be an absolute path')
  const packageDir = resolve(opts.packageDir)
  let isDirectory = false
  try { isDirectory = lstatSync(packageDir, { throwIfNoEntry: false })?.isDirectory() ?? false } catch { refuse('files', 'unreadable') }
  if (!isDirectory) refuse('manifest', 'missing')
  if (existsSync(opts.targetDir)) throw new Error('Import target already exists')
  mkdirSync(opts.targetDir, { recursive: true })
  try {
    const manifest = readManifest(packageDir)
    const level = manifest.storageMigration
    checkFiles(packageDir, manifest, sourceBlobs?.mode === 'external')
    const source = join(packageDir, 'project.db')
    const dbStat = regularFile(source, 'database', { bytes: PROJECT_PACKAGE_LIMITS.maxDatabaseBytes, tooLarge: 'database' })
    const blobBytes = manifest.blobs.reduce((sum, blob) => sum + blob.size, 0)
    if (manifest.totalSize > PROJECT_PACKAGE_LIMITS.maxTotalBytes || dbStat.size + blobBytes > PROJECT_PACKAGE_LIMITS.maxTotalBytes) tooLarge('total')
    // Work on a private copy so the package cannot change between the checks and the rebuild.
    const staging = join(opts.targetDir, '.package')
    mkdirSync(staging)
    const copy = join(staging, 'project.db')
    const dbLimit = Math.min(PROJECT_PACKAGE_LIMITS.maxDatabaseBytes, PROJECT_PACKAGE_LIMITS.maxTotalBytes - blobBytes)
    await copyBounded(source, copy, dbLimit, () => new PackageRefused({ reason: 'space.package_too_large', check: 'database' }), packageDir)
    if (statSync(copy).size > dbLimit) tooLarge('database')
    if (statSync(copy).size + blobBytes !== manifest.totalSize) refuse('counts', 'size')
    for (const blob of manifest.blobs) {
      if (sourceBlobs?.mode === 'external') {
        if (!(await sourceBlobs.present(blob.sha256, blob.size))) refuse('blobs', 'missing')
        continue
      }
      mkdirSync(join(opts.targetDir, 'blobs', blob.sha256.slice(0, 2)), { recursive: true })
      await copyVerified(blobFile(packageDir, blob.sha256), blobFile(opts.targetDir, blob.sha256), blob, packageDir)
    }

    // Rebuild at the package's own level, then let the normal open migrate it forward.
    const spaceFile = join(opts.targetDir, 'space.db')
    const target = openSpaceDbAtMigration(spaceFile, level)
    try {
      const client = target.$client
      client.transaction(() => {
        client.pragma('defer_foreign_keys = ON')
        withPackageDb(copy, level, undefined, input => {
          const count = (table: string) => input.prepare('SELECT count(*) FROM "' + table + '"').pluck().get()
          if (count('nodes') !== manifest.counts.nodes || count('assets') !== manifest.counts.assets || count('slot_revisions') !== manifest.counts.versions) refuse('counts')
          checkBlobList(input, manifest.blobs)
          scanRows(input, undefined, client)
        })
        if (actor.kind === 'author') {
          client.prepare("UPDATE operations SET actor_user_id = ? WHERE actor_kind = 'user'").run(actor.userId)
          client.exec('UPDATE slot_revisions SET actor_user_id = (SELECT actor_user_id FROM operations WHERE id = operation_id)')
          if (level >= MEMORY_STORAGE_MIGRATION) client.exec('UPDATE memory_revisions SET actor_user_id = (SELECT actor_user_id FROM operations WHERE id = operation_id)')
        }
      })()
    } catch (error) {
      if (error instanceof PackageRefused) throw error
      return refuse('references', 'rebuild')
    } finally {
      target.$client.close()
    }
    rmSync(staging, { recursive: true, force: true })
    try {
      // The desktop path opens normally (WAL included). The hosted rebuild must stay a single rollback-journal file, so it
      // migrates forward without WAL; validateRebuiltProject then checks it at this build's level.
      if (!sourceBlobs) openSpaceDb(spaceFile).$client.close()
      else if (level < latestSpaceMigration()) openSpaceDbAtMigration(spaceFile, latestSpaceMigration()).$client.close()
    } catch { return refuse('references', 'migrate') }
    return { manifest }
  } catch (error) {
    rmSync(opts.targetDir, { recursive: true, force: true })
    // A file of the package that cannot be read (permissions, a directory where a file belongs, a link loop) is a bad
    // package, not a studiod failure; errors on our own import directory still surface as they are.
    const path = errnoPath(error)
    if (!(error instanceof PackageRefused) && path !== undefined && inside(packageDir, path)) refuse('files', 'unreadable')
    throw error
  }
}

function createExternalRebuildStaging(prefix: string) {
  // The supervisor needs group traversal for accounting and cleanup even if the worker is killed.
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = prefix + randomUUID()
    try {
      mkdirSync(candidate, { mode: 0o770 })
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('Could not allocate rebuild staging directory')
}

/** Materialize in staging and publish the database last. */
export async function rebuildPackage(opts: { inDir: string; outDbPath: string; actorPolicy: ActorPolicy; blobs: BlobSource }) {
  const prefix = join(dirname(opts.outDbPath), '.rebuild-')
  const staging = opts.blobs.mode === 'external' ? createExternalRebuildStaging(prefix) : mkdtempSync(prefix)
  try {
    const project = join(staging, 'project')
    const { manifest } = await readPackage({ packageDir: opts.inDir, targetDir: project }, opts.actorPolicy, opts.blobs)
    const dbPath = join(project, 'space.db')
    validateRebuiltProject(dbPath, { expectedBlobs: manifest.blobs, actor: opts.actorPolicy })
    if (opts.blobs.mode === 'copy') {
      // A shared content store can already own this hash. Publish verified bytes by
      // create-only link on its own volume, and never remove a concurrent owner's file.
      const root = opts.blobs.blobsDir
      mkdirSync(root, { recursive: true })
      if (!lstatSync(root).isDirectory()) refuse('files', 'blob_root')
      for (const blob of manifest.blobs) {
        const prefix = join(root, blob.sha256.slice(0, 2))
        mkdirSync(prefix, { recursive: true })
        if (!lstatSync(prefix).isDirectory()) refuse('files', 'blob_prefix')
        const dest = join(prefix, blob.sha256)
        const temp = join(prefix, '.copy-' + randomUUID())
        try {
          await copyVerified(blobFile(project, blob.sha256), temp, blob)
          try { linkSync(temp, dest) } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            regularFile(dest, 'blobs')
            const hash = createHash('sha256')
            let size = 0
            for await (const chunk of createReadStream(dest, { fd: openRegular(dest, 'blobs', root) })) {
              size += chunk.length
              if (size > blob.size) refuse('blobs', 'size')
              hash.update(chunk)
            }
            if (size !== blob.size || hash.digest('hex') !== blob.sha256) refuse('blobs', 'hash')
          }
        } finally { rmSync(temp, { force: true }) }
      }
    }
    linkSync(dbPath, opts.outDbPath)
    return { manifest }
  } finally { rmSync(staging, { recursive: true, force: true }) }
}

// -- RFC 0059 slice 1C: work backups --------------------------------------------------------------------------------

const migrationLevel = (client: SqliteClient) => (client.prepare('SELECT count(*) FROM __drizzle_migrations').pluck().get() as number) - 1

/**
 * A consistent, self-contained copy of a work's whole space.db: the SQLite backup API into a private temporary
 * directory, a rollback journal, VACUUM, then integrity and foreign keys checked before it is moved to `target`.
 * Unlike a project package nothing is stripped: a backup restores the work as it was, sessions included.
 */
export async function snapshotSpaceDb(db: SpaceDb, target: string): Promise<{ spaceMigration: number; chapters: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'vis-backup-'))
  try {
    const local = join(dir, 'space.db')
    await db.$client.backup(local)
    const copy = openSqliteFile(local)
    let result: { spaceMigration: number; chapters: number }
    try {
      copy.pragma('journal_mode = DELETE')
      copy.exec('VACUUM')
      const integrity = copy.pragma('integrity_check(1)') as { integrity_check: string }[]
      if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') throw new Error('The backup copy failed its integrity check')
      if (copy.prepare('PRAGMA foreign_key_check').get()) throw new Error('The backup copy failed its foreign key check')
      result = { spaceMigration: migrationLevel(copy), chapters: copy.prepare('SELECT count(*) FROM chapters').pluck().get() as number }
    } finally {
      copy.close()
    }
    copyFileSync(local, target)
    return result
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * Verify an untrusted work backup database read-only, before it is ever opened writable: a rollback-journal file, intact,
 * at a migration level this build knows with exactly that level's schema, and holding only what a work holds. Throws
 * PackageRefused; the caller maps it with packageError.
 */
export function verifyWorkBackupDb(path: string, expectedLevel: number): { chapters: number } {
  regularFile(path, 'database')
  if (['-wal', '-shm', '-journal'].some(suffix => lstatSync(path + suffix, { throwIfNoEntry: false }))) refuse('files', 'sidecar')
  if (expectedLevel > latestSpaceMigration()) tooNew('storage')
  const header = readHeader(path)
  if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0' || header[18] !== 1 || header[19] !== 1) refuse('database', 'header')
  let client: SqliteClient | undefined
  try {
    client = openSqliteFile(path, { readonly: true, fileMustExist: true })
    client.pragma('trusted_schema = OFF')
    client.pragma('temp_store = FILE')
    client.pragma('query_only = ON')
    const integrity = client.pragma('integrity_check(1)') as { integrity_check: string }[]
    if (integrity.length !== 1 || integrity[0]!.integrity_check !== 'ok') refuse('database', 'integrity')
    if (client.prepare('PRAGMA foreign_key_check').get()) refuse('references')
    const level = migrationLevel(client)
    if (level > latestSpaceMigration()) tooNew('storage')
    if (level !== expectedLevel) refuse('migrations')
    const expected = expectedSchema(level)
    if (JSON.stringify(readSchema(client)) !== JSON.stringify(expected.schema)) refuse('schema')
    const migrations = client.prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY id LIMIT ?').all(expected.migrations.length + 1)
    if (JSON.stringify(migrations) !== JSON.stringify(expected.migrations)) refuse('migrations')
    const any = (sql: string) => !!client!.prepare(sql + ' LIMIT 1').get()
    // A work holds text only, never source copies (those live in projects), and every chapter is a live text node
    if (any("SELECT 1 FROM nodes WHERE kind <> 'text'")) refuse('rows', 'nodes.kind')
    if (any('SELECT 1 FROM nodes WHERE source_work_id IS NOT NULL OR source_chapter_id IS NOT NULL OR source_revision IS NOT NULL')) refuse('rows', 'nodes.source')
    if (any("SELECT 1 FROM chapters c LEFT JOIN nodes n ON n.id = c.node_id WHERE n.id IS NULL OR n.deleted_at IS NOT NULL OR n.kind <> 'text'")) refuse('references', 'chapters')
    if (any('SELECT 1 FROM slots s WHERE s.current_revision <> COALESCE((SELECT max(revision) FROM slot_revisions WHERE slot_id = s.id), 0)')) refuse('rows', 'slots.current_revision')
    return { chapters: client.prepare('SELECT count(*) FROM chapters').pluck().get() as number }
  } catch (error) {
    if (error instanceof PackageRefused) throw error
    return refuse('database', 'unreadable')
  } finally {
    client?.close()
  }
}
