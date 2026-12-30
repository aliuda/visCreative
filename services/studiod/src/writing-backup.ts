import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { newId, VisError } from '@vis/domain'
import { BACKUP_LIMITS, WorkBackupManifest, type MethodParams, type MethodResult, type SpaceSummary } from '@vis/protocol'
import { appSchema as a, eq, fingerprint, latestSpaceMigration, openSpaceDb, type AppDb } from '@vis/storage'
import type { AdmissionGate } from './admission'
import { PackageRefused, safeDirectoryName, snapshotSpaceDb, uniquePath, verifyWorkBackupDb } from './project-package'
import { suffixedProjectName, type SpaceHost, type SpaceRegistry } from './space-host'
import { readZip } from './zip'
import { writeZip } from './zip-write'

export const BACKUP_SUFFIX = '.visworkbackup'
const ROLLING_INTERVAL_MS = 10 * 60_000

type Pending = { state: 'pending'; workId: string; name: string; rootPath: string }

/** A refused backup says so in backup terms; the check names what failed, for diagnostics only. */
function backupError(problem: PackageRefused['problem']): VisError {
  const reason = problem.reason === 'space.package_too_new' ? 'writing.backup_too_new' : problem.reason === 'space.package_too_large' ? 'writing.backup_too_large' : 'writing.backup_invalid'
  const message = reason === 'writing.backup_too_new' ? 'This backup was made by a newer version' : reason === 'writing.backup_too_large' ? 'This backup exceeds the size limit' : 'This is not a valid work backup'
  return VisError.of('invalid_params', reason, { check: problem.check }, message)
}

const invalid = (check: string): never => { throw new PackageRefused({ reason: 'space.package_invalid', check }) }
const tooNew = (check: string): never => { throw new PackageRefused({ reason: 'space.package_too_new', check }) }

function writeDurable(path: string, data: Buffer) {
  const fd = openSync(path, 'wx', 0o600)
  try {
    for (let offset = 0; offset < data.length;) offset += writeSync(fd, data, offset)
    fsyncSync(fd)
  } finally { closeSync(fd) }
}

function localDate(ms: number) {
  const date = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * RFC 0059 slice 1C: work backups. One writer makes every backup, manual or rolling: a verified SQLite snapshot of the
 * whole space.db zipped with its manifest, written beside its final name and renamed into place. Restore always makes a
 * new work through a staged directory and never touches an existing space.
 */
export function createWorkBackups(deps: { appDb: AppDb; spaces: SpaceRegistry; dataDir: string; now?: () => number; keep?: number; intervalMs?: number; admission?: Pick<AdmissionGate, 'run' | 'isFrozen'> }) {
  const { appDb, spaces } = deps
  const now = deps.now ?? Date.now
  const keep = Math.max(1, Math.min(100, deps.keep ?? BACKUP_LIMITS.rollingKeep))
  const spacesDir = resolve(deps.dataDir, 'spaces')
  const rollingDir = (workId: string) => resolve(deps.dataDir, 'backups', 'works', workId)

  const workName = (workId: string) => appDb.select({ name: a.spaces.name }).from(a.spaces).where(eq(a.spaces.id, workId)).get()?.name ?? 'Work'

  // Retries of one request run one after another, never interleaved: each sees the receipt its predecessor left
  const locks = new Map<string, Promise<unknown>>()
  function serial<T>(key: string, run: () => Promise<T>): Promise<T> {
    const next = (locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(run)
    locks.set(key, next)
    const release = () => { if (locks.get(key) === next) locks.delete(key) }
    next.then(release, release)
    return next
  }

  /** The one backup writer: snapshot, hash, manifest, zip, write `<path>.tmp`, fsync, rename. */
  async function writeBackup(host: SpaceHost, path: string): Promise<WorkBackupManifest> {
    const dir = mkdtempSync(join(tmpdir(), 'vis-work-backup-'))
    const temp = `${path}.tmp`
    try {
      const dbFile = join(dir, 'space.db')
      const snapshot = await snapshotSpaceDb(host.db, dbFile)
      const db = readFileSync(dbFile)
      // The level is read from the snapshot itself, so it always names the schema the file really has
      const manifest: WorkBackupManifest = {
        format: 'vis-work-backup', version: 1, workId: host.spaceId, name: workName(host.spaceId).slice(0, 200) || 'Work',
        spaceMigration: snapshot.spaceMigration, createdAt: now(), chapters: snapshot.chapters,
        sha256: { 'space.db': createHash('sha256').update(db).digest('hex') },
      }
      const zip = writeZip([{ path: 'manifest.json', data: `${JSON.stringify(manifest, null, 2)}\n` }, { path: 'space.db', data: db }])
      if (zip.length > BACKUP_LIMITS.maxBytes) throw VisError.of('invalid_params', 'writing.backup_too_large', {}, 'The work is too large to back up')
      writeDurable(temp, zip)
      renameSync(temp, path)
      return manifest
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  /** The manifest of a finished archive at `path`, or undefined when there is none or it is not one of ours. */
  function readManifest(path: string): WorkBackupManifest | undefined {
    try {
      const entry = readZip(readFileSync(path), { maxBytes: BACKUP_LIMITS.maxBytes, maxFiles: 2 }).find(item => item.path === 'manifest.json')
      const parsed = WorkBackupManifest.safeParse(entry ? JSON.parse(entry.data.toString('utf8')) : undefined)
      return parsed.success ? parsed.data : undefined
    } catch { return undefined }
  }

  function backupExport(host: SpaceHost, params: MethodParams<'writing.backupExport'>): Promise<MethodResult<'writing.backupExport'>> {
    const key = `writing-backup-${params.requestId}`
    return serial(key, () => exportLocked(host, params, key))
  }

  /**
   * The output path is reserved in a pending receipt before any byte is written, so a retry after a crash finishes the
   * same file instead of adding a second one, and only the reserving request ever touches its `.tmp`.
   */
  async function exportLocked(host: SpaceHost, params: MethodParams<'writing.backupExport'>, key: string): Promise<MethodResult<'writing.backupExport'>> {
    const fp = fingerprint('writing.backupExport', { workId: host.spaceId, requestId: params.requestId, targetDir: params.targetDir })
    const findKey = () => appDb.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, key)).get()
    let row = findKey()
    if (row && row.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: params.requestId }, 'This request ID was used for a different backup')
    if (row && !(row.result as { state?: string }).state) return row.result as MethodResult<'writing.backupExport'>
    if (!row) {
      if (!isAbsolute(params.targetDir)) throw VisError.of('invalid_params', 'writing.backup_target_invalid', {}, 'Choose an absolute folder path')
      const targetDir = resolve(params.targetDir)
      if (!statSync(targetDir, { throwIfNoEntry: false })?.isDirectory()) throw VisError.of('invalid_params', 'writing.backup_target_invalid', {}, 'Choose an existing folder to back up into')
      const path = uniquePath(targetDir, safeDirectoryName(`${workName(host.spaceId)} ${localDate(now())}`), BACKUP_SUFFIX)
      const rel = relative(targetDir, path)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('Backup path escaped the chosen folder')
      appDb.insert(a.idempotencyKeys).values({ requestId: key, fingerprint: fp, result: { state: 'pending', path } }).onConflictDoNothing().run()
      row = findKey()!
      if (row.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: params.requestId }, 'This request ID was used for a different backup')
      if (!(row.result as { state?: string }).state) return row.result as MethodResult<'writing.backupExport'>
    }
    const { path } = row.result as { path: string }
    // The rename is atomic, so a file at the reserved path is this request's finished archive from before a crash
    const finished = existsSync(path) ? readManifest(path) : undefined
    if (existsSync(path) && finished?.workId !== host.spaceId) {
      throw VisError.of('invalid_params', 'writing.backup_target_invalid', {}, 'Another file took the reserved backup name; back up again with a new request')
    }
    let manifest = finished
    if (!manifest) {
      rmSync(`${path}.tmp`, { force: true })
      try { manifest = await writeBackup(host, path) } catch (error) {
        appDb.delete(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, key)).run()
        throw error
      }
    }
    const result = { path, manifest }
    appDb.update(a.idempotencyKeys).set({ result }).where(eq(a.idempotencyKeys.requestId, key)).run()
    return result
  }

  function listRolling(workId: string) {
    const dir = rollingDir(workId)
    if (!existsSync(dir)) return []
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(BACKUP_SUFFIX) && /^\d+/.test(entry.name))
      .map(entry => {
        const path = join(dir, entry.name)
        return { path, createdAt: Number.parseInt(entry.name, 10), bytes: statSync(path).size }
      })
      .sort((x, y) => y.createdAt - x.createdAt || y.path.localeCompare(x.path))
  }

  /**
   * One rolling snapshot when the work changed since the last one. The change gate is the space state token (last
   * event, operation, revision and name), stored next to the snapshots, so an idle work writes nothing. Older
   * snapshots are pruned only after the new one is in place.
   */
  const snapshots = new Map<string, Promise<boolean>>()
  const purged = new Set<string>()
  function snapshotIfChanged(host: SpaceHost): Promise<boolean> {
    if (purged.has(host.spaceId)) return Promise.resolve(false)
    const running = snapshots.get(host.spaceId)
    if (running) return running
    const next = snapshotLocked(host)
    snapshots.set(host.spaceId, next)
    const release = () => { if (snapshots.get(host.spaceId) === next) snapshots.delete(host.spaceId) }
    next.then(release, release)
    return next
  }

  async function snapshotLocked(host: SpaceHost): Promise<boolean> {
    const dir = rollingDir(host.spaceId)
    const stateFile = join(dir, 'state.json')
    const token = spaces.spaceStateToken(host.spaceId)
    let previous: string | undefined
    try { previous = (JSON.parse(readFileSync(stateFile, 'utf8')) as { token?: string }).token } catch { previous = undefined }
    if (previous === token && listRolling(host.spaceId).length) return false
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const entry of readdirSync(dir)) if (entry.endsWith('.tmp')) rmSync(join(dir, entry), { force: true })
    let at = now()
    while (existsSync(join(dir, `${at}${BACKUP_SUFFIX}`))) at++
    await writeBackup(host, join(dir, `${at}${BACKUP_SUFFIX}`))
    const stateTemp = `${stateFile}.tmp`
    rmSync(stateTemp, { force: true })
    writeDurable(stateTemp, Buffer.from(JSON.stringify({ token })))
    renameSync(stateTemp, stateFile)
    for (const old of listRolling(host.spaceId).slice(keep)) rmSync(old.path, { force: true })
    return true
  }

  /**
   * Permanent purge: the rolling snapshots hold the whole work, so they go with it. A snapshot in flight finishes
   * first and no new one starts; removing twice, or a work that never had any, is a no-op.
   */
  async function remove(workId: string) {
    purged.add(workId)
    await snapshots.get(workId)?.catch(() => undefined)
    rmSync(rollingDir(workId), { recursive: true, force: true })
  }

  let running: Promise<void> | undefined
  /** Snapshot every open work that changed; never two passes at once. */
  function rollingTick(): Promise<void> {
    if (deps.admission?.isFrozen()) return Promise.resolve()
    const admitted = <T>(run: () => Promise<T>) => deps.admission ? deps.admission.run(run) : run()
    // Cleared after the assignment: a pass that finds nothing to do ends before it, and would otherwise be the last one
    running ??= admitted(async () => {
      for (const host of spaces.opened()) {
        if (host.kind !== 'work') continue
        try { await snapshotIfChanged(host) } catch { /* one work failing must not stop the others; the next pass retries */ }
      }
    }).finally(() => { running = undefined })
    return running
  }

  // -- Restore ------------------------------------------------------------------------------------------------

  type Staged = { manifest: WorkBackupManifest; db: Buffer }

  function readBackupFile(path: string): { buffer: Buffer; sha256: string } {
    if (!isAbsolute(path)) throw VisError.of('invalid_params', 'writing.backup_path_absolute', {}, 'Choose an absolute file path')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) throw VisError.of('not_found', 'writing.backup_not_found', {}, 'The backup file does not exist')
    if (!stat.isFile()) throw backupError({ reason: 'space.package_invalid', check: 'files:link' })
    if (stat.size > BACKUP_LIMITS.maxBytes) throw backupError({ reason: 'space.package_too_large', check: 'file' })
    const buffer = readFileSync(path)
    if (buffer.length > BACKUP_LIMITS.maxBytes) throw backupError({ reason: 'space.package_too_large', check: 'file' })
    return { buffer, sha256: createHash('sha256').update(buffer).digest('hex') }
  }

  function unpack(buffer: Buffer): Staged {
    let entries: ReturnType<typeof readZip>
    try {
      entries = readZip(buffer, { maxBytes: BACKUP_LIMITS.maxBytes, maxFiles: 2, reasonPrefix: 'writing.backup_zip' })
    } catch {
      return invalid('files:zip')
    }
    // Exactly the two files, at the top level: no directories, no SQLite side files, nothing else
    const names = entries.map(entry => entry.path).sort()
    if (names.length !== 2 || names[0] !== 'manifest.json' || names[1] !== 'space.db') invalid('files:unexpected')
    let raw: unknown
    try { raw = JSON.parse(entries.find(entry => entry.path === 'manifest.json')!.data.toString('utf8')) } catch { return invalid('manifest:json') }
    if (raw && typeof raw === 'object') {
      const { version, spaceMigration } = raw as Record<string, unknown>
      if (typeof version === 'number' && version > 1) tooNew('format')
      if (typeof spaceMigration === 'number' && spaceMigration > latestSpaceMigration()) tooNew('storage')
    }
    const parsed = WorkBackupManifest.safeParse(raw)
    if (!parsed.success) return invalid('manifest:shape')
    const db = entries.find(entry => entry.path === 'space.db')!.data
    if (createHash('sha256').update(db).digest('hex') !== parsed.data.sha256['space.db']) invalid('database:hash')
    return { manifest: parsed.data, db }
  }

  /** Verify read-only, then open writable to migrate forward and reset what belonged to the running original. */
  function prepare(staging: string, staged: Staged, rootPath: string, finalDir: string) {
    const dbFile = join(staging, 'space.db')
    writeDurable(dbFile, staged.db)
    if (['-wal', '-shm', '-journal'].some(suffix => existsSync(dbFile + suffix))) invalid('files:sidecar')
    if (verifyWorkBackupDb(dbFile, staged.manifest.spaceMigration).chapters !== staged.manifest.chapters) invalid('manifest:chapters')
    const db = openSpaceDb(dbFile)
    try {
      const at = now()
      const client = db.$client
      // Work item IDs key the shared reservation ledger in app.db, so the copy's items get fresh IDs; foreign keys are
      // off only for the re-keying, and checked before anything moves into place
      client.pragma('foreign_keys = OFF')
      client.transaction(() => {
        const rename = client.prepare('SELECT id FROM work_items').pluck().all() as string[]
        for (const old of rename) {
          const id = newId('workItem', at)
          client.prepare('UPDATE work_items SET id = ? WHERE id = ?').run(id, old)
          client.prepare('UPDATE work_items SET parent_id = ? WHERE parent_id = ?').run(id, old)
          client.prepare('UPDATE sessions SET work_item_id = ? WHERE work_item_id = ?').run(id, old)
          client.prepare('UPDATE work_messages SET work_item_id = ? WHERE work_item_id = ?').run(id, old)
        }
      })()
      if (client.prepare('PRAGMA foreign_key_check').get()) invalid('references:work_items')
      client.pragma('foreign_keys = ON')
      client.transaction(() => {
        // Nothing of the original's processes survives: turns stop, agents exit, deliveries in flight become unknown
        client.prepare("UPDATE turns SET status = 'interrupted' WHERE status IN ('running', 'waiting_user')").run()
        client.prepare("UPDATE agent_instances SET status = 'exited', exited_at = coalesce(exited_at, ?), exit_reason = coalesce(exit_reason, 'restored') WHERE status <> 'exited'").run(at)
        client.prepare("UPDATE messages SET delivery_state = 'unknown' WHERE delivery_state = 'submitted'").run()
        client.prepare('UPDATE work_items SET waiting_slot_since = NULL').run()
        // A restored session never resumes the original's agent thread, and waits for the author before sending
        client.prepare('UPDATE sessions SET queue_paused = 1, agent_resume_id = NULL, provider_leaf_uuid = NULL').run()
        // Working directories move with the work: never into the original's folders
        const items = client.prepare('SELECT id FROM work_items').pluck().all() as string[]
        const setItem = client.prepare('UPDATE work_items SET work_dir = ? WHERE id = ?')
        for (const id of items) setItem.run(join(rootPath, 'workspaces', id), id)
        const sessions = client.prepare('SELECT id, work_item_id AS workItemId FROM sessions').all() as { id: string; workItemId: string | null }[]
        const setSession = client.prepare('UPDATE sessions SET work_dir = ? WHERE id = ?')
        for (const session of sessions) setSession.run(session.workItemId ? join(rootPath, 'workspaces', session.workItemId) : join(finalDir, 'sessions', session.id), session.id)
      })()
      for (const id of client.prepare('SELECT id FROM work_items').pluck().all() as string[]) mkdirSync(join(rootPath, 'workspaces', id), { recursive: true })
      for (const id of client.prepare('SELECT id FROM sessions WHERE work_item_id IS NULL').pluck().all() as string[]) mkdirSync(join(staging, 'sessions', id), { recursive: true })
      client.pragma('wal_checkpoint(TRUNCATE)')
    } finally {
      db.$client.close()
    }
    const fd = openSync(dbFile, 'r+')
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }

  function nameTaken(candidate: string) {
    const wanted = candidate.toLowerCase()
    return appDb.select({ name: a.spaces.name }).from(a.spaces).all().some(row => row.name.toLowerCase() === wanted)
  }

  /** Claim a display name and a fresh folder under the projects directory; the name and folder advance together. */
  function claimRoot(name: string): { name: string; rootPath: string } {
    const projectsRoot = resolve(spaces.projectsDir)
    mkdirSync(projectsRoot, { recursive: true })
    const base = safeDirectoryName(name)
    for (let n = 1; ; n++) {
      const displayName = suffixedProjectName(name, n)
      if (nameTaken(displayName)) continue
      const candidate = resolve(projectsRoot, n === 1 ? base : `${base} (${n})`)
      const rel = relative(projectsRoot, candidate)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw backupError({ reason: 'space.package_invalid', check: 'manifest:name' })
      try { mkdirSync(candidate) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      for (const folder of ['assets', 'skills', 'workspaces']) mkdirSync(join(candidate, folder), { recursive: true })
      return { name: displayName, rootPath: candidate }
    }
  }

  /**
   * One restore per request ID at a time, from the receipt check through staging to registration: the call holding
   * the lock is the only one that may stage, rename or clean up after the pending receipt, and a concurrent retry
   * waits and then replays the finished receipt.
   */
  function backupRestore(params: MethodParams<'writing.backupRestore'>): Promise<SpaceSummary> {
    return serial(`writing-restore-${params.requestId}`, () => restoreLocked(params))
  }

  async function restoreLocked(params: MethodParams<'writing.backupRestore'>): Promise<SpaceSummary> {
    spaces.assertCanCreate()
    const file = readBackupFile(resolve(params.path))
    const fp = fingerprint('writing.backupRestore', { requestId: params.requestId, sha256: file.sha256, name: params.name ?? null })
    const findKey = () => appDb.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()
    const key = findKey()
    if (key && key.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: params.requestId }, 'This request ID was used for a different restore')
    if (key && !(key.result as Partial<Pending>).state) return key.result as SpaceSummary
    let staged: Staged
    try {
      staged = unpack(file.buffer)
    } catch (error) {
      if (error instanceof PackageRefused) throw backupError(error.problem)
      throw error
    }
    let pending = key?.result as Pending | undefined
    if (!pending) {
      const workId = newId('space', now())
      if (appDb.select({ id: a.spaces.id }).from(a.spaces).where(eq(a.spaces.id, workId)).get() || existsSync(join(spacesDir, workId))) {
        throw VisError.of('busy', 'writing.backup_id_taken', {}, 'Try the restore again')
      }
      const claimed = claimRoot((params.name ?? staged.manifest.name).trim() || 'Work')
      pending = { state: 'pending', workId, name: claimed.name, rootPath: claimed.rootPath }
      const inserted = appDb.transaction(tx => {
        if (tx.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()) return false
        tx.insert(a.idempotencyKeys).values({ requestId: params.requestId, fingerprint: fp, result: pending }).run()
        return true
      }, { behavior: 'immediate' })
      if (!inserted) {
        // Another process got there first (this one is serialized): hand back the folder and answer as it does
        rmSync(claimed.rootPath, { recursive: true, force: true })
        return restoreLocked(params)
      }
    }
    const { workId, rootPath } = pending
    const finalDir = join(spacesDir, workId)
    const staging = join(spacesDir, `.restore-${workId}`)
    try {
      if (!existsSync(finalDir)) {
        rmSync(staging, { recursive: true, force: true })
        mkdirSync(spacesDir, { recursive: true })
        mkdirSync(staging, { mode: 0o700 })
        mkdirSync(rootPath, { recursive: true })
        prepare(staging, staged, rootPath, finalDir)
        spaces.assertCanCreate()
        renameSync(staging, finalDir)
      } else {
        // A retry after the rename: the prepared database is re-verified before it is registered
        verifyWorkBackupDb(join(finalDir, 'space.db'), latestSpaceMigration())
      }
    } catch (error) {
      rmSync(staging, { recursive: true, force: true })
      if (!existsSync(finalDir)) {
        // Nothing was registered: release the request and the folder so a retry starts clean
        appDb.delete(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).run()
        rmSync(rootPath, { recursive: true, force: true })
      }
      if (error instanceof PackageRefused) throw backupError(error.problem)
      throw error
    }
    const at = now()
    const result = appDb.transaction(tx => {
      const current = tx.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()
      if (current && !(current.result as Partial<Pending>).state) return current.result as SpaceSummary
      const summary: SpaceSummary = { spaceId: workId, name: pending.name, rootPath, createdAt: at, kind: 'work' }
      tx.insert(a.spaces).values({ id: workId, name: pending.name, rootPath, dir: join('spaces', workId), createdAt: at, kind: 'work' }).run()
      tx.update(a.idempotencyKeys).set({ result: summary }).where(eq(a.idempotencyKeys.requestId, params.requestId)).run()
      return summary
    }, { behavior: 'immediate' })
    return result
  }

  /** Startup: staging directories of restores that never reached their rename are abandoned. */
  function cleanupStaging() {
    if (!existsSync(spacesDir)) return
    for (const entry of readdirSync(spacesDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('.restore-')) rmSync(join(spacesDir, entry.name), { recursive: true, force: true })
    }
  }

  let timer: NodeJS.Timeout | undefined
  return {
    backupExport,
    backupList: (host: SpaceHost): MethodResult<'writing.backupList'> => ({ backups: listRolling(host.spaceId), keep }),
    backupRestore,
    snapshotIfChanged,
    rollingTick,
    remove,
    cleanupStaging,
    start() {
      cleanupStaging()
      timer = setInterval(() => { void rollingTick() }, deps.intervalMs ?? ROLLING_INTERVAL_MS)
      timer.unref?.()
    },
    async close() {
      if (timer) clearInterval(timer)
      timer = undefined
      await running
    },
  }
}

export type WorkBackups = ReturnType<typeof createWorkBackups>
