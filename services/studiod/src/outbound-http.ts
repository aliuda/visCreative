import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import https, { Agent as HttpsAgent, type AgentOptions as HttpsAgentOptions } from 'node:https'
import type { Duplex } from 'node:stream'
import { isIPv4, isIPv6 } from 'node:net'
import { resolve } from 'node:path'
import type { ConnectionOptions } from 'node:tls'
import type { Dispatcher as DispatcherType } from 'undici'
// The undici entry point installs its own global dispatcher when loaded first, which would swap Node's built-in one for every
// other fetch in studiod. These modules have no such side effect.
import Dispatcher from 'undici/lib/dispatcher/dispatcher.js'
import Agent from 'undici/lib/dispatcher/agent.js'
import ProxyAgent from 'undici/lib/dispatcher/proxy-agent.js'
import dispatcherApi from 'undici/lib/api/index.js'
import { VisError } from '@vis/domain'
import { parseProxyUrl, type ExpectedProvider, type MethodParams, type ProxyConfig, type ProxyScope, type ProxyStatus } from '@vis/protocol'
import { loadProxyConfig, proxyAccount, saveProxyConfig } from './proxy-config'
import { unsafeNativeDebug } from './native-debug'
import type { SecretStore } from './secret-store'

// The entry point is also where undici gives dispatchers `connect`/`request`; ProxyAgent needs `connect` for its CONNECT tunnel.
// This prototype belongs to the npm copy only, so Node's bundled fetch stack is untouched.
Object.assign(Dispatcher.prototype, dispatcherApi)

/** RFC 0056: the services whose outbound HTTP studiod routes. Agents, the cloud account and local IPC are not among them. */
export type OutboundTarget = { kind: 'provider'; providerId: string } | { kind: 'hosting' } | { kind: 'telemetry' }
type ProxyRoute = { kind: 'proxy'; origin: string; account: string; auth: boolean }
type Route = { kind: 'environment' } | { kind: 'direct' } | ProxyRoute
export type OutboundHttp = ReturnType<typeof createOutboundHttp>

/** Fixed text only: the cause may hold the proxy address or a credential store message. */
export class ProxyUnavailableError extends Error {
  readonly code = 'VIS_PROXY_UNAVAILABLE'
  constructor() {
    super('The configured proxy cannot be used')
    this.name = 'ProxyUnavailableError'
  }
}

function ipv6Groups(address: string): number[] | undefined {
  let text = address
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (dotted) {
    if (!isIPv4(dotted[1]!)) return undefined
    const [a, b, c, d] = dotted[1]!.split('.').map(Number) as [number, number, number, number]
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parse = (part: string) => part ? part.split(':').map(group => Number.parseInt(group, 16)) : []
  const head = parse(halves[0]!)
  const tail = halves.length === 2 ? parse(halves[1]!) : []
  const groups = halves.length === 2 ? [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail] : head
  return groups.length === 8 && groups.every(group => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : undefined
}

/**
 * Destinations on this machine always connect directly, whatever the rules say: a proxy would resolve them on its own host.
 * Covers localhost names, 127.0.0.0/8, ::1, IPv4-mapped loopback and the unspecified addresses, which also reach this host.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (isIPv4(host)) return host.startsWith('127.') || host === '0.0.0.0'
  if (!isIPv6(host)) return false
  const groups = ipv6Groups(host.replace(/%.*$/, ''))
  if (!groups) return false
  const zeros = (count: number) => groups.slice(0, count).every(group => group === 0)
  if (zeros(7) && (groups[7] === 1 || groups[7] === 0)) return true
  return zeros(5) && groups[5] === 0xffff && (groups[6]! >> 8 === 127 || (groups[6] === 0 && groups[7] === 0))
}

function hostOf(origin: unknown): string | undefined {
  try { return new URL(String(origin)).hostname } catch { return undefined }
}

// The calls that end a request in either of undici's handler interfaces.
const SETTLING = new Set<PropertyKey>(['onComplete', 'onError', 'onUpgrade', 'onResponseEnd', 'onResponseError', 'onRequestUpgrade'])

/** The same handler, calling `settled` once after the request ends, whichever handler interface the caller implements. */
function settling(handler: DispatcherType.DispatchHandler, settled: () => void): DispatcherType.DispatchHandler {
  return new Proxy(handler, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key)
      if (typeof value !== 'function') return value
      if (!SETTLING.has(key)) return value.bind(target)
      return (...args: unknown[]) => { try { return value.apply(target, args) } finally { settled() } }
    },
  })
}

/** Selects a pool per request, so a redirect to a loopback address leaves the proxy and new hops follow the newest settings. */
class RoutedDispatcher extends Dispatcher {
  constructor(private readonly route: (options: DispatcherType.DispatchOptions, handler: DispatcherType.DispatchHandler) => boolean) { super() }
  override dispatch(options: DispatcherType.DispatchOptions, handler: DispatcherType.DispatchHandler): boolean {
    return this.route(options, handler)
  }
  // The pools belong to the outbound manager; a caller closing this view must not close them.
  override close(callback?: () => void): any {
    if (callback) { queueMicrotask(callback); return }
    return Promise.resolve()
  }
  override destroy(...args: unknown[]): any {
    const callback = args.find(arg => typeof arg === 'function') as (() => void) | undefined
    return this.close(callback)
  }
}

/** Node 24.5 added `proxyEnv` to http.Agent; earlier releases ignore the option and would connect directly. */
export function agentProxySupported(version = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > 24 || (major === 24 && minor >= 5)
}

/**
 * Whether Node's fetch would send this HTTPS upload through the launcher's environment proxy. Node 24.0–24.4 ignore that
 * proxy in node:https, so there the upload must fail rather than silently connect directly. HTTPS falls back to HTTP_PROXY
 * in Node's EnvHttpProxyAgent. Its NO_PROXY matching changed between undici releases, so an entry exempts the host only
 * where every release agrees: a bare entry matches its exact host (the releases those Node versions bundle do not extend it
 * to subdomains), and a `.suffix` or `*.suffix` entry matches subdomains. Anything else keeps the proxy, and so the refusal.
 */
export function environmentProxyApplies(url: URL, env: NodeJS.ProcessEnv, execArgv: readonly string[] = []): boolean {
  const flag = [...(env.NODE_OPTIONS ?? '').split(/\s+/), ...execArgv].map(token => token.split('=', 1)[0]!.replaceAll('_', '-'))
    .findLast(token => token === '--use-env-proxy' || token === '--no-use-env-proxy')
  const enabled = flag === undefined ? env.NODE_USE_ENV_PROXY === '1' : flag === '--use-env-proxy'
  if (!enabled || ![env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY].some(Boolean)) return false
  // The host keeps IPv6 brackets and any trailing dot, as undici compares it.
  const host = url.host.replace(/:\d*$/, '').toLowerCase()
  const port = Number(url.port) || 443
  const noProxy = env.no_proxy ?? env.NO_PROXY ?? ''
  if (noProxy === '*') return false
  return !noProxy.split(/[,\s]/).some(raw => {
    if (!raw) return false
    const parsed = /^(.+):(\d+)$/.exec(raw)
    const name = (parsed ? parsed[1]! : raw).toLowerCase()
    if (parsed && Number(parsed[2]) !== port) return false
    return /^\*?\./.test(name) ? host.endsWith(name.replace(/^\*/, '')) : host === name
  })
}

/**
 * An upload agent that also owns the proxy socket of a tunnel still being built: Node's agent lists a socket only once the
 * tunnel is up, so its own destroy() would leave a pending CONNECT open after a cancel, a stall or shutdown.
 */
class OwnedAgent extends HttpsAgent {
  private readonly connecting = new Set<Duplex>()
  constructor(options: HttpsAgentOptions, private readonly released: (agent: OwnedAgent) => void) { super(options) }
  override createConnection(...args: Parameters<HttpsAgent['createConnection']>): Duplex | null | undefined {
    const socket = super.createConnection(...args)
    if (socket && !socket.destroyed) {
      this.connecting.add(socket)
      socket.once('close', () => this.connecting.delete(socket))
    }
    return socket
  }
  override destroy() {
    // With an error, so Node's tunnel setup fails the waiting request instead of leaving it pending. A socket whose tunnel is
    // already up may have no error listener left; the no-op keeps that from becoming an uncaught exception.
    for (const socket of this.connecting) socket.on('error', () => {}).destroy(new ProxyUnavailableError())
    this.connecting.clear()
    super.destroy()
    this.released(this)
  }
}

const fingerprint = (credential: string | null) => credential ? createHash('sha256').update(credential).digest('hex').slice(0, 16) : ''
const decodePair = (credential: string) => {
  const separator = credential.indexOf(':')
  return { username: decodeURIComponent(credential.slice(0, separator)), password: decodeURIComponent(credential.slice(separator + 1)) }
}
const encodePair = (username: string, password: string) => `${encodeURIComponent(username)}:${encodeURIComponent(password)}`

/** A stored credential with the proxy origin it was entered for; it is only ever sent to that origin. */
type StoredCredential = { origin: string; credential: string }
const encodeRecord = (stored: StoredCredential) => JSON.stringify({ v: 1, origin: stored.origin, credential: stored.credential })
function decodeRecord(value: string | undefined): StoredCredential | null {
  if (!value) return null
  try {
    const record = JSON.parse(value) as { v?: unknown; origin?: unknown; credential?: unknown }
    if (record.v === 1 && typeof record.origin === 'string' && typeof record.credential === 'string' && record.credential.includes(':')) return { origin: record.origin, credential: record.credential }
  } catch { /* An entry in another format is never used. */ }
  return null
}

/** Store accounts are namespaced per data directory, so two data directories on one machine never share a proxy login. */
function storeNamespace(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  let path = resolve(dataDir)
  // Windows keeps the caller's spelling (`c:\` or `C:\`, any case) in a JS real path; the native call names the directory
  // as stored, so one directory keeps one namespace however it is spelled. Unlike the sandbox's path comparisons, an identity
  // may follow a substituted or mapped drive to its target. POSIX paths stay case-sensitive as given.
  try { path = process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path) } catch { /* The resolved path still identifies the directory. */ }
  return createHash('sha256').update(path).digest('hex').slice(0, 16)
}

export function createOutboundHttp(opts: {
  dataDir: string
  secrets: SecretStore
  providerExists(providerId: string): boolean
  /** Whether a service is still the one the author's window showed. Absent in embedders that have no service configuration. */
  providerMatches?(providerId: string, expected: ExpectedProvider): boolean
  /** Runs an operation while no service can be saved, so the one it checked stays the one it changes. */
  holdProviders?<T>(operation: () => Promise<T>): Promise<T>
  /** Test-only TLS and lookup overrides; production uses the system trust store and resolver. */
  connect?: ConnectionOptions
  nodeVersion?: string
  /** Test-only: the process environment and flags Node started with, and whether NODE_DEBUG could print credentials. */
  env?: NodeJS.ProcessEnv
  execArgv?: readonly string[]
  nativeDebug?: () => boolean
}) {
  let config = loadProxyConfig(opts.dataDir)
  const namespace = storeNamespace(opts.dataDir)
  const vaultAccount = (scope: ProxyScope) => `${namespace}:${proxyAccount(scope)}`
  const nativeDebug = opts.nativeDebug ?? (() => unsafeNativeDebug())
  // Loaded once per store account; null when the store has nothing usable for an account marked auth.
  const credentials = new Map<string, StoredCredential | null>()
  const loading = new Map<string, Promise<void>>()
  type Pool = InstanceType<typeof ProxyAgent>
  const pools = new Map<string, Pool>()
  // undici forgets a pool's connections once close() starts, and a CONNECT still being answered does not see the request's
  // signal. So a pool no rule points at any more is never closed gracefully: it drains, counted per request, and is destroyed
  // once idle or at shutdown, which also cuts a tunnel left pending by a cancelled request.
  const active = new Map<DispatcherType, number>()
  const draining = new Set<Pool>()
  // Every routed request also carries this signal, and shutdown aborts it.
  const shutdown = new AbortController()
  const uploads = new Set<OwnedAgent>()
  const fetches = new Map<string, typeof fetch>()
  let direct: InstanceType<typeof Agent> | undefined
  let closed = false
  let pending: Promise<unknown> = Promise.resolve()

  function ruleOf(scope: ProxyScope | OutboundTarget, snapshot = config) {
    // RFC 0063: no rule of its own, so it follows the global one, then the environment, and never a service's
    if (scope.kind === 'telemetry') return undefined
    if (scope.kind === 'global') return snapshot.global ? { mode: 'custom' as const, ...snapshot.global } : undefined
    return scope.kind === 'hosting' ? snapshot.hosting : snapshot.providers[scope.providerId]
  }
  function route(target: OutboundTarget, snapshot = config): Route {
    const rule = ruleOf(target, snapshot)
    if (rule?.mode === 'direct') return { kind: 'direct' }
    if (rule?.mode === 'custom' && target.kind !== 'telemetry') return { kind: 'proxy', origin: rule.origin, account: vaultAccount(target), auth: rule.auth }
    if (snapshot.global) return { kind: 'proxy', origin: snapshot.global.origin, account: vaultAccount({ kind: 'global' }), auth: snapshot.global.auth }
    return { kind: 'environment' }
  }
  /** The credential to send to this proxy, or null for none. Throws rather than connect unauthenticated or with a login entered for another host. */
  function credentialFor(current: ProxyRoute): string | null {
    if (!current.auth) return null
    const stored = credentials.get(current.account)
    // Node's own debug output prints proxy logins and CONNECT requests; never hand it one.
    if (!stored || stored.origin !== current.origin || nativeDebug()) throw new ProxyUnavailableError()
    return stored.credential
  }
  const poolKey = (current: ProxyRoute, credential: string | null) => `${current.origin}\n${fingerprint(credential)}`
  /** Node's stream debug output prints what the credential store command returns, so the store is not read while it may be on. */
  const readStore = (account: string) => nativeDebug() ? Promise.reject(new ProxyUnavailableError()) : opts.secrets.get(account)

  async function loadCredential(account: string) {
    if (credentials.has(account)) return
    let load = loading.get(account)
    if (!load) {
      load = readStore(account).then(value => {
        // A mutation may have replaced the entry while the store was being read.
        if (!credentials.has(account)) credentials.set(account, decodeRecord(value))
      }).finally(() => loading.delete(account))
      loading.set(account, load)
    }
    await load
  }
  async function ensureCredentials(target: OutboundTarget) {
    const current = route(target)
    if (current.kind !== 'proxy' || !current.auth) return
    // Fail before anything is sent: going out unauthenticated or around the proxy is never the fallback.
    try { await loadCredential(current.account) } catch { throw new ProxyUnavailableError() }
  }

  function directAgent() {
    if (closed) throw new ProxyUnavailableError()
    // The test overrides are plain tls options; undici's stricter optional types describe the same object.
    direct ??= new Agent(opts.connect ? { connect: opts.connect as never } : {})
    return direct
  }
  function environmentDispatcher(): DispatcherType {
    // Node installs its environment-proxy dispatcher here at startup when the launcher enabled NODE_USE_ENV_PROXY.
    const global = globalThis as Record<symbol, DispatcherType | undefined>
    return global[Symbol.for('undici.globalDispatcher.2')] ?? global[Symbol.for('undici.globalDispatcher.1')] ?? directAgent()
  }
  function proxyPool(current: ProxyRoute) {
    if (closed) throw new ProxyUnavailableError()
    const credential = credentialFor(current)
    const key = poolKey(current, credential)
    let pool = pools.get(key)
    if (!pool) {
      const pair = credential ? decodePair(credential) : undefined
      pool = new ProxyAgent({
        uri: current.origin,
        ...(pair ? { token: `Basic ${Buffer.from(`${pair.username}:${pair.password}`).toString('base64')}` } : {}),
        ...(opts.connect ? { requestTls: opts.connect as never, proxyTls: opts.connect as never } : {}),
      })
      pools.set(key, pool)
    }
    return pool
  }
  function select(target: OutboundTarget, origin: unknown): DispatcherType {
    const host = hostOf(origin)
    if (host === undefined || isLoopbackHost(host)) return directAgent()
    const current = route(target)
    if (current.kind === 'direct') return directAgent()
    if (current.kind === 'environment') return environmentDispatcher()
    return proxyPool(current)
  }

  /** Counts the request on its dispatcher until it ends, so a retired pool is destroyed only once nothing uses it. */
  function dispatchOn(dispatcher: DispatcherType, options: DispatcherType.DispatchOptions, handler: DispatcherType.DispatchHandler) {
    let done = false
    const settled = () => {
      if (done) return
      done = true
      const left = active.get(dispatcher)! - 1
      if (left > 0) { active.set(dispatcher, left); return }
      active.delete(dispatcher)
      if (draining.delete(dispatcher as Pool)) (dispatcher as Pool).destroy().catch(() => {})
    }
    active.set(dispatcher, (active.get(dispatcher) ?? 0) + 1)
    try { return dispatcher.dispatch(options, settling(handler, settled)) } catch (error) { settled(); throw error }
  }

  /** Retires pools no rule points at any more: new requests never select them, and requests still on them finish. */
  function retire() {
    const live = new Set<string>()
    const routes = [route({ kind: 'hosting' }), ...Object.keys(config.providers).map(providerId => route({ kind: 'provider', providerId }))]
    // Providers without a rule share the global route.
    if (config.global) routes.push({ kind: 'proxy', origin: config.global.origin, account: vaultAccount({ kind: 'global' }), auth: config.global.auth })
    for (const current of routes) {
      if (current.kind !== 'proxy') continue
      try { live.add(poolKey(current, credentialFor(current))) } catch { /* A route that cannot be used keeps no pool. */ }
    }
    for (const [key, pool] of pools) {
      if (live.has(key)) continue
      pools.delete(key)
      if (active.has(pool)) draining.add(pool)
      else pool.destroy().catch(() => {})
    }
  }

  function fetchFor(target: OutboundTarget): typeof fetch {
    const account = target.kind === 'telemetry' ? 'telemetry' : proxyAccount(target)
    let routed = fetches.get(account)
    if (!routed) {
      const dispatcher = new RoutedDispatcher((options, handler) => dispatchOn(select(target, options.origin), options, handler))
      routed = async (input, init) => {
        // A loopback first hop never uses the proxy, so a locked credential store must not block it.
        if (!isLoopbackHost(hostOf(input instanceof Request ? input.url : input) ?? '')) await ensureCredentials(target)
        // Resolved at call time so a test that stubs the global still sees every request.
        // Node's RequestInit types its dispatcher with the bundled undici-types; the npm dispatcher implements the same interface.
        // init.signal replaces a Request's own signal, so the caller's signal is kept from whichever carries it.
        const own = init?.signal ?? (input instanceof Request ? input.signal : undefined)
        const signal = own ? AbortSignal.any([own, shutdown.signal]) : shutdown.signal
        return globalThis.fetch(input, { ...init, signal, dispatcher } as unknown as RequestInit)
      }
      fetches.set(account, routed)
    }
    return routed
  }

  /** A fresh agent per streaming `node:https` upload, destroyed by the upload when it settles and by shutdown. */
  async function uploadAgent(target: OutboundTarget, url: URL): Promise<HttpsAgent> {
    const owned = (options: HttpsAgentOptions = {}) => {
      if (closed) throw new ProxyUnavailableError()
      const agent = new OwnedAgent({ keepAlive: false, ...opts.connect, ...options }, released => uploads.delete(released))
      uploads.add(agent)
      return agent
    }
    if (closed) throw new ProxyUnavailableError()
    if (isLoopbackHost(url.hostname)) return owned()
    await ensureCredentials(target)
    const current = route(target)
    if (current.kind === 'direct') return owned()
    if (current.kind === 'environment') {
      if (agentProxySupported(opts.nodeVersion)) {
        // What Node's global agent would use, including NO_PROXY, on an agent this manager can destroy.
        const { proxyEnv } = https.globalAgent.options
        return owned(proxyEnv ? { proxyEnv } : {})
      }
      if (environmentProxyApplies(url, opts.env ?? process.env, opts.execArgv ?? process.execArgv)) throw new ProxyUnavailableError()
      return owned()
    }
    if (!agentProxySupported(opts.nodeVersion)) throw new ProxyUnavailableError()
    const credential = credentialFor(current)
    return owned({ proxyEnv: { HTTPS_PROXY: credential ? current.origin.replace('://', `://${credential}@`) : current.origin } })
  }

  function status(): ProxyStatus {
    const scope = (rule: ReturnType<typeof ruleOf>) => rule?.mode === 'custom'
      ? { mode: 'custom' as const, origin: rule.origin, hasSecret: rule.auth }
      : { mode: rule?.mode ?? 'inherit' as const, hasSecret: false }
    return {
      global: config.global ? { mode: 'custom', origin: config.global.origin, hasSecret: config.global.auth } : { mode: 'inherit', hasSecret: false },
      hosting: scope(config.hosting),
      providers: Object.fromEntries(Object.entries(config.providers).map(([id, rule]) => [id, scope(rule)])),
    }
  }

  const storeFailed = () => VisError.of('unavailable', 'proxy.store_failed', {}, 'Proxy credential operation failed')
  function checkScope(scope: ProxyScope, expected?: ExpectedProvider) {
    if (scope.kind === 'provider' && !opts.providerExists(scope.providerId)) throw VisError.of('not_found', 'provider.not_found', {}, 'Generation provider does not exist')
    if (scope.kind === 'provider' && expected && opts.providerMatches && !opts.providerMatches(scope.providerId, expected)) {
      throw VisError.of('revision_conflict', 'provider.changed', {}, 'This service was changed or replaced since this window loaded it')
    }
  }
  function withRule(scope: ProxyScope, rule: ReturnType<typeof ruleOf>): ProxyConfig {
    if (scope.kind === 'global') return { ...config, global: rule?.mode === 'custom' ? { origin: rule.origin, auth: rule.auth } : null }
    if (scope.kind === 'hosting') {
      const { hosting: _hosting, ...rest } = config
      return rule ? { ...rest, hosting: rule } : rest
    }
    const { [scope.providerId]: _previous, ...providers } = config.providers
    return { ...config, providers: rule ? { ...providers, [scope.providerId]: rule } : providers }
  }
  /** Applies a saved configuration and the account's credential in one synchronous step, so no request sees half of a change. */
  function commit(next: ProxyConfig, account: string, credential: StoredCredential | null | undefined) {
    saveProxyConfig(opts.dataDir, next)
    config = next
    if (credential === undefined) credentials.delete(account)
    else credentials.set(account, credential)
    retire()
  }
  /** Stores a credential, then the configuration that uses it; if the configuration cannot be saved, the previous entry comes back. */
  async function storeAndCommit(next: ProxyConfig, account: string, stored: StoredCredential, recheck?: () => void) {
    let previous: string | undefined
    try {
      previous = await readStore(account)
      await opts.secrets.set(account, encodeRecord(stored))
    } catch { throw storeFailed() }
    try {
      // Services are saved on another queue, so one can be replaced while the store was writing.
      recheck?.()
      commit(next, account, stored)
    } catch (error) {
      await (previous === undefined ? opts.secrets.delete(account) : opts.secrets.set(account, previous)).catch(() => {})
      throw error instanceof VisError ? error : storeFailed()
    }
  }
  /** Best effort: a leftover entry stays bound to its old proxy host and is never sent anywhere else. */
  const forget = (account: string) => opts.secrets.delete(account).catch(() => {})
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation)
    pending = result.catch(() => {})
    return result
  }

  return {
    fetchFor,
    uploadAgent,
    async initialize() {
      const accounts = [
        ...(config.global?.auth ? [vaultAccount({ kind: 'global' })] : []),
        ...(config.hosting?.mode === 'custom' && config.hosting.auth ? [vaultAccount({ kind: 'hosting' })] : []),
        ...Object.entries(config.providers).filter(([, rule]) => rule.mode === 'custom' && rule.auth).map(([providerId]) => vaultAccount({ kind: 'provider', providerId })),
      ]
      // A locked store is retried by the first request that needs the credential.
      await Promise.allSettled(accounts.map(loadCredential))
    },
    get: async () => status(),
    update(params: MethodParams<'proxy.update'>) {
      return serialize(async () => {
        const { scope, mode, expected } = params
        checkScope(scope, expected)
        const account = vaultAccount(scope)
        const previous = ruleOf(scope)
        const hadSecret = previous?.mode === 'custom' && previous.auth
        if (mode !== 'custom') {
          commit(withRule(scope, mode === 'direct' ? { mode: 'direct' } : undefined), account, undefined)
          if (hadSecret) await forget(account)
          return status()
        }
        const parsed = parseProxyUrl(params.url ?? '')
        if (!parsed) throw VisError.of('invalid_params', 'proxy.url_invalid', {}, 'Proxy addresses must be http:// or https:// origins without a path, query or fragment')
        const supplied = params.credentials ?? (parsed.username || parsed.password ? parsed : undefined)
        if (supplied) {
          const stored = { origin: parsed.origin, credential: encodePair(supplied.username, supplied.password) }
          await storeAndCommit(withRule(scope, { mode: 'custom', origin: parsed.origin, auth: true }), account, stored, () => checkScope(scope, expected))
          return status()
        }
        // Credentials belong to one proxy host: a new host without new credentials drops the old ones.
        const keep = hadSecret && previous.origin === parsed.origin
        commit(withRule(scope, { mode: 'custom', origin: parsed.origin, auth: keep }), account, keep ? credentials.get(account) : undefined)
        if (hadSecret && !keep) await forget(account)
        return status()
      })
    },
    setSecret(params: MethodParams<'proxy.setSecret'>) {
      return serialize(async () => {
        checkScope(params.scope)
        const rule = ruleOf(params.scope)
        if (rule?.mode !== 'custom') throw VisError.of('invalid_params', 'proxy.not_configured', {}, 'Save a proxy address before its credentials')
        // A concurrent save may have pointed the scope at another host since these credentials were entered.
        if (rule.origin !== params.origin) throw VisError.of('revision_conflict', 'proxy.origin_changed', {}, 'The proxy address changed before its credentials were saved')
        const stored = { origin: rule.origin, credential: encodePair(params.username, params.password) }
        await storeAndCommit(withRule(params.scope, { ...rule, auth: true }), vaultAccount(params.scope), stored)
        return status()
      })
    },
    clearSecret(params: MethodParams<'proxy.clearSecret'>) {
      const clear = async () => {
        checkScope(params.scope, params.expected)
        const rule = ruleOf(params.scope)
        const account = vaultAccount(params.scope)
        // The store goes first: if it fails nothing changes, and once it succeeds no request can still send the login.
        try { await opts.secrets.delete(account) } catch { throw storeFailed() }
        credentials.set(account, null)
        commit(rule?.mode === 'custom' ? withRule(params.scope, { ...rule, auth: false }) : config, account, null)
        return status()
      }
      // A deleted login cannot be put back safely, so the service is held still instead of checked again
      return serialize(() => params.expected && opts.holdProviders ? opts.holdProviders(clear) : clear())
    },
    async close() {
      closed = true
      const dispatchers = [...pools.values(), ...draining, ...(direct ? [direct] : [])]
      pools.clear()
      draining.clear()
      // Also reaches requests, including response bodies still streaming, on pools a rule change superseded.
      shutdown.abort(new ProxyUnavailableError())
      for (const agent of [...uploads]) agent.destroy()
      // Shutdown stops generation work first; anything still open is cut rather than awaited.
      await Promise.allSettled(dispatchers.map(dispatcher => dispatcher.destroy()))
    },
  }
}
