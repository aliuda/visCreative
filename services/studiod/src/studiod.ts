import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { createFfmpegMedia, type MediaTools } from '@vis/assets'
import { isBuiltinProviderType, parseCloudApiBase } from '@vis/protocol'
import { readJobView, localDate, type ProviderAdapter, type ProviderDefaults, type ProviderType } from '@vis/generation'
import { acquireFileLock, LockHeldError, openAppDb, openSpaceDb, checkpointWal, type SqliteClient, appSchema, spaceSchema, eq, and, asc, inArray, isNull } from '@vis/storage'
import { VisError } from '@vis/domain'
import { createAdmissionGate } from './admission'
import { assertAgent } from './agents'
import { createGlobalGenerationQuota } from './generation-quota'
import { newSecret } from './auth'
import { createPluginLoader, type PluginLoader } from './plugin-loader'
import { createGateway, type Gateway, type ShutdownReason } from './gateway'
import { createProviderManager, type ProviderManager } from './providers'
import { createSystemSecretStore, type SecretStore } from './secret-store'
import { createHostingManager, type HostingManager } from './hosting'
import { createOutboundHttp, type OutboundHttp } from './outbound-http'
import type { UploadRequest } from './tos-upload'
import { listen } from './server'
import { type AgentRuntimes, createSpaceRegistry, type SpaceRegistry } from './space-host'
import { hasActiveMediaTasks } from './media-tasks'
import { createKeepAwake } from './keep-awake'
import { syncDirectory } from './transfer-client'
import { Transfers } from './transfers'
import { listenCloudUploads } from './cloud-upload-server'
import { CloudAccount } from './cloud-account'
import { createTelemetry, type Telemetry, type TelemetryBuild } from './telemetry'
import { createOnboarding, type Onboarding } from './onboarding'
import { adoptSamples, initOnboarding, repairOnboarding, resumeSamplePurge, sampleSpaceIds } from './onboarding-state'
import { telemetryOptedOut } from '../../../runtime/telemetry-opt-out'

/** studiod exits after this duration with no UI connections or active work (RFC 0004 "Lifecycle"). */
export const IDLE_EXIT_MS = 10 * 60_000

export type StudiodOptions = {
  pluginsEnabled?: boolean
  /** Application data directory: contains app.db, spaces/ and run/. */
  dataDir: string
  studiodVersion: string
  /** Added to the handshake (RFC 0063); absent for embedded and test daemons */
  runtimeInfo?: import('./runtime-info').RuntimeInfo
  /** RFC 0063: from the build, never from the environment; without it there is no telemetry at all */
  telemetry?: TelemetryBuild
  runtimes: AgentRuntimes
  watchdog?: import('@vis/workbench-core').TurnWatchdogOptions
  providers: ProviderAdapter[]
  providerTypes?: readonly ProviderType[]
  reportProviderDiagnostic?: (line: string) => void
  defaults: ProviderDefaults
  secretStore?: SecretStore
  hostingSecretStore?: SecretStore
  cloudApiBase?: string | undefined
  cloudSecretStore?: SecretStore
  cloudFetch?: typeof fetch
  hostingFetch?: typeof fetch
  hostingUploadRequest?: UploadRequest
  proxySecretStore?: SecretStore
  /** Test-only TLS and resolver overrides for proxied and direct outbound connections (RFC 0056). */
  proxyConnect?: import('node:tls').ConnectionOptions
  idleExitMs?: number
  /** Defaults to ffmpeg / ffprobe from PATH */
  media?: MediaTools
  mediaTaskTimeoutMs?: number
  now?: () => number
}

export type Studiod = {
  socketPath: string
  tokenPath: string
  gateway: Gateway
  spaces: SpaceRegistry
  onboarding: Onboarding
  /** The process should exit after the returned Promise completes. */
  stopped: Promise<ShutdownReason>
  stop(reason: ShutdownReason): Promise<void>
}

/** studiod is already running for this data directory. The caller should connect to that instance instead of starting another. */
export class StudiodRunningError extends Error {
  constructor(readonly dataDir: string) {
    super(`studiod is already using data directory ${dataDir}`)
    this.name = 'StudiodRunningError'
  }
}

export function runDir(dataDir: string) {
  return join(dataDir, 'run')
}

export function transferStagingDir(dataDir: string) {
  return join(runDir(dataDir), 'transfers')
}

async function migrateTransferStaging(dataDir: string) {
  const legacy = join(dataDir, 'transfers')
  const source = lstatSync(legacy, { throwIfNoEntry: false })
  if (!source) return
  const target = transferStagingDir(dataDir)
  if (!source.isDirectory()) throw new Error('Invalid legacy transfer directory')
  mkdirSync(target, { recursive: true, mode: 0o700 })
  if (!lstatSync(target).isDirectory()) throw new Error('Invalid protected transfer directory')
  for (const name of readdirSync(legacy)) {
    let directory = target
    if (lstatSync(join(target, name), { throwIfNoEntry: false })) {
      // A rollback can update both copies. Keep the active record and preserve the entire older entry for recovery.
      directory = mkdtempSync(join(target, '.legacy-conflict-'))
    }
    renameSync(join(legacy, name), join(directory, name))
    if (directory !== target) await syncDirectory(directory)
  }
  await syncDirectory(target)
  await syncDirectory(runDir(dataDir))
  await syncDirectory(legacy)
  rmdirSync(legacy)
  await syncDirectory(dataDir)
}

export async function startStudiod(opts: StudiodOptions): Promise<Studiod> {
  const now = opts.now ?? Date.now
  const run = runDir(opts.dataDir)
  mkdirSync(run, { recursive: true, mode: 0o700 })
  const socketPath = studiodEndpoint(opts.dataDir)
  const tokenPath = join(run, 'studiod.token')

  // Acquire the lock before touching data: opening the database in a second instance first would let recovery mark active turns as interrupted and take over generation jobs.
  let lock: { release(): void }
  try {
    lock = acquireFileLock(join(run, 'studiod.lock'))
  } catch (error) {
    if (error instanceof LockHeldError) throw new StudiodRunningError(opts.dataDir)
    throw error
  }

  // Gateway depends on the space registry and is created later; discard streamed text until there is somewhere to push it.
  let publishTransient: Gateway['publishTransient'] = () => {}
  let publishPluginsChanged: Gateway['publishPluginsChanged'] = () => {}
  let plugins: PluginLoader | undefined
  let appDb: ReturnType<typeof openAppDb> | undefined
  let spaces!: SpaceRegistry
  let providers: ProviderManager
  let hosting: HostingManager
  let outbound: OutboundHttp | undefined
  let telemetry: Telemetry | undefined
  const cloud = new CloudAccount({ apiBase: opts.cloudApiBase, secrets: opts.cloudSecretStore ?? createSystemSecretStore('vis-creative.cloud'), fetch: opts.cloudFetch, now })
  const media = opts.media ?? createFfmpegMedia()
  const admission = createAdmissionGate()
  try {
    // Protect pending data from earlier daemon versions before recovering any agent processes.
    await migrateTransferStaging(opts.dataDir)
    void cloud.initialize()
    const appDbPath = join(opts.dataDir, 'app.db')
    // Read before opening, which creates the file (RFC 0064)
    const existingProfile = existsSync(appDbPath)
    appDb = openAppDb(appDbPath)
    adoptSamples(appDb, opts.dataDir)
    await resumeSamplePurge(appDb, opts.dataDir, now())
    initOnboarding(appDb, opts.dataDir, existingProfile, now())
    repairOnboarding(appDb, opts.dataDir, now())
    outbound = createOutboundHttp({
      dataDir: opts.dataDir, secrets: opts.proxySecretStore ?? createSystemSecretStore('vis-creative.proxy'),
      providerExists: providerId => providers?.has(providerId) ?? false,
      providerMatches: (providerId, expected) => providers?.matches(providerId, expected) ?? false,
      holdProviders: operation => providers ? providers.hold(operation) : operation(), ...(opts.proxyConnect ? { connect: opts.proxyConnect } : {}),
    })
    await outbound.initialize()
    if (opts.telemetry) telemetry = createTelemetry({
      appDb, dataDir: opts.dataDir, studiodVersion: opts.studiodVersion, runtimeInfo: opts.runtimeInfo, build: opts.telemetry, now,
      uncheckedAgents: new Set(Object.entries(opts.runtimes).filter(([, runtime]) => !runtime?.availability).map(([kind]) => kind)),
      optedOut: telemetryOptedOut(process.env), ffmpegConfigured: isAbsolute(media.paths?.ffmpegPath ?? ''), fetch: outbound.fetchFor({ kind: 'telemetry' }),
    })
    hosting = createHostingManager({ dataDir: opts.dataDir, secrets: opts.hostingSecretStore ?? createSystemSecretStore('vis-creative.hosting'), fetch: opts.hostingFetch, uploadRequest: opts.hostingUploadRequest, outbound })
    await hosting.initialize()
    providers = createProviderManager({
      dataDir: opts.dataDir, builtins: opts.providers, defaults: opts.defaults, hosting, outbound,
      secrets: opts.secretStore ?? createSystemSecretStore(), media, ...(opts.providerTypes ? { providerTypes: opts.providerTypes } : {}),
      ...(opts.reportProviderDiagnostic ? { reportDiagnostic: opts.reportProviderDiagnostic } : {}),
      onChange(next, defaults, limits) {
        hostOptions.providers = next
        hostOptions.defaults = defaults
        hostOptions.limits = limits
        for (const host of spaces.opened()) { host.generation.configure(next, defaults, limits); host.scriptBatches.configure(next, defaults) }
      },
    })
    const quota = createGlobalGenerationQuota({ db: appDb, limits: providers.limits })
    // Complete the scan before recovering reservations; any project read failure aborts startup to avoid undercounting paid jobs.
    const paidJobs = []
    const activeWork: { spaceId: string; workItemId: string; acquiredAt: number }[] = []
    const samples = sampleSpaceIds(appDb)
    for (const space of appDb.select().from(appSchema.spaces).where(isNull(appSchema.spaces.deletedAt)).all()) {
      // The starter sample has neither jobs nor work, and lost files of it must not stop the app from starting
      if (samples.has(space.id)) continue
      const file = resolve(opts.dataDir, space.dir, 'space.db')
      if (!existsSync(file)) {
        // Empty projects never opened before have no database; existing reservations mean they cannot be treated as empty.
        const occupied = appDb.select().from(appSchema.workSlots).where(eq(appSchema.workSlots.spaceId, space.id)).get()
        if (occupied) throw new Error(`Project ${space.name} work item database is missing; executor slots cannot be safely recovered`)
        const pending = appDb.select().from(appSchema.generationQuota).where(and(eq(appSchema.generationQuota.spaceId, space.id), inArray(appSchema.generationQuota.state, ['queued', 'active']))).get()
        if (pending) throw new Error(`Project ${space.name} job database is missing; generation quota cannot be safely recovered`)
        if (space.lastOpenedAt !== null) throw new Error(`Project ${space.name} work item database is missing; executor slots cannot be safely recovered`)
        continue
      }
      const spaceDb = openSpaceDb(file, telemetry?.migrated)
      try {
        for (const item of spaceDb.select().from(spaceSchema.workItems).where(and(eq(spaceSchema.workItems.status, 'in_progress'), isNull(spaceSchema.workItems.archivedAt))).all()) {
          const linked = spaceDb.select().from(spaceSchema.sessions).where(eq(spaceSchema.sessions.workItemId, item.id)).orderBy(asc(spaceSchema.sessions.createdAt), asc(spaceSchema.sessions.id)).all()
          const kind = (linked.find(session => session.archivedAt === null) ?? linked[0])?.agentKind ?? item.agentKind
          if (!kind) continue
          try { assertAgent(opts.runtimes, kind) }
          catch (error) {
            // Manual board moves preserve status, but removed adapters cannot occupy execution slots.
            if (error instanceof VisError && error.details?.reason === 'session.agent_unconfigured') continue
            throw error
          }
          activeWork.push({ spaceId: space.id, workItemId: item.id, acquiredAt: item.statusChangedAt })
        }
        for (const job of spaceDb.select().from(spaceSchema.generationJobs).all()) {
          const configuration = (job.params as { providerConfiguration?: { type?: string } }).providerConfiguration
          const type = configuration?.type ?? providers.adapters().find(adapter => adapter.id === job.provider)?.type ?? job.provider
          if (isBuiltinProviderType(type)) continue
          // Backfill daily counts for legacy jobs; unfinished jobs must also pass the global concurrency gate.
          if (job.quotaDate === null) {
            job.quotaDate = localDate(job.createdAt)
            spaceDb.update(spaceSchema.generationJobs).set({ quotaDate: job.quotaDate }).where(eq(spaceSchema.generationJobs.id, job.id)).run()
          }
          paidJobs.push({ jobId: job.id, spaceId: space.id, kind: job.kind, createdAt: job.createdAt, quotaDate: job.quotaDate, status: job.status })
        }
      } finally { spaceDb.$client.close() }
    }
    quota.reconcile(paidJobs)
    // Recovered queues can dispatch as soon as a space opens, before the gateway starts listening.
    if (opts.pluginsEnabled ?? (process.env.VIS_PLUGINS !== 'off')) {
      plugins = createPluginLoader({
        appDb, dataDir: opts.dataDir,
        onChange(revision) {
          if (!plugins?.isSpeedMonitorActive()) {
            for (const host of spaces.opened()) host.sessions.stopSpeedMonitoring()
          }
          publishPluginsChanged(revision)
        },
      })
    }
    const hostOptions = {
      ...(plugins ? { isSpeedMonitorActive: plugins.isSpeedMonitorActive } : {}),
      admission, media, ...(opts.mediaTaskTimeoutMs !== undefined ? { mediaTaskTimeoutMs: opts.mediaTaskTimeoutMs } : {}),
      runtimes: opts.runtimes, providers: providers.adapters(), defaults: providers.defaults(), limits: providers.limits(), now,
      ...(opts.watchdog ? { watchdog: opts.watchdog } : {}),
      resolveProvider: providers.resolve,
      mapSubmitError: providers.mapSubmitError,
      onSubmitError: providers.logSubmitError,
      quotaForSpace: quota.forSpace,
      keepAwake: createKeepAwake,
      ...(telemetry ? { telemetry } : {}),
      onTransient: (spaceId: string, event: Parameters<Gateway['publishTransient']>[1]) => publishTransient(spaceId, event),
    }
    spaces = createSpaceRegistry({ appDb, dataDir: opts.dataDir, now, host: hostOptions })
    spaces.workSlots.reconcile(activeWork)
    await spaces.recoverDeletes()
    for (const { spaceId } of spaces.list()) {
      const host = spaces.get(spaceId)!
      await host.work.recoverRecalls()
      await host.workDeletion.recover()
      host.generation.start()
      host.scriptBatches.startScheduler()
    }
    spaces.workSlots.drain()
  } catch (error) {
    await cloud.close()
    await outbound?.close()
    if (spaces) await spaces.closeAll()
    telemetry?.close()
    appDb?.$client.close()
    lock.release()
    throw error
  }
  const db = appDb
  const onboarding = createOnboarding({ appDb: db, dataDir: opts.dataDir, spaces, runtimes: opts.runtimes, providers, now })

  let resolveStopped!: (reason: ShutdownReason) => void
  const stopped = new Promise<ShutdownReason>(r => { resolveStopped = r })
  let stopping: Promise<void> | undefined

  const uiToken = newSecret()
  const transfers = parseCloudApiBase(opts.cloudApiBase).base
    ? new Transfers(transferStagingDir(opts.dataDir), spaces, cloud, opts.studiodVersion, admission) : undefined
  const gateway = createGateway({
    ...(plugins ? { plugins } : {}),
    appDb: db, spaces, uiToken, studiodVersion: opts.studiodVersion, runtimeEpoch: randomUUID(),
    ...(opts.runtimeInfo ? { runtimeInfo: opts.runtimeInfo } : {}),
    ...(telemetry ? { telemetry } : {}),
    onShutdown: reason => { void stop(reason) },
    admission,
    media, providers, onboarding, hosting, proxy: outbound, cloud, ...(transfers ? { transfers } : {}), now, dataDir: opts.dataDir,
    usage: () => {
      const date = localDate(now())
      const ledger = db.select().from(appSchema.generationQuota).where(eq(appSchema.generationQuota.date, date)).all()
      const names = new Map(spaces.list().map(space => [space.spaceId, space.name]))
      const jobs = ledger.flatMap(row => {
        if (!names.has(row.spaceId)) return []
        const host = spaces.get(row.spaceId)
        const job = host && readJobView(host.db, row.jobId)
        return job ? [{ ...job, spaceId: row.spaceId, spaceName: names.get(row.spaceId) ?? row.spaceId }] : []
      })
      const count = (kind: 'image' | 'video' | 'audio', byAgent = false) => ledger.filter(row => row.kind === kind && (!byAgent || row.byAgent)).length
      return { date, image: count('image'), video: count('video'), audio: count('audio'), agent: { image: count('image', true), video: count('video', true), audio: count('audio', true) }, limits: providers.limits(), jobs, deletedProjectJobs: ledger.filter(row => !names.has(row.spaceId)).length }
    },
  })
  publishTransient = gateway.publishTransient
  publishPluginsChanged = gateway.publishPluginsChanged
  let uploads: Awaited<ReturnType<typeof listenCloudUploads>> | undefined
  let server: Server
  try {
    if (transfers) {
      transfers.startMaintenance()
      uploads = await listenCloudUploads(socketPath, uiToken, transfers, admission)
    }
    server = await listen(socketPath, gateway)
  } catch (error) {
    uploads?.close()
    await transfers?.close()
    await gateway.close()
    await cloud.close()
    await spaces.closeAll()
    telemetry?.close()
    await outbound?.close()
    db.$client.close()
    lock.release()
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new StudiodRunningError(opts.dataDir)
    throw error
  }
  // Write the token after the socket is ready: the main process can connect as soon as it reads the token.
  writeFileSync(tokenPath, uiToken, { mode: 0o600 })

  const idleExitMs = opts.idleExitMs ?? IDLE_EXIT_MS
  const idleCheckMs = Math.min(60_000, idleExitMs)
  let idleSince: number | undefined
  let lastCheck = false
  const idleTimer = setInterval(() => {
    const { activeTurns, activeJobs } = gateway.activity()
    const idle = !transfers?.busy && gateway.uiConnections() === 0 && activeTurns === 0 && activeJobs === 0 && spaces.opened().every(host => !hasActiveMediaTasks(host.db) && !host.handOver.active())
    if (!idle) { idleSince = undefined; lastCheck = false; return }
    const becameIdle = idleSince === undefined
    idleSince ??= now()
    const idleFor = now() - idleSince
    if (idleFor >= idleExitMs) return void stop('idle')
    // RFC 0063: most sessions are shorter than the timer, so rows leave when the work ends and once more on the last check.
    // Nobody waits: a request the exit cuts off keeps its rows.
    const last = !lastCheck && idleFor + idleCheckMs >= idleExitMs
    if (last) lastCheck = true
    if (becameIdle || last) void telemetry?.flush()
  }, idleCheckMs)
  idleTimer.unref()

  /**
   * "Exit and stop": stop accepting connections, terminate Agent processes and stop advancing generation jobs (without cancelling; resume on next startup).
   * SessionService.recover marks turns as interrupted on the next startup.
   */
  function stop(reason: ShutdownReason): Promise<void> {
    stopping ??= (async () => {
      clearInterval(idleTimer)
      const serverClosed = new Promise<void>(r => server.close(() => r()))
      const uploadServer = uploads
      const uploadsClosed = uploadServer && new Promise<void>(resolve => uploadServer.close(() => resolve()))
      uploadServer?.closeAllConnections()
      await transfers?.close()
      await uploadsClosed
      await gateway.close()
      await cloud.close()
      await serverClosed
      // RFC 0065: extra safety before another version opens these files. It is optional and has ten seconds for all of them.
      const deadline = Date.now() + 10_000
      const checkpoint = reason === 'upgrade' ? (client: SqliteClient) => {
        const result = Date.now() < deadline ? checkpointWal(client) : 'skipped'
        if (result !== 'done') console.warn(`[studiod] Checkpoint before the update: ${result}`)
      } : undefined
      await spaces.closeAll(checkpoint)
      // After the projects, whose last tasks end as interrupted; the request in flight is cut, not awaited
      telemetry?.close()
      await Promise.all(opts.providers.map(adapter => adapter.shutdown?.()))
      await outbound?.close()
      checkpoint?.(db.$client)
      db.$client.close()
      rmSync(tokenPath, { force: true })
      // Release last: only then can a new instance take over this data directory.
      lock.release()
      resolveStopped(reason)
    })()
    return stopping
  }

  return { socketPath, tokenPath, gateway, spaces, onboarding, stopped, stop }
}
