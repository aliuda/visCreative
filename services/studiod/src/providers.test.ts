import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { createRequire } from 'node:module'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { inspect } from 'node:util'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { newId } from '@vis/domain'
import { builtinProviderTypes, createMockProvider } from '@vis/generation'
import { type NodeView, PROTOCOL_VERSION, type ProviderConfig } from '@vis/protocol'
import { eq, spaceSchema as s } from '@vis/storage'
import { issueAgentToken } from './auth'
import { createMemorySecretStore } from './secret-store'
import type { AgentRuntimeFactory } from './space-host'
import { startStudiod, type Studiod, type StudiodOptions } from './studiod'
import { saveHostingConfig } from './hosting-config'
import { createFakeTos } from './testing/fake-tos'
import { createIsolatedHttpServer } from '../../../scripts/testing/isolated-http'

const Database = createRequire(import.meta.url)('better-sqlite3')
const SECRET = 'integration-secret-never-persist-7f31e4'
const PROVIDER = 'ark-test'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=', 'base64')
type Reply = { result?: any; error?: { code: number; message: string; data?: { code: string } } }
type Message = Reply & { method?: string; params?: unknown }
type Request = { method: string; path: string; body: Record<string, any>; authorization?: string }

let dir: string
let studiod: Studiod
let server: Server
let origin: string
let spaceId: string
let clock: number
let agentToken: string | undefined
let requests: Request[]
let received: Message[]
let logs: string[]
let sockets: Socket[]
let options: StudiodOptions
let hostedReader: typeof fetch | undefined
let hostedEcho: string | undefined
let hostedReads: number

const fakeRuntime: AgentRuntimeFactory = ({ spaceId, db }) => ({
  async ensureReady() {},
  async dispatchTurn(input) {
    const { token, tokenHash } = issueAgentToken(spaceId)
    const instanceId = newId('agentInstance')
    db.insert(s.agentInstances).values({ id: instanceId, sessionId: input.sessionId, status: 'ready', tokenHash, startedAt: Date.now() }).run()
    db.update(s.turns).set({ instanceId }).where(eq(s.turns.id, input.turnId)).run()
    agentToken = token
  },
  async terminateTurn() {}, async interruptTurn() {},
})

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'vis-providers-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  clock = Date.now()
  agentToken = undefined
  hostedReader = undefined
  hostedEcho = undefined
  hostedReads = 0
  requests = []
  received = []
  logs = []
  sockets = []
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(inspect(args)) })
  const isolated = createIsolatedHttpServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    const path = req.url!
    requests.push({ method: req.method!, path, body, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) })
    res.setHeader('content-type', 'application/json')
    if (path.endsWith('/images/generations')) {
      if (body.prompt === 'drop-response') {
        res.destroy()
      } else if (body.prompt === 'echo-key-error') {
        res.writeHead(400).end(JSON.stringify({ error: { message: `request rejected: ${SECRET}` } }))
      } else {
        const data: unknown[] = [{ url: `${origin}/image.png`, output_format: 'png', size: '1x1' }]
        if (body.prompt === 'partial') data.push({ error: { code: 'output_failed', message: 'second image unavailable' } })
        res.end(JSON.stringify({ data }))
      }
    } else if (req.method === 'POST' && path.endsWith('/contents/generations/tasks')) {
      const video = body.content?.find((item: { type: string }) => item.type === 'video_url')
      if (video && hostedReader) {
        hostedEcho = video.video_url.url
        const response = await hostedReader(hostedEcho!)
        if (response.ok && (await response.arrayBuffer()).byteLength > 0) hostedReads++
      }
      if (body.content?.[0]?.text === 'echo-hosted-error') { res.end(JSON.stringify({ id: 'hosted-error-task' })); return }
      res.end(JSON.stringify({ id: `${path.startsWith('/old/') ? 'old' : 'new'}-video-${requests.length}` }))
    } else if (req.method === 'GET' && path.endsWith('/contents/generations/tasks/hosted-error-task')) {
      res.end(JSON.stringify({ status: 'failed', error: { code: 'hosted_failed', message: `Could not read ${hostedEcho}` } }))
    } else if (req.method === 'GET' && path.includes('/contents/generations/tasks/')) {
      res.end(JSON.stringify({ status: 'succeeded', content: { video_url: `${origin}/video.mp4` } }))
    } else if (path === '/image.png') {
      res.setHeader('content-type', 'image/png')
      res.end(PNG)
    } else if (path === '/video.mp4') {
      res.setHeader('content-type', 'video/mp4')
      res.end(readFileSync(new URL('../../../packages/generation/src/providers/mock/fixtures/sample.mp4', import.meta.url)))
    } else res.writeHead(404).end('{}')
  })
  server = isolated.server
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve) })
  origin = isolated.baseUrl
  options = {
    dataDir: dir, studiodVersion: 'test', runtimes: { codex: fakeRuntime },
    providers: [createMockProvider({ latencyMs: 0 })],
    defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
    secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(), proxySecretStore: createMemorySecretStore(), now: () => clock,
    media: {
      async process() { throw new Error('Unexpected local processing') },
      async analyzeSilence() { throw new Error('Unexpected silence analysis') },
      async probe(path) {
        if (path.endsWith('.wav')) return { kind: 'audio', mime: 'audio/wav', durationMs: 1000 }
        return path.endsWith('.mp4')
          ? { kind: 'video', mime: 'video/mp4', width: 320, height: 180, durationMs: 1000 }
          : { kind: 'image', mime: 'image/png', width: 1, height: 1 }
      },
      async extractFrames() { return [] },
    },
  }
  studiod = await startStudiod(options)
  spaceId = studiod.spaces.create('供应商测试').spaceId
})

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  await studiod?.stop('user_quit')
  server?.closeAllConnections()
  await new Promise<void>(resolve => { server?.close(() => resolve()) })
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(dir, { recursive: true, force: true })
})

async function client(token?: string) {
  const socket = connect(studiod.socketPath)
  sockets.push(socket)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (message: Reply) => void>()
  const notifications: Message[] = []
  let buffer = ''
  let nextId = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      received.push(message)
      if ('id' in message) {
        pending.get(message.id)?.(message)
        pending.delete(message.id)
      } else notifications.push(message)
    }
  })
  const raw = (method: string, params: unknown = {}) => new Promise<Reply>(resolve => {
    const id = ++nextId
    pending.set(id, resolve)
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  const call = async (method: string, params: unknown = {}) => {
    const reply = await raw(method, params)
    if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.data?.code })
    return reply.result
  }
  await call('runtime.hello', {
    protocolVersion: PROTOCOL_VERSION,
    credential: token ? { kind: 'agent', token } : { kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') },
  })
  return { call, raw, notifications }
}

const until = async (check: () => boolean) => {
  const deadline = Date.now() + 2000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function config(version = '', video = false): ProviderConfig {
  return {
    limits: { maxConcurrent: 3, dailyImage: 50, dailyVideo: 10, dailyAudio: 20 },
    providers: [{
      id: PROVIDER, type: 'volcengine-ark', label: 'Ark', baseUrl: `${origin}/${version || 'old'}`,
      imageModels: [{ id: `test-image${version ? `-${version}` : ''}`, label: 'Image' }],
      audioModels: [],
      videoModels: video ? [{ id: `test-video-${version}`, label: 'Video' }] : [],
    }],
    defaults: {
      image: { provider: PROVIDER, model: `test-image${version ? `-${version}` : ''}` },
      ...(video ? { video: { provider: PROVIDER, model: `test-video-${version}` } } : {}),
    },
  }
}

let requestId = 0
const rid = () => `providers_${++requestId}`

async function finish(c: Awaited<ReturnType<typeof client>>, jobId: string) {
  for (let i = 0; i < 5; i++) {
    clock += 5000
    await studiod.spaces.get(spaceId)!.generation.pump()
    const view = await c.call('generation.get', { jobId })
    if (['succeeded', 'failed', 'unknown'].includes(view.status)) return view
  }
  throw new Error(`Generation job ${jobId} has not finished`)
}

function filesUnder(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const file = join(path, entry.name)
    return entry.isDirectory() ? filesUnder(file) : entry.isFile() ? [file] : []
  })
}

function expectNoPersistedSecret() {
  const files = filesUnder(dir)
  expect(files.some(file => file.endsWith('-wal'))).toBe(true)
  expect(files.some(file => file.endsWith('providers.json'))).toBe(true)
  expect(files.some(file => file.includes(`${sep}blobs${sep}`))).toBe(true)
  for (const file of files) {
    expect(readFileSync(file).includes(Buffer.from(SECRET)), file).toBe(false)
    if (!file.endsWith('.db')) continue
    const db = new Database(file, { readonly: true })
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
      for (const { name } of tables) {
        const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()
        expect(JSON.stringify(rows), `${file}:${name}`).not.toContain(SECRET)
      }
    } finally { db.close() }
  }
  expect(JSON.stringify(received)).not.toContain(SECRET)
  expect(logs.join('\n')).not.toContain(SECRET)
}

describe('Provider Gateway integration', () => {
  it.each([
    ['openai', 'image', 'gpt-image-2', 'authorization', `Bearer ${SECRET}`],
    ['gemini', 'image', 'gemini-3-pro-image', 'x-goog-api-key', SECRET],
    ['gemini', 'video', 'gemini-omni-1.1-flash', 'x-goog-api-key', SECRET],
  ] as const)('sanitizes %s %s connection checks and logs both pre-job and async submission failures', async (type, kind, model, header, headerValue) => {
    const providerId = 'image-fixture'
    const baseUrl = `${origin}/fixture`
    const privateUrl = `https://service.example.test/path?credential=${SECRET}`
    const privateText = `Authorization: Bearer ${SECRET} ${privateUrl}`
    const transportError = (code: string) => new TypeError(privateText, { cause: Object.assign(new Error(privateText), { code }) })
    let rejectBeforeJob = false
    let outcome: 'ok' | 'transport' | 'http' = 'ok'
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      expect(String(input)).toMatch(new RegExp(`^${baseUrl}/`))
      expect(new Headers(init?.headers).get(header)).toBe(headerValue)
      if (outcome === 'transport') throw transportError('ECONNRESET')
      return new Response(outcome === 'ok' ? '{}' : privateText, { status: outcome === 'ok' ? 200 : 503 })
    })
    const original = builtinProviderTypes.find(provider => provider.type === type)!
    await studiod.stop('user_quit')
    studiod = await startStudiod({ ...options, providerTypes: [{ ...original, create(entry, deps) {
      const adapter = original.create(entry, deps)
      return { ...adapter, validateInputs(...args) {
        if (rejectBeforeJob) throw transportError('ENOTFOUND')
        adapter.validateInputs?.(...args)
      } }
    } }] })
    vi.stubGlobal('fetch', fetcher)
    const c = await client()
    const models = [{ id: model, label: model }]
    const providerConfig: ProviderConfig = {
      ...config(), defaults: { [kind]: { provider: providerId, model } },
      providers: [{ id: providerId, label: 'Service fixture', type, baseUrl, imageModels: kind === 'image' ? models : [], videoModels: kind === 'video' ? models : [], audioModels: [] }],
    }
    await c.call('providers.update', { config: providerConfig })
    await c.call('providers.setKey', { providerId, apiKey: SECRET })
    expect((await c.call('providers.list')).providers.find((provider: { id: string }) => provider.id === providerId)).toMatchObject({ canTestConnection: true })
    expect(await c.call('providers.test', { providerId })).toEqual({ ok: true })
    // RFC 0056: the check goes through the provider's routed dispatcher, so the Test button exercises its proxy setting.
    expect(fetcher).toHaveBeenLastCalledWith(`${baseUrl}/models`, { method: 'GET', headers: expect.any(Object), redirect: 'manual', signal: expect.any(AbortSignal), dispatcher: expect.objectContaining({ dispatch: expect.any(Function) }) })
    outcome = 'http'
    expect((await c.raw('providers.test', { providerId })).error).toMatchObject({ data: { reason: 'generation.provider_http_error', params: { httpStatus: 503 } } })
    outcome = 'transport'
    expect((await c.raw('providers.test', { providerId })).error).toMatchObject({ data: { reason: 'generation.transport_connection_lost' } })
    await c.call('events.subscribe', { spaceId })
    const db = studiod.spaces.get(spaceId)!.db
    const submit = () => ({ requestId: rid(), kind, prompt: 'A landscape' })
    rejectBeforeJob = true
    expect((await c.raw('generation.submit', submit())).error).toMatchObject({ data: { reason: 'generation.transport_dns' } })
    expect(db.select().from(s.generationJobs).all()).toEqual([])

    rejectBeforeJob = false
    const lost = await c.call('generation.submit', submit())
    const view = await finish(c, lost.jobId)
    expect(view).toMatchObject({ status: 'unknown', error: { code: 'submit_unconfirmed', data: { reason: 'generation.transport_connection_lost' } } })
    outcome = 'http'
    const unavailable = await c.call('generation.submit', submit())
    expect(await finish(c, unavailable.jobId)).toMatchObject({
      status: 'unknown', error: { code: 'submit_unconfirmed', data: { reason: 'generation.provider_http_error', params: { httpStatus: 503 } } },
    })
    clock += 300_000
    await studiod.spaces.get(spaceId)!.generation.pump()
    expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET', 'POST', 'POST'])
    const stamp = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z '
    const calls = vi.mocked(console.warn).mock.calls.filter(([line]) => typeof line === 'string' && line.includes(` ${type} `))
    expect(calls).toEqual([
      'provider.test generation.provider_http_error 503', 'provider.test generation.transport_connection_lost',
      'generation.submit generation.transport_dns', 'generation.submit generation.transport_connection_lost', 'generation.submit generation.provider_http_error 503',
    ].map(expected => [expect.stringMatching(new RegExp(`${stamp}${type} ${expected.replaceAll('.', '\\.')}$`))]))
    const diagnostics = JSON.stringify({ logs, received, jobs: db.select().from(s.generationJobs).all(), attempts: db.select().from(s.generationAttempts).all(), events: db.select().from(s.events).all() })
    for (const text of [SECRET, privateUrl, 'Authorization:', 'credential=']) expect(diagnostics).not.toContain(text)
  })
  it('rejects hosting in provider updates and preserves the independent hosting file', async () => {
    const c = await client()
    const hosting = { type: 'tos' as const, region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'example-access-key', prefix: 'vis-creative/refs/' }
    saveHostingConfig(dir, hosting)
    const before = readFileSync(join(dir, 'hosting.json'), 'utf8')
    await c.call('providers.update', { config: config() })
    const providersBefore = readFileSync(join(dir, 'providers.json'), 'utf8')
    expect((await c.raw('providers.update', { config: { ...config(), hosting } })).error?.data?.code).toBe('invalid_params')
    expect(readFileSync(join(dir, 'hosting.json'), 'utf8')).toBe(before)
    expect(readFileSync(join(dir, 'providers.json'), 'utf8')).toBe(providersBefore)
  })

  it('keeps hosting UI-only and never echoes or persists submitted secrets', async () => {
    expect((await fetch(new URL(origin).origin)).status).toBe(404)
    const c = await client()
    const catalog = await c.call('providers.update', { config: config() })
    expect(catalog.videoReferences).toBe('hosting_required')
    expect(catalog).not.toHaveProperty('hosting')
    expect(await c.call('hosting.get')).toEqual({ config: null, hasSecret: false })
    expect(await c.call('hosting.test')).toEqual({ ok: false, step: 'config', reason: 'hosting.not_configured' })
    const invalidHosting = await c.raw('hosting.update', { config: { type: 'tos', region: 'cn-beijing', bucket: 'INVALID', accessKeyId: 'example', prefix: 'refs/' } })
    expect(JSON.stringify(invalidHosting.error)).toContain('bucket')
    expect(JSON.stringify(invalidHosting.error)).not.toContain('Invalid key parameters')
    const hosting = { type: 'tos', region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'example-access-key', prefix: 'vis-creative/refs/' }
    const providerFile = readFileSync(join(dir, 'providers.json'), 'utf8')
    expect(await c.call('hosting.update', { config: hosting })).toEqual({ config: hosting, hasSecret: false })
    expect(await c.call('hosting.setSecret', { secret: SECRET })).toEqual({ hasSecret: true })
    expect((await c.call('providers.list')).videoReferences).toBe('ready')
    expect(await c.call('hosting.get')).toEqual({ config: hosting, hasSecret: true })
    expect(readFileSync(join(dir, 'providers.json'), 'utf8')).toBe(providerFile)
    const hostingFile = readFileSync(join(dir, 'hosting.json'), 'utf8')
    await c.call('providers.update', { config: config() })
    expect(readFileSync(join(dir, 'hosting.json'), 'utf8')).toBe(hostingFile)
    expect((await c.call('providers.list')).videoReferences).toBe('ready')
    expect(await c.call('hosting.clearSecret')).toEqual({ hasSecret: false })
    expect((await c.call('providers.list')).videoReferences).toBe('hosting_required')
    await c.call('hosting.setSecret', { secret: SECRET })
    expect(await c.call('hosting.update', { config: null })).toEqual({ config: null, hasSecret: false })
    expect(await options.hostingSecretStore!.get('tos')).toBeUndefined()
    for (const params of [{ secret: { [SECRET]: SECRET } }, { secret: SECRET, [SECRET]: SECRET }]) {
      const invalid = await c.raw('hosting.setSecret', params)
      expect(invalid.error?.data?.code).toBe('invalid_params')
      expect(JSON.stringify(invalid)).not.toContain(SECRET)
    }
    await c.call('events.subscribe', { spaceId })
    const { sessionId } = await c.call('session.create', { requestId: rid(), title: 'Hosting permissions' })
    await c.call('session.sendMessage', { requestId: rid(), sessionId, text: 'Check hosting permissions', refs: [] })
    await until(() => agentToken !== undefined)
    const a = await client(agentToken!)
    for (const method of ['hosting.get', 'hosting.update', 'hosting.setSecret', 'hosting.clearSecret', 'hosting.test']) {
      expect((await a.raw(method, { secret: SECRET })).error?.data?.code).toBe('forbidden')
    }
    expect((await a.call('providers.list')).videoReferences).toBe('hosting_required')
    expect(JSON.stringify(received)).not.toContain(SECRET)
    expect(logs.join('\n')).not.toContain(SECRET)
    for (const file of filesUnder(dir)) expect(readFileSync(file).includes(Buffer.from(SECRET)), file).toBe(false)
    expect(requests).toEqual([])
  })

  it('uses an available default for implicit submissions when the stored default is invalid', async () => {
    expect((await fetch(new URL(origin).origin)).status).toBe(404)
    await studiod.stop('user_quit')
    const invalid = config()
    invalid.providers[0]!.region = 'unregistered'
    writeFileSync(join(dir, 'providers.json'), JSON.stringify(invalid))
    studiod = await startStudiod(options)
    const c = await client()
    await c.call('events.subscribe', { spaceId })
    expect(await c.call('providers.list')).toMatchObject({ unavailableDefaults: ['image'], providers: expect.arrayContaining([expect.objectContaining({ id: PROVIDER, available: false, unavailableReason: 'provider.region_invalid' })]) })
    const { jobId } = await c.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'Fallback' })
    expect(await finish(c, jobId)).toMatchObject({ status: 'succeeded' })
    expect(studiod.spaces.get(spaceId)!.db.select().from(s.generationJobs).where(eq(s.generationJobs.id, jobId)).get()?.provider).toBe('mock')
    expect(requests).toHaveLength(0)
  })

  it('broadcasts a successful secret write even when the follow-up presence check fails', async () => {
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const c = await client()
    await c.call('events.subscribe', { spaceId })
    await c.call('hosting.update', { config: { type: 'tos', region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'testAK', prefix: 'refs/' } })
    const host = studiod.spaces.get(spaceId)!
    const configure = vi.spyOn(host.generation, 'configure')
    const before = c.notifications.filter(message => message.method === 'events.providersChanged').length
    const has = vi.spyOn(options.hostingSecretStore!, 'has').mockRejectedValueOnce(new Error('Private store failure'))
    const result = await c.raw('hosting.setSecret', { secret: SECRET })
    expect(result.result).toEqual({ hasSecret: false })
    expect(result.error).toBeUndefined()
    expect(configure).toHaveBeenCalledTimes(1)
    expect(c.notifications.filter(message => message.method === 'events.providersChanged')).toHaveLength(before + 1)
    expect((await c.call('providers.list')).videoReferences).toBe('hosting_required')
    expect((await c.call('hosting.get')).hasSecret).toBe(false)
    expect(has).toHaveBeenCalledTimes(1)
    clock += 30000
    expect((await c.call('providers.list')).videoReferences).toBe('ready')
  })

  it.each(['success', 'failure'])('preserves the hosting mutation %s and broadcasts when adapter refresh throws', async outcome => {
    const c = await client()
    await c.call('events.subscribe', { spaceId })
    await c.call('hosting.update', { config: { type: 'tos', region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'testAK', prefix: 'refs/' } })
    const before = c.notifications.filter(message => message.method === 'events.providersChanged').length
    const logStart = logs.length
    vi.spyOn(studiod.spaces.get(spaceId)!.generation, 'configure').mockImplementationOnce(() => { throw new Error('Private refresh diagnostic') })
    if (outcome === 'failure') vi.spyOn(options.hostingSecretStore!, 'set').mockRejectedValueOnce(new Error('Private store diagnostic'))
    const result = await c.raw('hosting.setSecret', { secret: SECRET })
    if (outcome === 'success') expect(result.result).toEqual({ hasSecret: true })
    else expect(result.error).toMatchObject({ data: { reason: 'hosting.store_failed' } })
    expect(c.notifications.filter(message => message.method === 'events.providersChanged')).toHaveLength(before + 1)
    expect(logs.slice(logStart)).toEqual([inspect(['[gateway] Media hosting refresh failed'])])
  })

  it('rejects secret writes before the author saves hosting settings', async () => {
    const c = await client()
    const set = vi.spyOn(options.hostingSecretStore!, 'set')
    expect((await c.raw('hosting.setSecret', { secret: SECRET })).error).toMatchObject({ data: { reason: 'hosting.not_configured' } })
    expect(set).not.toHaveBeenCalled()
  })

  it('uploads Seedance reference videos through fake TOS, settles fake Ark jobs and releases without persisting signed URLs', async () => {
    const tos = await createFakeTos()
    try {
      await studiod.stop('user_quit')
      options.hostingFetch = tos.fetch
      options.hostingUploadRequest = tos.uploadRequest
      options.media!.probe = async () => ({ kind: 'video', mime: 'video/mp4', width: 1280, height: 720, durationMs: 3000, fps: 30 })
      studiod = await startStudiod(options)
      hostedReader = tos.fetch
      const c = await client()
      await c.call('events.subscribe', { spaceId })
      const next = config()
      const model = 'doubao-seedance-2-0-mini-260615'
      next.providers[0]!.videoModels = [{ id: model, label: 'Seedance' }]
      next.defaults.video = { provider: PROVIDER, model }
      await c.call('providers.update', { config: next })
      await c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET })
      await c.call('hosting.update', { config: { type: 'tos', region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'testAK', prefix: 'refs/' } })
      await c.call('hosting.setSecret', { secret: 'testSK' })
      const input = await c.call('asset.import', { requestId: rid(), path: fileURLToPath(new URL('../../../packages/generation/src/providers/mock/fixtures/sample.mp4', import.meta.url)) })
      const host = studiod.spaces.get(spaceId)!
      for (const [prompt, status] of [['Reference clip', 'succeeded'], ['echo-hosted-error', 'failed']] as const) {
        const { jobId } = await c.call('generation.submit', { requestId: rid(), kind: 'video', prompt, inputs: [{ assetVersionId: input.assetVersionId }] })
        await expect.poll(async () => {
          clock += 5000
          await host.generation.pump()
          return (await c.call('generation.get', { jobId })).status
        }, { timeout: 5000 }).toBe(status)
        await expect.poll(() => tos.objects.size).toBe(0)
        const row = host.db.select().from(s.generationJobs).where(eq(s.generationJobs.id, jobId)).get()!
        const events = host.db.select().from(s.events).all()
        const view = await c.call('generation.get', { jobId })
        const persisted = JSON.stringify({ row, events, error: view.error })
        for (const forbidden of ['X-Tos-Signature', 'X-Tos-Credential', 'testAK', 'testSK', hostedEcho!]) expect(persisted.includes(forbidden)).toBe(false)
      }
      expect(hostedReads).toBe(2)
      expect(tos.requests.map(request => request.method)).toEqual(['PUT', 'GET', 'LIST', 'DELETE', 'PUT', 'GET', 'LIST', 'DELETE'])
      expect(tos.rejected).toBe(0)
      const posts = requests.filter(request => request.method === 'POST' && request.path.endsWith('/contents/generations/tasks'))
      expect(posts).toHaveLength(2)
      for (const post of posts) {
        const video = post.body.content.find((item: { type: string }) => item.type === 'video_url')
        expect(video.role).toBe('reference_video')
        expect(new URL(video.video_url.url).searchParams.has('X-Tos-Signature')).toBe(true)
      }
      for (const file of filesUnder(dir)) {
        const bytes = readFileSync(file)
        for (const forbidden of ['X-Tos-Signature', 'X-Tos-Credential', hostedEcho!]) expect(bytes.includes(Buffer.from(forbidden))).toBe(false)
      }
      expect(JSON.stringify(received).includes('X-Tos-Signature')).toBe(false)
      expect(logs.join('\n').includes('X-Tos-Signature')).toBe(false)
    } finally { await tos.close() }
  })

  it('settles an invalid pinned snapshot as unknown before sending a paid request', async () => {
    const c = await client()
    await c.call('providers.update', { config: config() })
    await c.call('events.subscribe', { spaceId })
    const host = studiod.spaces.get(spaceId)!
    await host.generation.stop()
    const { jobId } = await c.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'Invalid pin' })
    const job = host.db.select().from(s.generationJobs).where(eq(s.generationJobs.id, jobId)).get()!
    host.db.update(s.generationJobs).set({ params: { ...job.params as Record<string, unknown>, providerConfiguration: { ...config().providers[0], region: 'unregistered' } } }).where(eq(s.generationJobs.id, jobId)).run()
    expect(await finish(c, jobId)).toMatchObject({ status: 'unknown', error: { code: 'provider_config_invalid' } })
    expect(requests).toHaveLength(0)
  })
  it('catalog includes two Mock audio models and configured Ark audio models, and rejects submissions for unsupported models locally', async () => {
    const c = await client()
    await c.call('events.subscribe', { spaceId })
    const initial = await c.call('providers.list')
    expect(initial.agentIsolation).toBe(process.platform === 'darwin' ? 'sandbox' : 'none')
    expect(initial.defaults.audio).toEqual({ provider: 'mock', model: 'mock-music-1' })
    expect(initial.providers.find((provider: { id: string }) => provider.id === 'mock').models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'mock-music-1', kind: 'audio', label: 'Mock 音乐' }),
      expect.objectContaining({ id: 'mock-sfx-1', kind: 'audio', label: 'Mock 音效' }),
    ]))
    const next = config()
    next.providers[0]!.audioModels = [{ id: 'seed-audio-invite', label: '音频邀测模型' }]
    next.defaults.audio = { provider: PROVIDER, model: 'seed-audio-invite' }
    const updated = await c.call('providers.update', { config: next })
    expect(updated.defaults.audio).toEqual(next.defaults.audio)
    expect(updated.providers.find((provider: { id: string }) => provider.id === PROVIDER).models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'seed-audio-invite', kind: 'audio', label: '音频邀测模型' }),
    ]))
    await expect(c.call('generation.submit', { requestId: rid(), kind: 'audio', prompt: '音乐' })).rejects.toMatchObject({ code: 'invalid_params' })
    expect(requests).toHaveLength(0)
    expect((await c.call('generation.usage')).audio).toBe(0)
  })

  it('adds music to an existing MiniMax account, delivers one audio version and enforces paid agent quota', async () => {
    const mock = createMockProvider({ latencyMs: 0 })
    const tone = await mock.submit({ operation: 'generate', kind: 'audio', model: 'mock-sfx-1', prompt: 'Tone', params: { duration: 1 }, inputs: [] }, { idempotencyKey: 'fixture' })
    const wav = await mock.download({ ref: tone.externalTaskId, outputIndex: 0 })
    let audio = Buffer.from(wav.data).toString('hex')
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ base_resp: { status_code: 0 }, data: { status: 2, audio }, extra_info: { music_duration: 1234 } }))
    vi.stubGlobal('fetch', fetcher)
    const c = await client()
    const providerId = 'studio-minimax'
    const model = 'music-3.0'
    const entry = { id: providerId, label: 'MiniMax', type: 'minimax', baseUrl: origin, imageModels: [{ id: 'image-01', label: 'Image' }], videoModels: [] }
    const before = await c.call('providers.update', { config: { providers: [entry], defaults: {} } })
    expect(before.providers.find((p: { id: string }) => p.id === providerId).models.map((m: { kind: string }) => m.kind)).toEqual(['image'])
    await c.call('providers.setKey', { providerId, apiKey: SECRET })
    const catalog = await c.call('providers.update', { config: {
      providers: [{ ...entry, audioModels: [{ id: model, label: 'Song' }] }],
      defaults: { audio: { provider: providerId, model } }, limits: { dailyAudio: 1 },
    } })
    expect(catalog.defaults.audio).toEqual({ provider: providerId, model })
    expect(catalog.providers.find((p: { id: string }) => p.id === providerId)).toMatchObject({
      hasKey: true, models: [{ kind: 'image' }, { id: model, kind: 'audio', operations: ['generate'], paramsSchema: { properties: {
        lyrics: { type: 'string' }, instrumental: { default: false }, format: { default: 'mp3' },
      } } }],
    })
    await c.call('events.subscribe', { spaceId })
    await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'song', kind: 'audio', prompt: 'Piano' }] })
    const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')!
    const slotId = main((await c.call('canvas.get')).nodes[0]).slotId
    const { sessionId } = await c.call('session.create', { requestId: rid(), title: 'Music' })
    await c.call('session.sendMessage', { requestId: rid(), sessionId, text: 'Generate music', refs: [] })
    await until(() => agentToken !== undefined)
    const agent = await client(agentToken!)
    const request = { requestId: rid(), kind: 'audio', prompt: 'Piano', params: { instrumental: true, format: 'wav' }, targets: [{ outputIndex: 0, kind: 'slot', slotId }] }
    const job = await agent.call('generation.submit', request)
    expect(await agent.call('generation.submit', request)).toEqual(job)
    expect(await finish(c, job.jobId)).toMatchObject({ status: 'succeeded', outputs: [{ delivery: { status: 'delivered', slotId } }] })
    const db = studiod.spaces.get(spaceId)!.db
    const versions = db.select().from(s.assetVersions).all()
    expect(versions).toMatchObject([{ sourceJobId: job.jobId, mime: 'audio/wav', durationMs: 1000 }])
    expect(main((await c.call('canvas.get')).nodes[0])).toMatchObject({ slotId, contentType: 'audio', content: { type: 'asset', assetVersionId: versions[0]!.id } })
    expect(await c.call('generation.usage')).toMatchObject({ audio: 1, agent: { audio: 1 } })
    await expect(agent.call('generation.submit', { ...request, requestId: rid() })).rejects.toMatchObject({ code: 'quota_exceeded' })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(fetcher.mock.calls[0]?.[0]).toBe(`${origin}/v1/music_generation`)
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(`Bearer ${SECRET}`)
    audio = '494433'
    const corrupt = await c.call('generation.submit', { requestId: rid(), kind: 'audio', prompt: 'Flute' })
    expect(await finish(c, corrupt.jobId)).toMatchObject({ status: 'failed', error: { data: { reason: 'generation.output_type_invalid' } } })
    expect(db.select().from(s.assetVersions).all()).toEqual(versions)
    expect(db.select().from(s.blobs).all()).toHaveLength(1)
    expectNoPersistedSecret()
  })

  it('consecutive UI paid submissions bypass Agent daily limits; total and Agent usage are returned separately', async () => {
    const c = await client()
    const next = config()
    await c.call('events.subscribe', { spaceId })
    next.limits.dailyImage = 1
    await c.call('providers.update', { config: next })
    await c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET })
    for (let i = 0; i < 2; i++) {
      const { jobId } = await c.call('generation.submit', { requestId: rid(), kind: 'image', prompt: `界面图片 ${i}` })
      expect(await finish(c, jobId)).toMatchObject({ status: 'succeeded' })
    }
    expect(await c.call('generation.usage')).toMatchObject({ image: 2, video: 0, audio: 0, agent: { image: 0, video: 0, audio: 0 } })
  })

  it('stores, clears and routes a credential only for the service it was entered for', async () => {
    const c = await client()
    const first = config()
    await c.call('providers.update', { config: first })
    const entry = first.providers.find(provider => provider.id === PROVIDER)!
    const expected = { type: entry.type, baseUrl: entry.baseUrl }
    await c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET, expected })
    const changed = { data: { code: 'revision_conflict', reason: 'provider.changed' } }
    const moved = { ...first, providers: first.providers.map(provider => provider.id === PROVIDER ? { ...provider, baseUrl: `${origin}/moved`, region: undefined } : provider) }
    // The save that moves the service is already on its way when the key arrives
    const saving = c.call('providers.update', { config: moved })
    expect((await c.raw('providers.setKey', { providerId: PROVIDER, apiKey: 'typed-for-the-old-one', expected })).error).toMatchObject(changed)
    await saving
    for (const [method, params] of [
      ['providers.clearKey', { providerId: PROVIDER, expected }],
      ['providers.setKey', { providerId: PROVIDER, apiKey: 'typed-for-the-old-one', expected: { type: 'another', baseUrl: `${origin}/moved` } }],
      ['proxy.update', { scope: { kind: 'provider', providerId: PROVIDER }, mode: 'direct', expected }],
      ['proxy.clearSecret', { scope: { kind: 'provider', providerId: PROVIDER }, expected }],
    ] as const) expect((await c.raw(method, params)).error, method).toMatchObject(changed)
    expect(await options.secretStore!.get(PROVIDER)).toBe(SECRET)
    expect((await c.call('proxy.get')).providers).toEqual({})
    // An older window names no service and keeps working
    await c.call('providers.setKey', { providerId: PROVIDER, apiKey: 'newer' })
    expect(await options.secretStore!.get(PROVIDER)).toBe('newer')
  })

  it('a configuration save waits for a key that is still being stored', async () => {
    const c = await client()
    const other = await client()
    const first = config()
    await c.call('providers.update', { config: first })
    const entry = first.providers.find(provider => provider.id === PROVIDER)!
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const set = vi.spyOn(options.secretStore!, 'set').mockImplementationOnce(() => held)
    const key = c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET, expected: { type: entry.type, baseUrl: entry.baseUrl } })
    await until(() => set.mock.calls.length === 1)
    const save = other.call('providers.update', { config: { ...first, providers: first.providers.map(provider => provider.id === PROVIDER ? { ...provider, baseUrl: `${origin}/moved` } : provider) } })
    const baseUrl = async () => (await other.call('providers.list')).providers.find((provider: { id: string }) => provider.id === PROVIDER).baseUrl
    expect(await baseUrl()).toBe(entry.baseUrl)
    release()
    await Promise.all([key, save])
    expect(await baseUrl()).toBe(`${origin}/moved`)
  })

  it('concurrent configuration updates during key status reads still yield catalog models and defaults from the same snapshot', async () => {
    const reader = await client()
    const writer = await client()
    const before = await writer.call('providers.update', { config: config('old', true) })
    let entered!: () => void
    let release!: () => void
    const blocked = new Promise<void>(resolve => { entered = resolve })
    const barrier = new Promise<void>(resolve => { release = resolve })
    const has = options.secretStore!.has
    vi.spyOn(options.secretStore!, 'has').mockImplementationOnce(async id => {
      entered()
      await barrier
      return has(id)
    })

    const pending = reader.call('providers.list')
    await blocked
    const updated = await writer.call('providers.update', { config: config('new', true) }).finally(release)

    expect(await pending).toEqual(before)
    expect(updated).toMatchObject({
      defaults: config('new', true).defaults,
      providers: expect.arrayContaining([expect.objectContaining({
        id: PROVIDER,
        models: [expect.objectContaining({ id: 'test-image-new' }), expect.objectContaining({ id: 'test-video-new' })],
      })]),
    })
    expect(await reader.call('providers.list')).toEqual(updated)
  })

  it('returns known-model notices through the gateway only when the caller asks for them', async () => {
    const c = await client()
    const notices = (catalog: unknown) => JSON.stringify(catalog).match(/"notice":/g)?.length ?? 0
    expect(notices(await c.call('providers.list'))).toBe(0)
    expect(notices(await c.call('providers.list', {}))).toBe(0)
    expect(notices(await c.call('providers.update', { config: config() }))).toBe(0)
    expect(notices(await c.call('providers.list', { includeNotices: true }))).toBe(8)
    expect(notices(await c.call('providers.update', { config: config(), includeNotices: true }))).toBe(8)
    expect((await c.raw('providers.list', { includeNotices: 'yes' })).error?.data?.code).toBe('invalid_params')
  })

  it('UI configures and generates images; Agents only read the catalog; keys never enter responses, logs, databases or outputs', async () => {
    const c = await client()
    const observer = await client()
    const catalog = await c.call('providers.update', { config: config() })
    expect(catalog).toMatchObject({ defaults: { image: { provider: PROVIDER, model: 'test-image' } } })
    expect(catalog.providers.find((p: { id: string }) => p.id === PROVIDER)).toMatchObject({ hasKey: false })
    await until(() => observer.notifications.some(n => n.method === 'events.providersChanged'))
    expect(observer.notifications.find(n => n.method === 'events.providersChanged')?.params).toEqual({})

    expect(await c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET })).toEqual({ providerId: PROVIDER, hasKey: true })
    await until(() => observer.notifications.filter(n => n.method === 'events.providersChanged').length === 2)
    const list = await c.call('providers.list')
    expect(list.providers.find((p: { id: string }) => p.id === PROVIDER)).toMatchObject({
      hasKey: true, models: [{ id: 'test-image', kind: 'image', paramsSchema: { type: 'object' } }],
    })
    const invalid = await c.raw('providers.setKey', { providerId: PROVIDER, apiKey: { [SECRET]: SECRET } })
    expect(invalid.error?.data?.code).toBe('invalid_params')
    expect(JSON.stringify(invalid)).not.toContain(SECRET)
    expect(await options.secretStore!.get(PROVIDER)).toBe(SECRET)

    await c.call('events.subscribe', { spaceId })
    await c.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'image', kind: 'image', x: 0, y: 0, w: 320, h: 320, prompt: '远山' }] })
    const [node] = (await c.call('canvas.get')).nodes
    const main = node.slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')
    const { jobId } = await c.call('generation.submit', { requestId: rid(), kind: 'image', prompt: '远山', targets: [{ outputIndex: 0, kind: 'slot', slotId: main.slotId }] })
    expect(await finish(c, jobId)).toMatchObject({ status: 'succeeded', outputs: [{ delivery: { status: 'delivered', slotId: main.slotId } }] })
    expect((await c.call('canvas.get')).nodes[0].slots.find((slot: { slotKey: string }) => slot.slotKey === 'main')).toMatchObject({ content: { type: 'asset' } })
    expect(requests.find(r => r.path.endsWith('/images/generations'))).toMatchObject({ authorization: `Bearer ${SECRET}`, body: { model: 'test-image', prompt: '远山' } })

    const { sessionId } = await c.call('session.create', { requestId: rid(), title: '检查模型目录' })
    await c.call('session.sendMessage', { requestId: rid(), sessionId, text: '列出模型', refs: [] })
    await until(() => agentToken !== undefined)
    const a = await client(agentToken!)
    expect(await a.call('providers.list')).toEqual(list)
    for (const method of ['providers.setKey', 'providers.clearKey', 'providers.update', 'providers.test']) {
      expect((await a.raw(method, method === 'providers.update' ? { config: config() } : { providerId: PROVIDER, ...(method === 'providers.setKey' ? { apiKey: SECRET } : {}) })).error?.data?.code).toBe('forbidden')
    }
    const failed = await c.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'echo-key-error' })
    expect(await finish(c, failed.jobId)).toMatchObject({ status: 'failed' })
    await c.call('generation.get', { jobId: failed.jobId })
    await until(() => c.notifications.some(n => n.method === 'events.event'))
    expectNoPersistedSecret()

    expect(await c.call('providers.clearKey', { providerId: PROVIDER })).toEqual({ providerId: PROVIDER, hasKey: false })
    await until(() => observer.notifications.filter(n => n.method === 'events.providersChanged').length === 3)
    expect(observer.notifications.filter(n => n.method === 'events.providersChanged').every(n => JSON.stringify(n.params) === '{}')).toBe(true)
    expect(a.notifications).toEqual([])
    expect((await a.call('providers.list')).providers.find((p: { id: string }) => p.id === PROVIDER).hasKey).toBe(false)
    expect(await options.secretStore!.get(PROVIDER)).toBeUndefined()
  })

  it('after a lost submission response, restart only confirms results until unknown; partial image success delivers existing outputs and marks missing indices', async () => {
    const c = await client()
    await c.call('providers.update', { config: config() })
    await c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET })
    await c.call('events.subscribe', { spaceId })
    const dropped = await c.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'drop-response' })
    await studiod.spaces.get(spaceId)!.generation.pump()
    expect((await c.call('generation.get', { jobId: dropped.jobId })).status).toBe('running')
    expect(requests.filter(r => r.method === 'POST' && r.body.prompt === 'drop-response')).toHaveLength(1)

    await studiod.stop('user_quit')
    studiod = await startStudiod(options)
    const restored = await client()
    await restored.call('events.subscribe', { spaceId })
    let unknown
    for (let i = 0; i < 15; i++) {
      clock += 60_000
      await studiod.spaces.get(spaceId)!.generation.pump()
      unknown = await restored.call('generation.get', { jobId: dropped.jobId })
      if (unknown.status !== 'running') break
    }
    expect(unknown).toMatchObject({ status: 'unknown', outputs: [], error: { code: 'retries_exhausted' } })
    expect(requests.filter(r => r.method === 'POST' && r.body.prompt === 'drop-response')).toHaveLength(1)

    const partial = await restored.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'partial', params: { n: 2 } })
    expect(await finish(restored, partial.jobId)).toMatchObject({
      status: 'succeeded',
      outputs: [{ outputIndex: 0, delivery: { status: 'delivered' } }],
      missingOutputIndexes: [1],
      targets: [{ outputIndex: 0, status: 'delivered' }, { outputIndex: 1, status: 'no_output' }],
    })
    // Placeholders (RFC 0047): the unknown job's and the missing output's stay empty, the delivered one holds the image
    const placeholders = [...dropped.bindings, ...partial.bindings].map(binding => (binding.target as { nodeId: string }).nodeId)
    const nodes = (await restored.call('canvas.get')).nodes as NodeView[]
    expect(nodes.map(node => node.nodeId).sort()).toEqual([...placeholders].sort())
    expect(placeholders.map(id => nodes.find(node => node.nodeId === id)!.slots[0]!.content.type)).toEqual(['empty', 'asset', 'empty'])
    expect(requests.filter(r => r.method === 'POST' && r.body.prompt === 'partial')).toHaveLength(1)
    expectNoPersistedSecret()
  })

  it('queued and running image and video jobs retain original configuration across restart after endpoint and model changes under the same ID; new jobs use new defaults', async () => {
    const c = await client()
    await c.call('providers.update', { config: config('old', true) })
    await c.call('providers.setKey', { providerId: PROVIDER, apiKey: SECRET })
    await c.call('events.subscribe', { spaceId })
    const host = studiod.spaces.get(spaceId)!
    const oldJobs: string[] = []
    for (const kind of ['image', 'video'] as const) {
      oldJobs.push((await c.call('generation.submit', { requestId: rid(), kind, prompt: `running-${kind}` })).jobId)
    }
    await host.generation.pump()
    await host.generation.stop()
    for (const jobId of oldJobs) expect((await c.call('generation.get', { jobId })).status).toBe('running')
    for (const kind of ['image', 'video'] as const) {
      const job = await c.call('generation.submit', { requestId: rid(), kind, prompt: `queued-${kind}` })
      oldJobs.push(job.jobId)
      expect((await c.call('generation.get', { jobId: job.jobId })).status).toBe('queued')
    }

    await c.call('providers.update', { config: config('new', true) })
    const newJobs: string[] = []
    for (const kind of ['image', 'video'] as const) {
      newJobs.push((await c.call('generation.submit', { requestId: rid(), kind, prompt: `new-${kind}` })).jobId)
    }
    for (const [version, jobs] of [['old', oldJobs], ['new', newJobs]] as const) {
      for (const jobId of jobs) {
        const job = host.db.select().from(s.generationJobs).where(eq(s.generationJobs.id, jobId)).get()!
        expect(job).toMatchObject({ provider: PROVIDER, model: `test-${job.kind}-${version}`, params: { providerConfiguration: config(version, true).providers[0] } })
      }
    }

    await studiod.stop('user_quit')
    studiod = await startStudiod(options)
    const restored = await client()
    await restored.call('events.subscribe', { spaceId })
    expect(await restored.call('providers.list')).toMatchObject({ defaults: config('new', true).defaults })
    for (const jobId of [...oldJobs, ...newJobs]) expect(await finish(restored, jobId)).toMatchObject({ status: 'succeeded' })
    const latest = await restored.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'after-restart' })
    expect(await finish(restored, latest.jobId)).toMatchObject({ status: 'succeeded' })

    const submissions = requests.filter(r => r.method === 'POST')
    for (const kind of ['image', 'video'] as const) {
      const old = submissions.filter(r => r.body.model === `test-${kind}-old`)
      const current = submissions.filter(r => r.body.model === `test-${kind}-new`)
      expect(old).toHaveLength(2)
      expect(old.every(r => r.path.startsWith('/old/'))).toBe(true)
      expect(current).toHaveLength(kind === 'image' ? 2 : 1)
      expect(current.every(r => r.path.startsWith('/new/'))).toBe(true)
    }
    const oldPolls = requests.filter(r => r.method === 'GET' && r.path.includes('/contents/generations/tasks/old-video-'))
    expect(oldPolls).toHaveLength(2)
    expect(oldPolls.every(r => r.path.startsWith('/old/'))).toBe(true)
    expectNoPersistedSecret()
  })
})
