import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { compareSemver, UPDATE_RETRACTED_MAX, UpdateStore, type UpdateManifest, type UpdateAction, type UpdateBlock, type UpdateErrorCode, type UpdatePhase, type UpdatePlatform, type UpdateState } from '@vis/protocol'
import type { PreparedUpdate, UpdateEngine } from './engine'
import { confirmChecksum, readManifest, type Transport, UpdateError, type UpdateOffer } from './feed'

const HOUR = 3_600_000
/** How often an install that could not be called off for certain is tried again */
const CALL_OFF_MS = 30_000

/** Refused, with everything as it was before. */
export type Refusal = { blocked: UpdateBlock }
/**
 * What an install asks of the app around it, in this order. Each step either succeeds, refuses, or throws; after any of the
 * last two the controller calls `restore`, once `close` has been called.
 */
export type InstallSteps = {
  /** Everything still runs. Says which daemon this is and refuses while it works. */
  inspect(signal: AbortSignal): Promise<Refusal | { daemon: number | undefined }>
  /** Saves and closes every editor, pauses transfers and releases the host's links. The daemon still runs. */
  close(): Promise<Refusal | void>
  /** Resolves only with the daemon's own agreement and its proven exit. */
  stop(): Promise<Refusal | void>
  /** Ends the app. Rejects when it is still there after its time. */
  quit(): Promise<never>
  /** The page, the host and a daemon as they were. */
  restore(): Promise<void>
}

export type ControllerOptions = {
  engine: UpdateEngine
  transport: Transport
  feedUrl: string
  platform: UpdatePlatform
  currentVersion: string
  /** The background service this app last spoke to; it can be an older one that still runs */
  serviceVersion?: () => string | undefined
  stateFile: string
  steps: InstallSteps
  /** Opens a version's release page in the browser, or the list of releases without a version */
  openReleasePage(version: string | undefined): void
  onState(state: UpdateState): void
  log?: (line: string) => void
  now?: () => number
  random?: () => number
}

const same = (a: UpdateOffer | undefined, b: UpdateOffer | undefined) => !!a && !!b && a.version === b.version && a.sha256 === b.sha256 && a.size === b.size
class Cancelled extends Error {}
class Blocked extends Error { constructor(readonly block: UpdateBlock) { super('blocked') } }
class OfferChanged extends Error {}

/** RFC 0065: the one owner of the update's state. One operation runs at a time; only a cancel interrupts it. */
export function createUpdateController(options: ControllerOptions) {
  const { engine, transport, platform, currentVersion, steps } = options
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const log = options.log ?? (() => {})
  let stored: UpdateStore = UpdateStore.parse({})
  try { stored = UpdateStore.parse(JSON.parse(readFileSync(options.stateFile, 'utf8'))) } catch { /* The first start, or an unreadable file: nothing in it is needed */ }
  let phase: UpdatePhase = { kind: 'idle', result: 'never' }
  let offer: UpdateOffer | undefined
  let operation: { type: UpdateAction['type'] | 'start'; abort: AbortController; done: Promise<void> } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let nextCheckAt = 0
  let stopped = false
  /** An install was called off, but its helper may still have its permission. Apart from the phase, which the next check replaces. */
  let uncertain: 'warn' | 'acknowledged' | undefined
  let callOffTimer: ReturnType<typeof setTimeout> | undefined
  let opening: Promise<void> | undefined

  function save(change: Partial<UpdateStore>) {
    stored = { ...stored, ...change }
    try {
      mkdirSync(dirname(options.stateFile), { recursive: true, mode: 0o700 })
      writeFileSync(`${options.stateFile}.tmp`, JSON.stringify(stored), { mode: 0o600 })
      renameSync(`${options.stateFile}.tmp`, options.stateFile)
    } catch { log('The update state could not be saved') }
  }
  const service = () => { const serviceVersion = options.serviceVersion?.(); return serviceVersion ? { serviceVersion } : {} }
  const state = (): UpdateState => ({
    currentVersion, ...service(), phase, autoCheck: stored.autoCheck, dismissed: offer !== undefined && stored.dismissed === offer.version,
    ...(offer ? { offer: { version: offer.version, size: offer.size, publishedAt: offer.publishedAt, mode: engine.mode, ...(offer.notes ? { notes: offer.notes } : {}) } } : {}),
    ...(stored.currentRetracted?.version === currentVersion ? { currentRetracted: { reason: stored.currentRetracted.reason } } : {}),
    ...(stored.lastCheckedAt ? { lastCheckedAt: stored.lastCheckedAt } : {}),
    ...(uncertain === 'warn' ? { notCalledOff: true as const } : {}),
  })
  const show = (next: UpdatePhase) => { phase = next; options.onState(state()) }

  function setUncertain(next: typeof uncertain) {
    clearTimeout(callOffTimer)
    if (uncertain === next && !next) return
    uncertain = next
    options.onState(state())
    if (next && !stopped) callOffAgain()
  }
  /** Until it is certain; the warning goes by itself then. */
  function callOffAgain() {
    clearTimeout(callOffTimer)
    callOffTimer = setTimeout(() => {
      void engine.calledOff().catch(() => false).then(certain => {
        if (stopped || !uncertain) return
        if (certain) setUncertain(undefined); else callOffAgain()
      })
    }, CALL_OFF_MS)
    callOffTimer.unref?.()
  }

  function offerOf(manifest: UpdateManifest): UpdateOffer | undefined {
    const artifact = manifest.artifacts[platform]
    if (!artifact || manifest.retracted || stored.retracted.includes(manifest.version) || compareSemver(manifest.version, currentVersion) <= 0) return undefined
    return { version: manifest.version, platform, sha256: artifact.sha256, size: artifact.size, publishedAt: manifest.publishedAt, ...(manifest.notes ? { notes: manifest.notes } : {}) }
  }

  /** Written down as soon as it was read: whatever fails afterwards, a withdrawal is not forgotten. */
  function record({ manifest, etag }: { manifest: UpdateManifest; etag?: string }) {
    const { version, retracted, reason } = manifest
    save({
      lastCheckedAt: now(), feed: etag ? { etag, manifest } : undefined,
      ...(retracted && !stored.retracted.includes(version) ? { retracted: [...stored.retracted, version].slice(-UPDATE_RETRACTED_MAX) } : {}),
      ...(retracted && reason && version === currentVersion ? { currentRetracted: { version, reason } } : {}),
    })
  }

  /** Whether the package of this offer is here and intact. A build that cannot install has no use for one. */
  const stands = async (wanted: UpdateOffer, signal?: AbortSignal): Promise<UpdatePhase> =>
    engine.mode && await engine.verify(wanted, signal) ? { kind: 'ready_to_install' } : { kind: 'available' }

  /** The feed is the only authority: whatever it does not describe exactly is removed. */
  async function accept(result: { manifest: UpdateManifest; etag?: string }) {
    record(result)
    offer = offerOf(result.manifest)
    await engine.purge(engine.mode ? offer : undefined)
    show(offer ? await stands(offer) : { kind: 'idle', result: 'current' })
  }

  const readFeed = (signal: AbortSignal, fresh = false) => readManifest(transport, options.feedUrl, { signal, cached: fresh ? undefined : stored.feed })
  const fail = (error: unknown, retry: 'check' | 'download' | 'install') => {
    const code: UpdateErrorCode = error instanceof UpdateError ? error.code : 'install_failed'
    log(`Update ${retry} failed: ${code}${error instanceof Error && error.message !== code ? ` (${error.message})` : ''}`)
    show({ kind: 'error', code, retry })
  }

  /** Whether the feed was read. */
  async function check(signal: AbortSignal): Promise<boolean> {
    const before = phase
    show({ kind: 'checking' })
    try { await accept(await readFeed(signal)); return true } catch (error) { if (signal.aborted) show(before); else fail(error, 'check') }
    return false
  }

  /**
   * Where this build installs nothing, the page is advice to install that version by hand, and with automatic checks off the
   * offer can be weeks old. So the feed is asked first: a newer version replaces it, a withdrawn one is not opened, and without
   * an answer the list of releases recommends none.
   */
  async function openReleasePage() {
    if (!offer || engine.mode) return options.openReleasePage(offer?.version ?? currentVersion)
    while (operation && busy()) await operation.done
    let read = false
    await begin('check', async signal => { read = await check(signal) })
    if (!read) options.openReleasePage(undefined)
    else if (offer) options.openReleasePage(offer.version)
  }

  async function download(signal: AbortSignal) {
    const wanted = offer
    if (!wanted) return
    let shown = -1
    show({ kind: 'downloading', received: 0, total: wanted.size })
    try {
      await engine.download(wanted, { signal, onProgress(received) {
        const percent = Math.floor(received / wanted.size * 100)
        if (percent !== shown) { shown = percent; show({ kind: 'downloading', received, total: wanted.size }) }
      } })
      show({ kind: 'verifying' })
      await confirmChecksum(transport, wanted, signal)
      signal.throwIfAborted()
      show({ kind: 'ready_to_install' })
    } catch (error) {
      await engine.purge()
      if (signal.aborted) show({ kind: 'available' })
      else fail(error, 'download')
    }
  }

  const passed = <T>(answer: Refusal | T): T => {
    if (answer && typeof answer === 'object' && 'blocked' in answer) throw new Blocked((answer as Refusal).blocked)
    return answer as T
  }

  async function install(signal: AbortSignal) {
    const wanted = offer
    if (!wanted) return
    let prepared: PreparedUpdate | undefined
    let closed = false
    let latest: { manifest: UpdateManifest; etag?: string } | undefined
    const unchanged = async () => {
      latest = await readFeed(closed ? new AbortController().signal : signal, true)
      record(latest)
      if (!same(offerOf(latest.manifest), wanted)) throw new OfferChanged()
    }
    const plan = async (daemon: number | undefined) => {
      const answer = await engine.plan(daemon)
      if ('blocked' in answer) throw new Blocked({ kind: answer.blocked })
    }
    let outcome: () => Promise<void> | void
    try {
      show({ kind: 'installing', stage: 'preparing' })
      await unchanged()
      await confirmChecksum(transport, wanted, signal)
      const { daemon } = passed(await steps.inspect(signal))
      await plan(daemon)
      if (!await engine.verify(wanted, signal)) throw new UpdateError('checksum_mismatch')
      prepared = await engine.prepare(wanted, signal)
      // It refuses beside an earlier helper, so none is left
      setUncertain(undefined)
      signal.throwIfAborted()
      // From here on a cancel comes too late: windows are closing
      closed = true
      show({ kind: 'installing', stage: 'closing' })
      passed(await steps.close())
      await unchanged()
      await plan(daemon)
      show({ kind: 'installing', stage: 'stopping' })
      passed(await steps.stop())
      await plan(undefined)
      await engine.handOff(prepared)
      return await steps.quit()
    } catch (error) {
      if (error instanceof Blocked) outcome = () => show({ kind: 'ready_to_install', blockedBy: error.block })
      else if (error instanceof OfferChanged) outcome = () => accept(latest!)
      else if (!closed && signal.aborted) outcome = () => show({ kind: 'ready_to_install' })
      else outcome = async () => fail(error, await engine.verify(wanted) ? 'install' : 'download')
    }
    // First take the permission back, then bring the app back, and only then say what happened. None of them waits on another's success.
    const attempt = async (what: string, undo: () => Promise<void>) => {
      try { await undo() } catch (error) { log(`${what} failed after an install was called off (${error instanceof Error ? error.message : String(error)})`); return error }
    }
    const kept = prepared && await attempt('Taking the permission back', () => engine.discard(prepared!))
    if (closed) await attempt('Bringing the app back', steps.restore)
    // Said beside the outcome and not instead of it: the author has to know before they quit, whatever else there is to say
    if (kept) setUncertain('warn')
    await outcome()
  }

  async function retry(signal: AbortSignal) {
    const step = phase.kind === 'error' ? phase.retry : 'check'
    const wanted = offer
    await check(signal)
    if (step === 'check' || signal.aborted || !same(offer, wanted)) return
    if (step === 'download' && currentPhase() === 'available') await download(signal)
    if (step === 'install' && currentPhase() === 'ready_to_install') await install(signal)
  }
  // Read after an await, which the narrowing of `phase` does not know of
  const currentPhase = () => phase.kind

  const allowed: Partial<Record<UpdateAction['type'], readonly UpdatePhase['kind'][]>> = {
    check: ['idle', 'available', 'ready_to_install', 'error'], download: ['available'], install: ['ready_to_install'], retry: ['error', 'ready_to_install'],
  }
  function begin(type: UpdateAction['type'] | 'start', run: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    // Hashing an earlier package at the start gives way: what is asked now is newer, and its answer must not be overwritten
    if (operation?.type === 'start') operation.abort.abort(new Cancelled())
    const abort = new AbortController()
    const mine: typeof operation = { type, abort, done: Promise.resolve() }
    operation = mine
    mine.done = run(abort.signal).then(() => {}, error => { if (operation === mine) fail(error, 'check') }).finally(() => { if (operation === mine) operation = undefined })
    return mine.done
  }
  const busy = () => operation !== undefined && operation.type !== 'start'

  /** Quiet: nothing on screen changes while it looks, and a failure changes only what "up to date" may claim. */
  async function scheduledCheck() {
    if (busy() || !['idle', 'available', 'ready_to_install', 'error'].includes(phase.kind)) return
    await begin('check', async signal => {
      try {
        const result = await readFeed(signal)
        if (phase.kind === 'ready_to_install' && phase.blockedBy && same(offerOf(result.manifest), offer)) return void save({ lastCheckedAt: now() })
        await accept(result)
      } catch { if (phase.kind === 'idle' && !signal.aborted) show({ kind: 'idle', result: 'stale' }) }
    })
  }
  function schedule(delay: number) {
    clearTimeout(timer)
    nextCheckAt = now() + delay
    if (stopped || !stored.autoCheck) return
    timer = setTimeout(() => { void scheduledCheck().finally(() => schedule(6 * HOUR * (0.8 + 0.4 * random()))) }, delay)
    timer.unref?.()
  }
  const soon = () => schedule(60_000 + 120_000 * random())

  return {
    state,
    /** Once the window is ready. A package from an earlier run is offered again only after it hashes to what the feed said. */
    async start() {
      await engine.tidy()
      // Unless the author was faster: a check that has begun, or finished, knows more than the last run did
      if (!operation && phase.kind === 'idle' && phase.result === 'never') {
        const known = stored.feed && offerOf(stored.feed.manifest)
        if (known) await begin('start', async signal => {
          const next = await stands(known, signal).catch(error => { if (!signal.aborted) throw error })
          if (!next || signal.aborted) return
          offer = known
          show(next)
        })
        else if (stored.lastCheckedAt) show({ kind: 'idle', result: 'stale' })
      }
      soon()
    },
    /** Something shown here that the updater does not own has changed. */
    refresh() { options.onState(state()) },
    /** After a sleep: a check that came due meanwhile runs once, with a new short delay. */
    resumed() { if (stored.autoCheck && now() >= nextCheckAt) soon() },
    act(action: UpdateAction): Promise<void> {
      if (action.type === 'setAutoCheck') {
        save({ autoCheck: action.enabled })
        if (action.enabled) soon(); else clearTimeout(timer)
        options.onState(state())
        return Promise.resolve()
      }
      if (action.type === 'dismiss') {
        if (offer) save({ dismissed: offer.version })
        options.onState(state())
        return Promise.resolve()
      }
      if (action.type === 'acknowledge') {
        if (uncertain) setUncertain('acknowledged')
        return Promise.resolve()
      }
      // One page for two clicks
      if (action.type === 'release_page') return opening ??= openReleasePage().finally(() => { opening = undefined })
      if (action.type === 'cancel') {
        const interruptible = phase.kind === 'checking' || phase.kind === 'downloading' || phase.kind === 'verifying' || (phase.kind === 'installing' && phase.stage === 'preparing')
        if (operation && interruptible) operation.abort.abort(new Cancelled())
        return operation?.done ?? Promise.resolve()
      }
      // A second click joins the first; anything else waits its turn by being ignored
      if (operation && busy()) return operation.type === action.type ? operation.done : Promise.resolve()
      if (!allowed[action.type]?.includes(phase.kind)) return Promise.resolve()
      // This build only says that there is an update (RFC 0065, gates)
      if (!engine.mode && (action.type === 'download' || action.type === 'install')) return Promise.resolve()
      if (action.type === 'check') return begin('check', check)
      if (action.type === 'download') return begin('download', download)
      if (action.type === 'install') return begin('install', install)
      if (action.type === 'retry') return begin('retry', phase.kind === 'error' ? retry : install)
      return Promise.resolve()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      clearTimeout(callOffTimer)
      operation?.abort.abort(new Cancelled())
      engine.close()
    },
  }
}
export type UpdateController = ReturnType<typeof createUpdateController>
