import { durationBucket, HostedTelemetrySender, lengthBucket, telemetryError, TelemetryResponse, utcDay, telemetryCutoff, TelemetryVersion, type BuildChannel, type ConnectStage, type HostedTelemetryRow, type TelemetryOutcome } from '@vis/protocol'
import { agree, agreedGeneration, CONSENT_KEY, consentRecord, decline, DISABLED_KEY, PACE_KEY, privacySignal, readDisabledVersion, readHostedConsent, readPace, reportsHere, writePace, type HostedConsent, type Pace } from './telemetry-consent'
import { ConsentEnded, createHostedStore, type HostedStore } from './telemetry-db'
import { discardRows, expire, nextBatch, openGeneration, reportActiveDay, reportOperation, restoreRows, settleRows, type HostedIdentity, type HostedOperation, type HostedState, type QueuedRow } from './telemetry-queue'

const PERIODIC_MS = 15 * 60_000
const TIMEOUT_MS = 5000
const MIN_BACKOFF_MS = 60_000
const MAX_BACKOFF_MS = 6 * 60 * 60_000
/** Held by the one tab that sends; two at once would only make duplicates. */
const LOCK = 'vis-telemetry-send'

export type HostedTelemetryState = 'on' | 'off' | 'not_saved' | 'privacy_signal' | 'failed' | 'version_disabled'
export type HostedTelemetryView = { available: boolean; ask: boolean; consent: HostedConsent; state: HostedTelemetryState }
export type FirstConnection = { outcome: 'succeeded' | 'failed'; stage: ConnectStage; durationMs: number; errorCode?: string }
export type HostedExport = { outcome: TelemetryOutcome; format: 'mp4' | 'm4a'; durationMs: number; lengthMs: number; errorCode?: unknown; errorReason?: unknown }

type Win = Pick<Window, 'addEventListener' | 'removeEventListener' | 'parent' | 'location'> & { document: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> }
export type HostedTelemetryDeps = {
  /** Compiled in for a release of the site; empty in every other build, which then has no question, queue or request */
  endpoint: string
  version: string
  channel: BuildChannel
  win: Win
  nav: Pick<Navigator, 'userAgent'> & { doNotTrack?: string | null; globalPrivacyControl?: boolean; locks?: Pick<LockManager, 'request'> }
  /** undefined when the browser blocks it */
  storage: Storage | undefined
  store: HostedStore | undefined
  fetch: typeof fetch
  now?: () => number
  random?: () => number
}

/**
 * RFC 0063 Phase 1b: opt-in usage data of the hosted canvas. There is no daemon here, so the page asks, keeps the queue and
 * sends by itself. Nothing in here throws into the canvas or makes it wait, and nothing is stored before a yes.
 */
export function createHostedTelemetry(deps: HostedTelemetryDeps) {
  const { win, nav, storage, store } = deps
  const now = deps.now ?? Date.now
  const random = deps.random ?? Math.random
  const available = deps.endpoint !== '' && deps.channel !== 'dev' && TelemetryVersion.safeParse(deps.version).success
    && storage !== undefined && store !== undefined && reportsHere(win as never, nav.userAgent)
  const identity = { app_version: deps.version, build_channel: deps.channel } as HostedIdentity
  const listeners = new Set<() => void>()
  let view: HostedTelemetryView
  let failed = false
  let answered = false
  /** Do Not Track or Global Privacy Control, seen here or by the server. Holds until the page is loaded again. */
  let signalled = false
  /** A yes that could not be taken out of the browser's storage after a no. It counts as a no while it stands there. */
  let withdrawn: string | undefined
  /** What began before the person agreed is not reported */
  let agreedAt = 0
  /** The consent this tab works for; undefined while it is stopped */
  let running: number | undefined
  /** This tab's copy of the queue as last committed: a closing page has no time left to read the database */
  let copy: QueuedRow[] = []
  /** The change of the queue under way, whose rows are not in the copy yet */
  let writing: Promise<unknown> | undefined
  let inFlight: AbortController | undefined
  /** Only what the browser had no room for; otherwise all tabs share one */
  let ownPace: Pace | undefined
  /** The shared pace says that this tab is sending */
  let claimed = false
  let firstFlush: ReturnType<typeof setTimeout> | undefined
  let periodic: ReturnType<typeof setInterval> | undefined
  let activeDay = ''

  /** Read from the browser every time: another tab may have withdrawn the consent, and its event can arrive late. */
  function generation(): number | undefined {
    if (!available || failed || privacyAsked() || notSaved() || readDisabledVersion(storage!) === deps.version) return undefined
    return agreedGeneration(storage!)
  }
  const notSaved = () => withdrawn !== undefined && consentRecord(storage!) === withdrawn
  /** Asked at every step, because the signal can be switched on while the page is open. The first time it ends everything. */
  function privacyAsked(): boolean {
    if (!signalled && privacySignal(nav)) obeySignal()
    return signalled
  }
  function obeySignal() {
    signalled = true
    stop()
    void purge()
    refresh()
  }
  function refresh() {
    const stored = available ? readHostedConsent(storage!) : { choice: null, generation: 0, notice_version: 0 }
    const unsaved = available && notSaved()
    const consent = unsaved ? { ...stored, choice: false } : stored
    const state: HostedTelemetryState = !available ? 'off' : signalled ? 'privacy_signal' : unsaved ? 'not_saved' : consent.choice !== true ? 'off' : failed ? 'failed' : readDisabledVersion(storage!) === deps.version ? 'version_disabled' : 'on'
    view = { available, consent, state, ask: available && !answered && consent.choice === null && state === 'off' }
    for (const listener of listeners) listener()
  }

  /** Ends collection in this tab: no request, timer or row in memory survives. */
  function stop() {
    running = undefined
    copy = []
    inFlight?.abort()
    inFlight = undefined
    clearTimeout(firstFlush)
    clearInterval(periodic)
    firstFlush = periodic = undefined
  }
  /** Nothing stays in the browser but the answer itself. Never rejects. */
  async function purge() {
    // Turning the switch off and on is no way around a backoff
    const last = pace()
    if (last.backoff) ownPace = { ...last, busyUntil: 0 }
    writePace(storage!, undefined)
    await store!.destroy().catch(() => {})
  }
  function fail() {
    failed = true
    stop()
    void purge()
    refresh()
  }

  /** One change of the queue, for the consent this tab works for. The consent is read once more inside the transaction. */
  async function update<T>(change: (state: HostedState) => T, cohort: 'fresh' | 'reset' = 'reset'): Promise<T | undefined> {
    const mine = running
    if (mine === undefined || generation() !== mine) return undefined
    try {
      const write = store!.update(state => {
        if (running !== mine || generation() !== mine) throw new ConsentEnded()
        openGeneration(state, mine, deps.version, cohort, now())
        restoreRows(state)
        expire(state, now())
        const value = change(state)
        return { value, rows: [...state.rows] }
      }).then(({ value, rows }) => {
        // Only now: a transaction that fails to commit has queued nothing
        if (running === mine) copy = rows
        return value
      })
      writing = write
      const result = await write.finally(() => { if (writing === write) writing = undefined })
      if (running === mine && copy.length && !firstFlush) {
        // Spread out, so that a release does not make every page call at the same second
        firstFlush = setTimeout(() => { void flush() }, 30_000 + random() * 30_000)
      }
      return result
    } catch (error) {
      if (!(error instanceof ConsentEnded) && running === mine) fail()
      return undefined
    }
  }

  async function start(cohort: 'fresh' | 'reset') {
    running = generation()
    if (running === undefined) return
    periodic = setInterval(() => { void flush() }, PERIODIC_MS)
    // Also picks up what an earlier visit could not send
    await update(() => {}, cohort)
  }

  type Answer = { kind: 'results'; results: { eventId: string; stored: boolean }[] } | { kind: 'split' } | { kind: 'disabled' } | { kind: 'privacy' } | { kind: 'retry'; afterMs?: number }
  async function request(rows: QueuedRow[], controller: AbortController): Promise<Answer> {
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      // Never sendBeacon: it always carries same-origin cookies, which would tie the rows to an account, and cannot say what
      // was stored. keepalive lets a request outlive the page.
      const response = await deps.fetch(deps.endpoint, {
        method: 'POST', keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
        headers: { 'Content-Type': 'application/json' }, body: envelope(rows), signal: controller.signal,
      })
      if (response.status === 410) return { kind: 'disabled' }
      if (response.status === 400 || response.status === 413) return { kind: 'split' }
      // The other 403 is a wrong origin, which a corrected deployment can end
      if (response.status === 403 && (await response.json().catch(() => undefined))?.error?.code === 'privacy_signal') return { kind: 'privacy' }
      if (response.status !== 200) {
        const seconds = Number(response.headers.get('retry-after') ?? NaN)
        return { kind: 'retry', ...(seconds > 0 ? { afterMs: seconds * 1000 } : {}) }
      }
      const results = TelemetryResponse.parse(await response.json()).results.flatMap(({ index, status }) => rows[index] ? [{ eventId: rows[index].eventId, stored: status !== 'rejected' }] : [])
      // An answer about none of the rows would be asked for again at once, forever
      return results.length ? { kind: 'results', results } : { kind: 'retry' }
    } catch { return { kind: 'retry' } } finally { clearTimeout(timeout) }
  }
  const sender = JSON.stringify({ ...identity, client_surface: 'web_hosted' })
  const envelope = (rows: QueuedRow[]) => `{"sender":${sender},"rows":[${rows.map(row => row.payload).join(',')}]}`

  /** The later of what the tabs share and what this one had to keep for itself. A clock that was set back must not hold it for longer than any backoff lasts. */
  function pace(): Pace {
    const at = now()
    const shared = readPace(storage!)
    const known = [shared, ownPace].flatMap(each => each && each.notBefore <= at + MAX_BACKOFF_MS ? [each] : [])
    return {
      busyUntil: shared && shared.busyUntil <= at + TIMEOUT_MS ? shared.busyUntil : 0,
      notBefore: Math.max(0, ...known.map(each => each.notBefore)), backoff: Math.min(MAX_BACKOFF_MS, Math.max(0, ...known.map(each => each.backoff))),
    }
  }
  function setPace(next: Pace) {
    const stored = writePace(storage!, next.busyUntil || next.backoff ? next : undefined)
    ownPace = stored || !next.backoff ? undefined : next
  }
  /** Takes back this tab's claim and leaves a backoff in place. */
  function release() {
    if (!claimed) return
    claimed = false
    if (readPace(storage!)) setPace({ ...pace(), busyUntil: 0 })
  }

  /** Sends rows and, when the whole batch is refused, its halves. False when sending has to stop for now. */
  async function deliver(rows: QueuedRow[], mine: number, controller: AbortController): Promise<boolean> {
    if (controller.signal.aborted || running !== mine || generation() !== mine) return false
    // Written at once, unlike a lock: a closing page cannot wait to be given one
    claimed = true
    setPace({ ...pace(), busyUntil: now() + TIMEOUT_MS })
    // One timer per request; a stop aborts through the outer controller
    const own = new AbortController()
    const forward = () => own.abort()
    controller.signal.addEventListener('abort', forward, { once: true })
    const answer = await request(rows, own).finally(() => controller.signal.removeEventListener('abort', forward))
    // Turned off or purged while waiting: whatever came back is no longer ours to act on
    if (controller.signal.aborted || running !== mine) return false
    if (answer.kind === 'results') {
      setPace({ busyUntil: now() + TIMEOUT_MS, notBefore: 0, backoff: 0 })
      await update(state => settleRows(state, answer.results))
      return true
    }
    if (answer.kind === 'privacy') {
      obeySignal()
      return false
    }
    if (answer.kind === 'disabled') {
      // Written first: even if the queue cannot be emptied, this version never sends again. Other tabs hear of it.
      try { storage!.setItem(DISABLED_KEY, deps.version) } catch { failed = true }
      stop()
      writePace(storage!, undefined)
      await store!.update(state => { if (state.meta?.generation === mine) discardRows(state) }).catch(purge)
      refresh()
      return false
    }
    if (answer.kind === 'split') {
      if (rows.length === 1) { await update(state => settleRows(state, [{ eventId: rows[0]!.eventId, stored: false }])); return true }
      const half = Math.ceil(rows.length / 2)
      return await deliver(rows.slice(0, half), mine, controller) && await deliver(rows.slice(half), mine, controller)
    }
    const before = pace().backoff
    const backoff = Math.min(MAX_BACKOFF_MS, before ? before * 2 : MIN_BACKOFF_MS)
    setPace({ busyUntil: 0, notBefore: now() + Math.min(MAX_BACKOFF_MS, Math.max(backoff, Math.ceil(answer.afterMs ?? 0))), backoff })
    return false
  }
  const batchOf = () => nextBatch({ flags: new Map(), rows: copy }, envelope([]).length, now())

  async function exclusive(run: (controller: AbortController, mine: number) => Promise<void>) {
    const mine = running
    if (mine === undefined || inFlight || generation() !== mine || now() < Math.max(pace().notBefore, pace().busyUntil) || !HostedTelemetrySender.safeParse(JSON.parse(sender)).success) return
    const controller = inFlight = new AbortController()
    try { await run(controller, mine) } finally {
      // A run that was stopped may end after the next one has begun
      if (inFlight === controller || !inFlight) { inFlight = undefined; release() }
    }
  }
  /** Sends what is queued, one tab at a time. Nobody waits for it; the promise is for tests. */
  async function flush(): Promise<void> {
    await exclusive(async (controller, mine) => {
      const send = async () => {
        for (;;) {
          await update(() => {})
          const rows = batchOf()
          if (!rows.length || !await deliver(rows, mine, controller)) return
        }
      }
      if (nav.locks) await nav.locks.request(LOCK, { ifAvailable: true }, async lock => { if (lock) await send() })
      else await send()
    }).catch(() => {})
  }
  /**
   * The page is going away: one batch from memory, at once. Without an answer its rows stay queued, and the server knows them.
   * A row still being written, such as an export that ended just before the tab was closed, follows if the page lives that long.
   * While another tab sends, or the server asked to wait, the rows stay in the queue that all tabs share.
   */
  function leave() {
    const late = writing
    const send = () => exclusive(async (controller, mine) => {
      const rows = batchOf()
      if (rows.length) await deliver(rows, mine, controller)
    })
    void send().then(async () => { if (late) { await late; await send() } }).catch(() => {})
  }

  const onVisibility = () => { if (!privacyAsked() && win.document.visibilityState === 'hidden') leave() }
  /** Something the person did here. A page that is only open, or a script, is not an active day. */
  function onAct(event: Event) {
    const day = utcDay(now())
    if (privacyAsked() || !event.isTrusted || activeDay === day || running === undefined) return
    activeDay = day
    void update(state => reportActiveDay(state, identity, crypto.randomUUID(), now()))
  }
  function onStorage(event: StorageEvent) {
    if (event.storageArea !== storage) return
    if (event.key === PACE_KEY) {
      // Another tab is done sending: what it delivered must not leave again from this tab's copy
      if (copy.length && now() >= pace().busyUntil) void update(() => {})
      return
    }
    if ((event.key !== null && event.key !== CONSENT_KEY && event.key !== DISABLED_KEY) || privacyAsked()) return
    const next = generation()
    if (next !== running) {
      stop()
      // Withdrawn elsewhere: that tab purges too, and doing it twice does no harm. A 410 keeps the flags.
      if (agreedGeneration(storage!) === undefined) void purge()
      if (next !== undefined) { agreedAt = now(); activeDay = ''; void start('reset') }
    }
    refresh()
  }
  const acts = { capture: true, passive: true }
  const events: [string, EventListener, AddEventListenerOptions?][] = [
    ['pointerdown', onAct, acts], ['keydown', onAct, acts], ['pagehide', leave], ['storage', onStorage as EventListener],
  ]
  if (available) {
    for (const [name, listener, options] of events) win.addEventListener(name, listener, options)
    win.document.addEventListener('visibilitychange', onVisibility)
    if (generation() !== undefined) void start('reset')
    // Nothing may remain without a yes; a privacy signal has already seen to that
    else if (!signalled && agreedGeneration(storage!) === undefined) void purge()
  }
  refresh()

  function operation(event: HostedOperation['event'], key: HostedOperation['key'], outcome: TelemetryOutcome, durationMs: number, props: Record<string, unknown>) {
    if (now() - durationMs < agreedAt) return
    void update(state => reportOperation(state, { event, key, outcome, props: { ...props, duration: durationBucket(durationMs) } }, identity, crypto.randomUUID(), now()))
  }
  const errorOf = (outcome: TelemetryOutcome, code: unknown, reason: unknown) => outcome === 'failed' || outcome === 'unknown' ? telemetryError(code, reason) : {}

  return {
    getView: () => view,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    /** The person's answer. A yes counts once it is stored; a no counts at once, whether or not it can be stored. */
    async choose(choice: boolean): Promise<void> {
      if (!available) return
      if (choice) {
        const { first } = agree(storage!, withdrawn !== undefined)
        withdrawn = undefined
        answered = true
        stop()
        agreedAt = now()
        activeDay = ''
        await start(first ? 'fresh' : 'reset')
      } else {
        answered = true
        stop()
        withdrawn = decline(storage!) ? undefined : consentRecord(storage!) ?? undefined
        refresh()
        await purge()
      }
      refresh()
    },
    startup(outcome: 'succeeded' | 'failed', durationMs: number) { operation('startup_finished', 'startup', outcome, durationMs, {}) },
    /** The first connection of this page load. Reconnects are not counted. */
    connected(first: FirstConnection) {
      operation('connect_finished', 'connect', first.outcome, first.durationMs, { stage: first.stage, ...errorOf(first.outcome, first.errorCode, undefined) })
    },
    /** A timeline export started in this page. */
    exported(result: HostedExport) {
      operation('export_finished', 'export', result.outcome, result.durationMs, { format: result.format, length: lengthBucket(result.lengthMs), ...errorOf(result.outcome, result.errorCode, result.errorReason) })
    },
    /** For the person to read: exactly what is waiting to be sent. */
    async queued(): Promise<{ queued: number; rows: HostedTelemetryRow[] }> {
      await update(() => {})
      const rows = copy.filter(row => row.createdAt > telemetryCutoff(now()))
      return { queued: rows.length, rows: rows.slice(0, 50).map(row => JSON.parse(row.payload) as HostedTelemetryRow) }
    },
    flush,
    dispose() {
      stop()
      for (const [name, listener, options] of events) win.removeEventListener(name, listener, options)
      win.document.removeEventListener('visibilitychange', onVisibility)
      listeners.clear()
    },
  }
}
export type HostedTelemetry = ReturnType<typeof createHostedTelemetry>

/**
 * With this page's own browser. Blocked storage means there is nowhere to keep a choice, so nobody is asked for one. Reading
 * either property can throw, and this runs before the canvas is mounted, so each is read once and inside the try.
 */
export function browserTelemetry(build: Pick<HostedTelemetryDeps, 'endpoint' | 'version' | 'channel'>): HostedTelemetry {
  let storage: Storage | undefined
  let store: HostedStore | undefined
  try {
    storage = window.localStorage
    const factory = window.indexedDB
    if (factory) store = createHostedStore(factory)
  } catch { /* unavailable */ }
  return createHostedTelemetry({ ...build, win: window, nav: navigator as HostedTelemetryDeps['nav'], storage, store, fetch: (input, init) => fetch(input, init) })
}
