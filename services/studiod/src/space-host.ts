import { refreshReviews } from './reviews'
import { createSkillLibrary, type SkillLibrary } from './skill-library'
import { createSkillProjection, type RecordedPaths } from './skill-projection'
import { createWorkingHabits, type WorkingHabits } from './working-habits'
import { createTextDeletionService } from './text-deletion'
import { readSeriesTexts } from './series-text'
import { createTextProposalService } from './text-proposals'
import { createSceneProposalService } from './scene-proposals'
import { createTimelineSnapshotService, type TimelineSnapshotService } from './timeline-snapshots'
import { createSkillService, type SkillService } from './skills'
import { attachmentPath } from './attachment'
import { createSpaceLifecycle } from './space-lifecycle'
import { accessSync, constants, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { importProjectPackage, PackageRefused, packageError, safeDirectoryName } from './project-package'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { type AssetStore, createAssetStore, type MediaTools } from '@vis/assets'
import { createMediaTaskService, type MediaTaskService } from './media-tasks'
import { createMediaPreviewService, type MediaPreviewService } from './media-previews'
import { createScrubProxyService, type ScrubProxyService } from './scrub-proxies'
import { createOwnedFlights, type OwnedFlights } from './owned-flights'
import { createInspectCache, type InspectCache } from './inspect-cache'
import { createMediaSearch, type MediaSearch } from './media-search'
import { createShotLabelService, type ShotLabelService } from './shot-labels'
import { createSourceRelinkService, type SourceRelinkService } from './source-relink'
import { createTimelineCommentService, type TimelineCommentService } from './timeline-comments'
import { createTimelineInspect, type TimelineInspectService } from './timeline-inspect'
import { type CanvasService, createCanvasService, createOrganizeProposalService, markScriptEntitiesChanged, migrateScriptEntities, type SpaceRole } from '@vis/canvas-core'
import { createEntityService, createSeriesEntityService, detachSeriesEntities, createSeriesLibrary, type EntityService, type SeriesEntityService, type SeriesLibrary } from '@vis/library-core'
import { createSeriesRegistry, type SeriesRegistry } from './series-registry'
import { newId, VisError } from '@vis/domain'
import { createGenerationService, type GenerationService, type GenerationServiceDeps, type GenerationQuota, type ProviderAdapter, type ProviderDefaults } from '@vis/generation'
import { type AppDb, appSchema, and, asc, desc, eq, inArray, isNull, fingerprint, openSpaceDb, openSpaceDbReadOnly, type SpaceDb, spaceSchema, type SpaceTx } from '@vis/storage'
import { memoryOrganizeTaskText, PROJECT_NAME_MAX, type AgentCommand, type AgentKind, type AgentModelOption, type GenerationLimits, type MediaTaskProgress, type MethodParams, type SpaceCreateInput, type SpaceKind, type SpaceSeries, type SpaceSummary, type TransientEvent, type TurnSpeed } from '@vis/protocol'
import { type AgentEvent, type AgentRuntimePort, createSessionService, type RequestApproval, reserveWritableRoots, type SessionService } from '@vis/workbench-core'
import { listProjectSkills, validateDirectory } from './filesystem'
import { createWorkService, type WorkService } from './work-service'
import { createWorkDeletionService } from './work-deletion'
import { createHandOverService, type HandOverService } from './hand-over'
import { createWorkSlots, type WorkSlots } from './work-slots'
import { createScriptBatchService, type ScriptBatchService } from './script-batches'
import { bindRunTurn, createLibraryService, createMemoryService, dueAutoOrganize, forgetMemoryDelivery, isOrganizerMessage, memoryRunMessageRequestId, refreshMemoryHealth, startAutoOrganizeRun, sweepMemory, type LibraryService, type MemoryService } from '@vis/library-core'
import { memoryAwareDelivery, packMemoryForTurn } from './memory-context'
import { createHistorySearch, type HistorySearch } from './history-search'
import { agentLabel, assertAgent, listAgents } from './agents'
import type { Telemetry } from './telemetry'
import type { AdmissionGate } from './admission'
import { localOnly, sampleLocalOnly, sampleSpaceIds } from './onboarding-state'

/**
 * Agent runtimes are supplied externally (by each Agent adapter): persistent events reach this space's SessionService via report,
 * while streamed text goes directly to the UI via stream.
 */
export type AgentRuntimeFactory = ((ctx: { spaceId: string; dir: string; db: SpaceDb; workDir: (sessionId: string) => string; report: (event: AgentEvent) => void; stream: (event: TransientEvent) => void; requestApproval: RequestApproval; forbiddenPaths?: readonly string[] }) =>
  AgentRuntimePort & { dispose?(): Promise<void> }) & {
    descriptor?: import('@vis/workbench-core').AgentDescriptor
    modelsSupported?: boolean
    availability?: () => { available: boolean; reason?: string }
  }

/** One factory per Agent kind; unconfigured kinds fail to start at delivery time. */
export type AgentRuntimes = Partial<Record<AgentKind, AgentRuntimeFactory>>

type AgentOptionsCache = Map<AgentKind, { expiresAt: number; result: Promise<AgentModelOption[]> }>
type AgentCommandsCache = Map<AgentKind, { expiresAt: number; result: Promise<AgentCommand[]> }>

/** Route calls to the runtime matching the session agentKind. */
function routeByAgentKind(db: SpaceDb, runtimes: Partial<Record<AgentKind, ReturnType<AgentRuntimeFactory>>>, optionsCache: AgentOptionsCache, commandsCache: AgentCommandsCache, now: () => number): AgentRuntimePort & { dispose(): Promise<void> } {
  const pick = (sessionId: string) => {
    const kind = db.select({ kind: spaceSchema.sessions.agentKind }).from(spaceSchema.sessions).where(eq(spaceSchema.sessions.id, sessionId)).get()?.kind
    const runtime = kind && Object.hasOwn(runtimes, kind) ? runtimes[kind] : undefined
    if (!runtime) throw VisError.of('unavailable', 'session.agent_unconfigured', { kind: kind ?? 'unknown' }, `${kind ?? 'unknown'} Agent is not configured`)
    return runtime
  }
  return {
    async agentOptions(kind, options) {
      const cached = optionsCache.get(kind)
      if (cached && cached.expiresAt > now()) return cached.result
      const runtime = Object.hasOwn(runtimes, kind) ? runtimes[kind] : undefined
      if (!runtime) throw VisError.of('unavailable', 'session.agent_unconfigured', { kind }, `${kind} Agent is not configured`)
      if (!runtime.agentOptions) throw VisError.of('unavailable', 'session.agent_models_unsupported', { kind }, `${kind} Agent does not support reading model lists`)
      const result = Promise.resolve().then(() => runtime.agentOptions!(kind, options))
      const entry = { expiresAt: Infinity, result }
      optionsCache.set(kind, entry)
      try {
        const models = await result
        entry.expiresAt = now() + 10 * 60_000
        return models
      } catch (error) {
        optionsCache.delete(kind)
        throw error
      }
    },
    async agentCommands(kind) {
      const cached = commandsCache.get(kind)
      if (cached && cached.expiresAt > now()) return cached.result
      const runtime = Object.hasOwn(runtimes, kind) ? runtimes[kind] : undefined
      if (!runtime?.agentCommands) return []
      const result = Promise.resolve().then(() => runtime.agentCommands!(kind))
      const entry = { expiresAt: Infinity, result }
      commandsCache.set(kind, entry)
      try {
        const commands = await result
        entry.expiresAt = now() + 5 * 60_000
        return commands
      } catch (error) {
        commandsCache.delete(kind)
        throw error
      }
    },
    handOverReadiness: async sessionId => await pick(sessionId).handOverReadiness?.(sessionId) ?? { ready: false, blocked: 'agent_unsupported' },
    ensureReady: async sessionId => pick(sessionId).ensureReady(sessionId),
    dispatchTurn: async input => pick(input.sessionId).dispatchTurn(input),
    async compactSession(input) {
      const runtime = pick(input.sessionId)
      if (!runtime.compactSession) throw VisError.of('unavailable', 'session.compact_unsupported', {}, 'This Agent cannot compact its context on request')
      return runtime.compactSession(input)
    },
    interruptTurn: async input => pick(input.sessionId).interruptTurn(input),
    terminateTurn: async input => pick(input.sessionId).terminateTurn(input),
    async dispose() { await Promise.all(Object.values(runtimes).map(r => r?.dispose?.())) },
  }
}

export type SpaceHostOptions = {
  /** Application data directory; excluded from automatic approval even if a project root contains it. */
  dataDir?: string
  /** RFC 0065: everything here that starts work by itself asks this gate first */
  admission?: Pick<AdmissionGate, 'isFrozen' | 'assertOpen'>
  media?: MediaTools
  mediaTaskTimeoutMs?: number
  runtimes: AgentRuntimes
  providers: ProviderAdapter[]
  defaults: ProviderDefaults
  limits?: GenerationLimits
  workSlots?: WorkSlots
  quotaForSpace?: (spaceId: string) => GenerationQuota
  resolveProvider?: (id: string, configuration: unknown) => ProviderAdapter | undefined
  mapSubmitError?: (providerId: string, error: unknown) => unknown
  onSubmitError?: GenerationServiceDeps['onSubmitError']
  /** RFC 0063: told about jobs and exports after they are committed */
  telemetry?: Pick<Telemetry, 'jobCreated' | 'jobChanged' | 'exportCreated' | 'exportEnded'>
  now?: () => number
  watchdog?: import('@vis/workbench-core').TurnWatchdogOptions
  keepAwake?: () => import('./keep-awake').KeepAwake
  handOverWatchMs?: number
  agentOptionsCache?: AgentOptionsCache
  agentCommandsCache?: AgentCommandsCache
  suspended?: boolean
  preserveRootPath?: boolean
  pollIntervalMs?: number
  seriesLibraries?: SeriesLibrary
  seriesMembership?: () => SpaceSeries | null
  detachSeriesPending?: boolean
  /** RFC 0057 Phase 3: the author's Working habits (app.db), joined to this project's local memory block only. */
  workingHabits?: Pick<WorkingHabits, 'enabled' | 'tokens'>
  /** The author's library: which Global skills this project gets (RFC 0033 step c). Without it a host knows only its own skills. */
  skillLibrary?: Pick<SkillLibrary, 'effective' | 'projection'>
  /** Test hook for series memory publish: runs between the series commit and the project pin. */
  afterSeriesMemoryWrite?: () => void
  /**
   * RFC 0064: the starter sample. The canvas and library work as in any project; generation, batches, work items, sessions,
   * hand-overs and Agent runtimes refuse, nothing is scheduled and nothing is reported to telemetry.
   */
  localOnlySample?: boolean
  /** Streamed text outlet; Gateway pushes to UI clients subscribed to this space. */
  isSpeedMonitorActive?: () => boolean
  onTransient?: (spaceId: string, event: TransientEvent | MediaTaskProgress | TurnSpeed) => void
}

/** An open space: one space.db and the services assembled on top of it. */
export type SpaceHost = {
  spaceId: string
  // RFC 0059: fixed at creation; every write primitive below checks against it
  kind: SpaceKind
  rootPath: string
  /** Canonical root for rendered timeline evidence handles. */
  inspectDir: string
  workDir(sessionId: string): string
  db: SpaceDb
  assets: AssetStore
  mediaTasks: MediaTaskService
  mediaPreviews: MediaPreviewService
  scrubProxies: ScrubProxyService
  /** RFC 0058 1.1/1.2: shared evidence runs, owned by the sessions that asked; stopping a session cancels its share */
  flights: OwnedFlights
  /** The one instance over cache/inspect: it tracks its size in memory, so everything that stores there shares it */
  inspectCache: InspectCache
  inspect: TimelineInspectService
  // RFC 0058 2.2: shot descriptions, and the derived index over transcripts, labels and captions
  shotLabels: ShotLabelService
  sourceRelink: SourceRelinkService
  timelineComments: TimelineCommentService
  mediaSearch: MediaSearch
  textDeletion: ReturnType<typeof createTextDeletionService>
  sceneProposals: ReturnType<typeof createSceneProposalService>
  timelineSnapshots: TimelineSnapshotService
  organizeProposals: ReturnType<typeof createOrganizeProposalService>
  textProposals: ReturnType<typeof createTextProposalService>
  canvas: CanvasService
  entities: EntityService
  seriesEntities: SeriesEntityService
  generation: GenerationService
  scriptBatches: ScriptBatchService
  sessions: SessionService
  handOver: HandOverService
  work: WorkService
  workDeletion: ReturnType<typeof createWorkDeletionService>
  skills: SkillService
  library: LibraryService
  memory: MemoryService
  // RFC 0057 Phase 2: the derived history index, and the opt-in milestone trigger for Organize memory
  history: HistorySearch
  autoOrganize(canStart: () => boolean): string | null
  /** beforeClose runs on the database just before its handle closes, when nothing writes to it any more */
  close(beforeClose?: BeforeClose): Promise<void>
}
export type BeforeClose = (client: SpaceDb['$client']) => void

/**
 * The display name of the n-th copy: the name itself, then "name (n)". The suffix always fits within PROJECT_NAME_MAX, so
 * the copy's own package still imports; the name is shortened instead, never inside a surrogate pair (RFC 0054).
 */
export function suffixedProjectName(name: string, n: number): string {
  if (n === 1) return name
  const suffix = ` (${n})`
  let head = name.slice(0, PROJECT_NAME_MAX - suffix.length)
  if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1)
  return `${head.trimEnd()}${suffix}`
}

/** The folder Agents read Global skills from is the app's own; a project or work directory there would make it writable. */
const projectFolders = (rootPath: string) => [rootPath, ...['assets', 'skills', 'workspaces'].map(folder => join(rootPath, folder))]
const directoryReserved = (path: string) => VisError.of('invalid_params', 'space.directory_reserved', { path }, 'This folder overlaps the application data that Agents read skills from; choose another folder')

export function openSpaceHost(spaceId: string, dir: string, opts: SpaceHostOptions & { kind: SpaceKind }, rootPath = join(dir, 'project')): SpaceHost {
  const now = opts.now ?? Date.now
  const sample = opts.localOnlySample === true
  const telemetry = sample ? undefined : opts.telemetry
  const role: SpaceRole = { spaceKind: opts.kind }
  const admitted = opts.admission ? { assertOpen: opts.admission.assertOpen } : {}
  mkdirSync(dir, { recursive: true })
  const db = openSpaceDb(join(dir, 'space.db'))
  // Detaching bumps setting revisions, which memory anchors pin (RFC 0057 Phase 2)
  if (opts.detachSeriesPending) detachSeriesEntities(db, now(), (tx, ids) => { refreshMemoryHealth(tx, now(), { entityIds: ids }) })
  migrateScriptEntities(db, role, now())
  if (!opts.preserveRootPath) for (const folder of ['assets', 'skills', 'workspaces']) mkdirSync(join(rootPath, folder), { recursive: true })
  // Recovering existing sessions must preserve the original adapter cwd, without moving them into a new project directory.
  for (const session of db.select().from(spaceSchema.sessions).all()) {
    if (!session.workDir) {
      const workDir = join(dir, 'sessions', session.id)
      mkdirSync(workDir, { recursive: true })
      db.update(spaceSchema.sessions).set({ workDir }).where(eq(spaceSchema.sessions.id, session.id)).run()
      if (session.workItemId) db.update(spaceSchema.workItems).set({ workDir }).where(eq(spaceSchema.workItems.id, session.workItemId)).run()
    }
  }
  // Sessions of this project may be given these directories to write, so the macOS Keychain exception never admits an
  // executable inside them, even before a session there has run in this process.
  const writableRoots = [rootPath, ...db.select({ workDir: spaceSchema.sessions.workDir }).from(spaceSchema.sessions).all().map(row => row.workDir),
    ...db.select({ workDir: spaceSchema.workItems.workDir }).from(spaceSchema.workItems).all().map(row => row.workDir)].filter((path): path is string => Boolean(path))
  reserveWritableRoots(writableRoots)
  opts.skillLibrary?.projection.reserve([...writableRoots, ...projectFolders(rootPath)])
  const assertWorkDir = (path: string) => { if (opts.skillLibrary?.projection.overlaps(path)) throw directoryReserved(path) }
  const workDir = (sessionId: string) => {
    const session = db.select().from(spaceSchema.sessions).where(eq(spaceSchema.sessions.id, sessionId)).get()
    if (!session) throw VisError.of('not_found', 'session.not_found', { sessionId }, `Session ${sessionId} does not exist`)
    const directory = session.workItemId ? db.select().from(spaceSchema.workItems).where(eq(spaceSchema.workItems.id, session.workItemId)).get()?.workDir ?? session.workDir : session.workDir
    if (!validateDirectory(directory).valid) throw VisError.of('not_found', 'work.directory_path_not_found', { path: session.workDir }, `Working directory has moved or is inaccessible: ${session.workDir}`)
    return directory
  }
  const skills = createSkillService(rootPath, dir, now)
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs'), now })
  const library = createLibraryService({ db, blobPath: hash => assets.blobPath(hash), now })
  const canvas = createCanvasService({ db, role, now, onChanged: tx => { refreshReviews(tx, now()) } })
  const organizeProposals = createOrganizeProposalService({ db, role, now, onChanged: tx => { refreshReviews(tx, now()) } })
  const sceneProposals = createSceneProposalService(db, role, now)
  // Restore checks the files themselves, not only their rows: export refuses a missing blob or font file
  const timelineSnapshots = createTimelineSnapshotService(db, now, { blobExists: hash => {
    try { return statSync(assets.blobPath(hash)).isFile() } catch { return false }
  } })
  const textProposals = createTextProposalService(db, role, now)
  const textDeletion = createTextDeletionService(db, role, now)
  const ownSeriesLibrary = opts.seriesLibraries ? undefined : createSeriesLibrary({ dataDir: dir, now })
  const habitTokens = () => opts.workingHabits?.tokens() ?? 0
  const memory = createMemoryService({ db, now, habitTokens, series: { libraries: opts.seriesLibraries ?? ownSeriesLibrary!, series: opts.seriesMembership ?? (() => null), spaceId,
    ...(opts.afterSeriesMemoryWrite ? { afterSeriesWrite: opts.afterSeriesMemoryWrite } : {}) } })
  // Anchor health is derived, never imported: recompute it once on open so a rebuilt package shows true staleness
  if (!opts.suspended && !sample) db.transaction(tx => { sweepMemory(tx, now(), { habits: habitTokens() }) }, { behavior: 'immediate' })
  // RFC 0057 Phase 2: every entity write marks memory anchors that pin the setting, in the same transaction
  const entitiesChanged = (tx: SpaceTx, ids: string[]) => { markScriptEntitiesChanged(tx, role, ids, now()); refreshMemoryHealth(tx, now(), { entityIds: ids }) }
  const seriesEntities = createSeriesEntityService({ db, assets, spaceId, libraries: opts.seriesLibraries ?? ownSeriesLibrary!,
    series: opts.seriesMembership ?? (() => null), now, onEntitiesChanged: entitiesChanged,
    onEntityRevised: (tx, ids) => { refreshMemoryHealth(tx, now(), { entityIds: ids }) } })
  const entities = createEntityService({ db, now, latestSeriesRevisions: seriesEntities.latestRevisions, onEntitiesChanged: entitiesChanged })
  let sessions: SessionService | undefined
  const onDelivered = (assetVersionId: string) => { void mediaPreviews.prepare(assetVersionId) }
  const mediaTasks = createMediaTaskService({ db, assets, role, ...admitted, onDelivered, ...(telemetry ? { onExportCreated: telemetry.exportCreated, onEnded: telemetry.exportEnded } : {}), exportDir: join(dir, 'cache', 'exports'), now, isTurnStopping: turnId => sessions?.isTurnStopping(turnId) ?? false, onProgress: event => opts.onTransient?.(spaceId, event), ...(opts.media ? { media: opts.media } : {}), ...(opts.media?.paths ? { timeline: opts.media.paths } : {}), ...(opts.mediaTaskTimeoutMs !== undefined ? { timeoutMs: opts.mediaTaskTimeoutMs } : {}) })
  const mediaPreviews = createMediaPreviewService({ db, assets, dir: join(dir, 'cache', 'previews'), ...(opts.media?.paths ? { paths: opts.media.paths } : {}) })
  const scrubProxies = createScrubProxyService({ db, assets, dir: join(dir, 'cache', 'scrub'), ...(opts.media?.paths ? { paths: opts.media.paths } : {}) })
  const flights = createOwnedFlights()
  // The cache ages entries by file times, so it keeps the real clock even when the host's is faked.
  const inspectCache = createInspectCache({ dir: join(dir, 'cache', 'inspect') })
  const inspect = createTimelineInspect({ db, assets, flights, cache: inspectCache, ...(opts.media?.paths ? { tools: opts.media.paths } : {}) })
  const jobs = createGenerationService({
    db, assets, ...admitted, onDelivered, delivery: memoryAwareDelivery(canvas, now), providers: opts.providers, defaults: opts.defaults, now,
    ...(opts.quotaForSpace ? { quota: opts.quotaForSpace(spaceId) } : {}),
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.resolveProvider ? { resolveProvider: opts.resolveProvider } : {}),
    ...(opts.mapSubmitError ? { mapSubmitError: opts.mapSubmitError } : {}),
    ...(opts.onSubmitError ? { onSubmitError: opts.onSubmitError } : {}),
    ...(telemetry ? { onJobCreated: telemetry.jobCreated, onJobChanged: telemetry.jobChanged } : {}),
    ...(opts.pollIntervalMs ? { pollIntervalMs: opts.pollIntervalMs } : {}),
  })
  // Everything below that submits jobs gets this one, so an indirect way in is refused as well
  const generation = sample ? localOnly(jobs, ['configure', 'usage', 'get', 'closeHandOver', 'stop'], { start() {}, async pump() {} }) : jobs
  const batches = createScriptBatchService({ db, ...admitted, canvas, generation, mediaTasks, providers: opts.providers, defaults: opts.defaults, now })
  const scriptBatches = sample ? localOnly(batches, ['configure', 'get', 'list', 'cancelSession', 'closeHandOver', 'stop'], { startScheduler() {}, wake() {} }) : batches
  const cancelSessionWork = async (sessionId: string, turnOnly = false) => {
    flights.cancelSession(sessionId)
    if (turnOnly) return
    mediaTasks.cancelSession(sessionId)
    await scriptBatches.cancelSession(sessionId)
  }
  // SessionService and the runtime reference each other: give the runtime a forwarding function first.
  const report = (event: AgentEvent) => sessions?.handleAgentEvent(event)
  const stream = (event: TransientEvent) => {
    sessions?.recordActivity(event.sessionId, event.turnId)
    opts.onTransient?.(spaceId, event)
  }
  const requestApproval: RequestApproval = request => sessions?.requestApproval(request) ?? Promise.resolve('deny')
  const forbiddenPaths = [...new Set(Object.values(opts.runtimes).flatMap(runtime => runtime?.descriptor?.forbiddenPaths ?? []))]
  const agents = routeByAgentKind(db, Object.fromEntries(
    // The sample starts no adapter, so there is none to run a turn or ask for its models
    Object.entries(sample ? {} : opts.runtimes).flatMap(([kind, factory]) => {
      if (!factory) return []
      const instance = factory({ spaceId, dir, db, workDir, report, stream, requestApproval, forbiddenPaths })
      factory.modelsSupported = !!instance.agentOptions
      return [[kind, instance]]
    }),
  ), opts.agentOptionsCache ?? new Map(), opts.agentCommandsCache ?? new Map(), now)
  const runtime = sample ? localOnly(agents, ['interruptTurn', 'terminateTurn', 'dispose']) : agents
  sessions = createSessionService({ db, ...(opts.admission ? { isFrozen: opts.admission.isFrozen } : {}), runtime, rootPath, ...(opts.dataDir ? { dataDir: opts.dataDir } : {}), assetPath: id => attachmentPath(db, assets, rootPath, id), listSkills: options => opts.skillLibrary?.effective(rootPath, options) ?? listProjectSkills(rootPath), assertWorkDir, now,
    ...(opts.watchdog ? { watchdog: opts.watchdog } : {}),
    ...(opts.isSpeedMonitorActive ? { isSpeedMonitorActive: opts.isSpeedMonitorActive } : {}),
    // A timer publishing an estimate is not new Agent activity.
    onTurnSpeed: event => opts.onTransient?.(spaceId, event),
    agentLabel: kind => agentLabel(opts.runtimes, kind),
    assertAgent: kind => assertAgent(opts.runtimes, kind),
    canCompact: kind => opts.runtimes[kind]?.descriptor?.capabilities.compact ?? false,
    onStop: cancelSessionWork,
    onRefused: (sessionId, subject, reason) => handOver.refused(sessionId, subject.slice(0, 200), VisError.of('forbidden', reason, {}, 'The Agent offered no permission that ends with the hand-over')),
    onContextCompacted: (t, sessionId) => forgetMemoryDelivery(t, sessionId),
    onWorkFailure: (t, failure, key) => work.notifySessionFailure(t, failure, key),
    firstBrief: (t, sessionId) => work.firstBrief(t, sessionId),
    retireBriefs: (t, sessionId) => work.retireBriefs(t, sessionId),
    onTurnFailed: (t, turn) => handOver.turnFailed(t, turn),
    noteJobs: (t, handOverId) => handOver.noteJobs(t, handOverId),
    organizes: isOrganizerMessage,
    acquireWorkSlot: id => opts.workSlots?.reserve(spaceId, id) ?? true,
    releaseWorkSlot: id => opts.workSlots?.release(spaceId, id),
    memory: (t, input, at) => {
      const run = bindRunTurn(t, input)
      if (run) limitOrganizerTurn(run.id, run.sessionId, input.turnId, run.budget.turnMs)
      return packMemoryForTurn(t, { ...input, habits: opts.workingHabits?.enabled() ?? [] }, at)
    },
  })
  const items = createWorkService({ db, spaceId, rootPath, sessions, generation, runtime, now, assertWorkDir,
    assertAgent: kind => assertAgent(opts.runtimes, kind),
    cancelSessionMedia: sessionId => cancelSessionWork(sessionId),
    onLeft: (t, workItemId) => handOver.left(t, workItemId),
    slots: opts.workSlots ?? { reserve: () => true, release: () => {} },
  })
  const work = sample ? localOnly(items, ['list', 'inbox', 'queued', 'goesOn', 'stopWaiting', 'recoverRecalls', 'notifySessionFailure', 'firstBrief', 'retireBriefs']) : items
  const workDeletion = createWorkDeletionService(db, work, now)
  const handOvers = createHandOverService({ db, ...admitted, kind: opts.kind, sessions, generation, scriptBatches, mediaTasks, runtime, stopWaiting: work.stopWaiting, slotsMayFree: () => opts.workSlots?.mayFree?.(spaceId) ?? false, now, ...(opts.keepAwake ? { keepAwake: opts.keepAwake } : {}), ...(opts.handOverWatchMs ? { watchMs: opts.handOverWatchMs } : {}) })
  const handOver = sample ? localOnly(handOvers, ['left', 'turnFailed', 'noteJobs', 'refused', 'active', 'recover', 'closeAll', 'close']) : handOvers
  const history = createHistorySearch({ dir, space: db })
  const shotLabels = createShotLabelService(db, now)
  const sourceRelink = createSourceRelinkService({ db, assets, flights, now, ...(opts.media?.paths ? { tools: opts.media.paths } : {}) })
  const timelineComments = createTimelineCommentService(db, now)
  const mediaSearch = createMediaSearch({ dir, space: db })

  // The organizer turn runs at most budget.turnMs; Stop is the same author-visible action as the Stop button
  const organizerTimers = new Set<ReturnType<typeof setTimeout>>()
  function limitOrganizerTurn(runId: string, sessionId: string, turnId: string, turnMs: number) {
    const timer = setTimeout(() => {
      organizerTimers.delete(timer)
      sessions!.stop({ requestId: `memory-turn-limit-${runId}`, sessionId, turnId }).catch(() => { /* The turn already ended */ })
    }, turnMs)
    timer.unref?.()
    organizerTimers.add(timer)
  }

  /**
   * The milestone trigger: when due, the project idle and below its own limit, start one run and send its task message
   * through the ordinary queue and slot path. A failed send reverts the run, so no empty run stays active.
   */
  function autoOrganize(canStart: () => boolean): string | null {
    // The organizer would run inside the author's task, with its reach
    if (sample || opts.suspended || opts.admission?.isFrozen() || handOver.active()) return null
    const run = db.transaction(tx => {
      const busy = tx.select({ id: spaceSchema.turns.id }).from(spaceSchema.turns).where(inArray(spaceSchema.turns.status, ['running', 'waiting_user'])).get()
      if (busy || !dueAutoOrganize(tx, now()) || !canStart()) return null
      return startAutoOrganizeRun(tx, now())
    }, { behavior: 'immediate' })
    if (!run) return null
    try {
      sessions!.sendMessage({ requestId: memoryRunMessageRequestId(run.runId), sessionId: run.sessionId, text: memoryOrganizeTaskText(run), refs: [], source: 'task' }, 'app')
    } catch {
      memory.runRevert({ requestId: `memory-revert-${run.runId}`, runId: run.runId })
      return null
    }
    return run.runId
  }

  // Finish turns left by the previous process, then recover unfinished generation jobs. Hand-overs end first, so no recovered
  // message starts a turn with their reach.
  if (!opts.suspended) { handOver.recover(); sessions.recover() }
  const pendingRecovery = db.select().from(spaceSchema.idempotencyKeys).all().some(key =>
    (key.method === 'work.recall' || key.method === 'work.delete') && !(key.result as { finished: boolean }).finished)
  if (!pendingRecovery && !opts.suspended) { generation.start(); scriptBatches.startScheduler() }
  const exposedSessions = sample ? localOnly(sessions, ['list', 'getTranscript', 'isTurnStopping', 'recordActivity', 'checkWatchdog', 'recover', 'stopSpeedMonitoring', 'dispose', 'idle']) : sessions

  return {

    spaceId, kind: opts.kind, rootPath, inspectDir: join(dir, 'cache', 'inspect'), workDir, db, assets, canvas, organizeProposals, sceneProposals, timelineSnapshots, textProposals, textDeletion, entities, seriesEntities, generation, mediaTasks, mediaPreviews, scrubProxies, flights, inspectCache, inspect, shotLabels, sourceRelink, timelineComments, mediaSearch, scriptBatches, sessions: exposedSessions, handOver, work, workDeletion, skills, library, memory, history, autoOrganize,

    async close(beforeClose) {
      handOver.close()
      for (const timer of organizerTimers) clearTimeout(timer)
      organizerTimers.clear()
      history.close()
      mediaSearch.close()
      textDeletion.close()
      workDeletion.close()
      const previewsClosed = mediaPreviews.close()
      const scrubClosed = scrubProxies.close()
      await scriptBatches.stop()
      sessions.dispose()
      await runtime.dispose()
      await sessions.idle()
      await generation.stop()
      await mediaTasks.stop()
      // Flights read the database and write cache/inspect until they settle.
      await flights.close()
      await sourceRelink.close()
      await previewsClosed
      await scrubClosed
      beforeClose?.(db.$client)
      db.$client.close()
      ownSeriesLibrary?.closeAll()
    },
  }
}


/** Spaces are registered in app.db; opened on first access and kept resident until studiod exits. */
export interface SpaceRegistry extends Pick<ReturnType<typeof createSpaceLifecycle>, 'deletePlan' | 'delete' | 'listDeleted' | 'diskUsage' | 'restore' | 'purge' | 'recoverDeletes' | 'assertCanCreate'>, Partial<Pick<ReturnType<typeof createSpaceLifecycle>, 'removeSample'>> {
  /** RFC 0064: the starter sample is live, so it opens and follows events, but is in no list of the author's projects */
  sampleIds?(): ReadonlySet<string>
  /** Every project a window may follow: list() and the sample */
  liveIds?(): ReadonlySet<string>
  assertAgent?(kind: string): void
  /** Runs on every permanent purge, after the space's own data is gone; returns the unsubscribe. */
  onPurge?(hook: (spaceId: string) => Promise<void>): () => void
  agents?(): import('@vis/protocol').AgentView[]
  projectsDir: string
  /** The app data directory; RFC 0058 1.4 keeps editable timeline bundles out of it */
  dataDir: string
  skillLibrary: SkillLibrary
  workingHabits: WorkingHabits
  workSlots: WorkSlots
  series: SeriesRegistry
  list(): SpaceSummary[]
  create(params: string | SpaceCreateInput): SpaceSummary
  /** RFC 0059: the kind of a live space, read from app.db without opening it; undefined when missing or deleted. */
  kindOf(spaceId: string): SpaceKind | undefined
  /** Implementation detail. */
  assertProjectSpace(spaceId: string): void
  /** RFC 0054: validate an untrusted package and register it as a new standalone project. */
  spaceStateToken(spaceId: string): string
  importedPackage(requestId: string, packageHash: string): SpaceSummary | undefined
  importPackage(params: MethodParams<'space.importPackage'>, packageHash?: string): Promise<SpaceSummary>
  /** Return the open instance for a registered space, or undefined if unregistered. */
  get(spaceId: string): SpaceHost | undefined
  readTexts(spaceId: string): ReturnType<typeof readSeriesTexts>
  /** Read a live project's database without opening the project: the open host's handle, else a read-only one closed after the read. */
  readSpace<T>(spaceId: string, read: (tx: SpaceTx) => T): T
  markOpened(spaceId: string): void
  opened(): SpaceHost[]
  closeAll(beforeClose?: BeforeClose): Promise<void>
}

export function createSpaceRegistry(deps: { appDb: AppDb; dataDir: string; host: SpaceHostOptions; now?: () => number }): SpaceRegistry {
  const { appDb } = deps
  const now = deps.now ?? Date.now
  const hosts = new Map<string, SpaceHost>()
  const agentOptionsCache: AgentOptionsCache = new Map()
  const agentCommandsCache: AgentCommandsCache = new Map()
  const a = appSchema
  /** Every folder a project may own or its Agents may write, deleted projects included, since they can come back. */
  function recordedPaths(): RecordedPaths {
    const paths: string[] = []
    let complete = true
    for (const row of appDb.select().from(a.spaces).all()) {
      const dir = resolve(deps.dataDir, row.dir)
      // Projects from before roots were recorded get this one only below, after earlier files were tidied
      paths.push(dir, ...projectFolders(row.rootPath || resolve(dir, 'project')))
      const file = join(dir, 'space.db')
      if (!existsSync(file)) continue
      try {
        const { $client } = openSpaceDbReadOnly(file)
        try {
          // Asked of the file itself: a deleted project keeps the tables of the version that last opened it
          const tables = $client.prepare("SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'work_dir'").pluck().all() as string[]
          for (const table of tables) paths.push(...($client.prepare(`SELECT DISTINCT work_dir FROM "${table.replaceAll('"', '""')}"`).pluck().all() as (string | null)[]).filter((path): path is string => Boolean(path)))
        } finally { $client.close() }
      } catch { complete = false } // Its folders are unknown. Opening the project reports the damage itself.
    }
    return { paths, complete }
  }
  const skillLibrary = createSkillLibrary(appDb, deps.dataDir, now, createSkillProjection(deps.dataDir, recordedPaths))
  const workingHabits = createWorkingHabits(appDb, now)
  const projectsDir = resolve(process.env.VIS_PROJECTS_DIR ?? join(homedir(), 'visCreative'))
  const series = createSeriesRegistry({ db: appDb, dataDir: deps.dataDir, now,
    open: spaceId => registry.get(spaceId), opened: spaceId => hosts.get(spaceId) })

  for (const row of appDb.select().from(a.spaces).all()) {
    if (!row.rootPath && row.deletedAt === null) {
      const rootPath = resolve(deps.dataDir, row.dir, 'project')
      for (const folder of ['assets', 'skills', 'workspaces']) mkdirSync(join(rootPath, folder), { recursive: true })
      appDb.update(a.spaces).set({ rootPath }).where(eq(a.spaces.id, row.id)).run()
    }
  }

  const workSlots = createWorkSlots(appDb, {
    queue: () => registry.list().flatMap(space => registry.get(space.spaceId)!.work.queued().map(item => ({ spaceId: space.spaceId, ...item }))),
    activate: (spaceId, workItemId) => { registry.get(spaceId)!.work.activateQueued(workItemId) },
    goesOn: (spaceId, workItemId) => registry.get(spaceId)?.work.goesOn(workItemId) ?? false,
  }, now, deps.host.admission?.isFrozen)
  const isSample = (spaceId: string) => sampleSpaceIds(appDb).has(spaceId)
  function open(spaceId: string, suspended = false) {
    const open = hosts.get(spaceId)
    if (open) return open
    const row = appDb.select().from(a.spaces).where(eq(a.spaces.id, spaceId)).get()
    if (!row) return undefined
    if (row.deletedAt !== null) throw VisError.of('not_found', 'space.deleted', {}, 'Project has been deleted')
    const host = openSpaceHost(spaceId, resolve(deps.dataDir, row.dir), { ...deps.host, dataDir: deps.dataDir, localOnlySample: isSample(spaceId), kind: row.kind, agentOptionsCache, agentCommandsCache, workSlots, suspended, preserveRootPath: true, workingHabits, skillLibrary,
      seriesLibraries: series.libraries, seriesMembership: () => series.membership(spaceId), detachSeriesPending: row.seriesDetachPending }, row.rootPath)
    hosts.set(spaceId, host)
    if (row.seriesDetachPending) appDb.update(a.spaces).set({ seriesDetachPending: false }).where(eq(a.spaces.id, spaceId)).run()
    if (row.lastOpenedAt === null) appDb.update(a.spaces).set({ lastOpenedAt: now() }).where(eq(a.spaces.id, spaceId)).run()
    return host
  }
  /**
   * The folder of a new project whose author chose none. It follows the shared folder rule, so different names can lead to the
   * same folder ("Day 1: dawn" and "Day 1- dawn"), and then the later project takes the next suffix instead of moving in with
   * the other. Projects in the trash count, since they can come back. The name the author typed stays as it is.
   */
  function defaultRoot(tx: Pick<typeof appDb, 'select'>, name: string): string {
    // Folders that differ only in case or Unicode form are one folder on most Windows and macOS disks
    const key = (path: string) => resolve(path).normalize('NFC').toLowerCase()
    const samples = sampleSpaceIds(tx)
    const taken = new Set(tx.select({ id: a.spaces.id, rootPath: a.spaces.rootPath }).from(a.spaces).all().filter(row => row.rootPath && !samples.has(row.id)).map(row => key(row.rootPath)))
    const base = safeDirectoryName(name)
    for (let n = 1; ; n++) {
      const candidate = resolve(projectsDir, n === 1 ? base : `${base} (${n})`)
      if (!taken.has(key(candidate))) return candidate
    }
  }
  const purgeHooks = new Set<(spaceId: string) => Promise<void>>()
  const lifecycle = createSpaceLifecycle({ db: appDb, dataDir: deps.dataDir, projectsDir, now, open,
    async purged(spaceId) { for (const hook of purgeHooks) await hook(spaceId) },
    restoreSeries: spaceId => series.prepareRestore(spaceId),
    async close(spaceId) {
      const host = hosts.get(spaceId)
      if (host) { await host.close(); await host.mediaPreviews.clear(); await host.scrubProxies.clear(); hosts.delete(spaceId) }
    },
    drain: () => workSlots.drain(),
  })
  const registry: SpaceRegistry = {
    agents: () => listAgents(deps.host.runtimes),
    assertAgent: kind => assertAgent(deps.host.runtimes, kind),
    ...lifecycle, projectsDir, dataDir: deps.dataDir, workSlots, series, skillLibrary, workingHabits,
    onPurge(hook) { purgeHooks.add(hook); return () => { purgeHooks.delete(hook) } },
    sampleIds: () => sampleSpaceIds(appDb),
    liveIds() {
      return new Set(appDb.select({ id: a.spaces.id }).from(a.spaces).where(isNull(a.spaces.deletedAt)).all()
        .flatMap(({ id }) => lifecycle.unavailable(id) || lifecycle.pendingDelete(id) ? [] : [id]))
    },
    list() {
      const samples = sampleSpaceIds(appDb)
      return appDb.select().from(a.spaces).where(isNull(a.spaces.deletedAt)).orderBy(desc(a.spaces.lastOpenedAt), asc(a.spaces.createdAt)).all()
        .filter(r => !samples.has(r.id) && !lifecycle.unavailable(r.id) && !lifecycle.pendingDelete(r.id))
        .map(r => {
          const membership = series.membership(r.id)
          return { spaceId: r.id, name: r.name, rootPath: r.rootPath, createdAt: r.createdAt, kind: r.kind, ...(membership ? { series: membership } : {}) }
        })
    },
    create(params) {
      lifecycle.assertCanCreate()
      const p: Partial<SpaceCreateInput> & { name: string } = typeof params === 'string' ? { name: params } : params
      const kind = p.kind ?? 'project'
  // RFC 0059 implementation detail.
      if (kind === 'work' && p.series) throw VisError.of('forbidden', 'writing.work_unsupported', {}, 'A work cannot join a series')
      const name = p.name.trim()
      if (!name) throw VisError.of('invalid_params', 'space.name_required', {}, 'Project name cannot be empty')
      if (p.rootPath && !isAbsolute(p.rootPath)) throw VisError.of('invalid_params', 'space.absolute_path_required', {}, 'Project directory must be an absolute path')
      return appDb.transaction(tx => {
        // Project requests fingerprint as they did before kinds existed, so a retry across the upgrade still replays
        const { kind: _kind, ...unkinded } = p
        const fp = fingerprint('space.create', kind === 'project' ? unkinded : p)
        const requestId = 'requestId' in p ? p.requestId : undefined
        const existing = requestId ? tx.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, requestId)).get() : undefined
        if (existing) {
          if (existing.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: requestId! }, `requestId ${requestId} has already been used for a different request`)
          return existing.result as SpaceSummary
        }
        const rootPath = p.rootPath ? resolve(p.rootPath) : defaultRoot(tx, name)
        if (projectFolders(rootPath).some(skillLibrary.projection.overlaps)) throw directoryReserved(rootPath)
        lifecycle.assertOutsideSampleRemoval(rootPath)
        for (const folder of ['assets', 'skills', 'workspaces']) mkdirSync(join(rootPath, folder), { recursive: true })
        accessSync(rootPath, constants.R_OK | constants.W_OK | constants.X_OK)
        const at = now()
        const id = newId('space', at)
        const seriesId = p.series ? series.target(tx, p.series) : null
        const episode = seriesId ? series.episode(tx, seriesId, p.episode) : null
        tx.insert(a.spaces).values({ id, name, rootPath, dir: join('spaces', id), createdAt: at, seriesId, episode, kind }).run()
        const membership = series.membership(id)
        const skippedSkills = skillLibrary.addToProject(id, rootPath)
        const result: SpaceSummary = { spaceId: id, name, rootPath, createdAt: at, kind, ...(membership ? { series: membership } : {}), ...(skippedSkills.length ? { skippedSkills } : {}) }
        if (requestId) tx.insert(a.idempotencyKeys).values({ requestId, fingerprint: fp, result }).run()
        return result
      }, { behavior: 'immediate' })
    },
    kindOf(spaceId) {
      return appDb.select({ kind: a.spaces.kind }).from(a.spaces).where(and(eq(a.spaces.id, spaceId), isNull(a.spaces.deletedAt))).get()?.kind
    },
    assertProjectSpace(spaceId) {
      const kind = registry.kindOf(spaceId)
      if (!kind) throw VisError.of('not_found', 'space.missing_id', { spaceId }, `Space ${spaceId} does not exist`)
      if (kind === 'work') throw VisError.of('forbidden', 'writing.work_unsupported', { spaceId }, 'Works cannot be packaged, transferred or joined to a series')
      if (isSample(spaceId)) throw sampleLocalOnly()
    },
    spaceStateToken(spaceId) {
      const host = registry.get(spaceId)
      if (!host) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
      const state = host.db.$client.prepare('SELECT (SELECT MAX(seq) FROM events) AS seq, (SELECT id FROM operations ORDER BY rowid DESC LIMIT 1) AS operationId, (SELECT MAX(revision) FROM slot_revisions) AS revision').get()
      const project = appDb.select({ name: a.spaces.name }).from(a.spaces).where(eq(a.spaces.id, spaceId)).get()
      return fingerprint('space.state', { spaceId, state, name: project?.name })
    },
    importedPackage(requestId, packageHash) {
      const row = appDb.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, requestId)).get()
      if (!row) return undefined
      if (row.fingerprint !== fingerprint('space.importPackage', { requestId, packageHash })) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId }, 'Import request changed')
      return row.result as SpaceSummary
    },
    async importPackage(params, packageHash) {
      lifecycle.assertCanCreate()
      const fp = fingerprint('space.importPackage', packageHash ? { requestId: params.requestId, packageHash } : params)
      const replay = (existing: { fingerprint: string; result: unknown }) => {
        if (existing.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: params.requestId }, `requestId ${params.requestId} has already been used for a different request`)
        return existing.result as SpaceSummary
      }
      const findKey = (db: Pick<typeof appDb, 'select'>) => db.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()
      const existing = findKey(appDb)
      if (existing) return replay(existing)
      const at = now()
      const id = newId('space', at)
      const dir = join('spaces', id)
      const finalDir = resolve(deps.dataDir, dir)
      // Cloud imports can hold an unvalidated copy until the rebuild completes. Keep it inside the protected spool.
      const staging = resolve(packageHash ? dirname(params.path) : join(deps.dataDir, 'spaces'), `.import-${id}`)
      let manifest: Awaited<ReturnType<typeof importProjectPackage>>['manifest']
      try {
        manifest = (await importProjectPackage({ packageDir: params.path, targetDir: staging })).manifest
      } catch (error) {
        if (error instanceof PackageRefused) throw packageError(error.problem)
        throw error
      }
      let rootPath: string | undefined
      let createdRoot = false
      // A concurrent retry of this request may have finished while this one was rebuilding: answer as it did, before
      // moving anything into place or claiming a project folder.
      const finished = findKey(appDb)
      if (finished) {
        rmSync(staging, { recursive: true, force: true })
        return replay(finished)
      }
      try {
        lifecycle.assertCanCreate()
        mkdirSync(dirname(finalDir), { recursive: true })
        renameSync(staging, finalDir)
        const name = (params.name ?? manifest.projectName).trim()
        // The name comes from an untrusted manifest: it becomes one safe segment, and the folder must stay inside the
        // projects directory. mkdir without recursive claims the folder atomically, so concurrent imports never share one.
        const projectsRoot = resolve(projectsDir)
        mkdirSync(projectsRoot, { recursive: true })
        const base = safeDirectoryName(name)
        // The display name and the folder advance together, so a copy never shows up in the switcher under the same name as
        // its source: every registered project counts, wherever its folder lives, and trashed ones too since they can come back.
        const nameTaken = (db: Pick<typeof appDb, 'select'>, candidate: string) => {
          const wanted = candidate.toLowerCase()
          const samples = sampleSpaceIds(db)
          return db.select({ id: a.spaces.id, name: a.spaces.name }).from(a.spaces).all().some(row => !samples.has(row.id) && row.name.toLowerCase() === wanted)
        }
        let outcome: { raced: { fingerprint: string; result: unknown } } | { result: SpaceSummary } | undefined
        for (let n = 1; outcome === undefined; n++) {
          const displayName = suffixedProjectName(name, n)
          // Cheap checks before claiming a folder; the registering transaction decides.
          const done = findKey(appDb)
          if (done) { outcome = { raced: done }; break }
          if (nameTaken(appDb, displayName)) continue
          const candidate = resolve(projectsRoot, n === 1 ? base : `${base} (${n})`)
          const rel = relative(projectsRoot, candidate)
          if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw packageError({ reason: 'space.package_invalid', check: 'manifest:name' })
          if (skillLibrary.projection.overlaps(candidate)) throw directoryReserved(candidate)
          try {
            mkdirSync(candidate)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
            continue
          }
          rootPath = candidate
          createdRoot = true
          for (const folder of ['assets', 'skills', 'workspaces']) mkdirSync(join(rootPath, folder), { recursive: true })
          const projectRoot = rootPath
          const attempt = appDb.transaction(tx => {
            // A concurrent import with the same requestId may have finished while this one was rebuilding.
            const raced = findKey(tx)
            if (raced) return { raced }
            // A concurrent import may have registered this name since the check above; take the next suffix.
            if (nameTaken(tx, displayName)) return { taken: true as const }
            tx.insert(a.spaces).values({ id, name: displayName, rootPath: projectRoot, dir, createdAt: at }).run()
            const skippedSkills = skillLibrary.addToProject(id, projectRoot)
            const result: SpaceSummary = { spaceId: id, name: displayName, rootPath: projectRoot, createdAt: at, kind: 'project', ...(skippedSkills.length ? { skippedSkills } : {}) }
            tx.insert(a.idempotencyKeys).values({ requestId: params.requestId, fingerprint: fp, result }).run()
            return { result }
          }, { behavior: 'immediate' })
          if ('taken' in attempt) {
            rmSync(projectRoot, { recursive: true, force: true })
            rootPath = undefined
            createdRoot = false
            continue
          }
          outcome = attempt
        }
        if ('result' in outcome) return outcome.result
        rmSync(finalDir, { recursive: true, force: true })
        if (createdRoot && rootPath) rmSync(rootPath, { recursive: true, force: true })
        return replay(outcome.raced)
      } catch (error) {
        rmSync(staging, { recursive: true, force: true })
        rmSync(finalDir, { recursive: true, force: true })
        if (createdRoot && rootPath) rmSync(rootPath, { recursive: true, force: true })
        throw error
      }
    },
    get(spaceId) {
      const row = appDb.select().from(a.spaces).where(eq(a.spaces.id, spaceId)).get()
      if ((row && row.deletedAt !== null) || lifecycle.unavailable(spaceId) || lifecycle.pendingDelete(spaceId)) throw VisError.of('not_found', 'space.deleted', {}, 'Project has been deleted')
      return open(spaceId)
    },
    readTexts(spaceId) {
      const row = appDb.select().from(a.spaces).where(eq(a.spaces.id, spaceId)).get()
      if (!row || row.deletedAt !== null || lifecycle.unavailable(spaceId) || lifecycle.pendingDelete(spaceId)) throw VisError.of('not_found', 'space.deleted', {}, 'Project is unavailable')
      return readSeriesTexts(join(resolve(deps.dataDir, row.dir), 'space.db'), hosts.get(spaceId)?.db)
    },
    readSpace(spaceId, read) {
      const row = appDb.select().from(a.spaces).where(eq(a.spaces.id, spaceId)).get()
      if (!row || row.deletedAt !== null || lifecycle.unavailable(spaceId) || lifecycle.pendingDelete(spaceId)) throw VisError.of('not_found', 'space.deleted', {}, 'Project is unavailable')
      const opened = hosts.get(spaceId)
      if (opened) return opened.db.transaction(read)
      const file = join(resolve(deps.dataDir, row.dir), 'space.db')
      if (!existsSync(file)) throw VisError.of('unavailable', 'space.database_missing', { spaceId }, 'The project database is missing')
      const db = openSpaceDbReadOnly(file)
      try { return db.transaction(read) } finally { db.$client.close() }
    },
    markOpened(spaceId) {
      appDb.update(a.spaces).set({ lastOpenedAt: now() }).where(eq(a.spaces.id, spaceId)).run()
    },
    opened: () => [...hosts.values()].filter(host => !lifecycle.unavailable(host.spaceId) && !lifecycle.pendingDelete(host.spaceId)),
    async closeAll(beforeClose) {
      const all = [...hosts.values()]
      hosts.clear()
      await Promise.all(all.map(h => h.close(beforeClose)))
      series.libraries.closeAll(beforeClose)
    },
  }
  return registry
}
