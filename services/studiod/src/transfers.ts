import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'
import { replaceFileSync } from '@vis/assets'
import { VisError } from '@vis/domain'
import { buildPackage, exportProjectPackage, inspectProject } from '@vis/hosting'
import {
  CLOUD_FILE_LIMITS, CloudDownloadResult, PROJECT_PACKAGE_LIMITS as limits, ProjectPackageManifest,
  type CloudOpStatus, type MethodParams, type MethodResult, type TransferMethodName,
} from '@vis/protocol'
import { fingerprint } from '@vis/storage'
import type { CloudAccount } from './cloud-account'
import { scanProjectForExport } from './project-package-privacy'
import type { AdmissionGate } from './admission'
import type { SpaceRegistry } from './space-host'
import { digestFile, parseTransferResponse, syncDirectory, syncFile, TransferClient, transferRequestId, type DataGrant, type FileDigest } from './transfer-client'

type Base = {
  id: string; owner: string; requestId: string; opId?: string; clientActionId?: string | undefined; terminalOp?: CloudOpStatus
  expiresAt?: number; settled?: boolean; refused?: boolean; released?: boolean
  local?: { bytesDone: number; bytesTotal: number }
  recovery?: { attempts: number; phase: 'sending' | 'waiting' | 'failed'; error?: CloudOpStatus['error'] }
}
type Upload = Base & { kind: 'upload'; params: MethodParams<'cloud.uploadStart'> }
type Transfer = Base & { kind: 'transfer'; params: MethodParams<'cloud.transferStart'>; sourceStateToken: string; manifestSha256: string; db: FileDigest; projectId?: string; acceptedIntent?: string }
type Download = Base & { kind: 'download'; params: MethodParams<'cloud.downloadStart'>; packageHash?: string; importRequestId?: string; spaceId?: string; acknowledged?: boolean }
type Record = Upload | Transfer | Download
const denied = () => VisError.of('forbidden', 'cloud.access_ended', {}, 'The transfer is unavailable to this account')
const changed = () => VisError.of('revision_conflict', 'cloud.request_failed', {}, 'The source or destination of this transfer changed')
const tooLarge = (check: string) => VisError.of('invalid_params', 'cloud.package_too_large', { check }, 'The project exceeds the transfer limit')
const terminal = (op: CloudOpStatus) => ['cancelled', 'succeeded', 'failed', 'expired'].includes(op.state)
const downloadPackageHash = (manifestSha: string, dbSha: string) =>
  createHash('sha256').update(JSON.stringify([manifestSha, dbSha])).digest('hex')

async function stagedDownloadBytes(folder: string, packageHash: string, signal: AbortSignal) {
  const bytes = await buffer(createReadStream(join(folder, 'manifest.json'), { end: limits.maxManifestBytes, signal }))
  if (bytes.length > limits.maxManifestBytes) return
  const db = await digestFile(join(folder, 'project.db'), { start: 0, end: limits.maxDatabaseBytes }, signal)
  if (downloadPackageHash(createHash('sha256').update(bytes).digest('hex'), db.sha256) !== packageHash) return
  // The matching manifest accounts for every blob verified at local registration.
  const manifest = parseTransferResponse(ProjectPackageManifest, JSON.parse(bytes.toString('utf8')))
  if (manifest.totalSize === db.size + manifest.blobs.reduce((sum, blob) => sum + blob.size, 0)) return bytes.length + manifest.totalSize
}

export class Transfers {
  private readonly jobs = new Map<string, { abort: AbortController; done: Promise<void> }>()
  private readonly errors = new Map<string, VisError>()
  private readonly progress = new Map<string, { bytesDone: number; bytesTotal: number }>()
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly clients = new WeakMap<AbortSignal, TransferClient>()
  private readonly streaming = new Map<string, AbortController>()
  private readonly closed = new AbortController()
  private maintenance?: NodeJS.Timeout
  private sweep: Promise<void> | undefined
  constructor(private readonly dir: string, private readonly spaces: SpaceRegistry, private readonly cloud: Pick<CloudAccount, 'transferContext'>, private readonly version: string, private readonly admission?: Pick<AdmissionGate, 'run' | 'isFrozen'>) {}
  private folder(id: string) {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw denied()
    return join(this.dir, id)
  }
  private save(record: Record) {
    const folder = this.folder(record.id)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const temp = join(folder, 'record.tmp')
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flush: true })
    replaceFileSync(temp, join(folder, 'record.json'))
    if (process.platform !== 'win32') {
      for (const path of [folder, this.dir]) {
        const fd = openSync(path, 'r')
        try { fsyncSync(fd) } finally { closeSync(fd) }
      }
    }
  }
  private ids() {
    return existsSync(this.dir) ? readdirSync(this.dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) : []
  }
  private async releaseStaging(record: Record) {
    if (record.released) return
    await this.recoverDownloadProgress(record, this.closed.signal)
    const folder = this.folder(record.id)
    const imports = readdirSync(folder).filter(name => name.startsWith('.import-'))
    for (const name of ['package', 'asset', 'asset.tmp', ...imports]) await rm(join(folder, name), { recursive: true, force: true, maxRetries: 3 })
    this.progress.delete(record.id)
    record.released = true
    this.save(record)
  }
  startMaintenance() {
    const tick = (boot = false) => {
      if (this.admission?.isFrozen()) return
      const sweep = () => this.reconcile(boot)
      if (!this.sweep && !this.closed.signal.aborted) this.sweep = (this.admission ? this.admission.run(sweep) : sweep()).catch(() => {}).finally(() => { this.sweep = undefined })
    }
    tick(true)
    this.maintenance = setInterval(tick, 60_000).unref()
  }
  private async reconcile(boot: boolean) {
    for (const id of this.ids()) {
      if (this.closed.signal.aborted) return
      const folder = join(this.dir, id)
      if (!existsSync(join(folder, 'record.json'))) {
        // Boot runs under the daemon lock before the listeners accept new previews or exports.
        if (boot && (/^\.preview-/.test(id) || /^[a-f0-9-]{36}$/.test(id))) await rm(folder, { recursive: true, force: true })
        continue
      }
      await this.serial(id, async () => {
        if (this.jobs.has(id) || this.streaming.has(id)) return
        const file = join(folder, 'record.json')
        const record: Record = JSON.parse(readFileSync(file, 'utf8'))
        if (record.id !== id || record.released) return
        const ttl = (record.kind === 'transfer' ? 7 : 1) * 86400_000
        const expired = Date.now() >= (record.expiresAt ?? statSync(file).mtimeMs + ttl)
        if (!record.settled && !record.refused) {
          if (!record.opId && !expired) return
          if (record.opId) {
            try {
              const { owner, client } = await this.access()
              if (record.owner === owner) {
                const op = await client.status(record.opId)
                if (op.opId !== record.opId || op.kind !== record.kind) return
                this.observeAdmission(record, op)
                if (terminal(op)) record.terminalOp = op
                else {
                  // A remotely running worker can outlive the admission deadline.
                  if (op.state === 'open' && (op.error?.reason === 'cloud.parts_missing' || op.error?.reason === 'cloud.hash_mismatch') &&
                    record.kind !== 'download' && record.recovery?.phase !== 'failed') await this.resumeSend(record, client, op)
                  return
                }
              } else if (!expired) return
            } catch (error) {
              const status = error instanceof VisError ? Number(error.details?.cloudStatus) : 0
              if (!expired && status !== 404 && status !== 410) return
            }
          }
        }
        record.settled = true
        this.save(record)
        await this.releaseStaging(record)
      }).catch(() => {})
    }
  }
  private load(id: string, owner: string): Record {
    const path = join(this.folder(id), 'record.json')
    if (!existsSync(path)) throw denied()
    const record: Record = JSON.parse(readFileSync(path, 'utf8'))
    if (record.owner !== owner || record.id !== id) throw denied()
    return record
  }
  private async access() {
    const ctx = await this.cloud.transferContext()
    let client = this.clients.get(ctx.signal)
    if (!client) {
      client = new TransferClient({ ...ctx, signal: AbortSignal.any([this.closed.signal, ctx.signal]) })
      this.clients.set(ctx.signal, client)
    }
    return { owner: ctx.owner, client }
  }
  private project(spaceId: string) {
    this.spaces.assertProjectSpace(spaceId)
    const summary = this.spaces.list().find(item => item.spaceId === spaceId)
    const host = summary && this.spaces.get(spaceId)
    if (!host || !summary) throw changed()
    return { summary, host }
  }
  private serial<T>(id: string, fn: () => Promise<T>) {
    const result = (this.locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn)
    this.locks.set(id, result)
    return result.finally(() => { if (this.locks.get(id) === result) this.locks.delete(id) })
  }
  private oversizedFiles(spaceId: string) {
    const { host } = this.project(spaceId)
    return inspectProject(host.db).blobs.flatMap(blob => blob.kinds.filter(kind => blob.size > CLOUD_FILE_LIMITS[kind])
      .map(kind => ({ kind, limit: CLOUD_FILE_LIMITS[kind], size: blob.size, sha256: blob.sha256 })))
  }
  async preview(params: MethodParams<'cloud.transferPreview'>) {
    const { summary, host } = this.project(params.spaceId)
    const preview = scanProjectForExport(host.db, { projectName: summary.name, series: !!summary.series })
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const temp = await mkdtemp(join(this.dir, '.preview-'))
    try {
      const { path, manifest } = await buildPackage({ dbPath: host.db.$client.name, outDir: join(temp, 'package'),
        actorPolicy: 'clear', copyBlobs: false, includeHistory: params.includeHistory, projectName: summary.name, productVersion: this.version })
      const manifestBytes = statSync(join(path, 'manifest.json')).size
      const oversizedFiles = this.oversizedFiles(params.spaceId)
      return { preview, oversizedFiles, warnings: preview.warnings.filter(item => !item.history || params.includeHistory), fonts: preview.fonts,
        portable: { ...preview.moves, olderVersions: params.includeHistory ? preview.moves.olderVersions : 0, timelineSnapshots: params.includeHistory ? preview.moves.timelineSnapshots ?? 0 : 0 }, staysLocal: preview.stays,
        totalSize: manifest.totalSize, manifestBytes, overLimit: oversizedFiles.length > 0 || manifestBytes > limits.maxManifestBytes || manifest.totalSize > limits.maxTotalBytes ||
          manifest.counts.nodes > limits.maxNodes || manifest.blobs.length > limits.maxBlobs || statSync(join(path, 'project.db')).size > limits.maxDatabaseBytes }
    } finally { await rm(temp, { recursive: true, force: true }) }
  }
  async startTransfer({ clientActionId, ...params }: MethodParams<'cloud.transferStart'>) {
    const { client, owner } = await this.access()
    return this.startOnce('transfer', params, owner, clientActionId, async prior => {
      if (prior && prior.kind !== 'transfer') throw denied()
      const record = prior ?? await this.stageTransfer(params, owner, clientActionId)
      const { op, grant } = await this.recoverStart(record, client)
      if (grant && op.state === 'open' && !record.released) this.send(record, client, grant, op)
      return { id: record.id, op }
    })
  }
  private async stageTransfer(params: MethodParams<'cloud.transferStart'>, owner: string, clientActionId?: string) {
    const { host, summary } = this.project(params.spaceId)
    const oversized = this.oversizedFiles(params.spaceId)[0]
    if (oversized) throw VisError.of('invalid_params', 'cloud.file_too_large', { kind: oversized.kind, limit: oversized.limit }, 'Asset exceeds the transfer limit')
    const sourceStateToken = this.spaces.spaceStateToken(params.spaceId)
    const id = randomUUID()
    const folder = this.folder(id)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    let record: Transfer
    try {
      const { path, manifest } = await exportProjectPackage({ db: host.db, blobPath: hash => host.assets.blobPath(hash), targetDir: folder,
        projectName: summary.name, includeHistory: params.includeHistory, productVersion: this.version })
      const staged = join(folder, 'package')
      await rename(path, staged)
      if (statSync(join(staged, 'manifest.json')).size > limits.maxManifestBytes) throw tooLarge('manifest')
      if (manifest.totalSize > limits.maxTotalBytes) throw tooLarge('total')
      // R8 can reserve as soon as the next request leaves the daemon. Flush the exact retry input first.
      await syncFile(join(staged, 'manifest.json'))
      await syncFile(join(staged, 'project.db'))
      const prefixes = new Set<string>()
      for (const blob of manifest.blobs) {
        const prefix = join(staged, 'blobs', blob.sha256.slice(0, 2))
        await syncFile(join(prefix, blob.sha256))
        prefixes.add(prefix)
      }
      for (const prefix of prefixes) await syncDirectory(prefix)
      if (prefixes.size) await syncDirectory(join(staged, 'blobs'))
      await syncDirectory(staged)
      const manifestSha256 = (await digestFile(join(staged, 'manifest.json'))).sha256
      const db = await digestFile(join(staged, 'project.db'))
      record = { id, owner, clientActionId, kind: 'transfer', params, sourceStateToken, manifestSha256, db, requestId: transferRequestId(manifestSha256, db.sha256, params.teamId, params.name) }
      this.save(record)
    } catch (error) { await rm(folder, { recursive: true, force: true }); throw error }
    return record
  }
  private startOnce<T>(kind: Record['kind'], params: Record['params'], owner: string, clientActionId: string | undefined, start: (prior?: Record) => Promise<T>) {
    // Separate file selections can have identical metadata and different bytes.
    if (kind === 'upload' && !clientActionId) return start()
    const intent = fingerprint(kind, params)
    const lock = fingerprint('cloud.start', [owner, clientActionId ?? null, clientActionId ? null : intent])
    return this.serial(lock, async () => {
      for (const id of this.ids()) {
        const file = join(this.dir, id, 'record.json')
        if (!/^[a-f0-9-]{36}$/.test(id) || !existsSync(file)) continue
        const prior: Record = JSON.parse(readFileSync(file, 'utf8'))
        if (prior.id !== id || prior.owner !== owner || (clientActionId && prior.clientActionId !== clientActionId)) continue
        if (prior.kind !== kind || fingerprint(kind, prior.params) !== intent) {
          if (clientActionId) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: clientActionId }, 'The transfer action was used for a different request')
          continue
        }
        if (!clientActionId) {
          const ttl = (kind === 'transfer' ? 7 : 1) * 86400_000
          if (prior.refused || Date.now() >= (prior.expiresAt ?? statSync(file).mtimeMs + ttl)) continue
          if (prior.settled && (kind !== 'transfer' || !prior.opId)) continue
          if (prior.kind === 'transfer' && prior.sourceStateToken !== this.spaces.spaceStateToken(prior.params.spaceId)) continue
        }
        return this.serial(id, () => start(this.load(id, owner)))
      }
      return start()
    })
  }
  private async recoverStart(record: Record, client: TransferClient) {
    if (record.terminalOp) return { op: record.terminalOp, grant: undefined }
    if (record.refused || (record.settled && !record.opId)) throw new VisError('op_conflict', 'The original transfer action is closed',
      undefined, undefined, { reason: 'cloud.request_failed', params: {}, transferId: record.id })
    if (!record.opId) return this.startRemote(record, client)
    const op = await client.status(record.opId)
    if (op.opId !== record.opId || op.kind !== record.kind) throw denied()
    this.observeAdmission(record, op)
    if (record.kind === 'transfer' && op.state === 'open' && !this.jobs.has(record.id)) return this.resumeGrant(client, op)
    return { op, grant: undefined }
  }
  private async startRemote(record: Record, client: TransferClient) {
    const start = async () => {
      if (record.kind === 'upload') return client.upload(record.params, record.requestId)
      if (record.kind === 'download') return client.download(record.params, record.requestId)
      const response = await client.transfer({
        requestId: record.requestId, manifestSha256: record.manifestSha256, db: record.db, teamId: record.params.teamId, name: record.params.name,
        manifest: (await readFile(join(this.folder(record.id), 'package', 'manifest.json'))).toString('base64'),
      })
      if (response.op.projectId && response.projectId !== response.op.projectId) throw changed()
      record.projectId = response.projectId
      record.acceptedIntent = fingerprint('transfer.accepted', [response.op.opId, response.projectId, record.requestId])
      record.local = { bytesDone: response.op.files?.bytesReceived ?? 0, bytesTotal: response.files.bytesToSend }
      return response
    }
    const response = await start().catch(async error => {
      const problem = error instanceof VisError ? error : VisError.of('unavailable', 'cloud.request_failed', {}, 'Cloud transfer start was interrupted')
      const status = Number(problem.details?.cloudStatus)
      if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
        record.refused = true
        this.save(record)
        await this.releaseStaging(record)
      }
      throw new VisError(problem.code, problem.message, undefined, undefined, { ...problem.details, transferId: record.id })
    })
    if (response.op.kind !== record.kind || (record.opId && record.opId !== response.op.opId)) throw denied()
    const expiry = Date.parse(response.op.expiresAt)
    if (Number.isFinite(expiry)) record.expiresAt = expiry
    record.opId = response.op.opId
    this.save(record)
    return response
  }
  async startUpload({ clientActionId, ...params }: MethodParams<'cloud.uploadStart'>) {
    const { client, owner } = await this.access()
    return this.startOnce('upload', params, owner, clientActionId, async prior => {
      const record = prior ?? { kind: 'upload' as const, owner, clientActionId, id: randomUUID(), requestId: randomUUID(), params }
      if (!prior) this.save(record)
      await this.recoverStart(record, client)
      return { uploadId: record.id, localUrl: '/cloud-uploads/' + record.id }
    })
  }
  async startDownload({ clientActionId, ...params }: MethodParams<'cloud.downloadStart'>) {
    const { client, owner } = await this.access()
    return this.startOnce('download', params, owner, clientActionId, async prior => {
      const record = prior ?? { kind: 'download' as const, owner, clientActionId, id: randomUUID(), requestId: randomUUID(), params }
      if (!prior) this.save(record)
      const { op } = await this.recoverStart(record, client)
      return { id: record.id, op }
    })
  }
  async receive(id: string, stream: Readable, length?: number) {
    const { client, owner } = await this.access()
    return this.serial(id, async () => {
      const record = this.load(id, owner)
      if (record.kind !== 'upload' || !record.opId) throw denied()
      const { size } = record.params
      if (length !== undefined && length !== size) throw VisError.of('invalid_params', 'cloud.part_size', { expected: size }, 'Upload size mismatch')
      const target = join(this.folder(id), 'asset')
      const op = await client.status(record.opId)
      if (op.opId !== record.opId || op.kind !== 'upload' || op.state !== 'open') throw VisError.of('invalid_transition', 'cloud.request_failed', {}, 'Upload is closed')
      const abort = new AbortController()
      this.streaming.set(id, abort)
      const signal = AbortSignal.any([this.closed.signal, abort.signal])
      const temp = target + '.tmp'
      const hash = createHash('sha256')
      let bytes = 0
      try {
        // An oversized chunk must still receive its HTTP error response.
        await pipeline(Readable.from(stream.iterator({ destroyOnReturn: false })), new Transform({ transform(chunk: Buffer, _, done) {
          bytes += chunk.length
          hash.update(chunk)
          done(bytes > size ? tooLarge('upload') : null, chunk)
        } }), createWriteStream(temp, { mode: 0o600, flush: true }), { signal })
        if (bytes !== size) throw VisError.of('invalid_params', 'cloud.part_size', { expected: size }, 'Upload was interrupted')
        if (existsSync(target)) {
          if ((await digestFile(target, undefined, signal)).sha256 !== hash.digest('hex')) throw changed()
        } else { await rename(temp, target); await syncDirectory(this.folder(id)) }
      } finally {
        this.streaming.delete(id)
        await rm(temp, { force: true })
      }
      if (!this.jobs.has(id)) {
        const { grant } = await client.resume(record.opId)
        if (!grant) throw denied()
        this.send(record, client, grant, op)
      }
    })
  }
  private send(record: Upload | Transfer, client: TransferClient, grant: DataGrant, op: CloudOpStatus) {
    if (this.jobs.has(record.id)) return
    const abort = new AbortController()
    this.errors.delete(record.id)
    const signal = AbortSignal.any([abort.signal, this.closed.signal])
    const done = (async () => {
      const folder = this.folder(record.id)
      const pkg = join(folder, 'package')
      const manifestPath = join(pkg, 'manifest.json')
      const assetPath = join(folder, 'asset')
      const inventory = record.kind === 'upload' ? [{ role: 'asset' as const, path: assetPath, ...await digestFile(assetPath, undefined, signal) }] : [
        { role: 'manifest' as const, path: manifestPath, sha256: record.manifestSha256, size: statSync(manifestPath).size },
        { role: 'db' as const, path: join(pkg, 'project.db'), ...record.db },
        ...ProjectPackageManifest.parse(JSON.parse(await readFile(manifestPath, 'utf8'))).blobs.map(blob => ({
          role: 'blob' as const, path: join(pkg, 'blobs', blob.sha256.slice(0, 2), blob.sha256), ...blob,
        })),
      ]
      const progress = this.localProgress(record, op)
      this.progress.set(record.id, progress)
      let error = op.error ?? record.recovery?.error
      for (;;) {
        const previous = record.recovery
        // R4 retains the reopen error throughout repair. An interrupted R5/R2 resumes the same sending attempt.
        const retry = previous?.phase === 'waiting' && !!error
        if (previous?.phase === 'failed' || (retry && previous.attempts >= 3)) {
          record.recovery = { attempts: previous.attempts, phase: 'failed', error: error ?? previous.error }
          this.save(record)
          throw this.recoveryError(record)
        }
        const attempts = (previous?.attempts ?? 0) + (!previous || retry ? 1 : 0)
        record.recovery = { attempts, phase: 'sending', error }
        this.save(record)
        try {
          await client.sendFiles(record.opId!, grant, inventory, count => { progress.bytesDone = Math.min(progress.bytesTotal, progress.bytesDone + count) }, signal)
          signal.throwIfAborted()
          const completed = await client.complete(record.opId!, record.kind === 'upload' ? inventory[0]!.sha256 : undefined)
          if (completed.opId !== record.opId || completed.kind !== record.kind || completed.state === 'open' || completed.state === 'ready') throw denied()
          record.local = completed.files ? this.localProgress(record, completed) : { ...progress, bytesDone: progress.bytesTotal }
          Object.assign(progress, record.local)
          record.recovery = { attempts, phase: 'waiting' }
          this.save(record)
          break
        } catch (problem) {
          if (!(problem instanceof VisError)) throw problem
          const reason = problem.details?.reason
          if (reason !== 'cloud.parts_missing' && reason !== 'cloud.hash_mismatch') throw problem
          error = { code: problem.code, reason, params: problem.details?.params as NonNullable<CloudOpStatus['error']>['params'] }
          record.recovery = { attempts, phase: 'waiting', error }
          this.save(record)
          const status = await client.status(record.opId!)
          Object.assign(progress, this.localProgress(record, status))
        }
      }
    })().catch(error => {
      if (!signal.aborted) this.errors.set(record.id, error instanceof VisError ? error : VisError.of('unavailable', 'cloud.request_failed', {}, 'Transfer interrupted'))
    }).finally(() => this.jobs.delete(record.id))
    this.jobs.set(record.id, { abort, done })
  }
  private async resumeGrant(client: TransferClient, op: CloudOpStatus) {
    const renewed = await client.resume(op.opId)
    if (renewed.op.opId !== op.opId || renewed.op.kind !== op.kind) throw denied()
    return { op: { ...renewed.op, files: renewed.op.files ?? op.files, error: renewed.op.error ?? op.error }, grant: renewed.grant }
  }
  private async resumeSend(record: Record, client: TransferClient, status: CloudOpStatus) {
    const { op, grant } = await this.resumeGrant(client, status)
    if (op.state === 'open' && record.kind !== 'download' && grant && (record.kind === 'transfer' || existsSync(join(this.folder(record.id), 'asset')))) {
      this.send(record, client, grant, op)
    }
    return op
  }
  private localProgress(record: Record, op: CloudOpStatus) {
    if (record.kind !== 'download' && op.files) return { bytesDone: op.files.bytesReceived, bytesTotal: op.files.bytesToSend }
    return { ...(record.local ?? { bytesDone: 0, bytesTotal: record.kind === 'upload' ? record.params.size : 0 }) }
  }
  private observeAdmission(record: Record, op: CloudOpStatus) {
    // After a lost R3 reply, R4 can confirm that this attempt actually entered the queue.
    if (record.kind !== 'download' && (op.state === 'queued' || op.state === 'running' || terminal(op))) {
      // A delayed status reply must not overwrite a newer attempt or a concurrent settlement.
      const current = this.load(record.id, record.owner)
      if (!current.recovery || current.recovery.attempts !== (record.recovery?.attempts ?? 1) || current.recovery.phase === 'failed') return
      if (current.recovery.phase === 'sending') {
        current.recovery = { attempts: current.recovery.attempts, phase: 'waiting' }
        this.save(current)
      }
      record.recovery = current.recovery
      this.errors.delete(record.id)
    }
  }
  private recoveryError(record: Record) {
    const error = record.recovery?.error
    return new VisError('invalid_params', 'Transfer recovery attempts exhausted', undefined, undefined, { reason: error?.reason ?? 'cloud.hash_mismatch', params: error?.params ?? {} })
  }
  private async trashEligible(record: Record, op: CloudOpStatus, client: TransferClient) {
    if (record.kind !== 'transfer' || !record.projectId || record.opId !== op.opId || op.kind !== 'transfer' || op.state !== 'succeeded' ||
      !op.result || !('projectId' in op.result) || op.result.projectId !== record.projectId) return false
    if (record.acceptedIntent !== fingerprint('transfer.accepted', [op.opId, op.result.projectId, record.requestId])) return false
    if (transferRequestId(record.manifestSha256, record.db.sha256, record.params.teamId, record.params.name) !== record.requestId) return false
    return await client.destinationLive(record.projectId, record.params.teamId) && record.sourceStateToken === this.spaces.spaceStateToken(record.params.spaceId)
  }
  private async recoverDownloadProgress(record: Record, signal: AbortSignal, client?: TransferClient) {
    if (record.kind !== 'download' || !record.spaceId || !record.packageHash ||
      (record.local?.bytesTotal && record.local.bytesDone === record.local.bytesTotal)) return
    const folder = join(this.folder(record.id), 'package')
    let total = await stagedDownloadBytes(folder, record.packageHash, signal).catch(() => undefined)
    signal.throwIfAborted()
    if (total === undefined) {
      // Staging can disappear after registration. Use the original ready generation if the server still has it.
      const op = record.terminalOp ?? (record.opId && client ? await client.status(record.opId).catch(error => {
        if (error instanceof VisError && [404, 410].includes(Number(error.details?.cloudStatus))) return undefined
        throw error
      }) : undefined)
      const result = CloudDownloadResult.safeParse(op?.result).data
      if (!result || op?.kind !== 'download' || op.opId !== record.opId ||
        downloadPackageHash(result.manifest.sha256, result.db.sha256) !== record.packageHash ||
        result.manifest.size > limits.maxManifestBytes || result.totalSize > limits.maxTotalBytes || result.totalSize < result.db.size) return
      total = result.manifest.size + result.totalSize
    }
    record.local = { bytesDone: total, bytesTotal: total }
    this.save(record)
  }
  private async importDownload(record: Download, client: TransferClient, signal: AbortSignal) {
    const opId = record.opId!
    const folder = join(this.folder(record.id), 'package')
    if (!record.spaceId && record.packageHash && record.importRequestId) {
      const imported = this.spaces.importedPackage(record.importRequestId, record.packageHash)
      if (imported) { record.spaceId = imported.spaceId; this.save(record) }
    }
    if (!record.spaceId) {
      const { op, grant } = await client.resume(opId)
      if (op.state !== 'ready' || op.kind !== 'download' || op.opId !== opId || !grant) throw denied()
      const result = parseTransferResponse(CloudDownloadResult, op.result)
      const packageHash = downloadPackageHash(result.manifest.sha256, result.db.sha256)
      if (record.packageHash && record.packageHash !== packageHash) throw changed()
      if (result.manifest.size > limits.maxManifestBytes) throw tooLarge('manifest')
      if (result.db.size > limits.maxDatabaseBytes || result.totalSize > limits.maxTotalBytes || result.blobCount > limits.maxBlobs) throw tooLarge('total')
      const progress = { bytesDone: 0, bytesTotal: result.totalSize + result.manifest.size }
      this.progress.set(record.id, progress)
      const manifestPath = join(folder, 'manifest.json')
      const receive = async (role: 'manifest' | 'db' | 'blob', digest: FileDigest, target: string) => {
        const completed = progress.bytesDone
        await client.getFile(opId, grant.dataKey, role, digest, target, signal, n => { progress.bytesDone = completed + n })
      }
      await receive('manifest', result.manifest, manifestPath)
      const manifest = ProjectPackageManifest.parse(JSON.parse(await readFile(manifestPath, 'utf8')))
      if (manifest.blobs.length !== result.blobCount || manifest.totalSize !== result.totalSize ||
        result.db.size + manifest.blobs.reduce((sum, blob) => sum + blob.size, 0) !== manifest.totalSize ||
        new Set(manifest.blobs.map(blob => blob.sha256)).size !== result.blobCount) throw changed()
      await receive('db', result.db, join(folder, 'project.db'))
      for (const blob of manifest.blobs) {
        await receive('blob', blob, join(folder, 'blobs', blob.sha256.slice(0, 2), blob.sha256))
      }
      if (manifest.blobs.length) await syncDirectory(join(folder, 'blobs'))
      await syncDirectory(folder)
      record.importRequestId ??= randomUUID()
      record.local = { bytesDone: progress.bytesTotal, bytesTotal: progress.bytesTotal }
      record.packageHash = packageHash
      this.save(record)
    }
    if (!record.spaceId) {
      signal.throwIfAborted()
      record.spaceId = (await this.spaces.importPackage({ requestId: record.importRequestId!, path: folder }, record.packageHash!)).spaceId
      this.save(record)
    }
    if (!record.acknowledged) {
      // The local commit survives a lost acknowledgement. A later replay retries R3.
      try {
        await this.recoverDownloadProgress(record, signal, client)
        const completed = await client.complete(opId)
        if (completed.opId === opId && completed.kind === 'download' && completed.state === 'succeeded') {
          record.acknowledged = true
          record.terminalOp = completed
          this.save(record)
          await rm(folder, { recursive: true, force: true })
        }
      } catch { /* The durable record still owns the pending acknowledgement. */ }
    }
    return { spaceId: record.spaceId }
  }
  private readonly activeCalls = new Set<Promise<unknown>>()
  call<M extends TransferMethodName>(method: M, p: MethodParams<M>): Promise<MethodResult<M>> {
    const active = this.dispatch(method, p)
    this.activeCalls.add(active)
    return active.finally(() => this.activeCalls.delete(active)) as Promise<MethodResult<M>>
  }
  private async dispatch(method: TransferMethodName, p: MethodParams<TransferMethodName>): Promise<unknown> {
    this.closed.signal.throwIfAborted()
    switch (method) {
      case 'cloud.uploadStart': return this.startUpload(p as MethodParams<'cloud.uploadStart'>)
      case 'cloud.transferStart': return this.startTransfer(p as MethodParams<'cloud.transferStart'>)
      case 'cloud.downloadStart': return this.startDownload(p as MethodParams<'cloud.downloadStart'>)
      case 'cloud.transferPreview': return this.preview(p as MethodParams<'cloud.transferPreview'>)
    }
    const { owner, client } = await this.access()
    const id = method === 'cloud.uploadStatus' ? (p as { uploadId: string }).uploadId : (p as { id: string }).id
    if (method === 'cloud.transferCancel') {
      this.load(id, owner)
      this.streaming.get(id)?.abort()
    }
    // Report byte counts while a long import owns the mutation lock.
    if ((method === 'cloud.uploadStatus' || method === 'cloud.transferStatus') && (this.streaming.has(id) || this.jobs.has(id))) {
      const record = this.load(id, owner)
      if (!record.opId || (method === 'cloud.uploadStatus' && record.kind !== 'upload')) throw denied()
      const op = await client.status(record.opId)
      if (op.opId !== record.opId || op.kind !== record.kind) throw denied()
      this.observeAdmission(record, op)
      const local = this.progress.get(id) ?? this.localProgress(record, op)
      return method === 'cloud.uploadStatus' ? { op, local } : { id, op, local, canTrashSource: false }
    }
    const run = async () => {
      const record = this.load(id, owner)
      if (record.refused || (!record.opId && record.settled)) {
        if (method !== 'cloud.transferCancel') {
          if (record.refused) throw denied()
          throw VisError.of('op_expired', 'cloud.data_expired', {}, 'The staged operation expired')
        }
        await this.releaseStaging(record)
        return { id, locallyCancelled: true }
      }
      if (!record.opId) await this.startRemote(record, client)
      const opId = record.opId!
      if (method === 'cloud.downloadImport') {
        if (record.kind !== 'download') throw denied()
        const abort = new AbortController()
        this.streaming.set(id, abort)
        try { return await this.importDownload(record, client, AbortSignal.any([this.closed.signal, abort.signal])) }
        finally { this.streaming.delete(id) }
      }
      if (method === 'cloud.transferCancel') {
        const pending = this.jobs.get(id)
        pending?.abort.abort()
        await pending?.done
        this.errors.delete(id)
      }
      let op = method === 'cloud.transferCancel' ? await client.cancel(opId) : await client.status(opId)
      if (op.opId !== opId || op.kind !== record.kind) throw denied()
      this.observeAdmission(record, op)
      if (method === 'cloud.transferTrashSource') {
        if (!(p as { confirm: boolean }).confirm || record.kind !== 'transfer' || !(await this.trashEligible(record, op, client))) throw changed()
        await this.spaces.delete({ spaceId: record.params.spaceId, requestId: 'trash-' + id }, () => {
          if (record.sourceStateToken !== this.spaces.spaceStateToken(record.params.spaceId)) throw changed()
        })
        return { ok: true }
      }
      if (record.recovery?.phase === 'failed' && !terminal(op)) throw this.recoveryError(record)
      const followUpload = (method === 'cloud.uploadStatus' || method === 'cloud.transferStatus') && !this.errors.has(id) &&
        (record.kind === 'upload' ? existsSync(join(this.folder(id), 'asset')) :
          record.kind === 'transfer' && (!op.error || op.error.reason === 'cloud.parts_missing' || op.error.reason === 'cloud.hash_mismatch'))
      if ((method === 'cloud.transferResume' || followUpload) && !this.jobs.has(id) && (op.state === 'open' || op.state === 'ready')) {
        op = await this.resumeSend(record, client, op)
      }
      if (method === 'cloud.uploadStatus' && record.kind !== 'upload') throw denied()
      if (terminal(op) && !this.jobs.has(id) && !this.streaming.has(id) &&
        (record.kind !== 'download' || record.acknowledged || !record.importRequestId)) {
        record.settled = true
        record.terminalOp = op
        record.local = this.localProgress(record, op)
        this.save(record)
        await this.releaseStaging(record)
      }
      const failure = this.errors.get(id)
      if (failure && !terminal(op)) throw failure
      const local = this.jobs.has(id) || this.streaming.has(id) ? this.progress.get(id) ?? this.localProgress(record, op) : this.localProgress(record, op)
      if (method === 'cloud.uploadStatus') return { op, local }
      return { id, op, local, canTrashSource: await this.trashEligible(record, op, client).catch(() => false),
        ...(record.kind === 'download' && record.spaceId ? { importedSpaceId: record.spaceId } : {}) }
    }
    return this.serial(id, run)
  }
  /** Transfers and calls that have not finished, for an update to wait on (RFC 0065) */
  get active() { return Math.max(this.activeCalls.size, new Set([...this.jobs.keys(), ...this.locks.keys()]).size) }
  get busy() { return this.activeCalls.size > 0 || this.jobs.size > 0 || this.locks.size > 0 }
  async close() {
    clearInterval(this.maintenance)
    this.closed.abort()
    await Promise.allSettled([this.sweep, ...this.activeCalls, ...this.locks.values(), ...Array.from(this.jobs.values(), job => job.done)])
  }
}
