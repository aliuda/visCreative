import { assertAgentTextWrites, childTextOps } from './writing-permissions'
import { assertAgentLayout, assertAgentMediaPurpose } from './canvas-permissions'
import type { MediaTools } from '@vis/assets'
import { appendNotice, getGuide } from '@vis/workbench-core'
import { VisError } from '@vis/domain'
import { readActiveJobViews } from '@vis/generation'

import { assertAgentMediaWrite, assertAgentTimelineWrites, guardWorkOps, readNodes, readWorkDocs, validateTimelineRequest } from '@vis/canvas-core'

import { assertRunBudgetLeft, chargeRunRead, isMemoryRunMessage, recordHistorySearch, requireAgentSession, requireAgentWriteSession, settingsSuggestionRun } from '@vis/library-core'
import { agentVisibility, UI_VISIBILITY } from './history-visibility'
import { type GenerationTarget,
  type Caller, type ClientDeclaration, type Credential, describeCapability, isMethodName, listCapabilities, METHODS, isBuiltinProviderType, methodScope, type SpaceKind, type MethodName, type MethodParams, type MethodResult,
  PROTOCOL_VERSION, RPC_APPLICATION_ERROR, type RpcFailure, runtime as runtimeSpec, type TransientEvent, TurnSpeed, type MediaTaskProgress,
  type CollaborationMethodName, type HelloResult, isCollaborationMethod,
  type CloudMethodName, isCloudMethod, type TransferMethodName, isTransferMethod, SAMPLE_ADMITTED, SAMPLE_LIFECYCLE, type ActivityCounts } from '@vis/protocol'
import { activeHandOver, appSchema, type AppDb, appendEvent, currentSeq, eq, inArray, readEventsAfter, spaceSchema as s, type SpaceTx, workspaceMigrationBoundary } from '@vis/storage'
import { findAgentInstance, findInstanceTurn, sameSecret, spaceIdOfToken } from './auth'
import { assetView, extractFrames, importAgentFile, importAsset, listModels } from './media'
import { resolveAssetPaths } from './asset-paths'
import { importLocalImage, issueLocalImages, localImage } from './local-images'
import { createDirectoryPicker, reveal, validateDirectory } from './filesystem'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { statSync } from 'node:fs'
import type { ProviderManager } from './providers'
import type { HostingManager } from './hosting'
import type { OutboundHttp } from './outbound-http'
import type { Telemetry } from './telemetry'
import { consentView, readConsent, writeConsent } from './telemetry-consent'
import { createTranscriber, type Transcriber } from './transcribe'
import { createMediaEvidence, type MediaEvidence } from './media-evidence'
import { shareEvidenceNotice } from './evidence-notice'
import type { SpaceHost, SpaceRegistry } from './space-host'
import type { PluginLoader } from './plugin-loader'
import type { Onboarding } from './onboarding'
import { sampleDedicatedRemoval, sampleLocalOnly } from './onboarding-state'
import { countActiveMediaTasks, readActiveMediaTasks } from './media-tasks'
import { countRunningScriptBatches } from './script-batches'
import { databaseVersion } from './database-version'
import { builtinFontPath, listFonts } from './fonts'
import { previewWritingFile } from './writing'
import { splitWriting } from './writing-split'
import { chapterCall, chapterRead, createWork, dailyProgress, outline, previewSeries } from './writing-work'
import { createWritingPins } from './writing-pins'
import { createWritingExportRegistry, createWritingExports } from './writing-exports'
import { createAdmissionGate, type AdmissionGate } from './admission'
import { createWorkBackups } from './writing-backup'
import { assertAgentPrevizWrites } from './previz-permissions'
import { assertAgentSceneWrites, stampUserSceneWrites } from './scene-permissions'
import { extractBlockout } from './previz-blockout'
import { exportProjectPackage } from './project-package'
import { scanProjectForExport } from './project-package-privacy'
import { withoutLastMessages } from './work-service'
import type { SnapshotActor } from './timeline-snapshots'
import type { CloudAccount } from './cloud-account'
import { getTimelineProposal, hideTimelineAgentEdit, listTimelineAgentEdits, listTimelineProposals, proposeTimeline, resolveTimelineProposal, revertTimelineAgentEdit, timelineReviewImages } from './timeline-proposals'

// JSON-RPC 2.0 reserved error codes
const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INTERNAL_ERROR = -32603

/** Peer on a connection: the transport handles framing; this layer only sends and receives message objects. */
export type Peer = { send(message: object): void; close(): void }
export type Connection = { receive(line: string): void; closed(): void }

export type ShutdownReason = MethodParams<'runtime.shutdown'>['reason'] | 'idle'

export type GatewayDeps = {
  appDb: AppDb
  spaces: SpaceRegistry
  providers?: ProviderManager
  plugins?: PluginLoader
  /** RFC 0064: the first-run guide and its sample; absent in embedded daemons */
  onboarding?: Onboarding
  hosting?: HostingManager
  proxy?: Pick<OutboundHttp, 'get' | 'update' | 'setSecret' | 'clearSecret'>
  transfers?: import('./transfers').Transfers
  cloud?: CloudAccount
  usage?: () => MethodResult<'generation.usage'>
  uiToken: string
  studiodVersion: string
  runtimeInfo?: import('./runtime-info').RuntimeInfo
  /** RFC 0063: opt-in telemetry; absent in embedded and test daemons */
  telemetry?: Telemetry
  runtimeEpoch: string
  onShutdown(reason: ShutdownReason): void
  /** RFC 0065: shared with everything that starts work by itself; a gateway without one gets its own */
  admission?: AdmissionGate
  /** Local media tools for import and frame extraction */
  media: MediaTools
  /** #44 Part B speech transcription; defaults to the configured OpenAI service and the author's local whisper CLI */
  transcriber?: Transcriber
  /** Fallback event polling interval; events are also pushed immediately after each request. */
  eventPollMs?: number
  now?: () => number
  /** RFC 0059 1C: where writing exports are staged and rolling work backups kept; without it those methods are unavailable */
  dataDir?: string
  /** Rolling work backups; on by default when dataDir is set */
  rollingBackups?: { intervalMs?: number; keep?: number } | false
}

export interface Gateway {
  accept(peer: Peer): Connection
  /** Active turns and generation jobs, used for exit confirmation and idle exit */
  activity(): ActivityCounts
  uiConnections(): number
  /** Transient events such as streamed text: pushed only to UI clients subscribed to the space, never persisted. */
  publishTransient(spaceId: string, event: TransientEvent | MediaTaskProgress | TurnSpeed): void
  publishPluginsChanged(revision: number): void
  close(): Promise<void>
}

type AgentIdentity = { spaceId: string; instanceId: string; sessionId: string }

type ConnState = {
  peer: Peer
  lifetime: AbortController
  phase: 'hello' | 'ready' | 'closed'
  caller?: Caller
  /** UI connections with a mismatched protocol version can only call runtime.shutdown (RFC 0004 "Version compatibility"). */
  shutdownOnly?: boolean
  skillsSeq?: number
  habitsSeq?: number
  /** RFC 0064: a window of the app reads the guide when it connects; the web host's own media connections never do */
  window?: true
  agent?: AgentIdentity
  /** RFC 0063: how this UI connection introduced itself; an Agent connection never has one */
  client?: ClientDeclaration
  /** The space currently open in the UI, determined by events.subscribe */
  subscription?: { spaceId: string; cursor: number }
}

type Ctx = { conn: ConnState; caller: Caller; host: SpaceHost }
type Handler<M extends MethodName> = (params: MethodParams<M>, ctx: Ctx) => MethodResult<M> | Promise<MethodResult<M>>

const ACTIVE_TURN = ['running', 'waiting_user'] as const
const ACTIVE_JOB = ['queued', 'running', 'finalizing'] as const

export function createGateway(deps: GatewayDeps): Gateway {
  const now = deps.now ?? Date.now
  const admission = deps.admission ?? createAdmissionGate()
  const conns = new Set<ConnState>()
  const { plugins } = deps
  const directoryPicker = createDirectoryPicker()
  const transcriber = deps.transcriber ?? createTranscriber({ openai: async () => deps.providers?.openaiAudio(), ffmpegPath: deps.media.paths?.ffmpegPath })
  // Evidence runs on this project's flights and previews, with the one transcriber every project shares.
  const evidence = new WeakMap<SpaceHost, MediaEvidence>()
  const evidenceFor = (host: SpaceHost) => {
    let found = evidence.get(host)
    if (!found) evidence.set(host, found = createMediaEvidence({ db: host.db, flights: host.flights, previews: host.mediaPreviews, transcriber, soundSource: p => host.mediaTasks.soundSource(p),
      shots: { cache: host.inspectCache, videoSource: p => host.mediaTasks.videoSource(p), probe: (path, mime, signal) => deps.media.probe(path, mime, signal),
        ...(deps.media.paths?.ffmpegPath ? { ffmpegPath: deps.media.paths.ffmpegPath } : {}) } }))
    return found
  }
  const workCards = new Map<string, { cursor: number; cards: Map<string, { serialized: string; revision: number }> }>()
  const doingEmittedAt = new Map<string, number>()
  let closed = false
  let lastInbox: string | undefined
  let lastSlots: string | undefined
  let connectionRevision = 0
  let nextWorkCardAt = Infinity
  // Reading all cards costs more with every card, and work in progress writes many times a second. Once it takes long enough to
  // be felt, it gets at most a fifth of the event loop, and what changed meanwhile goes out together.
  const CARDS_FELT_MS = 50
  let cardsOwed = false
  let cardsReadyAt = 0
  let forcePending = false
  let retryAt = 0
  let retryDelay = 0
  let lastFailure: string | undefined
  let lastPoll: { connections: number; app: string | undefined; day: string; hosts: Map<SpaceHost, string | undefined> } | undefined
  // RFC 0059 1B: attachments, pins and the pin index. A chapter change reaches every UI connection, metadata only
  const pins = createWritingPins({ appDb: deps.appDb, spaces: deps.spaces, now, notify: event => {
    for (const conn of conns) {
      if (conn.phase === 'ready' && conn.caller === 'ui') conn.peer.send({ jsonrpc: '2.0', method: 'writing.workChanged', params: event })
    }
  } })

  // RFC 0059 1C: staged one-time exports and work backups, both under the data directory
  const workName = (workId: string) => deps.spaces.list().find(space => space.spaceId === workId)?.name ?? 'Work'
  const exportRegistry = deps.dataDir ? createWritingExportRegistry({ dataDir: deps.dataDir, now }) : undefined
  const writingExports = exportRegistry ? createWritingExports({ registry: exportRegistry, workName, now }) : undefined
  const backups = deps.dataDir ? createWorkBackups({ appDb: deps.appDb, spaces: deps.spaces, dataDir: deps.dataDir, now, admission,
    ...(deps.rollingBackups ? deps.rollingBackups : {}) }) : undefined
  exportRegistry?.start()
  // A permanently purged work takes its rolling snapshots with it
  const stopPurgeHook = backups ? deps.spaces.onPurge?.(spaceId => backups.remove(spaceId)) : undefined
  if (backups) {
    backups.cleanupStaging()
    if (deps.rollingBackups !== false) backups.start()
  }
  const needData = <T>(service: T | undefined): T => {
    if (!service) throw VisError.of('unavailable', 'writing.export_unavailable', {}, 'Exports and backups are unavailable in this runtime')
    return service
  }

  function pollChanged() {
    const app = databaseVersion(deps.appDb)
    const day = new Date(now()).toDateString()
    const hosts = new Map(deps.spaces.opened().map(host => [host, databaseVersion(host.db)]))
    const changed = app === undefined || !lastPoll || lastPoll.connections !== connectionRevision || lastPoll.app !== app || lastPoll.day !== day
      || lastPoll.hosts.size !== hosts.size || [...hosts].some(([host, version]) => version === undefined || lastPoll!.hosts.get(host) !== version)
      || now() >= nextWorkCardAt || (cardsOwed && performance.now() >= cardsReadyAt)
    return { changed, snapshot: { connections: connectionRevision, app, day, hosts } }
  }

  /** Check the turn and work item on every call; once a stop request is accepted, old token permissions cannot be restored. */
  function agentTurn(ctx: Ctx) {
    const turn = findInstanceTurn(ctx.host.db, ctx.conn.agent!.instanceId)
    if (!turn || ctx.host.sessions.isTurnStopping(turn.turnId)) throw VisError.of('forbidden', 'runtime.turn_inactive', {}, 'The runtime instance has exited, the turn has stopped, or no turn is active')
    requireAgentSession(ctx.host.db, ctx.conn.agent!.sessionId)
    return turn
  }

  /**
   * A Suggest settings turn only proposes (RFC 0052): the author asked for settings to review, so a direct setting write
   * would skip their decision. Proposals in it must name the turn's own run, which groups them for review and withdrawal.
   */
  function assertSuggestionWrite(ctx: Ctx, turn: { turnId: string }, method: string, runId?: string) {
    const suggestion = settingsSuggestionRun(ctx.host.db, ctx.conn.agent!.sessionId, turn.turnId)
    if (!suggestion) return
    if (method !== 'entity.propose') throw VisError.of('forbidden', 'library.suggestion_propose_only', { method, runId: suggestion }, `This Suggest settings task only proposes: submit groups through entity.propose with runId ${suggestion} instead of ${method}`)
    if (runId !== suggestion) throw VisError.of('invalid_params', 'library.suggestion_run_required', { runId: suggestion }, `Pass this Suggest settings task's runId ${suggestion} to entity.propose`)
  }

  /** Submissions that may cost money, as the author or as this Agent turn; hitting the daily limit leaves a notice in its session */
  function submitGeneration<T>(ctx: Ctx, submit: (caller: { sessionId: string | null; turnId: string | null; inputSnapshotId: string | null }, authorize?: (tx: SpaceTx, targets: readonly GenerationTarget[]) => void) => T): T {
    if (ctx.caller === 'ui') return submit({ sessionId: null, turnId: null, inputSnapshotId: null })
    const turn = agentTurn(ctx)
    try {
      return submit({ sessionId: ctx.conn.agent!.sessionId, turnId: turn.turnId, inputSnapshotId: turn.inputSnapshotId }, (tx, targets) => {
        for (const target of targets) if (target.kind === 'slot') assertAgentMediaWrite(tx, target.slotId)
      })
    } catch (error) {
      // RFC 0062: during a hand-over the report lists refusals; one warning each would bury the conversation by morning
      if (error instanceof VisError && error.code === 'quota_exceeded' && !activeHandOver(ctx.host.db, ctx.conn.agent!.sessionId)) {
        ctx.host.db.transaction(tx => appendNotice(tx, ctx.conn.agent!.sessionId, turn.turnId, error.code, error.message, Date.now(),
          typeof error.details?.reason === 'string' ? { reason: error.details.reason, params: error.details.params as Record<string, string | number> ?? {} } : undefined))
      }
      throw error
    }
  }

  /**
   * RFC 0058 1.1/1.2: an evidence call may wait while its turn ends, so the turn is checked again before anything is
   * delivered. A stopped session gets neither the result nor the notice, even when another session kept the run alive.
   */
  async function deliverEvidence<T extends { status: string }>(ctx: Ctx, work: (owner: string) => Promise<T>): Promise<T> {
    if (ctx.caller !== 'agent') return work('ui')
    const turn = agentTurn(ctx)
    const stillLive = () => {
      try { return agentTurn(ctx).turnId === turn.turnId } catch { return false }
    }
    const inactive = () => VisError.of('forbidden', 'runtime.turn_inactive', {}, 'The turn ended before the result was ready')
    let result: T
    try {
      result = await work(ctx.conn.agent!.sessionId)
    } catch (error) {
      if (!stillLive()) throw inactive()
      throw error
    }
    if (!stillLive()) throw inactive()
    if (result.status === 'ready') shareEvidenceNotice(ctx.host.db, ctx.conn.agent!.sessionId, turn.turnId, now())
    return result
  }

  // RFC 0058 1.3: a review render belongs to the UI connection that asked. Closing the connection cancels its share, so
  // an abandoned review cannot hold the project's render slot; another caller of the same render keeps it running.
  const reviewOwners = new WeakMap<ConnState, { owner: string; hosts: Set<SpaceHost> }>()
  function reviewOwner(ctx: Ctx): string {
    let entry = reviewOwners.get(ctx.conn)
    if (!entry) reviewOwners.set(ctx.conn, entry = { owner: `ui-review-${randomUUID()}`, hosts: new Set() })
    if (!entry.hosts.has(ctx.host)) {
      entry.hosts.add(ctx.host)
      const { owner } = entry
      const host = ctx.host
      ctx.conn.lifetime.signal.addEventListener('abort', () => host.flights.cancelSession(owner), { once: true })
    }
    return entry.owner
  }

  function recordAgentActivity(conn: ConnState) {
    if (conn.caller !== 'agent') return
    const host = openHost(conn)
    const turn = findInstanceTurn(host.db, conn.agent!.instanceId)
    if (turn) host.sessions.recordActivity(conn.agent!.sessionId, turn.turnId)
  }

  function agentSession(conn: ConnState) {
    const session = openHost(conn).db.select({ workItemId: s.sessions.workItemId, archivedAt: s.sessions.archivedAt }).from(s.sessions).where(eq(s.sessions.id, conn.agent!.sessionId)).get()
    if (!session || session.archivedAt !== null) throw VisError.of('forbidden', 'runtime.session_inactive', {}, 'The token session does not exist or is archived')
    return session
  }

  /** The token session's agent kind, for per-agent memory telemetry. */
  function sessionAgentKind(ctx: Ctx): string {
    return ctx.host.db.select({ kind: s.sessions.agentKind }).from(s.sessions).where(eq(s.sessions.id, ctx.conn.agent!.sessionId)).get()?.kind ?? 'unknown'
  }

  function snapshotActor(ctx: Ctx): SnapshotActor {
    if (ctx.caller !== 'agent') return { kind: 'user' }
    agentTurn(ctx)
    const sessionId = ctx.conn.agent!.sessionId
    // The same bar as an Agent's timeline.set through canvas.apply: a live turn and an unarchived session, rechecked in the write
    return { kind: 'agent', authorize: tx => { requireAgentSession(tx, sessionId) } }
  }

  function workActor(ctx: Ctx) {
    if (ctx.caller !== 'agent') return undefined
    agentTurn(ctx)
    const session = requireAgentWriteSession(ctx.host.db, ctx.conn.agent!.sessionId)
    return { sessionId: ctx.conn.agent!.sessionId, workItemId: session.workItemId }
  }

  const handlers: { [M in Exclude<MethodName, 'agents.list' | 'series.list' | 'series.create' | 'series.rename' | 'series.delete' | 'series.mediaGet' | 'providers.list' | 'providers.update' | 'providers.setKey' | 'providers.clearKey' | 'providers.test' | 'hosting.get' | 'hosting.update' | 'hosting.setSecret' | 'hosting.clearSecret' | 'hosting.test' | `proxy.${string}` | 'events.subscribe' | `space.${string}` | 'generation.usage' | 'fs.pickDirectory' | 'fs.validateDirectory' | 'fs.listSkills' | 'fs.reveal' | `skill.${string}` | `habit.${string}` | `plugins.${string}` | `preferences.${string}` | `telemetry.${string}` | `onboarding.${string}` | 'runtime.activity' | 'runtime.shutdown' | 'work.inbox' | 'work.slots' | 'work.setSlotLimit' | 'writing.createWork' | 'writing.seriesPreview' | 'writing.attach' | 'writing.detach' | 'writing.adaptTargets' | 'writing.backupRestore' | CollaborationMethodName | CloudMethodName | TransferMethodName>]: Handler<M> } = {
    'text.requestDelete': (p, ctx) => {
      const turn = agentTurn(ctx)
      return ctx.host.textDeletion.request(p, ctx.conn.agent!.sessionId, turn.turnId)
    },
    'scene.propose': (p, ctx) => {
      agentTurn(ctx)
      return ctx.host.sceneProposals.propose(p, ctx.conn.agent!.sessionId, tx => { requireAgentWriteSession(tx, ctx.conn.agent!.sessionId) })
    },
    'scene.proposal.list': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.sceneProposals.list(p)
    },
    'scene.proposal.resolve': (p, { host }) => host.sceneProposals.resolve(p),
    'text.propose': (p, ctx) => {
      agentTurn(ctx)
      return ctx.host.textProposals.propose(p, ctx.conn.agent!.sessionId)
    },
    'text.proposal.list': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.textProposals.list(p)
    },
    'text.proposal.resolve': (p, { host }) => host.textProposals.resolve(p),
    'series.textList': (_p, ctx) => {
      agentTurn(ctx)
      const membership = deps.spaces.series.membership(ctx.host.spaceId)
      if (!membership) return { episodes: [] }
      return { episodes: deps.spaces.list().filter(space => space.spaceId !== ctx.host.spaceId && space.series?.seriesId === membership.seriesId)
        .sort((a, b) => a.series!.episode - b.series!.episode).map(space => ({ spaceId: space.spaceId, name: space.name, episode: space.series!.episode,
          nodes: deps.spaces.readTexts(space.spaceId).map(({ body: _body, format: _format, ...node }) => node) })) }
    },
    'series.textRead': (p, ctx) => {
      agentTurn(ctx)
      const membership = deps.spaces.series.membership(ctx.host.spaceId)
      const target = deps.spaces.list().find(space => space.spaceId === p.spaceId)
      if (!membership || p.spaceId === ctx.host.spaceId || target?.series?.seriesId !== membership.seriesId) throw VisError.of('forbidden', 'writing.same_series_required', {}, 'Only manuscripts of other projects in this series can be read')
      const node = deps.spaces.readTexts(p.spaceId).find(node => node.nodeId === p.nodeId)
      if (!node) throw VisError.of('not_found', 'writing.manuscript_not_found', {}, 'The manuscript is unavailable or excluded from series reading')
      return node
    },
    // Series writes follow the same rule as entity.create: an active turn, no work item needed (the library session has none).
    'series.entityList': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.seriesEntities.list(p)
    },
    'entity.link': (p, ctx) => {
      if (ctx.caller === 'agent') {
        if (p.replaceEntityId !== undefined) throw VisError.of('forbidden', 'entity.replace_ui_only', {}, 'Only the user can replace an existing setting with a series setting')
        assertSuggestionWrite(ctx, agentTurn(ctx), 'entity.link')
      }
      return ctx.host.seriesEntities.link(p)
    },
    'entity.seriesDiff': (p, { host }) => host.seriesEntities.diff(p),
    'entity.updateFromSeries': (p, { host }) => host.seriesEntities.updateFromSeries(p),
    'entity.resetToSeries': (p, { host }) => host.seriesEntities.resetToSeries(p),
    'entity.publish': (p, { host }) => {
      try { return host.seriesEntities.publish(p) }
      finally { seriesChanged(deps.spaces.series.membership(host.spaceId)?.seriesId) }
    },
    'session.create': (p, { host }) => host.sessions.create(p),
    'session.list': (p, { host }) => host.sessions.list(p),
    'session.agentOptions': (p, { host }) => host.sessions.agentOptions(p),
    'session.agentCommands': (p, { host }) => host.sessions.agentCommands(p),
    'session.setAgentConfig': (p, { host }) => host.sessions.setAgentConfig(p),
    'handOver.plan': (p, { host }) => host.handOver.plan(p),
    'handOver.start': (p, { host }) => host.handOver.start(p),
    'handOver.end': (p, { host }) => host.handOver.end(p),
    'handOver.report': (p, { host }) => host.handOver.report(p),
    'session.rename': (p, { host }) => host.sessions.rename(p),
    'session.resetTitle': (p, { host }) => host.sessions.resetTitle(p),
    'session.setTitle': (p, ctx) => {
      agentTurn(ctx)
      return ctx.host.sessions.setTitle(ctx.conn.agent!.sessionId, p)
    },
    'session.sendMessage': ({ spaceId: _spaceId, ...p }, { host }) => host.sessions.sendMessage(p, isMemoryRunMessage(host.db, p.sessionId, p.requestId) ? 'organizer' : 'author'),
    'session.compact': (p, { host }) => host.sessions.compact(p),
    // Stopping the lead of a hand-over ends it; otherwise the app would start the Agent again
    'session.stop': async (p, { host }) => await host.handOver.stopLead(p) ? { accepted: true as const } : host.sessions.stop(p),
    'session.sendNow': (p, { host }) => host.sessions.sendNow(p),
    'session.respondApproval': (p, { host }) => host.workDeletion.respond(p) ?? host.textDeletion.respond(p) ?? host.sessions.respondApproval(p),
    'session.resumeQueue': (p, { host }) => host.sessions.resumeQueue(p),
    'session.clearQueue': (p, { host }) => host.sessions.clearQueue(p),
    'session.setApprovalMode': (p, { host }) => host.sessions.setApprovalMode(p),
    'session.retryMessage': (p, { host }) => host.sessions.retryMessage(p),
    'session.getTranscript': (p, { host }) => { host.textDeletion.expire(); host.workDeletion.expire(); return host.sessions.getTranscript(p) },
    'generation.submit': (p, ctx) => submitGeneration(ctx, (caller, authorize) => ctx.host.generation.submit(caller, p, authorize && (tx => authorize(tx, p.targets ?? [])))),
    'generation.cancel': (p, ctx) => {
      const turn = ctx.caller === 'agent' ? agentTurn(ctx) : undefined
      return ctx.host.generation.cancel({ sessionId: ctx.caller === 'agent' ? ctx.conn.agent!.sessionId : null, turnId: turn?.turnId ?? null, inputSnapshotId: turn?.inputSnapshotId ?? null }, p, { releasePlaceholders: true })
    },
    'generation.recheck': (p, ctx) => {
      const turn = ctx.caller === 'agent' ? agentTurn(ctx) : undefined
      return ctx.host.generation.recheck({ sessionId: ctx.caller === 'agent' ? ctx.conn.agent!.sessionId : null, turnId: turn?.turnId ?? null, inputSnapshotId: turn?.inputSnapshotId ?? null }, p)
    },
    'generation.regenerate': (p, ctx) => submitGeneration(ctx, (caller, authorize) => ctx.host.generation.regenerate(caller, p, authorize)),
    'generation.get': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.generation.get(p)
    },
    'canvas.apply': (p, ctx) => {
      if (ctx.caller === 'ui') {
        const scene = p.ops.some(op => op.op === 'scene.set')
        // The check inside the transaction runs for new requests only, so a replayed one never counts as another save
        const save = (applying: () => void) => ctx.host.canvas.apply({ kind: 'user' }, p, tx => {
          applying()
          return scene ? stampUserSceneWrites(readNodes(tx), p.ops) : undefined
        })
        return deps.telemetry && ctx.conn.client && !isSample(ctx.host.spaceId) ? deps.telemetry.projectSave(ctx.conn.client, save) : save(() => {})
      }
      agentTurn(ctx)
      if (p.ops.some(op => op.op === 'node.setPrompt')) throw VisError.of('forbidden', 'runtime.caller_forbidden', { method: 'node.setPrompt', caller: ctx.caller }, 'Only the author can create or restore a prompt through node.setPrompt')
      if (p.ops.some(op => op.op === 'previz.set' || op.op === 'node.delete')) assertAgentPrevizWrites(readNodes(ctx.host.db), p.ops)
      const sceneOps = p.ops.some(op => op.op === 'scene.set' || (op.op === 'node.create' && op.kind === 'scene') || op.op === 'node.delete')
      const actor = { kind: 'agent' as const, sessionId: ctx.conn.agent!.sessionId }
      // RFC 0059: in a work the role guard answers first, so a refused chapter write names the chapter rule
      const roleGuard = (tx: SpaceTx) => { guardWorkOps(tx, { spaceKind: ctx.host.kind, actor }, p.ops) }
      if (sceneOps) return ctx.host.canvas.apply(actor, p, tx => {
        roleGuard(tx)
        const nodes = readNodes(tx)
        const writesScene = p.ops.some(op => op.op === 'scene.set' || (op.op === 'node.create' && op.kind === 'scene') || (op.op === 'node.delete' && nodes.some(node => node.kind === 'scene' && node.nodeId === op.nodeId)))
        if (writesScene) requireAgentWriteSession(tx, ctx.conn.agent!.sessionId)
        const ops = assertAgentSceneWrites(nodes, p.ops)
        assertAgentMediaPurpose(tx, ops)
        assertAgentLayout(tx, ops)
        assertAgentTextWrites(tx, ops)
        assertAgentTimelineWrites(tx, ops)
        return childTextOps(tx, ctx.conn.agent!.sessionId, ops)
      })
      return ctx.host.db.transaction(tx => {
        return ctx.host.canvas.apply(actor, { ...p, ops: childTextOps(tx, ctx.conn.agent!.sessionId, p.ops) }, applyTx => {
          roleGuard(applyTx)
          assertAgentMediaPurpose(applyTx, p.ops)
          assertAgentLayout(applyTx, p.ops)
          assertAgentTextWrites(applyTx, p.ops)
          assertAgentTimelineWrites(applyTx, p.ops)
        })
      }, { behavior: 'immediate' })
    },
    'canvas.organize.preview': (_, { host }) => host.canvas.organizePreview(),
    'canvas.frame.release': (p, { host }) => host.canvas.releaseFrame(p),
    'canvas.organize': (p, { host }) => host.canvas.organize(p),
    'canvas.organize.propose': (p, ctx) => {
      agentTurn(ctx)
      return ctx.host.organizeProposals.propose(ctx.conn.agent!.sessionId, p, tx => { requireAgentWriteSession(tx, ctx.conn.agent!.sessionId) })
    },
    'canvas.organize.proposals': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.organizeProposals.list(p)
    },
    'canvas.organize.resolve': (p, { host }) => {
      const result = host.organizeProposals.resolve(p)
      // Receipts stored before edited applies were supported can only represent unedited decisions.
      return { ...result, edited: result.edited ?? false }
    },
    'canvas.undo': (p, { host }) => host.canvas.undo(p),
    // Settings use the same active-session write gate as canvas operations.
    'entity.list': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.entities.list(p)
    },
    'entity.get': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.entities.get(p)
    },
    'entity.create': (p, ctx) => {
      if (ctx.caller === 'agent') {
        assertSuggestionWrite(ctx, agentTurn(ctx), 'entity.create')
        if (p.members !== undefined) throw VisError.of('forbidden', 'entity.members_ui_only', {}, 'Agents must propose member changes for user review')
      }
      return ctx.host.entities.create(p)
    },
    'entity.update': (p, ctx) => {
      if (ctx.caller === 'agent') {
        assertSuggestionWrite(ctx, agentTurn(ctx), 'entity.update')
        if (p.members !== undefined) throw VisError.of('forbidden', 'entity.members_ui_only', {}, 'Agents must propose member changes for user review')
      }
      return ctx.host.entities.update(p)
    },
    'entity.delete': (p, { host }) => host.entities.delete(p),
    'entity.propose': (p, ctx) => {
      assertSuggestionWrite(ctx, agentTurn(ctx), 'entity.propose', p.runId)
      return ctx.host.entities.propose(ctx.conn.agent!.sessionId, p)
    },
    'entity.proposalList': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.entities.proposalList(p)
    },
    'entity.proposalResolve': (p, { host }) => host.entities.proposalResolve(p),
    'entity.unmerge': (p, { host }) => host.entities.unmerge(p),
    // RFC 0057: agents read and propose; every effective write is UI-only and refused by the caller check before parsing
    'memory.list': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.memory.list(p, ctx.caller, ctx.conn.agent?.sessionId)
    },
    'memory.get': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.memory.get(p, ctx.caller)
    },
    'memory.query': (p, ctx) => {
      if (ctx.caller !== 'agent') return ctx.host.memory.query(p, 'ui')
      agentTurn(ctx)
      return ctx.host.memory.query(p, 'agent', sessionAgentKind(ctx))
    },
    'memory.proposalList': (p, ctx) => {
      if (ctx.caller !== 'agent') return ctx.host.memory.proposalList(p, 'ui')
      agentTurn(ctx)
      return ctx.host.memory.proposalList(p, 'agent', ctx.conn.agent!.sessionId)
    },
    'memory.propose': (p, ctx) => {
      const turn = agentTurn(ctx)
      const sessionId = ctx.conn.agent!.sessionId
      return ctx.host.memory.propose({ sessionId, turnId: turn.turnId, agentKind: sessionAgentKind(ctx) }, p, tx => { requireAgentWriteSession(tx, sessionId) })
    },
    'memory.proposalResolve': (p, { host }) => host.memory.proposalResolve(p),
    'memory.create': (p, { host }) => host.memory.create(p),
    'memory.update': (p, { host }) => host.memory.update(p),
    'memory.setStatus': (p, { host }) => host.memory.setStatus(p),
    'memory.setLocked': (p, { host }) => host.memory.setLocked(p),
    'memory.supersede': (p, { host }) => host.memory.supersede(p),
    'memory.restoreRevision': (p, { host }) => host.memory.restoreRevision(p),
    'memory.forget': (p, { host }) => host.memory.forget(p),
    'memory.confirm': (p, { host }) => host.memory.confirm(p),
    'memory.export': (p, { host }) => host.memory.export(p),
    'memory.usage': (p, { host }) => host.memory.usage(p),
    'memory.usageReset': (p, { host }) => host.memory.usageReset(p),
    'memory.setSession': (p, { host }) => host.memory.setSession(p),
    'memory.runStart': (p, { host }) => host.memory.runStart(p),
    'memory.runList': (p, { host }) => host.memory.runList(p),
    'memory.runAccept': (p, { host }) => host.memory.runAccept(p),
    'memory.runRevert': (p, { host }) => host.memory.runRevert(p),
    'memory.link': (p, { host }) => host.memory.link(p),
    'memory.unlink': (p, { host }) => host.memory.unlink(p),
    'memory.setAutoOrganize': (p, { host }) => host.memory.setAutoOrganize(p),
    // RFC 0057 Phase 3: series memory. Callers are UI only in the contract, so an Agent is refused before these run
    'memory.seriesList': (p, { host }) => host.memory.seriesList(p),
    'memory.linkSeries': (p, { host }) => host.memory.linkSeries(p),
    'memory.seriesDiff': (p, { host }) => host.memory.seriesDiff(p),
    'memory.updateFromSeries': (p, { host }) => host.memory.updateFromSeries(p),
    'memory.resetToSeries': (p, { host }) => host.memory.resetToSeries(p),
    'memory.publish': (p, { host }) => {
      // The series revision may have landed even when pinning the project copy failed, so other episodes always hear of it
      try { return host.memory.publish(p) }
      finally { seriesChanged(deps.spaces.series.membership(host.spaceId)?.seriesId) }
    },
    // RFC 0057 Phase 2: same project only (spaceId is refused for agents above); visibility is resolved before the query
    'history.search': (p, ctx) => {
      if (ctx.caller !== 'agent') return ctx.host.history.search(p, UI_VISIBILITY)
      const turn = agentTurn(ctx)
      const sessionId = ctx.conn.agent!.sessionId
      const agentKind = sessionAgentKind(ctx)
      const { visibility, run } = ctx.host.db.transaction(tx => {
        recordHistorySearch(tx, agentKind, Date.now())
        const read = agentVisibility(tx, sessionId, turn.turnId)
        // A run whose allowance is spent refuses before searching at all
        if (read.run) assertRunBudgetLeft(read.run)
        return read
      }, { behavior: 'immediate' })
      const result = ctx.host.history.search(p, visibility)
      if (!run) return result
      // The organizer's reads are charged across the whole run, successive searches included; hits past what is left
      // of the allowance are dropped rather than returned uncharged
      const { kept, budget } = ctx.host.db.transaction(tx => chargeRunRead(tx, run.id, result.hits.map(hit => hit.snippet)), { behavior: 'immediate' })
      return { hits: result.hits.slice(0, kept), truncated: result.truncated || kept < result.hits.length,
        budget: { usedItems: budget.usedItems, usedChars: budget.usedChars, maxItems: budget.maxItems, maxChars: budget.maxChars } }
    },
    'canvas.redo': (p, { host }) => host.canvas.redo(p),
  // RFC 0059 implementation detail.
    'canvas.revertOperation': () => ({ nothing: true }),
    'canvas.agentOperations': () => ({ items: [] }),
    'canvas.get': (p, ctx) => {
      if (ctx.caller === 'ui') return ctx.host.canvas.get(p)
      return ctx.host.canvas.get(p, { inputSnapshotId: agentTurn(ctx).inputSnapshotId })
    },
    // RFC 0024 named snapshots (#45): Agents need a live turn; rename and delete reach only Agent-saved snapshots
    'timeline.snapshotList': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.timelineSnapshots.list(p)
    },
    'timeline.snapshotGet': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.timelineSnapshots.get(p)
    },
    'timeline.snapshotCreate': (p, ctx) => ctx.host.timelineSnapshots.create(p, snapshotActor(ctx)),
    'timeline.snapshotRename': (p, ctx) => ctx.host.timelineSnapshots.rename(p, snapshotActor(ctx)),
    'timeline.snapshotDelete': (p, ctx) => ctx.host.timelineSnapshots.delete(p, snapshotActor(ctx)),
    'slot.history': (p, ctx) => {
      if (ctx.caller === 'agent') {
        agentTurn(ctx)
        if (p.includeDeleted) throw VisError.of('forbidden', 'canvas.deleted_history_ui_only', {}, 'Only the UI can view deleted node history')
      }
      return ctx.host.canvas.history(p)
    },
    'work.list': (p, ctx) => {
      if (ctx.caller === 'ui') settleWorkCards(ctx.host)
      return ctx.host.work.list(p, workActor(ctx))
    },
    'work.get': (p, ctx) => {
      if (ctx.caller === 'ui') settleWorkCards(ctx.host)
      return ctx.host.work.get(p, workActor(ctx))
    },
    'work.create': (p, { host }) => host.work.create(p),
    'work.dispatch': (p, ctx) => ctx.host.work.dispatch(p, () => workActor(ctx)),
    'work.agentOptions': (p, ctx) => ctx.host.work.agentOptions(p),
    'work.setAgentConfig': (p, ctx) => ctx.host.work.setAgentConfig(p, () => workActor(ctx)),
    'work.activate': (p, ctx) => ctx.host.work.activate(p, workActor(ctx)),
    'work.deletePlan': (p, { host }) => host.work.deletePlan(p),
    'work.requestDelete': (p, ctx) => {
      const turn = agentTurn(ctx)
      const actor = workActor(ctx)!
      return ctx.host.workDeletion.request(p, actor, turn.turnId)
    },
    'work.delete': async (p, { host }) => {
      const result = await host.work.delete(p)
      lastInbox = ''
      lastSlots = ''
      return result
    },
    'work.recall': (p, ctx) => ctx.host.work.recall(p, workActor(ctx)),
    'work.move': (p, { host }) => host.work.move(p),
    'work.reparent': (p, { host }) => host.work.reparent(p),
    'work.reopen': (p, { host }) => host.work.reopen(p),
    'work.submitReview': (p, { host }) => host.work.submitReview(p),
    'work.report': (p, ctx) => ctx.host.work.report(p, workActor(ctx)),
    'work.reply': (p, ctx) => ctx.host.work.reply(p, workActor(ctx)),
    'work.review': (p, ctx) => ctx.host.work.review(p, workActor(ctx)),
    'work.update': (p, { host }) => host.work.update(p),
    'work.markRead': (p, { host }) => host.work.markRead(p),
    'work.changes': (p, { host }) => host.work.changes(p),
    // RFC 0027 step a: metadata writes share the canvas session and work-item checks.
    'asset.list': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.library.list(p, ctx.caller)
    },
    'asset.versions': (p, { host }) => host.library.versions(p),
    'asset.update': (p, { host }) => host.library.update(p),
    'asset.label': (p, ctx) => {
      const actor = workActor(ctx)!
      assertSuggestionWrite(ctx, agentTurn(ctx), 'asset.label')
      return ctx.host.library.label(p, actor.sessionId)
    },
    'library.state': (_p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.library.state()
    },
    'library.setSession': (p, { host }) => host.library.setSession(p),
    'library.runStart': (p, { host }) => host.library.runStart(p),
    'library.runList': (p, { host }) => host.library.runList(p),
    'library.runRevert': (p, { host }) => host.library.runRevert(p),
    'asset.get': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return assetView(ctx.host, ctx.host.db, p.assetVersionId)
    },
    'asset.resolvePaths': (p, { host }) => {
      const resolved = resolveAssetPaths(host, p)
      // A registered version always wins; only the rest may become read-only local images of this session
      return p.sessionId ? { ...resolved, local: issueLocalImages(host, p.sessionId, p.paths, resolved.results) } : resolved
    },
    'asset.localImage': (p, { host }) => localImage(host, p),
    'asset.importLocal': (p, { host }) => importLocalImage(host, deps.media, p),
    'timeline.inspect': (p, ctx) => deliverEvidence(ctx, owner => ctx.host.inspect.inspect(p, { owner, signal: ctx.conn.lifetime.signal })),
    // 0024f: read-only dry run; the probes only stat local files, never hydrate blobs or start ffmpeg
    'timeline.validate': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      const isFile = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
      return ctx.host.db.transaction(tx => validateTimelineRequest(tx, p, {
        // blobPath refuses a malformed hash, which can only mean the file is not there
        blobExists: hash => { try { return isFile(ctx.host.assets.blobPath(hash)) } catch { return false } },
        builtinFontExists: id => isFile(builtinFontPath(id)),
      }, ctx.caller))
    },
    'timeline.propose': (p, ctx) => { agentTurn(ctx); return proposeTimeline(ctx.host, ctx.conn.agent!.sessionId, p) },
    // RFC 0058 2.6: the author's words, so an Agent gets them with the same turn recheck and first-use notice as transcripts
    'timeline.comment.list': (p, ctx) => deliverEvidence(ctx, async () => ctx.host.timelineComments.list(p)),
    'timeline.comment.create': (p, { host }) => host.timelineComments.create(p),
    'timeline.comment.edit': (p, { host }) => host.timelineComments.edit(p),
    'timeline.comment.setResolved': (p, { host }) => host.timelineComments.setResolved(p),
    'timeline.comment.delete': (p, { host }) => host.timelineComments.delete(p),
    'timeline.proposal.list': (p, ctx) => listTimelineProposals(ctx.host, p),
    'timeline.proposal.get': (p, ctx) => getTimelineProposal(ctx.host, p),
    'timeline.proposal.resolve': (p, ctx) => resolveTimelineProposal(ctx.host, p),
    'timeline.agentEdits': (p, ctx) => listTimelineAgentEdits(ctx.host, p, deps.appDb),
    'timeline.hideAgentEdit': (p, ctx) => hideTimelineAgentEdit(ctx.host, p, deps.appDb),
    'timeline.revertAgentEdit': (p, ctx) => revertTimelineAgentEdit(ctx.host, p),
    'timeline.reviewImages': (p, ctx) => timelineReviewImages(ctx.host, p, { owner: reviewOwner(ctx), signal: ctx.conn.lifetime.signal }),
    'font.list': (_p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return listFonts(ctx.host.db)
    },
    'model.list': (_p, { host }) => listModels(host),
    'writing.split': (p, { host }) => {
      try { return splitWriting(deps.appDb, deps.spaces, host, p) }
      finally { spacesChanged(); seriesChanged(deps.spaces.series.membership(host.spaceId)?.seriesId) }
    },
    'writing.importPreview': p => previewWritingFile(p.path),
    'writing.chapterCreate': (p, { host }) => chapterCall(host, 'writing.chapterCreate', p),
    'writing.chapterPromote': (p, { host }) => chapterCall(host, 'writing.chapterPromote', p),
    'writing.chapterUpdate': (p, { host }) => chapterCall(host, 'writing.chapterUpdate', p),
    'writing.chapterMove': (p, { host }) => chapterCall(host, 'writing.chapterMove', p),
    'writing.chapterPublish': (p, { host }) => chapterCall(host, 'writing.chapterPublish', p),
    'writing.chapterDelete': (p, { host }) => chapterCall(host, 'writing.chapterDelete', p),
    'writing.outline': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return outline(ctx.host, p, pins)
    },
    // An Agent pins only from an active turn in a linked, live session; replay is answered before the work is read
    'writing.pinChapter': (p, ctx) => {
      if (ctx.caller !== 'agent') return pins.pinChapter(ctx.host, { spaceKind: ctx.host.kind, actor: { kind: 'user' } }, p)
      agentTurn(ctx)
      const sessionId = ctx.conn.agent!.sessionId
      requireAgentWriteSession(ctx.host.db, sessionId)
      return pins.pinChapter(ctx.host, { spaceKind: ctx.host.kind, actor: { kind: 'agent', sessionId } }, p)
    },
    'writing.chapterRead': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return chapterRead(ctx.host, p, pins)
    },
    'writing.dailyProgress': (p, { host }) => dailyProgress(host, p),
    'writing.sourceStatus': (_p, { host }) => pins.sourceStatus(host),
    'writing.compare': (p, { host }) => pins.compare(host, p),
    'writing.rebind': (p, { host }) => pins.rebind(host, p),
    'writing.adaptations': (p, { host }) => pins.adaptations(host, p),
    'writing.export': (p, { host, conn }) => {
      const run = () => needData(writingExports).exportChapters(host, p)
      // Copying the text is not an export
      return deps.telemetry && p.format !== 'text' ? deps.telemetry.writingExport(conn.client, p.format, run) : run()
    },
    'writing.printView': (p, { host }) => needData(writingExports).printView(host, p),
    'writing.exportDownload': (p, { host }) => needData(exportRegistry).resolve(host.spaceId, p.exportId, p.consume),
    'writing.backupExport': (p, { host }) => needData(backups).backupExport(host, p),
    'writing.backupList': (_p, { host }) => needData(backups).backupList(host),
    'asset.import': (p, { host }) => importAsset(host, deps.media, p),
    'asset.importFile': (p, ctx) => {
      agentTurn(ctx)
      return importAgentFile(ctx.host, deps.media, ctx.conn.agent!.sessionId, p)
    },
    'asset.extractFrames': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return extractFrames(ctx.host, deps.media, p)
    },
    'previz.extractBlockout': (p, ctx) => extractBlockout(ctx.host, deps.media, p),
    'media.process': (p, ctx) => {
      if (ctx.caller === 'agent' && p.operation === 'video.exportMov') throw VisError.of('forbidden', 'media.export_user_only', {}, 'Only the user can export MOV delivery files')
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.mediaTasks.process(ctx.caller === 'agent' ? { kind: 'agent', sessionId: ctx.conn.agent!.sessionId } : { kind: 'user' }, p)
    },
    'media.cancel': (p, { host }) => host.mediaTasks.cancel(p.taskId),
    'media.dismiss': (p, { host }) => host.mediaTasks.dismiss(p.taskId),
    'media.exportDownload': (p, { host }) => host.mediaTasks.exportDownload(p.taskId),
    'media.get': async (p, ctx) => {
      if (ctx.caller !== 'agent') return ctx.host.mediaTasks.get(p)
      agentTurn(ctx)
      // RFC 0058 1.4: editable exports name folders on the author's disk and are UI-only; to an Agent they do not exist,
      // with the error an unknown task ID gets. The first read never waits, and a hidden task never reaches the
      // Agent's waitMs, so neither the answer nor its timing tells a hidden task from an unknown one.
      const current = await ctx.host.mediaTasks.get({ taskId: p.taskId })
      if (current.operation === 'timeline.exportInterchange') throw VisError.of('not_found', 'media.task_not_found', {}, 'Local media task does not exist')
      return p.waitMs ? ctx.host.mediaTasks.get(p) : current
    },
    // UI-only (methods.ts). The bundle stays out of the app data and project folders.
    'timeline.exportInterchange': (p, ctx) => ctx.host.mediaTasks.exportInterchange({ ...p, roots: [deps.spaces.dataDir, ctx.host.rootPath] }),
    'script.batch.plan': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.scriptBatches.plan(p)
    },
    'script.batch.start': (p, ctx) => {
      const turn = ctx.caller === 'agent' ? agentTurn(ctx) : undefined
      return ctx.host.scriptBatches.start(p, turn ? { sessionId: ctx.conn.agent!.sessionId, turnId: turn.turnId } : undefined)
    },
    'script.batch.get': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.scriptBatches.get(p)
    },
    'script.batch.list': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.scriptBatches.list(p)
    },
    'script.batch.approve': (p, { host }) => host.scriptBatches.approve(p),
    'script.batch.reject': (p, { host }) => host.scriptBatches.reject(p),
    'script.batch.cancel': (p, ctx) => {
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.scriptBatches.cancel(p, ctx.caller === 'agent' ? ctx.conn.agent!.sessionId : undefined)
    },
    'script.batch.resume': (p, { host }) => host.scriptBatches.resume(p),
    'media.analyze': (p, ctx) => {
      if (p.operation !== 'audio.silence') return deliverEvidence(ctx, owner => evidenceFor(ctx.host).analyze(p, { owner, signal: ctx.conn.lifetime.signal, agent: ctx.caller === 'agent' }))
      if (ctx.caller === 'agent') agentTurn(ctx)
      return ctx.host.mediaTasks.analyze(p)
    },
    // RFC 0058 2.2: whose label it is follows from the connection, never from params
    'media.labelShots': (p, ctx) => {
      if (ctx.caller !== 'agent') return ctx.host.shotLabels.write(p, { kind: 'user' })
      agentTurn(ctx)
      return ctx.host.shotLabels.write(p, { kind: 'agent', sessionId: ctx.conn.agent!.sessionId })
    },
    'media.shotLabels': (p, { host }) => host.shotLabels.list(p),
    // Hits quote transcripts and captions, so they need the same turn recheck and first-use notice as media.analyze
    'media.search': (p, ctx) => deliverEvidence(ctx, async () => ctx.host.mediaSearch.search(p)),
    // UI only: the OpenAI engine is billed to the author's key. A closed connection stops the run.
    'media.transcribe': (p, { host, conn }) => evidenceFor(host).transcribeForUi(p, conn.lifetime.signal),
    'media.transcribeEngines': () => transcriber.engines(),
    'media.preview': (p, { host }) => host.mediaPreviews.get(p),
    'media.scrub': (p, { host }) => host.scrubProxies.request(p),
    'media.scrubFile': (p, { host }) => host.scrubProxies.file(p),
    // RFC 0058 2.4: UI only. A scan belongs to its connection, so closing it stops a scan nobody else waits for
    'media.sourceStatus': (p, { host }) => host.sourceRelink.status(p),
    'media.relinkScan': (p, ctx) => ctx.host.sourceRelink.scan(p, { owner: reviewOwner(ctx), signal: ctx.conn.lifetime.signal }),
    'media.restoreSource': (p, { host }) => host.sourceRelink.restore(p),
    'media.proxyStatus': (p, { host }) => host.scrubProxies.status(p),
    'media.proxyClear': (p, { host }) => host.scrubProxies.clearFor(p),
    'guide.get': (p, ctx) => {
      agentTurn(ctx)
      return getGuide(p.topic)
    },
    // RFC 0059: what a caller may reach depends on the kind of its space, so a work's Agent never sees project tools
    'capabilities.list': (_, { caller, conn }) => ({ capabilities: listCapabilities(caller, hostKindOf(conn)) }),
    'capabilities.describe': (p, { caller, conn }) => {
      const found = describeCapability(p.method, caller, hostKindOf(conn))
      if (!found) throw VisError.of('not_found', 'runtime.capability_not_found', { method: p.method }, `Capability ${p.method} is unavailable`)
      return found
    },
  }

  function respond(conn: ConnState, id: string | number | null, outcome: { result: unknown } | { error: RpcFailure['error'] }) {
    if (conn.phase === 'closed') return
    conn.peer.send({ jsonrpc: '2.0', id, ...outcome })
  }

  function errorOf(error: unknown): RpcFailure['error'] {
    if (error instanceof VisError) {
      return { code: RPC_APPLICATION_ERROR, message: error.message, data: { code: error.code, ...(error.conflicts ? { conflicts: error.conflicts } : {}), ...error.quota, ...error.details } }
    }
    console.error('[gateway] Unexpected error', error)
    return { code: INTERNAL_ERROR, message: error instanceof Error ? error.message : String(error) }
  }

  function close(conn: ConnState) {
    if (conn.phase === 'closed') return
    conn.phase = 'closed'
    conns.delete(conn)
    connectionRevision++
    conn.lifetime.abort()
    conn.peer.close()
  }

  function hello(conn: ConnState, params: unknown): HelloResult {
    const parsed = runtimeSpec.hello.params.safeParse(params)
    if (!parsed.success) {
      const message = describeIssues(parsed.error.issues)
      throw VisError.of('invalid_params', 'runtime.invalid_params', { detail: message }, message)
    }
    const { protocolVersion, credential } = parsed.data
    const identity = authenticate(credential)
    if (protocolVersion !== PROTOCOL_VERSION) {
      if (identity.caller === 'agent') throw VisError.of('unavailable', 'runtime.agent_protocol_incompatible', { clientVersion: protocolVersion, serverVersion: PROTOCOL_VERSION }, `Incompatible protocol version: client ${protocolVersion}, studiod ${PROTOCOL_VERSION}`)
      conn.shutdownOnly = true
    }
    conn.caller = identity.caller
    if (identity.agent) conn.agent = identity.agent
    if (identity.caller === 'ui') {
      // RFC 0063: silence counts as no, so this runs for every UI connection, an incompatible one included
      if (parsed.data.client) conn.client = parsed.data.client
      deps.telemetry?.declare(conn.client)
    }
    // The process is about to exit, and the next daemon takes the connection. What it said about telemetry still counts (RFC 0065)
    admission.assertOpen()
    conn.phase = 'ready'
    recordAgentActivity(conn)
    connectionRevision++
    // RFC 0053: a local project has one author, so there is no people map and no userId; every user write keeps a null actor_user_id.
    return { ...deps.runtimeInfo, protocolVersion: PROTOCOL_VERSION, studiodVersion: deps.studiodVersion, runtimeEpoch: deps.runtimeEpoch, capabilities: { collaboration: false }, ...(deps.telemetry?.available ? { telemetry: true as const } : {}),
      ...(identity.caller === 'ui' ? { upgrade: { guard: 1 as const, pid: process.pid } } : {}) }
  }

  function authenticate(credential: Credential): { caller: Caller; agent?: AgentIdentity } {
    if (credential.kind === 'ui') {
      if (!sameSecret(credential.token, deps.uiToken)) throw VisError.of('forbidden', 'runtime.invalid_ui_credentials', {}, 'Invalid UI credentials')
      return { caller: 'ui' }
    }
    const spaceId = spaceIdOfToken(credential.token)
    const host = spaceId && !isSample(spaceId) ? deps.spaces.get(spaceId) : undefined
    const instance = host ? findAgentInstance(host.db, credential.token) : undefined
    if (!spaceId || !instance) throw VisError.of('forbidden', 'runtime.invalid_agent_credentials', {}, 'Invalid runtime token or runtime instance has exited')
    return { caller: 'agent', agent: { spaceId, instanceId: instance.id, sessionId: instance.sessionId } }
  }

  /** The kind of space a call runs against: an Agent's own space, or the UI's requested or subscribed one. */
  function hostKindOf(conn: ConnState, params?: unknown): SpaceKind | undefined {
    const requested = conn.caller === 'ui' && params && typeof params === 'object' && 'spaceId' in params && typeof params.spaceId === 'string' ? params.spaceId : undefined
    const spaceId = conn.caller === 'agent' ? conn.agent!.spaceId : requested ?? conn.subscription?.spaceId
    return spaceId ? deps.spaces.kindOf(spaceId) : undefined
  }

  const isSample = (spaceId: string) => deps.spaces.sampleIds?.().has(spaceId) ?? false

  /** RFC 0064, default deny: whatever reaches the starter sample has to be on the list, by whichever way it got there. */
  function assertSampleAdmits(method: MethodName) {
    if (SAMPLE_LIFECYCLE.has(method)) throw sampleDedicatedRemoval()
    if (!SAMPLE_ADMITTED.has(method)) throw sampleLocalOnly()
  }
  /** Methods name projects in different fields, some of them nested, so any value that is the sample's ID counts. */
  function namesSample(params: unknown): boolean {
    const samples = deps.spaces.sampleIds?.()
    const waiting = samples?.size ? [params] : []
    while (waiting.length) {
      const value = waiting.pop()
      if (typeof value === 'string') { if (samples!.has(value)) return true }
      else if (value && typeof value === 'object') waiting.push(...Object.values(value))
    }
    return false
  }

  function openHost(conn: ConnState, requestedSpaceId?: string): SpaceHost {
    const spaceId = conn.caller === 'agent' ? conn.agent!.spaceId : requestedSpaceId ?? conn.subscription?.spaceId
    if (!spaceId) throw VisError.of('busy', 'runtime.no_space', {}, 'No space is open: call events.subscribe first')
    const host = deps.spaces.get(spaceId)
    if (!host) throw VisError.of('not_found', 'space.missing_id', { spaceId }, `Space ${spaceId} does not exist`)
    return host
  }

  function subscribe(conn: ConnState, params: MethodParams<'events.subscribe'>): MethodResult<'events.subscribe'> {
    const host = deps.spaces.get(params.spaceId)
    if (!host) throw VisError.of('not_found', 'space.missing_id', { spaceId: params.spaceId }, `Space ${params.spaceId} does not exist`)
    deps.spaces.markOpened(params.spaceId)
    // The snapshot shows cards as they are now. If one went back to what was sent last, nothing would tell this client again.
    settleWorkCards(host)
    connectionRevision++
    // Read the snapshot and cursor in the same read transaction, then push only later events (0003 events.subscribe).
    return host.db.transaction(tx => {
      const seq = currentSeq(tx)
      // Preserve pre-upgrade events verbatim; old cursors fetch the current snapshot to avoid replaying the old contract to new clients.
      const boundary = workspaceMigrationBoundary(tx)?.eventSeq ?? 0
      if (params.afterSeq !== undefined && (boundary === 0 || params.afterSeq > boundary) && params.afterSeq <= seq) {
        conn.subscription = { spaceId: params.spaceId, cursor: params.afterSeq }
        return { reset: false as const }
      }
      conn.subscription = { spaceId: params.spaceId, cursor: seq }
      const sessions = host.sessions.list({}).sessions
      const workItems = host.work.list({}).items
  // RFC 0059 implementation detail.
      if (host.kind === 'project') pins.reconcile(host.spaceId)
  // RFC 0059 implementation detail.
      const snapshot = host.kind === 'work'
        ? { nodes: [], work: { docs: readWorkDocs(tx) }, sessions, activeJobs: [], activeMediaTasks: [], activeScriptBatches: [], workItems }
        : { nodes: readNodes(tx), sessions, activeJobs: readActiveJobViews(tx), activeMediaTasks: readActiveMediaTasks(tx), activeScriptBatches: host.scriptBatches.list({ activeOnly: true }).batches, workItems }
      return { reset: true as const, snapshot, seq }
    })
  }

  /** Every count is a number the author can be told about; a request that is not finished counts whatever it does. */
  function activity(): ActivityCounts {
    let activeTurns = 0
    let activeJobs = 0
    let activeMediaTasks = 0
    let activeScriptBatches = 0
    let activeHandOvers = 0
    for (const host of deps.spaces.opened()) {
      activeTurns += host.db.select({ id: s.turns.id }).from(s.turns).where(inArray(s.turns.status, [...ACTIVE_TURN])).all().length
      activeJobs += host.db.select({ id: s.generationJobs.id }).from(s.generationJobs).where(inArray(s.generationJobs.status, [...ACTIVE_JOB])).all().length
      activeMediaTasks += countActiveMediaTasks(host.db)
      // A paused batch and one that waits for approval are stored and go on after a restart
      activeScriptBatches += countRunningScriptBatches(host.db)
      if (host.handOver.active()) activeHandOvers++
    }
    return { activeTurns, activeJobs, activeMediaTasks, activeScriptBatches, activeHandOvers, activeTransfers: deps.transfers?.active ?? 0, activeOperations: admission.operations() }
  }

  /**
   * RFC 0065: the one decision to stop for an update, without an await. Work that runs, or a page that is still connected,
   * refuses it and changes nothing. Otherwise nothing new can begin from here on.
   */
  function freezeForUpgrade(conn: ConnState) {
    if ([...conns].some(other => other !== conn && other.phase === 'ready' && other.caller === 'ui')) {
      throw VisError.of('busy', 'runtime.upgrade_other_client', {}, 'Another client is connected')
    }
    const decision = admission.freezeIfIdle(activity)
    if (!decision.frozen) throw VisError.of('busy', 'runtime.upgrade_busy', { ...decision.busy }, 'Work is still running')
  }

  function inbox(): MethodResult<'work.inbox'> {
    const groups: MethodResult<'work.inbox'>['groups'] = []
    const counts: MethodResult<'work.inbox'>['counts'] = { unread: 0, unresolved: 0, bySpace: [] }
    for (const space of deps.spaces.list()) {
      const result = deps.spaces.get(space.spaceId)!.work.inbox(space.name)
      groups.push(...result.groups)
      counts.unread += result.counts.unread
      counts.unresolved += result.counts.unresolved
      counts.bySpace.push(...result.counts.bySpace)
    }
    counts.bySpace.sort((a, b) => a.spaceId.localeCompare(b.spaceId))
    return { groups, counts }
  }

  function seedWorkCards(host: SpaceHost) {
    if (!workCards.has(host.spaceId)) workCards.set(host.spaceId, {
      cursor: currentSeq(host.db),
      cards: new Map(host.work.list({}).items.map(item => [item.workItemId, { serialized: JSON.stringify(item), revision: item.revision }])),
    })
  }

  // Cards also include session activity and this activation's change count; these changes bypass WorkService state transitions.
  function flushWorkCards(host: SpaceHost, settle = false) {
    seedWorkCards(host)
    const previous = workCards.get(host.spaceId)!
    // What clients have: the last scan, then every card WorkService sent since. They cache by revision, so one that stood for
    // two different cards needs a new one.
    const sent = new Map(previous.cards)
    const reused = new Set<string>()
    let cursor = previous.cursor
    for (;;) {
      const batch = readEventsAfter(host.db, cursor)
      if (!batch.length) break
      for (const event of batch) {
        if (event.type === 'work.itemChanged') {
          const card = { serialized: JSON.stringify(event.payload), revision: (event.payload as { revision: number }).revision }
          const last = sent.get(event.entityId)
          if (last?.revision !== card.revision) reused.delete(event.entityId)
          else if (last.serialized !== card.serialized) reused.add(event.entityId)
          sent.set(event.entityId, card)
        }
        cursor = event.seq
      }
    }
    const cards = new Map<string, { serialized: string; revision: number }>()
    for (const item of host.work.list({}).items) {
      let serialized = JSON.stringify(item)
      const before = sent.get(item.workItemId)
      const changed = before?.serialized !== serialized || reused.has(item.workItemId)
      const old = before ? JSON.parse(before.serialized) as typeof item : undefined
      const activitySessions = old ? item.sessions.filter(session => {
        const previous = old.sessions.find(candidate => candidate.sessionId === session.sessionId)
        // New words can leave the time alone: two revisions in one millisecond, or a job with a later time
        return previous && (previous.doing !== session.doing || previous.lastActivityAt !== session.lastActivityAt
          || previous.lastMessage?.from !== session.lastMessage?.from || previous.lastMessage?.excerpt !== session.lastMessage?.excerpt)
      }) : []
      const stableFields = (card: typeof item) => ({ ...card, sessions: card.sessions.map(({ doing: _doing, lastActivityAt: _lastActivityAt, lastMessage: _lastMessage, ...session }) => session) })
      const doingOnly = old && changed && JSON.stringify(stableFields(old)) === JSON.stringify(stableFields(item))
      const at = now()
      if (!settle && doingOnly && activitySessions.some(session => at - (doingEmittedAt.get(session.sessionId) ?? 0) < 1000)) {
        // Retain the last pushed cards; polling delivers the final activity change during throttling.
        nextWorkCardAt = Math.min(nextWorkCardAt, Math.max(...activitySessions.map(session => (doingEmittedAt.get(session.sessionId) ?? 0) + 1000)))
        cards.set(item.workItemId, before!)
        continue
      }
      const bumpRevision = changed && before?.revision === item.revision
      if (changed) {
        host.db.transaction(tx => {
          if (bumpRevision) {
            item.revision++
            tx.update(s.workItems).set({ revision: item.revision }).where(eq(s.workItems.id, item.workItemId)).run()
          }
          appendEvent(tx, { type: 'work.itemChanged', entityType: 'work', entityId: item.workItemId, payload: item })
        })
        serialized = JSON.stringify(item)
        for (const session of activitySessions) doingEmittedAt.set(session.sessionId, at)
      }
      cards.set(item.workItemId, { serialized, revision: item.revision })
    }
    workCards.set(host.spaceId, { cursor: currentSeq(host.db), cards })
  }

  /** Sends what is still held back, by the pause between reads or by the activity limit. */
  function settleWorkCards(host: SpaceHost) {
    if (workCards.has(host.spaceId)) flushWorkCards(host, true)
    else seedWorkCards(host)
  }

  /**
   * RFC 0057 milestone trigger, checked whenever events moved: each open project with the option on may start one
   * Organize memory run when it is idle and its project has capacity with nobody queued ahead of it.
   */
  function autoOrganize() {
    for (const host of deps.spaces.opened()) {
      try {
        host.autoOrganize(() => {
          const slots = deps.spaces.workSlots.view()
          const mine = slots.bySpace.find(space => space.spaceId === host.spaceId)
          return !slots.queue.some(entry => entry.spaceId === host.spaceId) && (mine?.limit == null || mine.used < mine.limit)
        })
      } catch (error) {
        console.error('[gateway] Organize memory trigger failed', error instanceof Error ? error.message : 'unknown error')
      }
    }
  }

  /** Push persistent events after the subscription cursor to each UI connection. */
  function flushEvents(force = true) {
    if (closed) return
    forcePending ||= force
    const at = performance.now()
    // Interval ticks can land a fraction of a millisecond before the deadline; do not slip a whole poll period
    if (at + 1 < retryAt) return
    const previousDeadline = nextWorkCardAt
    try {
      flush(forcePending)
      forcePending = false
      retryAt = 0
      retryDelay = 0
      lastFailure = undefined
    } catch (error) {
      nextWorkCardAt = Math.min(nextWorkCardAt, previousDeadline)
      retryDelay = Math.min(retryDelay ? retryDelay * 2 : 100, 1000)
      retryAt = at + retryDelay
      let failure = 'Unreadable flush error'
      try {
        failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      } catch {
        // Error objects can have throwing property getters or string conversions.
      }
      if (lastFailure !== failure) {
        lastFailure = failure
        try {
          console.error('[gateway] Event flush failed', error)
        } catch {
          // A failing logger must not escape the timer or RPC completion.
        }
      }
    }
  }

  function flush(force: boolean) {
    const skillsSeq = deps.spaces.skillLibrary.sequence()
    for (const conn of conns) {
      if (conn.phase !== 'ready' || conn.caller !== 'ui' || conn.skillsSeq === skillsSeq) continue
      if (skillsSeq) conn.peer.send({ jsonrpc: '2.0', method: 'events.skillsChanged', params: { seq: skillsSeq } })
      conn.skillsSeq = skillsSeq
    }
    const habitsSeq = deps.spaces.workingHabits.sequence()
    for (const conn of conns) {
      if (conn.phase !== 'ready' || conn.caller !== 'ui' || conn.habitsSeq === habitsSeq) continue
      if (habitsSeq) conn.peer.send({ jsonrpc: '2.0', method: 'events.habitsChanged', params: { seq: habitsSeq } })
      conn.habitsSeq = habitsSeq
    }
    const { changed, snapshot } = pollChanged()
    // A failed forced flush also needs retrying when its inputs have not changed.
    if (!force && !changed && !retryDelay) return
    if (!admission.isFrozen()) {
      deps.spaces.workSlots.drain()
      autoOrganize()
    }
    const counts = inbox().counts
    const slots = deps.spaces.workSlots.view()
    slots.bySpace.sort((a, b) => a.spaceId.localeCompare(b.spaceId))
    const serializedInbox = JSON.stringify(counts)
    const serializedSlots = JSON.stringify(slots)
    for (const conn of conns) {
      if (conn.phase !== 'ready' || conn.caller !== 'ui') continue
      if (lastInbox !== undefined && lastInbox !== serializedInbox) conn.peer.send({ jsonrpc: '2.0', method: 'events.workInboxChanged', params: counts })
      if (lastSlots !== undefined && lastSlots !== serializedSlots) conn.peer.send({ jsonrpc: '2.0', method: 'events.workSlotsChanged', params: slots })
    }
    lastInbox = serializedInbox
    lastSlots = serializedSlots
    const opened = deps.spaces.opened()
    for (const host of opened) host.workDeletion.expire()
    // Every finished request forces a flush, and a page asks dozens of questions as it opens. Cards come from the database, so
    // only a write (this flush's own included), another day or a card held back above can change one. Reading all of them
    // again after each answer blocked a project with some fifty work items for seconds.
    cardsOwed ||= changed || opened.some(host => databaseVersion(host.db) !== snapshot.hosts.get(host))
    const cardsAt = performance.now()
    if (cardsOwed && cardsAt >= cardsReadyAt) {
      nextWorkCardAt = Infinity
      for (const host of opened) flushWorkCards(host)
      cardsOwed = false
      const took = performance.now() - cardsAt
      cardsReadyAt = took < CARDS_FELT_MS ? 0 : performance.now() + took * 4
    }
    for (const host of opened) pins.scan(host)
    const live = deps.spaces.liveIds?.() ?? new Set(deps.spaces.list().map(space => space.spaceId))
    for (const conn of conns) {
      const sub = conn.subscription
      if (!sub || conn.phase !== 'ready') continue
      if (!live.has(sub.spaceId)) continue
      const host = deps.spaces.get(sub.spaceId)
      if (!host) continue
      for (;;) {
        const batch = readEventsAfter(host.db, sub.cursor)
        if (batch.length === 0) break
        for (const e of batch) {
          conn.peer.send({ jsonrpc: '2.0', method: 'events.event', params: { seq: e.seq, type: e.type, entityType: e.entityType, entityId: e.entityId, payload: e.payload } })
          sub.cursor = e.seq
        }
      }
    }
    // Commit only after success, retaining the pre-flush versions so derived writes trigger another tick.
    lastPoll = snapshot
  }

  function spacesChanged() {
    // However a first real project came about, it ends the first run
    deps.onboarding?.reconcile()
    for (const conn of conns) {
      if (conn.phase === 'ready' && conn.caller === 'ui') conn.peer.send({ jsonrpc: '2.0', method: 'events.spacesChanged', params: {} })
    }
  }
  function seriesChanged(...seriesIds: (string | undefined)[]) {
    for (const seriesId of new Set(seriesIds.filter((id): id is string => !!id))) {
      for (const conn of conns) {
        if (conn.phase === 'ready' && conn.caller === 'ui') conn.peer.send({ jsonrpc: '2.0', method: 'events.seriesChanged', params: { seriesId } })
      }
    }
  }
  // Episodes of the series a project belongs to refresh on its changes; a deleted series has nobody left to tell.
  function seriesOf(spaceId: string) {
    try { return deps.spaces.series.membership(spaceId)?.seriesId } catch { return undefined }
  }

  async function dispatch(conn: ConnState, method: string, params: unknown): Promise<unknown> {
    if (conn.phase === 'hello') {
      if (method !== 'runtime.hello') throw VisError.of('forbidden', 'runtime.handshake_required', {}, 'The first request must be runtime.hello')
      return hello(conn, params)
    }
    recordAgentActivity(conn)
    if (method === 'runtime.hello') throw VisError.of('busy', 'runtime.handshake_completed', {}, 'Handshake already completed')
    if (!isMethodName(method)) throw Object.assign(new Error(`Unknown method ${method}`), { rpcCode: METHOD_NOT_FOUND })
    const caller = conn.caller!
    const spec = METHODS[method]
    if (!(spec.callers as readonly Caller[]).includes(caller)) throw VisError.of('forbidden', 'runtime.caller_forbidden', { method, caller }, `${method} cannot be called by ${caller}`)
    if (!plugins && method.startsWith('plugins.')) throw VisError.of('unavailable', 'plugins.unavailable', {}, 'Plugins are unavailable in this runtime')
    if (conn.shutdownOnly && method !== 'runtime.shutdown') throw VisError.of('unavailable', 'runtime.protocol_incompatible', {}, 'Incompatible protocol version; only shutting down the current studiod is allowed')
    // RFC 0059 admission, fail closed: a method not admitted in this kind of space never reaches its handler
    const scope = methodScope(method)
    if (scope.kind === 'space') {
      const kind = hostKindOf(conn, params)
      if (kind && !scope.spaceKinds.includes(kind)) throw VisError.of('forbidden', 'writing.space_kind_refused', { method, kind }, `${method} is not available in a ${kind}`)
    }
    if (caller === 'agent') {
      if (['work.', 'canvas.', 'media.', 'timeline.', 'entity.', 'memory.', 'history.', 'habit.', 'writing.', 'session.'].some(prefix => method.startsWith(prefix)) && params && typeof params === 'object' && 'spaceId' in params) {
        throw VisError.of('forbidden', 'runtime.agent_project_forbidden', {}, 'Agents cannot specify other projects')
      }
      if (method === 'work.list' && params && typeof params === 'object' && 'scope' in params && params.scope === 'all') {
        throw VisError.of('forbidden', 'runtime.agent_all_projects_forbidden', {}, 'Agents cannot read all projects')
      }
      agentSession(conn)
    }

    if (method === 'canvas.organize.propose' && params && typeof params === 'object' && 'mode' in params && params.mode === 'pipeline') {
      throw VisError.of('invalid_params', 'canvas.organize_mode_unsupported', {}, 'Pipeline layout cannot be proposed')
    }
    const parsed = spec.params.safeParse(params ?? {})
    if (!parsed.success) {
      const detail = method === 'providers.setKey' || method === 'providers.clearKey' || method === 'hosting.setSecret' ? 'Invalid key parameters'
        : method === 'proxy.update' || method === 'proxy.setSecret' ? 'Invalid proxy parameters' : describeIssues(parsed.error.issues)
      const ops = method === 'canvas.apply' && params && typeof params === 'object' && 'ops' in params && Array.isArray(params.ops) ? params.ops : []
      const topics = new Set<'script' | 'timeline'>()
      for (const issue of parsed.error.issues) {
        if (issue.path[0] !== 'ops' || typeof issue.path[1] !== 'number') continue
        const op = ops[issue.path[1]]
        if (!op || typeof op !== 'object' || !('op' in op)) continue
        if (op.op === 'script.replace' || op.op === 'script.patch') topics.add('script')
        if (op.op === 'timeline.set' || op.op === 'timeline.patch') topics.add('timeline')
      }
      const message = topics.size ? `${detail}. ${[...topics].map(topic => `See guide "${topic}".`).join(' ')}` : detail
      // The one cross-field rule of timeline.inspect has its own reason, so the UI and the agent can say what to fix.
      const sourceIssue = (method === 'timeline.inspect' || method === 'timeline.reviewImages') && parsed.error.issues.find(issue => issue.code === 'custom' && issue.message.startsWith(`${method === 'timeline.inspect' ? 'timeline.inspect_source' : 'timeline.review_images_source'}:`))
      if (sourceIssue) {
        const reason = method === 'timeline.inspect' ? 'timeline.inspect_source' : 'timeline.review_images_source'
        throw VisError.of('invalid_params', reason, {}, sourceIssue.message.slice(reason.length + 2))
      }
      throw VisError.of('invalid_params', 'runtime.invalid_params', { detail }, message)
    }
    const p = parsed.data as never
    if (!SAMPLE_ADMITTED.has(method) && namesSample(parsed.data)) assertSampleAdmits(method)
    // The project a call without a name runs against can be the sample too
    const hostFor = (conn: ConnState, requestedSpaceId?: string) => {
      const host = openHost(conn, requestedSpaceId)
      if (isSample(host.spaceId)) assertSampleAdmits(method)
      return host
    }
    if (isTransferMethod(method)) {
      if (!deps.transfers) throw VisError.of('unavailable', 'cloud.unavailable', {}, 'Cloud transfer service is unavailable')
      const result = await deps.transfers.call(method, p)
      if (method === 'cloud.downloadImport' || method === 'cloud.transferTrashSource') spacesChanged()
      return result
    }
    if (isCloudMethod(method)) {
      if (!deps.cloud) {
        if (method === 'cloud.status') return { configured: false, signedIn: false }
        throw VisError.of('unavailable', 'cloud.unavailable', {}, 'The cloud connection is unavailable')
      }
      return deps.cloud.call(method, p)
    }
    if (method === 'agents.list') {
      const agents = deps.spaces.agents?.() ?? []
      deps.telemetry?.noteAgents(agents)
      return { agents }
    }
    const agentParams = parsed.data as { agentKind?: string; chat?: { agentKind: string } }
    const requestedKind = agentParams.agentKind ?? agentParams.chat?.agentKind
    if (requestedKind && method !== 'work.move') deps.spaces.assertAgent?.(requestedKind)
    const requestedSpaceId = (parsed.data as { spaceId?: string }).spaceId
    if (requestedSpaceId && !method.startsWith('space.')) {
      if (!deps.spaces.get(requestedSpaceId)) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
    }

    if (method === 'providers.list' || method === 'providers.update' || method === 'providers.setKey' || method === 'providers.clearKey' || method === 'providers.test') {
      if (!deps.providers) throw VisError.of('unavailable', 'provider.config_unavailable', {}, 'Generation provider configuration is unavailable')
      if (method === 'providers.list') {
        const catalog = await deps.providers.list(p as MethodParams<'providers.list'>)
        deps.telemetry?.noteSetup({ vendor_provider: catalog.providers.some(entry => !isBuiltinProviderType(entry.type) && entry.available && (entry.hasKey || !entry.needsKey)) ? 'yes' : 'no' })
        return catalog
      }
      if (method === 'providers.test') return deps.providers.test((p as MethodParams<'providers.test'>).providerId)
      let result: unknown
      if (method === 'providers.update') {
        const { config, includeNotices, includeNoticeGuidance } = p as MethodParams<'providers.update'>
        result = await deps.providers.update(config, { includeNotices, includeNoticeGuidance })
      }
      else {
        // Key writes bypass the database; even underlying exceptions must not reach general error logs.
        try {
          const key = p as MethodParams<'providers.setKey'>
          result = method === 'providers.setKey'
            ? await deps.providers.setKey(key.providerId, key.apiKey, key.expected)
            : await deps.providers.clearKey(key.providerId, key.expected)
        } catch (error) {
          // Nothing was written, and the message is ours: the window has to load the latest services first.
          if (error instanceof VisError && error.details?.reason === 'provider.changed') throw error
          throw VisError.of('unavailable', 'provider.key_operation_failed', {}, 'Key operation failed: check provider configuration and the system keychain (macOS only)')
        }
      }
      for (const peer of conns) {
        if (peer.phase === 'ready' && peer.caller === 'ui') peer.peer.send({ jsonrpc: '2.0', method: 'events.providersChanged', params: {} })
      }
      return result
    }

    if (method === 'hosting.get' || method === 'hosting.update' || method === 'hosting.setSecret' || method === 'hosting.clearSecret' || method === 'hosting.test') {
      if (!deps.hosting) throw VisError.of('unavailable', 'hosting.not_configured', {}, 'Media hosting is not configured')
      if (method === 'hosting.get') return deps.hosting.get()
      if (method === 'hosting.test') return deps.hosting.test()
      // A failed mutation may have changed one store, so reconciliation must reach adapters and every settings window.
      try {
        if (method === 'hosting.update') return await deps.hosting.update((p as MethodParams<'hosting.update'>).config)
        if (method === 'hosting.setSecret') return await deps.hosting.setSecret((p as MethodParams<'hosting.setSecret'>).secret)
        return await deps.hosting.clearSecret()
      } catch (error) {
        // No credential or transport exception may reach gateway logs, including errors from refresh callbacks.
        if (error instanceof VisError && error.details?.reason === 'hosting.not_configured') throw VisError.of('unavailable', 'hosting.not_configured', {}, 'Media hosting is not configured')
        throw VisError.of('unavailable', 'hosting.store_failed', {}, 'Media hosting settings operation failed')
      }
      finally {
        try { deps.providers?.refreshHosting() }
        catch { try { console.error('[gateway] Media hosting refresh failed') } catch { /* Logging cannot replace a mutation result. */ } }
        finally {
          for (const peer of conns) {
            if (peer.phase === 'ready' && peer.caller === 'ui') peer.peer.send({ jsonrpc: '2.0', method: 'events.providersChanged', params: {} })
          }
        }
      }
    }

    if (method === 'proxy.get' || method === 'proxy.update' || method === 'proxy.setSecret' || method === 'proxy.clearSecret') {
      if (!deps.proxy) throw VisError.of('unavailable', 'proxy.unavailable', {}, 'Proxy settings are unavailable')
      if (method === 'proxy.get') return deps.proxy.get()
      try {
        if (method === 'proxy.update') return await deps.proxy.update(p as MethodParams<'proxy.update'>)
        if (method === 'proxy.setSecret') return await deps.proxy.setSecret(p as MethodParams<'proxy.setSecret'>)
        return await deps.proxy.clearSecret(p as MethodParams<'proxy.clearSecret'>)
      } catch (error) {
        // Parameters can carry proxy credentials; only known, fixed-text errors leave this branch.
        if (error instanceof VisError && ['provider.not_found', 'proxy.url_invalid', 'proxy.not_configured', 'proxy.origin_changed', 'provider.changed', 'proxy.store_failed'].includes(String(error.details?.reason))) throw error
        throw VisError.of('unavailable', 'proxy.store_failed', {}, 'Proxy settings operation failed')
      } finally {
        for (const peer of conns) {
          if (peer.phase === 'ready' && peer.caller === 'ui') peer.peer.send({ jsonrpc: '2.0', method: 'events.providersChanged', params: {} })
        }
      }
    }

    // Checked before opening a project so the answer is the same with or without a subscription.
    if (isCollaborationMethod(method)) throw VisError.of('unavailable', 'collaboration.unavailable', { method }, 'Collaboration is not available in a local project')
    switch (method) {
      case 'events.subscribe': return deps.telemetry && !isSample((p as MethodParams<'events.subscribe'>).spaceId) ? deps.telemetry.projectOpen(conn.client, (p as MethodParams<'events.subscribe'>).spaceId, () => subscribe(conn, p)) : subscribe(conn, p)
      case 'space.list': return { spaces: deps.spaces.list(), projectsDir: deps.spaces.projectsDir }
      case 'space.create': {
        const result = deps.spaces.create(p)
        spacesChanged()
        if (result.series) seriesChanged(result.series.seriesId)
        return result
      }
      case 'series.list': return deps.spaces.series.list()
      case 'writing.createWork': {
        try { return createWork(deps.appDb, deps.spaces, p) }
        finally { spacesChanged() }
      }
      case 'writing.seriesPreview': return previewSeries(deps.spaces, p)
      case 'writing.backupRestore': {
        try { return await needData(backups).backupRestore(p) }
        finally { spacesChanged() }
      }
      case 'writing.attach': return pins.attach(p)
      case 'writing.detach': return pins.detach(p)
      case 'writing.adaptTargets': return pins.adaptTargets(p)
      case 'series.create': {
        const result = deps.spaces.series.create(p)
        seriesChanged(result.seriesId)
        return result
      }
      case 'series.rename': {
        const result = deps.spaces.series.rename(p)
        seriesChanged(result.seriesId)
        spacesChanged()
        return result
      }
      case 'series.delete': {
        try { return deps.spaces.series.delete(p) }
        finally { seriesChanged((p as MethodParams<'series.delete'>).seriesId); spacesChanged() }
      }
      case 'series.mediaGet': {
        const params = p as MethodParams<'series.mediaGet'>
        deps.spaces.series.require(params.seriesId)
        return deps.spaces.series.libraries.mediaGet(params.seriesId, params.refId)
      }
      case 'space.setSeries': {
        const spaceId = (p as MethodParams<'space.setSeries'>).spaceId
        const before = seriesOf(spaceId)
        try { return deps.spaces.series.setSeries(p) }
        finally { seriesChanged(before, seriesOf(spaceId)); spacesChanged() }
      }
      // RFC 0054: UI-only (see methods.ts); Agents never reach these cases.
      case 'space.exportPreview':
      case 'space.exportPackage': {
        const params = p as MethodParams<'space.exportPackage'>
        deps.spaces.assertProjectSpace(params.spaceId)
        const project = deps.spaces.list().find(space => space.spaceId === params.spaceId)
        const host = project ? deps.spaces.get(params.spaceId) : undefined
        if (!project || !host) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
        if (method === 'space.exportPreview') return scanProjectForExport(host.db, { projectName: project.name, series: !!project.series })
        return exportProjectPackage({ db: host.db, blobPath: hash => host.assets.blobPath(hash), projectName: project.name, targetDir: params.targetDir, includeHistory: params.includeHistory, productVersion: deps.studiodVersion, now })
      }
      case 'space.importPackage': {
        const result = await deps.spaces.importPackage(p)
        // Packages carry copies but never attachments: index the copies, grant nothing
        pins.imported(result.spaceId)
        spacesChanged()
        return result
      }
      case 'space.deletePlan': return deps.spaces.deletePlan(p)
      case 'space.listDeleted': return deps.spaces.listDeleted(p)
      case 'space.diskUsage': return deps.spaces.diskUsage(p)
      case 'space.delete':
      case 'space.restore':
      case 'space.purge': {
        const spaceId = (p as { spaceId: string }).spaceId
        const before = seriesOf(spaceId)
        try {
          if (method === 'space.delete') return await deps.spaces.delete(p)
          if (method === 'space.restore') return await (deps.telemetry ? deps.telemetry.projectRestore(conn.client, replayed => deps.spaces.restore(p, replayed)) : deps.spaces.restore(p))
          return await deps.spaces.purge(p)
        }
        finally { spacesChanged(); seriesChanged(before, seriesOf(spaceId)) }
      }
      case 'fs.pickDirectory': return directoryPicker.pick(p, conn.lifetime.signal)
      case 'fs.validateDirectory': return validateDirectory((p as MethodParams<'fs.validateDirectory'>).path)
      case 'fs.listSkills': {
        const params = p as MethodParams<'fs.listSkills'>
        const host = params.spaceId ? deps.spaces.get(params.spaceId) : hostFor(conn)
        if (!host) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
        return { skills: deps.spaces.skillLibrary.effective(host.rootPath) }
      }
      case 'fs.reveal': {
        const params = p as MethodParams<'fs.reveal'>
        const host = params.spaceId ? deps.spaces.get(params.spaceId) : hostFor(conn)
        if (!host) throw VisError.of('not_found', 'space.not_found', {}, 'Project does not exist')
        if (params.mediaTaskId) {
          // RFC 0058 1.4: only the folder a succeeded editable export of this project recorded, opened inside
          const task = await host.mediaTasks.get({ taskId: params.mediaTaskId })
          if (task.operation !== 'timeline.exportInterchange') throw VisError.of('not_found', 'media.task_not_found', {}, 'Local media task does not exist')
          if (task.status !== 'succeeded' || !task.interchange) throw VisError.of('invalid_params', 'interchange.not_finished', {}, 'The editable export has not finished')
          const bundleDir = task.interchange.bundleDir
          if (!statSync(bundleDir, { throwIfNoEntry: false })?.isDirectory()) throw VisError.of('not_found', 'interchange.folder_missing', {}, 'The export folder no longer exists')
          return reveal(bundleDir, { open: true })
        }
        const path = params.workItemId ? host.work.get({ workItemId: params.workItemId }).item.workDir : params.sessionId ? host.workDir(params.sessionId) : join(host.rootPath, params.skills ? 'skills' : 'assets')
        if (params.workItemId && !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw VisError.of('not_found', 'work.directory_not_found', {}, 'Working directory does not exist')
        return reveal(path)
      }
      case 'generation.usage': return deps.usage?.() ?? hostFor(conn).generation.usage()
      case 'runtime.activity': return activity()
      case 'work.inbox': return inbox()
      case 'work.slots': return deps.spaces.workSlots.view()
      case 'work.setSlotLimit': return deps.spaces.workSlots.setLimit(p)
      case 'runtime.shutdown': {
        const { reason } = p as MethodParams<'runtime.shutdown'>
        if (reason === 'upgrade') freezeForUpgrade(conn)
        // Send the response before shutting down.
        setImmediate(() => deps.onShutdown(reason))
        return { accepted: true }
      }
      case 'skill.proposeDraft': {
        const host = hostFor(conn)
        workActor({ conn, caller, host })
        return deps.spaces.skillLibrary.propose(p, host.spaceId, conn.agent!.sessionId)
      }
      case 'skill.draftState': return deps.spaces.skillLibrary.draftState((p as MethodParams<'skill.draftState'>).draftId)
      // RFC 0057 Phase 3: Working habits. An Agent drafts only from an active turn in a linked, live session, as skill
      // drafts do; every effective write is a UI caller's (enforced by callers before this switch)
      case 'habit.proposeDraft': {
        const host = hostFor(conn)
        workActor({ conn, caller, host })
        return deps.spaces.workingHabits.propose(p as MethodParams<'habit.proposeDraft'>, host.spaceId, conn.agent!.sessionId)
      }
      case 'habit.list': return deps.spaces.workingHabits.list(p as MethodParams<'habit.list'>)
      case 'habit.create': return deps.spaces.workingHabits.create(p as MethodParams<'habit.create'>)
      case 'habit.update': return deps.spaces.workingHabits.update(p as MethodParams<'habit.update'>)
      case 'habit.delete': return deps.spaces.workingHabits.delete(p as MethodParams<'habit.delete'>)
      case 'habit.discardDraft': return deps.spaces.workingHabits.discardDraft(p as MethodParams<'habit.discardDraft'>)
      case 'habit.draftState': return deps.spaces.workingHabits.draftState(p as MethodParams<'habit.draftState'>)
      case 'skill.setAutoAdd': return deps.spaces.skillLibrary.setAutoAdd(p)
      case 'skill.setGlobal': return deps.spaces.skillLibrary.setGlobal(p)
      case 'skill.libraryDelete': return deps.spaces.skillLibrary.delete(p)
      case 'skill.export': return deps.spaces.skillLibrary.export((p as MethodParams<'skill.export'>).skillId)
      case 'skill.importDrafts': return deps.spaces.skillLibrary.importDrafts(p)
      case 'skill.copyUpdate': case 'skill.copyReset': case 'skill.copyPublish': {
        const params = p as MethodParams<'skill.copyPublish'>
        const rootPath = hostFor(conn, params.spaceId).rootPath
        if (method === 'skill.copyUpdate') return deps.spaces.skillLibrary.update(params, rootPath)
        if (method === 'skill.copyReset') return deps.spaces.skillLibrary.reset(params, rootPath)
        return deps.spaces.skillLibrary.publish(params, rootPath)
      }
      case 'skill.libraryList': return { ...deps.spaces.skillLibrary.list(), references: deps.spaces.skillLibrary.references() }
      case 'skill.installReference': return deps.spaces.skillLibrary.installReference(p as MethodParams<'skill.installReference'>)
      case 'skill.libraryGet': return deps.spaces.skillLibrary.get((p as MethodParams<'skill.libraryGet'>).skillId)
      case 'skill.librarySave': return deps.spaces.skillLibrary.save(p)
      case 'skill.discardDraft': return deps.spaces.skillLibrary.discard(p)
      case 'skill.use': {
        const params = p as MethodParams<'skill.use'>
        return deps.spaces.skillLibrary.use(params, hostFor(conn, params.spaceId).rootPath)
      }
      case 'skill.discard': {
        const { stagingId } = p as MethodParams<'skill.discard'>
        for (const host of deps.spaces.opened()) host.skills.discard(stagingId)
        return { ok: true }
      }
      case 'skill.list': case 'skill.stage': case 'skill.import': case 'skill.remove': {
        const host = hostFor(conn, (p as { spaceId?: string }).spaceId)
        if (method === 'skill.list') return deps.spaces.skillLibrary.listProject(host.rootPath)
        if (method === 'skill.import') return host.skills.import(p as MethodParams<'skill.import'>)
        if (method === 'skill.remove') return host.skills.remove(p as MethodParams<'skill.remove'>, deps.spaces.skillLibrary.listProject(host.rootPath))
        const params = p as MethodParams<'skill.stage'>
        const source = params.fromSpaceId ? deps.spaces.get(params.fromSpaceId) : undefined
        if (params.fromSpaceId && !source) throw VisError.of('not_found', 'space.source_not_found', {}, 'Source project does not exist')
        return host.skills.stage(params, source?.rootPath)
      }
      case 'plugins.list': return plugins!.list()
      case 'plugins.rescan': return plugins!.rescan(p)
      case 'plugins.previewImport': return plugins!.previewImport(p)
      case 'plugins.commitImport': return plugins!.commitImport(p)
      case 'plugins.setConfig': return plugins!.setConfig(p)
      case 'plugins.setActive': return plugins!.setActive(p)
      case 'plugins.remove': return plugins!.remove(p)
      case 'preferences.get': {
        const value = deps.appDb.select().from(appSchema.settings).where(eq(appSchema.settings.key, 'ui.locale')).get()?.value
        return { locale: value === 'zh-CN' || value === 'en' ? value : null, ...(plugins ? { plugins: { available: true } } : {}), ...(deps.telemetry?.available ? { telemetry: consentView(readConsent(deps.appDb)) } : {}) }
      }
      case 'preferences.set': {
        const { locale, telemetry } = p as MethodParams<'preferences.set'>
        const consent = deps.appDb.transaction(tx => {
          if (locale === null) tx.delete(appSchema.settings).where(eq(appSchema.settings.key, 'ui.locale')).run()
          else tx.insert(appSchema.settings).values({ key: 'ui.locale', value: locale })
            .onConflictDoUpdate({ target: appSchema.settings.key, set: { value: locale } }).run()
          return telemetry && writeConsent(tx, telemetry)
        }, { behavior: 'immediate' })
        // RFC 0063 order: the choice is durable first, then the request is aborted and the local rows are deleted
        if (consent) deps.telemetry?.consentChanged(consent)
        return { locale, ...(consent ? { telemetry: consentView(consent) } : {}) }
      }
      case 'onboarding.get':
      case 'onboarding.readiness':
      case 'onboarding.openSample':
      case 'onboarding.advance':
      case 'onboarding.finish':
      case 'onboarding.removeSample': {
        const { onboarding } = deps
        if (!onboarding) throw VisError.of('unavailable', 'onboarding.unavailable', {}, 'Onboarding is not available in this runtime')
        if (method === 'onboarding.get') { conn.window = true; return onboarding.get() }
        if (method === 'onboarding.readiness') return onboarding.readiness()
        if (method === 'onboarding.openSample') return onboarding.openSample(p)
        if (method === 'onboarding.advance') return onboarding.advance(p)
        if (method === 'onboarding.finish') return onboarding.finish(p)
        const followers = () => [...conns].filter(peer => peer.subscription && isSample(peer.subscription.spaceId))
        const { forceDetachPeers } = p as MethodParams<'onboarding.removeSample'>
        return onboarding.removeSample(p, {
          confirm() {
            const others = followers().filter(peer => peer !== conn && peer.window).length
            if (others && !forceDetachPeers) throw VisError.of('busy', 'sample.open_elsewhere', { count: others }, 'Another window shows the sample')
          },
          detach() { for (const peer of followers()) delete peer.subscription },
        })
      }
      case 'telemetry.record': {
        deps.telemetry?.record(conn.client, p as MethodParams<'telemetry.record'>)
        return { accepted: true }
      }
      case 'telemetry.status': return deps.telemetry?.status() ?? { available: false, state: 'off', queued: 0, rows: [] }
      default: {
        if (method === 'work.list' && (p as MethodParams<'work.list'>).scope === 'all') {
          return { items: deps.spaces.list().flatMap(space => {
            const host = deps.spaces.get(space.spaceId)!
            settleWorkCards(host)
            return host.work.list(p).items.map(item => ({ ...item, spaceName: space.name }))
          }) }
        }
  // RFC 0059 implementation detail.
        const crossProject = method.startsWith('work.') || method === 'entity.list' || method === 'writing.pinChapter' || method === 'writing.sourceStatus' || method === 'writing.chapterRead' || method === 'session.sendMessage'
        const host = hostFor(conn, caller === 'ui' && crossProject ? (p as { spaceId?: string }).spaceId : undefined)
        seedWorkCards(host)
        // Copies created or deleted by any path are reindexed, and chapter changes announced, before the reply
        const run = () => (handlers[method] as Handler<typeof method>)(p, { conn, caller, host })
        try {
          // RFC 0063: jobs and exports this call starts belong to the surface that asked
          const result = await (deps.telemetry && conn.client ? deps.telemetry.from(conn.client, run) : run())
          return caller === 'agent' && method.startsWith('work.') ? withoutLastMessages(result) : result
        }
        catch (error) {
          if (caller === 'agent') host.handOver.refused(conn.agent!.sessionId, method, error)
          throw error
        }
        finally { try { pins.scan(host) } catch (error) { console.error('[gateway] Pin index scan failed', error instanceof Error ? error.message : 'unknown error') } }
      }
    }
  }

  function receive(conn: ConnState, line: string) {
    if (conn.phase === 'closed' || line.trim() === '') return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      respond(conn, null, { error: { code: PARSE_ERROR, message: 'Cannot parse JSON' } })
      return
    }
    const m = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }
    const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null
    if (typeof m !== 'object' || m === null || m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
      respond(conn, id, { error: { code: INVALID_REQUEST, message: 'Invalid JSON-RPC 2.0 request' } })
      return
    }
    // No client notifications require handling.
    if (id === null) return

    // Check at actual dispatch: requests following the handshake in the same chunk must not be treated as handshakes.
    let wasHello = false
    Promise.resolve()
      .then(() => {
        wasHello = conn.phase === 'hello'
        const run = () => dispatch(conn, m.method as string, m.params)
        // These two would count themselves, and an idle daemon could then never agree to stop. Nothing else is exempt.
        if (m.method === 'runtime.activity' || m.method === 'runtime.shutdown') {
          admission.assertOpen()
          return run()
        }
        return admission.run(run)
      })
      .then(
        result => respond(conn, id, { result }),
        error => {
          const rpcCode = (error as { rpcCode?: number }).rpcCode
          respond(conn, id, { error: rpcCode ? { code: rpcCode, message: (error as Error).message } : errorOf(error) })
          // Disconnect on handshake failure.
          if (wasHello) close(conn)
        },
      )
      .finally(flushEvents)
      // respond() can throw on a torn-down peer; never let the completion chain become an unhandled rejection
      .catch(error => console.error('[gateway] request completion failed', error))
  }

  const timer = setInterval(() => flushEvents(false), deps.eventPollMs ?? 100)
  timer.unref()
  const unsubscribeOnboarding = deps.onboarding?.subscribe(revision => {
    for (const conn of conns) {
      if (conn.phase === 'ready' && conn.caller === 'ui') conn.peer.send({ jsonrpc: '2.0', method: 'events.onboardingChanged', params: { revision } })
    }
  })
  const unsubscribeCloud = deps.cloud?.subscribe(method => {
    for (const conn of conns) {
      if (conn.phase === 'ready' && conn.caller === 'ui') {
        try { conn.peer.send({ jsonrpc: '2.0', method, params: {} }) } catch { /* Peer disconnected. */ }
      }
    }
  })

  return {
    accept(peer) {
      const conn: ConnState = { peer, phase: 'hello', lifetime: new AbortController() }
      conns.add(conn)
      connectionRevision++
      return { receive: line => receive(conn, line), closed: () => close(conn) }
    },
    activity,
    uiConnections: () => [...conns].filter(c => c.phase === 'ready' && c.caller === 'ui').length,
    publishPluginsChanged(revision) {
      for (const conn of conns) {
        if (conn.phase === 'ready' && conn.caller === 'ui') conn.peer.send({ jsonrpc: '2.0', method: 'events.pluginsChanged', params: { revision } })
      }
    },
    publishTransient(spaceId, event) {
      // Only validated numbers and identifiers can enter the speed channel.
      if ('live' in event && !TurnSpeed.safeParse(event).success) return
      const method = 'taskId' in event ? 'events.mediaProgress' : 'live' in event ? 'events.turnSpeed' : 'events.transient'
      for (const conn of conns) {
        if (conn.phase === 'ready' && conn.caller === 'ui' && conn.subscription?.spaceId === spaceId) {
          conn.peer.send({ jsonrpc: '2.0', method, params: event })
        }
      }
    },
    async close() {
      if (!closed) for (const host of deps.spaces.opened()) {
        // The next start takes the cards as they are then, so a client that goes on from its cursor would never hear of these
        try { settleWorkCards(host) } catch (error) { console.error('[gateway] Could not send the last card changes', error) }
      }
      closed = true
      unsubscribeCloud?.()
      unsubscribeOnboarding?.()
      clearInterval(timer)
      for (const conn of [...conns]) close(conn)
      exportRegistry?.close()
      stopPurgeHook?.()
      await backups?.close()
      return directoryPicker.waitForIdle()
    },
  }
}

function describeIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues.map(i => `${i.path.length ? i.path.map(String).join('.') : '(parameters)'}: ${i.message}`).join('; ')
}
