import { classifyUploadName, CLOUD_FILE_LIMITS, CloudErrorEnvelope, type UploadKind } from '@vis/protocol'
import { RpcError, type RpcClient } from './rpc'
import { Sha256 } from './sha256'

// W4 §6.4: a cloud canvas imports files through an UploadClient. The website child talks to the site itself
// (R1 → R2 → R3 → R4, cookie session); Desktop hands the bytes to studiod, which holds the device bearer.

export type UploadedAsset = { assetId: string; assetVersionId: string }
export type UploadOptions = { signal?: AbortSignal; onProgress?(sentBytes: number, totalBytes: number): void }
export type UploadClient = { upload(file: File, options?: UploadOptions): Promise<UploadedAsset> }

export const PART_SIZE = 8 * 2 ** 20
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'expired'])
const HEX64 = /^[0-9a-f]{64}$/
const ID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_ATTEMPTS = 5
/** studiod's local upload ids: protocol LocalId (zod uuid(): version 1-8 with the RFC variant, or nil/max), canonical lowercase */
const UPLOAD_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/
/** §3.6: the third hash mismatch is shown to the author instead of resent */
const MAX_MISMATCHES = 3
/** Reopened ops and missing-part refusals recovered per upload before it gives up */
const MAX_RECOVERIES = 5

type OpStatus = { opId: string; state: string; result?: { assetId?: unknown; assetVersionId?: unknown }; error?: { code: string; reason?: string; params?: Record<string, unknown> } }
type Grant = { dataKey: string; dataBase: string; expiresAt: string }
type StartResponse = { op: OpStatus; grant?: Grant }

const failure = (code: string, message: string, reason: string, params?: Record<string, string | number | boolean>) =>
  new RpcError(code, message, { code, reason, ...(params ? { params } : {}) })

/** The R1 intent for a file; refused here exactly as the host would refuse it, so no reservation is made for it. */
export function uploadIntent(file: Pick<File, 'name' | 'size' | 'type'>): { name: string; kind: UploadKind; mime: string; size: number } {
  const kind = classifyUploadName(file.name)
  if (!kind) throw failure('invalid_params', 'Unsupported file type', 'cloud.media_invalid', { check: 'kind' })
  if (file.size < 1) throw failure('invalid_params', 'Empty file', 'cloud.media_invalid', { check: 'size' })
  if (file.size > CLOUD_FILE_LIMITS[kind]) throw failure('quota_exceeded', 'File too large', 'cloud.file_too_large', { kind, limit: CLOUD_FILE_LIMITS[kind] })
  return { name: file.name, kind, mime: (file.type || 'application/octet-stream').slice(0, 127), size: file.size }
}

function settledAsset(op: OpStatus): UploadedAsset {
  if (op.state === 'succeeded' && typeof op.result?.assetId === 'string' && typeof op.result.assetVersionId === 'string' && ID.test(op.result.assetVersionId)) {
    return { assetId: op.result.assetId, assetVersionId: op.result.assetVersionId }
  }
  const error = op.error
  throw new RpcError(error?.code ?? 'upload_failed', `Upload ${op.state}`, { code: error?.code ?? 'upload_failed', reason: error?.reason ?? 'cloud.request_failed', ...(error?.params ? { params: error.params } : {}) })
}

const reasonOf = (error: unknown) => error instanceof RpcError ? (error.data as { reason?: string } | undefined)?.reason : undefined
const abortError = () => new DOMException('Upload cancelled', 'AbortError')
const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(abortError())
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve() }, ms)
  const stop = () => { clearTimeout(timer); reject(abortError()) }
  signal?.addEventListener('abort', stop, { once: true })
})

/** Retry-After in seconds or as an HTTP date, bounded so a broken header never parks an upload for long. */
function retryAfterMs(response: Response, attempt: number): number {
  const header = response.headers.get('Retry-After')
  const seconds = header && /^\d+$/.test(header.trim()) ? Number(header) : header ? (Date.parse(header) - Date.now()) / 1000 : NaN
  return Math.min(60_000, Math.max(250, Number.isFinite(seconds) ? seconds * 1000 : 1000 * 2 ** attempt))
}

/** The site's error envelope, kept whole; anything that is not one falls back to the generic reason. */
async function responseError(response: Response): Promise<RpcError> {
  // A 413 from the edge on a part has no JSON body: the part was larger than the edge allows.
  if (response.status === 413) return failure('content_too_large', 'Part too large', 'cloud.part_size', { expected: PART_SIZE })
  const body = await response.json().catch(() => undefined)
  const parsed = CloudErrorEnvelope.safeParse(body)
  if (!parsed.success) return failure(`http_${response.status}`, `HTTP ${response.status}`, 'cloud.request_failed')
  const { code, message, reason, params } = parsed.data.error
  return new RpcError(code, message, { code, reason: reason ?? 'cloud.request_failed', ...(params ? { params } : {}) })
}

export type WebsiteUploadOptions = {
  /** A terminal upload changed the team's storage usage */
  onUsageChanged?(): void
  fetch?: typeof fetch
  sleep?(ms: number, signal?: AbortSignal): Promise<void>
  requestId?(): string
  pollMs?: number
}

/** Same-origin website transport (§3.2 R1–R7): the session cookie authenticates, the data key rides only in a header. */
export function createWebsiteUploadClient(projectId: string, options: WebsiteUploadOptions = {}): UploadClient {
  if (!ID.test(projectId)) throw new Error('Invalid project id')
  const http = options.fetch ?? ((input, init) => fetch(input, init))
  const sleep = options.sleep ?? defaultSleep
  const requestId = options.requestId ?? (() => crypto.randomUUID())
  const pollMs = options.pollMs ?? 1000

  /** Every call here is idempotent (R1 by requestId, R2 first-write-wins, R3/R7 repeat → status), so busy replies retry. */
  async function send<T>(method: string, path: string, init: { json?: unknown; body?: BodyInit; headers?: Record<string, string>; signal?: AbortSignal | undefined } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      if (init.signal?.aborted) throw abortError()
      let response: Response
      try {
        response = await http(path, {
          method, credentials: 'same-origin', cache: 'no-store',
          headers: { ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
          ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : init.body !== undefined ? { body: init.body } : {}),
          ...(init.signal ? { signal: init.signal } : {}),
        })
      } catch (error) {
        if (init.signal?.aborted || attempt + 1 >= MAX_ATTEMPTS) throw error
        await sleep(1000 * 2 ** attempt, init.signal)
        continue
      }
      if ((response.status === 429 || response.status === 503) && response.headers.has('Retry-After') && attempt + 1 < MAX_ATTEMPTS) {
        await sleep(retryAfterMs(response, attempt), init.signal)
        continue
      }
      if (!response.ok) throw await responseError(response)
      return await response.json() as T
    }
  }

  const opPath = (opId: string) => `/v1/canvas/ops/${opId}`
  function checkedStart(start: StartResponse): StartResponse {
    if (!HEX64.test(start.op?.opId ?? '')) throw failure('invalid_response', 'Invalid upload', 'cloud.request_failed')
    // The data key may only ever be sent to this op's own data base on this origin.
    if (start.grant && (start.grant.dataBase !== `/v1/canvas/data/ops/${start.op.opId}` || !/^[A-Za-z0-9_-]{43}$/.test(start.grant.dataKey))) {
      throw failure('invalid_response', 'Invalid upload grant', 'cloud.request_failed')
    }
    return start
  }

  return {
    async upload(file, { signal, onProgress } = {}) {
      const intent = uploadIntent(file)
      let start = checkedStart(await send<StartResponse>('POST', `/v1/canvas/projects/${projectId}/uploads`, { json: { requestId: requestId(), ...intent }, signal }))
      const opId = start.op.opId
      // Whether the op is open on the host, holding a reservation only this client can move on.
      let open = start.op.state === 'open'
      let grant = start.grant
      let recoveries = 0
      const fresh = async () => {
        start = checkedStart(await send<StartResponse>('POST', `${opPath(opId)}/resume`, { json: {}, signal }))
        if (!start.grant) throw failure('op_conflict', 'Upload is no longer open', 'cloud.request_failed')
        return grant = start.grant
      }
      // §3.6: a hash mismatch is resent automatically and becomes the author's problem on the third, counted for each
      // part and for the assembled file, so a few unrelated damaged parts of a long upload do not add up to a failure.
      const partMismatches = new Map<number, number>()
      let fileMismatches = 0
      const mismatch = (count: number, error: RpcError) => { if (count >= MAX_MISMATCHES) throw error }
      const parts = Math.ceil(file.size / PART_SIZE)
      const readPart = async (partNo: number) => new Uint8Array(await file.slice(partNo * PART_SIZE, Math.min(file.size, (partNo + 1) * PART_SIZE)).arrayBuffer())
      const sendPart = async (partNo: number, bytes: Uint8Array<ArrayBuffer>) => {
        for (;;) {
          const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('')
          // Renew the key shortly before it lapses; R6 always rotates it.
          if (!grant || Date.now() >= Date.parse(grant.expiresAt) - 30_000) await fresh()
          try {
            await send('PUT', `${grant!.dataBase}/files/0/parts/${partNo}`, {
              body: bytes,
              headers: { 'X-Vis-Data-Key': grant!.dataKey, 'X-Vis-Part-Sha256': digest, 'Content-Type': 'application/octet-stream' },
              signal,
            })
            return
          } catch (error) {
            // The bytes arrived damaged: send this part again, read and digested afresh from the file.
            if (reasonOf(error) !== 'cloud.hash_mismatch') throw error
            const count = (partMismatches.get(partNo) ?? 0) + 1
            partMismatches.set(partNo, count)
            mismatch(count, error as RpcError)
            bytes = await readPart(partNo)
          }
        }
      }
      /** The open op with a fresh key: send the parts the host is missing, by its own inventory (R5). */
      const resendMissing = async () => {
        await fresh()
        const page = await send<{ files: { fileNo: number; missingParts: number[] }[] }>('GET', `${opPath(opId)}/files?missing=1&after=-1&limit=1000`, { signal })
        for (const partNo of page.files.find(entry => entry.fileNo === 0)?.missingParts ?? []) {
          if (Number.isInteger(partNo) && partNo >= 0 && partNo < parts) await sendPart(partNo, await readPart(partNo))
        }
      }
      // The whole-file digest R3 checks. A fresh upload hashes while it sends; a replayed start the host later reopens
      // never sent anything here, so it reads the file once when it first needs to complete.
      let sha256: string | undefined
      const fileDigest = async () => {
        if (sha256) return sha256
        const hash = new Sha256()
        // A large file takes a while to read; an abandoned upload stops between parts instead of hashing to the end.
        for (let partNo = 0; partNo < parts; partNo++) {
          if (signal?.aborted) throw abortError()
          hash.update(await readPart(partNo))
        }
        if (signal?.aborted) throw abortError()
        return sha256 = hash.hex()
      }
      const complete = async (): Promise<OpStatus> => {
        for (;;) {
          try { return await send<OpStatus>('POST', `${opPath(opId)}/complete`, { json: { sha256: await fileDigest() }, signal }) }
          catch (error) {
            const reason = reasonOf(error)
            // The assembled file did not match: the host drops the receipts it could not assemble (§4.4), so its
            // inventory names the parts to send again.
            if (reason === 'cloud.hash_mismatch') mismatch(++fileMismatches, error as RpcError)
            else if (reason !== 'cloud.parts_missing' || ++recoveries > MAX_RECOVERIES) throw error
            await resendMissing()
          }
        }
      }
      try {
        let op = start.op
        // A replayed start of an op that already moved on returns no grant and nothing to send yet.
        if (open) {
          const hash = new Sha256()
          for (let partNo = 0; partNo < parts; partNo++) {
            const bytes = await readPart(partNo)
            hash.update(bytes)
            await sendPart(partNo, bytes)
            onProgress?.(Math.min(file.size, (partNo + 1) * PART_SIZE), file.size)
          }
          sha256 = hash.hex()
          op = await complete()
          open = op.state === 'open'
        }
        // §4.4: assembly that drops its receipts reopens the op, however this client started it, and only this client
        // can move it on again: the same op gets a fresh key, the parts the host now lacks, and another R3.
        for (let wait = pollMs; !TERMINAL.has(op.state); wait = Math.min(wait * 2, 5000)) {
          if (op.state === 'open') {
            open = true
            const error = new RpcError(op.error?.code ?? 'op_conflict', 'Upload reopened', { code: op.error?.code ?? 'op_conflict', reason: op.error?.reason ?? 'cloud.request_failed', ...(op.error?.params ? { params: op.error.params } : {}) })
            if (op.error?.reason === 'cloud.hash_mismatch') mismatch(++fileMismatches, error)
            else if (++recoveries > MAX_RECOVERIES) throw error
            await resendMissing()
            op = await complete()
            open = op.state === 'open'
            wait = pollMs
            continue
          }
          await sleep(wait, signal)
          op = await send<OpStatus>('GET', opPath(opId), { signal })
        }
        open = false
        // Nothing reaches the page after the upload was abandoned (unmount, access end, permission lost).
        if (signal?.aborted) throw abortError()
        options.onUsageChanged?.()
        return settledAsset(op)
      } catch (error) {
        // An op still open holds its reservation until it expires; cancel it so the space returns at once. An op the
        // host already accepted keeps going unless the author abandoned it.
        if (open || signal?.aborted) {
          // The released reservation changes usage even when the author abandoned the upload (a live downgrade leaves the
          // page open); the host drops the signal once access has ended.
          await send('POST', `${opPath(opId)}/cancel`, { json: {} }).then(() => options.onUsageChanged?.(), () => {})
        }
        throw error
      }
    },
  }
}

type DesktopUploadStatus = { op: OpStatus; local: { bytesDone: number; bytesTotal: number } }

export type DesktopUploadOptions = {
  /** The local web host's startup token; its /cloud-uploads route refuses requests without it */
  token: string
  fetch?: typeof fetch
  sleep?(ms: number, signal?: AbortSignal): Promise<void>
  pollMs?: number
  origin?: string
  clientActionId?(): string
}

/** A reply studiod may simply not have given yet: the daemon restarting, or the cloud busy or briefly unreachable. */
function transient(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false
  const status = Number((error.data as { cloudStatus?: unknown } | undefined)?.cloudStatus)
  return error.code === 'unavailable' || [408, 425, 429].includes(status) || (status >= 500 && status <= 599)
}

/**
 * Desktop transport (§6.2): studiod runs R1–R3 with the device bearer, which never reaches the renderer. The renderer
 * only streams the bytes through the local web host to studiod and follows cloud.uploadStatus.
 *
 * Each upload is one action with one clientActionId: every retry of it, the start and the byte stream alike, replays
 * the same studiod record, and the next file gets a fresh one (4.2-P R3). An abandoned upload aborts the stream and
 * cancels the record, so studiod drops its staging and the cloud reservation at once.
 */
export function createDesktopUploadClient(rpc: Pick<RpcClient, 'call'>, projectId: string, options: DesktopUploadOptions): UploadClient {
  const http = options.fetch ?? ((input, init) => fetch(input, init))
  const sleep = options.sleep ?? defaultSleep
  const pollMs = options.pollMs ?? 1000
  const actionId = options.clientActionId ?? (() => crypto.randomUUID())
  return {
    async upload(file, { signal, onProgress } = {}) {
      const intent = uploadIntent(file)
      if (signal?.aborted) throw abortError()
      const clientActionId = actionId()
      let uploadId: string | undefined
      let settled = false
      // Whether studiod holds the whole file; until then a failed upload has nothing worth keeping.
      let streamed = false
      try {
        let start: { uploadId: string; localUrl: string }
        for (let attempt = 0; ; attempt++) {
          try { start = await rpc.call<{ uploadId: string; localUrl: string }>('cloud.uploadStart', { clientActionId, projectId, ...intent }); break }
          catch (error) {
            // studiod saves the record before the cloud answers and names it in the refusal; cleanup needs that id.
            const known = error instanceof RpcError ? (error.data as { transferId?: unknown } | undefined)?.transferId : undefined
            if (typeof known === 'string' && UPLOAD_ID.test(known)) uploadId = known
            if (signal?.aborted || !transient(error) || attempt + 1 >= MAX_ATTEMPTS) throw error
            await sleep(1000 * 2 ** attempt, signal)
          }
        }
        if (typeof start.uploadId !== 'string' || !UPLOAD_ID.test(start.uploadId)) throw failure('invalid_response', 'Invalid upload target', 'cloud.request_failed')
        uploadId = start.uploadId
        // The bytes go to this origin and to the upload studiod named, nowhere else; any other reply is refused before
        // anything is sent.
        const origin = options.origin ?? location.origin
        if (start.localUrl !== `/cloud-uploads/${uploadId}`) throw failure('invalid_response', 'Invalid upload target', 'cloud.request_failed')
        const target = new URL(start.localUrl, origin)
        target.searchParams.set('t', options.token)
        if (signal?.aborted) throw abortError()
        for (let attempt = 0; ; attempt++) {
          let response: Response | undefined
          try { response = await http(target.href, { method: 'POST', body: file, ...(signal ? { signal } : {}) }) }
          catch (error) { if (signal?.aborted || attempt + 1 >= MAX_ATTEMPTS) throw error }
          if (response?.ok) break
          // A stream whose reply was lost may already have landed: studiod then refuses the repeat as closed, and the
          // status below tells what became of it.
          if (response?.status === 409 && attempt > 0) break
          if (response && (response.status !== 503 || attempt + 1 >= MAX_ATTEMPTS)) throw await responseError(response)
          await sleep(1000 * 2 ** attempt, signal)
        }
        streamed = true
        for (let wait = pollMs, failures = 0; ; wait = Math.min(wait * 2, 5000)) {
          if (signal?.aborted) throw abortError()
          let status: DesktopUploadStatus
          // studiod holds the whole file now; a status read that fails for a moment (a daemon restart, a busy cloud) is
          // read again with the same id instead of giving up on an upload that is still going.
          try { status = await rpc.call<DesktopUploadStatus>('cloud.uploadStatus', { uploadId }) }
          catch (error) {
            if (signal?.aborted || !transient(error) || ++failures >= MAX_ATTEMPTS) throw error
            await sleep(1000 * 2 ** (failures - 1), signal)
            continue
          }
          failures = 0
          if (TERMINAL.has(status.op.state)) settled = true
          if (signal?.aborted) throw abortError()
          onProgress?.(status.local.bytesDone, status.local.bytesTotal)
          if (settled) return settledAsset(status.op)
          await sleep(wait, signal)
        }
      } catch (error) {
        if (uploadId && !settled && (signal?.aborted || !streamed)) await rpc.call('cloud.transferCancel', { id: uploadId }).catch(() => {})
        throw signal?.aborted ? abortError() : error
      }
    },
  }
}
