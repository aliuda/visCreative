import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createWebHost, type WebHost } from './server'

// W4 §6.2: the web host's same-origin POST /cloud-uploads/{uploadId} streams the body to studiod's sibling upload
// endpoint (socketPath + '.uploads', a Unix socket or a Windows named pipe) with the UI credential attached. The fake
// below answers the way studiod's cloud-upload-server does: bearer check, 204 on success, a closing error envelope.

const STUDIOD_TOKEN = 'ui-secret'
const UPLOAD = '0f0e0d0c-0b0a-4908-8706-050403020100'

type Received = { path: string; headers: IncomingMessage['headers']; bytes: number; body: Buffer; aborted: boolean }
let dir: string
let socketPath: string
let host: WebHost
let upstream: Server | undefined
let received: Received[]
let reply: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void
let onChunk: ((received: Received) => void) | undefined

function envelope(res: ServerResponse, status: number, error: object) {
  res.shouldKeepAlive = false
  res.writeHead(status, { 'Connection': 'close', 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error }))
}

async function listenUploads() {
  const server = createServer((req, res) => {
    const entry: Received = { path: req.url ?? '', headers: req.headers, bytes: 0, body: Buffer.alloc(0), aborted: false }
    received.push(entry)
    if (req.headers.authorization !== `Bearer ${STUDIOD_TOKEN}`) return envelope(res, 403, { code: 'forbidden', message: 'Invalid local credential', reason: 'cloud.access_ended' })
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => { entry.bytes += chunk.length; chunks.push(chunk); onChunk?.(entry) })
    req.on('close', () => { if (!req.complete) entry.aborted = true })
    req.on('end', () => { entry.body = Buffer.concat(chunks); reply(req, res, entry.body) })
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socketPath + '.uploads', resolve))
  return server
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-web-uploads-'))
  socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\vis-web-upload-test-${randomUUID()}` : join(dir, 'run', 'studiod.sock')
  mkdirSync(join(dir, 'run'))
  mkdirSync(join(dir, 'client'))
  writeFileSync(join(dir, 'client', 'index.html'), '<!doctype html><title>vis</title>')
  writeFileSync(join(dir, 'run', 'studiod.token'), STUDIOD_TOKEN)
  received = []
  onChunk = undefined
  reply = (_req, res) => { res.writeHead(204); res.end() }
  upstream = await listenUploads()
  host = await createWebHost({ socketPath, tokenPath: join(dir, 'run', 'studiod.token'), staticDir: join(dir, 'client') })
})
afterEach(async () => {
  await host.close()
  if (upstream) await new Promise(resolve => upstream!.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

const origin = () => `http://127.0.0.1:${host.port}`
const path = (query = `t=${host.token}`) => `/cloud-uploads/${UPLOAD}${query ? `?${query}` : ''}`
type Res = { status: number; headers: IncomingMessage['headers']; body: string }

/** One POST; chunks are written one at a time, and without a length the body goes chunked. */
function post(target: string, options: { headers?: Record<string, string>; chunks?: Buffer[]; method?: string; between?(index: number): Promise<void> } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: host.port, path: target, method: options.method ?? 'POST', headers: { host: `127.0.0.1:${host.port}`, origin: origin(), ...options.headers } }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.on('error', reject)
    void (async () => {
      for (const [index, chunk] of (options.chunks ?? []).entries()) {
        req.write(chunk)
        await options.between?.(index)
      }
      req.end()
    })()
  })
}
const until = async (check: () => boolean) => { for (let i = 0; i < 500 && !check(); i++) await new Promise(r => setTimeout(r, 10)) ; expect(check()).toBe(true) }

describe('POST /cloud-uploads/{uploadId}', () => {
  it('streams a known-length body to studiod with the UI credential and answers 204 with no body', async () => {
    const body = Buffer.from('pixels for the cloud')
    const res = await post(path(), { headers: { 'Content-Length': String(body.length) }, chunks: [body] })
    expect(res).toMatchObject({ status: 204, body: '' })
    expect(received).toHaveLength(1)
    // studiod sees its own path and credential; the renderer's token stays at the web host.
    expect(received[0]).toMatchObject({ path: `/cloud-uploads/${UPLOAD}`, bytes: body.length })
    expect(received[0]!.headers).toMatchObject({ 'authorization': `Bearer ${STUDIOD_TOKEN}`, 'content-length': String(body.length) })
    expect(received[0]!.body.equals(body)).toBe(true)
    expect(JSON.stringify(received[0]!.headers)).not.toContain(host.token)
  })

  it('streams a chunked body as it arrives instead of buffering it', async () => {
    const first = Buffer.alloc(256 * 1024, 1)
    const rest = Buffer.alloc(3 * 1024 * 1024, 2)
    const res = await post(path(), {
      chunks: [first, rest],
      // The first chunk must reach studiod while the browser is still sending the rest.
      between: async index => { if (index === 0) await until(() => (received[0]?.bytes ?? 0) >= first.length) },
    })
    expect(res.status).toBe(204)
    expect(received[0]!.headers['content-length']).toBeUndefined()
    expect(received[0]!.headers['transfer-encoding']).toBe('chunked')
    expect(received[0]!.bytes).toBe(first.length + rest.length)
  })

  it('refuses a missing token, a foreign or missing Origin, another method and a wrong Host before contacting studiod', async () => {
    const body = { headers: { 'Content-Length': '1' }, chunks: [Buffer.from('x')] }
    const refused = [
      await post(path(''), body),
      await post(path('t=wrong'), body),
      await post(path(), { ...body, headers: { ...body.headers, origin: 'http://evil.example' } }),
      await new Promise<Res>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: host.port, path: path(), method: 'POST', headers: { host: `127.0.0.1:${host.port}`, 'Content-Length': '1' } }, res => {
          let text = ''
          res.on('data', c => { text += c })
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }))
        })
        req.on('error', reject)
        req.end('x')
      }),
    ]
    for (const res of refused) {
      expect(res.status).toBe(403)
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'forbidden', reason: 'cloud.request_failed' } })
    }
    expect((await post(path(), { method: 'PUT', ...body })).status).toBe(405)
    expect((await post(path(), { ...body, headers: { ...body.headers, host: 'evil.example' } })).status).toBe(403)
    // Only a canonical lowercase UUID (protocol LocalId) is forwarded, never another 36-character string:
    // version 0 or 9, or a variant digit outside 8-b, is refused like any other malformed id.
    for (const id of ['not-an-upload', '0f0e0d0c0b0a49088706050403020100----', UPLOAD.toUpperCase(), '0f0e0d0c-0b0a-4908-8706-05040302010g', `${UPLOAD}0`,
      '0f0e0d0c-0b0a-0908-8706-050403020100', '0f0e0d0c-0b0a-9908-8706-050403020100', '0f0e0d0c-0b0a-4908-7706-050403020100', '0f0e0d0c-0b0a-4908-c706-050403020100']) {
      expect((await post(`/cloud-uploads/${id}?t=${host.token}`, body)).status, id).not.toBe(204)
    }
    expect(received).toEqual([])
  })

  it('forwards every id protocol LocalId accepts: versions 1-8 with variants 8-b, nil and max', async () => {
    const ids = ['0f0e0d0c-0b0a-1908-8706-050403020100', '0f0e0d0c-0b0a-7908-b706-050403020100', '0f0e0d0c-0b0a-8908-9706-050403020100',
      '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff']
    for (const id of ids) {
      expect((await post(`/cloud-uploads/${id}?t=${host.token}`, { headers: { 'Content-Length': '1' }, chunks: [Buffer.from('x')] })).status, id).toBe(204)
    }
    expect(received.map(r => r.path)).toEqual(ids.map(id => `/cloud-uploads/${id}`))
  })

  it('passes studiod’s status and error envelope through unchanged', async () => {
    reply = (_req, res) => envelope(res, 400, { code: 'invalid_params', message: 'Upload size mismatch', reason: 'cloud.part_size', params: { expected: 7 } })
    const res = await post(path(), { headers: { 'Content-Length': '3' }, chunks: [Buffer.from('abc')] })
    expect(res.status).toBe(400)
    expect(JSON.parse(res.body)).toEqual({ error: { code: 'invalid_params', message: 'Upload size mismatch', reason: 'cloud.part_size', params: { expected: 7 } } })
    reply = (_req, res) => envelope(res, 409, { code: 'invalid_transition', message: 'Upload is closed', reason: 'cloud.request_failed' })
    expect(await post(path(), { headers: { 'Content-Length': '3' }, chunks: [Buffer.from('abc')] })).toMatchObject({ status: 409 })
  })

  it('replaces a body that is not an envelope with the generic one, keeping the status', async () => {
    reply = (_req, res) => { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end('boom') }
    const res = await post(path(), { headers: { 'Content-Length': '1' }, chunks: [Buffer.from('x')] })
    expect(res.status).toBe(500)
    expect(JSON.parse(res.body)).toEqual({ error: { code: 'unavailable', message: 'Upload interrupted', reason: 'cloud.request_failed' } })
  })

  it('treats any success from studiod as a received upload', async () => {
    reply = (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}') }
    expect(await post(path(), { headers: { 'Content-Length': '1' }, chunks: [Buffer.from('x')] })).toMatchObject({ status: 204, body: '' })
  })

  it('gives up with 503 on a studiod that takes the bytes and never answers', async () => {
    await host.close()
    host = await createWebHost({ socketPath, tokenPath: join(dir, 'run', 'studiod.token'), staticDir: join(dir, 'client'), cloudUploadIdleMs: 200 })
    reply = () => {}
    const res = await post(path(), { headers: { 'Content-Length': '1' }, chunks: [Buffer.from('x')] })
    expect(res.status).toBe(503)
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'unavailable', reason: 'cloud.request_failed' } })
    expect(received[0]!.bytes).toBe(1)
  })

  it('answers 503 with the envelope when studiod’s upload endpoint is not listening', async () => {
    await new Promise(resolve => upstream!.close(resolve))
    upstream = undefined
    const res = await post(path(), { headers: { 'Content-Length': '1' }, chunks: [Buffer.from('x')] })
    expect(res.status).toBe(503)
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'unavailable', reason: 'cloud.request_failed' } })
  })

  it('aborts the upstream stream when the browser goes away mid-upload', async () => {
    const req = request({ host: '127.0.0.1', port: host.port, path: path(), method: 'POST', headers: { host: `127.0.0.1:${host.port}`, origin: origin(), 'Content-Length': String(10 * 1024 * 1024) } })
    req.on('error', () => {})
    req.write(Buffer.alloc(64 * 1024, 3))
    await until(() => (received[0]?.bytes ?? 0) > 0)
    req.destroy()
    await until(() => received[0]!.aborted)
    expect(received[0]!.bytes).toBeLessThan(10 * 1024 * 1024)
  })
})
