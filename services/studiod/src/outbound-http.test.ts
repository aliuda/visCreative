import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttp, type IncomingMessage, type Server } from 'node:http'
import https, { createServer as createHttps } from 'node:https'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LookupFunction } from 'node:net'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import ProxyAgent from 'undici/lib/dispatcher/proxy-agent.js'
import Agent from 'undici/lib/dispatcher/agent.js'
import { builtinProviderTypes, providerTransportError } from '@vis/generation'
import { createFfmpegMedia } from '@vis/assets'
import type { HostingConfig } from '@vis/protocol'
import { createLoopbackTls } from '../../../scripts/testing/loopback-tls'
import { agentProxySupported, createOutboundHttp, environmentProxyApplies, isLoopbackHost, ProxyUnavailableError, type OutboundHttp } from './outbound-http'
import { createMemorySecretStore, type SecretStore } from './secret-store'
import { createProviderManager } from './providers'
import { createHostingManager } from './hosting'
import { saveHostingConfig } from './hosting-config'
import { verify as verifyTos } from './testing/fake-tos'
import { uploadTosFile } from './tos-upload'

const USER = 'proxy user'
const PASSWORD = 'p@ss:w/rd-fixture-password'
const ENCODED = `${encodeURIComponent(USER)}:${encodeURIComponent(PASSWORD)}`
const BASIC = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`
const BUCKET_HOST = 'reference-clips.tos-cn-beijing.volces.com'
const sockets = new Set<Socket>()
const tls = createLoopbackTls()
let tlsDir: string

type ProxyLog = { authorities: string[]; auth: (string | undefined)[] }
/** `open` holds the client side of every CONNECT the proxy has not seen closed yet. */
type FakeProxy = ProxyLog & { server: Server; url: string; reset(): void; silent: boolean; open: Set<Socket> }

function track(server: Server) {
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
  })
}
async function listen(server: Server) {
  track(server)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

/** A CONNECT proxy that tunnels every authority to one local server, so real hostnames never leave the machine. */
async function fakeProxy(options: { secure?: boolean; auth?: boolean; upstream(authority: string): number }): Promise<FakeProxy> {
  const server = options.secure ? createHttps({ key: tls.key, cert: tls.cert }) : createHttp()
  const proxy: FakeProxy = {
    server, url: '', authorities: [], auth: [], silent: false, open: new Set(),
    reset() { proxy.authorities.length = 0; proxy.auth.length = 0 },
  }
  server.on('request', (_: IncomingMessage, res) => res.writeHead(405).end())
  server.on('connect', (request: IncomingMessage, client: Socket, head: Buffer) => {
    proxy.authorities.push(request.url!)
    proxy.auth.push(request.headers['proxy-authorization'])
    proxy.open.add(client)
    // A CONNECT socket is half-open after the handshake: the client hanging up shows as 'end' first.
    client.once('end', () => proxy.open.delete(client))
    client.once('close', () => proxy.open.delete(client))
    if (proxy.silent) return
    if (options.auth && request.headers['proxy-authorization'] !== BASIC) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n')
      return
    }
    const upstream = connect(options.upstream(request.url!), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(client).pipe(upstream)
    })
    sockets.add(upstream)
    upstream.once('close', () => { sockets.delete(upstream); client.destroy() })
    upstream.on('error', () => client.destroy())
    client.once('close', () => upstream.destroy())
  })
  const port = await listen(server)
  // A TLS proxy is addressed by name: its certificate covers localhost.
  proxy.url = options.secure ? `https://localhost:${port}` : `http://127.0.0.1:${port}`
  return proxy
}

// Resolves only test names; anything else fails, so a routing mistake cannot reach a real service.
const lookup: LookupFunction = (hostname, options, callback) => {
  const local = hostname === 'localhost' || hostname.endsWith('.example.test')
  if (!local) { callback(Object.assign(new Error('Test resolver refused a hostname'), { code: 'ENOTFOUND' }), '', 4); return }
  if ((options as { all?: boolean }).all) (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, [{ address: '127.0.0.1', family: 4 }])
  else callback(null, '127.0.0.1', 4)
}
const testConnect = { ca: tls.ca, lookup, checkServerIdentity: () => undefined }

type OriginRequest = { method: string; path: string; host: string | undefined; proxyAuthorization: string | undefined }
const originRequests: OriginRequest[] = []
let releaseSlow: (() => void) | undefined
const origin = createHttps({ key: tls.key, cert: tls.cert }, (req, res) => {
  originRequests.push({ method: req.method!, path: req.url!, host: req.headers.host, proxyAuthorization: req.headers['proxy-authorization'] as string | undefined })
  req.resume()
  if (req.url === '/slow') { releaseSlow = () => res.end('slow'); return }
  if (req.url === '/to-loopback') { res.writeHead(302, { location: `https://127.0.0.1:${originPort}/ping` }).end(); return }
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end('{"data":[]}'); return }
  if (req.method === 'POST' && req.url === '/api/v3/contents/generations/tasks') { res.setHeader('content-type', 'application/json'); res.end('{"id":"proxied-task"}'); return }
  if (req.url === '/api/v3/contents/generations/tasks/proxied-task') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: 'succeeded', content: { video_url: `https://cdn.example.test:${originPort}/video.mp4` } }))
    return
  }
  if (req.url === '/video.mp4') { res.setHeader('content-type', 'video/mp4'); res.end(Buffer.from('fake video bytes')); return }
  res.end('pong')
})
let originPort: number

// A TOS look-alike behind the proxy: it verifies every signature against the real bucket host name.
const objects = new Map<string, Buffer>()
const tosRequests: string[] = []
let stallTos = false
const tos = createHttps({ key: tls.key, cert: tls.cert }, async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk))
    if (stallTos) { req.pause(); return }
  }
  const body = Buffer.concat(chunks)
  const url = new URL(req.url!, `https://${req.headers.host}`)
  if ('proxy-authorization' in req.headers || !verifyTos(req.method!, url, req.headers, body, 'testAK', 'testSK')) { res.writeHead(403).end(); return }
  const key = decodeURIComponent(url.pathname.slice(1))
  const method = url.searchParams.get('list-type') === '2' ? 'LIST' : req.method!
  tosRequests.push(method)
  if (method === 'PUT') { objects.set(key, body); res.writeHead(200).end(); return }
  if (method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); return }
  if (method === 'LIST') {
    const prefix = url.searchParams.get('prefix') ?? ''
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ Contents: [...objects.keys()].filter(name => name.startsWith(prefix)).map(Key => ({ Key })), IsTruncated: false }))
    return
  }
  if (objects.has(key)) res.end(objects.get(key))
  else res.writeHead(404).end()
})
let tosPort: number

let environmentProxy: FakeProxy
let userProxy: FakeProxy
let secureProxy: FakeProxy
const upstream = (authority: string) => authority.startsWith(`${BUCKET_HOST}:`) ? tosPort : originPort
const proxies = () => [environmentProxy, userProxy, secureProxy]
const connects = () => proxies().map(proxy => proxy.authorities.length)

beforeAll(async () => {
  tlsDir = mkdtempSync(join(tmpdir(), 'vis-outbound-tls-'))
  originPort = await listen(origin)
  tosPort = await listen(tos)
  environmentProxy = await fakeProxy({ upstream })
  userProxy = await fakeProxy({ auth: true, upstream })
  secureProxy = await fakeProxy({ secure: true, auth: true, upstream })
})
afterAll(async () => {
  for (const socket of sockets) socket.destroy()
  await Promise.all([origin, tos, ...proxies().map(proxy => proxy.server)].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  rmSync(tlsDir, { recursive: true, force: true })
})

const GLOBAL_DISPATCHER = [Symbol.for('undici.globalDispatcher.2'), Symbol.for('undici.globalDispatcher.1')]
let dir: string
let secrets: SecretStore
let outbound: OutboundHttp
let providers: Set<string>
let restoreEnvironment: (() => Promise<void>) | undefined
const installed: { close(): Promise<void> }[] = []

/** Stands in for Node's startup globals: what fetch and node:https use when no service rule applies. */
function installEnvironment(dispatcher: InstanceType<typeof Agent> | InstanceType<typeof ProxyAgent>, agent: https.Agent) {
  const global = globalThis as Record<symbol, unknown>
  for (const symbol of GLOBAL_DISPATCHER) global[symbol] = dispatcher
  https.globalAgent = agent
  installed.push(dispatcher)
}
/** What Node installs at startup when the launcher sets NODE_USE_ENV_PROXY=1 with HTTPS_PROXY pointing at the environment proxy. */
function simulateEnvironmentProxy() {
  installEnvironment(
    new ProxyAgent({ uri: environmentProxy.url, requestTls: testConnect as never }),
    new https.Agent({ ...testConnect, proxyEnv: { HTTPS_PROXY: environmentProxy.url } }),
  )
}

beforeEach(() => {
  const global = globalThis as Record<symbol, unknown>
  const previous = GLOBAL_DISPATCHER.map(symbol => global[symbol])
  const previousAgent = https.globalAgent
  restoreEnvironment = async () => {
    GLOBAL_DISPATCHER.forEach((symbol, index) => { global[symbol] = previous[index] })
    https.globalAgent = previousAgent
    await Promise.allSettled(installed.splice(0).map(dispatcher => dispatcher.close()))
  }
  // A launcher without proxy variables: plain direct connections, through the test resolver so nothing leaves the machine.
  installEnvironment(new Agent({ connect: testConnect as never }), new https.Agent(testConnect))

  dir = mkdtempSync(join(tmpdir(), 'vis-outbound-'))
  secrets = createMemorySecretStore()
  providers = new Set(['ark-main', 'openai-main'])
  outbound = createOutboundHttp({ dataDir: dir, secrets, providerExists: id => providers.has(id), connect: testConnect })
  originRequests.length = 0
  tosRequests.length = 0
  objects.clear()
  stallTos = false
  for (const proxy of proxies()) { proxy.reset(); proxy.silent = false }
})
afterEach(async () => {
  await outbound.close()
  await restoreEnvironment?.()
  restoreEnvironment = undefined
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

const ark = { kind: 'provider', providerId: 'ark-main' } as const
/** The store account studiod uses for a scope in this data directory. */
const account = (name: string, dataDir = dir) => `${createHash('sha256').update((process.platform === 'win32' ? realpathSync.native : realpathSync)(dataDir)).digest('hex').slice(0, 16)}:${name}`
const record = (origin: string, credential = ENCODED) => JSON.stringify({ v: 1, origin, credential })
const authenticated = (proxy: FakeProxy) => proxy.url.replace('://', `://${ENCODED}@`)
// A fresh host per request: pools keep tunnels alive per origin, and every counted request should open its own CONNECT.
let hosts = 0
const target = (host = `origin-${++hosts}.example.test`) => `https://${host}:${originPort}/ping`
async function text(fetcher: typeof fetch, url = target()) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(4000) })
  return response.text()
}
function delta(before: number[]) {
  return connects().map((count, index) => count - before[index]!)
}
/** A request refused inside the dispatcher reaches the adapter as a fetch failure whose cause maps to a proxy failure. */
async function refused(request: Promise<unknown>) {
  const failure = await request.then(() => undefined, (error: unknown) => error)
  expect(providerTransportError('rejected', 'Cannot reach the generation service', failure)).toMatchObject({ reason: 'generation.transport_proxy' })
}
/**
 * Makes every save of proxy.json fail, on Windows too: a read-only directory still accepts new files there, but no platform
 * renames a file over a directory. Returns the undo.
 */
function blockConfigSaves() {
  const path = join(dir, 'proxy.json')
  const saved = existsSync(path) ? readFileSync(path) : undefined
  rmSync(path, { force: true })
  mkdirSync(path)
  return () => {
    rmSync(path, { recursive: true, force: true })
    if (saved) writeFileSync(path, saved)
  }
}
function restart(extra: Partial<Parameters<typeof createOutboundHttp>[0]> = {}) {
  outbound = createOutboundHttp({ dataDir: dir, secrets, providerExists: id => providers.has(id), connect: testConnect, ...extra })
  return outbound
}

describe('loopback destinations', () => {
  it.each([
    'localhost', 'LOCALHOST.', 'api.localhost', '127.0.0.1', '127.255.1.9', '0.0.0.0', '[::1]', '::1', '0:0:0:0:0:0:0:1', '::',
    '[::ffff:127.0.0.1]', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f12:3456', '::ffff:0.0.0.0',
  ])('treats %s as this machine', host => { expect(isLoopbackHost(host)).toBe(true) })

  it.each(['example.com', 'localhost.example.com', '128.0.0.1', '198.51.100.7', '::2', '::ffff:8.8.8.8', '2001:db8::1', 'fe80::1', '1.2.3.4.5'])('routes %s normally', host => {
    expect(isLoopbackHost(host)).toBe(false)
  })

  it('supports agent proxies only from Node 24.5', () => {
    expect(['24.0.0', '24.4.1'].map(version => agentProxySupported(version))).toEqual([false, false])
    expect(['24.5.0', '24.22.2', '26.13.0'].map(version => agentProxySupported(version))).toEqual([true, true, true])
  })
})

describe('outbound routing precedence (RFC 0056)', () => {
  it('connects directly without settings or environment proxy', async () => {
    const before = connects()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(delta(before)).toEqual([0, 0, 0])
  })

  it('falls back to the launcher environment proxy, then lets the global proxy and service rules override it', async () => {
    simulateEnvironmentProxy()
    let before = connects()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(delta(before)).toEqual([1, 0, 0])

    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}/` })
    before = connects()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(await text(outbound.fetchFor({ kind: 'hosting' }))).toBe('pong')
    expect(delta(before)).toEqual([0, 2, 0])
    expect(userProxy.auth.slice(-2)).toEqual([BASIC, BASIC])

    await outbound.update({ scope: ark, mode: 'direct' })
    before = connects()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(delta(before)).toEqual([0, 0, 0])

    await outbound.update({ scope: ark, mode: 'custom', url: `https://${ENCODED}@${secureProxy.url.slice('https://'.length)}` })
    before = connects()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(await text(outbound.fetchFor({ kind: 'provider', providerId: 'openai-main' }))).toBe('pong')
    expect(delta(before)).toEqual([0, 1, 1])
    expect(secureProxy.auth.at(-1)).toBe(BASIC)

    await outbound.update({ scope: { kind: 'global' }, mode: 'inherit' })
    before = connects()
    expect(await text(outbound.fetchFor({ kind: 'provider', providerId: 'openai-main' }))).toBe('pong')
    expect(delta(before)).toEqual([1, 0, 0])
    expect(originRequests.every(request => request.proxyAuthorization === undefined)).toBe(true)
  })

  it('sends telemetry through the global proxy, else the environment, and never through the rule of a service (RFC 0063)', async () => {
    const telemetry = outbound.fetchFor({ kind: 'telemetry' })
    simulateEnvironmentProxy()
    for (const scope of [ark, { kind: 'hosting' } as const]) await outbound.update({ scope, mode: 'custom', url: `https://${ENCODED}@${secureProxy.url.slice('https://'.length)}` })
    let before = connects()
    expect(await text(telemetry)).toBe('pong')
    expect(delta(before)).toEqual([1, 0, 0])
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    before = connects()
    expect(await text(telemetry)).toBe('pong')
    expect(delta(before)).toEqual([0, 1, 0])
    expect(userProxy.auth.at(-1)).toBe(BASIC)
    // A configured proxy that cannot be used stops the request; going around it is never the fallback
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: userProxy.url })
    await outbound.clearSecret({ scope: { kind: 'global' } })
    before = connects()
    await expect(text(telemetry)).rejects.toThrow()
    expect(delta(before)[0]).toBe(0)
  })

  it('keeps loopback destinations and redirects to them off every proxy', async () => {
    simulateEnvironmentProxy()
    await outbound.update({ scope: ark, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    const before = connects()
    for (const host of ['localhost', '127.0.0.1', '[::ffff:127.0.0.1]']) {
      if (host.startsWith('[')) continue // The loopback server listens on IPv4; the mapped form is covered by the unit cases.
      expect(await text(outbound.fetchFor(ark), target(host))).toBe('pong')
    }
    expect(delta(before)).toEqual([0, 0, 0])
    expect(await text(outbound.fetchFor(ark), `https://origin.example.test:${originPort}/to-loopback`)).toBe('pong')
    // Only the first hop used the proxy; the redirect to 127.0.0.1 went direct.
    expect(delta(before)).toEqual([0, 1, 0])
    expect(originRequests.map(request => request.path).slice(-2)).toEqual(['/to-loopback', '/ping'])
  })

  it('reports a rejected proxy login as a proxy failure with its status and never reaches the origin', async () => {
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: userProxy.url })
    const failure = await outbound.fetchFor(ark)(target()).catch((error: unknown) => error)
    expect(providerTransportError('rejected', 'Cannot reach the generation service', failure)).toMatchObject({ reason: 'generation.transport_proxy', params: { httpStatus: 407 } })
    expect(originRequests).toEqual([])
  })

  it('lets in-flight requests finish on a superseded proxy while new requests follow the new rule', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    const slow = outbound.fetchFor(ark)(target().replace('/ping', '/slow'))
    await vi.waitFor(() => { expect(releaseSlow).toBeDefined() })
    await outbound.update({ scope: ark, mode: 'direct' })
    const before = connects()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(delta(before)).toEqual([0, 0, 0])
    releaseSlow!()
    releaseSlow = undefined
    expect(await (await slow).text()).toBe('slow')
  })

  it('cuts requests still running on a superseded proxy at shutdown', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    const slow = outbound.fetchFor(ark)(target().replace('/ping', '/slow'))
    await vi.waitFor(() => { expect(releaseSlow).toBeDefined() })
    await outbound.update({ scope: ark, mode: 'direct' })
    // Attached first: shutdown now waits for the superseded pool's sockets, and the request fails meanwhile.
    const failed = expect(slow).rejects.toThrow()
    await outbound.close()
    await failed
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) })
    releaseSlow!()
    releaseSlow = undefined
  })

  it('keeps a superseded proxy whose CONNECT is unanswered until shutdown, then cuts that tunnel', async () => {
    userProxy.silent = true
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    const settled = outbound.fetchFor(ark)(target()).then(() => 'answered', () => 'failed')
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(1) })
    await outbound.update({ scope: ark, mode: 'direct' })
    // Retiring the pool does not cut a request still on it.
    expect(await Promise.race([settled, new Promise(resolve => setTimeout(resolve, 100, 'pending'))])).toBe('pending')
    expect(userProxy.open.size).toBe(1)
    await outbound.close()
    expect(await settled).toBe('failed')
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) }, { timeout: 1000 })
  })

  it('destroys a superseded proxy once its last request ends', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    const slow = outbound.fetchFor(ark)(target().replace('/ping', '/slow'))
    await vi.waitFor(() => { expect(releaseSlow).toBeDefined() })
    await outbound.update({ scope: ark, mode: 'direct' })
    expect(userProxy.open.size).toBe(1)
    releaseSlow!()
    releaseSlow = undefined
    expect(await (await slow).text()).toBe('slow')
    // The kept-alive tunnel goes with the pool instead of idling at the proxy until shutdown.
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) }, { timeout: 1000 })
  })
})

describe('proxy settings and credentials', () => {
  it('keeps credentials out of proxy.json and status, and binds them to one proxy host', async () => {
    const status = await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: `HTTP://${ENCODED}@Proxy.Example.Test:8080/` })
    expect(status.hosting).toEqual({ mode: 'custom', origin: 'http://proxy.example.test:8080', hasSecret: true })
    const file = readFileSync(join(dir, 'proxy.json'), 'utf8')
    expect(JSON.parse(file)).toEqual({ global: null, hosting: { mode: 'custom', origin: 'http://proxy.example.test:8080', auth: true }, providers: {} })
    for (const leaked of [USER, PASSWORD, encodeURIComponent(PASSWORD), 'fixture-password']) {
      expect(file).not.toContain(leaked)
      expect(JSON.stringify(status)).not.toContain(leaked)
    }
    // The entry names the proxy host it was entered for and lives under this data directory's own account.
    expect(await secrets.get(account('hosting'))).toBe(record('http://proxy.example.test:8080'))
    expect(await secrets.has('hosting')).toBe(false)

    expect((await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: 'http://proxy.example.test:8080' })).hosting.hasSecret).toBe(true)
    expect(await secrets.get(account('hosting'))).toBe(record('http://proxy.example.test:8080'))
    expect((await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: 'http://other.example.test:8080' })).hosting.hasSecret).toBe(false)
    expect(await secrets.has(account('hosting'))).toBe(false)

    expect((await outbound.setSecret({ scope: { kind: 'hosting' }, origin: 'http://other.example.test:8080', username: USER, password: PASSWORD })).hosting).toEqual({ mode: 'custom', origin: 'http://other.example.test:8080', hasSecret: true })
    expect(await secrets.get(account('hosting'))).toBe(record('http://other.example.test:8080'))
    expect((await outbound.update({ scope: { kind: 'hosting' }, mode: 'direct' })).hosting).toEqual({ mode: 'direct', hasSecret: false })
    expect(await secrets.has(account('hosting'))).toBe(false)
    expect((await outbound.update({ scope: { kind: 'hosting' }, mode: 'inherit' })).hosting).toEqual({ mode: 'inherit', hasSecret: false })
  })

  it('refuses unknown services, missing addresses and invalid URLs with fixed reasons', async () => {
    await expect(outbound.update({ scope: { kind: 'provider', providerId: 'missing' }, mode: 'direct' })).rejects.toMatchObject({ details: { reason: 'provider.not_found' } })
    await expect(outbound.setSecret({ scope: { kind: 'global' }, origin: 'http://proxy.example.test', username: USER, password: PASSWORD })).rejects.toMatchObject({ details: { reason: 'proxy.not_configured' } })
    await expect(outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: `socks5://${ENCODED}@proxy.example.test` })).rejects.toMatchObject({ details: { reason: 'proxy.url_invalid' } })
    expect(await secrets.has(account('global'))).toBe(false)
  })

  it('leaves settings unchanged when the credential store fails and never echoes the credential', async () => {
    vi.spyOn(secrets, 'set').mockRejectedValue(new Error(`store rejected ${PASSWORD}`))
    const failure = await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: `http://${ENCODED}@proxy.example.test` }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ details: { reason: 'proxy.store_failed' } })
    expect(JSON.stringify(failure)).not.toContain('fixture-password')
    expect(String((failure as Error).message)).not.toContain('fixture-password')
    expect((await outbound.get()).global).toEqual({ mode: 'inherit', hasSecret: false })
  })

  it('reloads the stored credential after a restart and fails closed when the store cannot be read', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    await outbound.close()
    outbound = createOutboundHttp({ dataDir: dir, secrets, providerExists: id => providers.has(id), connect: testConnect })
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(userProxy.auth.at(-1)).toBe(BASIC)

    await outbound.close()
    const locked = { ...secrets, get: vi.fn(async () => { throw new Error(`locked ${PASSWORD}`) }) }
    outbound = createOutboundHttp({ dataDir: dir, secrets: locked, providerExists: id => providers.has(id), connect: testConnect })
    await outbound.initialize()
    const before = connects()
    const failure = await outbound.fetchFor(ark)(target()).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProxyUnavailableError)
    expect(providerTransportError('rejected', 'Cannot reach the generation service', failure)).toMatchObject({ reason: 'generation.transport_proxy' })
    expect(delta(before)).toEqual([0, 0, 0])
  })

  it('refuses a damaged proxy.json instead of routing around it', () => {
    writeFileSync(join(dir, 'proxy.json'), JSON.stringify({ global: { origin: 'http://user:secret@proxy.example.test', auth: false }, providers: {} }))
    expect(() => createOutboundHttp({ dataDir: dir, secrets, providerExists: () => true })).toThrow()
  })
})

describe('credential binding and atomic changes (RFC 0056)', () => {
  it('never sends a credential stored for another proxy host or another data directory', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    await outbound.close()
    // As if studiod stopped after storing a new host's login but before saving that host to proxy.json.
    await secrets.set(account('provider:ark-main'), record('http://198.51.100.7:3128'))
    restart()
    let before = connects()
    await refused(outbound.fetchFor(ark)(target()))
    expect(delta(before)).toEqual([0, 0, 0])
    await outbound.close()

    // A copy of this data directory elsewhere shares the system store but none of its entries.
    await secrets.set(account('provider:ark-main'), record(userProxy.url))
    const copy = mkdtempSync(join(tmpdir(), 'vis-outbound-copy-'))
    try {
      cpSync(join(dir, 'proxy.json'), join(copy, 'proxy.json'))
      restart({ dataDir: copy })
      before = connects()
      await refused(outbound.fetchFor(ark)(target()))
      await expect(outbound.uploadAgent(ark, new URL(`https://${BUCKET_HOST}/key`))).rejects.toBeInstanceOf(ProxyUnavailableError)
      expect(delta(before)).toEqual([0, 0, 0])
    } finally {
      await outbound.close()
      rmSync(copy, { recursive: true, force: true })
    }
    restart()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(userProxy.auth.at(-1)).toBe(BASIC)
  })

  it.runIf(process.platform === 'win32')('keeps one login for a Windows data directory however its path is spelled', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    await outbound.close()
    const canonical = realpathSync.native(dir)
    // Drive letter and every name in another case: NTFS opens the same directory.
    const respelled = canonical[0]!.toLowerCase() + canonical.slice(1).toUpperCase()
    expect(respelled).not.toBe(canonical)
    restart({ dataDir: respelled })
    userProxy.reset()
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(userProxy.auth).toEqual([BASIC])
  })

  it.runIf(process.platform === 'linux')('keeps POSIX data directories that differ only in case apart', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'vis-outbound-case-'))
    try {
      for (const name of ['data', 'DATA']) mkdirSync(join(parent, name))
      await outbound.close()
      restart({ dataDir: join(parent, 'data') })
      await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
      await outbound.close()
      cpSync(join(parent, 'data', 'proxy.json'), join(parent, 'DATA', 'proxy.json'))
      restart({ dataDir: join(parent, 'DATA') })
      const before = connects()
      await refused(outbound.fetchFor(ark)(target()))
      expect(delta(before)).toEqual([0, 0, 0])
    } finally {
      await outbound.close()
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('saves an address with its credentials in one call and refuses credentials entered for a replaced address', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: userProxy.url })
    // Another window points the service at a different proxy before this one submits its credentials.
    await outbound.update({ scope: ark, mode: 'custom', url: secureProxy.url })
    await expect(outbound.setSecret({ scope: ark, origin: userProxy.url, username: USER, password: PASSWORD })).rejects.toMatchObject({ details: { reason: 'proxy.origin_changed' } })
    expect(await secrets.has(account('provider:ark-main'))).toBe(false)
    expect((await outbound.get()).providers['ark-main']).toEqual({ mode: 'custom', origin: secureProxy.url, hasSecret: false })

    const credentials = { username: USER, password: PASSWORD }
    await Promise.all([
      outbound.update({ scope: ark, mode: 'custom', url: userProxy.url, credentials }),
      outbound.update({ scope: ark, mode: 'custom', url: secureProxy.url }),
    ])
    // The later save names another host without credentials, so the first host's login is gone with it.
    expect((await outbound.get()).providers['ark-main']).toEqual({ mode: 'custom', origin: secureProxy.url, hasSecret: false })
    expect(await secrets.has(account('provider:ark-main'))).toBe(false)

    expect((await outbound.update({ scope: ark, mode: 'custom', url: userProxy.url, credentials })).providers['ark-main']!.hasSecret).toBe(true)
    expect(await secrets.get(account('provider:ark-main'))).toBe(record(userProxy.url))
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(userProxy.auth.at(-1)).toBe(BASIC)
  })

  it('changes the rule of a service only while it is the one the author saw, also when it is replaced during the store write', async () => {
    let type = 'ark'
    restart({ providerMatches: (_id, expected) => expected.type === type && expected.baseUrl === 'https://ark.example.test' })
    const expected = { type: 'ark', baseUrl: 'https://ark.example.test' }
    const credentials = { username: USER, password: PASSWORD }
    const changed = { code: 'revision_conflict', details: { reason: 'provider.changed' } }
    await outbound.update({ scope: ark, mode: 'custom', url: userProxy.url, credentials, expected })
    const stored = await secrets.get(account('provider:ark-main'))
    const before = await outbound.get()
    type = 'other'
    for (const change of [{ mode: 'direct' as const }, { mode: 'custom' as const, url: secureProxy.url }, { mode: 'custom' as const, url: secureProxy.url, credentials }]) {
      await expect(outbound.update({ scope: ark, ...change, expected })).rejects.toMatchObject(changed)
    }
    await expect(outbound.clearSecret({ scope: ark, expected })).rejects.toMatchObject(changed)
    type = 'ark'
    const set = secrets.set
    vi.spyOn(secrets, 'set').mockImplementationOnce(async (...args) => { await set(...args); type = 'other' })
    await expect(outbound.update({ scope: ark, mode: 'custom', url: secureProxy.url, credentials: { ...credentials, username: 'other' }, expected })).rejects.toMatchObject(changed)
    expect(await outbound.get()).toEqual(before)
    expect(await secrets.get(account('provider:ark-main'))).toBe(stored)
    // Older windows and the other scopes name no service
    await outbound.update({ scope: ark, mode: 'direct' })
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: userProxy.url, expected })
  })

  it('a service cannot be replaced while its proxy login is being cleared', async () => {
    const services = createProviderManager({
      dataDir: dir, builtins: [], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } }, secrets: createMemorySecretStore(),
      media: createFfmpegMedia(), onChange: () => {},
    })
    const configured = (baseUrl: string) => services.update({
      providers: [{ id: 'ark-main', type: 'volcengine-ark', label: 'Ark', baseUrl, imageModels: [], videoModels: [], audioModels: [] }],
      defaults: {}, limits: { maxConcurrent: 1, dailyImage: 1, dailyVideo: 1, dailyAudio: 1 },
    })
    const expected = { type: 'volcengine-ark', baseUrl: 'https://first.example.test' }
    await configured(expected.baseUrl)
    restart({ providerExists: services.has, providerMatches: services.matches, holdProviders: services.hold })
    const login = { scope: ark, mode: 'custom' as const, url: authenticated(userProxy) }
    await outbound.update({ ...login, expected })
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const remove = secrets.delete
    const deleting = vi.spyOn(secrets, 'delete').mockImplementationOnce(async key => { await held; await remove(key) })
    const cleared = outbound.clearSecret({ scope: ark, expected })
    await vi.waitFor(() => expect(deleting).toHaveBeenCalledTimes(1))
    const replaced = configured('https://second.example.test')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(services.matches('ark-main', expected)).toBe(true)
    release()
    expect((await cleared).providers['ark-main']!.hasSecret).toBe(false)
    await replaced
    expect(services.matches('ark-main', expected)).toBe(false)
    // For the new service the old window has nothing to say
    await outbound.update(login)
    await expect(outbound.clearSecret({ scope: ark, expected })).rejects.toMatchObject({ details: { reason: 'provider.changed' } })
    expect((await outbound.get()).providers['ark-main']!.hasSecret).toBe(true)
  })

  it('puts the previous credential back when the settings cannot be saved', async () => {
    const hosting = { kind: 'hosting' } as const
    await outbound.update({ scope: hosting, mode: 'custom', url: authenticated(userProxy) })
    const saved = await secrets.get(account('hosting'))
    const other = { username: 'other user', password: 'other-password' }
    const unblock = blockConfigSaves()
    try {
      await expect(outbound.setSecret({ scope: hosting, origin: userProxy.url, ...other })).rejects.toMatchObject({ details: { reason: 'proxy.store_failed' } })
      expect(await secrets.get(account('hosting'))).toBe(saved)
      await expect(outbound.update({ scope: hosting, mode: 'custom', url: secureProxy.url, credentials: other })).rejects.toMatchObject({ details: { reason: 'proxy.store_failed' } })
      expect(await secrets.get(account('hosting'))).toBe(saved)
      // A fresh entry is removed again rather than left behind.
      await expect(outbound.update({ scope: ark, mode: 'custom', url: userProxy.url, credentials: other })).rejects.toMatchObject({ details: { reason: 'proxy.store_failed' } })
      expect(await secrets.has(account('provider:ark-main'))).toBe(false)
    } finally { unblock() }
    expect(JSON.parse(readFileSync(join(dir, 'proxy.json'), 'utf8')).hosting).toEqual({ mode: 'custom', origin: userProxy.url, auth: true })
    expect((await outbound.get()).hosting).toEqual({ mode: 'custom', origin: userProxy.url, hasSecret: true })
    expect(await text(outbound.fetchFor(hosting))).toBe('pong')
    expect(userProxy.auth.at(-1)).toBe(BASIC)
  })

  it('clears the store before the settings, and fails closed when only the store change lands', async () => {
    const hosting = { kind: 'hosting' } as const
    await outbound.update({ scope: hosting, mode: 'custom', url: authenticated(userProxy) })
    vi.spyOn(secrets, 'delete').mockRejectedValueOnce(new Error('store locked'))
    await expect(outbound.clearSecret({ scope: hosting })).rejects.toMatchObject({ details: { reason: 'proxy.store_failed' } })
    expect((await outbound.get()).hosting.hasSecret).toBe(true)
    expect(await text(outbound.fetchFor(hosting))).toBe('pong')

    const unblock = blockConfigSaves()
    try { await expect(outbound.clearSecret({ scope: hosting })).rejects.toThrow() } finally { unblock() }
    expect(await secrets.has(account('hosting'))).toBe(false)
    const before = connects()
    await refused(outbound.fetchFor(hosting)(target()))
    expect(delta(before)).toEqual([0, 0, 0])
  })

  it('reaches loopback destinations with a locked store and fails closed when a saved login is missing', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: authenticated(userProxy) })
    await outbound.close()
    const locked = { ...secrets, get: vi.fn(async () => { throw new Error('locked') }) }
    restart({ secrets: locked })
    expect(await text(outbound.fetchFor(ark), target('127.0.0.1'))).toBe('pong')
    expect(await outbound.uploadAgent({ kind: 'hosting' }, new URL(`https://127.0.0.1:${tosPort}/key`))).toBeInstanceOf(https.Agent)
    expect(locked.get).not.toHaveBeenCalled()
    await outbound.close()

    // proxy.json records a saved login, but the store no longer has it.
    await secrets.delete(account('provider:ark-main'))
    await secrets.delete(account('hosting'))
    restart()
    const before = connects()
    await refused(outbound.fetchFor(ark)(target()))
    await expect(outbound.uploadAgent({ kind: 'hosting' }, new URL(`https://${BUCKET_HOST}/key`))).rejects.toBeInstanceOf(ProxyUnavailableError)
    expect(delta(before)).toEqual([0, 0, 0])
  })

  it('refuses authenticated proxies and never reads the store while Node debug logging could print the login', async () => {
    await outbound.update({ scope: ark, mode: 'custom', url: authenticated(userProxy) })
    await outbound.close()
    const read = vi.spyOn(secrets, 'get')
    restart({ nativeDebug: () => true })
    await outbound.initialize()
    expect(read).not.toHaveBeenCalled()
    // Saving reads the entry it would replace, so it is refused as well.
    await expect(outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: authenticated(userProxy) })).rejects.toMatchObject({ details: { reason: 'proxy.store_failed' } })
    const before = connects()
    await refused(outbound.fetchFor(ark)(target()))
    await expect(outbound.uploadAgent(ark, new URL(`https://${BUCKET_HOST}/key`))).rejects.toBeInstanceOf(ProxyUnavailableError)
    expect(delta(before)).toEqual([0, 0, 0])
    expect(read).not.toHaveBeenCalled()
    // Without a login there is nothing for the log to reveal.
    await outbound.update({ scope: ark, mode: 'custom', url: environmentProxy.url })
    expect(await text(outbound.fetchFor(ark))).toBe('pong')
    expect(delta(before)).toEqual([1, 0, 0])
  })
})

describe('generation adapters through the proxy', () => {
  it('keeps the proxy refusal and its status in every built-in adapter without changing submit or poll classification', async () => {
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: userProxy.url })
    const media = { probe: async () => ({ kind: 'image', mime: 'image/png', width: 512, height: 512 }) } as never
    const failures: Record<string, unknown> = {}
    for (const type of builtinProviderTypes) {
      const models = (kind: string) => type.knownModels.filter(model => model.kind === kind).map(({ id, label }) => ({ id, label }))
      const model = type.knownModels.find(candidate => candidate.kind === 'image') ?? type.knownModels[0]!
      const providerId = `${type.type}-proxy`
      // The proxy refuses every CONNECT for want of a login, so no request goes past it.
      const adapter = type.create(
        { id: providerId, type: type.type, label: type.type, baseUrl: type.regions[0]!.baseUrl, imageModels: models('image'), videoModels: models('video'), audioModels: models('audio') },
        { getKey: async () => 'fixture-key', dataDir: dir, media, fetch: outbound.fetchFor({ kind: 'provider', providerId }) },
      )
      const submit = await adapter.submit({ operation: 'generate', kind: model.kind, model: model.id, prompt: 'A quiet harbor', params: {}, inputs: [] }, { idempotencyKey: `proxy-${type.type}` }).then(() => 'submitted', (error: unknown) => error)
      failures[type.type] = submit
    }
    for (const [type, failure] of Object.entries(failures)) {
      expect(failure, type).toMatchObject({ kind: 'timeout', reason: 'generation.transport_proxy', params: { httpStatus: 407 } })
    }
    expect(originRequests).toEqual([])
  })

  it('sends Ark submissions, polls and downloads through the global proxy once each, and keeps proxy settings out of the catalog', async () => {
    simulateEnvironmentProxy()
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    const providerSecrets = createMemorySecretStore()
    await providerSecrets.set('ark-main', 'ark-test-key')
    const manager = createProviderManager({
      dataDir: dir, builtins: [], defaults: {}, secrets: providerSecrets, outbound,
      media: { probe: async () => ({ width: 1280, height: 720, durationMs: 5000 }) } as never, providerTypes: builtinProviderTypes, onChange() {},
    })
    await manager.update({
      providers: [
        { id: 'ark-main', type: 'volcengine-ark', label: 'Ark', baseUrl: `https://ark.example.test:${originPort}/api/v3`, imageModels: [], videoModels: [{ id: 'doubao-seedance-2-0', label: 'Seedance' }], audioModels: [] },
        { id: 'openai-main', type: 'openai', label: 'OpenAI', baseUrl: `https://openai.example.test:${originPort}/v1`, imageModels: [{ id: 'gpt-image-2', label: 'Image' }], videoModels: [], audioModels: [] },
      ],
      defaults: {}, limits: { maxConcurrent: 3, dailyImage: 50, dailyVideo: 10, dailyAudio: 20 },
    })
    await providerSecrets.set('openai-main', 'openai-test-key')
    const before = connects()
    const adapter = manager.resolve('ark-main', undefined)!
    const { externalTaskId } = await adapter.submit({ operation: 'generate', kind: 'video', model: 'doubao-seedance-2-0', prompt: 'A quiet harbor', params: {}, inputs: [] }, { idempotencyKey: 'proxy-once' })
    const state = await adapter.getTask(externalTaskId)
    expect(state).toMatchObject({ state: 'succeeded' })
    const output = await adapter.download((state as { outputs: { outputIndex: number; ref: string }[] }).outputs[0]!)
    expect(Buffer.from(output.data as Uint8Array).toString()).toBe('fake video bytes')
    await manager.test('openai-main')
    // Tunnels may be reused per origin, so count requests at the origin and tunnels by which proxy carried them.
    const [environmentConnects, userConnects, secureConnects] = delta(before)
    expect([environmentConnects, secureConnects]).toEqual([0, 0])
    expect(userConnects).toBeGreaterThanOrEqual(3)
    expect(new Set(userProxy.authorities)).toEqual(new Set([`ark.example.test:${originPort}`, `cdn.example.test:${originPort}`, `openai.example.test:${originPort}`]))
    expect(originRequests.map(request => `${request.method} ${request.host?.split(':')[0]}${request.path}`)).toEqual([
      'POST ark.example.test/api/v3/contents/generations/tasks',
      'GET ark.example.test/api/v3/contents/generations/tasks/proxied-task',
      'GET cdn.example.test/video.mp4',
      'GET openai.example.test/v1/models',
    ])
    expect(originRequests.every(request => request.proxyAuthorization === undefined)).toBe(true)

    const catalog = JSON.stringify(await manager.list())
    const pinned = JSON.stringify(adapter.configuration)
    for (const leaked of [USER, PASSWORD, encodeURIComponent(PASSWORD), userProxy.url, 'proxy']) {
      expect(catalog).not.toContain(leaked)
      expect(pinned).not.toContain(leaked)
    }
  })
})

describe('TOS media hosting through the proxy', () => {
  const hostingConfig: HostingConfig = { type: 'tos', region: 'cn-beijing', bucket: 'reference-clips', accessKeyId: 'testAK', prefix: 'vis-creative/refs/' }
  async function hosting(extra: { uploadRequest?: Parameters<typeof createHostingManager>[0]['uploadRequest']; uploadStallMs?: number } = {}) {
    saveHostingConfig(dir, hostingConfig)
    const hostingSecrets = createMemorySecretStore()
    await hostingSecrets.set('tos', 'testSK')
    const manager = createHostingManager({ dataDir: dir, secrets: hostingSecrets, outbound, ...extra })
    await manager.initialize()
    return manager
  }
  const clip = () => {
    const path = join(dir, 'clip.mp4')
    writeFileSync(path, Buffer.alloc(64 * 1024, 7))
    return { key: 'job-1:0', path, mime: 'video/mp4' }
  }

  it('runs the connection test, the streaming upload and release through an authenticated proxy', async () => {
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    const manager = await hosting()
    expect(await manager.test()).toEqual({ ok: true })
    const signed = await manager.inputs.url(clip(), 600)
    expect(new URL(signed).host).toBe(BUCKET_HOST)
    expect([...objects.values()].map(object => object.length)).toEqual([64 * 1024])
    await manager.inputs.release('job-1')
    expect(objects.size).toBe(0)
    expect(tosRequests).toEqual(['PUT', 'GET', 'DELETE', 'PUT', 'LIST', 'DELETE'])
    expect(new Set(userProxy.authorities)).toEqual(new Set([`${BUCKET_HOST}:443`]))
    expect(userProxy.auth.every(value => value === BASIC)).toBe(true)
  })

  it('fails a proxied upload whose proxy never answers within the stall limit', async () => {
    userProxy.silent = true
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    const manager = await hosting({ uploadStallMs: 300 })
    const started = Date.now()
    await expect(manager.inputs.url(clip(), 600)).rejects.toMatchObject({ details: { reason: 'hosting.upload_failed' } })
    expect(Date.now() - started).toBeLessThan(3000)
    expect(objects.size).toBe(0)
    // The tunnel that never came up is closed, not left open at the proxy.
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) })
  })

  it('settles an upload cancelled while its proxy tunnel is still pending', async () => {
    userProxy.silent = true
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    const { path, mime } = clip()
    const controller = new AbortController()
    const upload = uploadTosFile({
      config: hostingConfig, secret: 'testSK', key: 'vis-creative/refs/cancelled', path, mime, date: new Date(), signal: controller.signal, stallMs: 60_000,
      agent: url => outbound.uploadAgent({ kind: 'hosting' }, url),
    })
    await vi.waitFor(() => { expect(userProxy.authorities).toEqual([`${BUCKET_HOST}:443`]) })
    controller.abort()
    await expect(upload).rejects.toThrow()
    expect(objects.size).toBe(0)
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) })
  })

  it.each(['abort', 'shutdown'] as const)('settles an empty upload at once on %s while its proxy tunnel is pending', async ending => {
    userProxy.silent = true
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: authenticated(userProxy) })
    const path = join(dir, 'empty.mp4')
    writeFileSync(path, '')
    const controller = new AbortController()
    const upload = uploadTosFile({
      config: hostingConfig, secret: 'testSK', key: 'vis-creative/refs/empty', path, mime: 'video/mp4', date: new Date(), signal: controller.signal, stallMs: 60_000,
      agent: url => outbound.uploadAgent({ kind: 'hosting' }, url),
    })
    const settled = upload.then(() => 'uploaded', () => 'failed')
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(1) })
    const started = Date.now()
    if (ending === 'abort') controller.abort()
    else await outbound.close()
    expect(await settled).toBe('failed')
    expect(Date.now() - started).toBeLessThan(1000)
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) }, { timeout: 1000 })
    expect(objects.size).toBe(0)
  })

  it('closes a pending proxy tunnel when studiod shuts down', async () => {
    userProxy.silent = true
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: authenticated(userProxy) })
    const { path, mime } = clip()
    const upload = uploadTosFile({
      config: hostingConfig, secret: 'testSK', key: 'vis-creative/refs/shutdown', path, mime, date: new Date(), stallMs: 60_000,
      agent: url => outbound.uploadAgent({ kind: 'hosting' }, url),
    })
    const settled = upload.then(() => 'uploaded', () => 'failed')
    await vi.waitFor(() => { expect(userProxy.authorities).toEqual([`${BUCKET_HOST}:443`]) })
    await outbound.close()
    await vi.waitFor(() => { expect(userProxy.open.size).toBe(0) })
    expect(await settled).toBe('failed')
  })

  it('uploads directly when forced, even with a launcher environment proxy', async () => {
    simulateEnvironmentProxy()
    await outbound.update({ scope: { kind: 'global' }, mode: 'custom', url: `http://${ENCODED}@${userProxy.url.slice('http://'.length)}` })
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'direct' })
    const agents: unknown[] = []
    // The bucket host cannot be served locally on port 443, so the request keeps its agent and signed Host but targets the fake.
    const manager = await hosting({
      uploadRequest: (url, options, listener) => {
        agents.push(options.agent)
        return https.request(`https://tos.example.test:${tosPort}${url.pathname}${url.search}`, { ...options, headers: { ...options.headers, host: BUCKET_HOST } }, listener)
      },
    })
    const before = connects()
    await manager.inputs.url(clip(), 600)
    expect(delta(before)).toEqual([0, 0, 0])
    expect(agents).toHaveLength(1)
    expect(agents[0]).toBeInstanceOf(https.Agent)
    expect(agents[0]).not.toBe(https.globalAgent)
    expect(tosRequests).toEqual(['PUT'])
  })

  it('refuses a proxied upload on Node releases that would silently ignore the proxy', async () => {
    await outbound.close()
    outbound = createOutboundHttp({ dataDir: dir, secrets, providerExists: () => true, connect: testConnect, nodeVersion: '24.4.0' })
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'custom', url: userProxy.url })
    await expect(outbound.uploadAgent({ kind: 'hosting' }, new URL(`https://${BUCKET_HOST}/key`))).rejects.toBeInstanceOf(ProxyUnavailableError)
    await outbound.update({ scope: { kind: 'hosting' }, mode: 'direct' })
    expect(await outbound.uploadAgent({ kind: 'hosting' }, new URL(`https://${BUCKET_HOST}/key`))).toBeInstanceOf(https.Agent)
  })

  it('refuses an inherited upload on those releases while the launcher proxy applies to the bucket', async () => {
    const url = new URL(`https://${BUCKET_HOST}/key`)
    const env = { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: environmentProxy.url }
    const cases = [
      [env, true],
      [{ ...env, NO_PROXY: 'localhost,.volces.com' }, false],
      [{ HTTPS_PROXY: environmentProxy.url }, false],
      // The two setups the review saw going direct on real 24.0 and 24.4 while fetch used the proxy.
      [{ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: environmentProxy.url }, true],
      [{ ...env, NO_PROXY: 'volces.com' }, true],
    ] as const
    for (const [launcher, refusedUpload] of cases) {
      await outbound.close()
      restart({ nodeVersion: '24.4.0', env: launcher, execArgv: [] })
      const agent = outbound.uploadAgent({ kind: 'hosting' }, url)
      if (refusedUpload) await expect(agent).rejects.toBeInstanceOf(ProxyUnavailableError)
      else expect(await agent).toBeInstanceOf(https.Agent)
    }
  })

  it.each([
    [{}, [], false],
    [{ NODE_USE_ENV_PROXY: '1' }, [], false],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', https_proxy: 'http://proxy.example.test', NO_PROXY: '*' }, [], false],
    // Node 24.0–24.4 fall back to HTTP_PROXY for HTTPS and match a bare NO_PROXY entry exactly, not its subdomains.
    [{ NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://proxy.example.test' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', http_proxy: 'http://proxy.example.test', NO_PROXY: '.example.test' }, [], false],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'example.test' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'bucket.example.test' }, [], false],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'BUCKET.example.test:443' }, [], false],
    // Entries later undici releases read differently keep the proxy.
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: '*example.test' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'other.test,*' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'bucket.example.test.' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', no_proxy: '', NO_PROXY: '.example.test' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', no_proxy: '.example.test' }, [], false],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: '*.example.test:443' }, [], false],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'example.test:8443' }, [], true],
    [{ NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy.example.test', NO_PROXY: 'other.test, ample.test' }, [], true],
    [{ HTTPS_PROXY: 'http://proxy.example.test', NODE_OPTIONS: '--use-env-proxy' }, [], true],
    [{ HTTPS_PROXY: 'http://proxy.example.test', NODE_USE_ENV_PROXY: '1', NODE_OPTIONS: '--no-use-env-proxy' }, [], false],
    [{ HTTPS_PROXY: 'http://proxy.example.test', NODE_OPTIONS: '--use-env-proxy' }, ['--no-use-env-proxy'], false],
  ] as const)('decides whether the launcher proxy applies to an upload (%j, %j)', (env, execArgv, expected) => {
    expect(environmentProxyApplies(new URL('https://bucket.example.test/key'), env, execArgv)).toBe(expected)
  })
})
