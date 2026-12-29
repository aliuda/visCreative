import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { VisError } from '@vis/domain'
import { builtinProviderTypes } from '@vis/generation'
import { durationBucket, lengthBucket, telemetryError, TelemetryProvider, TelemetrySender, TelemetryVersion, utcDay, type BuildChannel, type ClientDeclaration, type JobStatus, type MediaKind, type MethodParams, type MethodResult, type SetupAnswer, type TelemetryConsent, type TelemetryExportFormat, type TelemetryOutcome, type TelemetryState } from '@vis/protocol'
import { appSchema, min, notInArray, openTelemetryDb, type AppDb } from '@vis/storage'
import { sampleSpaceIds } from './onboarding-state'
import type { RuntimeInfo } from './runtime-info'
import { agreed, readConsent, readDisabledVersion, writeDisabledVersion } from './telemetry-consent'
import { createTelemetrySender } from './telemetry-sender'
import { createTelemetryStore, type Identity, type Operation, type Result, type TelemetryStore } from './telemetry-store'

const PERIODIC_MS = 15 * 60_000
/** A hook slower than this would be felt; telemetry stops instead. */
const SLOW_WRITE_MS = 50
/** What a daemon can see before its first launcher connects: one start, with its recovered jobs and tasks. */
const EARLY_LIMIT = 1000

export type TelemetryBuild = {
  /** Compiled in by the packaging job only. Empty means this build never collects or sends. */
  endpoint: string
  buildChannel: BuildChannel
  /** Test-only: timing and database faults. */
  firstFlushMs?: number
  periodicMs?: number
  slowWriteMs?: number
  openDb?: typeof openTelemetryDb
}
export type TelemetryJob = { jobId: string; kind: MediaKind; providerType: string | undefined; baseUrl: string | undefined; regenerate: boolean }
export type TelemetryExport = { taskId: string; format: TelemetryExportFormat; lengthMs?: number }
type StoredError = { code?: unknown; data?: { reason?: unknown } | undefined } | null | undefined

const thrownError = (error: unknown) => error instanceof VisError ? telemetryError(error.code, error.details?.reason) : telemetryError((error as { code?: unknown } | null)?.code, undefined)
/** The app answered no: the request was wrong or came too late, and nothing the author made was at risk. */
const isRefusal = (error: unknown) => error instanceof VisError && error.code !== 'unavailable'

/** A listed service only at its own address. A compatible service behind another URL is custom, and the URL goes no further. */
export function classifyProvider(type: string | undefined, baseUrl: string | undefined): { provider_class: 'vendor' | 'custom' | 'local'; provider: TelemetryProvider } {
  if (type === 'render' || type === 'baku') return { provider_class: 'local', provider: type }
  const known = TelemetryProvider.safeParse(type)
  const official = known.success && builtinProviderTypes.find(entry => entry.type === type)?.regions.some(region => region.baseUrl === baseUrl)
  return official ? { provider_class: 'vendor', provider: known.data } : { provider_class: 'custom', provider: 'custom' }
}

/**
 * RFC 0063: opt-in telemetry of one daemon. Every hook returns at once, never throws and does nothing without consent.
 * A storage error or a slow write turns telemetry off for the run; nothing else in the app can tell.
 */
export function createTelemetry(deps: {
  appDb: AppDb
  dataDir: string
  studiodVersion: string
  runtimeInfo?: RuntimeInfo | undefined
  build: TelemetryBuild
  /** The daemon's own environment opted out */
  optedOut: boolean
  /** Agents the app lists without having checked that they are installed */
  uncheckedAgents: ReadonlySet<string>
  /** Known without a probe; the desktop app ships ffmpeg */
  ffmpegConfigured: boolean
  fetch: typeof fetch
  now: () => number
}) {
  const { build, now, studiodVersion } = deps
  const { buildChannel } = build
  // Two locks: without an endpoint there is nowhere to send, and a dev build stays silent even if it had one
  const available = build.endpoint !== '' && buildChannel !== 'dev' && TelemetryVersion.safeParse(studiodVersion).success
  const file = join(deps.dataDir, 'telemetry.db')
  let consent: TelemetryConsent = readConsent(deps.appDb)
  let store: TelemetryStore | undefined
  let silenced: 'opted_out' | 'undeclared' | undefined
  let emptied = false
  let failed = false
  let disabledVersion = available ? readDisabledVersion(deps.appDb) : undefined
  /** The launcher that spoke last. Until one has, telemetry.db is neither opened nor sent from. */
  let launcher: ClientDeclaration | undefined
  /** Set when the author agreed during this run: what began earlier is not collected */
  let agreedAt = 0
  /** Seen before a launcher spoke, in memory only. A yes from it writes them; anything else drops them. */
  let early: ((store: TelemetryStore) => void)[] = []
  let caller: ClientDeclaration | undefined
  let firstFlush: ReturnType<typeof setTimeout> | undefined
  let periodic: ReturnType<typeof setInterval> | undefined
  const setup: { vendor_provider: SetupAnswer; ffmpeg: SetupAnswer; agents: SetupAnswer } = { vendor_provider: 'unknown', ffmpeg: deps.ffmpegConfigured ? 'yes' : 'unknown', agents: 'unknown' }
  // Projects opened in this run and saves already on record, so repeats cost no write
  const openedSpaces = new Set<string>()
  const savedKeys = new Set<string>()

  const version = () => launcher?.appVersion ?? studiodVersion
  const collecting = () => store !== undefined && disabledVersion !== version()
  const sender = createTelemetrySender({
    endpoint: build.endpoint, fetch: deps.fetch, now,
    sender() {
      if (!launcher || !collecting()) return undefined
      // The server refuses the whole batch of a sender it does not accept, and its rows would be lost one by one
      const parsed = TelemetrySender.safeParse({ app_version: launcher.appVersion, build_channel: buildChannel, client_surface: launcher.surface })
      return parsed.success ? parsed.data : undefined
    },
    batch: envelope => store!.batch(consent.generation, envelope, now()),
    settle: results => store!.settle(results),
    disabled(disabled) {
      disabledVersion = disabled
      writeDisabledVersion(deps.appDb, disabled)
      store!.purgeQueue()
    },
  })

  function removeFiles() {
    // Left behind by a refused deletion, they are removed at the next start; without consent nothing reads them
    for (const suffix of ['', '-wal', '-shm']) try { rmSync(file + suffix, { force: true }) } catch { /* next start */ }
  }
  /** Ends collection for now: no request survives, no timer fires, no handle stays open. */
  function halt() {
    sender.abort()
    if (firstFlush) clearTimeout(firstFlush)
    if (periodic) clearInterval(periodic)
    firstFlush = periodic = undefined
    early = []
    const open = store
    store = undefined
    try { open?.close() } catch { /* a broken file can refuse to close */ }
  }
  function fail(error: unknown) {
    failed = true
    halt()
    const code = String((error as { code?: unknown } | null)?.code ?? 'unknown')
    if (code.startsWith('SQLITE_CORRUPT') || code === 'SQLITE_NOTADB') removeFiles()
    // The code only: a message can hold a path
    console.error(`[telemetry] Turned off for this run (${/^[A-Z_]+$/.test(code) ? code : 'unknown'})`)
  }
  const openStore = () => createTelemetryStore((build.openDb ?? openTelemetryDb)(file), { osPlatform: deps.runtimeInfo?.osPlatform, osVersionMajor: deps.runtimeInfo?.osVersionMajor })

  function start(justAgreed: boolean) {
    if (store || failed || silenced || !launcher || !agreed(consent) || disabledVersion === version()) return
    const seen = early
    early = []
    try {
      store = openStore()
      store.initialize(consent.generation, () => ({ version: version(), cohort: justAgreed && consent.generation === 0 ? profileAge() : 'reset' }), now())
      store.sweep(now())
    } catch (error) { fail(error); return }
    for (const run of seen) hook(run)
    if (!store) return
    periodic = setInterval(() => { void flush() }, build.periodicMs ?? PERIODIC_MS)
    periodic.unref()
  }
  /** A profile is fresh when its first project was created on the day the author agreed. */
  function profileAge() {
    // The starter sample is the app's, not a project of theirs (RFC 0064)
    const samples = [...sampleSpaceIds(deps.appDb)]
    const first = deps.appDb.select({ at: min(appSchema.spaces.createdAt) }).from(appSchema.spaces).where(notInArray(appSchema.spaces.id, samples)).get()?.at
    return first === null || first === undefined || utcDay(first) === utcDay(now()) ? 'fresh' : 'preexisting'
  }
  /** Someone sharing this daemon said no, or said nothing. The stored choice stays, and collection ends until the daemon exits. */
  function silence(reason: 'opted_out' | 'undeclared') {
    silenced ??= reason
    // Once is enough: nothing is written again in this run
    if (emptied) return
    emptied = true
    sender.abort()
    if (agreed(consent)) {
      try {
        if (store) store.purgeQueue()
        else if (existsSync(file)) { store = openStore(); store.purgeQueue() }
      } catch {
        // What cannot be emptied is deleted, so a later run has nothing to send
        halt()
        removeFiles()
      }
    }
    halt()
  }

  const waiting = () => available && !launcher && !silenced && agreed(consent)
  /** Runs one write beside a product operation that has already committed. */
  function hook(run: (store: TelemetryStore) => void) {
    if (waiting()) { if (early.length < EARLY_LIMIT) early.push(run); return }
    if (!store || !collecting()) return
    const began = performance.now()
    try { run(store) } catch (error) { fail(error); return }
    if (performance.now() - began > (build.slowWriteMs ?? SLOW_WRITE_MS)) { fail({ code: 'SLOW_WRITE' }); return }
    try { if (!firstFlush && store.queued(now())) scheduleFirstFlush() } catch (error) { fail(error) }
  }
  function scheduleFirstFlush() {
    // Spread out, so that a release does not make every app call at the same second
    firstFlush = setTimeout(() => { void flush() }, build.firstFlushMs ?? 30_000 + Math.random() * 30_000)
    firstFlush.unref()
  }
  async function flush(): Promise<void> {
    if (!store || !launcher || !collecting()) return
    try {
      const snapshot = identity(launcher)
      if (snapshot.app_version === studiodVersion) store.setupSnapshot(snapshot, setup, consent.generation, now())
      store.sweep(now())
      await sender.flush()
      store?.checkpoint()
    } catch (error) { if (store) fail(error) }
  }

  const identity = (client: ClientDeclaration | undefined): Identity => ({
    // Work without a surface has no app either, so it carries the daemon's version
    app_version: client?.appVersion ?? studiodVersion, studiod_version: studiodVersion, build_channel: buildChannel as 'preview' | 'release',
    ...(client ? { client_surface: client.surface } : {}),
  })
  /**
   * Eligibility comes before every flag and cap: an app on a daemon of another release is no evidence about either, and
   * counting it first would use up an exposure that its own release then lacks.
   */
  const eligible = (client: ClientDeclaration | undefined) => !client || client.appVersion === studiodVersion
  const projectOperation = (client: ClientDeclaration | undefined, op: 'open' | 'migrate' | 'restore' | 'save'): Operation =>
    ({ event: 'project_operation_finished', key: op, identity: identity(client), props: { op }, ...(op === 'save' ? { flaggedOnly: true } : {}) })
  const outcomeOf = (error: unknown, failedNow: boolean): Result => failedNow ? { outcome: 'failed', props: thrownError(error) } : { outcome: 'succeeded' }

  /** Records an operation with a real start: a crash in between leaves a ledger row that ends as not_observed. */
  function around<T>(operation: () => Operation, client: ClientDeclaration | undefined, run: (replayed: () => void) => T, timed = false, done?: () => void): T {
    let replay = false
    const replayed = () => { replay = true }
    if (!collecting() || !eligible(client)) return run(replayed)
    const opId = `op:${crypto.randomUUID()}`
    hook(store => store.begin(opId, operation(), consent.generation, now()))
    const settle = (error: unknown, failedNow: boolean) => hook(store => {
      if (replay || (failedNow && isRefusal(error))) return store.abandon(opId)
      const at = now()
      store.finish(opId, startedAt => { const result = outcomeOf(error, failedNow); return timed ? { ...result, props: { ...result.props, duration: durationBucket(at - startedAt) } } : result }, at)
      if (!failedNow) done?.()
    })
    let result: T
    try { result = run(replayed) } catch (error) { settle(error, true); throw error }
    if (result instanceof Promise) return result.then(value => { settle(undefined, false); return value }, error => { settle(error, true); throw error }) as T
    settle(undefined, false)
    return result
  }
  const finish = (opId: string, outcome: TelemetryOutcome, error: StoredError, at = now()) => (store: TelemetryStore) =>
    store.finish(opId, startedAt => ended(outcome, error, at - startedAt), at)
  const ended = (outcome: TelemetryOutcome, error: StoredError, ms: number): Result =>
    ({ outcome, props: { duration: durationBucket(ms), ...(error && (outcome === 'failed' || outcome === 'unknown') ? telemetryError(error.code, error.data?.reason) : {}) } })

  if (available) {
    if (!agreed(consent)) removeFiles()
    // Its queue is emptied when the first launcher connects: until one has, this run does not touch telemetry.db
    if (deps.optedOut) silenced = 'opted_out'
  }

  return {
    available,
    /** A UI connection introduced itself, or did not. */
    declare(client: ClientDeclaration | undefined) {
      if (!available) return
      if (silenced || client?.telemetry !== 'allowed') { silence(client ? 'opted_out' : 'undeclared'); return }
      launcher = client
      start(false)
      early = []
    },
    /** The choice in app.db has just been committed. A yes starts collection; anything else aborts the request, then deletes the file. */
    consentChanged(next: TelemetryConsent) {
      consent = next
      if (!available) return
      if (agreed(next)) {
        if (!store) agreedAt = now()
        start(true)
        return
      }
      sender.abort()
      // Emptied before it is deleted, because a deletion can be refused, and a later yes would then find the old profile
      try { if (existsSync(file)) (store ??= openStore()).erase() } catch { /* a file that cannot be read is deleted below */ }
      halt()
      removeFiles()
      savedKeys.clear()
      openedSpaces.clear()
    },
    /** Attributes work started synchronously inside `run` to this UI connection. Work a timer starts later has no surface. */
    from<T>(client: ClientDeclaration | undefined, run: () => T): T {
      const outer = caller
      caller = client
      try { return run() } finally { caller = outer }
    },

    jobCreated(job: TelemetryJob) {
      const client = caller
      if (job.providerType === 'mock' || !eligible(client)) return
      const at = now()
      hook(store => {
        const provider = classifyProvider(job.providerType, job.baseUrl)
        const key = provider.provider_class === 'local' ? 'local_render' : 'generation'
        store.begin(`job:${job.jobId}`, { event: 'generation_finished', key, providerKey: `${key}:${provider.provider}`, identity: identity(client), props: { kind: job.kind, ...provider, is_regenerate: job.regenerate } }, consent.generation, at)
      })
    },
    jobChanged(job: { jobId: string; status: JobStatus; error?: unknown }) {
      const opId = `job:${job.jobId}`
      const error = job.error as StoredError
      const at = now()
      if (job.status === 'unknown') hook(store => store.hold(opId, startedAt => ended('unknown', error, at - startedAt), at))
      else if (job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled') hook(finish(opId, job.status, error))
      else hook(store => store.resume(opId, at))
    },
    exportCreated(task: TelemetryExport) {
      const client = caller
      if (!eligible(client)) return
      const at = now()
      hook(store => store.begin(`task:${task.taskId}`, { event: 'export_finished', key: 'export', identity: identity(client), props: { format: task.format, ...(task.lengthMs === undefined ? {} : { length: lengthBucket(task.lengthMs) }) } }, consent.generation, at))
    },
    exportEnded(task: { taskId: string; succeeded: boolean; error?: StoredError }) {
      const code = task.error?.code
      // An orderly stop also writes media.interrupted, so it is never called a crash
      hook(finish(`task:${task.taskId}`, task.succeeded ? 'succeeded' : code === 'media.cancelled' ? 'cancelled' : code === 'media.interrupted' ? 'interrupted' : 'failed', task.error))
    },
    writingExport<T>(client: ClientDeclaration | undefined, format: 'md' | 'docx' | 'pdf', run: () => T): T {
      return around(() => ({ event: 'export_finished', key: 'export', identity: identity(client), props: { format } }), client, run, true)
    },
    /** Only the first time a project opens in this run is an open; later subscriptions read what is already in memory. */
    projectOpen<T>(client: ClientDeclaration | undefined, spaceId: string, run: () => T): T {
      return openedSpaces.has(spaceId) ? run() : around(() => projectOperation(client, 'open'), client, run, false, () => openedSpaces.add(spaceId))
    },
    /** A request answered from the record of an earlier one restores nothing, so it is not another operation. */
    projectRestore<T>(client: ClientDeclaration | undefined, run: (replayed: () => void) => T): T {
      return around(() => projectOperation(client, 'restore'), client, run)
    },
    migrated(...failure: [error?: unknown]) {
      const at = now()
      hook(store => store.observe(projectOperation(undefined, 'migrate'), outcomeOf(failure[0], failure.length > 0), consent.generation, at))
    },
    /** `run` calls `applying` when it really writes; a replayed request returns the first answer without doing so. */
    projectSave<T>(client: ClientDeclaration, run: (applying: () => void) => T): T {
      let applied = false
      const saved = (failedNow: boolean, error?: unknown) => {
        const key = `${client.appVersion}|${client.surface}|${failedNow}`
        if (!collecting() || savedKeys.has(key) || !eligible(client)) return
        hook(store => { store.observe(projectOperation(client, 'save'), outcomeOf(error, failedNow), consent.generation, now()); savedKeys.add(key) })
      }
      let result: T
      try { result = run(() => { applied = true }) } catch (error) { if (!isRefusal(error)) saved(true, error); throw error }
      if (applied) saved(false)
      return result
    },
    record(client: ClientDeclaration | undefined, params: MethodParams<'telemetry.record'>) {
      if (!client) return
      const at = now()
      if (params.event === 'day_active') { hook(store => store.dayActive(identity(client), consent.generation, at)); return }
      if (!eligible(client) || at - params.durationMs < agreedAt) return
      hook(store => store.observe({ event: 'startup_finished', key: 'startup', identity: identity(client), props: { stage: params.stage, attach: params.attach, duration: durationBucket(params.durationMs) } }, { outcome: params.outcome }, consent.generation, at))
    },
    /** Answers the app already had for its own screens. Telemetry never asks a tool or service anything. */
    noteSetup(known: Partial<typeof setup>) { Object.assign(setup, known) },
    noteAgents(agents: readonly { kind: string; available: boolean }[]) {
      setup.agents = agents.some(agent => agent.available && !deps.uncheckedAgents.has(agent.kind)) ? 'yes' : agents.some(agent => agent.available) ? 'unknown' : 'no'
    },

    status(): MethodResult<'telemetry.status'> {
      // Silence comes first, also before a choice: the app must not ask for something it cannot do in this run
      const state: TelemetryState = !available ? 'off' : silenced ?? (!agreed(consent) ? 'off' : failed ? 'failed' : disabledVersion === version() ? 'version_disabled' : 'on')
      try { return { available, state, queued: store?.queued(now()) ?? 0, rows: store?.preview(now()) ?? [] } }
      catch (error) { fail(error); return { available, state: 'failed', queued: 0, rows: [] } }
    },
    flush,
    /** Aborts the request instead of waiting for it; its rows stay queued and the server recognizes them next time. */
    close: halt,
  }
}
export type Telemetry = ReturnType<typeof createTelemetry>
