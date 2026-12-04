import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { RpcError } from './rpc'
import { Sha256 } from './sha256'
import { createDesktopUploadClient, createWebsiteUploadClient, PART_SIZE, uploadIntent } from './upload-client'

// W4 §3.2–§3.4 and §6.4: the website UploadClient (R1 → R2 → R3 → R4, R5 resend, R6 renew, R7 cancel) and the
// Desktop one, which only hands bytes to studiod.

const OP = 'a'.repeat(64)
const KEY = 'k'.repeat(43)
const DATA_BASE = `/v1/canvas/data/ops/${OP}`
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const grant = (expiresAt = '2999-01-01T00:00:00Z') => ({ dataKey: KEY, dataBase: DATA_BASE, partSize: PART_SIZE, expiresAt })
const op = (state: string, extra: object = {}) => ({ opId: OP, kind: 'upload', state, createdAt: '', expiresAt: '', ...extra })
const succeeded = op('succeeded', { result: { assetId: 'asset_1', assetVersionId: 'version_1' } })

type Call = { method: string; url: string; headers: Record<string, string>; body: unknown; credentials: RequestCredentials | undefined }
function server(routes: (call: Call) => Response | undefined) {
  const calls: Call[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { method: init.method ?? 'GET', url: String(input), headers: (init.headers ?? {}) as Record<string, string>, body: init.body, credentials: init.credentials }
    calls.push(call)
    const response = routes(call)
    if (!response) throw new Error(`Unexpected ${call.method} ${call.url}`)
    return response
  })
  return { fetch, calls }
}

function happyRoutes(overrides: (call: Call) => Response | undefined = () => undefined) {
  let polls = 0
  return (call: Call) => overrides(call) ?? (
    call.method === 'POST' && call.url === '/v1/canvas/projects/project_1/uploads' ? Response.json({ op: op('open'), grant: grant() })
    : call.method === 'PUT' && call.url.startsWith(`${DATA_BASE}/files/0/parts/`) ? Response.json({ fileNo: 0, partNo: Number(call.url.split('/').at(-1)), size: 1, fileComplete: false })
    : call.method === 'POST' && call.url === `/v1/canvas/ops/${OP}/complete` ? Response.json(op('queued'))
    : call.method === 'GET' && call.url === `/v1/canvas/ops/${OP}` ? Response.json(++polls < 2 ? op('running') : succeeded)
    : call.method === 'POST' && call.url === `/v1/canvas/ops/${OP}/cancel` ? Response.json(op('cancelled'))
    : call.method === 'POST' && call.url === `/v1/canvas/ops/${OP}/resume` ? Response.json({ op: op('open'), grant: grant() })
    : call.method === 'GET' && call.url.startsWith(`/v1/canvas/ops/${OP}/files?missing=1`) ? Response.json({ files: [{ fileNo: 0, role: 'asset', size: 10, partCount: 1, missingParts: [0] }], next: null })
    : undefined)
}

const bytes = (size: number) => Uint8Array.from({ length: size }, (_, index) => (index * 31 + 7) % 251)
const sleep = vi.fn(async () => {})
const client = (fetch: typeof globalThis.fetch, onUsageChanged = vi.fn()) =>
  createWebsiteUploadClient('project_1', { fetch, sleep, onUsageChanged, requestId: () => 'request_1', pollMs: 1 })

describe('uploadIntent', () => {
  it('classifies like R1 and refuses before reserving anything', () => {
    expect(uploadIntent({ name: 'Shot.PNG', size: 10, type: 'image/png' })).toEqual({ name: 'Shot.PNG', kind: 'image', mime: 'image/png', size: 10 })
    expect(() => uploadIntent({ name: 'notes.exe', size: 10, type: '' })).toThrow(expect.objectContaining({ data: expect.objectContaining({ reason: 'cloud.media_invalid' }) }))
    expect(() => uploadIntent({ name: 'big.png', size: 50 * 2 ** 20 + 1, type: '' })).toThrow(expect.objectContaining({ data: expect.objectContaining({ reason: 'cloud.file_too_large', params: { kind: 'image', limit: 50 * 2 ** 20 } }) }))
  })
})

describe('Sha256', () => {
  it('matches node:crypto across block and chunk boundaries', () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 70_001]) {
      const data = bytes(size)
      const hash = new Sha256()
      for (let offset = 0; offset < size; offset += 37) hash.update(data.subarray(offset, offset + 37))
      expect(hash.hex()).toBe(sha(data))
    }
  })
})

describe('createWebsiteUploadClient', () => {
  it('runs R1 → R2 in 8 MiB parts → R3 → R4 with the cookie session and the key only in a header', async () => {
    const data = bytes(PART_SIZE + 5)
    const { fetch, calls } = server(happyRoutes())
    const onUsageChanged = vi.fn()
    const progress = vi.fn()
    const result = await client(fetch, onUsageChanged).upload(new File([data], 'clip.mp4', { type: 'video/mp4' }), { onProgress: progress })
    expect(result).toEqual({ assetId: 'asset_1', assetVersionId: 'version_1' })
    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([
      'POST /v1/canvas/projects/project_1/uploads',
      `PUT ${DATA_BASE}/files/0/parts/0`,
      `PUT ${DATA_BASE}/files/0/parts/1`,
      `POST /v1/canvas/ops/${OP}/complete`,
      `GET /v1/canvas/ops/${OP}`,
      `GET /v1/canvas/ops/${OP}`,
    ])
    expect(calls.every(call => call.credentials === 'same-origin')).toBe(true)
    expect(calls.every(call => !call.url.includes(KEY))).toBe(true)
    expect(JSON.parse(calls[0]!.body as string)).toEqual({ requestId: 'request_1', name: 'clip.mp4', kind: 'video', mime: 'video/mp4', size: PART_SIZE + 5 })
    const [first, second] = [calls[1]!, calls[2]!]
    expect((first.body as Uint8Array).byteLength).toBe(PART_SIZE)
    expect((second.body as Uint8Array).byteLength).toBe(5)
    expect(first.headers).toEqual({ 'X-Vis-Data-Key': KEY, 'X-Vis-Part-Sha256': sha(data.subarray(0, PART_SIZE)), 'Content-Type': 'application/octet-stream' })
    expect(second.headers['X-Vis-Part-Sha256']).toBe(sha(data.subarray(PART_SIZE)))
    expect(JSON.parse(calls[3]!.body as string)).toEqual({ sha256: sha(data) })
    expect(progress).toHaveBeenLastCalledWith(PART_SIZE + 5, PART_SIZE + 5)
    expect(onUsageChanged).toHaveBeenCalledTimes(1)
  })

  it('maps an edge 413 on a part to cloud.part_size and cancels the reservation', async () => {
    const { fetch, calls } = server(happyRoutes(call => call.method === 'PUT' ? new Response('<html>too large</html>', { status: 413 }) : undefined))
    const onUsageChanged = vi.fn()
    const error = await client(fetch, onUsageChanged).upload(new File([bytes(10)], 'a.png')).catch(error => error)
    expect(error).toBeInstanceOf(RpcError)
    expect(error.data).toEqual({ code: 'content_too_large', reason: 'cloud.part_size', params: { expected: PART_SIZE } })
    expect(calls.at(-1)).toMatchObject({ method: 'POST', url: `/v1/canvas/ops/${OP}/cancel` })
    expect(onUsageChanged).toHaveBeenCalledTimes(1)
  })

  it('waits as long as Retry-After asks on a busy host, then continues', async () => {
    let busy = true
    const { fetch } = server(happyRoutes(call => call.method === 'PUT' && busy ? (busy = false, Response.json({ error: { code: 'busy', message: 'busy', reason: 'cloud.capacity' } }, { status: 503, headers: { 'Retry-After': '7' } })) : undefined))
    sleep.mockClear()
    await expect(client(fetch).upload(new File([bytes(10)], 'a.png'))).resolves.toEqual({ assetId: 'asset_1', assetVersionId: 'version_1' })
    expect(sleep).toHaveBeenCalledWith(7000, undefined)
  })

  it('keeps the host error envelope whole', async () => {
    const envelope = { error: { code: 'quota_exceeded', message: 'over', reason: 'cloud.storage_quota', params: { usedBytes: 10, limitBytes: 10, neededBytes: 5 } } }
    const { fetch, calls } = server(() => Response.json(envelope, { status: 409 }))
    const error = await client(fetch).upload(new File([bytes(5)], 'a.png')).catch(error => error)
    expect(error).toMatchObject({ code: 'quota_exceeded', message: 'over', data: { code: 'quota_exceeded', reason: 'cloud.storage_quota', params: envelope.error.params } })
    expect(calls).toHaveLength(1)
  })

  it('falls back to the generic reason for a body that is not an envelope', async () => {
    const { fetch } = server(() => new Response('oops', { status: 500 }))
    const error = await client(fetch).upload(new File([bytes(5)], 'a.png')).catch(error => error)
    expect(error.data).toEqual({ code: 'http_500', reason: 'cloud.request_failed' })
  })

  it('resends exactly the parts the host is missing, once', async () => {
    let completes = 0
    const { fetch, calls } = server(happyRoutes(call => {
      if (call.url.endsWith('/complete') && completes++ === 0) return Response.json({ error: { code: 'op_conflict', message: 'missing', reason: 'cloud.parts_missing', params: { fileNo: 0, count: 1 } } }, { status: 409 })
      if (call.url.includes('/files?missing=1')) return Response.json({ files: [{ fileNo: 0, role: 'asset', size: 10, partCount: 1, missingParts: [0] }], next: null })
      return undefined
    }))
    await client(fetch).upload(new File([bytes(10)], 'a.png'))
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(2)
    expect(calls.filter(call => call.url.endsWith('/complete'))).toHaveLength(2)
  })

  it('renews an expiring data key through R6 before sending', async () => {
    const { fetch, calls } = server(happyRoutes(call => {
      if (call.url.endsWith('/uploads')) return Response.json({ op: op('open'), grant: grant('2000-01-01T00:00:00Z') })
      if (call.url.endsWith('/resume')) return Response.json({ op: op('open'), grant: { ...grant(), dataKey: 'n'.repeat(43) } })
      return undefined
    }))
    await client(fetch).upload(new File([bytes(10)], 'a.png'))
    expect(calls.find(call => call.method === 'PUT')!.headers['X-Vis-Data-Key']).toBe('n'.repeat(43))
  })

  it('refuses a grant whose data base is not this op on this origin', async () => {
    const { fetch, calls } = server(() => Response.json({ op: op('open'), grant: { ...grant(), dataBase: 'https://elsewhere.example/v1/canvas/data/ops/x' } }))
    await expect(client(fetch).upload(new File([bytes(5)], 'a.png'))).rejects.toThrow('Invalid upload grant')
    expect(calls.some(call => call.method === 'PUT')).toBe(false)
  })

  it('stops at the part in flight when it is abandoned, returns no asset and reports the released reservation', async () => {
    const abort = new AbortController()
    let release!: () => void
    const { fetch, calls } = server(happyRoutes(call => {
      if (call.method !== 'PUT') return undefined
      // Access ends while the host still holds the first part's reply.
      abort.abort()
      return new Promise<Response>(resolve => { release = () => resolve(Response.json({ fileNo: 0, partNo: 0, size: 1, fileComplete: false })) }) as unknown as Response
    }))
    const onUsageChanged = vi.fn()
    const upload = client(fetch, onUsageChanged).upload(new File([bytes(PART_SIZE + 1)], 'a.png'), { signal: abort.signal }).catch(error => error)
    await vi.waitFor(() => expect(release).toBeDefined())
    release()
    expect(await upload).toMatchObject({ name: 'AbortError' })
    expect(calls.map(call => call.method === 'PUT' ? 'PUT' : call.url.split('/').at(-1))).toEqual(['uploads', 'PUT', 'cancel'])
    // A live downgrade leaves the page open, so its team meter must drop the reservation (the host stays silent once
    // access has ended).
    expect(onUsageChanged).toHaveBeenCalledTimes(1)
  })

  it('recovers a reopened op on the same op: fresh key, missing parts, another R3', async () => {
    let polls = 0
    const { fetch, calls } = server(happyRoutes(call => {
      if (call.method === 'GET' && call.url === `/v1/canvas/ops/${OP}`) {
        return Response.json(++polls === 1 ? op('open', { error: { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } } }) : succeeded)
      }
      return undefined
    }))
    await expect(client(fetch).upload(new File([bytes(10)], 'a.png'))).resolves.toEqual({ assetId: 'asset_1', assetVersionId: 'version_1' })
    expect(calls.map(call => `${call.method} ${call.url.replace(DATA_BASE, 'DATA').replace(`/v1/canvas/ops/${OP}`, 'OP')}`)).toEqual([
      'POST /v1/canvas/projects/project_1/uploads', 'PUT DATA/files/0/parts/0', 'POST OP/complete', 'GET OP',
      'POST OP/resume', 'GET OP/files?missing=1&after=-1&limit=1000', 'PUT DATA/files/0/parts/0', 'POST OP/complete', 'GET OP',
    ])
  })

  it('gives up on the third hash mismatch and cancels the reservation', async () => {
    const { fetch, calls } = server(happyRoutes(call => call.method === 'GET' && call.url === `/v1/canvas/ops/${OP}`
      ? Response.json(op('open', { error: { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } } })) : undefined))
    const error = await client(fetch).upload(new File([bytes(10)], 'a.png')).catch(error => error)
    expect(error.data).toEqual({ code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } })
    expect(calls.filter(call => call.url.endsWith('/complete'))).toHaveLength(3)
    expect(calls.filter(call => call.url.endsWith('/resume'))).toHaveLength(2)
    expect(calls.at(-1)!.url).toBe(`/v1/canvas/ops/${OP}/cancel`)
  })

  it('resends a part the host received damaged instead of cancelling', async () => {
    let puts = 0
    const { fetch, calls } = server(happyRoutes(call => call.method === 'PUT' && puts++ === 0
      ? Response.json({ error: { code: 'invalid_params', message: 'hash', reason: 'cloud.hash_mismatch', params: { fileNo: 0, partNo: 0 } } }, { status: 400 }) : undefined))
    await expect(client(fetch).upload(new File([bytes(10)], 'a.png'))).resolves.toMatchObject({ assetVersionId: 'version_1' })
    expect(calls.filter(call => call.method === 'PUT')).toHaveLength(2)
    expect(calls.some(call => call.url.endsWith('/cancel'))).toBe(false)
  })

  it('recovers a replayed queued start that assembly reopens, hashing the file it never sent', async () => {
    const data = bytes(10)
    let polls = 0
    const { fetch, calls } = server(happyRoutes(call =>
      call.method === 'POST' && call.url === '/v1/canvas/projects/project_1/uploads' ? Response.json({ op: op('queued') })
      : call.method === 'GET' && call.url === `/v1/canvas/ops/${OP}` && polls++ === 0
        ? Response.json(op('open', { error: { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } } }))
        : undefined))
    await expect(client(fetch).upload(new File([data], 'a.png'))).resolves.toMatchObject({ assetVersionId: 'version_1' })
    expect(calls.map(call => call.method === 'PUT' ? 'PUT' : `${call.method} ${call.url.split('?')[0]!.split('/').at(-1)}`)).toEqual([
      'POST uploads', `GET ${OP}`, 'POST resume', 'GET files', 'PUT', 'POST complete', `GET ${OP}`, `GET ${OP}`,
    ])
    expect(calls.find(call => call.url.endsWith('/complete'))!.body).toBe(JSON.stringify({ sha256: sha(data) }))
    expect(calls.some(call => call.url.endsWith('/cancel'))).toBe(false)
  })

  it('counts mismatches per part, so one damaged send of each of three parts still finishes', async () => {
    const data = bytes(2 * PART_SIZE + 3)
    const damaged = new Set<string>()
    const { fetch, calls } = server(happyRoutes(call => {
      if (call.method !== 'PUT' || damaged.has(call.url)) return undefined
      damaged.add(call.url)
      return Response.json({ error: { code: 'invalid_params', message: 'hash', reason: 'cloud.hash_mismatch', params: { fileNo: 0 } } }, { status: 400 })
    }))
    await expect(client(fetch).upload(new File([data], 'a.png'))).resolves.toMatchObject({ assetVersionId: 'version_1' })
    const puts = calls.filter(call => call.method === 'PUT')
    expect(puts).toHaveLength(6)
    // Every resend carries the digest of the bytes it sends.
    expect(puts[1]!.headers['X-Vis-Part-Sha256']).toBe(sha(data.subarray(0, PART_SIZE)))
    expect(puts[5]!.headers['X-Vis-Part-Sha256']).toBe(sha(data.subarray(2 * PART_SIZE)))
    expect(calls.some(call => call.url.endsWith('/cancel'))).toBe(false)
  })

  it('reports a failed op with its stored reason', async () => {
    const { fetch } = server(happyRoutes(call => call.method === 'GET' ? Response.json(op('failed', { error: { code: 'invalid_params', reason: 'cloud.media_invalid', params: { check: 'decode' } } })) : undefined))
    const onUsageChanged = vi.fn()
    const error = await client(fetch, onUsageChanged).upload(new File([bytes(5)], 'a.png')).catch(error => error)
    expect(error.data).toEqual({ code: 'invalid_params', reason: 'cloud.media_invalid', params: { check: 'decode' } })
    expect(onUsageChanged).toHaveBeenCalledTimes(1)
  })
})

describe('createDesktopUploadClient', () => {
  const origin = 'http://127.0.0.1:4100'
  const UPLOAD = '0f0e0d0c-0b0a-4908-8706-050403020100'
  const started = { uploadId: UPLOAD, localUrl: `/cloud-uploads/${UPLOAD}` }
  const desktop = (call: (method: string, params?: any) => Promise<any>, fetch: typeof globalThis.fetch, ids = ['action_1', 'action_2']) =>
    createDesktopUploadClient({ call }, 'project_1', { token: 'local-token', fetch, sleep, pollMs: 1, origin, clientActionId: () => ids.shift()! })

  it('starts through studiod, streams to the local host with its token and follows the status', async () => {
    const statuses = [{ op: op('running'), local: { bytesDone: 5, bytesTotal: 5 } }, { op: succeeded, local: { bytesDone: 5, bytesTotal: 5 } }]
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => method === 'cloud.uploadStart' ? started : statuses.shift())
    const { fetch, calls } = server(() => new Response(null, { status: 204 }))
    const result = await desktop(call, fetch).upload(new File([bytes(5)], 'a.png', { type: 'image/png' }))
    expect(result).toEqual({ assetId: 'asset_1', assetVersionId: 'version_1' })
    expect(call.mock.calls[0]).toEqual(['cloud.uploadStart', { clientActionId: 'action_1', projectId: 'project_1', name: 'a.png', kind: 'image', mime: 'image/png', size: 5 }])
    expect(call.mock.calls.slice(1).every(([method, params]) => method === 'cloud.uploadStatus' && JSON.stringify(params) === JSON.stringify({ uploadId: UPLOAD }))).toBe(true)
    expect(calls).toEqual([expect.objectContaining({ method: 'POST', url: `${origin}/cloud-uploads/${UPLOAD}?t=local-token` })])
  })

  it('keeps one clientActionId across retries of the same upload and mints a new one for the next file', async () => {
    let starts = 0
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => {
      if (method === 'cloud.uploadStart' && starts++ === 0) throw new RpcError('unavailable', 'studiod restarting', { code: 'unavailable' })
      return method === 'cloud.uploadStart' ? started : { op: succeeded, local: { bytesDone: 5, bytesTotal: 5 } }
    })
    let streams = 0
    const { fetch } = server(() => streams++ === 0 ? Response.json({ error: { code: 'unavailable', message: 'busy', reason: 'cloud.request_failed' } }, { status: 503 }) : new Response(null, { status: 204 }))
    const client = desktop(call, fetch)
    await client.upload(new File([bytes(5)], 'a.png'))
    await client.upload(new File([bytes(5)], 'b.png'))
    const ids = call.mock.calls.filter(([method]) => method === 'cloud.uploadStart').map(([, params]) => (params as { clientActionId: string }).clientActionId)
    expect(ids).toEqual(['action_1', 'action_1', 'action_2'])
    expect(streams).toBe(3)
  })

  it('follows the status when a repeated stream finds the upload already received', async () => {
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => method === 'cloud.uploadStart' ? started : { op: succeeded, local: { bytesDone: 5, bytesTotal: 5 } })
    let streams = 0
    const fetch = vi.fn(async () => {
      if (streams++ === 0) throw new TypeError('Failed to fetch')
      return Response.json({ error: { code: 'invalid_transition', message: 'Upload is closed', reason: 'cloud.request_failed' } }, { status: 409 })
    }) as unknown as typeof globalThis.fetch
    await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'))).resolves.toMatchObject({ assetVersionId: 'version_1' })
    expect(call).not.toHaveBeenCalledWith('cloud.transferCancel', expect.anything())
  })

  it('aborts the stream and cancels the studiod record when the author abandons the upload', async () => {
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => method === 'cloud.uploadStart' ? started : { id: UPLOAD, locallyCancelled: true })
    const controller = new AbortController()
    let streamSignal: AbortSignal | undefined
    const fetch = vi.fn((_input: RequestInfo | URL, init: RequestInit = {}) => new Promise<Response>((_resolve, reject) => {
      streamSignal = init.signal ?? undefined
      streamSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      queueMicrotask(() => controller.abort())
    })) as unknown as typeof globalThis.fetch
    const error = await desktop(call, fetch).upload(new File([bytes(5)], 'a.png'), { signal: controller.signal }).catch(error => error)
    expect(error).toMatchObject({ name: 'AbortError' })
    expect(streamSignal?.aborted).toBe(true)
    expect(call).toHaveBeenLastCalledWith('cloud.transferCancel', { id: UPLOAD })
  })

  it('cancels a start that replies after the author already left', async () => {
    const controller = new AbortController()
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => {
      if (method === 'cloud.uploadStart') { controller.abort(); return started }
      return { id: UPLOAD, locallyCancelled: true }
    })
    const { fetch } = server(() => new Response(null, { status: 204 }))
    await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
    expect(call).toHaveBeenLastCalledWith('cloud.transferCancel', { id: UPLOAD })
  })

  it('releases the record when studiod refuses the bytes, and keeps the host envelope', async () => {
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => method === 'cloud.uploadStart' ? started : { id: UPLOAD, locallyCancelled: true })
    const { fetch } = server(() => Response.json({ error: { code: 'invalid_params', message: 'Upload size mismatch', reason: 'cloud.part_size', params: { expected: 5 } } }, { status: 400 }))
    const error = await desktop(call, fetch).upload(new File([bytes(5)], 'a.png')).catch(error => error)
    expect(error.data).toEqual({ code: 'invalid_params', reason: 'cloud.part_size', params: { expected: 5 } })
    expect(call).toHaveBeenLastCalledWith('cloud.transferCancel', { id: UPLOAD })
  })

  it('never sends bytes to another origin or another path', async () => {
    for (const localUrl of ['https://elsewhere.example/upload', '/upload?space=x', `/cloud-uploads/${UPLOAD}?t=other`]) {
      const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => method === 'cloud.uploadStart' ? { uploadId: UPLOAD, localUrl } : {})
      const { fetch } = server(() => new Response(null, { status: 204 }))
      await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'))).rejects.toThrow('Invalid upload target')
      expect(fetch).not.toHaveBeenCalled()
    }
  })

  it('never sends bytes for an id that is not a canonical upload id, or to a path naming another upload', async () => {
    const OTHER = '1f0e0d0c-0b0a-4908-8706-050403020100'
    for (const reply of [
      { uploadId: OTHER, localUrl: `/cloud-uploads/${UPLOAD}` },
      { uploadId: '0f0e0d0c0b0a49088706050403020100----', localUrl: '/cloud-uploads/0f0e0d0c0b0a49088706050403020100----' },
      { uploadId: UPLOAD.toUpperCase(), localUrl: `/cloud-uploads/${UPLOAD.toUpperCase()}` },
      { uploadId: UPLOAD, localUrl: `${origin}/cloud-uploads/${UPLOAD}` },
      // Protocol LocalId's version (1-8) and variant (8-b) digits.
      ...['0f0e0d0c-0b0a-0908-8706-050403020100', '0f0e0d0c-0b0a-9908-8706-050403020100', '0f0e0d0c-0b0a-4908-7706-050403020100', '0f0e0d0c-0b0a-4908-c706-050403020100']
        .map(id => ({ uploadId: id, localUrl: `/cloud-uploads/${id}` })),
    ]) {
      const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => method === 'cloud.uploadStart' ? reply : {})
      const { fetch } = server(() => new Response(null, { status: 204 }))
      await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'))).rejects.toThrow('Invalid upload target')
      expect(fetch).not.toHaveBeenCalled()
    }
  })

  it('streams to every id protocol LocalId accepts: versions 1-8 with variants 8-b, nil and max', async () => {
    for (const id of ['0f0e0d0c-0b0a-1908-8706-050403020100', '0f0e0d0c-0b0a-7908-b706-050403020100', '0f0e0d0c-0b0a-8908-9706-050403020100',
      '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff']) {
      const call = vi.fn(async (method: string, _params?: unknown): Promise<any> =>
        method === 'cloud.uploadStart' ? { uploadId: id, localUrl: `/cloud-uploads/${id}` } : { op: succeeded, local: { bytesDone: 5, bytesTotal: 5 } })
      const { fetch, calls } = server(() => new Response(null, { status: 204 }))
      await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'))).resolves.toEqual({ assetId: 'asset_1', assetVersionId: 'version_1' })
      expect(calls).toEqual([expect.objectContaining({ url: `${origin}/cloud-uploads/${id}?t=local-token` })])
    }
  })

  it('cancels the record studiod named in a failed start when the author leaves during the retry', async () => {
    const controller = new AbortController()
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => {
      if (method === 'cloud.uploadStart') {
        queueMicrotask(() => controller.abort())
        throw new RpcError('unavailable', 'Cloud unreachable', { code: 'unavailable', reason: 'cloud.request_failed', transferId: UPLOAD })
      }
      return { id: UPLOAD, locallyCancelled: true }
    })
    const { fetch } = server(() => new Response(null, { status: 204 }))
    await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'), { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).not.toHaveBeenCalled()
    expect(call).toHaveBeenLastCalledWith('cloud.transferCancel', { id: UPLOAD })
  })

  it('reads the status again after a passing failure, keeping the staged upload', async () => {
    let reads = 0
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => {
      if (method === 'cloud.uploadStart') return started
      if (reads++ === 0) throw new RpcError('unavailable', 'studiod restarting', { code: 'unavailable' })
      return { op: succeeded, local: { bytesDone: 5, bytesTotal: 5 } }
    })
    const { fetch } = server(() => new Response(null, { status: 204 }))
    await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'))).resolves.toMatchObject({ assetVersionId: 'version_1' })
    expect(call.mock.calls.filter(([method]) => method === 'cloud.uploadStatus')).toHaveLength(2)
    expect(call).not.toHaveBeenCalledWith('cloud.transferCancel', expect.anything())
  })

  it('gives up on a status read that keeps failing without cancelling the upload studiod already holds', async () => {
    const call = vi.fn(async (method: string, _params?: unknown): Promise<any> => {
      if (method === 'cloud.uploadStart') return started
      throw new RpcError('unavailable', 'studiod restarting', { code: 'unavailable' })
    })
    const { fetch } = server(() => new Response(null, { status: 204 }))
    await expect(desktop(call, fetch).upload(new File([bytes(5)], 'a.png'))).rejects.toMatchObject({ code: 'unavailable' })
    expect(call.mock.calls.filter(([method]) => method === 'cloud.uploadStatus')).toHaveLength(5)
    expect(call).not.toHaveBeenCalledWith('cloud.transferCancel', expect.anything())
  })

  it('passes an older daemon’s missing method through for the workspace to explain', async () => {
    const call = vi.fn(async (_method: string, _params?: unknown): Promise<any> => { throw new RpcError('method_not_found', 'Unknown method cloud.uploadStart') })
    await expect(desktop(call, vi.fn() as unknown as typeof globalThis.fetch).upload(new File([bytes(5)], 'a.png'))).rejects.toMatchObject({ code: 'method_not_found' })
    expect(call).toHaveBeenCalledTimes(1)
  })
})

describe('website whole-file digest', () => {
  it('stops hashing between parts once the upload is abandoned', async () => {
    const controller = new AbortController()
    const file = new File([bytes(3 * PART_SIZE)], 'a.png')
    let reads = 0
    const slice = file.slice.bind(file)
    file.slice = ((...args: Parameters<File['slice']>) => {
      reads++
      // The replayed start never sent anything here, so completing reads the file; abandon it after the first part.
      if (reads === 1) controller.abort()
      return slice(...args)
    }) as File['slice']
    const { fetch, calls } = server(happyRoutes(call =>
      call.method === 'POST' && call.url === '/v1/canvas/projects/project_1/uploads' ? Response.json({ op: op('queued') })
      : call.method === 'GET' && call.url === `/v1/canvas/ops/${OP}` ? Response.json(op('open', { error: { code: 'invalid_params', reason: 'cloud.parts_missing', params: { fileNo: 0, count: 0 } } }))
      : call.method === 'GET' && call.url.startsWith(`/v1/canvas/ops/${OP}/files?missing=1`) ? Response.json({ files: [{ fileNo: 0, role: 'asset', size: 1, partCount: 3, missingParts: [] }], next: null })
      : undefined))
    await expect(client(fetch).upload(file, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(reads).toBe(1)
    expect(calls.some(call => call.url.endsWith('/complete'))).toBe(false)
  })
})
