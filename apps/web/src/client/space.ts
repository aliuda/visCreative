import { describeError, messagesFor, type Locale } from '@vis/ui-kit'
import { shellMessages } from './messages'
import type { ProviderCatalog } from '@vis/canvas-ui'
import { CloudKey, parseCloudCanvasWebSocketUrl, PROTOCOL_VERSION, runtime } from '@vis/protocol'
import type { CommentChanged, MethodName, MethodParams, MethodResult, People, JobView, PresenceChanged, MediaTaskProgress, MediaTaskView, NodeView, SessionSummary, SlotVersionView, SpaceEvent, SpaceKind, SpaceSeries, TranscriptItem, TransientEvent, WorkInboxCounts, WorkItemView, WorkSlotsView } from '@vis/protocol'
import { transcriptGenerationJobIds } from '@vis/workbench-ui'
import { useSyncExternalStore } from 'react'
import { type ConnectionStatus, connectRpc, RpcError, type RpcClient } from './rpc'
import { applyEvent, applyMediaProgress, cacheBody, dismissJobs, dismissMediaTask, recordMediaTask, emptyState, fromSnapshot, normalizeSession, workGap, type SpaceState } from './store'
import { appendDelta, emptyTranscripts, mergePage, setMessageState, type TranscriptState, upsertItem } from './transcripts'
import { migrateGenerationSettings } from './generationSettings'
import { effectiveOf, parseHostChanged, type EffectiveCapabilities, type HostInfo } from './collaboration'
import { createCollaborationStore, type CollaborationStore } from './collab-store'
import { createProviderCatalogClient, type ProviderCatalogClient } from './provider-catalog'
import { applyWorkEvent, emptyWork, fromWorkSnapshot, removeWorkItems, setWorkInboxCounts, setWorkSlots, upsertWorkItem, type WorkState } from './work'

export type SpaceError = { kind: 'empty' } | { kind: 'history' | 'request'; error: unknown }

export function describeSpaceError(error: SpaceError, locale: Locale): string {
  const m = messagesFor(shellMessages, locale)
  if (error.kind === 'empty') return m.noProjects
  const detail = describeError(error.error, locale)
  return error.kind === 'history' ? m.historyFailed(detail) : detail
}

export type SpaceView = {
  agents?: import('@vis/protocol').AgentView[]
  projects: ProjectSummary[]
  projectsDir: string
  providers: ProviderCatalog | null
  status: ConnectionStatus
  /** RFC 0053: userId -> person from a collaboration host's handshake; absent for local projects */
  people?: People | undefined
  /** RFC 0053: true only when the host announced capabilities.collaboration; local studiod never does */
  collaboration?: boolean
  /** RFC 0053: the connected person, from a collaboration host */
  userId?: string | undefined
  /** RFC 0055: why a cloud canvas connection ended; it never reconnects on its own */
  cloudEnded?: CloudCanvasEnd | undefined
  /** W4 §5.9: the hosted role and flags from runtime.hello, replaced by runtime.hostChanged; absent on older hosts */
  cloudCapabilities?: EffectiveCapabilities | undefined
  /** W4 §6.4: the product commit the cloud host runs, for the browser child's reload check */
  productCommit?: string | undefined
  space: ProjectSummary | null
  /** RFC 0064: the first-run guide and the starter sample; absent until read, and on hosts without one */
  onboarding?: MethodResult<'onboarding.get'>
  /** True after receiving the first snapshot */
  ready: boolean
  error: SpaceError | null
  state: SpaceState
  talk: TranscriptState
  work: WorkState
}

/** kind is absent only on a cloud project, which is always a canvas project */
export type ProjectSummary = { spaceId: string; name: string; rootPath: string; series?: SpaceSeries; kind?: SpaceKind }

/**
 * RFC 0055: one cloud project opened with a one-time UI ticket. The ticket travels only inside runtime.hello, never in
 * the WebSocket URL, and a dropped connection is not retried with it.
 */
export type CloudCanvasTarget = { webSocketUrl: string; ticket: string; expiresAt: number; project: ProjectSummary }
/**
 * access_ended: membership or role refused (stop); expired: the ticket ran out before use; signed_out: the cloud account
 * went away while the project was open (the app ends it); disconnected: anything else
 */
export type CloudCanvasEnd = 'access_ended' | 'expired' | 'signed_out' | 'disconnected'
export type CloudPreviewVariant = 'poster' | 'thumbnail' | 'filmstrip'

const ACCESS_ENDED = new Set(['cloud.access_ended', 'cloud.role_forbidden'])
const ACCESS_ENDED_CLOSE = 4003
const MEDIA_KEY = /^[A-Za-z0-9_-]{1,512}$/

/** The socket and media base for a cloud canvas; wss, or ws only on exact loopback (parseCloudCanvasWebSocketUrl). */
export function cloudCanvasEndpoint(webSocketUrl: string): { socket: string; media: string } | undefined {
  const socket = parseCloudCanvasWebSocketUrl(webSocketUrl)
  if (!socket) return undefined
  const url = new URL(socket)
  // Media is served by the same host over HTTP(S): <base>/v1/canvas/projects/{projectId}/assets/{assetVersionId}/media?k=<connection media key>
  const base = url.pathname.slice(0, -'/v1/canvas/ws'.length)
  return { socket, media: `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}${base}/v1/canvas/projects` }
}

function endReason(error: unknown): CloudCanvasEnd {
  const reason = error instanceof RpcError && error.data && typeof error.data === 'object' && 'reason' in error.data ? (error.data as { reason?: unknown }).reason : undefined
  return typeof reason === 'string' && ACCESS_ENDED.has(reason) ? 'access_ended' : 'disconnected'
}

type OnboardingCall = Extract<MethodName, `onboarding.${string}`>

/** RFC 0064: the open project is the starter sample, which is in no list of projects. */
export const isSampleOpen = (view: Pick<SpaceView, 'space' | 'onboarding'>) => !!view.space && view.onboarding?.state.sampleSpaceId === view.space.spaceId

export type SpaceConnection = {
  rpc: RpcClient
  /** Provider catalog reads and saves; it negotiates known-model notices with the daemon once per socket */
  providerCatalog: ProviderCatalogClient
  token: string
  getView(): SpaceView
  subscribe(listener: () => void): () => void
  /** Persistent project events, after sequence deduplication. */
  onEvent?(listener: (event: SpaceEvent) => void): () => void
  /** RFC 0067: each measured speed as it arrived, unchecked. It never enters the view, so it redraws neither canvas nor conversation. */
  onTurnSpeed?(listener: (params: unknown) => void): () => void
  onSeriesChanged?(listener: () => void): () => void
  refreshProjects(): Promise<void>
  /** Only for a caller that opens a project next: brings its own list even when a later read overtakes it. */
  refreshProjectsToOpen(): Promise<void>
  selectProject(spaceId: string): Promise<void>
  /** RFC 0064: opens the starter sample, making it if there is none. This window only, and it is not remembered as the last project. */
  openSample?(): Promise<void>
  /** Calls an onboarding method and puts the answer into the view */
  callOnboarding?<M extends OnboardingCall>(method: M, params: MethodParams<M>): Promise<void>
  mergeWorkItems(items: readonly WorkItemView[]): void
  removeWorkItems(workItemIds: readonly string[]): void
  refreshWork(scope?: 'space' | 'all'): Promise<void>
  /** Adds archived sessions absent from the snapshot on demand, for opening historical work-item agents. */
  loadSession(sessionId: string): Promise<void>
  /** Reads session records: the latest page initially, an earlier page with older */
  loadTranscript(sessionId: string, older?: boolean): Promise<void>
  closeTranscript(sessionId: string): void
  loadTranscriptJobs(items: TranscriptItem[], knownJobs: ReadonlyMap<string, JobView>): Promise<void>
  /** Reads full slot history on demand; refresh forces a reread after revision conflicts */
  loadHistory(slotId: string, refresh?: boolean): Promise<void>
  refreshNodes(nodeIds: string[]): Promise<void>
  /** RFC 0059: reads a work document's full view into the body cache, unless the cached revision is current */
  loadBody(nodeId: string, refresh?: boolean): Promise<void>
  /** Dismisses terminal-job notices (on this page only) */
  dismissJobs(jobIds: string[]): void
  recordMediaTask(task: MediaTaskView): void
  dismissMediaTask(taskId: string): void
  /** RFC 0053: presence and comment threads; stays empty unless the host announced collaboration */
  collaboration: CollaborationStore
  /** RFC 0053: the collaboration subset of the handshake, forwarded by a multi-user host */
  setHost(host: HostInfo): void
  /** Every host notification by method, after the connection's own handling (RFC 0055 forwards cloud.* from here) */
  onNotification?(listener: (method: string) => void): () => void
  /** Each time the socket opens, including reconnects */
  onOpen?(listener: () => void): () => void
  /** RFC 0055: a cloud canvas's media URL for an asset version (R11, download=1 as an attachment); absent on local connections */
  mediaUrl?(assetVersionId: string, download?: boolean): string
  /** W4 R12: a cloud canvas's cached preview of an asset version; empty without a media key */
  previewUrl?(assetVersionId: string, variant: CloudPreviewVariant): string
  /** Closes the socket for good; only cloud canvas connections are closed by the app */
  close?(): void
  /**
   * RFC 0055: ends a cloud canvas like a host refusal would, keeping its final state on screen. Credentials, the media
   * key and collaboration go at once; a connection that already ended keeps its first reason.
   */
  end?(reason: CloudCanvasEnd): void
}

const PAGE = 100
const TERMINAL_JOBS = new Set(['succeeded', 'failed', 'unknown', 'cancelled'])

/** Connects to the host and subscribes to a space (?space= in the URL, first by default); reconnects with afterSeq for replay */
export function openSpace(token: string, getLocale: () => Locale = () => 'zh-CN', cloud?: CloudCanvasTarget): SpaceConnection {
  const m = () => messagesFor(shellMessages, getLocale())
  const listeners = new Set<() => void>()
  const notificationListeners = new Set<(method: string) => void>()
  const openListeners = new Set<() => void>()
  const endpoint = cloud ? cloudCanvasEndpoint(cloud.webSocketUrl) : undefined
  let mediaKey: string | undefined
  let closed = false
  let helloSent = false
  const eventListeners = new Set<(event: SpaceEvent) => void>()
  const speedListeners = new Set<(params: unknown) => void>()
  const seriesListeners = new Set<() => void>()
  const requestedHistories = new Set<string>()
  const historyLoads = new Map<string, Promise<void>>()
  const migratedProjects = new Set<string>()
  const migrationEpochs = new Map<string, number>()
  let transcriptSessionId: string | null = null
  const transcriptLoads = new Map<string, Promise<void>>()
  const transcriptJobLoads = new Map<string, Promise<void>>()
  let view: SpaceView = { projects: cloud ? [cloud.project] : [], projectsDir: '', providers: null, status: 'connecting', space: cloud?.project ?? null, ready: false, error: null, state: emptyState(), talk: emptyTranscripts(), work: emptyWork() }
  let projectEpoch = 0
  let projectsRead = 0
  let projectsApplied = 0
  // Global notifications have no seq; new notifications and connections invalidate in-flight reads.
  let workInboxRead = 0
  let workSlotsRead = 0
  let subscription = Promise.resolve()
  // A work that missed events or reconnected to a new runtimeEpoch resubscribes without a cursor, so the host sends a fresh snapshot
  let resetNext = false
  let runtimeEpoch: string | undefined
  let connectionId = 0
  let cursorSubscribedConnectionId = 0
  const set = (patch: Partial<SpaceView>) => {
    view = { ...view, ...patch }
    for (const l of listeners) l()
  }

  // RFC 0064: a list of projects without the open one normally means it was deleted. The sample is never listed, so this window
  // remembers that it opened it and leaves only when the daemon says it is gone.
  let openedSample: string | undefined
  let onboardingLoad: Promise<void> = Promise.resolve()
  const sampleOpen = () => !!openedSample && view.space?.spaceId === openedSample

  function applyOnboarding(next: Partial<MethodResult<'onboarding.get'>>) {
    const known = view.onboarding
    // Answers can overtake each other; the daemon's revision says which is newer
    if (known && next.state && next.state.revision < known.state.revision) return
    const merged = { ...known, ...next }
    if (!merged.state || !merged.readiness) return
    set({ onboarding: merged as MethodResult<'onboarding.get'> })
    if (sampleOpen() && merged.state.sampleSpaceId !== openedSample) {
      openedSample = undefined
      void refreshProjects().catch(error => set({ error: { kind: 'request', error } }))
    }
  }
  function refreshOnboarding(): Promise<void> {
    if (cloud) return Promise.resolve()
    // Without an answer the app works as it did before there was a guide
    onboardingLoad = rpc.call<MethodResult<'onboarding.get'>>('onboarding.get', {}).then(applyOnboarding, () => {})
    return onboardingLoad
  }
  async function callOnboarding<M extends OnboardingCall>(method: M, params: MethodParams<M>) {
    try { applyOnboarding(await rpc.call(method, params)) }
    catch (error) {
      // Refused for being out of date: whoever asked decides again on what is so now
      if (error instanceof RpcError && error.code === 'revision_conflict') await refreshOnboarding()
      throw error
    }
  }
  /** Makes or finds the sample. Another window may have moved the guide on meanwhile; then the latest state decides again. */
  async function requestSample(wanted: () => boolean): Promise<ProjectSummary | null> {
    await onboardingLoad
    for (let attempt = 0; view.onboarding && wanted(); attempt++) {
      try {
        await callOnboarding('onboarding.openSample', { locale: getLocale(), expectedRevision: view.onboarding.state.revision })
        const sample = view.onboarding.sampleSpace
        openedSample = sample?.spaceId
        return sample && { spaceId: sample.spaceId, name: sample.name, rootPath: sample.rootPath, kind: sample.kind }
      } catch (error) {
        if (attempt === 2 || !(error instanceof RpcError) || error.code !== 'revision_conflict') throw error
      }
    }
    return null
  }
  const firstRun = () => { const status = view.onboarding?.state.status; return status === 'unseen' || status === 'in_progress' }

  let providerRead = 0
  // Settings renders known-model notices from this catalog. They come only on request, and an older daemon refuses the
  // request, so the client asks once per socket and falls back. It reaches rpc lazily, like the collaboration store.
  const providerCatalog = createProviderCatalogClient({ call: (method, params) => rpc.call(method, params) })
  async function refreshProviders() {
    const read = ++providerRead
    try {
      const providers = await providerCatalog.list()
      if (read === providerRead) set({ providers })
    }
    catch (error) { set({ error: { kind: 'request', error } }) }
  }

  async function refreshProjects(reconcile = true, toOpen = false) {
    // A cloud canvas is bound to exactly one project, and the host refuses project lifecycle calls.
    if (cloud) return
    const read = ++projectsRead
    // A caller about to open a project needs its own list, so a later read makes it stale only once in the view
    const stale = () => read !== projectsRead && (!toOpen || read < projectsApplied)
    let result: { spaces: ProjectSummary[]; projectsDir?: string }
    try { result = await rpc.call<typeof result>('space.list') }
    catch (error) { if (!stale()) throw error; return }
    if (stale()) return
    projectsApplied = read
    const { spaces, projectsDir = '' } = result
    const activeIds = new Set(spaces.map(space => space.spaceId))
    const items = new Map([...view.work.items].filter(([, item]) => activeIds.has(item.spaceId)))
    const current = spaces.find(space => space.spaceId === view.space?.spaceId)
    const membershipChanged = current && JSON.stringify(current.series) !== JSON.stringify(view.space?.series)
    set({ projects: spaces, projectsDir, ...(current ? { space: current } : {}), ...(items.size !== view.work.items.size ? { work: { ...view.work, items } } : {}) })
    if (membershipChanged) for (const listener of seriesListeners) listener()
    if (!reconcile || read !== projectsRead) return
    if (view.space && (activeIds.has(view.space.spaceId) || sampleOpen())) return
    if (spaces[0]) await selectProject(spaces[0].spaceId)
    else {
      projectEpoch++
      transcriptSessionId = null
      transcriptLoads.clear()
      requestedHistories.clear()
      historyLoads.clear()
      transcriptJobLoads.clear()
      set({ space: null, ready: false, state: emptyState(), talk: emptyTranscripts(), work: fromWorkSnapshot({ workItems: [] }, 0, view.work), error: { kind: 'empty' } })
      resetCollaboration()
      try {
        localStorage.setItem('vis.project', '')
        const url = new URL(location.href)
        url.searchParams.delete('space')
        history.replaceState(null, '', url)
      } catch { /* Non-browser environment or unavailable preference storage */ }
    }
  }

  function refreshWorkGlobals() {
    if (cloud) return
    const inboxRead = ++workInboxRead
    const slotsRead = ++workSlotsRead
    void rpc.call<{ counts: WorkInboxCounts }>('work.inbox').then(({ counts }) => {
      if (inboxRead === workInboxRead) set({ work: setWorkInboxCounts(view.work, counts) })
    }).catch(error => {
      if (inboxRead === workInboxRead) set({ error: { kind: 'request', error } })
    })
    void rpc.call<WorkSlotsView>('work.slots').then(slots => {
      if (slotsRead === workSlotsRead) set({ work: setWorkSlots(view.work, slots) })
    }).catch(error => {
      if (slotsRead === workSlotsRead) set({ error: { kind: 'request', error } })
    })
  }

  function mergeWorkItems(items: readonly WorkItemView[]) {
    const work = items.reduce((state, item) => upsertWorkItem(state, item), view.work)
    if (work !== view.work) set({ work })
  }

  async function refreshWork(scope: 'space' | 'all' = 'space') {
    const epoch = projectEpoch
    const spaceId = view.space?.spaceId
    const previous = view.work.items
    if (cloud || (scope === 'space' && !spaceId)) return
    try {
      const { items } = await rpc.call<{ items: WorkItemView[] }>('work.list', { scope, ...(scope === 'space' ? { spaceId } : {}) })
      if (epoch !== projectEpoch) return
      const present = new Set(items.map(item => item.workItemId))
      // Missing items in complete lists mean deletion; events arriving during reads still take precedence.
      const missing = [...previous.values()].filter(item => (scope === 'all' || item.spaceId === spaceId) && !present.has(item.workItemId) && view.work.items.get(item.workItemId) === item).map(item => item.workItemId)
      const work = items.reduce((state, item) => upsertWorkItem(state, item), view.work)
      set({ work: missing.length ? removeWorkItems(work, missing) : work })
    } catch (error) {
      if (epoch === projectEpoch) throw error
    }
  }

  function subscribe() {
    const epoch = projectEpoch
    const next = subscription.then(() => epoch === projectEpoch ? performSubscribe(epoch) : undefined)
    subscription = next.catch(() => {})
    return next
  }

  async function performSubscribe(epoch: number) {
    // Providers, agents and the settings migration are local-only; a cloud host refuses them.
    if (!cloud) void refreshProviders()
    if (!cloud) void rpc.call<import('@vis/protocol').MethodResult<'agents.list'>>('agents.list', {}).then(result => { if (epoch === projectEpoch) set({ agents: result.agents }) }, error => set({ error: { kind: 'request', error } }))
    try {
      let space = view.space
      if (!space) {
        await refreshProjects(false)
        if (epoch !== projectEpoch) return
        const spaces = view.projects
        const wanted = new URLSearchParams(location.search).get('space')
        let saved: string | null = null
        try { saved = localStorage.getItem('vis.project') } catch { /* Select the first project when storage is unavailable */ }
        space = spaces.find(s => s.spaceId === (wanted ?? saved)) ?? spaces[0] ?? null
        // Only the sample waits for the guide's state: with a project of their own, nobody's start depends on it
        if (!space) {
          space = await requestSample(firstRun)
          if (epoch !== projectEpoch) return
        }
        if (!space) return set({ error: { kind: 'empty' } })
        set({ space })
        resetCollaboration()
      }
      const cursor = view.ready && !resetNext
      if (cursor) cursorSubscribedConnectionId = connectionId
      else {
        resetNext = false
        cursorSubscribedConnectionId = 0
      }
      const r = await rpc.call<{ reset: boolean; snapshot?: any; seq?: number }>('events.subscribe', { spaceId: space.spaceId, ...(cursor ? { afterSeq: view.state.seq } : {}) }).catch(error => {
        if (!cursor && epoch === projectEpoch) resetNext = true
        throw error
      })
      if (epoch !== projectEpoch) return
      // The remembered project is a local one; a cloud project is never reopened from it.
      if (!cloud && !sampleOpen()) try { localStorage.setItem('vis.project', space.spaceId) } catch { /* Ignore unavailable preference storage */ }
      if (r.reset) {
        // A fresh snapshot: open session records may have missed events, so reread them
        const opened = transcriptSessionId
        transcriptLoads.clear()
        historyLoads.clear()
        transcriptJobLoads.clear()
        set({ state: fromSnapshot(r.snapshot, r.seq!, view.state), talk: emptyTranscripts(), work: fromWorkSnapshot(r.snapshot, r.seq!, view.work), ready: true, error: null })
        if (!cloud && !migratedProjects.has(space.spaceId) && migrationEpochs.get(space.spaceId) !== epoch) {
          const spaceId = space.spaceId
          migrationEpochs.set(spaceId, epoch)
          void migrateGenerationSettings(rpc, spaceId, [...view.state.nodes.values()], () => epoch === projectEpoch && view.ready).then(complete => {
            if (complete) migratedProjects.add(spaceId)
            else if (migrationEpochs.get(spaceId) === epoch) migrationEpochs.delete(spaceId)
          })
        }
        if (opened) void loadTranscript(opened).catch(error => set({ error: { kind: 'request', error } }))
        for (const id of requestedHistories) {
          if ([...view.state.nodes.values()].some(node => node.slots.some(slot => slot.slotId === id))) refreshHistory(id)
          else requestedHistories.delete(id)
        }
      } else {
        set({ ready: true, error: null })
      }
      if (epoch === projectEpoch) {
        // A reconnect lands here too; the host forgot our presence, and a new project has none to repeat yet.
        if (view.collaboration) collaboration.resendPresence()
        loadCollaboration()
      }
    } catch (error) {
      if (epoch === projectEpoch) set({ error: { kind: 'request', error } })
      throw error
    }
  }

  async function selectProject(spaceId: string) {
    if (view.space?.spaceId === spaceId && view.ready) return
    if (cloud) throw new Error(m().missingProject)
    const space = view.projects.find(project => project.spaceId === spaceId)
    if (!space) throw new Error(m().missingProject)
    await switchTo(space)
  }

  async function openSample() {
    const space = await requestSample(() => true)
    if (!space || (view.space?.spaceId === space.spaceId && view.ready)) return
    await switchTo(space)
  }

  async function switchTo(space: ProjectSummary) {
    projectEpoch++
    transcriptSessionId = null
    transcriptLoads.clear()
    requestedHistories.clear()
    historyLoads.clear()
    transcriptJobLoads.clear()
    set({ space, ready: false, state: emptyState(), talk: emptyTranscripts(), work: fromWorkSnapshot({ workItems: [] }, 0, view.work), error: null })
    resetCollaboration()
    // The address keeps the last real project, so reloading or sharing it never leads to the sample
    if (!sampleOpen()) try {
      const url = new URL(location.href)
      url.searchParams.set('space', space.spaceId)
      history.replaceState(null, '', url)
    } catch { /* Non-browser environments have no address bar to update */ }
    await subscribe()
  }

  function onEvent(e: SpaceEvent) {
    if (!view.ready) return
    if (workGap(view.state, e)) {
      if (resetNext) return
      resetNext = true
      void subscribe().catch(error => set({ error: { kind: 'request', error } }))
      return
    }
    const state = applyEvent(view.state, e)
    if (state === view.state) return
    let talk = view.talk
    if (e.type === 'transcript.itemUpserted') talk = upsertItem(talk, e.entityId, e.payload as TranscriptItem)
    if (e.type === 'message.stateChanged') {
      const p = e.payload as { messageId: string; deliveryState: any }
      talk = setMessageState(talk, p.messageId, p.deliveryState)
    }
    set({ state, talk, work: applyWorkEvent(view.work, e) })
    for (const listener of eventListeners) listener(e)
    if (e.type === 'slot.revised') {
      const p = e.payload as { slotId?: string; slot?: { slotId: string } }
      const slotId = p.slotId ?? p.slot?.slotId
      if (slotId && requestedHistories.has(slotId)) refreshHistory(slotId)
    }
    if (e.type === 'node.deleted') {
      const liveSlots = new Set([...state.nodes.values()].flatMap(node => node.slots.map(slot => slot.slotId)))
      for (const id of requestedHistories) if (!liveSlots.has(id)) {
        requestedHistories.delete(id)
        historyLoads.delete(id)
      }
    }
  }

  function refreshHistory(slotId: string) {
    void loadHistory(slotId, true).catch(error => set({ error: { kind: 'history', error } }))
  }

  async function loadHistory(slotId: string, refresh = false): Promise<void> {
    requestedHistories.add(slotId)
    if (refresh) {
      historyLoads.delete(slotId)
      if (view.state.histories.has(slotId)) {
        const histories = new Map(view.state.histories)
        histories.delete(slotId)
        set({ state: { ...view.state, histories } })
      }
    }
    if (view.state.histories.has(slotId)) return
    const pending = historyLoads.get(slotId)
    if (pending) return pending
    const request: Promise<void> = Promise.resolve().then(async () => {
      const versions: SlotVersionView[] = []
      let beforeRevision: number | undefined
      while (true) {
        const page = await rpc.call<{ versions: SlotVersionView[]; hasMore: boolean }>('slot.history', { slotId, limit: 200, ...(beforeRevision !== undefined ? { beforeRevision } : {}) })
        if (historyLoads.get(slotId) !== request) return
        versions.push(...page.versions)
        if (!page.hasMore) break
        const last = page.versions.at(-1)?.revision
        if (last === undefined || (beforeRevision !== undefined && last >= beforeRevision)) throw new Error(m().historyStalled)
        beforeRevision = last
      }
      set({ state: { ...view.state, histories: new Map(view.state.histories).set(slotId, versions) } })
    }).catch(error => {
      if (historyLoads.get(slotId) === request) throw error
    }).finally(() => {
      if (historyLoads.get(slotId) === request) historyLoads.delete(slotId)
    })
    historyLoads.set(slotId, request)
    return request
  }

  async function loadSession(sessionId: string) {
    if (view.state.sessions.has(sessionId)) return
    const epoch = projectEpoch
    try {
      const { sessions } = await rpc.call<{ sessions: SessionSummary[] }>('session.list', { includeArchived: true })
      if (epoch !== projectEpoch || view.state.sessions.has(sessionId)) return
      const session = sessions.find(session => session.sessionId === sessionId)
      if (!session) throw new Error(m().missingSession)
      set({ state: { ...view.state, sessions: new Map(view.state.sessions).set(sessionId, normalizeSession(session)) } })
    } catch (error) {
      if (epoch === projectEpoch) throw error
    }
  }

  function closeTranscript(sessionId: string) {
    if (transcriptSessionId !== sessionId) return
    transcriptSessionId = null
    transcriptLoads.clear()
  }

  async function loadTranscript(sessionId: string, older = false) {
    if (transcriptSessionId !== sessionId) {
      transcriptSessionId = sessionId
      transcriptLoads.clear()
    }
    const epoch = projectEpoch
    const current = view.talk.transcripts.get(sessionId)
    if (current && (!older || !current.hasMore)) return
    const beforeSeq = older ? current?.items[0]?.createdSeq : undefined
    const key = String(beforeSeq ?? 'latest')
    const pending = transcriptLoads.get(key)
    if (pending) return pending
    const request = rpc.call<{ items: TranscriptItem[]; hasMore: boolean }>('session.getTranscript', { sessionId, limit: PAGE, ...(beforeSeq !== undefined ? { beforeSeq } : {}) }).then(page => {
      if (epoch !== projectEpoch || transcriptLoads.get(key) !== request) return
      set({ talk: mergePage(view.talk, sessionId, page, older) })
    }).catch(error => {
      if (epoch === projectEpoch && transcriptLoads.get(key) === request) throw error
    }).finally(() => {
      if (transcriptLoads.get(key) === request) transcriptLoads.delete(key)
    })
    transcriptLoads.set(key, request)
    return request
  }

  async function loadTranscriptJobs(items: TranscriptItem[], knownJobs: ReadonlyMap<string, JobView>) {
    if (!view.ready) return
    const epoch = projectEpoch
    const jobs = new Map(view.talk.jobs)
    const requests: Promise<void>[] = []
    let changed = false
    for (const jobId of transcriptGenerationJobIds(items)) {
      const live = view.state.jobs.get(jobId)
      const known = live ?? knownJobs.get(jobId)
      const cached = jobs.get(jobId)
      if (!live && cached && TERMINAL_JOBS.has(cached.status) && known && !TERMINAL_JOBS.has(known.status)) continue
      if (known) {
        if (jobs.get(jobId) !== known) { jobs.set(jobId, known); changed = true }
        continue
      }
      if (TERMINAL_JOBS.has(jobs.get(jobId)?.status ?? '')) continue
      const pending = transcriptJobLoads.get(jobId)
      if (pending) { requests.push(pending); continue }
      const cachedAtStart = view.talk.jobs.get(jobId)
      const request = rpc.call<JobView>('generation.get', { jobId }).then(job => {
        if (epoch !== projectEpoch || transcriptJobLoads.get(jobId) !== request) return
        if (view.talk.jobs.get(jobId) !== cachedAtStart) return
        set({ talk: { ...view.talk, jobs: new Map(view.talk.jobs).set(jobId, view.state.jobs.get(jobId) ?? job) } })
      }).catch(error => {
        if (epoch === projectEpoch && transcriptJobLoads.get(jobId) === request) throw error
      }).finally(() => {
        if (transcriptJobLoads.get(jobId) === request) transcriptJobLoads.delete(jobId)
      })
      transcriptJobLoads.set(jobId, request)
      requests.push(request)
    }
    if (changed) set({ talk: { ...view.talk, jobs } })
    await Promise.all(requests)
  }

  async function loadBody(nodeId: string, refresh = false) {
    const epoch = projectEpoch
    const cached = view.state.bodies.get(nodeId)
    const revision = view.state.docs?.get(nodeId)?.revision
    if (!refresh && cached && cached.slots.find(slot => slot.slotKey === 'main')?.revision === revision) return
    const { nodes } = await rpc.call<{ nodes: NodeView[] }>('canvas.get', { nodeIds: [nodeId] })
    const fresh = nodes[0]
    if (epoch !== projectEpoch || !fresh || !view.state.docs?.has(nodeId)) return
    // An event that landed during the read is newer than the read; keep it
    const current = view.state.bodies.get(nodeId)?.slots.find(slot => slot.slotKey === 'main')?.revision ?? 0
    if (current > (fresh.slots.find(slot => slot.slotKey === 'main')?.revision ?? 0)) return
    set({ state: { ...view.state, bodies: cacheBody(view.state.bodies, fresh) } })
  }

  // The store reaches rpc lazily: the socket is created below, and its first callbacks may need the store.
  const collaboration = createCollaborationStore({ call: (method, params) => rpc.call(method, params) })

  function resetCollaboration() {
    collaboration.reset(view.collaboration ? view.space?.spaceId : undefined)
  }

  function loadCollaboration() {
    if (view.collaboration && view.ready && view.space) void collaboration.loadThreads()
  }

  function setHost(host: HostInfo) {
    const epochChanged = host.runtimeEpoch !== undefined && runtimeEpoch !== undefined && host.runtimeEpoch !== runtimeEpoch
    if (host.runtimeEpoch !== undefined) runtimeEpoch = host.runtimeEpoch
    if (epochChanged) {
      resetNext = true
      // If this connection already sent a cursor-based subscribe before learning the new epoch, force a fresh snapshot now.
      if (cursorSubscribedConnectionId === connectionId && view.space) {
        void subscribe().catch(error => set({ error: { kind: 'request', error } }))
      }
    }
    if (host.effective && cloud) set({ cloudCapabilities: host.effective })
    const hasCollaboration = host.collaboration !== undefined || host.people !== undefined || host.userId !== undefined
    if (!hasCollaboration) return
    const was = view.collaboration === true
    // Omitted keys keep their current value, so a host can send only the people map when someone joins.
    const next = host.collaboration ?? was
    // A host that stops announcing collaboration also takes its people map away, so nothing stale renders.
    if (!next) set({ ...(host.collaboration === false ? { collaboration: false } : {}), people: undefined, userId: undefined })
    else set({ collaboration: true, people: host.people ?? view.people ?? {}, userId: host.userId ?? view.userId })
    if (was !== next) {
      resetCollaboration()
      loadCollaboration()
    }
  }

  function endCloud(reason: CloudCanvasEnd) {
    // Lost access drops every byte of the project from memory (W4 §6.4); a dropped link or sign-out keeps its snapshot.
    const cleared = reason === 'access_ended'
      ? { ready: false, state: emptyState(), talk: emptyTranscripts(), work: emptyWork(), cloudCapabilities: undefined }
      : {}
    if (closed) {
      // A connection that already dropped still holds its dimmed snapshot, and whoever holds the connection can read it;
      // learning later that access is gone (a refused ticket) purges it too.
      if (reason === 'access_ended' && view.cloudEnded !== 'access_ended') set({ cloudEnded: reason, ...cleared })
      return
    }
    closed = true
    projectEpoch++
    mediaKey = undefined
    rpc.close()
    collaboration.reset(undefined)
    set({ status: 'closed', cloudEnded: reason, collaboration: false, people: undefined, userId: undefined, ...cleared })
  }

  /** The first and only handshake on a cloud canvas socket; the ticket is spent here whatever the outcome. */
  async function cloudHello(target: CloudCanvasTarget) {
    if (helloSent) return
    helloSent = true
    if (Date.now() >= target.expiresAt) return endCloud('expired')
    let raw: unknown
    try { raw = await rpc.call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: target.ticket } }) }
    catch (error) { return endCloud(endReason(error)) }
    if (closed) return
    const hello = runtime.hello.result.safeParse(raw)
    if (!hello.success || hello.data.protocolVersion !== PROTOCOL_VERSION) return endCloud('disconnected')
    // The host's media key sits beside HelloResult, outside its schema, so it is read from the raw reply.
    const key = (raw as { host?: { mediaKey?: unknown } }).host?.mediaKey
    mediaKey = typeof key === 'string' && MEDIA_KEY.test(key) ? key : undefined
    const effective = effectiveOf(hello.data.capabilities)
    if (hello.data.host?.productCommit) set({ productCommit: hello.data.host.productCommit })
    setHost({ collaboration: hello.data.capabilities?.collaboration ?? false, ...(effective ? { effective } : {}), ...(hello.data.people ? { people: hello.data.people } : {}), ...(hello.data.userId ? { userId: hello.data.userId } : {}), runtimeEpoch: hello.data.runtimeEpoch })
    // Without the project snapshot there is nothing to show; end here so the author can reconnect or go back.
    await subscribe().catch(error => endCloud(endReason(error)))
  }

  // A cloud target with an unusable endpoint never opens a socket at all.
  const rpc: RpcClient = cloud && !endpoint ? {
    call: () => Promise.reject(new RpcError('unavailable', m().notConnected)),
    close: () => {},
  } : connectRpc({
    getLocale,
    url: cloud ? endpoint!.socket : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?t=${encodeURIComponent(token)}`,
    ...(cloud ? {
      reconnect: false,
      onClose: ({ code, reason }: { code: number; reason: string }) => endCloud(code === ACCESS_ENDED_CLOSE || ACCESS_ENDED.has(reason) ? 'access_ended' : 'disconnected'),
    } : {}),
    onNotification(method, params) {
      if (closed) return
      // Up to one a second for every running turn: apart from drafts, the view and everyone who follows other notifications
      if (method === 'events.turnSpeed') { for (const listener of speedListeners) listener(params); return }
      handleNotification(method, params)
      for (const listener of notificationListeners) listener(method)
    },
    onStatus: status => { if (!closed) set({ status }) },
    onOpen: () => {
      if (closed) return
      connectionId++
      providerCatalog.reset()
      collaboration.clearPresence()
      for (const listener of openListeners) listener()
      if (cloud) { void cloudHello(cloud); return }
      refreshWorkGlobals()
      const onboarding = refreshOnboarding()
      void refreshProjects(false).then(async () => {
        // The sample may have been removed while the connection was down; leaving it is applyOnboarding's to do
        if (sampleOpen()) { await onboarding; return sampleOpen() ? subscribe() : undefined }
        if (view.space && !view.projects.some(project => project.spaceId === view.space!.spaceId)) return refreshProjects()
        return subscribe()
      }).catch(error => set({ error: { kind: 'request', error } }))
    },
  })
  if (cloud && !endpoint) {
    closed = true
    view = { ...view, status: 'closed', cloudEnded: 'disconnected' }
  }

  /** The project's media base, or undefined without a key; ids become path segments, so they must be safe ones. */
  function cloudAssetBase(assetVersionId: string): string | undefined {
    if (!cloud || !endpoint || !mediaKey || !CloudKey.safeParse(cloud.project.spaceId).success || !CloudKey.safeParse(assetVersionId).success) return undefined
    return `${endpoint.media}/${encodeURIComponent(cloud.project.spaceId)}`
  }

  function handleNotification(method: string, params: unknown) {
      if (method === 'events.providersChanged') void refreshProviders()
      else if (method === 'events.onboardingChanged') { if ((params as { revision: number }).revision !== view.onboarding?.state.revision) void refreshOnboarding() }
      else if (method === 'events.seriesChanged') {
        if ((params as { seriesId: string }).seriesId === view.space?.series?.seriesId) {
          for (const listener of seriesListeners) listener()
        }
      }
      else if (method === 'events.spacesChanged') {
        refreshWorkGlobals()
        void refreshProjects().catch(error => set({ error: { kind: 'request', error } }))
      }
      else if (method === 'events.workInboxChanged') {
        workInboxRead++
        set({ work: setWorkInboxCounts(view.work, params as WorkInboxCounts) })
      }
      else if (method === 'events.workSlotsChanged') {
        workSlotsRead++
        set({ work: setWorkSlots(view.work, params as WorkSlotsView) })
      }
      else if (method === 'events.event') onEvent(params as SpaceEvent)
      else if (method === 'runtime.hostChanged') {
        const host = parseHostChanged(params)
        if (host) setHost(host)
      }
      // RFC 0053: only a host that announced collaboration sends these; ignore them otherwise.
      else if (method === 'presence.changed' && view.collaboration) collaboration.onPresenceChanged(params as PresenceChanged, view.userId)
      else if (method === 'comment.changed' && view.collaboration) collaboration.onCommentChanged(params as CommentChanged)
      else if (method === 'events.mediaProgress' && view.ready) set({ state: applyMediaProgress(view.state, params as MediaTaskProgress) })
      else if (method === 'events.transient' && view.ready && view.state.sessions.has((params as TransientEvent).sessionId)) set({ talk: appendDelta(view.talk, params as TransientEvent) })
  }

  return {
    rpc,
    providerCatalog,
    token,
    collaboration,
    setHost,
    onNotification(listener) {
      notificationListeners.add(listener)
      return () => notificationListeners.delete(listener)
    },
    onOpen(listener) {
      openListeners.add(listener)
      return () => openListeners.delete(listener)
    },
    ...(cloud ? {
      // Ids become path segments, so dot segments, separators and controls are refused like any cloud key.
      mediaUrl: (assetVersionId: string, download?: boolean) => {
        const base = cloudAssetBase(assetVersionId)
        return base ? `${base}/assets/${encodeURIComponent(assetVersionId)}/media?k=${encodeURIComponent(mediaKey!)}${download ? '&download=1' : ''}` : ''
      },
      previewUrl: (assetVersionId: string, variant: CloudPreviewVariant) => {
        const base = cloudAssetBase(assetVersionId)
        return base ? `${base}/previews/${encodeURIComponent(assetVersionId)}/${variant}?k=${encodeURIComponent(mediaKey!)}` : ''
      },
      close: () => {
        if (closed) return
        closed = true
        projectEpoch++
        rpc.close()
        collaboration.reset(undefined)
        set({ status: 'closed', collaboration: false, people: undefined, userId: undefined })
      },
      end: endCloud,
    } : {}),
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onEvent(listener) {
      eventListeners.add(listener)
      return () => eventListeners.delete(listener)
    },
    onTurnSpeed(listener) {
      speedListeners.add(listener)
      return () => speedListeners.delete(listener)
    },
    onSeriesChanged(listener) {
      seriesListeners.add(listener)
      return () => seriesListeners.delete(listener)
    },
    refreshProjects,
    refreshProjectsToOpen: () => refreshProjects(true, true),
    selectProject,
    ...(cloud ? {} : { openSample, callOnboarding }),
    mergeWorkItems,
    removeWorkItems: ids => set({ work: removeWorkItems(view.work, ids) }),
    refreshWork,
    loadSession,
    loadTranscript,
    closeTranscript,
    loadTranscriptJobs,
    loadHistory,
    loadBody,
    async refreshNodes(nodeIds) {
      if (!nodeIds.length) return
      if (view.state.docs) { await Promise.all(nodeIds.map(nodeId => loadBody(nodeId, true))); return }
      const epoch = projectEpoch
      const result = await rpc.call<{ nodes: NodeView[] }>('canvas.get', { nodeIds })
      if (epoch !== projectEpoch) return
      const nodes = new Map(view.state.nodes)
      for (const fresh of result.nodes) {
        const current = nodes.get(fresh.nodeId)
        if (!current) continue
        nodes.set(fresh.nodeId, { ...current, slots: current.slots.map(slot => {
          const next = fresh.slots.find(next => next.slotId === slot.slotId)
          return next && next.revision >= slot.revision ? next : slot
        }) })
      }
      set({ state: { ...view.state, nodes } })
    },
    dismissJobs: jobIds => set({ state: dismissJobs(view.state, jobIds) }),
    recordMediaTask: task => set({ state: recordMediaTask(view.state, task) }),
    dismissMediaTask: taskId => set({ state: dismissMediaTask(view.state, taskId) }),
  }
}

export function useSpaceView(conn: SpaceConnection): SpaceView {
  return useSyncExternalStore(conn.subscribe, conn.getView)
}
