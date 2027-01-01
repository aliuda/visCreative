import type { HandOverHost } from './hand-over-host'
import { findSkill, skillKey, type HandOverSummary } from '@vis/protocol'
import { agentLabel, useAgents, useAgentsLoaded } from './agents'
import { describeError, useFormat, useLocale, useMessages, useSaver } from '@vis/ui-kit'
import type { AgentCommand, AgentModelOption, AssetVersionView, ResolvedAssetPath, ApprovalMode, AgentKind, ApprovalDecision, ApprovalPayload, DeliveryState, JobView, SessionSummary, TranscriptItem, WorkItemView, WorkSessionView } from '@vis/protocol'
import { Fragment, type KeyboardEvent, type ReactNode, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ComposerInput, type ComposerInputHandle } from './ComposerInput'
import { parseSentMessageSegments } from './composerModel'
import { AgentMarkdown } from './AgentMarkdown'
import { NodePreview, RefThumbs, type RefPreview } from './RefThumb'
import { ApprovalCard } from './ApprovalCard'
import type { BatchApprovalActions } from './BatchApprovalCard'
import { workTranscript } from './workBlocks'
import { WorkBlock } from './WorkBlock'
import { SceneProposalCard, type SceneProposalHost } from './SceneProposalCard'
import { TimelineReviewStrip, type TimelineReviewCardHost } from './TimelineReviewCard'
import { OrganizeProposalCard, type OrganizeProposalHost } from './OrganizeProposalCard'
import { SkillDraftCard, type SkillDraftHost } from './SkillDraftCard'
import { HabitDraftCard, type HabitDraftHost } from './HabitDraftCard'
import { MemoryProposalCard, type MemoryProposalHost } from './MemoryProposalCard'
import { GenerationResult } from './GenerationResult'
import { type ProjectOption, type SkillOption, WorkspaceDialog, type WorkspaceInput, type DirectoryPicker } from './WorkspaceDialog'
import { compactCommand, mentionQuery, slashSkillQuery, plainTextSummary, workMessageText } from './workspaceUtils'
import { EMPTY_TREE_VIEW, WorkTree, type WorkTreeView, type WorkTreeProps } from './work/WorkTree'
import { WorkCardMenu } from './work/WorkCardMenu'
import { agentTabLabels, isRunning, mainSession } from './work/sessionPanelModel'
import { statusLabels, reparentTargets } from './work/model'
import { AgentIcon } from './AgentIcon'
import { ProjectSwitcher } from './ProjectSwitcher'
import { AgentConfigPicker } from './AgentConfigPicker'
import { AttachmentPreview, Attachments } from './Attachments'
import { MarkdownImageContext, useLocalImageImport, useViewedImagePaths, type ViewedImageHost, type ViewedImagePaths, type ViewedImageResolution, type ViewedImagesProps } from './ViewedImages'
import { ATTACHMENT_ACCEPT, type AttachmentDraft } from './attachmentState'
import { ApprovalModePicker } from './ApprovalModePicker'
import { HandOverDialog } from './HandOverDialog'
import { handOverMessages } from './hand-over-messages'
import { HandOverStatus } from './HandOverStatus'
import { firstSight, HandOverReportCard, handOverReportId } from './HandOverReport'
import { anchoredScrollTop } from './history'
import { pendingAgentConfigTurns } from './agentConfig'
import { skillCopyMessages, sessionMessages } from './messages'
import { transcriptNotice } from './activity'
import './session.css'

export type RefChip = { nodeId: string }
export type { RefPreview } from './RefThumb'

export type SessionPanelProps = ViewedImageHost & {
  sceneProposalHost?: SceneProposalHost
  /** RFC 0058 1.3: this session's timeline proposals and Agent timeline edits */
  timelineReviewHost?: TimelineReviewCardHost
  organizeProposalHost?: OrganizeProposalHost
  skillDraftHost?: SkillDraftHost
  habitDraftHost?: HabitDraftHost
  memoryProposalHost?: MemoryProposalHost

  scriptBatches?: ReadonlyMap<string, import('@vis/protocol').BatchView>
  onGetBatch?: BatchApprovalActions['onGetBatch']
  onRespondBatch?: BatchApprovalActions['onRespondBatch']
  resolveBatchShots?: BatchApprovalActions['resolveBatchShots']
  showProjectSwitcher?: boolean
  workTree?: WorkTreeProps
  projectAttention?: ReadonlySet<string>
  projects: ProjectOption[]
  projectsDir: string
  projectId: string | null
  onSelectProject(spaceId: string): Promise<void>
  onCreateProject(name: string, rootPath: string | undefined, agentKind: AgentKind | null): Promise<void>
  onDeleteProject?(spaceId: string): void
  onExportProject?(spaceId: string): void
  onImportProject?(): void
  onPickDirectory: DirectoryPicker
  onValidateDirectory(path: string): Promise<{ valid: boolean; error?: string }>
  onListSkills(input: { spaceId: string }): Promise<SkillOption[]>
  onRevealProject(): void
  resolveRef(nodeId: string): RefPreview
  onLocateRef(nodeId: string): void
  sessions: SessionSummary[]
  openSessionId: string | null
  onSelect(sessionId: string | null): void
  onLocate(workItemId: string): void
  onCreate(input: WorkspaceInput): Promise<void>
  /** Current session entries in ascending createdSeq order; null means not yet loaded */
  transcript: TranscriptItem[] | null
  generationJobs?: ReadonlyMap<string, JobView>
  hasMore: boolean
  onLoadMore(): Promise<void>
  onSetApprovalMode(sessionId: string, mode: ApprovalMode): Promise<void>
  /** Absent where hand-overs do not exist; the permission menu then leaves the entry out (RFC 0062) */
  handOver?: HandOverHost | undefined
  onResumeQueue(sessionId: string): Promise<void>
  onClearQueue(sessionId: string): Promise<void>
  onReopenQueue(sessionId: string): Promise<void>
  /** Streaming replies and thinking: entry id -> draft; the caller removes drafts when final entries arrive */
  composerDraft?: { sessionId: string; text: string; seq: number } | undefined
  drafts: ReadonlyMap<string, TranscriptItem>
  messageStates: ReadonlyMap<string, DeliveryState>
  refs: RefChip[]
  attachments: readonly AttachmentDraft[]
  onImportFiles(files: Iterable<File>): void
  onRemoveAttachment(id: string): void
  resolveAsset(assetVersionId: string): Promise<AssetVersionView>
  assetUrl(assetVersionId: string): string
  posterUrl(assetVersionId: string): string
  onAddAssetRef(asset: AssetVersionView): void
  /** Canvas nodes available for @ references; selected canvas nodes come first */
  mentionNodes: MentionNode[]
  /** Called while the @ list is open; library-only assets are added as fixed-version attachments */
  onSearchMentionAssets?(query: string): Promise<MentionAssets>
  onAddRef(nodeId: string): void
  onRemoveRef(nodeId: string): void
  skills: SkillOption[]
  onRefreshSkills?(): void
  onManageSkills?(importOpen: boolean): void
  selectedSkills: SkillOption[]
  onAddSkill(skill: SkillOption): void
  /** By name: an edit gives a Global skill another path while it stays the same choice */
  onRemoveSkill(name: string): void
  onAgentOptions(sessionId: string): Promise<AgentModelOption[]>
  onAgentCommands?(sessionId: string): Promise<AgentCommand[]>
  onSetAgentConfig(sessionId: string, config: SessionSummary['agentConfig']): Promise<void>
  onSend(text: string): Promise<void>
  /** Compact the Agent's context; rejects with the reason when it cannot start */
  onCompact(sessionId: string): Promise<void>
  onStop(sessionId: string): void
  onSendNow(sessionId: string, messageId: string): Promise<void>
  stopCancelsWork?: ReadonlySet<string>
  onRespondApproval(approvalId: string, decision: ApprovalDecision): Promise<void>
  /** A small display the host puts at the end of the heading. It may render nothing, and it gives way before the Agent tabs wrap. */
  monitor?: ReactNode
}

export type MentionNode = { nodeId: string; label: string; detail: string; selected: boolean; title?: string | undefined }
/** Library search for the @ list: asset filenames by the node IDs that use them, and assets on no canvas node */
export type MentionAssets = { names: ReadonlyMap<string, string>; assets: { asset: AssetVersionView; name: string }[] }

const NO_MENTION_ASSETS: MentionAssets = { names: new Map(), assets: [] }

function mentionAssetPreview(asset: AssetVersionView, name: string, p: Pick<SessionPanelProps, 'assetUrl' | 'posterUrl'>): RefPreview {
  const src = p.assetUrl(asset.assetVersionId)
  if (asset.kind === 'video') return { kind: 'video', src, label: name, posterSrc: p.posterUrl(asset.assetVersionId) }
  return asset.kind === 'image' || asset.kind === 'audio' ? { kind: asset.kind, src, label: name } : { kind: 'empty', nodeKind: 'image', label: name }
}

type ComposerDraft = { pendingAgentConfig: boolean; text: string; onTextChange(text: string | ((previous: string) => string)): void; sending: boolean; onSendingChange(sending: boolean): void }
const EMPTY_TRANSCRIPT: TranscriptItem[] = []

export function SessionPanel(p: SessionPanelProps) {
  const { resolutions: viewedPaths, reissueLocal, requestMarkdown } = useViewedImagePaths(p.openSessionId, p.transcript ?? EMPTY_TRANSCRIPT, p)
  // Local image handles imported from this panel show their registered version from then on
  const localImport = useLocalImageImport(p.importLocalImage, reissueLocal)
  const panel = useRef<HTMLElement>(null)
  const sm = useMessages(skillCopyMessages)
  const agents = useAgents()
  const agentsLoaded = useAgentsLoaded()
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  // The list unmounts in session view; keep collapse and search state here to preserve it on return
  const [treeView, setTreeView] = useState<WorkTreeView>(EMPTY_TREE_VIEW)
  const previousSessions = useRef(p.sessions)
  const [pendingConfig, setPendingConfig] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    const previous = previousSessions.current
    setPendingConfig(current => pendingAgentConfigTurns(previous, p.sessions, current))
    previousSessions.current = p.sessions
  }, [p.sessions])
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [sendingIds, setSendingIds] = useState<ReadonlySet<string>>(() => new Set())
  // Messages typed for any session of this project, not only the one on screen
  useSaver(() => sendingIds.size === 0 && Object.values(texts).every(value => !value.trim()))
  const draftId = p.openSessionId ?? ''
  const text = texts[draftId] ?? ''
  const sending = sendingIds.has(draftId)
  const setText = (value: string | ((previous: string) => string)) => setTexts(current => ({ ...current, [draftId]: typeof value === 'function' ? value(current[draftId] ?? '') : value }))
  const setSending = (value: boolean) => setSendingIds(current => { const next = new Set(current); if (value) next.add(draftId); else next.delete(draftId); return next })
  useEffect(() => { setTexts({}); setSendingIds(new Set()) }, [p.projectId])
  useEffect(() => {
    const draft = p.composerDraft
    if (!draft || draft.sessionId !== p.openSessionId) return
    setTexts(current => ({ ...current, [draft.sessionId]: [current[draft.sessionId], draft.text].filter(Boolean).join('\n\n') }))
  }, [p.composerDraft?.seq])
  const createTooltipId = useId()
  const [dialog, setDialog] = useState<'workspace' | null>(null)
  const sessions = [...p.sessions].sort((a, b) => a.createdAt - b.createdAt)
  const project = p.projects.find(project => project.spaceId === p.projectId)
  const openWorkSession = (item: WorkItemView, session: WorkSessionView) => { if (p.workTree) p.workTree.onSession(item, session); else p.onSelect(session.sessionId) }
  const expandedWork = p.workTree?.items.find(item => item.sessions.some(session => session.sessionId === p.openSessionId))
  const activeSession = sessions.find(session => session.sessionId === p.openSessionId)
  const workSessions = expandedWork?.sessions ?? []
  const labels = agentTabLabels(workSessions, locale, agents)
  return (
    <aside ref={panel} className="vis-session-panel" aria-label={m.sessions}>
      <div className="vis-session-content">
        {/* Without a switcher, the create button sits at the end of the search row */}
        {!p.openSessionId ? <div className={`vis-session-project${p.showProjectSwitcher === false ? ' is-inline' : ''}`}>
          {p.showProjectSwitcher !== false ? <ProjectSwitcher {...p} /> : null}
          <div className="vis-workspace-create"><button className="vis-workspace-new" disabled={!project} aria-label={m.startCreating} aria-describedby={createTooltipId} onClick={() => setDialog('workspace')}><PlusIcon /></button><span id={createTooltipId} role="tooltip" className="vis-create-tooltip">{m.startCreating}</span></div>
        </div> : <header className="vis-session-heading">
          <div className="vis-session-heading-row"><button type="button" className="vis-session-back" aria-label={m.backToList} title={m.backToList} onClick={() => p.onSelect(null)}><BackIcon /></button><strong>{expandedWork?.title ?? activeSession?.title ?? m.session}</strong>{activeSession && !workSessions.some(session => session.sessionId === activeSession.sessionId && session.archived) ? <button type="button" className="vis-session-save-skill" onClick={() => { setText(current => [current, sm.request].filter(Boolean).join('\n\n')); requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>('.vis-composer-editor')?.focus()) }}>{sm.saveAs}</button> : null}{expandedWork ? <div className="vis-slim-menu"><WorkCardMenu item={expandedWork} onAction={p.workTree?.onAction} onMove={p.workTree?.onMove} onReparent={p.workTree?.onReparent} parentTargets={reparentTargets(expandedWork, p.workTree?.items ?? [])} /></div> : null}</div>
          <div className="vis-session-heading-row"><span className="vis-slim-status">{expandedWork ? statusLabels(locale)[expandedWork.status] : ''}</span>{workSessions.length > 1 ? <div role="tablist" aria-label={m.agent} className="vis-agent-tabs" onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const index = workSessions.findIndex(session => session.sessionId === p.openSessionId)
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? workSessions.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + workSessions.length) % workSessions.length
            event.currentTarget.querySelectorAll<HTMLButtonElement>('button')[next]?.focus()
            openWorkSession(expandedWork!, workSessions[next]!)
          }}>{workSessions.map((session, index) => <button key={session.sessionId} role="tab" tabIndex={session.sessionId === p.openSessionId ? 0 : -1} aria-selected={session.sessionId === p.openSessionId} onClick={() => openWorkSession(expandedWork!, session)}><AgentIcon kind={session.agentKind} />{labels[index]}{session.archived ? m.archivedSuffix : ''}</button>)}</div> : <span>{activeSession ? <><AgentIcon kind={activeSession.agentKind} />{agentLabel(agents, activeSession.agentKind)}</> : ''}{workSessions[0]?.archived ? m.archivedSuffix : ''}</span>}{p.monitor ? <HeadingMonitor>{p.monitor}</HeadingMonitor> : null}</div>
          {expandedWork ? <div className="vis-session-heading-actions">{expandedWork.changeCount ? <button onClick={() => p.onLocate(expandedWork.workItemId)}>{m.locateCanvas}</button> : null}{expandedWork.status === 'in_review' ? <button onClick={() => p.workTree?.onAction?.(expandedWork, 'review')}>{m.review}</button> : null}</div> : null}
          {activeSession ? <QueueStatus key={activeSession.sessionId} session={activeSession} blocked={!!expandedWork && (expandedWork.status !== 'in_progress' && expandedWork.waitingSlotSince === null || workSessions.some(session => session.sessionId === activeSession.sessionId && session.archived))} onReopen={p.onReopenQueue} archived={agentsLoaded && !agents.some(agent => agent.kind === activeSession.agentKind) || workSessions.some(session => session.sessionId === activeSession.sessionId && session.archived)} onResume={p.onResumeQueue} onClear={p.onClearQueue} /> : null}
        </header>}
        <div className="vis-session-stack">
          {!p.openSessionId && p.workTree ? <WorkTree {...p.workTree} openSessionId={p.openSessionId} view={treeView} onViewChange={setTreeView} /> : null}
          {p.openSessionId ? activeSession ? <section key={activeSession.sessionId} className={`vis-session-card is-${activeSession.agentKind} is-expanded`}><div className="vis-conversation"><Conversation {...p} viewedPaths={viewedPaths} localImages={{ ...localImport, reissueLocal, requestMarkdown }} pendingAgentConfig={pendingConfig.has(activeSession.sessionId)} session={activeSession} text={text} onTextChange={setText} sending={sending} onSendingChange={setSending} /></div></section> : <div className="vis-session-empty">{m.loading}</div> : null}
        </div>
      </div>
      {dialog === 'workspace' && p.projectId ? <WorkspaceDialog projects={p.projects} projectId={p.projectId} onClose={() => setDialog(null)} onCreate={p.onCreate} onPickDirectory={p.onPickDirectory} onValidateDirectory={p.onValidateDirectory} onListSkills={p.onListSkills} /> : null}
    </aside>
  )
}

/** The end of the heading's second row. It is measured with the row on one line, so the Agent tabs never wrap because of it. */
function HeadingMonitor({ children }: { children: ReactNode }) {
  const slot = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const element = slot.current
    const row = element?.parentElement
    if (!element || !row) return
    const update = () => {
      element.removeAttribute('data-yields')
      if (!element.firstChild) return
      row.style.width = 'max-content'
      const needed = row.getBoundingClientRect().width
      row.style.width = ''
      element.toggleAttribute('data-yields', needed > row.getBoundingClientRect().width + 0.5)
    }
    const resize = new ResizeObserver(update)
    resize.observe(row)
    // Another session, Agent or language changes the row without changing its width
    const content = new MutationObserver(update)
    content.observe(row, { childList: true, characterData: true, subtree: true })
    update()
    return () => { resize.disconnect(); content.disconnect() }
  }, [])
  return <div ref={slot} className="vis-heading-monitor">{children}</div>
}

function BackIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13 8H3m4-4L3 8l4 4" /></svg>
}

function PlusIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
}

function WelcomeExampleIcon({ kind }: { kind: 'storyboard' | 'variants' | 'organize' }) {
  return <svg className="vis-welcome-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === 'storyboard' ? <><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M6 3v10M10 3v10" /></>
      : kind === 'variants' ? <><rect x="2" y="2.5" width="12" height="11" rx="2" /><circle cx="5.8" cy="6" r="1" /><path d="m2.5 11.5 3.3-3.2 2.4 2.4 2-2 3.3 2.8" /></>
      : <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><rect x="9" y="9" width="4.5" height="4.5" rx="1" /></>}
  </svg>
}

function WelcomeArrowIcon() {
  return <svg className="vis-welcome-arrow" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 11 11 5M6 5h5v5" /></svg>
}

/** Work that is running or waiting on the author, for a host that shows the panel collapsed. */
SessionPanel.Rail = function SessionRail({ workTree, openSessionId, onOpen }: { workTree: WorkTreeProps; openSessionId: string | null; onOpen(): void }) {
  const m = useMessages(sessionMessages)
  return <div className="vis-session-rail">
    {workTree.items.filter(item => isRunning(item) || item.waitingOn).map(item => {
      const session = mainSession(item.sessions)
      return session ? <button key={item.workItemId} className={`vis-session-icon${session.sessionId === openSessionId ? ' is-active' : ''}`} aria-label={m.expandSession(item.title)} title={item.title} onClick={() => { workTree.onSession(item, session); onOpen() }}><AgentIcon kind={session.agentKind} /><span className={`vis-work-activity is-${item.waitingOn ? 'waiting' : 'active'}`} aria-hidden="true" /></button> : null
    })}
  </div>
}

function QueueStatus({ session, archived, blocked, onReopen, onResume, onClear }: { session: SessionSummary; archived: boolean; blocked: boolean; onReopen(sessionId: string): Promise<void>; onResume(sessionId: string): Promise<void>; onClear(sessionId: string): Promise<void> }) {
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const format = useFormat()
  const count = session.queuedMessageCount ?? 0
  if ((!session.queuePaused && !blocked) || count === 0) return null
  const act = async (clear: boolean) => {
    if (clear && !window.confirm(m.withdrawQueueConfirm)) return
    setPending(true)
    setError(null)
    try { await (clear ? onClear : blocked ? onReopen : onResume)(session.sessionId) }
    catch (error) { setError(error) }
    finally { setPending(false) }
  }
  return <div className="vis-queue-status">
    <span role="status">{blocked ? m.queueEnded(format.number(count)) : m.queueCount(format.number(count))}</span>
    <span className="vis-queue-actions">
      <button disabled={pending || (archived && !blocked)} onClick={() => void act(false)}>{blocked ? m.reopenAndSend : m.continue}</button>
      {session.queuedMailOnly ? null : <button disabled={pending} title={m.clearQueueTitle} onClick={() => void act(true)}>{m.clearQueue}</button>}
    </span>
    {error ? <span role="alert">{describeError(error, locale)}</span> : null}
  </div>
}

function Conversation(p: SessionPanelProps & ComposerDraft & { session: SessionSummary; viewedPaths: ReadonlyMap<string, ViewedImageResolution>; localImages: ReturnType<typeof useLocalImageImport> & Pick<ViewedImagePaths, 'reissueLocal' | 'requestMarkdown'> }) {
  const agents = useAgents()
  const agentsLoaded = useAgentsLoaded()
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const scroller = useRef<HTMLDivElement>(null)
  const composerInput = useRef<ComposerInputHandle>(null)
  const composerElement = useMemo(() => ({ get current() { return composerInput.current?.element ?? null } }), [])
  const [previewAsset, setPreviewAsset] = useState<AssetVersionView | null>(null)
  const [previewError, setPreviewError] = useState<unknown>(null)
  const previewRequest = useRef(0)
  useEffect(() => () => { previewRequest.current++ }, [])
  const openViewedAsset = (assetVersionId: string) => {
    const request = ++previewRequest.current
    setPreviewError(null)
    if (p.locateViewedAsset?.(assetVersionId)) return
    void p.resolveAsset(assetVersionId).then(asset => { if (previewRequest.current === request) setPreviewAsset(asset) }, error => { if (previewRequest.current === request) setPreviewError(error) })
  }
  // A local image has nothing to resolve or locate on the canvas, so it opens straight in the same preview
  const [previewLocal, setPreviewLocal] = useState<{ handle: string; name: string; src: string } | null>(null)
  const localImageUrl = p.localImageUrl
  const openLocalImage = localImageUrl ? (handle: string, name: string) => setPreviewLocal({ handle, name, src: localImageUrl(handle) }) : undefined
  useEffect(() => {
    if (p.composerDraft?.sessionId !== p.session.sessionId) return
    const frame = requestAnimationFrame(() => composerInput.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [p.composerDraft?.seq])
  const viewedImages: ViewedImagesProps = { resolutions: p.viewedPaths, assetUrl: p.assetUrl, onOpenAsset: openViewedAsset, onOpenLocal: openLocalImage, imported: p.localImages.imported, importing: p.localImages.importing, localImageUrl: p.localImageUrl, onImportLocal: p.localImages.onImportLocal, onLocalImageError: p.localImages.reissueLocal, onMarkdownImages: p.localImages.requestMarkdown }
  const [visitedHistory, setVisitedHistory] = useState(false)
  const stick = useRef(true)
  const [loadingHistory, setLoadingHistory] = useState(false)
  const [historyError, setHistoryError] = useState<unknown>(null)
  const historyPending = useRef(false)
  const touchStart = useRef<{ y: number; atTop: boolean } | null>(null)
  const historyPosition = useRef<Array<{ element: HTMLElement; offset: number; itemIds?: string }> | null>(null)
  const captureHistoryPosition = () => {
    const el = scroller.current
    if (!el) return
    const top = el.getBoundingClientRect().top
    historyPosition.current = [...el.children].filter((child): child is HTMLElement => child instanceof HTMLElement && !child.matches('.vis-load-more,.vis-history-start') && child.getBoundingClientRect().bottom > top).map(element => ({ element, offset: element.getBoundingClientRect().top - top, ...(element.dataset.historyItems ? { itemIds: element.dataset.historyItems } : {}) }))
  }
  const loadHistory = async () => {
    setVisitedHistory(true)
    const el = scroller.current
    if (!el || !p.hasMore || historyPending.current) return
    historyPending.current = true
    stick.current = false
    captureHistoryPosition()
    setLoadingHistory(true)
    setHistoryError(null)
    try { await p.onLoadMore() }
    catch (error) { setHistoryError(error) }
    finally { historyPending.current = false; setLoadingHistory(false) }
  }
  const persisted = p.transcript ?? []
  const streaming = new Set<string>()
  const items = persisted.map(item => {
    const draft = p.drafts.get(item.itemId)
    if (!draft || draft.revision <= item.revision) return item
    streaming.add(item.itemId)
    return { ...draft, createdAt: item.createdAt, createdSeq: item.createdSeq }
  })
  for (const draft of p.drafts.values()) {
    if (persisted.some(item => item.itemId === draft.itemId)) continue
    streaming.add(draft.itemId)
    const item = draft.turnId ? draft : { ...draft, turnId: p.session.activeTurnId }
    const next = items.findIndex(existing => existing.createdAt > item.createdAt)
    items.splice(next < 0 ? items.length : next, 0, item)
  }
  const latestTurnId = p.session.activeTurnId ?? [...new Set(items.flatMap(item => item.turnId ? [item.turnId] : []))].at(-1)
  const queued = p.workTree?.items.some(item => item.waitingSlotSince !== null && item.sessions.some(session => session.sessionId === p.session.sessionId))
  const archived = p.workTree?.items.some(item => item.sessions.some(session => session.sessionId === p.session.sessionId && session.archived)) ?? false
  const owner = p.workTree?.items.find(item => item.workItemId === p.session.workItemId)
  const blocked = archived || !!owner && owner.status !== 'in_progress' && owner.waitingSlotSince === null
  const groups = workTranscript(items, p.generationJobs, queued ? null : p.session.activeTurnId, item => {
    const payload = item.payload as { messageId?: string; deliveryState?: DeliveryState }
    return ((payload.messageId ? p.messageStates.get(payload.messageId) : undefined) ?? payload.deliveryState) === 'draft'
  })

  // When at the bottom, stay pinned there as new content arrives
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && historyPosition.current && !loadingHistory) {
      const anchor = historyPosition.current.find(candidate => candidate.element.isConnected) ?? historyPosition.current.flatMap(candidate => {
        if (!candidate.itemIds) return []
        const ids = JSON.parse(candidate.itemIds) as string[]
        const element = [...el.querySelectorAll<HTMLElement>('[data-history-items]')].find(element => (JSON.parse(element.dataset.historyItems!) as string[]).some(id => ids.includes(id)))
        return element ? [{ ...candidate, element }] : []
      })[0]
      if (anchor) el.scrollTop = anchoredScrollTop(el.scrollTop, anchor.offset, anchor.element.getBoundingClientRect().top - el.getBoundingClientRect().top)
      historyPosition.current = null
    } else if (el && stick.current) el.scrollTop = el.scrollHeight
  })
  useEffect(() => { stick.current = true }, [p.session.sessionId])
  // RFC 0062: the author comes back to a finished hand-over with nothing said since. The report then starts at its top, once,
  // unless they are reading elsewhere or typing.
  const newest = items.findLast(item => item.kind === 'user' || (item.kind === 'notice' && handOverReportId(item.payload) !== undefined))
  const reportAt = useRef<number | null>(null)
  const showReport = (card: HTMLElement) => {
    const el = scroller.current
    if (!el || !stick.current) return
    const typing = p.text.trim() && document.activeElement === composerInput.current?.element
    if (!firstSight(handOverReportId(newest!.payload)!) || typing) { el.scrollTop = el.scrollHeight; return }
    el.scrollTop += card.getBoundingClientRect().top - el.getBoundingClientRect().top - 12
    reportAt.current = el.scrollTop
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 1
  }
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    // Child cards resolve media and expand independently of the transcript render.
    const observer = new ResizeObserver(() => { if (stick.current) el.scrollTop = el.scrollHeight })
    for (const child of el.children) observer.observe(child)
    return () => observer.disconnect()
  })

  return (
    <MarkdownImageContext.Provider value={viewedImages}>
      <div
        className="vis-transcript"
        ref={scroller}
        onTouchStart={event => { const touch = event.touches[0]; touchStart.current = touch ? { y: touch.clientY, atTop: event.currentTarget.scrollTop <= 1 } : null }}
        onTouchEnd={event => { const touch = event.changedTouches[0]; if (touchStart.current?.atTop && touch && touch.clientY - touchStart.current.y > 20) void loadHistory(); touchStart.current = null }}
        onWheel={event => {
          // Respond only to a new upward scroll after reaching the top; opening a session must not paginate automatically.
          if (event.deltaY < 0 && event.currentTarget.scrollTop <= 1) void loadHistory()
        }}
        onScroll={e => {
          const el = e.currentTarget
          // Where the report was shown, near the end is not the end: following it would cut off the report's edge
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < (el.scrollTop === reportAt.current ? 1 : 40)
          if (historyPending.current) captureHistoryPosition()
        }}
      >
        {p.transcript === null ? <div className="vis-session-empty">{m.loading}</div> : null}
        {p.hasMore ? <button className="vis-load-more" disabled={loadingHistory} onClick={() => void loadHistory()}>{loadingHistory ? m.loadingHistory : m.loadHistory}</button> : visitedHistory && items.length > 0 ? <span className="vis-history-start">{m.historyStart}</span> : null}
        {p.transcript !== null && items.length === 0 ? <div className="vis-session-welcome">
          <AgentIcon kind={p.session.agentKind} />
          <p>{m.emptySession}</p>
          <div className="vis-session-examples">
            {([['storyboard', m.exampleStoryboard], ['variants', m.exampleVariants], ['organize', m.exampleOrganize]] as const).map(([kind, example]) => (
              <button type="button" key={example} onClick={() => { p.onTextChange(example); composerInput.current?.focus() }}>
                <WelcomeExampleIcon kind={kind} />
                <span>{example}</span>
                <WelcomeArrowIcon />
              </button>
            ))}
          </div>
        </div> : null}
        {historyError ? <span role="alert">{describeError(historyError, locale)}</span> : null}
        {previewError ? <span role="alert">{describeError(previewError, locale)}</span> : null}
        {groups.map(group => group.kind === 'work'
          ? <WorkBlock key={group.itemId} block={group} expanded={group.active || group.turnId === latestTurnId} viewedImages={viewedImages} onStop={() => p.onStop(p.session.sessionId)} silentSince={group.active ? p.session.silentSince : null} turnStartedAt={p.session.activeTurnStartedAt} command={group.active ? p.session.activeCommand : null} items={items} jobs={p.generationJobs} onToggle={() => { const el = scroller.current; if (el && stick.current) el.scrollTop = el.scrollHeight }} />
          : group.kind === 'result'
            ? <GenerationResult key={group.job.jobId} job={group.job} archived={archived} resolveAsset={p.resolveAsset} assetUrl={p.assetUrl} posterUrl={p.posterUrl} onLocateRef={p.onLocateRef} onAddRef={p.onAddRef} onAddAssetRef={p.onAddAssetRef} />
            : group.kind === 'sceneProposal'
            ? <SceneProposalCard key={group.proposal.proposalId} proposal={group.proposal} host={p.sceneProposalHost} />
            : group.kind === 'organizeProposal'
            ? <OrganizeProposalCard key={group.receipt.proposalId} receipt={group.receipt} host={p.organizeProposalHost} />
            : group.kind === 'memoryProposal'
            ? <MemoryProposalCard key={group.itemId} receipt={group.receipt} host={p.memoryProposalHost} />
            : group.kind === 'skillDraft'
            ? <SkillDraftCard key={group.draft.draftId} draft={group.draft} host={p.skillDraftHost} />
            : group.kind === 'habitDraft'
            ? <HabitDraftCard key={group.draft.draftId} draft={group.draft} host={p.habitDraftHost} />
            : group.item.kind === 'approval'
            ? <ApprovalCard key={group.item.itemId} approval={group.item.payload as ApprovalPayload} onRespond={p.onRespondApproval} onLocateNode={p.onLocateRef}
              batch={p.scriptBatches?.get((group.item.payload as ApprovalPayload).batchId ?? '')} {...(p.onGetBatch ? { onGetBatch: p.onGetBatch } : {})} {...(p.onRespondBatch ? { onRespondBatch: p.onRespondBatch } : {})} {...(p.resolveBatchShots ? { resolveBatchShots: p.resolveBatchShots } : {})} />
            : <Item canSendNow={!blocked && !queued && (!agentsLoaded || agents.some(agent => agent.kind === p.session.agentKind))} onSendNow={messageId => p.onSendNow(p.session.sessionId, messageId)} stopCancelsWork={!p.session.activeCommand && (p.stopCancelsWork?.has(p.session.sessionId) ?? false)} blocked={blocked} agentKind={p.session.agentKind} key={group.item.itemId} item={group.item} streaming={streaming.has(group.item.itemId)} states={p.messageStates} resolveAsset={p.resolveAsset} assetUrl={p.assetUrl} posterUrl={p.posterUrl} resolveRef={p.resolveRef} onLocateRef={p.onLocateRef} handOverHost={p.handOver} handOverSummary={p.session.handOver} onReportShown={group.item === newest ? showReport : undefined} />)}
      </div>
      {p.timelineReviewHost ? <TimelineReviewStrip sessionId={p.session.sessionId} host={p.timelineReviewHost} folded={newest?.kind === 'notice'} /> : null}
      <HandOverStatus summary={p.session.handOver} lead={p.session.handOver?.leadSessionId === p.session.sessionId} host={p.handOver} messageInput={composerElement} />
      <Composer {...p} inputRef={composerInput} />
      {previewAsset ? <AttachmentPreview asset={previewAsset} src={p.assetUrl(previewAsset.assetVersionId)} onClose={() => { previewRequest.current++; setPreviewAsset(null) }} /> : null}
      {previewLocal ? <AttachmentPreview asset={{ assetVersionId: previewLocal.handle, kind: 'image', displayName: previewLocal.name }} src={previewLocal.src} onClose={() => setPreviewLocal(null)} /> : null}
    </MarkdownImageContext.Provider>
  )
}

function SkillIcon() {
  return <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 3.5C6 2 3.5 2 1.5 2.5v10C4 12 6 12.5 8 14c2-1.5 4-2 6.5-1.5v-10C12.5 2 10 2 8 3.5Zm0 0V14" /></svg>
}

function Item({ canSendNow, onSendNow, stopCancelsWork, blocked, agentKind, item, streaming, states, resolveRef, onLocateRef, resolveAsset, assetUrl, posterUrl, handOverHost, handOverSummary, onReportShown }: { canSendNow: boolean; onSendNow(messageId: string): Promise<void>; stopCancelsWork: boolean; blocked: boolean; agentKind: AgentKind; item: TranscriptItem; streaming: boolean; states: SessionPanelProps['messageStates']; handOverHost?: HandOverHost | undefined; handOverSummary?: HandOverSummary | undefined; onReportShown?: ((card: HTMLElement) => void) | undefined } & Pick<SessionPanelProps, 'resolveRef' | 'onLocateRef' | 'resolveAsset' | 'assetUrl' | 'posterUrl'>) {
  const agents = useAgents()
  const m = useMessages(sessionMessages)
  const format = useFormat()
  const stateLabels: Partial<Record<DeliveryState, string>> = { draft: m.deliveryDraft, submitted: m.deliverySubmitted, unknown: m.deliveryUnknown, rejected: m.deliveryRejected, withdrawn: m.deliveryWithdrawn }
  const payload = item.payload as any
  switch (item.kind) {
    case 'user': {
      const state: DeliveryState | undefined = states.get(payload?.messageId) ?? payload?.deliveryState
      // A command's own notice reports how it ended; delivery states describe messages
      const label = payload?.command ? undefined : state === 'draft' && blocked ? m.deliveryEnded : state ? stateLabels[state] : undefined
      const rawText = payload?.workDeliveryId ? workMessageText(payload.text) : payload?.text ?? ''
      const messageSegments = parseSentMessageSegments(rawText, payload?.skills)
      return (
        <div className="vis-item is-user">
          <div className="vis-user-heading">{m.you} <time dateTime={new Date(item.createdAt).toISOString()}>· {format.time(item.createdAt)}</time></div>
          {payload?.refs?.length ? <div className="vis-refs"><RefThumbs refs={payload.refs} resolveAsset={resolveAsset} assetUrl={assetUrl} posterUrl={posterUrl} resolveRef={resolveRef} onLocateRef={onLocateRef} /></div> : null}
          <div className="vis-user-text">{messageSegments.map((seg, idx) => seg.kind === 'skill' ? <span className="vis-skill-chip" key={`skill-${idx}-${seg.name}`} title={seg.name}><SkillIcon /><span className="vis-skill-chip-name">{seg.name}</span></span> : <Fragment key={`text-${idx}`}>{seg.text}</Fragment>)}</div>
          {label ? <div className="vis-item-meta"><span>{label}</span>{state === 'draft' && canSendNow && !payload?.workDeliveryId ? <SendNow messageId={payload.messageId} onSend={onSendNow} cancelsWork={stopCancelsWork} /> : null}</div> : null}
        </div>
      )
    }
    case 'assistant_text':
      // react-markdown does not render raw HTML, so tags in Agent output never execute
      return <div className={`vis-item is-assistant is-markdown${streaming ? ' is-streaming' : ''}`}><div className="vis-agent-heading"><AgentIcon kind={agentKind} />{agentLabel(agents, agentKind)}</div><div className="vis-message-markdown"><AgentMarkdown>{payload?.text ?? ''}</AgentMarkdown></div></div>
    case 'notice':
      return <NoticeItem payload={payload} handOverHost={handOverHost} handOverSummary={handOverSummary} assetUrl={assetUrl} posterUrl={posterUrl} onReportShown={onReportShown} />
    default:
      return null
  }
}

/** Notice entries keep their old rendering unless they announce an ended hand-over this panel can report. */
export function NoticeItem({ payload, handOverHost, handOverSummary, assetUrl, posterUrl, onReportShown }: { payload: Parameters<typeof transcriptNotice>[0]; handOverHost?: HandOverHost | undefined; handOverSummary?: HandOverSummary | undefined; onReportShown?: ((card: HTMLElement) => void) | undefined } & Pick<SessionPanelProps, 'assetUrl' | 'posterUrl'>) {
  const { locale } = useLocale()
  const handOverId = handOverHost ? handOverReportId(payload) : undefined
  if (handOverHost && handOverId) return <HandOverReportCard key={handOverId} handOverId={handOverId} host={handOverHost} summary={handOverSummary} assetUrl={assetUrl} posterUrl={posterUrl} onShown={onReportShown} />
  return <div className="vis-item is-notice">{transcriptNotice(payload, locale)}</div>
}

function SendNow({ messageId, onSend, cancelsWork }: { messageId: string; onSend(messageId: string): Promise<void>; cancelsWork: boolean }) {
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const send = async () => {
    if (pending || cancelsWork && !window.confirm(m.sendNowConfirm)) return
    setPending(true)
    setError(null)
    try { await onSend(messageId) }
    catch (error) { setError(error) }
    finally { setPending(false) }
  }
  return <><button className="vis-send-now" disabled={pending} onClick={() => void send()}>{m.sendNow}</button>{error ? <span role="alert">{describeError(error, locale)}</span> : null}</>
}

function Composer(p: SessionPanelProps & ComposerDraft & { inputRef: RefObject<ComposerInputHandle | null> }) {
  const agents = useAgents()
  const agentsLoaded = useAgentsLoaded()
  const m = useMessages(sessionMessages)
  const { locale } = useLocale()
  const { text, onTextChange: setText, sending, onSendingChange: setSending } = p
  const [pickerOpen, setPickerOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  // One popover serves two purposes: / or the Skill button selects skills; @ selects canvas nodes
  const [mode, setMode] = useState<'skill' | 'node'>('skill')
  const [slash, setSlash] = useState<ReturnType<typeof slashSkillQuery>>(null)
  const editor = p.inputRef
  const editorElement = useMemo(() => ({ get current() { return editor.current?.element ?? null } }), [editor])
  const fileInput = useRef<HTMLInputElement>(null)
  const attachmentsBlocked = p.attachments.some(item => item.status !== 'ready')
  const search = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLDivElement>(null)
  const skillButton = useRef<HTMLButtonElement>(null)
  const pickerId = useId()
  const filtered = p.skills.filter(skill => `${skill.name} ${skill.description}`.toLowerCase().includes(query.toLowerCase()))
  // query: the search these results answer; until it equals the open query a search is pending
  const [found, setFound] = useState<MentionAssets & { query?: string }>(NO_MENTION_ASSETS)
  const nodeQuery = pickerOpen && mode === 'node' ? query : null
  const searchAssets = p.onSearchMentionAssets
  useEffect(() => {
    if (nodeQuery === null || !searchAssets) { setFound(NO_MENTION_ASSETS); return }
    let current = true
    // A failed or stalled search offers no library options for this query, so Enter is never held for long
    const settleEmpty = () => { if (current) setFound(previous => previous.query === nodeQuery ? previous : { ...previous, assets: [], query: nodeQuery }) }
    // Debounced so typing a query costs one library search; filenames found earlier in this open list are kept for display
    const timer = setTimeout(() => void searchAssets(nodeQuery).then(result => {
      if (current) setFound(previous => ({ names: new Map([...previous.names, ...result.names]), assets: result.assets, query: nodeQuery }))
    }, settleEmpty), 150)
    const stalled = setTimeout(settleEmpty, 2000)
    return () => { current = false; clearTimeout(timer); clearTimeout(stalled) }
  }, [nodeQuery, searchAssets])
  const matches = (...fields: (string | undefined)[]) => fields.filter(Boolean).join(' ').toLowerCase().includes(query.toLowerCase())
  const nodes = p.mentionNodes.map(node => {
    const preview = p.resolveRef(node.nodeId)
    const name = found.names.get(node.nodeId)
    const named = name && name !== node.label ? { ...node, detail: [name, node.detail].filter(Boolean).join(' · ') } : node
    if (preview.kind !== 'text') return named
    const summary = plainTextSummary(preview.text).replace(/\s+/g, ' ')
    return { ...named, label: summary ? summary.length > 18 ? `${summary.slice(0, 18)}…` : summary : node.label }
  }).filter(node => matches(node.label, node.detail, node.title))
  // Only the answer to the current query: an older one could put a stale asset under Enter during the debounce
  const libraryAssets = found.query === nodeQuery ? found.assets.filter(item => matches(item.name)) : []
  const options = [...nodes.map(node => ({ node })), ...libraryAssets.map(item => ({ item }))]
  const session = p.sessions.find(session => session.sessionId === p.openSessionId)
  const canCompact = agents.some(agent => agent.kind === session?.agentKind && agent.capabilities.compact)
  const [agentCommands, setAgentCommands] = useState<AgentCommand[] | null>(null)
  const loadCommands = p.onAgentCommands
  const activeTurnId = session?.activeTurnId ?? null
  const sessionId = session?.sessionId
  useEffect(() => { setAgentCommands(null) }, [sessionId, session?.agentKind])
  useEffect(() => {
    if (!sessionId || !loadCommands) return
    if (!(pickerOpen && mode === 'skill') && agentCommands !== null) return
    let active = true
    void loadCommands(sessionId).then(commands => { if (active) setAgentCommands(commands) }, () => {})
    return () => { active = false }
  }, [sessionId, loadCommands, pickerOpen, mode, activeTurnId])
  const availableCommands = useMemo<AgentCommand[]>(() => {
    if (agentCommands) return agentCommands
    return canCompact ? [{ name: 'compact', description: m.compactDescription, execution: 'compact' }] : []
  }, [agentCommands, canCompact, m.compactDescription])
  // Commands are offered only while the slash word is the whole message, never from the Skill button
  const showCommands = mode === 'skill' && Boolean(slash) && !p.selectedSkills.length && /^\/[^\s/]*$/.test(text.trim())
  const matchedCommands = useMemo(() => {
    if (!showCommands) return []
    const needle = query.toLowerCase()
    return availableCommands.filter(cmd => !needle || cmd.name.toLowerCase().includes(needle) || cmd.description.toLowerCase().includes(needle))
  }, [showCommands, availableCommands, query])
  const commandCount = matchedCommands.length
  // A bare / keeps the first Skill under Enter
  const firstIndex = commandCount && !query && filtered.length ? commandCount : 0
  const count = mode === 'skill' ? commandCount + filtered.length : options.length
  useEffect(() => { if (pickerOpen && mode === 'skill') p.onRefreshSkills?.() }, [pickerOpen, mode, p.onRefreshSkills])
  useEffect(() => { setIndex(firstIndex) }, [query, firstIndex, mode])
  // Library results arrive after the query changed; keep the highlight on an existing option
  useEffect(() => { setIndex(value => Math.min(value, Math.max(0, count - 1))) }, [count])
  useEffect(() => { picker.current?.querySelector('.is-active')?.scrollIntoView({ block: 'nearest' }) }, [index, count])
  useEffect(() => {
    if (!pickerOpen) return
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node
      if (!picker.current?.contains(target) && !skillButton.current?.contains(target) && !editor.current?.element?.contains(target)) setPickerOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [pickerOpen, editor])
  const choose = (skill: SkillOption) => {
    p.onAddSkill(skill)
    editor.current?.insertSkill(skill, slash)
    setPickerOpen(false)
    setSlash(null)
  }
  const chooseOption = (option: typeof options[number]) => {
    if ('node' in option) p.onAddRef(option.node.nodeId)
    // The library name can differ from the version's own displayName; the chip shows what the list showed
    else p.onAddAssetRef({ ...option.item.asset, displayName: option.item.name })
    if (slash) editor.current?.replaceRange(slash.start, slash.end, [])
    else editor.current?.focus()
    setPickerOpen(false)
    setSlash(null)
  }
  // In unspaced writing an @ is often followed by ordinary text; a query that matches nothing shows no list, and keys
  // keep their usual meaning (Enter sends, arrows move the caret)
  const mentionListShown = pickerOpen && mode === 'node' && (count > 0 || !query)
  const activeOption = mentionListShown ? options[index] : undefined
  const searching = !!searchAssets && nodeQuery !== null && found.query !== nodeQuery
  // Start of the @ the author dismissed with Escape: moving the caret within it does not reopen the list, typing does,
  // and leaving it ends the dismissal
  const dismissed = useRef<number | null>(null)
  const trigger = useCallback((linear: string, caret: number, caretOnly: boolean) => {
    if (caretOnly && pickerOpen && mode === 'skill' && !slash) return
    const skill = slashSkillQuery(linear, caret)
    const node = skill ? null : mentionQuery(linear, caret)
    if (caretOnly && node && node.start === dismissed.current) {
      // Close rather than keep whatever is open: a list for another @ would remove that token on Enter
      setPickerOpen(false)
      setSlash(null)
      return
    }
    dismissed.current = null
    const match = skill ?? node
    setSlash(match)
    setMode(node ? 'node' : 'skill')
    setPickerOpen(Boolean(match))
    setQuery(match?.query ?? '')
  }, [pickerOpen, mode, slash])
  const pickerKey = (event: KeyboardEvent<HTMLElement>) => {
    if (!pickerOpen || event.nativeEvent.isComposing) return false
    if (event.key === 'Escape' && (mode === 'skill' || mentionListShown)) { event.preventDefault(); event.stopPropagation(); setPickerOpen(false); if (mode === 'node') dismissed.current = slash?.start ?? null; return true }
    // With no list shown, Escape still dismisses this @ so a late library answer cannot pop a list up, but it is not consumed
    if (event.key === 'Escape' && mode === 'node') { setPickerOpen(false); dismissed.current = slash?.start ?? null; return false }
    // With no option to pick (hidden list, or an empty one for a bare @), keys keep their usual meaning
    if (mode === 'node' && (!mentionListShown || options.length === 0)) {
      // A library match for this query may still be on its way; Enter neither sends the @ text nor picks yet
      if (event.key === 'Enter' && !event.shiftKey && searching) { event.preventDefault(); return true }
      return false
    }
    // Only bare arrows move through the list: with a modifier they are caret jumps or extend the selection, and on
    // macOS Cmd+Down is the usual way to reach the end of the text (Ctrl+End does nothing there)
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      setIndex(value => (value + (event.key === 'ArrowDown' ? 1 : -1) + Math.max(1, count)) % Math.max(1, count))
      return true
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (mode === 'skill' && index < commandCount) { const cmd = matchedCommands[index]; if (cmd) chooseCommand(cmd) }
      else if (mode === 'skill') { const skill = filtered[Math.min(index - commandCount, filtered.length - 1)]; if (skill) choose(skill) } else { const option = options[Math.min(index, options.length - 1)]; if (option) chooseOption(option) }
      return true
    }
    return false
  }

  const archived = p.workTree?.items.some(item => item.sessions.some(session => session.sessionId === p.openSessionId && session.archived)) ?? false
  const owner = p.workTree?.items.find(item => item.workItemId === session?.workItemId)
  const workEnded = !!owner && (owner.status !== 'in_progress' && owner.waitingSlotSince === null || owner.sessions.some(agent => agent.sessionId === session?.sessionId && agent.archived))
  const registered = !agentsLoaded || agents.some(agent => agent.kind === session?.agentKind)
  const running = Boolean(session?.activeTurnId)
  const hm = useMessages(handOverMessages)
  const [handingOver, setHandingOver] = useState(false)
  const handedOver = session?.handOver?.status === 'active' ? session.handOver : undefined
  // The message box asks for the task until it is on its way
  const awaitingTask = handedOver?.awaitingTask && handedOver.leadSessionId === session?.sessionId && !running && !session?.queuedMessageCount
  const stopping = running && !text.trim()
  const [resumeError, setResumeError] = useState<unknown>(null)
  const [compactHint, setCompactHint] = useState(false)
  useEffect(() => { setCompactHint(false) }, [text])
  const command = canCompact && !p.selectedSkills.length ? compactCommand(text) : null
  // Compaction leaves everything else in the composer alone, and must not resume a paused queue
  const compact = async () => {
    if (!session || sending || !registered) return
    setSending(true)
    setResumeError(null)
    setPickerOpen(false)
    setSlash(null)
    try {
      await p.onCompact(session.sessionId)
      setText(current => current === text ? '' : current)
    } catch (error) { setResumeError(error)
    } finally {
      setSending(false)
    }
  }
  /** From a partly typed word the first Enter completes it and the next one runs it */
  function chooseCommand(cmd: AgentCommand) {
    if (cmd.execution === 'compact') {
      if (command === 'run') { void compact(); return }
      setText('/compact')
      setPickerOpen(false)
      setSlash(null)
      requestAnimationFrame(() => editor.current?.setCaret('/compact'.length))
      return
    }
    const bare = `/${cmd.name}`
    if (text.trim().toLowerCase() === bare.toLowerCase() && !cmd.argumentHint) {
      setPickerOpen(false)
      setSlash(null)
      void send()
      return
    }
    const filled = cmd.argumentHint ? `${bare} ` : bare
    setText(filled)
    setPickerOpen(false)
    setSlash(null)
    requestAnimationFrame(() => editor.current?.setCaret(filled.length))
  }
  const send = async () => {
    if (command === 'run') return compact()
    if (command === 'arguments') { setCompactHint(true); return }
    const plain = text.trim()
    const body = editor.current ? editor.current.getState().sendText : plain
    if (!plain || !body || sending || attachmentsBlocked || !registered) return
    setSending(true)
    setResumeError(null)
    try {
      if (session?.queuePaused) await p.onResumeQueue(session.sessionId)
      await p.onSend(body)
      setText(current => current === text ? '' : current)
    } catch (error) { setResumeError(error) /* Retain the draft for retry */
    } finally {
      setSending(false)
    }
  }

  return (
    <fieldset className="vis-composer" disabled={archived || !registered}
      onDragOver={event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.stopPropagation() } }}
      onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); event.stopPropagation(); if (!archived) p.onImportFiles(event.dataTransfer.files) } }}
      onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); if (!archived) p.onImportFiles(event.clipboardData.files) } }}
    >
      {!registered ? <p className="vis-composer-hint">{m.agentUnregistered}</p> : null}
      {archived ? <p className="vis-composer-hint">{m.archivedHint}</p> : null}
      <div className="vis-composer-card">
        <div className="vis-refs">
          <Attachments attachments={p.attachments} onRemove={p.onRemoveAttachment} assetUrl={p.assetUrl} posterUrl={p.posterUrl} />
          <RefThumbs refs={p.refs} resolveRef={p.resolveRef} onLocateRef={p.onLocateRef} onRemoveRef={p.onRemoveRef} />
        </div>
        {mentionListShown ? <div ref={picker} className="vis-popover vis-skill-picker vis-mention-picker">
          {activeOption ? <div className="vis-mention-preview"><NodePreview preview={'node' in activeOption ? p.resolveRef(activeOption.node.nodeId) : mentionAssetPreview(activeOption.item.asset, activeOption.item.name, p)} large /></div> : null}
          <div id={pickerId} role="listbox" aria-label={m.canvasNodes} className="vis-skill-list">{nodes.map((node, itemIndex) => <button type="button" role="option" aria-selected={itemIndex === index} className={`vis-mention-option${itemIndex === index ? ' is-active' : ''}`} tabIndex={-1} key={node.nodeId} onPointerMove={() => setIndex(itemIndex)} onClick={() => chooseOption({ node })}><NodePreview preview={p.resolveRef(node.nodeId)} /><span className="vis-mention-info"><strong>@{node.label}{p.refs.some(ref => ref.nodeId === node.nodeId) ? ' ✓' : ''}</strong>{node.detail || node.selected ? <span>{[node.detail, node.selected ? m.selectedOnCanvas : ''].filter(Boolean).join(' · ')}</span> : null}</span></button>)}{!options.length ? <div className="vis-skill-empty">{p.mentionNodes.length ? m.noMatchingNodes : m.noReferenceNodes}</div> : null}
            {libraryAssets.length ? <div role="group" aria-label={m.libraryAssets}><div className="vis-mention-group" aria-hidden="true">{m.libraryAssets}</div>{libraryAssets.map((item, assetIndex) => {
              const itemIndex = nodes.length + assetIndex
              const attached = p.attachments.some(draft => draft.status === 'ready' && draft.asset.assetVersionId === item.asset.assetVersionId)
              return <button type="button" role="option" aria-selected={itemIndex === index} className={`vis-mention-option${itemIndex === index ? ' is-active' : ''}`} tabIndex={-1} key={item.asset.assetVersionId} onPointerMove={() => setIndex(itemIndex)} onClick={() => chooseOption({ item })}><NodePreview preview={mentionAssetPreview(item.asset, item.name, p)} /><span className="vis-mention-info"><strong>@{item.name}{attached ? ' ✓' : ''}</strong><span>{m.libraryVersion(item.asset.version)}</span></span></button>
            })}</div> : null}</div>
        </div> : null}
        {pickerOpen && mode === 'skill' ? <div ref={picker} className="vis-popover vis-skill-picker">
          <input ref={search} aria-label={m.searchSkill} placeholder={m.searchSkill} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={pickerKey} />
          <div id={pickerId} role="listbox" aria-label={m.skill} className="vis-skill-list">{commandCount ? <div role="group" aria-label={m.commands}><div className="vis-mention-group" aria-hidden="true">{m.commands}</div>{matchedCommands.map((cmd, cmdIndex) => <button key={cmd.name} type="button" role="option" aria-selected={index === cmdIndex} className={index === cmdIndex ? 'is-active' : ''} tabIndex={-1} onPointerMove={() => setIndex(cmdIndex)} onClick={() => chooseCommand(cmd)}><strong>/{cmd.name}{cmd.argumentHint ? <small className="vis-skill-scope">{cmd.argumentHint}</small> : null}</strong><span>{cmd.execution === 'compact' ? (running ? m.compactBusy : m.compactDescription) : cmd.description}</span></button>)}</div> : null}{commandCount && filtered.length ? <div className="vis-mention-group vis-skill-group-divider" aria-hidden="true">{m.skill}</div> : null}{filtered.map((skill, skillIndex) => { const itemIndex = commandCount + skillIndex; return <button type="button" role="option" aria-selected={itemIndex === index} className={itemIndex === index ? 'is-active' : ''} tabIndex={-1} key={skill.path} title={skill.path} onPointerMove={() => setIndex(itemIndex)} onClick={() => choose(skill)}><strong>/{skill.name}{findSkill(p.selectedSkills, skill.name) ? ' ✓' : ''}{skill.scope === 'global' ? <small className="vis-skill-scope">{m.globalSkill}</small> : null}</strong><span>{skill.description}</span></button> })}{!filtered.length && !commandCount ? <div className="vis-skill-empty">{p.skills.length ? m.noMatchingSkills : m.noProjectSkills}</div> : null}</div>
          <div className="vis-skill-picker-actions"><button type="button" onClick={() => { setPickerOpen(false); skillButton.current?.focus(); p.onManageSkills?.(true) }}>{m.importSkill}</button><button type="button" onClick={() => { setPickerOpen(false); skillButton.current?.focus(); p.onManageSkills?.(false) }}>{m.manage}</button></div>
        </div> : null}
        <ComposerInput
          ref={editor}
          sessionId={p.openSessionId}
          text={text}
          selectedSkills={p.selectedSkills}
          disabled={archived || !registered}
          ariaLabel={m.messageAgent}
          placeholder={awaitingTask ? hm.taskPlaceholder : m.messagePlaceholder}
          ariaControls={mentionListShown || pickerOpen && mode === 'skill' ? pickerId : undefined}
          removeSkillLabel={m.removeSkill}
          skillUnavailableLabel={m.skillUnavailable}
          onTextChange={setText}
          onRemoveSkill={p.onRemoveSkill}
          onCaretChange={trigger}
          onPickerKeyDown={pickerKey}
          onSend={() => { void send() }}
        />
        {/* Tool buttons always stay on one composer row: a long model label truncates, and they never move into a menu */}
        <div className="vis-composer-toolbar">
          <div className="vis-composer-tools">
            <input ref={fileInput} type="file" accept={ATTACHMENT_ACCEPT} multiple hidden aria-label={m.chooseAttachments} onChange={event => { p.onImportFiles(event.currentTarget.files ?? []); event.currentTarget.value = '' }} />
            <button type="button" className="vis-ref-add" aria-label={m.importAsset} title={m.importAssetTitle} onClick={() => fileInput.current?.click()}>{m.importAssetSymbol}</button>
            <button ref={skillButton} className="vis-ref-add" type="button" aria-label={m.skill} aria-expanded={pickerOpen && mode === 'skill'} onClick={() => { setMode('skill'); setPickerOpen(value => mode !== 'skill' || !value); setSlash(null); setQuery(''); queueMicrotask(() => search.current?.focus()) }}>{m.addSkill}</button>
            {session && !handedOver && agents.some(agent => agent.kind === session.agentKind && agent.capabilities.approvals) ? <ApprovalModePicker mode={session.approvalMode ?? 'ask'} onSave={mode => p.onSetApprovalMode(session.sessionId, mode)}
              handOver={p.handOver && !owner?.parentId ? { onChoose: () => setHandingOver(true), ...(workEnded ? { blocked: 'handover.session_busy' } : {}) } : undefined} /> : null}
            {session && agents.some(agent => agent.kind === session.agentKind && agent.capabilities.models) ? <AgentConfigPicker key={session.sessionId} session={session} pending={false} onOptions={p.onAgentOptions} onSave={p.onSetAgentConfig} /> : null}
          </div>
          <button type="button" className={`vis-send-button${stopping ? ' is-stop' : ''}`} aria-label={stopping ? m.stop : m.send} title={stopping ? m.stop : m.sendHint} disabled={!stopping && (!text.trim() || sending || attachmentsBlocked && !command)} onClick={() => { if (stopping && p.openSessionId) p.onStop(p.openSessionId); else void send() }}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{stopping ? <rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" stroke="none" /> : <path d="M8 13V3m-4 4 4-4 4 4" />}</svg>
          </button>
        </div>
      </div>
      {handingOver && session && p.handOver ? <HandOverDialog sessionId={session.sessionId} host={p.handOver} onClose={() => setHandingOver(false)} taskInput={editorElement} /> : null}
      {p.pendingAgentConfig ? <span className="vis-composer-hint" role="status">{m.nextTurn}</span> : null}
      {compactHint ? <span className="vis-composer-hint" role="alert">{m.compactNoArguments}</span> : null}
      {running && !workEnded && !command && (text.trim() || (session?.queuedMessageCount ?? 0) > 0) ? <span className="vis-composer-hint" role="status">{m.sendAfterTurn}</span> : null}
      {session?.queuePaused ? <span className="vis-composer-hint" role="status">{m.queuePaused}</span> : null}
      {resumeError ? <span role="alert">{describeError(resumeError, locale)}</span> : null}
    </fieldset>
  )
}
