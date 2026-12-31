import { useSceneProposals, useSceneProposalsForNode, resolveSceneProposal } from './scene-proposals'
import { useOrganizeProposals } from './organize-proposals'
import { useWritingProposals } from './writing-proposals'
import { appCovered, commandMessages, CommandPaletteProvider, commandSynonyms, commandText, createCommandRegistry, describeError, useCommands, useLocale, useMessages, useFormat, type Command, type Locale } from '@vis/ui-kit'
import { mySkillsMessages, messages, packageMessages, updateMessages } from './messages'
import { RpcError, type RpcClient } from './rpc'
import { pickDirectory } from './desktop-bridge'
import { UpdateNotice } from './UpdateSettings'
import { useUpdates } from './updates'
import { localizedProvider } from './providerLabels'
import { CanvasView, GenerationSettingsContext, latestTimelineExport, previzMessages, timelineSummary } from '@vis/canvas-ui'
import type { AgentKind, ApprovalDecision, CanvasOp, LibraryAsset, MediaKind, MethodParams, MethodResult, NodeView, SceneChangeRef, SceneProposal, TranscriptItem } from '@vis/protocol'
import { AgentModelsContext, createAgentModelCatalog, AgentsContext, EMPTY_AGENTS, agentLabel, type HandOverHost, type MentionAssets, type MentionNode, type RefChip, type RefPreview, type SkillOption, type WorkspaceInput, SessionPanel, ProjectDialog, ProjectSwitcher, HomeOverlay, useHomeOverlay, SkillManager, type SkillManagerActions, useAttachments, CloudConnection, CloudAccountPanel, TeamInbox, teamUnreadCount, useCloudConnection } from '@vis/workbench-ui'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { pushNotice, type Notice } from './actions'
import { NoticeStack } from './NoticeStack'
import { useCollaborationUI } from './CollaborationUI'
import { useCanvasCallbacks } from './canvas-callbacks'
import { useCanvasHistory } from './canvas-history'
import { generationOperations } from './operations'
import { describeSpaceError, isSampleOpen, openSpace, type SpaceConnection, useSpaceView } from './space'
import { CloudCanvasWorkspace, CloudStatus } from './CloudCanvas'
import { endCloudDrafts } from './cloud-drafts'
import { cloudCanvasMessages } from './cloud-canvas-messages'
import { activePluginTheme, usePlugins } from './plugin-catalog'
import { usePluginTheme } from './plugin-theme'
import { usePluginChip, usePluginPanels, usePluginRuntime } from './plugin-views'
import { PluginSidebar, PluginSidebarButton, usePluginSidebar } from './PluginSidebar'
import { ProviderSettings } from './ProviderSettings'
import { TelemetryPrompt, type TelemetryChoice } from './Telemetry'
import { GenerationUsage, type GenerationUsageData } from './GenerationUsage'
import { nodeDecorations, sortedNodes } from './store'
import { useWorkUI } from './WorkUI'
import { ProjectDeleteDialog } from './ProjectDelete'
import { ExportProjectDialog, ImportProjectDialog } from './ProjectPackage'
import { CloudDownloadButton, CloudDownloadEntry, CloudTransferEntry } from './cloud-transfer-entry'
import { withScriptDecorations, type ScriptRequestRecord } from './script-actions'
import { WritingEditorMount, CanvasWritingImport, uploadWriting } from './writing-editor'
import { AttachWorkDialog, SourceCompareDialog, useSourceStatus, type ShotTarget } from './source-copies'
import { sourceMessages } from './source-messages'
import { GatherSeriesDialog, WorkCreateDialog, workMessages, type WorkManuscript } from '@vis/writing-ui'
import { WorkPage, type PassageTarget } from './WorkPage'
import { BackupFileInput, uploadWorkBackup } from './work-export'
import { workExportMessages } from './work-export-messages'
import { docsRefIndex } from './work-docs'
import '@vis/writing-ui/writing.css'
import '@vis/ui-kit/command-palette.css'
import { PrevizEditorMount } from './previz-editor'
import { SceneEditorMount, type ScenePanelTarget } from './scene-editor'
import '@vis/previz-ui/previz.css'
import { TimelineEditor, type TimelineReviewRequest } from '@vis/timeline-ui'
import '@vis/timeline-ui/timeline.css'
import { timelineEditorHost, useTimelineEditorNodes } from './timeline-editor'
// RFC 0027: library shell, media and settings hosts, and per-project panel preferences.
import { GroupIntoSettingDialog, LIBRARY_ASSET_MIME, LibraryPanel, LibraryRunControls, PreviewAssetMetadata, SettingPicker, SettingsHeader, libraryShellMessages, readLibraryPreference, writeLibraryPreference, type LibraryHost, type LibraryTab, type MemoryFocusRequest } from '@vis/library-ui'
import '@vis/library-ui/library.css'
import { libraryCanvasDrop, libraryHost, placeLibraryAsset } from './library-host'
import { createScriptSettingsHost, createSettingsHost } from './library-settings-host'
import { createSeriesProjectHost } from './series-project-host'
import type { ProjectSeriesInput, TimelineReviewCardHost } from '@vis/workbench-ui'
import { useTimelineReview } from './timeline-review'
import { findSkill, skillFolder, skillKey, type CloudCanvasTicket } from '@vis/protocol'
import { useMemorySuggestions } from './memory-suggestions'
import { DESKTOP_HOST } from './cloud-capabilities'
import { kindLabels, refLabel } from './node-labels'
import { createDesktopUploadClient } from './upload-client'
import { createSelectionStore, SelectedMentions, useSelection } from './selection-store'
import { LIBRARY_SHORTCUT, LibraryIcon, RightDock } from './RightDock'
import { PAGE_MIN_WIDTH, TEAM_PANEL_WIDTH, useDockLayout, useSplitFits } from './dock-layout'
// RFC 0064: the first-run guide and its starter sample
import type { GuideActions } from './onboarding/GuideContent'
import { useGuideLayout } from './onboarding/guide-layout'
import { onboardingMessages } from './onboarding/messages'
import { OnboardingCard } from './onboarding/OnboardingCard'
import { OnboardingDockBanner } from './onboarding/OnboardingDockBanner'
import { placedNode } from './onboarding/placement'
import { ProjectSwitcherCoachMark } from './onboarding/ProjectSwitcherCoachMark'
import { SampleRemoveDialog, sampleTarget, type SampleTarget } from './onboarding/SampleRemoveDialog'
import { SampleSession } from './onboarding/SampleSession'
import { useOnboarding } from './onboarding/useOnboarding'

const libraryDropTypes = [LIBRARY_ASSET_MIME]
const statusLabels = (m: typeof messages['en']) => ({ connecting: m.connecting, open: m.connected, closed: m.reconnecting } as const)
let noticeId = 0
/** Not one of the numbered notices, which begin at 1 */
const NOT_CALLED_OFF = 0
const rid = () => `web-${crypto.randomUUID()}`

/** RFC 0062: the panel only knows these four RPCs and where things open, never the daemon's hand-over implementation. */
export function createHandOverHost(rpc: RpcClient, views: Pick<HandOverHost, 'locate' | 'exists' | 'review' | 'thumbnailUrl'>): HandOverHost {
  return {
    plan: sessionId => rpc.call('handOver.plan', { sessionId }),
    start: (sessionId, limits, working, requestId) => rpc.call('handOver.start', { requestId, sessionId, limits, working }),
    end: (handOverId, requestId) => rpc.call('handOver.end', { requestId, handOverId }),
    report: handOverId => rpc.call('handOver.report', { handOverId }),
    ...views,
  }
}

export function nodeRefPreview(node: NodeView | undefined, assetUrl: (id: string) => string, m: typeof messages['en'], nodes: readonly NodeView[] = [], locale: Locale = 'en'): RefPreview {
  const label = refLabel(node, m)
  if (!node || node.kind === 'frame') return { kind: 'missing', label }
  const content = (node.slots.find(slot => slot.slotKey === 'main') ?? node.slots[0])?.content
  if (content?.type === 'script') return { kind: 'script', shots: content.doc.shots.length, assets: content.doc.assets.length, label: node.title ?? label }
  if (content?.type === 'previz') {
    const image = content.doc.panels.find(panel => panel.image)?.image
    return image ? { kind: 'image', src: assetUrl(image), label: node.title ?? m.previz } : { kind: 'text', text: m.previz, label: node.title ?? m.previz }
  }
  if (content?.type === 'scene') {
    const still = content.doc.views[0]?.still
    return still ? { kind: 'image', src: assetUrl(still), label } : { kind: 'text', text: m.scene, label }
  }
  if (content?.type === 'timeline') {
    const summary = timelineSummary(content.doc, locale)
    const exported = latestTimelineExport(node.nodeId, nodes)
    const asset = exported?.slots.find(slot => slot.slotKey === 'main')?.content
    return asset?.type === 'asset' ? { kind: exported?.kind === 'audio' ? 'audio' : 'video', src: assetUrl(asset.assetVersionId), label: `${node.title ?? label} · ${summary}` } : { kind: 'text', text: summary, label: node.title ?? label }
  }
  if (content?.type === 'text') return { kind: 'text', text: content.body, label }
  if (content?.type === 'asset' && node.kind !== 'text' && node.kind !== 'script' && node.kind !== 'timeline' && node.kind !== 'previz' && node.kind !== 'scene') return { kind: node.kind, src: assetUrl(content.assetVersionId), label }
  return { kind: 'empty', nodeKind: node.kind === 'timeline' || node.kind === 'previz' || node.kind === 'scene' ? 'video' : node.kind, label }
}

/** An @ list item: show category, containing frame, and opening text alongside thumbnails to distinguish similar-looking nodes */
function mentionNode(node: NodeView, nodes: Map<string, NodeView>, selected: boolean, m: typeof messages['en']): MentionNode {
  const c = (node.slots.find(slot => slot.slotKey === 'main') ?? node.slots[0])?.content
  const line = c?.type === 'text' ? c.body.replace(/\s+/g, ' ').trim() : ''
  const category = node.category?.trim()
  const label = c?.type === 'text' ? (line ? (line.length > 18 ? `${line.slice(0, 18)}…` : line) : m.emptyText) : `${category ?? ''}${kindLabels(m)[node.kind]}`
  const frame = node.frameId ? nodes.get(node.frameId)?.frame?.title : undefined
  const detail = [c?.type === 'text' ? [category, kindLabels(m)[node.kind]].filter(Boolean).join('') : '', frame ? m.inFrame(frame) : ''].filter(Boolean).join(' · ')
  return { nodeId: node.nodeId, label, detail, selected, title: node.title ?? undefined }
}

export function App({ conn, pluginsAvailable = false, localePreference, onLocaleChange, telemetry, telemetryResolved = false }: { conn: SpaceConnection; pluginsAvailable?: boolean; localePreference: Locale | null; onLocaleChange(locale: Locale | null): Promise<void>; telemetry?: TelemetryChoice | undefined; telemetryResolved?: boolean }) {
  const { locale } = useLocale()
  const pm = useMessages(previzMessages)
  const m = useMessages(messages)
  const sm = useMessages(mySkillsMessages)
  const pkg = useMessages(packageMessages)
  const libraryMessages = useMessages(libraryShellMessages)
  const currentLocale = useRef(locale)
  currentLocale.current = locale
  const currentMessages = useRef(m)
  currentMessages.current = m
  const format = useFormat()
  const view = useSpaceView(conn)
  const viewError = view.error ? describeSpaceError(view.error, locale) : null
  const [settingsOpen, setSettingsOpen] = useState(false)
  const updates = useUpdates()
  const um = useMessages(updateMessages)
  const [settingsSection, setSettingsSection] = useState<'general' | 'guardrails' | 'mySkills' | 'workingHabits' | 'hosting'>()
  const [settingsDraft, setSettingsDraft] = useState<string>()
  const [settingsHabitDraft, setSettingsHabitDraft] = useState<string>()
  const [settingsService, setSettingsService] = useState<{ providerId?: string; add?: boolean }>({})
  const openSettings = useCallback((entry: { section?: typeof settingsSection; draftId?: string; habitDraftId?: string; service?: typeof settingsService } = {}) => {
    setSettingsService(entry.service ?? {}); setSettingsSection(entry.section); setSettingsDraft(entry.draftId); setSettingsHabitDraft(entry.habitDraftId); setSettingsOpen(true)
  }, [])
  const skillDraftHost = useMemo(() => ({
    state: (draftId: string) => conn.rpc.call<MethodResult<'skill.draftState'>>('skill.draftState', { draftId }),
    discard: (draftId: string, expectedRevision: number) => conn.rpc.call('skill.discardDraft', { draftId, expectedRevision }),
    subscribe: (listener: () => void) => conn.rpc.onSkillsChanged?.(listener) ?? (() => {}),
    review: (draftId: string) => openSettings({ section: 'mySkills', draftId }),
  }), [conn])
  // RFC 0057 Phase 3: an Agent's Working habit draft is reviewed and saved only in Settings > Working habits
  const habitDraftHost = useMemo(() => ({
    state: (draftId: string) => conn.rpc.call<MethodResult<'habit.draftState'>>('habit.draftState', { draftId }),
    subscribe: (listener: () => void) => conn.rpc.onHabitsChanged?.(listener) ?? (() => {}),
    review: (draftId: string) => openSettings({ section: 'workingHabits', habitDraftId: draftId }),
  }), [conn])
  const agentModels = useMemo(() => createAgentModelCatalog(kind => conn.rpc.call<MethodResult<'work.agentOptions'>>('work.agentOptions', { agentKind: kind }).then(result => result.models)), [conn])
  const [usageOpen, setUsageOpen] = useState(false)
  const [usage, setUsage] = useState<GenerationUsageData | null>(null)
  const [usageError, setUsageError] = useState('')
  const [previzPanelId, setPrevizPanelId] = useState<string | undefined>()
  const [composerDraft, setComposerDraft] = useState<{ sessionId: string; text: string; seq: number }>()
  const [writingQuote, setWritingQuote] = useState<string>()
  const [scriptShot, setScriptShot] = useState<{ nodeId: string; shotId: string; seq: number }>()
  const [writingId, setWritingId] = useState<string | null>(null)
  // Counts the author's choices of what the writing page shows. One that had to wait for a save gives way to a later one.
  const writingChoice = useRef(0)
  const showWriting = useCallback((nodeId: string | null) => { writingChoice.current++; setWritingId(nodeId) }, [])
  // RFC 0059: the New work dialog, empty or from a file; Turn into a work opens it with a manuscript
  const [newWork, setNewWork] = useState<{ manuscript?: WorkManuscript } | null>(null)
  const [gatherSeriesId, setGatherSeriesId] = useState<string | null>(null)
  const wm = useMessages(workMessages)
  const [writingImportAt, setWritingImportAt] = useState<{ x: number; y: number } | null>(null)
  const [previzId, setPrevizId] = useState<string | null>(null)
  const [sceneRequest, setSceneRequest] = useState<{ nodeId: string; viewId?: string; target?: ScenePanelTarget; proposalId?: string } | null>(null)
  const [timelineId, setTimelineId] = useState<string | null>(null)
  // RFC 0058 1.3: the session card opens the editor straight into a proposal review or Undo Agent edit
  const [timelineReviewRequest, setTimelineReviewRequest] = useState<TimelineReviewRequest>()
  // RFC 0058 2.6: a timed comment opens the editor at its moment; any other way of opening it clears the request
  const [timelineSeek, setTimelineSeek] = useState<{ ms: number; seq: number }>()
  const timelineSeekSeq = useRef(0)
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === ',') { event.preventDefault(); openSettings() }
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  const providers = useMemo(() => view.providers ? { ...view.providers, providers: view.providers.providers.map(provider => localizedProvider(provider, locale)) } : null, [view.providers, locale])
  const nodes = useMemo(() => sortedNodes(view.state), [view.state.nodes])
  const previousDecorations = useRef<ReturnType<typeof nodeDecorations>['byNode'] | undefined>(undefined)
  const deco = useMemo(() => {
    return nodeDecorations(view.state, locale, previousDecorations.current)
  }, [view.state.nodes, view.state.jobs, view.state.mediaTasks, view.state.scriptBatches, view.state.delivered, locale])
  useLayoutEffect(() => { previousDecorations.current = deco.byNode }, [deco.byNode])
  const running = [...view.state.jobs.values()].filter(j => !['succeeded', 'failed', 'unknown', 'cancelled'].includes(j.status)).length
  const sessions = useMemo(() => [...view.state.sessions.values()].filter(session => !session.workItemId || !view.work.deletedIds.has(session.workItemId)).sort((a, b) => a.createdAt - b.createdAt), [view.state.sessions, view.work.deletedIds])
  const spaceId = view.space?.spaceId
  const isWork = view.space?.kind === 'work'
  // The sample runs nothing and has no suggestions, sessions or skills, so whatever reads those for a project stays quiet on it
  const isSample = isSampleOpen(view)
  const inProject = view.ready && !isSample
  const home = useHomeOverlay(inProject ? spaceId : undefined, nodes)
  const generationSettings = useMemo(() => ({ catalog: providers, spaceId: spaceId ?? '', onManage: (section?: 'hosting') => {
    openSettings({ section })
  } }), [providers, spaceId])
  useEffect(() => {
    if (!view.ready) { setUsage(null); return }
    let current = true
    const refresh = () => conn.rpc.call<GenerationUsageData>('generation.usage', {}).then(result => {
      if (current) { setUsage(result); setUsageError('') }
    }, error => { if (current) setUsageError(m.usageFailed(describeError(error, locale))) })
    void refresh()
    const timer = setInterval(() => void refresh(), 60_000)
    return () => { current = false; clearInterval(timer) }
  }, [conn, view.ready, view.state.jobs, view.providers, view.projects, spaceId, usageOpen, locale, m])
  const assetUrl = useCallback(
    (assetVersionId: string) => `/assets/${encodeURIComponent(spaceId ?? '')}/${encodeURIComponent(assetVersionId)}?t=${encodeURIComponent(conn.token)}`,
    [spaceId, conn.token],
  )

  const posterUrl = useCallback(
    (assetVersionId: string) => `/previews/${encodeURIComponent(spaceId ?? '')}/${encodeURIComponent(assetVersionId)}/poster?t=${encodeURIComponent(conn.token)}`,
    [spaceId, conn.token],
  )
  const thumbnailUrl = useCallback((id: string) => posterUrl(id).replace('/poster?', '/thumbnail?'), [posterUrl])
  // RFC 0051 amendment: read-only images in the session's project or working directory, by opaque handle
  const localImageUrl = useCallback(
    (handle: string) => `/local-images/${encodeURIComponent(spaceId ?? '')}/${encodeURIComponent(handle)}?t=${encodeURIComponent(conn.token)}`,
    [spaceId, conn.token],
  )
  const onAssetVersionsChanged = useCallback((listener: (assetIds: readonly string[]) => void) => conn.onEvent?.(event => {
    if (event.type === 'asset.versionAdded' || event.type === 'asset.updated') listener([event.entityId])
  }) ?? (() => {}), [conn])
  const scriptSettingsHost = useMemo(() => createScriptSettingsHost(conn, assetUrl), [conn, assetUrl])
  // The canvas is memoized: a render function made inline would render it again with every App render
  const renderScriptSettingPicker = useCallback((props: Omit<ComponentProps<typeof SettingPicker>, 'host'>) => <SettingPicker host={scriptSettingsHost} {...props} />, [scriptSettingsHost])
  const seriesProjectHost = useMemo(() => createSeriesProjectHost(conn), [conn])

  const [notices, setNotices] = useState<Notice[]>([])
  const dismiss = useCallback((id: number) => setNotices(list => list.filter(n => n.id !== id)), [])
  const notify = useCallback((n: Omit<Notice, 'id'>) => {
    const id = ++noticeId
    setNotices(list => pushNotice(list, { ...n, id }))
    // Keep notices containing drafts until the user closes them
    if (!n.copy) setTimeout(() => dismiss(id), n.durationMs ?? 6000)
  }, [dismiss])
  const dismissNoticeKey = useCallback((key: string) => setNotices(list => list.filter(n => n.key !== key)), [])
  const fail = useCallback((what: () => string) => (error: unknown) => notify({ kind: 'error', text: currentMessages.current.failed(what(), describeError(error, currentLocale.current)) }), [notify])

  // RFC 0055: the cloud account and Team inbox ride on the local connection; a cloud project's canvas gets its own.
  const cmNow = useMessages(cloudCanvasMessages)
  const cm = useRef(cmNow)
  cm.current = cmNow
  const [cloudCanvas, setCloudCanvas] = useState<{ conn: SpaceConnection; projectId: string; name: string } | null>(null)
  const plugins = usePlugins(conn, pluginsAvailable && !cloudCanvas)
  usePluginTheme(activePluginTheme(plugins?.catalog)?.colors)
  const pluginRuntime = usePluginRuntime(conn, plugins?.catalog)
  const cloudCanvasRef = useRef(cloudCanvas)
  cloudCanvasRef.current = cloudCanvas
  const cloudRef = useRef<CloudConnection>(undefined)
  const closeCloudCanvas = useCallback(() => {
    // A ticket still in flight must not pull the author back into the cloud after they left it.
    cloudRef.current?.cancelOpen()
    cloudCanvasRef.current?.conn.close?.()
    cloudCanvasRef.current = null
    setCloudCanvas(null)
  }, [])
  const [cloud, setCloud] = useState<CloudConnection>()
  useEffect(() => {
    const connection: CloudConnection = new CloudConnection({
      call: (method, params) => conn.rpc.call(method, params),
      // A plain new-window request: the browser opens a tab, and the desktop shell hands http(s) to the system browser.
      openExternal: url => { window.open(url, '_blank', 'noopener,noreferrer') },
      openCanvas: (ticket: CloudCanvasTicket, projectId: string) => {
        // Tear the previous cloud canvas down first so a late close or reply from it can never touch the new one.
        cloudCanvasRef.current?.conn.close?.()
        const name = connection.getSnapshot().projects.find(project => project.id === projectId)?.name ?? projectId
        const next = openSpace('', () => currentLocale.current, { ...ticket, project: { spaceId: projectId, name, rootPath: '' } })
        cloudCanvasRef.current = { conn: next, projectId, name }
        setCloudCanvas(cloudCanvasRef.current)
      },
      openCanvasFailed: (_projectId, error) => notify({ kind: 'error', text: cm.current.openFailed(describeError(error, currentLocale.current)) }),
    })
    cloudRef.current = connection
    setCloud(connection)
    const offOpen = conn.onOpen?.(() => { void connection.refresh() })
    const offNotification = conn.onNotification?.(method => connection.notify(method))
    if (conn.getView().status === 'open') void connection.refresh()
    return () => {
      offOpen?.()
      offNotification?.()
      connection.dispose()
      if (cloudRef.current === connection) cloudRef.current = undefined
      cloudCanvasRef.current?.conn.close?.()
      cloudCanvasRef.current = null
      setCloudCanvas(null)
    }
  }, [conn, notify])
  const cloudState = useCloudConnection(cloud ?? INERT_CLOUD)
  // W4 §6.2: Desktop uploads to a cloud project through studiod, which holds the device bearer; the renderer never does.
  const cloudProjectId = cloudCanvas?.projectId
  const cloudUploads = useMemo(() => cloudProjectId ? createDesktopUploadClient(conn.rpc, cloudProjectId, { token: conn.token }) : undefined, [conn, cloudProjectId])
  const cloudSignedIn = !!cloud && cloudState.status.configured && cloudState.status.signedIn
  // Losing the account ends any open cloud project at once: its socket, media key and collaboration go immediately.
  // Pressing Sign out closes it with a notice. Losing the account any other way (a device revoked on the web, an
  // expired session) keeps the project's final card on screen until the author leaves it, so nothing vanishes
  // unexplained; a project whose access already ended keeps that reason (W3-QA-01).
  // cloudCanvas is a dependency too: a canvas that opens after the account went away ends again at once.
  const signOutRequested = cloudState.signOutRequested === true
  // Also when no cloud project is open: unsaved labels typed under this account must not wait for the next one
  useEffect(() => { if (!cloudSignedIn) endCloudDrafts() }, [cloudSignedIn])
  useEffect(() => {
    if (cloudSignedIn || !cloudCanvas) return
    if (signOutRequested) {
      const name = cloudCanvas.name
      closeCloudCanvas()
      notify({ kind: 'info', text: cm.current.signedOutClosed(name) })
    } else cloudCanvas.conn.end?.('signed_out')
  }, [cloudSignedIn, cloudCanvas, signOutRequested, closeCloudCanvas, notify])
  // W4 §6.3: moving the local project into a cloud team, or downloading the open cloud project, through studiod.
  const [cloudPackage, setCloudPackage] = useState<{ kind: 'upload'; spaceId: string; name: string } | { kind: 'download'; projectId: string; name: string } | null>(null)
  const closeCloudPackage = useCallback(() => setCloudPackage(null), [])
  // Both need the account; a transfer already running carries on in studiod and its dialog resumes it when reopened.
  useEffect(() => { if (!cloudSignedIn) setCloudPackage(null) }, [cloudSignedIn])
  const teamUnread = teamUnreadCount(cloudState.inbox)
  const [teamOpen, setTeamOpen] = useState(false)
  useEffect(() => { if (!cloudSignedIn) setTeamOpen(false) }, [cloudSignedIn])
  const reconnectCloud = useCallback(() => {
    const projectId = cloudCanvasRef.current?.projectId
    if (projectId && cloud && cloudSignedIn) void cloud.openProject(projectId)
  }, [cloud, cloudSignedIn])
  // Anything that switches the local project (the Work inbox, usage, a new project) also leaves the cloud project.
  const localSpaceId = view.space?.spaceId
  const previousLocalSpaceId = useRef(localSpaceId)
  useEffect(() => {
    if (previousLocalSpaceId.current !== localSpaceId && cloudCanvasRef.current) closeCloudCanvas()
    previousLocalSpaceId.current = localSpaceId
  }, [localSpaceId, closeCloudCanvas])
  const selectLocalProject = useCallback(async (id: string) => {
    closeCloudCanvas()
    await conn.selectProject(id)
  }, [conn, closeCloudCanvas])
  // The sessions beside the writing page can lead away from it, so what they open waits for its draft to be saved
  const writingFlush = useRef<(() => Promise<boolean>) | null>(null)
  const bindWritingFlush = useCallback((flush: (() => Promise<boolean>) | null) => { writingFlush.current = flush }, [])
  // Apart from selectLocalProject: a jump (below) counts on that one switching at once
  const selectProjectFromSessions = useCallback(async (id: string) => {
    // A conflict holds the switch, with its bar showing on the page
    if (writingFlush.current && conn.getView().space?.spaceId !== id && !await writingFlush.current()) return
    await selectLocalProject(id)
  }, [conn, selectLocalProject])
  const [deletingProject, setDeletingProject] = useState<{ spaceId: string; name: string; requestId: string; plan: MethodResult<'space.deletePlan'> | null; loading: boolean; busy: boolean; error: string } | null>(null)
  // RFC 0054: project packages.
  const [packageDialog, setPackageDialog] = useState<{ kind: 'export'; spaceId: string; name: string } | { kind: 'import' } | null>(null)
  const openExport = (spaceId: string) => {
    const project = conn.getView().projects.find(project => project.spaceId === spaceId)
    if (project) setPackageDialog({ kind: 'export', spaceId, name: project.name })
  }
  const planProjectDelete = async (spaceId: string) => {
    const project = conn.getView().projects.find(project => project.spaceId === spaceId)
    if (!project) return
    const requestId = rid()
    setDeletingProject({ spaceId, name: project.name, requestId, plan: null, loading: true, busy: false, error: '' })
    try {
      const plan = await conn.rpc.call<MethodResult<'space.deletePlan'>>('space.deletePlan', { spaceId })
      setDeletingProject(previous => previous?.requestId === requestId ? { ...previous, plan, loading: false } : previous)
    } catch (error) { setDeletingProject(previous => previous?.requestId === requestId ? { ...previous, loading: false, error: m.deletePlanFailed(describeError(error, locale)) } : previous) }
  }
  const deleteProject = async () => {
    if (!deletingProject?.plan || deletingProject.busy || deletingProject.loading) return
    const project = deletingProject
    setDeletingProject({ ...project, busy: true, error: '' })
    try {
      const result = await conn.rpc.call<MethodResult<'space.delete'>>('space.delete', { requestId: project.requestId, spaceId: project.spaceId })
      setDeletingProject(null)
      notify({ kind: 'info', text: m.projectDeleted(project.name) })
      const billed = result.cancelledJobs.filter(job => !job.providerCancelled).length
      if (billed) notify({ kind: 'info', text: m.billedJobs(format.number(billed)) })
      await conn.refreshProjects().catch(fail(() => currentMessages.current.refreshProjects))
    } catch (error) { setDeletingProject(previous => previous?.requestId === project.requestId ? { ...previous, busy: false, error: m.deleteFailed(describeError(error, locale)) } : previous) }
  }
  const canvasHistory = useCanvasHistory({
    conn, notify,
    // An open cloud project handles its own undo and redo; the hidden local project must never receive them.
    enabled: !cloudCanvas && view.ready && !timelineId && !previzId && !sceneRequest && !writingId && !writingImportAt,
    ignores: target => target instanceof HTMLElement && !!target.closest('.vis-tl-editor, .library-panel, .library-dialog'),
  })

  // -- Sessions --
  const [openSessionId, setOpenSessionId] = useState<string | null>(null)
  const [scriptRequests, setScriptRequests] = useState<ScriptRequestRecord[]>([])
  const previousScriptDecorations = useRef<ReturnType<typeof withScriptDecorations> | undefined>(undefined)
  const scriptDecorations = useMemo(() => {
    return withScriptDecorations(nodes, view.state.sessions, deco.byNode, scriptRequests, view.talk.transcripts, previousScriptDecorations.current)
  }, [nodes, view.state.sessions, deco.byNode, scriptRequests, view.talk.transcripts])
  useLayoutEffect(() => { previousScriptDecorations.current = scriptDecorations }, [scriptDecorations])
  // One right dock holds Library and Sessions; its layout is remembered per project
  const [dock, updateDock, dockOwner] = useDockLayout(spaceId)
  const showSessions = useCallback(() => updateDock({ open: true, tab: 'sessions' }), [updateDock])
  const selectSession = (sessionId: string | null) => { setOpenSessionId(sessionId); if (sessionId) showSessions() }
  // Selection lives outside App's state so a click on the canvas renders only what reads it (selection-store.tsx)
  const [selection] = useState(createSelectionStore)
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number } | { nodeIds: string[]; seq: number }>()
  const timelineUpload = useRef<HTMLInputElement>(null)
  // RFC 0059 1C: the Works shelf restores a picked backup as a new work and opens it
  const backupPicker = useRef<HTMLInputElement>(null)
  const backupCopy = useMessages(workExportMessages)
  const restoreWork = useCallback(async (file: File) => {
    const restored = await uploadWorkBackup(conn.token, file, `work-backup-${crypto.randomUUID()}`)
    notify({ kind: 'info', text: backupCopy.restored(restored.name) })
    // The work exists from here on, so a failure to open it must not read as a failed restore
    await conn.refreshProjectsToOpen().then(() => selectLocalProject(restored.spaceId)).catch(fail(() => currentMessages.current.switchProject))
  }, [conn, notify, fail, backupCopy, selectLocalProject])
  const timelineReturnFocus = useRef<string | null>(null)
  const closeWriting = useCallback(() => { showWriting(null); requestAnimationFrame(() => { document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(timelineReturnFocus.current ?? '')}"]`)?.focus({ preventScroll: true }) }) }, [])
  const closeWritingImport = useCallback(() => setWritingImportAt(null), [])
  const closePreviz = useCallback(() => {
    setPrevizId(null)
    requestAnimationFrame(() => {
      const target = [...document.querySelectorAll<HTMLElement>('.react-flow__node')].find(element => element.getAttribute('data-id') === timelineReturnFocus.current)
      target?.focus({ preventScroll: true })
    })
  }, [])
  const closeScene = useCallback(() => {
    setSceneRequest(null)
    if (sceneRequest?.target && conn.getView().state.nodes.has(sceneRequest.target.nodeId)) {
      setPrevizPanelId(sceneRequest.target.panelId)
      setPrevizId(sceneRequest.target.nodeId)
      return
    }
    requestAnimationFrame(() => {
      const target = [...document.querySelectorAll<HTMLElement>('.react-flow__node')].find(element => element.getAttribute('data-id') === timelineReturnFocus.current)
      target?.focus({ preventScroll: true })
    })
  }, [conn, sceneRequest])
  const closeTimeline = useCallback(() => {
    setTimelineId(null)
    setTimelineReviewRequest(undefined)
    setTimelineSeek(undefined)
    requestAnimationFrame(() => {
      const target = [...document.querySelectorAll<HTMLElement>('.react-flow__node')].find(element => element.getAttribute('data-id') === timelineReturnFocus.current)
      target?.focus({ preventScroll: true })
    })
  }, [])
  useEffect(() => { setTimelineId(null); setTimelineSeek(undefined); setPrevizId(null); setSceneRequest(null); showWriting(null); setWritingImportAt(null); setScriptShot(undefined) }, [spaceId])
  const scenes = useSceneProposals(conn, view.space?.spaceId, inProject)
  const organizeSuggestions = useOrganizeProposals(conn, spaceId, inProject && view.status === 'open')
  const [organizePreviewRequest, setOrganizePreviewRequest] = useState<{ proposalId: string; seq: number }>()
  const organizeSessionTitles = useMemo(() => new Map([...view.state.sessions.values()].map(session => [session.sessionId, session.title])), [view.state.sessions])
  useEffect(() => {
    for (const id of new Set(organizeSuggestions.pending.map(proposal => proposal.sessionId))) {
      if (!view.state.sessions.has(id)) void conn.loadSession(id).catch(() => {})
    }
  }, [conn, organizeSuggestions.pending, view.state.sessions])
  useEffect(() => setOrganizePreviewRequest(undefined), [spaceId])
  const sceneProposalHost = useMemo(() => ({
    state: (proposalId: string) => scenes.byId.get(proposalId),
    resolve: async (slotId: string, action: 'accept' | 'reject', changes: SceneChangeRef[]) => {
      if (spaceId) scenes.update(await resolveSceneProposal(conn, spaceId, locale, slotId, action, changes))
    },
    open: (proposal: SceneProposal) => setSceneRequest({ nodeId: proposal.nodeId, proposalId: proposal.proposalId }),
  }), [conn, spaceId, locale, scenes.update, scenes.byId])
  const timelineReview = useTimelineReview(conn, view.space?.spaceId, inProject)
  const timelineReviewCardHost = useMemo<TimelineReviewCardHost>(() => {
    const open = (nodeId: string, request: { proposalId: string } | { operationId: string }) => {
      timelineReturnFocus.current = nodeId
      setTimelineReviewRequest(previous => ({ ...request, seq: (previous?.seq ?? 0) + 1 }))
      setTimelineSeek(undefined)
      setTimelineId(nodeId)
    }
    return {
      proposals: sessionId => timelineReview.bySession.proposals.get(sessionId) ?? [],
      edits: sessionId => timelineReview.bySession.edits.get(sessionId) ?? [],
      nodeTitle: nodeId => conn.getView().state.nodes.get(nodeId)?.title ?? undefined,
      slotRevision: slotId => {
        for (const node of conn.getView().state.nodes.values()) {
          const slot = node.slots.find(slot => slot.slotId === slotId)
          if (slot) return slot.revision
        }
        return undefined
      },
      images: timelineReview.images,
      reject: async proposalId => { await conn.rpc.call('timeline.proposal.resolve', { requestId: `timeline-review-${crypto.randomUUID()}`, proposalId, action: 'reject' }) },
      review: proposal => open(proposal.nodeId, { proposalId: proposal.id }),
      undo: edit => open(edit.nodeId, { operationId: edit.operationId }),
      hide: timelineReview.hide,
    }
  }, [conn, timelineReview.bySession, timelineReview.images, timelineReview.hide])
  const writing = useWritingProposals(conn, view.space?.spaceId, inProject)
  const openSuggestions = useRef(writing.proposals)
  openSuggestions.current = writing.proposals
  const writingNode = writingId ? view.state.nodes.get(writingId) : undefined
  const previzNode = previzId ? view.state.nodes.get(previzId) : undefined
  const sceneNode = sceneRequest ? view.state.nodes.get(sceneRequest.nodeId) : undefined
  const sceneEditorProposals = useSceneProposalsForNode(scenes.proposals, sceneNode?.nodeId)
  useEffect(() => { if (sceneRequest && view.ready && !sceneNode) closeScene() }, [sceneRequest, view.ready, sceneNode, closeScene])
  const timelineNode = timelineId ? view.state.nodes.get(timelineId) : undefined
  // RFC 0053: everything below is inert unless the host announced collaboration.
  const modalEditingId = timelineNode?.nodeId ?? previzNode?.nodeId ?? sceneNode?.nodeId ?? writingNode?.nodeId ?? null
  const modalEditing = useMemo(() => modalEditingId ? { nodeId: modalEditingId } : null, [modalEditingId])
  const openTimelineAt = useCallback((nodeId: string, ms: number) => {
    timelineReturnFocus.current = nodeId
    setTimelineReviewRequest(undefined)
    setTimelineSeek({ ms, seq: ++timelineSeekSeq.current })
    setTimelineId(nodeId)
  }, [])
  const collaboration = useCollaborationUI({
    conn, view, selected: useSelection(selection, view.collaboration === true), editing: modalEditing,
    nodeLabel: node => refLabel(node, currentMessages.current),
    onFocusNode: nodeId => setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })),
    onOpenTimeline: openTimelineAt,
    onError: text => notify({ kind: 'error', text }),
  })
  const [sessionRefs, setSessionRefs] = useState<Record<string, string[]>>({})
  const attachments = useAttachments(openSessionId, async file => {
    if (!spaceId) throw new Error(m.selectProject)
    const res = await fetch(`/upload?t=${encodeURIComponent(conn.token)}&space=${encodeURIComponent(spaceId)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file })
    const json = await res.json()
    if (!res.ok) throw new RpcError(json.error?.code ?? 'unavailable', json.error?.message ?? `HTTP ${res.status}`, json.error?.data ?? json.error)
    return json as MethodResult<'asset.import'>
  })
  const refs = openSessionId ? sessionRefs[openSessionId] ?? [] : []
  const setRefs = (update: string[] | ((value: string[]) => string[])) => { if (openSessionId) setSessionRefs(current => ({ ...current, [openSessionId]: typeof update === 'function' ? update(current[openSessionId] ?? []) : update })) }
  const [loadedSkills, setSkills] = useState<SkillOption[] | null>(null)
  const skills = loadedSkills ?? []
  const [skillManager, setSkillManager] = useState<{ spaceId: string; importOpen: boolean } | null>(null)
  const refreshSkills = useCallback(async () => {
    if (!spaceId || isSample) return
    const result = await conn.rpc.call<MethodResult<'fs.listSkills'>>('fs.listSkills', { spaceId })
    if (conn.getView().space?.spaceId === spaceId) setSkills(result.skills ?? [])
  }, [conn, spaceId, isSample])
  const onRefreshSkills = useCallback(() => { void refreshSkills().catch(fail(() => currentMessages.current.readSkills)) }, [refreshSkills, fail])
  useEffect(() => conn.rpc.onSkillsChanged?.(onRefreshSkills), [conn, onRefreshSkills])
  const skillActions = useMemo<SkillManagerActions>(() => {
    const target = skillManager?.spaceId
    const normalizeStage = (result: MethodResult<'skill.stage'>): MethodResult<'skill.stage'> => {
      if (!result.stagingId) throw new Error(m.missingStaging)
      return { ...result, source: result.source ?? '', candidates: (result.candidates ?? []).map(candidate => ({ ...candidate, description: candidate.description ?? '', fileCount: candidate.fileCount ?? 0, bytes: candidate.bytes ?? 0, executables: candidate.executables ?? [], exists: candidate.exists ?? false })), skipped: result.skipped ?? [] }
    }
    return {
      list: async (id = target) => {
        const result = await conn.rpc.call<MethodResult<'skill.list'>>('skill.list', { spaceId: id })
        return { skillsPath: result.skillsPath ?? '', skills: result.skills ?? [], problems: result.problems ?? [], globals: result.globals ?? [] }
      },
      projects: async () => (await conn.rpc.call<MethodResult<'space.list'>>('space.list', {})).spaces ?? [],
      folder: async () => {
        const result = await pickDirectory(conn.rpc)
        if (result.unsupported) throw new Error(m.unsupportedFolder)
        if (!result.path) return
        return normalizeStage(await conn.rpc.call<MethodResult<'skill.stage'>>('skill.stage', { spaceId: target, path: result.path }))
      },
      upload: async file => {
        const res = await fetch(`/upload?t=${encodeURIComponent(conn.token)}&space=${encodeURIComponent(target ?? '')}&name=${encodeURIComponent(file.name)}&kind=skill`, { method: 'POST', body: file })
        const json = await res.json()
        if (!res.ok) throw new RpcError(json.error?.code ?? 'unavailable', json.error?.message ?? `HTTP ${res.status}`, json.error?.data ?? json.error)
        return normalizeStage(json)
      },
      stage: async input => normalizeStage(await conn.rpc.call<MethodResult<'skill.stage'>>('skill.stage', { ...input, spaceId: target })),
      import: async input => {
        const result = await conn.rpc.call<MethodResult<'skill.import'>>('skill.import', { ...input, spaceId: target })
        return { imported: result.imported ?? [], replaced: result.replaced ?? [] }
      },
      discard: async stagingId => { await conn.rpc.call('skill.discard', { stagingId }) },
      remove: skill => conn.rpc.call<MethodResult<'skill.remove'>>('skill.remove', { spaceId: target, name: skill.name, ...(skill.hash ? { dir: skillFolder(skill), expectedHash: skill.hash, origin: skill.copy ? { skillId: skill.copy.skillId, version: skill.copy.version } : null } : {}) }),
      use: async ({ skillId, version }) => { if (target) await conn.rpc.call('skill.use', { requestId: rid(), spaceId: target, skillId, version }) },
      manage: () => { setSkillManager(null); openSettings({ section: 'mySkills' }) },
      reveal: async () => {
        const result = await conn.rpc.call<MethodResult<'fs.reveal'>>('fs.reveal', { spaceId: target, skills: true })
        if (!result.revealed) notify({ kind: 'info', text: m.skillPath(result.path ?? '') })
      },
      subscribe: listener => conn.rpc.onSkillsChanged?.(listener) ?? (() => {}),
      changed: refreshSkills,
      notice: text => notify({ kind: 'info', text }),
    }
  }, [conn, skillManager?.spaceId, refreshSkills, notify, m])
  const [sessionSkills, setSessionSkills] = useState<Record<string, SkillOption[]>>({})
  const chosenSkills = openSessionId ? sessionSkills[openSessionId] ?? [] : []
  // A choice is a name: it follows an edit or a project override to the skill that now answers to it, and says so when none does
  const selectedSkills = chosenSkills.map(chosen => findSkill(skills, chosen.name) ?? (loadedSkills ? { ...chosen, missing: true } : chosen))
    .filter((skill, index, all) => all.findIndex(other => skillKey(other.name) === skillKey(skill.name)) === index)
  const setSelectedSkills = (update: SkillOption[] | ((value: SkillOption[]) => SkillOption[])) => { if (openSessionId) setSessionSkills(current => ({ ...current, [openSessionId]: typeof update === 'function' ? update(current[openSessionId] ?? []) : update })) }
  useEffect(() => { setOpenSessionId(null); selection.set([]); setSessionRefs({}); setSessionSkills({}); setSkills(null); setFocusRequest(undefined) }, [spaceId])
  useEffect(() => {
    if (!openSessionId) return
    conn.loadTranscript(openSessionId).catch(fail(() => currentMessages.current.readTranscript))
    return () => conn.closeTranscript(openSessionId)
  }, [openSessionId, conn, fail])
  useEffect(() => {
    let current = true
    setSkills(null)
    if (spaceId && inProject) conn.rpc.call<{ skills: SkillOption[] }>('fs.listSkills', { spaceId }).then(result => { if (current) setSkills(result.skills ?? []) }, fail(() => currentMessages.current.readSkills))
    return () => { current = false }
  }, [spaceId, conn, inProject, fail])

  const work = useWorkUI({ conn, view, notify, activeSessionId: openSessionId, selectProject: selectProjectFromSessions, canvasOnly: isSample,
    openSession: selectSession,
    closeSession: () => setOpenSessionId(null),
    focusNode: nodeId => { setFocusRequest(request => ({ nodeId, seq: (request?.seq ?? 0) + 1 })) },
    locateChanges,
    openSettings: () => openSettings({ section: 'guardrails' }),
  })
  const organizeProposalHost = useMemo(() => ({
    state: (proposalId: string) => organizeSuggestions.byId.get(proposalId),
    open: (proposalId: string) => {
      work.showCanvas()
      setOrganizePreviewRequest(previous => ({ proposalId, seq: (previous?.seq ?? 0) + 1 }))
    },
  }), [organizeSuggestions.byId, work.showCanvas])
  const locateRequest = useRef(0)
  async function locateChanges(workItemId: string) {
    const item = conn.getView().work.items.get(workItemId)
    if (!item) return
    const request = ++locateRequest.current
    work.showCanvas()
    await selectLocalProject(item.spaceId)
    const changed = await conn.rpc.call<MethodResult<'work.changes'>>('work.changes', { spaceId: item.spaceId, workItemId })
    if (request !== locateRequest.current || !conn.getView().ready || conn.getView().space?.spaceId !== item.spaceId) return
    const nodeIds = [...new Set(changed.changes.map(change => change.nodeId))].filter(id => conn.getView().state.nodes.has(id))
    if (nodeIds.length) setFocusRequest(previous => ({ nodeIds, seq: (previous?.seq ?? 0) + 1 }))
    else notify({ kind: 'info', text: m.nodesGone })
  }
  const scriptSessions = useMemo(() => sessions.map(session => ({
    sessionId: session.sessionId, title: session.title, agentKind: session.agentKind,
    archived: !!session.workItemId && (!view.work.items.has(session.workItemId) || !!view.work.items.get(session.workItemId)?.archivedAt),
  })), [sessions, view.work.items])
  const operations = useMemo(() => generationOperations(view.providers), [view.providers])
  const historySource = useMemo(() => ({ subscribe: conn.subscribe, getSnapshot: () => conn.getView().state }), [conn])
  const actions = useCanvasCallbacks(conn, notify, spaceId, {
    dismissNotice: dismissNoticeKey,
    agents: view.agents,
    locale,
    openSession: selectSession,
    focus: nodeId => setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })),
    openPreviz: (nodeId, panelId) => { timelineReturnFocus.current = nodeId; setPrevizPanelId(panelId); setPrevizId(nodeId) },
    openScene: nodeId => { timelineReturnFocus.current = nodeId; setSceneRequest({ nodeId }) },
    previzDraft: (nodeId, text) => {
      if (!openSessionId) { notify({ kind: 'info', text: m.openSession }); return }
      setRefs(previous => [...new Set([...previous, nodeId])])
      setComposerDraft(previous => ({ sessionId: openSessionId, text, seq: (previous?.seq ?? 0) + 1 }))
      showSessions()
    },
    openWriting: (nodeId, quote) => { timelineReturnFocus.current = nodeId; setWritingQuote(quote); showWriting(nodeId) },
    importWriting: at => setWritingImportAt(at),
    // Settings, where the Agent's setting proposals wait for the author
    openLibrary: () => showLibrary('settings'),
    openTimeline: nodeId => {
      timelineReturnFocus.current = nodeId
      setTimelineReviewRequest(undefined)
      setTimelineSeek(undefined)
      setTimelineId(nodeId)
    },
    record: record => setScriptRequests(previous => [...previous.slice(-199), record]),
    selection: ids => selection.set(ids),
    reference: ids => {
      if (openSessionId) { setRefs(r => [...new Set([...r, ...ids])]); showSessions() }
      else notify({ kind: 'info', text: m.openSession })
    },
  })
  const applyOps = useRef<(ops: CanvasOp[]) => Promise<void>>(async () => {})
  applyOps.current = ops => actions.onApply!(ops)
  const timelineTask = useMemo(() => [...view.state.mediaTasks.values()]
    .filter(task => task.nodeId === timelineId && task.operation === 'timeline.export')
    .sort((a, b) => b.createdAt - a.createdAt)[0], [view.state.mediaTasks, timelineId])
  // RFC 0058 1.4: the newest editable export, so its progress reaches the open export dialog
  const timelineInterchangeTask = useMemo(() => [...view.state.mediaTasks.values()]
    .filter(task => task.nodeId === timelineId && task.operation === 'timeline.exportInterchange')
    .sort((a, b) => b.createdAt - a.createdAt)[0], [view.state.mediaTasks, timelineId])
  const timelineNodes = useTimelineEditorNodes(timelineNode, nodes)
  const timelineWriter = timelineNode?.slots.find(slot => slot.slotKey === 'main')?.writer
  const sourceStatus = useSourceStatus(conn, spaceId, inProject && !isWork && !cloudCanvas, nodes)
  const [sourceDialog, setSourceDialog] = useState<{ kind: 'compare' | 'attach'; nodeId: string } | null>(null)
  useEffect(() => { setSourceDialog(null) }, [spaceId])
  const srcM = useMessages(sourceMessages)
  // RFC 0059 W2-1: where to land in the space being opened. Held in memory and used at most once; a failed switch or
  // another space becoming current drops it, so it never applies to the wrong project.
  const [jump, setJump] = useState<{ spaceId: string; shot?: ShotTarget; passage?: PassageTarget } | null>(null)
  const jumpTo = useCallback((target: NonNullable<typeof jump>) => {
    setJump(target.shot || target.passage ? target : null)
    void selectLocalProject(target.spaceId).catch(error => {
      setJump(current => current === target ? null : current)
      notify({ kind: 'error', text: describeError(error, locale) })
    })
  }, [selectLocalProject, notify, locale])
  const openProject = useCallback((spaceId: string, target?: ShotTarget) => jumpTo({ spaceId, ...(target ? { shot: target } : {}) }), [jumpTo])
  const passageShown = useCallback(() => setJump(null), [])
  // After the effects above that reset the editors and the focus request for a new space
  useEffect(() => {
    if (!jump) return
    if (jump.spaceId !== spaceId) { setJump(null); return }
    if (!view.ready || !jump.shot) return
    const { scriptNodeId, shotId } = jump.shot
    setJump(null)
    const script = view.state.nodes.get(scriptNodeId)
    if (!script?.slots.some(slot => slot.content.type === 'script' && slot.content.doc.shots.some(shot => shot.id === shotId))) {
      notify({ kind: 'info', text: srcM.shotGone })
      return
    }
    work.showCanvas()
    setScriptShot(previous => ({ nodeId: scriptNodeId, shotId, seq: (previous?.seq ?? 0) + 1 }))
    setFocusRequest(previous => ({ nodeId: scriptNodeId, seq: (previous?.seq ?? 0) + 1 }))
  }, [jump, spaceId, view.ready])
  // RFC 0059: a copy is edited in its work, on the chapter it came from, at the passage when one is open
  const openSourceWork = useCallback((nodeId: string, quote?: string) => {
    const source = conn.getView().state.nodes.get(nodeId)?.source
    if (!source) return
    try { localStorage.setItem(`vis.work.open.${source.workId}`, source.chapterId) } catch { /* The work opens on its first chapter instead */ }
    jumpTo({ spaceId: source.workId, ...(quote ? { passage: { workId: source.workId, chapterId: source.chapterId, quote } } : {}) })
  }, [conn, jumpTo])
  const onSourceCopy = useCallback((nodeId: string, action: 'compare' | 'attach' | 'openWork') => {
    if (action === 'openWork') openSourceWork(nodeId)
    else setSourceDialog({ kind: action, nodeId })
  }, [openSourceWork])
  const writingDecorations = useMemo(() => {
    const result = new Map(scriptDecorations)
    for (const copy of sourceStatus.copies.values()) {
      const previous = result.get(copy.nodeId) ?? { running: 0, problems: [] }
      result.set(copy.nodeId, { ...previous, sourceCopy: { state: copy.state, latestRevision: copy.latestRevision } })
    }
    for (const proposal of writing.proposals) {
      const previous = result.get(proposal.nodeId) ?? { running: 0, problems: [] }
      result.set(proposal.nodeId, { ...previous, writingEdits: (previous.writingEdits ?? 0) + proposal.edits.filter(edit => edit.status === 'pending' || edit.status === 'stale').length })
    }
    for (const proposal of scenes.proposals) {
      const previous = result.get(proposal.nodeId) ?? { running: 0, problems: [] }
      if (proposal.changes.some(change => change.status === 'pending')) result.set(proposal.nodeId, { ...previous, sceneProposals: (previous.sceneProposals ?? 0) + 1 })
    }
    if (scriptShot) result.set(scriptShot.nodeId, { ...(result.get(scriptShot.nodeId) ?? { running: 0, problems: [] }), scriptShot })
    return result
  }, [scriptDecorations, writing.proposals, scriptShot, scenes.proposals, sourceStatus.copies])
  const timelineWriterTitle = timelineWriter?.actor === 'agent' && timelineWriter.sessionId ? view.state.sessions.get(timelineWriter.sessionId)?.title : undefined
  const timelineHost = useMemo(() => timelineNode && view.ready ? timelineEditorHost({
    conn, node: timelineNode, nodes: timelineNodes, actions, locale, notify, reviewRequest: timelineReviewRequest, seekRequest: timelineSeek,
    close: closeTimeline,
    focus: nodeId => { timelineReturnFocus.current = nodeId; setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })) },
    upload: () => timelineUpload.current?.click(),
  }) : null, [conn, timelineNode, timelineNodes, actions, locale, notify, closeTimeline, view.ready, spaceId, timelineTask, timelineInterchangeTask, timelineWriterTitle, timelineReviewRequest, timelineSeek])
  // A2: keep library host identity stable across unrelated canvas and session renders.
  const [libraryPreference, setLibraryPreference] = useState({ projectId: '', tab: 'media' as LibraryTab })
  const [libraryEntityId, setLibraryEntityId] = useState<string>()
  useEffect(() => {
    setLibraryPreference({ projectId: spaceId ?? '', tab: readLibraryPreference(spaceId ?? '').tab })
    setLibraryEntityId(undefined)
  }, [spaceId])
  const setLibraryTab = useCallback((tab: LibraryTab) => {
    if (!spaceId) return
    setLibraryPreference({ projectId: spaceId, tab })
    writeLibraryPreference(spaceId, { ...readLibraryPreference(spaceId), tab })
  }, [spaceId])
  const showLibrary = useCallback((tab: LibraryTab) => { setLibraryTab(tab); updateDock({ open: true, tab: 'library' }) }, [setLibraryTab, updateDock])
  const closeLibrary = useCallback(() => updateDock({ open: false }), [updateDock])
  const showLibraryMedia = useCallback((entityId?: string) => {
    setLibraryEntityId(entityId)
    showLibrary('media')
  }, [showLibrary])
  const focusLibraryNode = useCallback((nodeId: string) => {
    selection.set([nodeId])
    setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 }))
  }, [selection])
  const openLibrarySession = useCallback((sessionId: string) => { setOpenSessionId(sessionId); showSessions() }, [showSessions])
  // RFC 0057: a chat card decides a new entry in place, or opens the Memory tab on its proposal; never a dialog
  const [memoryFocus, setMemoryFocus] = useState<MemoryFocusRequest>()
  useEffect(() => setMemoryFocus(undefined), [spaceId])
  const memorySuggestions = useMemorySuggestions(conn, spaceId, inProject && !cloudCanvas && !isWork)
  const memoryProposalHost = useMemo(() => ({
    proposal: (proposalId: string) => memorySuggestions.byId.get(proposalId),
    resolve: memorySuggestions.resolve,
    open: (proposalId: string) => {
      showLibrary('memory')
      setMemoryFocus(previous => ({ proposalId, seq: (previous?.seq ?? 0) + 1 }))
    },
  }), [showLibrary, memorySuggestions.byId, memorySuggestions.resolve])
  const agents = view.agents
  const memoryAgentLabel = useCallback((kind: string) => agentLabel(agents ?? EMPTY_AGENTS, kind as AgentKind), [agents])
  // The guide, the button on a Library card and a drop all end in placeLibraryAsset
  const placeAsset = useCallback((item: { assetVersionId: string; title?: string | undefined }) => {
    // A click says nothing about where, so the canvas shows it once it is there
    const stop = conn.onEvent?.(event => {
      const node = placedNode(event, item.assetVersionId)
      if (node) { stop?.(); focusLibraryNode(node.nodeId) }
    })
    void placeLibraryAsset(conn, item, undefined, ops => applyOps.current(ops)).catch(error => { stop?.(); fail(() => libraryMessages.import)(error) })
  }, [conn, focusLibraryNode, fail, libraryMessages.import])
  const assetLibraryHost = useMemo((): LibraryHost | null => view.ready && spaceId ? {
    ...libraryHost({ conn, close: closeLibrary, focus: focusLibraryNode, openSession: openLibrarySession, showMedia: showLibraryMedia, entityId: libraryEntityId, agentLabel: memoryAgentLabel }),
    ...createSettingsHost({ conn, assetUrl, showMembers: showLibraryMedia }),
    // RFC 0057 Phase 3: Working habits share the always-loaded budget, so the Memory tab rereads its meter when they change
    onHabitsChanged: (listener: () => void) => conn.rpc.onHabitsChanged?.(listener) ?? (() => {}),
    // Selected memory entries become an author skill draft: imported like any Markdown, then opened in Settings > My skills
    async createSkillDraft(file: { filename: string; content: string }) {
      const { drafts } = await conn.rpc.call<MethodResult<'skill.importDrafts'>>('skill.importDrafts', { requestId: rid(), files: [file], source: 'memory' })
      const draft = drafts[0]
      if (!draft) return
      openSettings({ section: 'mySkills', draftId: draft.draftId })
    },
    // Media only: settings, memory and labeling runs need Agents, and an import would leave the author's file in the sample
    ...(isSample ? { settings: false, labels: false, importFiles: undefined, placeOnCanvas: (asset: LibraryAsset) => placeAsset({ assetVersionId: asset.latest.assetVersionId, title: asset.displayName ?? undefined }) } : {}),
  } as LibraryHost : null, [conn, view.ready, spaceId, assetUrl, closeLibrary, focusLibraryNode, openLibrarySession, showLibraryMedia, libraryEntityId, memoryAgentLabel, isSample, placeAsset])
  const renderPreviewTags = useMemo(() => assetLibraryHost && !isSample
    ? (props: { assetVersionId: string; kind: MediaKind }) => <PreviewAssetMetadata host={assetLibraryHost} {...props} />
    : undefined, [assetLibraryHost, isSample])
  const writingOpen = !!writingNode && writingNode.format !== 'code' && view.ready
  const [mediaPreviewOpen, setMediaPreviewOpen] = useState(false)
  // RFC 0067: these overlays cover the dock too. The writing page leaves it in use.
  const monitorsSuspended = mediaPreviewOpen || !!timelineHost || !!previzNode || !!sceneNode
  const chatMonitor = usePluginChip(pluginRuntime, plugins?.catalog, 'chat.statusChip', openSessionId, monitorsSuspended)
  const leaveWriting = useRef<() => void>(() => {})
  leaveWriting.current = () => {
    if (!writingOpen) return
    writingChoice.current++
    const id = writingId
    const stay = () => { setSceneRequest(null); setTimelineId(null); setPrevizId(null) }
    void (writingFlush.current?.() ?? Promise.resolve(true)).then(saved => { if (saved) setWritingId(current => current === id ? null : current); else stay() }, stay)
  }
  // What the sessions open or locate lies behind the writing page. The manuscript itself is already in front.
  useEffect(() => { if (focusRequest && !('nodeId' in focusRequest && focusRequest.nodeId === writingId)) leaveWriting.current() }, [focusRequest])
  useEffect(() => { if (sceneRequest || timelineId || previzId || organizePreviewRequest || work.mainView === 'board') leaveWriting.current() }, [sceneRequest, timelineId, previzId, organizePreviewRequest, work.mainView])
  const dockReserved = cloud && cloudSignedIn && teamOpen ? TEAM_PANEL_WIDTH : 0
  const dockSplitFits = useSplitFits(dockReserved)
  const dockSplit = dock.split && dockSplitFits
  // RFC 0067 §4.4: the dock comes first, and the plugin sidebar uses what it leaves. A page without a Library never splits the dock
  const contentMin = isWork || work.mainView === 'board' ? PAGE_MIN_WIDTH : undefined
  const dockHasLibrary = !isWork && view.error?.kind !== 'empty'
  const sidebarSpace = useMemo(() => ({ dock: { open: dock.open, width: dock.width, split: dock.split && dockHasLibrary }, reserved: dockReserved, contentMin }), [dock, dockHasLibrary, dockReserved, contentMin])
  const pluginPanels = usePluginPanels(pluginRuntime, plugins?.catalog, openSessionId)
  const hudMonitor = usePluginChip(pluginRuntime, plugins?.catalog, 'canvas.hudChip', openSessionId, monitorsSuspended || writingOpen || work.mainView !== 'canvas')
  const libraryVisible = dock.open && (dockSplit || dock.tab === 'library')
  const sessionsVisible = dock.open && (dockSplit || dock.tab === 'sessions')
  const showAgentPanel = useRef<() => void>(() => {})
  showAgentPanel.current = () => {
    // The only session there is needs no choosing; with several, or none, the list and its create button show
    const openable = scriptSessions.filter(session => !session.archived)
    if (!openSessionId && openable.length === 1) selectSession(openable[0]!.sessionId)
    else showSessions()
    requestAnimationFrame(() => {
      const pane = document.querySelector('[data-dock-pane="sessions"]')
      // One lookup each: the create button comes before the sessions in the document
      const target = ['.vis-composer-editor', '.vis-composer textarea', '.vis-work-card', '.vis-workspace-new'].map(selector => pane?.querySelector<HTMLElement>(selector)).find(element => element)
      target?.focus()
    })
  }
  const agentPanel = useMemo(() => ({
    open: sessionsVisible,
    show: () => showAgentPanel.current(),
    toggle: () => { if (sessionsVisible) updateDock({ open: false }); else showAgentPanel.current() },
  }), [sessionsVisible, updateDock])
  const toggleLibrary = () => {
    if (!libraryVisible) updateDock({ open: true, tab: 'library' })
    // Side by side, closing the Library leaves the sessions where they are
    else updateDock(dockSplit ? { split: false, tab: 'sessions' } : { open: false })
  }
  // -- First-run guide (RFC 0064) --
  const om = useMessages(onboardingMessages)
  const [creatingProject, setCreatingProject] = useState(false)
  const [removingSample, setRemovingSample] = useState<SampleTarget | null>(null)
  const onboarding = useOnboarding({ conn, view, consentSettled: telemetryResolved && !telemetry?.ask && !cloudCanvas, onError: fail(() => om.guide) })
  const { guide } = onboarding
  const workspace = useRef<HTMLDivElement>(null)
  const guideLayout = useGuideLayout(workspace, guide.visible)
  // The last step points at the project switcher in the header, which stays where it is while the sidebar moves the canvas
  const pluginSidebar = usePluginSidebar({ space: sidebarSpace, stepAside: guide.visible && guide.step === 4 })
  const writingSideControl = useMemo(() => pluginPanels ? <PluginSidebarButton sidebar={pluginSidebar} className="plugin-sidebar-toggle" text /> : undefined, [pluginSidebar, pluginPanels !== null])
  const guideInDock = guide.visible && guideLayout?.place === 'dock' && dock.open
  // The guide starts beside the Library it talks about. The last step points at the canvas side of the window, so a dock that
  // leaves no room there makes way once.
  useEffect(() => { if (guide.visible && guide.step === 1) updateDock({ tab: 'library' }) }, [guide.visible, guide.step === 1, spaceId])
  const lastStepRoom = useRef(false)
  useEffect(() => {
    if (!guide.visible || guide.step !== 4) { lastStepRoom.current = false; return }
    if (lastStepRoom.current || !guideLayout) return
    lastStepRoom.current = true
    if (guideInDock) updateDock({ open: false })
  }, [guide.visible, guide.step, guideLayout, guideInDock])
  const guideActions = useMemo<GuideActions>(() => ({
    agents: view.agents, libraryVisible,
    openLibrary: () => showLibrary('media'),
    place: () => {
      const id = view.onboarding?.state.sampleUmbrellaAssetVersionId
      if (id) void conn.rpc.call<MethodResult<'asset.get'>>('asset.get', { assetVersionId: id }).then(asset => placeAsset({ assetVersionId: id, title: asset.displayName }), fail(() => libraryMessages.import))
    },
    openProvider: providerId => openSettings({ service: providerId ? { providerId } : { add: true } }),
    createProject: () => setCreatingProject(true),
  }), [conn, view.agents, view.onboarding, libraryVisible, showLibrary, placeAsset, fail, libraryMessages.import, openSettings])
  // The Library mounts on first use and then stays, so its search and scroll survive while another tab is in front
  const [libraryUsedIn, setLibraryUsedIn] = useState<string>()
  if (libraryVisible && spaceId && libraryUsedIn !== spaceId) setLibraryUsedIn(spaceId)
  // Memoized: a mounted but hidden Library must not render with every App update
  const libraryPanel = useMemo(() => assetLibraryHost && spaceId && libraryPreference.projectId === spaceId && libraryUsedIn === spaceId
    ? <LibraryPanel key={spaceId} docked host={assetLibraryHost} tab={libraryPreference.tab} onTabChange={setLibraryTab} memoryFocus={memoryFocus}
      settingsHeader={<SettingsHeader host={assetLibraryHost} runControls={<LibraryRunControls host={assetLibraryHost} kind="merge" />} />}
      {...(isSample ? {} : { renderGroupIntoSetting: (assetIds: string[], close: () => void) => <GroupIntoSettingDialog host={assetLibraryHost} assetIds={assetIds} onClose={close} onGrouped={close} /> })} /> : null,
    [assetLibraryHost, isSample, spaceId, libraryPreference, libraryUsedIn, setLibraryTab, memoryFocus])
  const dropLibraryMedia = useCallback((data: DataTransfer, at: { x: number; y: number }) => libraryCanvasDrop(conn, data, at, ops => actions.onApply!(ops), fail(() => libraryMessages.import)), [conn, actions, fail, libraryMessages.import])
  const transcript = openSessionId ? view.talk.transcripts.get(openSessionId) : undefined
  useEffect(() => {
    if (!view.ready || !transcript) return
    const known = new Map([...(usage?.jobs ?? []).map(job => [job.jobId, job] as const), ...view.state.jobs])
    // Historical tools may refer to jobs that are no longer available; omit their result cards.
    void conn.loadTranscriptJobs(transcript.items, known).catch(() => {})
  }, [conn, transcript?.items, spaceId, view.ready, view.state.jobs, usage?.jobs, fail])
  // RFC 0060: the app's own actions for the command palette, each the same as its button. What a full-screen editor covers
  // cannot run from there; Settings opens above it, as its shortcut does.
  const [commandRegistry] = useState(createCommandRegistry)
  const command = (id: string, text: Pick<Command, 'label' | 'keywords'>, run: () => void, options: { shortcut?: string; covered?: boolean } = {}): Command =>
    ({ id: `app.${id}`, scope: 'global', ...text, ...(options.shortcut ? { shortcut: options.shortcut } : {}), enabled: () => options.covered === true || !appCovered(), run })
  const boardAndCanvas = !cloudCanvas && !isWork && view.ready
  useCommands([
    ...work.commands.filter(item => (boardAndCanvas && !isSample) || (item.id !== 'app.board' && item.id !== 'app.canvas')),
    command('home', commandText(commandMessages, 'home', locale, commandSynonyms.home), home.show, { shortcut: 'Mod ⇧ O' }),
    ...(boardAndCanvas ? [command('library', commandText(libraryShellMessages, 'library', locale, commandSynonyms.library), toggleLibrary)] : []),
    ...(cloudCanvas ? [] : [
      command('sessions', commandText(messages, 'dockOpenSessions', locale, commandSynonyms.sessions), showSessions, { covered: writingOpen }),
      command('dock', commandText(messages, dock.open ? 'dockCollapse' : 'dockExpand', locale, commandSynonyms.dock), () => updateDock({ open: !dock.open }), { shortcut: 'Mod \\', covered: writingOpen }),
      ...(pluginPanels ? [command('plugin-sidebar', commandText(messages, 'pluginSidebar', locale, commandSynonyms.pluginSidebar), pluginSidebar.toggle, { covered: writingOpen })] : []),
      command('new-work', commandText(workMessages, 'newWork', locale, commandSynonyms.newWork), () => setNewWork({})),
    ]),
    command('import-project', commandText(packageMessages, 'importTitle', locale, commandSynonyms.importProject), () => setPackageDialog({ kind: 'import' })),
    ...(view.ready ? [command('usage', commandText(messages, 'usageLabel', locale, commandSynonyms.usage), () => setUsageOpen(true))] : []),
    ...(cloud && cloudSignedIn ? [command('team', commandText(cloudCanvasMessages, 'team', locale, commandSynonyms.team), () => setTeamOpen(open => !open))] : []),
    ...(cloud && cloudSignedIn && DESKTOP_HOST.packageTransfer && boardAndCanvas && !isSample && view.space ? [command('move-to-cloud', commandText(messages, 'moveToCloud', locale, commandSynonyms.cloud), () => { if (view.space) setCloudPackage({ kind: 'upload', spaceId: view.space.spaceId, name: view.space.name }) })] : []),
    command('settings', commandText(messages, 'settings', locale, commandSynonyms.settings), () => openSettings(), { shortcut: 'Mod ,', covered: true }),
  ], commandRegistry)
  const refChips: RefChip[] = refs.map(nodeId => ({ nodeId }))
  // @ reference candidates: selected canvas nodes first, then canvas order; frames are organizational containers and cannot be references
  // Selected nodes are marked and moved first by SelectedMentions, so a selection change does not rebuild this list
  const workRefs = useMemo(() => view.state.docs ? docsRefIndex(view.state.docs, view.state.bodies, { emptyText: m.emptyText, chapter: wm.chapterKind, document: wm.documentKind }, words => wm.words(format.number(words))) : null,
    [view.state.docs, view.state.bodies, m, wm, format])
  const mentionNodes: MentionNode[] = useMemo(() => workRefs ? workRefs.mentions : [...view.state.nodes.values()].filter(node => node.kind !== 'frame')
    .map(node => mentionNode(node, view.state.nodes, false, m)), [workRefs, view.state.nodes, m])
  // Node views carry no filenames, so the @ list asks the library: filenames of used assets by node, and a capped page of
  // assets on no node. Without a query, derived assets (extracted frames) stay hidden as in the library panel.
  const searchMentionAssets = useCallback(async (query: string): Promise<MentionAssets> => {
    // asset.list accepts at most 200 characters; unspaced text after @ can be longer
    const q = query.trim() ? { query: query.trim().slice(0, 200) } : {}
    const [used, unused] = await Promise.all([
      conn.rpc.call<MethodResult<'asset.list'>>('asset.list', { usage: 'used', limit: 200, ...q }),
      conn.rpc.call<MethodResult<'asset.list'>>('asset.list', { usage: 'unused', limit: 30, ...q }),
    ])
    const name = (item: typeof used.items[number]) => item.displayName ?? item.latest.displayName
    const names = new Map(used.items.flatMap(item => { const n = name(item); return n ? item.usage.nodeIds.map(nodeId => [nodeId, n] as const) : [] }))
    const assets = unused.items.filter(item => q.query || item.origin !== 'derived')
      .map(item => ({ asset: item.latest, name: name(item) ?? item.latest.assetVersionId }))
    return { names, assets }
  }, [conn])
  // Memory and setting suggestions are kept by the library, so here only their events say that one was decided
  const [decided, setDecided] = useState(0)
  useEffect(() => conn.onEvent?.(event => { if (event.type === 'memory.proposalChanged' || event.type === 'entity.proposalChanged') setDecided(count => count + 1) }), [conn])
  // Renewed only when an open suggestion comes or goes, never by an unrelated render: the report card reads its report again then
  const handOverHost = useMemo(() => {
    const exists = (nodeId: string) => { const { nodes, docs } = conn.getView().state; return nodes.has(nodeId) || !!docs?.has(nodeId) }
    const chapter = (nodeId: string) => { if (spaceId) jumpTo({ spaceId, passage: { workId: spaceId, chapterId: nodeId, quote: '' } }) }
    const suggestion = (nodeId: string) => { if (spaceId) jumpTo({ spaceId, passage: { workId: spaceId, chapterId: nodeId, quote: '', suggestion: true } }) }
    return createHandOverHost(conn.rpc, {
      exists, thumbnailUrl,
      locate: nodeId => isWork ? chapter(nodeId) : work.locateRef(nodeId),
      review({ proposal, proposalId, nodeId }) {
        if (proposal === 'memory') return isWork || !proposalId ? undefined : () => memoryProposalHost.open(proposalId)
        if (proposal === 'entity') return isWork ? undefined : () => showLibrary('settings')
        if (proposal === 'organize') {
          return organizeSuggestions.pending.some(item => item.proposalId === proposalId) ? () => organizeProposalHost.open(proposalId!) : undefined
        }
        if (!nodeId || !exists(nodeId)) return undefined
        if (proposal === 'text') return async () => {
          if (isWork) return suggestion(nodeId)
          // Another manuscript may be open: what was typed there is saved first, and the author stays with it if that fails
          const choice = ++writingChoice.current
          if (writingFlush.current && !await writingFlush.current().catch(() => false)) return
          if (choice !== writingChoice.current || conn.getView().space?.spaceId !== spaceId) return
          // Meanwhile it may have been decided, or have become code, which the writing page does not show
          const node = conn.getView().state.nodes.get(nodeId)
          if (!node || node.format === 'code' || !openSuggestions.current.some(item => item.nodeId === nodeId)) return
          timelineReturnFocus.current = nodeId
          setWritingQuote(undefined)
          showWriting(nodeId)
        }
        const scene = proposal === 'scene' && scenes.byId.get(proposalId!)
        if (scene) return () => sceneProposalHost.open(scene)
        const cut = proposal === 'timeline' && timelineReview.proposals.find(item => item.id === proposalId)
        return cut ? () => timelineReviewCardHost.review(cut) : undefined
      },
    })
  }, [conn, spaceId, isWork, thumbnailUrl, writing.proposals, scenes.byId, timelineReview.proposals, organizeSuggestions.pending, decided])
  const resolveRef = (nodeId: string): RefPreview => {
    if (workRefs) return workRefs.resolve(nodeId)
    const node = view.state.nodes.get(nodeId)
    const preview = nodeRefPreview(node, assetUrl, m, nodes, locale)
    const content = node?.slots.find(slot => slot.slotKey === 'main')?.content
    return preview.kind === 'video' && content?.type === 'asset' ? { ...preview, posterSrc: posterUrl(content.assetVersionId) } : preview
  }

  const onCreate = async ({ spaceId: projectId, ...input }: WorkspaceInput) => {
    await selectProjectFromSessions(projectId)
    if (!conn.getView().ready || conn.getView().space?.spaceId !== projectId) throw new Error(m.projectNotReady)
    const explicitTitle = input.title?.trim()
    const previous = explicitTitle ? [] : (await conn.rpc.call('session.list', { includeArchived: true })).sessions as typeof sessions
    const title = explicitTitle || `${agentLabel(view.agents ?? EMPTY_AGENTS, input.agentKind)} ${previous.filter(session => session.agentKind === input.agentKind).length + 1}`
    if (!conn.getView().ready || conn.getView().space?.spaceId !== projectId) throw new Error(m.projectChanged)
    const result = await conn.rpc.call('work.create', { requestId: rid(), spaceId: projectId, title, workDir: input.workDir, chat: { agentKind: input.agentKind } })
    conn.mergeWorkItems([result.item])
    if (!explicitTitle && result.item.sessions[0]) {
      // Work-item titles are required; ordinary sessions still let the agent name them when the title is empty.
      await conn.rpc.call('session.resetTitle', { requestId: rid(), sessionId: result.item.sessions[0].sessionId }).catch(fail(() => currentMessages.current.agentTitle))
    }
    if (conn.getView().space?.spaceId !== projectId) return
    if (result.item.sessions[0]) { selectSession(result.item.sessions[0].sessionId) }
    if (result.queued) notify({ kind: 'info', text: m.queued })
  }
  const onCreateProject = async (name: string, rootPath: string | undefined, agentKind: AgentKind | null, series?: ProjectSeriesInput) => {
    const project = await conn.rpc.call('space.create', { requestId: rid(), name, ...(rootPath ? { rootPath } : {}), ...series })
    if (project.skippedSkills?.length) notify({ kind: 'info', text: sm.skipped(project.skippedSkills.join(', ')) })
    await conn.refreshProjectsToOpen()
    await selectLocalProject(project.spaceId)
    // The project already exists; do not roll it back if the first workspace fails, as users can retry in the session area
    if (agentKind) await onCreate({ spaceId: project.spaceId, agentKind }).catch(fail(() => currentMessages.current.firstWorkspace))
  }
  const createWork = async (params: MethodParams<'writing.createWork'>) => {
    const result = await conn.rpc.call('writing.createWork', params)
    showWriting(null)
    await conn.refreshProjectsToOpen()
    await selectLocalProject(result.workId)
  }
  const onPickDirectory = useCallback(async (defaultPath?: string) => {
    const result = await pickDirectory(conn.rpc, defaultPath)
    if (result.unsupported) notify({ kind: 'info', text: m.enterFolder })
    return result.path
  }, [conn, notify, m])
  const onValidateDirectory = useCallback((path: string) => conn.rpc.call<{ valid: boolean; error?: string }>('fs.validateDirectory', { path }), [conn])
  const onListSkills = useCallback(async (input: { spaceId: string }) => (await conn.rpc.call<{ skills: SkillOption[] }>('fs.listSkills', input)).skills ?? [], [conn])
  const revealDirectory = async (target: { sessionId: string } | { spaceId: string }) => {
    try {
      const result = await conn.rpc.call<{ path: string; revealed: boolean }>('fs.reveal', target)
      if (!result.revealed) { await navigator.clipboard.writeText(result.path); notify({ kind: 'info', text: m.pathCopied(result.path) }) }
    } catch (error) { fail(() => currentMessages.current.openFolder)(error) }
  }
  const onSend = async (text: string) => {
    if (!openSessionId) return
    const sentAttachmentIds = attachments.attachments.map(item => item.id)
    const sent = refs.filter(id => workRefs ? workRefs.has(id) : view.state.nodes.has(id))
    try {
      await conn.rpc.call('session.sendMessage', { requestId: rid(), sessionId: openSessionId, text, refs: [...sent.map(nodeId => ({ nodeId, versionPolicy: 'latest-at-execution' as const })), ...attachments.refs], skills: selectedSkills.map(skill => skill.name) })
      attachments.clear(sentAttachmentIds)
      if (conn.getView().space?.spaceId === spaceId) { setRefs(current => current.filter(id => !sent.includes(id))); setSelectedSkills(current => current.filter(skill => !chosenSkills.includes(skill))) }
    } catch (error) {
      fail(() => currentMessages.current.send)(error)
      throw error
    }
  }
  const onStop = (sessionId: string) => {
    const s = view.state.sessions.get(sessionId)
    if (s?.activeTurnId) conn.rpc.call('session.stop', { requestId: rid(), sessionId: s.sessionId, turnId: s.activeTurnId }).catch(fail(() => currentMessages.current.stop))
  }
  const onRespondApproval = async (approvalId: string, decision: ApprovalDecision) => {
    try { await conn.rpc.call('session.respondApproval', { requestId: rid(), approvalId, decision }) }
    catch (error) { fail(() => currentMessages.current.approve)(error); throw error }
  }

  return (
    <AgentsContext.Provider value={view.agents}><AgentModelsContext.Provider value={agentModels}><CommandPaletteProvider registry={commandRegistry}><div className="app" data-guide-step={guide.visible ? guide.step : undefined}>
      <header className="app-header" inert={writingOpen}>
        <ProjectSwitcher
          projects={view.projects}
          projectsDir={view.projectsDir}
          projectId={spaceId ?? null}
          seriesHost={seriesProjectHost}
          projectAttention={new Set(view.work.inboxCounts?.bySpace.filter(project => project.unresolved > 0).map(project => project.spaceId))}
          {...(cloud ? { cloud } : {})}
          activeCloudProject={cloudCanvas ? { id: cloudCanvas.projectId, name: cloudCanvas.name } : null}
          onOpenHome={home.show}
          onSelectProject={selectLocalProject}
          onCreateProject={onCreateProject}
          onDeleteProject={id => { void planProjectDelete(id) }}
          onExportProject={openExport}
          onImportProject={() => setPackageDialog({ kind: 'import' })}
          {...(cloudCanvas ? {} : { onCreateWork: () => setNewWork({}), onRestoreWork: () => backupPicker.current?.click(), onGatherSeries: setGatherSeriesId })}
          onPickDirectory={onPickDirectory}
          onRevealProject={() => { if (spaceId) void revealDirectory({ spaceId }) }}
          isSample={isSample}
          sampleTitle={om.sampleSpaceName}
          {...(onboarding.available ? { sampleActions: { badge: om.sampleBadge, open: om.replayEntry, remove: om.removeSample,
            onOpen: () => { closeCloudCanvas(); void onboarding.replay().catch(fail(() => currentMessages.current.switchProject)) },
            onRemove: view.onboarding?.state.sampleSpaceId ? () => setRemovingSample(sampleTarget(conn.getView().onboarding?.state)) : undefined } } : {})}
        />
        {cloudCanvas ? <CloudStatus key={cloudCanvasConnId(cloudCanvas.conn)} conn={cloudCanvas.conn} />
          : <span role="status" className={`app-status is-${view.status}`} aria-label={statusLabels(m)[view.status]} title={[statusLabels(m)[view.status], view.ready ? m.nodeCounts(format.number(nodes.length), format.number(running)) : ''].filter(Boolean).join(' · ')}>{view.status !== 'open' ? statusLabels(m)[view.status] : null}</span>}
        {deco.unanchored.problems.length
          ? (
            <span className="app-error">
              {deco.unanchored.problems[0]!.message}
              {deco.unanchored.problems[0]!.recheckable ? <button title={m.recheckHint} onClick={() => void actions.onRecheck!(deco.unanchored.problems[0]!.jobId).catch(() => {})}>{m.recheck}</button> : null}
              <button onClick={() => void actions.onRegenerate!(deco.unanchored.problems[0]!.jobId).catch(() => {})}>{m.regenerate}</button>
              <button onClick={() => conn.dismissJobs(deco.unanchored.problems.map(p => p.jobId))}>{m.close}</button>
            </span>
          )
          : null}
        {viewError ? <span className="app-error">{viewError}</span> : null}
        <div className="app-header-actions">
          {work.runningButton}
          {view.ready ? <div className="app-usage"><button className="app-toolbar-button" aria-label={m.usageLabel} title={m.todayUsage(usage ? format.number(usage.image) : '…', usage ? format.number(usage.video) : '…', usage ? format.number(usage.audio) : '…')} aria-expanded={usageOpen} onClick={() => setUsageOpen(!usageOpen)}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M4 4v16h16M8 16v-4m5 4V8m5 8V5" /></svg></button>{usageOpen ? <GenerationUsage usage={usage} error={usageError} spaceId={spaceId} onClose={() => setUsageOpen(false)} onCancel={actions.onCancelGeneration!} onRegenerate={actions.onRegenerate!} onRecheck={actions.onRecheck!} onSelectProject={id => { void selectLocalProject(id).catch(fail(() => currentMessages.current.switchProject)) }} /> : null}</div> : null}
          {work.inboxButton}
          {cloud && cloudSignedIn ? <button className="app-toolbar-button app-team-button" aria-label={cm.current.teamLabel(format.number(teamUnread))} title={cm.current.teamLabel(format.number(teamUnread))} aria-expanded={teamOpen} onClick={() => setTeamOpen(open => !open)}>{cm.current.team}{teamUnread ? <span className="app-toolbar-badge" aria-hidden="true">{format.number(teamUnread)}</span> : null}</button> : null}
          {cloud && cloudSignedIn && DESKTOP_HOST.packageTransfer && !cloudCanvas && inProject && view.space && !isWork ? <button className="app-toolbar-button" aria-label={m.moveToCloudLabel(view.space.name)} title={m.moveToCloudLabel(view.space.name)}
            onClick={() => { if (view.space) setCloudPackage({ kind: 'upload', spaceId: view.space.spaceId, name: view.space.name }) }}>{m.moveToCloud}</button> : null}
          {cloud && cloudSignedIn && cloudCanvas ? <CloudDownloadButton key={cloudCanvasConnId(cloudCanvas.conn)} conn={cloudCanvas.conn} projectId={cloudCanvas.projectId} label={m.downloadFromCloud} title={m.downloadFromCloudLabel(cloudCanvas.name)}
            onOpen={() => setCloudPackage({ kind: 'download', projectId: cloudCanvas.projectId, name: cloudCanvas.name })} /> : null}
          {pluginPanels ? <PluginSidebarButton sidebar={pluginSidebar} className="app-toolbar-button" /> : null}
          {view.ready && !cloudCanvas && !isWork ? <button className="app-toolbar-button" aria-label={memorySuggestions.waiting ? libraryMessages.libraryWaiting(format.number(memorySuggestions.waiting)) : libraryMessages.library} title={`${memorySuggestions.waiting ? libraryMessages.libraryWaiting(format.number(memorySuggestions.waiting)) : libraryMessages.library} (${LIBRARY_SHORTCUT})`} aria-expanded={libraryVisible} onClick={toggleLibrary}><LibraryIcon />{memorySuggestions.waiting ? <span className="app-toolbar-badge" aria-hidden="true">{format.number(memorySuggestions.waiting)}</span> : null}</button> : null}
          <UpdateNotice state={updates} open={() => openSettings({ section: 'general' })} dismiss={() => void window.visDesktop?.updates?.act({ type: 'dismiss' })} />
          <button className="app-toolbar-button" aria-label={m.settings} title={m.settingsShortcut} onClick={() => openSettings()}><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9.5 3-.5 3-2 1-2.8-1-2.5 4.3L4 12l-2.3 1.7L4.2 18 7 17l2 1 .5 3h5l.5-3 2-1 2.8 1 2.5-4.3L20 12l2.3-1.7L19.8 6 17 7l-2-1-.5-3Z" /><circle cx="12" cy="12" r="3" /></svg></button>
        </div>
      </header>
      <main className={`app-main${writingOpen ? ' is-writing' : ''}`}>
        {pluginPanels ? <PluginSidebar sidebar={pluginSidebar} space={sidebarSpace} owner={dockOwner} suspended={monitorsSuspended}>{pluginPanels}</PluginSidebar> : null}
        {/* Everything but the dock, so the writing page can cover all of it and still sit beside the sessions */}
        <div className="app-stage">
        <div className="app-stage-content" inert={writingOpen}>
        {/* One workspace per project, not per connection: a reconnect keeps open editors and their drafts. */}
        {cloudCanvas ? <CloudCanvasWorkspace key={cloudCanvas.projectId} conn={cloudCanvas.conn} host={DESKTOP_HOST} uploadClient={cloudUploads} notify={notify} nodeLabel={node => refLabel(node, currentMessages.current)} onReconnect={reconnectCloud} reconnecting={cloudState.busy} onReturnLocal={closeCloudCanvas}
          signedIn={cloudSignedIn} {...(cloud ? { onSignIn: () => { void cloud.signIn() } } : {})}
          signIn={cloud && (cloudState.signIn || cloudState.pollStatus === 'denied' || cloudState.pollStatus === 'expired') ? <CloudAccountPanel connection={cloud} /> : undefined} /> : <>
        {isWork ? view.ready
          ? <WorkPage key={spaceId} conn={conn} view={view} proposals={writing.proposals} updateProposals={writing.update} {...(openSessionId && view.state.sessions.get(openSessionId) ? { session: view.state.sessions.get(openSessionId)! } : {})}
            items={work.tree.items} queuePositions={work.tree.queuePositions ?? {}} release={work.release} openProject={openProject} passage={jump?.passage} passageShown={passageShown} />
          : <div className="app-workspace"><div className="app-loading">{viewError ?? m.loading}</div></div> : <>
        <div ref={workspace} className="app-workspace" data-canvas-surface>
        {work.statusDropBar}
        {isSample ? null : <div className="app-view-switch" data-canvas-obstacle="top">{work.tabs}</div>}
        {view.ready
          ? (
            <>
              <div className="app-canvas" style={{ display: work.mainView === 'canvas' ? 'flex' : 'none', flex: 1, minWidth: 0 }}>
              <GenerationSettingsContext.Provider value={generationSettings}>
              <CanvasView key={spaceId} hidden={work.mainView !== 'canvas'} suspended={!!timelineHost || !!previzNode || !!sceneNode || !!writingNode || !!writingImportAt} nodes={nodes} historySource={historySource} decorations={writingDecorations} onSourceCopy={onSourceCopy} onDismissJobs={conn.dismissJobs} onDismissMediaTask={conn.dismissMediaTask} assetUrl={assetUrl} posterUrl={posterUrl} thumbnailUrl={thumbnailUrl} focusRequest={focusRequest} {...actions} history={canvasHistory} onDropData={dropLibraryMedia} dropDataTypes={libraryDropTypes} scriptSessions={scriptSessions} {...(openSessionId ? { currentScriptSessionId: openSessionId } : {})} generationOperations={operations}
                organizeProposals={organizeSuggestions.pending} organizeProposalsLoaded={organizeSuggestions.loaded} organizeSessionTitles={organizeSessionTitles} organizePreviewRequest={organizePreviewRequest}
                renderScriptSettingPicker={renderScriptSettingPicker} renderPreviewTags={renderPreviewTags} onPreviewOpenChange={setMediaPreviewOpen}
                hudSlot={hudMonitor} collaboration={collaboration.canvas} versionAuthor={collaboration.versionAuthor} />
              </GenerationSettingsContext.Provider>
              </div>
              {work.mainView === 'board' ? work.board : null}
              {!guide.visible || !guideLayout || guideInDock ? null : guide.step === 4 ? <ProjectSwitcherCoachMark guide={guide} actions={guideActions} layout={guideLayout} />
                : <OnboardingCard guide={guide} actions={guideActions} layout={guideLayout} dockOpen={dock.open} openDock={() => showLibrary('media')} />}
            </>
          )
          : <div className="app-loading">{viewError ?? m.loading}</div>}
        </div>
        {collaboration.panel}
        </>}
        </>}
        {cloud && cloudSignedIn && teamOpen ? <aside className="app-team-panel">
          <TeamInbox connection={cloud} onClose={() => setTeamOpen(false)} />
        </aside> : null}
        </div>
        {writingNode && writingOpen ? <WritingEditorMount key={writingNode.nodeId} conn={conn} node={writingNode} nodes={nodes} sourceQuote={writingQuote} openShot={async shot => { showWriting(null); setScriptShot(previous => ({ nodeId: shot.scriptNodeId, shotId: shot.shotId, seq: (previous?.seq ?? 0) + 1 })); setFocusRequest(previous => ({ nodeId: shot.scriptNodeId, seq: (previous?.seq ?? 0) + 1 })) }} close={closeWriting} agentPanel={cloudCanvas ? undefined : agentPanel} sideControl={writingSideControl} bindFlush={bindWritingFlush} proposals={writing.proposals.filter(proposal => proposal.nodeId === writingNode.nodeId)} {...(openSessionId && view.state.sessions.get(openSessionId) ? { session: view.state.sessions.get(openSessionId)! } : {})} update={writing.update}
          {...(writingNode.source
            ? { readOnly: { reason: srcM.readOnly(String(writingNode.source.revision)), ...(sourceStatus.copies.get(writingNode.nodeId)?.state === 'current' || sourceStatus.copies.get(writingNode.nodeId)?.state === 'newer' ? { action: { label: srcM.editInWork, run: () => { const id = writingNode.nodeId; closeWriting(); openSourceWork(id, writingQuote) } } } : {}) } }
            : { turnIntoWork: (body: string, revision: number) => { if (spaceId) setNewWork({ manuscript: { name: writingNode.title ?? '', body, spaceId, nodeId: writingNode.nodeId, revision } }) } })} /> : null}
        </div>
        {cloudCanvas ? null : <RightDock layout={dock} owner={dockOwner} onLayoutChange={updateDock} reserved={dockReserved} contentMin={contentMin} library={dockHasLibrary ? libraryPanel : undefined}
          rail={isSample ? undefined : <SessionPanel.Rail workTree={work.tree} openSessionId={openSessionId} onOpen={showSessions} />}
          banner={guideInDock ? <OnboardingDockBanner guide={guide} actions={guideActions} /> : undefined}
          sessions={isSample ? <SampleSession onCreateProject={() => setCreatingProject(true)} /> : <SelectedMentions store={selection} nodes={mentionNodes}>{mentionNodes => <SessionPanel sceneProposalHost={sceneProposalHost} timelineReviewHost={timelineReviewCardHost} organizeProposalHost={organizeProposalHost} skillDraftHost={skillDraftHost} habitDraftHost={habitDraftHost} memoryProposalHost={memoryProposalHost}
          showProjectSwitcher={false}
          workTree={isWork ? { ...work.tree, empty: 'sessions' } : work.tree}
          projectAttention={new Set(view.work.inboxCounts?.bySpace.filter(project => project.unresolved > 0).map(project => project.spaceId))}
          projects={view.projects}
          projectsDir={view.projectsDir}
          projectId={spaceId ?? null}
          onSelectProject={selectProjectFromSessions}
          onCreateProject={onCreateProject}
          onDeleteProject={id => { void planProjectDelete(id) }}
          onPickDirectory={onPickDirectory}
          onValidateDirectory={onValidateDirectory}
          onListSkills={onListSkills}
          onRevealProject={() => { if (spaceId) void revealDirectory({ spaceId }) }}
          sessions={sessions}
          openSessionId={openSessionId}
          onLocate={workItemId => { void locateChanges(workItemId).catch(error => notify({ kind: 'error', text: m.locateFailed(describeError(error, locale)) })) }}
          onSelect={selectSession}
          onCreate={onCreate}
          transcript={transcript?.items ?? null}
          generationJobs={new Map([...(usage?.jobs ?? []).map(job => [job.jobId, job] as const), ...view.talk.jobs, ...view.state.jobs])}
          hasMore={transcript?.hasMore ?? false}
          onLoadMore={async () => { if (openSessionId) await conn.loadTranscript(openSessionId, true) }}
          onSetApprovalMode={async (sessionId, approvalMode) => { await conn.rpc.call('session.setApprovalMode', { requestId: rid(), sessionId, mode: approvalMode }) }}
          handOver={handOverHost}
          onReopenQueue={work.reopenQueue}
          onClearQueue={async sessionId => { await conn.rpc.call('session.clearQueue', { requestId: rid(), sessionId }) }}
          onResumeQueue={async sessionId => { await conn.rpc.call('session.resumeQueue', { requestId: rid(), sessionId }) }}
          composerDraft={composerDraft}
          drafts={(openSessionId && view.talk.drafts.get(openSessionId)) || EMPTY}
          messageStates={view.talk.messageStates}
          refs={refChips}
          attachments={attachments.attachments}
          onImportFiles={attachments.add}
          onRemoveAttachment={attachments.remove}
          resolveAsset={async assetVersionId => conn.rpc.call('asset.get', { assetVersionId })}
          resolveViewedPaths={(paths, sessionId) => conn.rpc.call<MethodResult<'asset.resolvePaths'>>('asset.resolvePaths', { paths, ...(sessionId ? { sessionId } : {}) })}
          localImageUrl={localImageUrl}
          importLocalImage={handle => conn.rpc.call<MethodResult<'asset.importLocal'>>('asset.importLocal', { requestId: crypto.randomUUID(), handle })}
          onAssetVersionsChanged={onAssetVersionsChanged}
          locateViewedAsset={assetVersionId => {
            const node = [...conn.getView().state.nodes.values()].find(node => node.slots.some(slot => slot.content.type === 'asset' && slot.content.assetVersionId === assetVersionId))
            if (!node) return false
            work.locateRef(node.nodeId)
            return true
          }}
          assetUrl={assetUrl}
          posterUrl={posterUrl}
          onAddAssetRef={attachments.addAsset}
          resolveRef={resolveRef}
          onLocateRef={work.locateRef}
          mentionNodes={mentionNodes}
          onSearchMentionAssets={searchMentionAssets}
          onAddRef={nodeId => setRefs(r => r.includes(nodeId) ? r : [...r, nodeId])}
          onRemoveRef={nodeId => setRefs(r => r.filter(id => id !== nodeId))}
          onRefreshSkills={onRefreshSkills}
          onManageSkills={importOpen => { if (spaceId) setSkillManager({ spaceId, importOpen }) }}
          skills={skills}
          selectedSkills={selectedSkills}
          // Its own object: a skill chosen again while a message is on its way must not leave with that message
          onAddSkill={skill => setSelectedSkills(list => list.some(item => skillKey(item.name) === skillKey(skill.name)) ? list : [...list, { ...skill }])}
          onRemoveSkill={name => setSelectedSkills(list => list.filter(skill => skillKey(skill.name) !== skillKey(name)))}
          onAgentOptions={async sessionId => (await conn.rpc.call('session.agentOptions', { sessionId })).models}
          onSetAgentConfig={async (sessionId, config) => { await conn.rpc.call('session.setAgentConfig', { requestId: rid(), sessionId, ...config }) }}
          onSend={onSend}
          onCompact={async sessionId => { await conn.rpc.call('session.compact', { requestId: rid(), sessionId }) }}
          onStop={onStop}
          onSendNow={async (sessionId, messageId) => { await conn.rpc.call('session.sendNow', { requestId: rid(), sessionId, messageId }) }}
          stopCancelsWork={new Set([
            ...[...view.state.mediaTasks.values()].flatMap(task => task.sessionId && ['queued', 'running'].includes(task.status) ? [task.sessionId] : []),
            ...[...view.state.scriptBatches.values()].flatMap(batch => batch.origin === 'agent' && batch.sessionId && ['pending_approval', 'running', 'paused'].includes(batch.status) ? [batch.sessionId] : []),
          ])}
          onRespondApproval={onRespondApproval}
          monitor={chatMonitor}
          scriptBatches={view.state.scriptBatches}
          onGetBatch={batchId => conn.rpc.call<MethodResult<'script.batch.get'>>('script.batch.get', { batchId })}
          onRespondBatch={(batchId, decision, requestId) => conn.rpc.call<MethodResult<'script.batch.approve'>>(`script.batch.${decision}`, { batchId, requestId })}
          resolveBatchShots={nodeId => {
            const content = view.state.nodes.get(nodeId)?.slots.find(slot => slot.slotKey === 'main')?.content
            return content?.type === 'script' ? content.doc.shots : []
          }}
        />}</SelectedMentions>} />}
      </main>
      {previzNode && view.ready ? <GenerationSettingsContext.Provider value={generationSettings}><PrevizEditorMount key={previzNode.nodeId} conn={conn} node={previzNode} initialPanelId={previzPanelId} nodes={nodes} close={closePreviz} openScene={(nodeId, viewId, panelId) => { setPrevizId(null); setSceneRequest({ nodeId, viewId, target: { nodeId: previzNode.nodeId, panelId } }) }} render={() => { setPrevizId(null); actions.onPrevizDraft?.(previzNode.nodeId, pm.renderDraft) }} /></GenerationSettingsContext.Provider> : null}
      {sceneNode && view.ready ? <SceneEditorMount key={sceneNode.nodeId} conn={conn} node={sceneNode} nodes={nodes} initialViewId={sceneRequest?.viewId} initialTarget={sceneRequest?.target} initialProposalId={sceneRequest?.proposalId} proposals={sceneEditorProposals} updateProposals={scenes.update} close={closeScene} /> : null}
      {sourceDialog?.kind === 'compare' && view.ready && view.state.nodes.get(sourceDialog.nodeId)?.source ? <SourceCompareDialog key={sourceDialog.nodeId} conn={conn} copy={view.state.nodes.get(sourceDialog.nodeId)!} statuses={sourceStatus.copies} nodes={view.state.nodes}
        close={() => { setSourceDialog(null); sourceStatus.refresh() }} focus={nodeId => { sourceStatus.refresh(); setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })) }} /> : null}
      {sourceDialog?.kind === 'attach' && view.ready && view.space && view.state.nodes.get(sourceDialog.nodeId)?.source ? (() => {
        const workId = view.state.nodes.get(sourceDialog.nodeId)!.source!.workId
        return <AttachWorkDialog conn={conn} workId={workId} workName={view.projects.find(project => project.spaceId === workId)?.name ?? workId} project={{ spaceId: view.space.spaceId, name: view.space.name }}
          close={() => setSourceDialog(null)} attached={() => { setSourceDialog(null); sourceStatus.refresh() }} />
      })() : null}
      {newWork ? <WorkCreateDialog manuscript={newWork.manuscript} close={() => setNewWork(null)} host={{
        upload: file => uploadWriting(conn, file),
        create: createWork,
      }} /> : null}
      {gatherSeriesId ? <GatherSeriesDialog key={gatherSeriesId} close={() => setGatherSeriesId(null)} host={{
        preview: () => conn.rpc.call('writing.seriesPreview', { seriesId: gatherSeriesId }),
        create: createWork,
        workName: workId => view.projects.find(project => project.spaceId === workId)?.name,
      }} /> : null}
      {writingImportAt && view.ready ? <CanvasWritingImport key={spaceId} conn={conn} at={writingImportAt} close={closeWritingImport} created={nodeId => { setWritingImportAt(null); setWritingQuote(undefined); showWriting(nodeId); timelineReturnFocus.current = nodeId; setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })) }} /> : null}
      <BackupFileInput ref={backupPicker} pick={file => { void restoreWork(file).catch(fail(() => backupCopy.restoreFile)) }} />
      {timelineHost ? <TimelineEditor key={timelineHost.node.nodeId} host={timelineHost} /> : null}
      <input ref={timelineUpload} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => {
        const files = [...(event.currentTarget.files ?? [])]
        if (files.length) actions.onDropFiles(files, { x: 40, y: 40 })
        event.currentTarget.value = ''
      }} />
      {skillManager ? <SkillManager key={skillManager.spaceId} spaceId={skillManager.spaceId} importOpen={skillManager.importOpen} actions={skillActions} onClose={() => setSkillManager(null)} /> : null}
      {work.overlays}
      {settingsOpen && view.providers ? <ProviderSettings plugins={plugins && { ...plugins, monitor: { runtime: pluginRuntime, sessionId: openSessionId } }} updates={updates} draftId={settingsDraft} habitDraftId={settingsHabitDraft} initialProviderId={settingsService.providerId} openAddService={settingsService.add} {...(spaceId && !isSample ? { spaceId } : {})} onSkillsUsed={onRefreshSkills} localePreference={localePreference} onLocaleChange={onLocaleChange} telemetry={telemetry} {...(view.work.slots ? { slots: view.work.slots } : {})} projects={view.projects} {...(settingsSection ? { initialSection: settingsSection } : {})} catalog={view.providers} rpc={conn.rpc} providerCatalog={conn.providerCatalog} onClose={() => { if (guide.visible && guide.step === 2) void guide.recheck(); setSettingsOpen(false); setSettingsService({}); setSettingsSection(undefined); setSettingsDraft(undefined); setSettingsHabitDraft(undefined) }} onUpdated={() => {}} onProjectsChanged={conn.refreshProjects} onProjectNotice={text => notify({ kind: 'info', text })} /> : null}
      {packageDialog?.kind === 'export' ? <ExportProjectDialog key={packageDialog.spaceId} rpc={conn.rpc} spaceId={packageDialog.spaceId} name={packageDialog.name} defaultDir={view.projectsDir} onPickDirectory={onPickDirectory} onClose={() => setPackageDialog(null)} onExported={path => { setPackageDialog(null); notify({ kind: 'info', text: pkg.exported(path) }) }} /> : null}
      {packageDialog?.kind === 'import' ? <ImportProjectDialog rpc={conn.rpc} onPickDirectory={onPickDirectory} onClose={() => setPackageDialog(null)} onImported={project => {
        setPackageDialog(null)
        notify({ kind: 'info', text: pkg.imported(project.name) })
        if (project.skippedSkills?.length) notify({ kind: 'info', text: sm.skipped(project.skippedSkills.join(', ')) })
        void conn.refreshProjectsToOpen().then(() => selectLocalProject(project.spaceId)).catch(fail(() => currentMessages.current.refreshProjects))
      }} /> : null}
      {cloud && cloudPackage?.kind === 'upload' ? <CloudTransferEntry key={cloudPackage.spaceId} rpc={conn.rpc} spaceId={cloudPackage.spaceId} name={cloudPackage.name} onClose={closeCloudPackage}
        current={!cloudCanvas && view.space?.spaceId === cloudPackage.spaceId}
        onTeamsFailed={error => { closeCloudPackage(); fail(() => currentMessages.current.loadTeams)(error) }}
        // The moved project went to Recently deleted; the project list reconciles and leaves it if it is still open.
        onSourceTrashed={() => { void conn.refreshProjects().catch(fail(() => currentMessages.current.refreshProjects)) }}
        onOpenCloudProject={projectId => {
          closeCloudPackage()
          void cloud.refresh().then(() => cloud.openProject(projectId))
            .catch(error => notify({ kind: 'error', text: cm.current.openFailed(describeError(error, currentLocale.current)) }))
        }} /> : null}
      {/* Bound to the open cloud project: leaving it, losing access or a downgrade closes the dialog (the download carries on). */}
      {cloudPackage?.kind === 'download' && cloudCanvas?.projectId === cloudPackage.projectId ? <CloudDownloadEntry key={cloudCanvasConnId(cloudCanvas.conn)} conn={cloudCanvas.conn} rpc={conn.rpc}
        projectId={cloudPackage.projectId} name={cloudPackage.name} onClose={closeCloudPackage}
        onOpenLocalSpace={(id: string) => { closeCloudPackage(); void conn.refreshProjectsToOpen().then(() => selectLocalProject(id)).catch(fail(() => currentMessages.current.switchProject)) }} /> : null}
      {home.open ? <HomeOverlay projects={view.projects} projectId={cloudCanvas ? null : spaceId ?? null} projectsDir={view.projectsDir} slots={view.work.slots} jobs={usage?.jobs} currentJobs={running} seriesHost={seriesProjectHost}
        loadWorkItems={async () => (await conn.rpc.call<MethodResult<'work.list'>>('work.list', { scope: 'all' })).items}
        coverUrl={(id, cover) => `/previews/${encodeURIComponent(id)}/${encodeURIComponent(cover.assetVersionId)}/${cover.kind === 'video' ? 'poster' : 'thumbnail'}?t=${encodeURIComponent(conn.token)}`}
        onOpen={id => { home.hide(); void selectLocalProject(id).catch(fail(() => currentMessages.current.switchProject)) }}
        onCreateProject={onCreateProject} onPickDirectory={onPickDirectory} onImportProject={() => setPackageDialog({ kind: 'import' })}
        onCreateWork={cloudCanvas ? undefined : () => setNewWork({})} onClose={home.hide} /> : null}
      {deletingProject ? <ProjectDeleteDialog name={deletingProject.name} plan={deletingProject.plan} loading={deletingProject.loading} busy={deletingProject.busy} error={deletingProject.error} onClose={() => { if (!deletingProject.busy) setDeletingProject(null) }} onDelete={() => { void deleteProject() }} /> : null}

      {creatingProject ? <ProjectDialog projectsDir={view.projectsDir} seriesHost={seriesProjectHost} onClose={() => setCreatingProject(false)} onCreate={onCreateProject} onPickDirectory={onPickDirectory} /> : null}
      {removingSample ? <SampleRemoveDialog target={removingSample} current={sampleTarget(view.onboarding?.state)} onClose={() => setRemovingSample(null)}
        onChanged={() => { setRemovingSample(null); notify({ kind: 'info', text: om.removeChanged }) }}
        onRemove={async (target, everywhere) => { await conn.callOnboarding?.('onboarding.removeSample', { expectedRevision: target.revision, ...(everywhere ? { forceDetachPeers: true } : {}) }) }} /> : null}
      {telemetry?.ask && view.ready ? <TelemetryPrompt choose={telemetry.choose} onLater={telemetry.later} /> : null}
      {/* RFC 0065: comes from the app's state, so it is there again after the window was reopened and stays until it is closed or settled */}
      <NoticeStack notices={updates?.notCalledOff ? [{ id: NOT_CALLED_OFF, key: 'update-not-called-off', kind: 'error', text: um.notCalledOff }, ...notices] : notices} copyLabel={m.copyDraft} closeLabel={m.close} closeName={m.closeNotice}
        onDismiss={id => { if (id === NOT_CALLED_OFF) void window.visDesktop?.updates?.act({ type: 'acknowledge' }); else dismiss(id) }} />
    </div></CommandPaletteProvider></AgentModelsContext.Provider></AgentsContext.Provider>
  )
}

const EMPTY: ReadonlyMap<string, TranscriptItem> = new Map()
// Read only before the account controller exists; never refreshed, so it renders as unconfigured.
const INERT_CLOUD = new CloudConnection({ call: () => Promise.reject(new Error('Cloud account not ready')), openExternal: () => {}, openCanvas: () => {} })
const connIds = new WeakMap<SpaceConnection, number>()
let nextConnId = 0
/** Remounts per-connection pieces (status, download entry), so nothing from a previous connection carries over. */
function cloudCanvasConnId(conn: SpaceConnection): number {
  let id = connIds.get(conn)
  if (id === undefined) { id = ++nextConnId; connIds.set(conn, id) }
  return id
}
