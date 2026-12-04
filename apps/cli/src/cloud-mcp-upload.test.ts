import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLOUD_PART_SIZE, MCP_PREVIEW_RESPONSE_BYTES, MCP_TOOLS, MCP_UPLOAD_LIMITS } from '@vis/protocol'
import { runCloudMcp, type CloudFetch } from './cloud-mcp'
import { saveCredential, type TokenProtector } from './cloud-credentials'
import * as uploadContainment from './upload-containment'
import { fakeProvider } from './upload-test-helpers'

const GRANT = `mg_${'k'.repeat(26)}`
const ORIGIN = 'https://cloud.example'
const TOKEN = `vcm_CANARY${'x'.repeat(37)}`
// A valid data key whose every appearance outside the part PUT header is a leak (N34)
const DATA_KEY = `DATAKEYCANARY${'d'.repeat(30)}`
const OP = 'c'.repeat(64)
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const UPLOADER = ['canvas:read', 'canvas:upload']

const cleanup: (() => void)[] = []
afterEach(() => { for (const c of cleanup.splice(0).reverse()) c() })
const protector: TokenProtector = { kind: process.platform === 'win32' ? 'dpapi' : 'none', async protect(t) { return Buffer.from(t).toString('base64') }, async unprotect(s) { return Buffer.from(s, 'base64').toString() } }

function sandbox() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-cloud-upload-')))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'up'))
  mkdirSync(join(dir, 'snaps'))
  return dir
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const grantBody = (abilities = UPLOADER) => ({ grantId: GRANT, projectId: 'p_1', projectName: 'Pilot', role: 'editor', abilities, expiresAt: 1 })

type Seen = { method: string; url: string; init: RequestInit; body?: any; bytes?: Buffer }
type Handler = (seen: Seen, index: number) => Response | Promise<Response>

/** The broker and data route as the bridge sees them; `handler` overrides any route. */
function cloud(opts: { abilities?: string[]; partCount?: number; missingParts?: number[]; startStatus?: string; withData?: boolean; handler?: Handler } = {}) {
  const seen: Seen[] = []
  const fetch: CloudFetch = async (url, init) => {
    const entry: Seen = { method: String(init.method), url, init }
    if (typeof init.body === 'string') entry.body = JSON.parse(init.body)
    if (init.body instanceof Uint8Array) entry.bytes = Buffer.from(init.body)
    seen.push(entry)
    const custom = await opts.handler?.(entry, seen.length - 1)
    if (custom) return custom
    if (url.endsWith('/v1/canvas/mcp/grant')) return json(200, grantBody(opts.abilities))
    if (url.endsWith('/v1/canvas/mcp/uploads') && entry.method === 'POST') {
      const partCount = opts.partCount ?? Math.ceil(entry.body.size / CLOUD_PART_SIZE)
      const status = opts.startStatus ?? 'open'
      const missingParts = opts.missingParts ?? [...Array(partCount).keys()]
      return json(200, {
        upload: { uploadId: OP, status }, requestId: entry.body.requestId,
        ...(status === 'open' ? { plan: { partSize: CLOUD_PART_SIZE, partCount, missingParts } } : {}),
        ...(status === 'open' && (opts.withData ?? missingParts.length > 0) ? { data: { dataKey: DATA_KEY, expiresAt: 1 } } : {}),
      })
    }
    const part = /\/v1\/canvas\/data\/ops\/[a-f0-9]{64}\/files\/0\/parts\/(\d+)$/.exec(url)
    if (part && entry.method === 'PUT') return json(200, { fileNo: 0, partNo: Number(part[1]), size: entry.bytes!.byteLength, fileComplete: false })
    if (url.endsWith(`/uploads/${OP}/complete`)) return json(200, { upload: { uploadId: OP, status: 'queued' } })
    if (url.endsWith(`/uploads/${OP}`)) return json(200, { upload: { uploadId: OP, status: 'succeeded', assetVersionId: 'av_9' } })
    return json(404, { error: { code: 'not_found', message: 'no route' } })
  }
  return { seen, fetch }
}

// A promise among the messages holds back the rest: the bridge serves lines concurrently, so this orders two calls
async function* lines(messages: object[]) {
  for (const m of messages) {
    if (m instanceof Promise) await m
    else yield `${JSON.stringify(m)}\n`
  }
}
/** Opened from a fake route; `settled` resolves a little after, once the bridge has handled that answer. */
function gate() {
  let open!: () => void
  const opened = new Promise<void>(done => { open = done })
  return { open, settled: opened.then(() => new Promise<void>(done => setTimeout(done, 50))) }
}
const call = (id: number, name: string, args: unknown) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const list = (id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/list' })

async function bridge(dir: string, fetch: CloudFetch, messages: object[], opts: { roots?: string[]; lookup?: uploadContainment.ProviderLookup } = {}) {
  const env = { XDG_CONFIG_HOME: join(dir, 'config') }
  await saveCredential({ origin: ORIGIN, grantId: GRANT, token: TOKEN }, { env, protector })
  const out: string[] = []
  const err: string[] = []
  const roots = (opts.roots ?? [join(dir, 'up')]).flatMap(root => ['--upload-root', root])
  const code = await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN, ...roots], env, {
    input: lines(messages), readSecret: async () => '', stdout: t => out.push(t), stderr: t => err.push(t), fetch, store: { protector },
    uploads: { lookup: opts.lookup ?? { provider: fakeProvider() }, snapshotDir: join(dir, 'snaps') },
  })
  const responses = out.join('').split('\n').filter(Boolean).map(line => JSON.parse(line))
  const result = (id: number) => responses.find(r => r.id === id).result
  return {
    code, out: out.join(''), err: err.join(''), responses,
    textOf: (id: number) => JSON.parse(result(id).content.at(-1).text),
    names: (id = 1) => result(id).tools.map((tool: { name: string }) => tool.name) as string[],
    result,
  }
}

describe('vis mcp --cloud --upload-root, listing', () => {
  it('lists asset_upload only with canvas:upload and a root that passed the handle-path check', async () => {
    const dir = sandbox()
    const withRoot = await bridge(dir, cloud().fetch, [list()])
    expect(withRoot.names()).toEqual(expect.arrayContaining(['asset_upload', 'upload_status', 'asset_preview']))
    const noRoot = await bridge(dir, cloud().fetch, [list()], { roots: [] })
    expect(noRoot.names()).toContain('upload_status')
    expect(noRoot.names()).not.toContain('asset_upload')
    // The facility is unavailable: every root is refused at startup with a clear error, and asset_upload is not listed
    const unavailable = await bridge(dir, cloud().fetch, [list()], { lookup: { unavailable: 'the fs-handle-path helper is not installed' } })
    expect(unavailable.code).toBe(0)
    expect(unavailable.err).toContain('Upload roots are disabled: the fs-handle-path helper is not installed')
    expect(unavailable.names()).not.toContain('asset_upload')
    const reader = await bridge(dir, cloud({ abilities: ['canvas:read'] }).fetch, [list()])
    expect(reader.names()).toContain('asset_preview')
    expect(reader.names().filter(name => name.includes('upload'))).toEqual([])
  })

  it('sweeps snapshots a crashed bridge left behind at every start, with upload roots or without (N30c)', async () => {
    const dir = sandbox()
    let dead = 4_000_000
    while ((() => { try { process.kill(dead, 0); return true } catch (error) { return (error as { code?: string }).code === 'EPERM' } })()) dead++
    const leftover = join(dir, 'snaps', `${dead}-${'a'.repeat(32)}.snap`)
    writeFileSync(leftover, 'left over')
    await bridge(dir, cloud().fetch, [list()])
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])
    // A bridge started without any --upload-root still clears private media a crashed one left
    writeFileSync(leftover, 'left over')
    const noRoot = await bridge(dir, cloud().fetch, [list()], { roots: [] })
    expect(noRoot.code).toBe(0)
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])
    // ...and never creates the directory when there is none
    rmSync(join(dir, 'snaps'), { recursive: true })
    await bridge(dir, cloud().fetch, [list()], { roots: [] })
    expect(readdirSync(dir)).not.toContain('snaps')
  })

  it('accepts --upload-root only when serving, and refuses a flag without a directory', async () => {
    const dir = sandbox()
    const env = { XDG_CONFIG_HOME: join(dir, 'config') }
    const io = { input: lines([]), readSecret: async () => '', stdout: () => {}, stderr: () => {}, fetch: cloud().fetch, store: { protector } }
    expect(await runCloudMcp(['--cloud', 'logout', '--grant', GRANT, '--server', ORIGIN, '--upload-root', dir], env, io)).toBe(2)
    expect(await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN, '--upload-root'], env, io)).toBe(2)
    expect(await runCloudMcp(['--cloud', '--grant', GRANT, '--server', ORIGIN, '--upload-root', '--dev'], env, io)).toBe(2)
  })
})

describe('vis mcp --cloud asset_upload', () => {
  it('rejects an invalid request ID before accessing the source file or snapshotting it', async () => {
    using openSource = vi.spyOn(uploadContainment, 'openUploadSource')
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(10)]))
    const server = cloud()
    const run = await bridge(dir, server.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image', requestId: 'edit.1' })])

    expect(openSource).not.toHaveBeenCalled()
    expect(run.result(2).isError).toBe(true)
    expect(run.textOf(2).error).toEqual({ code: 'invalid_params', message: 'Invalid arguments for asset_upload: requestId' })
    expect(server.seen.map(s => s.url)).toEqual([`${ORIGIN}/v1/canvas/mcp/grant`])
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])
  })

  it('uploads every part from one snapshot with the data key only, and shows the model { uploadId, status } (N30c, N34)', async () => {
    const dir = sandbox()
    const bytes = Buffer.concat([PNG, Buffer.alloc(CLOUD_PART_SIZE + 1234, 5)])
    writeFileSync(join(dir, 'up', 'a.png'), bytes)
    const server = cloud()
    const requestId = 'Edit_1-A'
    const run = await bridge(dir, server.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image', requestId })])
    // Exactly the RFC §9.2 projection; the correlation requestId rides in _meta
    expect(run.textOf(2)).toEqual({ uploadId: OP, status: 'queued' })
    expect(run.result(2)._meta).toEqual({ requestId })

    const [grant, start, part0, part1, complete] = server.seen
    expect(server.seen.map(s => `${s.method} ${s.url.slice(ORIGIN.length)}`)).toEqual([
      'GET /v1/canvas/mcp/grant', 'POST /v1/canvas/mcp/uploads',
      `PUT /v1/canvas/data/ops/${OP}/files/0/parts/0`, `PUT /v1/canvas/data/ops/${OP}/files/0/parts/1`,
      `POST /v1/canvas/mcp/uploads/${OP}/complete`,
    ])
    expect(grant).toBeDefined()
    // Metadata only: the base name, never the directory
    expect(start!.body).toEqual({ requestId, kind: 'image', size: bytes.length, sha256: sha(bytes), mime: 'image/png', name: 'a.png' })
    expect(JSON.stringify(start!.body)).not.toContain(dir)
    for (const part of [part0!, part1!]) {
      const headers = part.init.headers as Record<string, string>
      expect(headers['x-vis-data-key']).toBe(DATA_KEY)
      expect(headers['x-vis-part-sha256']).toBe(sha(part.bytes!))
      expect(Object.keys(headers).map(k => k.toLowerCase())).not.toContain('authorization')
      expect(Object.keys(headers).map(k => k.toLowerCase())).not.toContain('cookie')
      expect(part.init.redirect).toBe('error')
      expect(part.init.credentials).toBe('omit')
    }
    expect(part0!.bytes!.byteLength).toBe(CLOUD_PART_SIZE)
    expect(sha(Buffer.concat([part0!.bytes!, part1!.bytes!]))).toBe(sha(bytes))
    expect(complete!.body).toEqual({ sha256: sha(bytes) })
    for (const s of [start!, complete!]) expect((s.init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
    // The data key and token never reach stdout or stderr, and the snapshot is gone
    expect(run.out + run.err).not.toContain(DATA_KEY)
    expect(run.out + run.err).not.toContain(TOKEN)
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])
  })

  it('a replay sends only the missing parts, and an already finished upload sends none', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(CLOUD_PART_SIZE + 10, 1)]))
    const replay = cloud({ missingParts: [1] })
    await bridge(dir, replay.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image', requestId: 'req-1' })])
    expect(replay.seen.filter(s => s.method === 'PUT').map(s => s.url.split('/').at(-1))).toEqual(['1'])
    const done = cloud({ startStatus: 'succeeded' })
    const run = await bridge(dir, done.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image', requestId: 'req-1' })])
    expect(run.textOf(2)).toEqual({ uploadId: OP, status: 'succeeded' })
    expect(run.result(2)._meta).toEqual({ requestId: 'req-1' })
    expect(done.seen.map(s => s.method)).toEqual(['GET', 'POST'])
  })

  it('completes a replay whose parts all arrived before, and refuses an open op with missing parts but no data grant', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(100, 1)]))
    // Every part was received before the retry: nothing is sent, and the op is completed instead of left open
    const received = cloud({ missingParts: [] })
    const run = await bridge(dir, received.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image', requestId: 'req-1' })])
    expect(run.textOf(2)).toEqual({ uploadId: OP, status: 'queued' })
    expect(received.seen.map(s => `${s.method} ${s.url.slice(ORIGIN.length)}`)).toEqual([
      'GET /v1/canvas/mcp/grant', 'POST /v1/canvas/mcp/uploads', `POST /v1/canvas/mcp/uploads/${OP}/complete`,
    ])
    // Missing parts with no key to send them: the start answer is refused by its schema, nothing is sent or completed
    const keyless = cloud({ missingParts: [0], withData: false })
    const refused = await bridge(dir, keyless.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' })])
    expect(refused.textOf(2).error).toMatchObject({ code: 'unavailable', reason: 'cloud.unavailable' })
    expect(keyless.seen.map(s => s.method)).toEqual(['GET', 'POST'])
    // A plan that does not fit the snapshot is refused before any part goes out
    const misplanned = cloud({ partCount: 2 })
    const wrong = await bridge(dir, misplanned.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' })])
    expect(wrong.textOf(2).error.message).toContain('different number of parts')
    expect(misplanned.seen.map(s => s.method)).toEqual(['GET', 'POST'])
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])
  })

  it('scrubs a data key the broker echoes in an error code or a param name (N34)', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(100, 1)]))
    const answered = gate()
    const server = cloud({
      handler: ({ method, url }) => {
        // The part route echoes the key (and the token) as an error code and as param names
        if (method === 'PUT') { answered.open(); return json(400, { error: { code: `bad_${DATA_KEY}`, message: 'no', params: { [DATA_KEY]: 1, [`k_${TOKEN}`]: TOKEN } } }) }
        // A later route that never saw the key echoes it all the same; the bridge still knows it and scrubs it
        if (method === 'GET' && url.endsWith(`/uploads/${OP}`)) return json(409, { error: { code: DATA_KEY, message: 'no', params: { [`x${DATA_KEY}`]: 'v' } } })
        return undefined as unknown as Response
      },
    })
    const run = await bridge(dir, server.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' }), answered.settled, call(3, 'upload_status', { uploadId: OP })])
    const first = run.textOf(2).error
    expect(first.code).toBe('unavailable')
    expect(Object.keys(first.params).sort()).toEqual(['[redacted]', 'k_[redacted]', 'uploadId'])
    expect(first.params['k_[redacted]']).toBe('[redacted]')
    const second = run.textOf(3).error
    expect(second.code).toBe('unavailable')
    expect(Object.keys(second.params).sort()).toEqual(['uploadId', 'x[redacted]'])
    expect(run.out + run.err).not.toContain(DATA_KEY)
    expect(run.out + run.err).not.toContain(TOKEN)
  })

  it('re-checks the grant before the next call after a part answers 401 (RFC §4.6)', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(100, 1)]))
    const answered = gate()
    const server = cloud({ handler: ({ method }) => {
      if (method !== 'PUT') return undefined as unknown as Response
      answered.open()
      return json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } })
    } })
    const run = await bridge(dir, server.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' }), answered.settled, call(3, 'upload_status', { uploadId: OP })])
    expect(run.textOf(2).error).toMatchObject({ code: 'access_ended' })
    expect(run.textOf(3)).toMatchObject({ uploadId: OP, status: 'succeeded' })
    // The next call confirms the grant before anything else is sent
    expect(server.seen.map(s => `${s.method} ${s.url.slice(ORIGIN.length)}`)).toEqual([
      'GET /v1/canvas/mcp/grant', 'POST /v1/canvas/mcp/uploads', `PUT /v1/canvas/data/ops/${OP}/files/0/parts/0`,
      'GET /v1/canvas/mcp/grant', `GET /v1/canvas/mcp/uploads/${OP}`,
    ])
  })

  it('never leaks the data key when a part fails and the server echoes it, and still cleans up the snapshot (N34)', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(100, 1)]))
    const server = cloud({
      handler: ({ method }) => method === 'PUT'
        ? json(400, { error: { code: 'invalid_params', message: `Part refused for key ${DATA_KEY} (token ${TOKEN})`, reason: 'cloud.part_hash', params: { key: DATA_KEY } } })
        : undefined as unknown as Response,
    })
    const run = await bridge(dir, server.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' })])
    const error = run.textOf(2)
    expect(run.result(2).isError).toBe(true)
    expect(error.error).toMatchObject({ code: 'invalid_params', reason: 'cloud.part_hash', params: { uploadId: OP, key: '[redacted]' } })
    expect(run.out + run.err).not.toContain(DATA_KEY)
    expect(run.out + run.err).not.toContain(TOKEN)
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])
  })

  it('refuses URLs, server and network paths, dot segments, outside paths and model or font kinds locally, with no network call (N30, N32)', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(10)]))
    mkdirSync(join(dir, 'up2'))
    writeFileSync(join(dir, 'up2', 'b.png'), Buffer.concat([PNG, Buffer.alloc(10)]))
    const server = cloud()
    const cases: [object, string, string?][] = [
      [{ path: 'https://example.com/a.png', kind: 'image' }, 'cloud.upload_path_refused', 'url'],
      [{ path: 'file:///etc/passwd.png', kind: 'image' }, 'cloud.upload_path_refused', 'url'],
      [{ path: 'data:image/png;base64,AAAA', kind: 'image' }, 'cloud.upload_path_refused', 'url'],
      [{ path: '\\\\server\\share\\a.png', kind: 'image' }, 'cloud.upload_path_refused', 'network_path'],
      [{ path: '../up2/b.png', kind: 'image' }, 'cloud.upload_path_refused', 'dot_segment'],
      [{ path: '.env', kind: 'image' }, 'cloud.upload_path_refused', 'dot_segment'],
      [{ path: join(dir, 'up2', 'b.png'), kind: 'image' }, 'cloud.upload_path_refused', 'outside_root'],
      [{ path: '/v1/canvas/projects/p_1/assets/a.png', kind: 'image' }, 'cloud.upload_path_refused', 'outside_root'],
      [{ path: 'a.png', kind: 'model' }, 'cloud.upload_kind_forbidden'],
      [{ path: 'a.png', kind: 'font' }, 'cloud.upload_kind_forbidden'],
      [{ path: 'a.png', kind: 'video' }, 'cloud.upload_kind_mismatch', 'kind'],
    ]
    const messages = cases.map(([args], i) => call(i + 2, 'asset_upload', args))
    messages.push(call(100, 'asset.import', { url: 'https://example.com/a.png' }), call(101, 'asset_import', { path: 'a.png' }))
    const run = await bridge(dir, server.fetch, messages)
    cases.forEach(([, reason, rule], i) => {
      const { error } = run.textOf(i + 2)
      expect(error.reason, JSON.stringify(cases[i]![0])).toBe(reason)
      if (rule) expect(error.params.rule).toBe(rule)
    })
    expect(run.textOf(100).error.reason).toBe('cloud.method_unknown')
    expect(run.textOf(101).error.reason).toBe('cloud.method_unknown')
    expect(server.seen.map(s => s.url)).toEqual([`${ORIGIN}/v1/canvas/mcp/grant`])
    expect(readdirSync(join(dir, 'snaps'))).toEqual([])

    // Without a usable root, and for a grant without the ability, nothing is copied or sent either
    const noRoot = cloud()
    const off = await bridge(dir, noRoot.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' })], { roots: [] })
    expect(off.textOf(2).error).toMatchObject({ reason: 'cloud.upload_unavailable', params: { rule: 'no_upload_root' } })
    const readOnly = cloud({ abilities: ['canvas:read'] })
    const denied = await bridge(dir, readOnly.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' })])
    expect(denied.textOf(2).error).toMatchObject({ reason: 'cloud.role_forbidden', params: { needed: 'canvas:upload' } })
    expect([...noRoot.seen, ...readOnly.seen].every(s => s.url.endsWith('/grant'))).toBe(true)
  })

  it('re-checks the grant after a 401 on start and retries with the same requestId', async () => {
    const dir = sandbox()
    writeFileSync(join(dir, 'up', 'a.png'), Buffer.concat([PNG, Buffer.alloc(10)]))
    let starts = 0
    const server = cloud({ handler: ({ url, method }) => url.endsWith('/uploads') && method === 'POST' && ++starts === 1
      ? json(401, { error: { code: 'access_ended', message: 'no', reason: 'cloud.access_ended' } }) : undefined as unknown as Response })
    const run = await bridge(dir, server.fetch, [call(2, 'asset_upload', { path: 'a.png', kind: 'image' })])
    expect(run.textOf(2)).toMatchObject({ uploadId: OP, status: 'queued' })
    expect(server.seen.map(s => s.url.slice(ORIGIN.length)).slice(0, 4)).toEqual(['/v1/canvas/mcp/grant', '/v1/canvas/mcp/uploads', '/v1/canvas/mcp/grant', '/v1/canvas/mcp/uploads'])
    const [first, second] = server.seen.filter(s => s.url.endsWith('/uploads'))
    expect(second!.body.requestId).toBe(first!.body.requestId)
  })

  it('upload_status reads the op on its fixed path and returns only the status projection', async () => {
    const dir = sandbox()
    const server = cloud()
    const run = await bridge(dir, server.fetch, [call(2, 'upload_status', { uploadId: OP }), call(3, 'upload_status', { uploadId: '../grant' })])
    expect(run.textOf(2)).toEqual({ uploadId: OP, status: 'succeeded', assetVersionId: 'av_9', requestId: expect.any(String) })
    expect(run.textOf(3).error.code).toBe('invalid_params')
    expect(server.seen.map(s => `${s.method} ${s.url.slice(ORIGIN.length)}`)).toEqual(['GET /v1/canvas/mcp/grant', `GET /v1/canvas/mcp/uploads/${OP}`])
  })
})

describe('vis mcp --cloud asset_preview', () => {
  const preview = (bytes: number, extra: object = {}) => ({ assetVersionId: 'av_1', variant: 'thumbnail', contentType: 'image/png', bytes, data: Buffer.alloc(bytes, 1).toString('base64'), ...extra })

  it('returns a stored preview as MCP image content, and refuses one over 160 KiB (N33b)', async () => {
    const dir = sandbox()
    let next = preview(1024)
    const server = cloud({ handler: ({ url, body }) => url.endsWith('/call') ? json(200, { result: next, requestId: body.requestId }) : undefined as unknown as Response })
    const ok = await bridge(dir, server.fetch, [call(2, 'asset_preview', { assetVersionId: 'av_1' })])
    const content = ok.result(2).content
    expect(content[0]).toEqual({ type: 'image', data: preview(1024).data, mimeType: 'image/png' })
    expect(JSON.parse(content[1].text)).toEqual({ assetVersionId: 'av_1', variant: 'thumbnail', contentType: 'image/png', bytes: 1024, requestId: expect.any(String) })
    expect(server.seen.at(-1)!.body).toMatchObject({ tool: 'asset_preview', arguments: { assetVersionId: 'av_1', variant: 'thumbnail' } })

    next = preview(MCP_UPLOAD_LIMITS.previewBytes + 1)
    const big = await bridge(dir, server.fetch, [call(2, 'asset_preview', { assetVersionId: 'av_1' })])
    expect(big.textOf(2).error).toMatchObject({ code: 'content_too_large', reason: 'cloud.response_too_large' })
    // A body that lies about its size is cut off while streaming, at the tool cap
    next = preview(10, { data: 'A'.repeat(MCP_TOOLS.asset_preview.cap + 4096) })
    const lying = await bridge(dir, server.fetch, [call(2, 'asset_preview', { assetVersionId: 'av_1' })])
    expect(lying.textOf(2).error).toMatchObject({ code: 'content_too_large', reason: 'cloud.response_too_large' })
  })

  it('refuses a preview one byte over 160 KiB that fits under the streaming cap, and returns no image (N33b)', async () => {
    const dir = sandbox()
    const over = MCP_UPLOAD_LIMITS.previewBytes + 1
    // Honest about its size, and lying by one byte: the decoded data decides either way
    for (const declared of [over, MCP_UPLOAD_LIMITS.previewBytes]) {
      const envelope = (requestId: string) => ({ result: preview(over, { bytes: declared }), requestId })
      const server = cloud({ handler: ({ url, body }) => url.endsWith('/call') ? json(200, envelope(body.requestId)) : undefined as unknown as Response })
      const run = await bridge(dir, server.fetch, [call(2, 'asset_preview', { assetVersionId: 'av_1' })])
      // Valid JSON, read to the end: the streaming cap does not stop it, the decoded-size check does
      const wire = Buffer.byteLength(JSON.stringify(envelope(server.seen.at(-1)!.body.requestId)))
      expect(wire, String(declared)).toBeLessThan(MCP_PREVIEW_RESPONSE_BYTES)
      expect(Buffer.from(preview(over).data, 'base64').byteLength).toBe(over)
      const result = run.result(2)
      expect(result.isError).toBe(true)
      expect(result.content.map((item: { type: string }) => item.type)).toEqual(['text'])
      expect(run.textOf(2).error).toMatchObject({ code: 'content_too_large', reason: 'cloud.response_too_large' })
    }
  })

  it('stops reading a chunked preview at the exact largest valid response, before the body is consumed (N33b)', async () => {
    const dir = sandbox()
    const CHUNK = 4 * 1024
    // Just past the exact limit, and still under the old allowance of 224 KiB plus envelope, which read it to the end
    const total = MCP_PREVIEW_RESPONSE_BYTES + 2 * CHUNK
    expect(total).toBeLessThan(224 * 1024 + 1024)
    let sent = 0
    let cancelled = false
    const server = cloud({ handler: ({ url }) => {
      if (!url.endsWith('/call')) return undefined as unknown as Response
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= total) { controller.close(); return }
          const size = Math.min(CHUNK, total - sent)
          sent += size
          controller.enqueue(new Uint8Array(size).fill(0x41))
        },
        cancel() { cancelled = true },
      }, { highWaterMark: 0 })
      // No content-length: only the streaming count can stop it
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    } })
    const run = await bridge(dir, server.fetch, [call(2, 'asset_preview', { assetVersionId: 'av_1' })])
    expect(run.textOf(2).error).toMatchObject({ code: 'content_too_large', reason: 'cloud.response_too_large' })
    expect(cancelled).toBe(true)
    expect(sent).toBeLessThan(total)
    expect(sent).toBeLessThanOrEqual(MCP_PREVIEW_RESPONSE_BYTES + CHUNK)
  })
})
