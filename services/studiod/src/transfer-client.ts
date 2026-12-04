import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { VisError } from '@vis/domain'
import {
  CLOUD_PART_SIZE, CloudErrorEnvelope, CloudFilePage, CloudHash, CloudOpStatus, CloudPartReceipt,
  CloudStartResponse, CloudTransferStarted, ErrorCode, type MethodParams,
} from '@vis/protocol'
import { readBoundedText } from './cloud-account'

export type FileDigest = { sha256: string; size: number }
type UploadFile = { path: string; size: number; role: 'asset' | 'manifest' | 'db' | 'blob'; sha256?: string }
type Access = { base: string; token: string; signal: AbortSignal; fetch: typeof fetch }
export type DataGrant = NonNullable<ReturnType<typeof CloudStartResponse.parse>['grant']>
export const transferRequestId = (manifestSha256: string, dbSha256: string, teamId: string, name: string) =>
  createHash('sha256').update(JSON.stringify(['vis-transfer-v1', manifestSha256, dbSha256, teamId, name])).digest('base64url')
export async function digestFile(path: string, range?: { start: number; end: number }, signal?: AbortSignal): Promise<FileDigest> {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(path, { ...range, signal })) {
    const bytes = chunk as Buffer
    hash.update(bytes)
    size += bytes.length
  }
  return { size, sha256: hash.digest('hex') }
}
const invalid = () => VisError.of('unavailable', 'cloud.request_failed', {}, 'Invalid transfer response')
export function parseTransferResponse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw invalid()
  return result.data
}
const mismatch = () => VisError.of('invalid_params', 'cloud.hash_mismatch', {}, 'Transferred bytes do not match their digest')
const opPath = (id: string) => '/v1/canvas/ops/' + CloudHash.parse(id)
const dataPath = (id: string) => '/v1/canvas/data/ops/' + CloudHash.parse(id)
const retryMs = (header: string | null) => header === null ? NaN : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()

export async function syncFile(path: string) {
  const file = await open(path, process.platform === 'win32' ? 'r+' : 'r')
  try { await file.sync() } finally { await file.close() }
}
export async function syncDirectory(path: string) {
  // Windows cannot flush a directory through a Node file descriptor. Replay verifies every named file.
  if (process.platform !== 'win32') await syncFile(path)
}

export class TransferClient {
  private readonly resumes = new Map<string, Promise<ReturnType<typeof CloudStartResponse.parse>>>()
  private readonly keys = new Map<string, string>()
  constructor(private readonly access: Access) {}

  private decode(raw: string, key?: string, allowGrant = false) {
    try {
      const body = JSON.parse(raw)
      const grantKey = typeof body?.grant?.dataKey === 'string' ? body.grant.dataKey : undefined
      const secrets = [this.access.token, key, grantKey].filter((v): v is string => !!v)
      const forms = new Set(secrets.flatMap(v => [v, encodeURIComponent(v), encodeURIComponent(encodeURIComponent(v))]))
      const redact = (s: string) => {
        for (const secret of forms) s = s.replaceAll(secret, '[redacted]')
        return s
      }
      const clean = (v: unknown): unknown => {
        if (typeof v === 'string') return redact(v)
        if (Array.isArray(v)) return v.map(clean)
        if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, value]) => [redact(k), clean(value)]))
        return v
      }
      const safe = clean(body)
      if (allowGrant && grantKey && safe && typeof safe === 'object' && 'grant' in safe && safe.grant && typeof safe.grant === 'object') {
        // Only this private field can carry a grant. Never restore a reflected device token.
        Object.assign(safe.grant, { dataKey: grantKey.includes(this.access.token) ? '[redacted]' : grantKey })
      }
      return safe
    } catch { throw invalid() }
  }
  private remember<T extends { op: CloudOpStatus; grant?: DataGrant | undefined }>(response: T) {
    if (response.grant) this.keys.set(response.op.opId, response.grant.dataKey)
    return response
  }
  private opKey(path: string) { return this.keys.get(path.match(/\/ops\/([a-f0-9]{64})/)?.[1] ?? '') }

  private async request(path: string, init: () => RequestInit, signal: AbortSignal, key?: string) {
    for (let attempt = 0; ; attempt++) {
      const options = init()
      const response = await this.access.fetch(this.access.base + path, {
        ...options, signal, redirect: 'error', credentials: 'omit',
        headers: { ...(key ? { 'X-Vis-Data-Key': key } : { Authorization: 'Bearer ' + this.access.token }), ...options.headers },
      }).catch(() => { signal.throwIfAborted(); throw invalid() })
      if (response.ok) return response
      const wait = retryMs(response.headers.get('retry-after'))
      if (attempt < 2 && (response.status === 429 || response.status === 503) && Number.isFinite(wait)) {
        await response.body?.cancel()
        await delay(Math.max(0, Math.min(2 ** 31 - 1, wait)), undefined, { signal })
        continue
      }
      const body = await readBoundedText(response, 65536).catch(() => '')
      let envelope: CloudErrorEnvelope | undefined
      try { envelope = CloudErrorEnvelope.parse(this.decode(body, key ?? this.opKey(path))) } catch { /* Some proxies return plain text. */ }
      const error = envelope?.error
      const partTooLarge = response.status === 413 && options.method === 'PUT'
      const reason = error?.reason ?? (partTooLarge ? 'cloud.part_size' : 'cloud.request_failed')
      const code = error?.code ?? (partTooLarge ? 'content_too_large' : 'http_' + response.status)
      throw new VisError(ErrorCode.safeParse(code).data ?? 'unavailable', error?.message ?? 'Cloud transfer request failed', undefined, undefined,
        { reason, params: error?.params ?? (partTooLarge ? { expected: CLOUD_PART_SIZE } : {}), cloudCode: code, cloudStatus: response.status, ...(Number.isFinite(wait) ? { retryAfterMs: Math.max(0, wait) } : {}) })
    }
  }

  private signal(ms: number, extra?: AbortSignal) {
    return AbortSignal.any([this.access.signal, AbortSignal.timeout(ms), ...(extra ? [extra] : [])])
  }
  private async json(path: string, body?: unknown, timeout = 30_000, extra?: AbortSignal, grant = false) {
    const response = await this.request(path, () => body === undefined ? { method: 'GET' } : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, this.signal(timeout, extra))
    const raw = await readBoundedText(response, 8 * 1024 ** 2).catch(() => { throw invalid() })
    return this.decode(raw, this.opKey(path), grant)
  }
  async upload(params: MethodParams<'cloud.uploadStart'>, requestId: string) {
    const { projectId, name, size, kind, mime } = params
    return this.remember(parseTransferResponse(CloudStartResponse, await this.json('/v1/canvas/projects/' + CloudHash.parse(projectId) + '/uploads', { name, size, kind, mime, requestId }, 30_000, undefined, true)))
  }
  async transfer(input: { requestId: string; manifestSha256: string; manifest: string; db: FileDigest; teamId: string; name: string }) {
    return this.remember(parseTransferResponse(CloudTransferStarted, await this.json('/v1/canvas/transfers', input, 90_000, undefined, true)))
  }
  async download(params: MethodParams<'cloud.downloadStart'>, requestId: string) {
    return this.remember(parseTransferResponse(CloudStartResponse, await this.json('/v1/canvas/projects/' + CloudHash.parse(params.projectId) + '/downloads', { requestId, includeHistory: params.includeHistory }, 30_000, undefined, true)))
  }
  async status(id: string) { return parseTransferResponse(CloudOpStatus, await this.json(opPath(id))) }
  async complete(id: string, sha256?: string) { return parseTransferResponse(CloudOpStatus, await this.json(opPath(id) + '/complete', sha256 ? { sha256 } : {})) }
  async cancel(id: string) { return parseTransferResponse(CloudOpStatus, await this.json(opPath(id) + '/cancel', {})) }
  resume(id: string) {
    const active = this.resumes.get(id)
    if (active) return active
    const pending = this.json(opPath(id) + '/resume', {}, 30_000, undefined, true).then(result => this.remember(parseTransferResponse(CloudStartResponse, result))).finally(() => this.resumes.delete(id))
    this.resumes.set(id, pending)
    return pending
  }
  async destinationLive(id: string, teamId: string) {
    const response = await this.json('/v1/projects/' + CloudHash.parse(id))
    if (!response || typeof response !== 'object') return false
    const entry = ('project' in response ? response.project : response) as Record<string, unknown> | null
    return entry?.id === id && entry.teamId === teamId && Object.hasOwn(entry, 'deletedAt') && entry.deletedAt === null
  }
  async sendFiles(id: string, grant: DataGrant, inventory: readonly UploadFile[], onBytes: (bytes: number) => void, signal: AbortSignal) {
    this.keys.set(id, grant.dataKey)
    let after = -1
    let previous = -1
    for (;;) {
      const page = parseTransferResponse(CloudFilePage, await this.json(opPath(id) + '/files?missing=1&after=' + after + '&limit=1000', undefined, 30_000, signal))
      for (const file of page.files.sort((a, b) => a.fileNo - b.fileNo)) {
        const local = inventory[file.fileNo]
        if (file.fileNo <= previous || !local || local.size !== file.size || local.role !== file.role ||
          (file.sha256 && local.sha256 !== file.sha256) || file.partCount !== Math.ceil(file.size / CLOUD_PART_SIZE)) throw invalid()
        previous = file.fileNo
        for (let i = 0; i < file.missingParts.length; i += 4) {
          const batch = file.missingParts.slice(i, i + 4).map(async partNo => {
            if (partNo >= file.partCount) throw invalid()
            const start = CLOUD_PART_SIZE * partNo
            const end = Math.min(start + CLOUD_PART_SIZE, file.size) - 1
            const digest = await digestFile(local.path, { start, end }, signal)
            if (digest.size !== end - start + 1) throw mismatch()
            const deadline = this.signal(300_000, signal)
            const path = dataPath(id) + '/files/' + file.fileNo + '/parts/' + partNo
            const response = await this.request(path, () => ({
              method: 'PUT', duplex: 'half', body: createReadStream(local.path, { start, end, signal: deadline }) as unknown as NonNullable<RequestInit['body']>,
              headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(digest.size), 'X-Vis-Part-Sha256': digest.sha256 },
            }), deadline, grant.dataKey)
            const receipt = parseTransferResponse(CloudPartReceipt, this.decode(await readBoundedText(response, 4096), grant.dataKey))
            if (receipt.partNo !== partNo || receipt.fileNo !== file.fileNo || receipt.size !== digest.size) throw invalid()
            onBytes(receipt.size)
          })
          const results = await Promise.allSettled(batch)
          for (const result of results) if (result.status === 'rejected') throw result.reason
        }
      }
      if (page.next === null) return
      if (page.next <= after) throw invalid()
      after = page.next
    }
  }

  async getFile(id: string, key: string, role: 'manifest' | 'db' | 'blob', expected: FileDigest, target: string, signal: AbortSignal, onBytes?: (bytesOnDisk: number) => void) {
    const hash = CloudHash.parse(expected.sha256)
    const valid = async (path: string) => {
      const existing = await stat(path).catch(() => undefined)
      return existing?.size === expected.size && (await digestFile(path, undefined, signal)).sha256 === hash
    }
    if (await valid(target)) { await syncFile(target); await syncDirectory(dirname(target)); onBytes?.(expected.size); return }
    await mkdir(dirname(target), { recursive: true })
    const partial = target + '.part'
    const publish = async () => {
      await syncFile(partial)
      await rename(partial, target)
      await syncDirectory(dirname(target))
    }
    if (await valid(partial)) { await publish(); onBytes?.(expected.size); return }
    let offset = (await stat(partial).catch(() => undefined))?.size ?? 0
    if (offset >= expected.size) offset = 0
    const idle = new AbortController()
    const deadline = AbortSignal.any([signal, idle.signal, this.access.signal])
    const timer = setTimeout(() => idle.abort(), 60_000)
    const etag = '"' + hash + '"'
    try {
      const response = await this.request(dataPath(id) + '/' + (role === 'blob' ? 'blobs/' + hash : role), () => ({
        headers: offset ? { Range: 'bytes=' + offset + '-', 'If-Range': etag } : {},
      }), deadline, key)
      if (response.status === 200) offset = 0
      const range = 'bytes ' + offset + '-' + (expected.size - 1) + '/' + expected.size
      if (!response.body || response.headers.get('etag') !== etag || (response.status !== 200 && (response.status !== 206 || response.headers.get('content-range') !== range))) {
        await response.body?.cancel()
        throw invalid()
      }
      let size = offset
      await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), new Transform({ transform(chunk: Buffer, _, done) {
        timer.refresh()
        size += chunk.length
        if (size <= expected.size) onBytes?.(size)
        done(size > expected.size ? mismatch() : null, chunk)
      } }), createWriteStream(partial, { flags: offset ? 'a' : 'w', mode: 0o600 }), { signal: deadline })
      if (!(await valid(partial))) { await rm(partial, { force: true }); throw mismatch() }
      await publish()
    } finally { clearTimeout(timer) }
  }
}
