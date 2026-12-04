import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CLOUD_PART_SIZE } from '@vis/protocol'
import { digestFile, TransferClient, transferRequestId } from './transfer-client'

const opId = 'a'.repeat(64)
const token = 'b'.repeat(64)
const key = 'c'.repeat(43)
const grant = { dataKey: key, dataBase: '/v1/canvas/data/ops/' + opId, partSize: CLOUD_PART_SIZE as 8388608, expiresAt: '2030-01-01T00:00:00Z' }
const op = { opId, kind: 'upload', state: 'open', createdAt: '', expiresAt: '' }
const client = (fetch: typeof globalThis.fetch) => new TransferClient({ base: 'https://example.test', token, fetch, signal: new AbortController().signal })
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'transfer-client-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it('frames the transfer intent identically across devices and separates ambiguous concatenations', () => {
  const hash = 'a'.repeat(64), db = 'b'.repeat(64)
  const expected = createHash('sha256').update(JSON.stringify(['vis-transfer-v1', hash, db, 'ab', 'c'])).digest('base64url')
  expect(transferRequestId(hash, db, 'ab', 'c')).toBe(expected)
  expect(transferRequestId(hash, db, 'a', 'bc')).not.toBe(expected)
})

it('shares one key rotation for concurrent resumes and uses a new grant on the next resume', async () => {
  const http = vi.fn(async () => { await delay(5); return Response.json({ op, grant }) })
  const remote = client(http)
  const [a, b] = await Promise.all([remote.resume(opId), remote.resume(opId)])
  expect(a).toEqual(b)
  expect(http).toHaveBeenCalledTimes(1)
  await remote.resume(opId)
  expect(http).toHaveBeenCalledTimes(2)
})

it('honors Retry-After and preserves structured reasons and parameters', async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '0' } }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'quota_exceeded', message: 'Quota reached', reason: 'cloud.storage_quota', params: { limitBytes: 7 } } }, { status: 409 }))
  await expect(client(http).status(opId)).rejects.toMatchObject({ message: 'Quota reached', details: { cloudCode: 'quota_exceeded', reason: 'cloud.storage_quota', params: { limitBytes: 7 } } })
  expect(http).toHaveBeenCalledTimes(2)
})

it('parses nullable preRestoreFile values in succeeded R4 restore statuses', async () => {
  const restore = { ...op, kind: 'restore', state: 'succeeded' }
  const http = vi.fn<typeof fetch>()
  const remote = client(http)
  for (const preRestoreFile of [null, 'backups/pre-restore.db']) {
    const status = { ...restore, result: { preRestoreFile } }
    http.mockResolvedValueOnce(Response.json(status))
    await expect(remote.status(opId)).resolves.toEqual(status)
  }
  for (const result of [{ preRestoreFile: 123 }, {}]) {
    http.mockResolvedValueOnce(Response.json({ ...restore, result }))
    await expect(remote.status(opId)).rejects.toMatchObject({ code: 'unavailable', message: 'Invalid transfer response' })
  }
})

it('streams four ranges of one file at a time, finishes files in order and maps a non-JSON 413', async () => {
  const paths = [join(dir, 'one'), join(dir, 'two')]
  for (const path of paths) writeFileSync(path, 'x')
  truncateSync(paths[0]!, CLOUD_PART_SIZE * 3 + 2)
  const inventory = await Promise.all(paths.map(async path => ({ path, role: 'blob' as const, ...await digestFile(path) })))
  let active = 0, peak = 0, firstFinished = 0, reject = false
  let release!: () => void
  let gate = new Promise<void>(resolve => { release = resolve })
  const remote = client(async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    if (url.searchParams.has('missing')) {
      expect(headers.get('Authorization')).toBe('Bearer ' + token)
      return Response.json({ files: inventory.map((file, fileNo) => ({ ...file, fileNo, partCount: fileNo ? 1 : 4, missingParts: fileNo ? [0] : [0, 1, 2, 3] })).reverse(), next: null })
    }
    expect(headers.get('Authorization')).toBe(null)
    expect(headers.get('X-Vis-Data-Key')).toBe(key)
    const [fileNo, partNo] = url.pathname.match(/files\/(\d+)\/parts\/(\d+)$/)!.slice(1).map(Number)
    if (fileNo) expect(firstFinished).toBe(4)
    peak = Math.max(peak, ++active)
    if (active === 4) release()
    if (!fileNo) await gate
    const stream = init!.body as unknown as Readable
    const hash = createHash('sha256')
    let size = 0
    for await (const bytes of stream) { hash.update(bytes); size += bytes.length }
    expect(headers.get('X-Vis-Part-Sha256')).toBe(hash.digest('hex'))
    expect(headers.get('Content-Length')).toBe(String(size))
    active--
    if (!fileNo) firstFinished++
    return reject ? new Response('Too large', { status: 413 }) : Response.json({ fileNo, partNo, size, fileComplete: true })
  })
  const signal = new AbortController().signal
  await remote.sendFiles(opId, grant, inventory, () => {}, signal)
  expect(peak).toBe(4)
  reject = true
  gate = new Promise<void>(resolve => { release = resolve })
  await expect(remote.sendFiles(opId, grant, inventory, () => {}, signal)).rejects.toMatchObject({ details: { reason: 'cloud.part_size' } })
})

it.each([200, 206])('resumes an R10 stream and verifies the bytes on HTTP %s', async status => {
  const target = join(dir, 'file')
  const bytes = 'abcdef'
  writeFileSync(target + '.part', bytes.slice(0, 2))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const remote = client(async (input, init) => {
    expect(String(input)).toContain('/blobs/' + sha256)
    const headers = new Headers(init?.headers)
    expect(headers.get('range')).toBe('bytes=2-')
    expect(headers.get('if-range')).toBe('"' + sha256 + '"')
    expect(headers.get('authorization')).toBe(null)
    return new Response(status === 206 ? bytes.slice(2) : bytes, { status, headers: { ETag: '"' + sha256 + '"', 'content-range': 'bytes 2-5/6' } })
  })
  await remote.getFile(opId, key, 'blob', { size: bytes.length, sha256 }, target, new AbortController().signal)
  expect(readFileSync(target, 'utf8')).toBe(bytes)
})

it('redacts escaped credentials in decoded values and property names and contains malformed JSON', async () => {
  const escaped = (value: unknown) => JSON.stringify(value).replaceAll(token, '\\u0062'.repeat(token.length)).replaceAll(key, '\\u0063'.repeat(key.length))
  const echoed = { code: 'invalid_params', reason: 'cloud.hash_mismatch', params: { [token]: key, [key]: token } }
  const http = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(escaped({ op: { ...op, error: echoed }, grant })))
    .mockResolvedValueOnce(new Response(escaped({ error: { ...echoed, message: token + '/' + key } }), { status: 400 }))
    .mockResolvedValueOnce(new Response('invalid ' + token))
  const remote = client(http)
  const started = await remote.resume(opId)
  expect(started.grant!.dataKey).toBe(key)
  expect(JSON.stringify(started.op)).not.toContain(key)
  expect(JSON.stringify(started.op)).not.toContain(token)
  const failure = await remote.status(opId).catch(e => ({ message: e.message, details: e.details }))
  expect(failure).toMatchObject({ message: '[redacted]/[redacted]', details: { params: { '[redacted]': '[redacted]' } } })
  await expect(remote.status(opId)).rejects.toMatchObject({ message: 'Invalid transfer response' })
})

it('requires an explicit null deletion time and matching team before source trash', async () => {
  const http = vi.fn<typeof fetch>()
  const remote = client(http)
  for (const [entry, expected] of [
    [{ id: opId, teamId: 'team' }, false], [{ id: opId, teamId: 'team', deletedAt: 'today' }, false],
    [{ id: opId, teamId: 'other', deletedAt: null }, false], [{ id: opId, teamId: 'team', deletedAt: null }, true],
  ] as const) {
    http.mockResolvedValueOnce(Response.json({ project: entry }))
    expect(await remote.destinationLive(opId, 'team')).toBe(expected)
  }
})

it('returns the fixed cloud error for malformed successful wire responses', async () => {
  const http = () => Promise.resolve(Response.json({}))
  const remote = client(http)
  const signal = new AbortController().signal
  for (const operation of [
    () => remote.status(opId), () => remote.complete(opId), () => remote.cancel(opId), () => remote.resume(opId),
    () => remote.upload({ projectId: opId, name: 'image.png', size: 4, mime: 'image/png', kind: 'image' }, 'request'),
    () => remote.download({ projectId: opId, includeHistory: true }, 'request'),
    () => remote.transfer({ requestId: 'request', db: { sha256: opId, size: 1 }, manifest: '', manifestSha256: opId, teamId: 'team', name: 'Film' }),
    () => remote.sendFiles(opId, grant, [], () => {}, signal),
  ]) {
    await expect(operation()).rejects.toMatchObject({ code: 'unavailable', message: 'Invalid transfer response', details: { reason: 'cloud.request_failed' } })
  }
  const path = join(dir, 'part')
  writeFileSync(path, 'data')
  const invalidReceipt = client(async (input, init) => {
    if (String(input).includes('/parts/')) {
      for await (const _bytes of init!.body as unknown as AsyncIterable<Buffer>) { /* Drain the request. */ }
      return Response.json({})
    }
    return Response.json({ files: [{ role: 'asset', size: 4, fileNo: 0, partCount: 1, missingParts: [0] }], next: null })
  })
  await expect(invalidReceipt.sendFiles(opId, grant, [{ path, size: 4, role: 'asset' }], () => {}, signal)).rejects.toMatchObject({
    code: 'unavailable', message: 'Invalid transfer response', details: { reason: 'cloud.request_failed' },
  })
})
