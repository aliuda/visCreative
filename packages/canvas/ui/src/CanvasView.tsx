import { MovExportDialog } from './MovExportDialog'
import { ChevronRightIcon, CloseIcon, IconButton, describeError, useCommands, useFormat, useLocale, useMessages, useSaver } from '@vis/ui-kit'
import { messages, controlMessages, organizeProposalMessages } from './messages'
import { nodeWheel } from './wheel'
import { constrainedMoves, fitFrameOps, frameCreationOps, growFrames, growthSignature, leaveFrameOps, memberMoveOps } from './frameBounds'
import { frameSelectionBounds, planOrganize, organizePlanDigest } from '@vis/canvas-layout'
import { canvasCommands, canvasVisible, EmptyShortcuts, ShortcutDialog, useCanvasZoomKeys, type CanvasZoomKey } from './shortcuts'
import { CodeRender } from './CodeRender'
import { OrganizationPreview } from './OrganizationPreview'
import { OrganizeProposalBar } from './OrganizeProposalBar'
import { editOrganizeReview, editableGroupsFromSpecs, sameOrganizeGroups, sanitizeOrganizeGroups, seedOrganizeGroups, type EditableOrganizeGroup, type OrganizeReview } from './organize-proposal'
import { OrganizeGroupEditor } from './OrganizeGroupEditor'
import { PipelineOverview, type PipelineOverviewState, type PipelinePreview, type SuggestSettingsResult } from './PipelineOverview'
import { pipelineMessages } from './pipeline-messages'
import {
  applyNodeChanges, Background, BackgroundVariant, getNodesBounds, getViewportForBounds, type NodeChange, type OnNodeDrag, type NodeMouseHandler, type NodeProps,
  NodeResizer, NodeToolbar, Panel, Position, type Viewport,
  ReactFlow, ReactFlowProvider, useNodesInitialized, useReactFlow, useStore, useStoreApi,
} from '@xyflow/react'
import { flushSync } from 'react-dom'
import { ORGANIZE_LIMITS, type BatchView, type CanvasOp, type FrameColor, type GenerationOperation, type JobView, type MediaKind, type MediaTaskView, type MethodParams, type MethodResult, type NodeKind, type NodeView, type OrganizeMode, type OrganizeColumns, type OrganizeProposal, type SlotView, type SlotVersionView } from '@vis/protocol'
import type { ScriptActions, ScriptAgentState } from './script-ui'
import { createContext, memo, type CSSProperties, type DependencyList, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode, type SetStateAction, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import '@xyflow/react/dist/style.css'
import './canvas.css'
import { AudioPlayer } from './AudioPlayer'
import { CanvasHud } from './CanvasHud'
import { CanvasMiniMap } from './CanvasMiniMap'
import { CanvasHistoryControls, type CanvasHistoryActions } from './CanvasHistoryControls'
import { CanvasToolbar, type CanvasTool } from './CanvasToolbar'
import { Icon } from './Icon'
import { Lightbox, mediaSlot, openPreview } from './Lightbox'
import { isEditing } from './VideoPlayer'
import { useGenerationChoice } from './ModelPicker'
import { PromptPanel } from './PromptPanel'
import { usePromptPanelBounds } from './prompt-panel-bounds'
import type { GenerationChoice } from './params'
import type { OperationRequest } from './operation-panel'
import { isOperationSource } from './generation-provenance'
import { extensionPosition, freePosition, inputEdges, nodeSize, FRAME_COLORS, FRAME_MIN_SIZE, frameMembers, frameMoveBatch, frameMoveOps, layoutIndex, type LayoutIndex } from './graph'
import { useNodeVersions, VersionMedia } from './VersionStrip'
import { WRITING_LIMITS, writingWordCount, LocalOperation } from '@vis/protocol'
import { OPERATION_PANELS } from './operations-ui'
import { FloatingNodeToolbar } from './FloatingNodeToolbar'
import { NodeOperationsToolbar } from './NodeOperationsToolbar'
import { SelectionToolbar, SnapGuides } from './SelectionToolbar'
import { alignTargets, buildSnapCandidates, distributeTargets, matchingSnapLines, querySnap, sameSnapLines, selectionBounds, type Align, type LayoutTarget, type SnapCandidates, type SnapLines } from './selectionLayout'
import { NodeLabel } from './NodeLabel'
import type { ZoomScaleRef } from './zoom-scale'
import { toolbarMessages } from './toolbar-messages'
import { toolbarFocusIndex, type ToolbarEntry } from './toolbar'
import { ScriptNodeContent } from './ScriptNode'
import { TimelineNodeContent } from './TimelineNode'
import { canCreateTimeline, timelineReadingOrder } from './timeline-card'
import { timelineMessages } from './timeline-messages'
import { previzMessages } from './previz-messages'
import { PrevizNodeContent } from './PrevizNode'
import { sceneMessages } from './scene-messages'
import './scene-node.css'
import type { ScriptPartProps } from './script-ui'
import { ScriptAgentBar } from './scriptParts'
import { scriptMessages } from './script-messages'
import { PromptRefInput, type PromptRefInputHandle } from './PromptRefInput'
import { ReferenceStrip } from './ReferenceStrip'
import { numberedReferences } from './prompt-references'
import { moveFlowNodes, selectFlowNodes, toFlowNode, type VisNode, type VisNodeData } from './flow-nodes'
import { shallowEqual, usePublishedStore, useShallowValue, useStableCallback, useStoreSelector, type SnapshotStore } from './render-state'
import { nodeTitleNumbers } from './node-title'
import { CanvasDetailProvider, useCanvasDetail, useZoomTrackers, zoomSelector } from './canvas-detail'
import { FrameHeader } from './FrameHeader'
import { TextDisplay } from './TextDisplay'
import { markdownOpening } from './text-detail'
import { zoomedViewport } from './viewport'
import { visibleArea } from './visible-area'
import { frameRunningStates } from './frame-running'
import { historySelection, type CanvasHistorySource } from './history-state'
import type { PreviewLoader } from './peaks'
import { DraftConflictNotice } from './DraftConflictNotice'
import { CollaborationLayer, type CanvasCollaboration } from './Collaboration'
import { createFrameScheduler } from './gesture'
import { ZoomScaleContext } from './zoom-scale'
import { createNodeStateStore, NodeStateContext, type SlotDraft, useForgetNodeState, useNodeRef, useNodeState } from './node-state'
import { watchModalDialogs } from './modal-dialogs'
import { OPERATION_STATE } from './OperationPromptPanel'
import { LOCAL_OPERATION_EDITS, LOCAL_OPERATION_STATE } from './MediaOperationPanels'
import { VersionAuthorContext } from './version-author'

// Show menu shortcut hints for the current platform
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+'

export type Layout = { x: number; y: number; w: number; h: number }
export type TextCommitResult = 'ok' | 'conflict'

// 0023: script node actions are defined in script-ui.ts
export type CanvasActions = ScriptActions & {
  /** Undo and redo of the host's canvas history. Absent where the author cannot edit, which hides the buttons. Keep the object stable. */
  history?: CanvasHistoryActions | undefined
  onPreview?: PreviewLoader | undefined
  onOpenPreviz?(nodeId: string, panelId?: string): void
  onOpenScene?(nodeId: string): void
  /** `destination` is the panelDestination the author saw; the host does nothing if the panel has another one by now.
   *  Rejects with `jobFailed: true` only when the generation job is known to have failed, so that asking again may start a new one. */
  onPrevizPanel?(request: { nodeId: string; panelId: string; action: 'set_frame' | 'generate'; destination: string; prompt: string; requestId: string; choice?: GenerationChoice }): Promise<void>
  onPrevizDraft?(nodeId: string, text: string): void
  onPrevizExtract?(nodeId: string, assetVersionId: string, fillDurations?: boolean): Promise<void>
  onOpenWriting?(nodeId: string, quote?: string): void
  /** RFC 0059: a pinned source copy's strip; without it the card shows its provenance only */
  onSourceCopy?(nodeId: string, action: 'compare' | 'attach' | 'openWork'): void
  onImportWriting?(at: { x: number; y: number }): void
  onCreatePreviz?(at: { x: number; y: number }): Promise<string>
  onCreateScene?(at: { x: number; y: number }): Promise<string>
  onOpenTimeline?(nodeId: string): void
  onCreateTimeline?(at: { x: number; y: number }): Promise<string>
  onCreateTimelineFrom?(nodeIds: string[]): Promise<string>
  onApply?(ops: CanvasOp[], description?: string): Promise<void>
  onOrganize?(params: Omit<Exclude<MethodParams<'canvas.organize'>, { mode: 'pipeline' }>, 'requestId'>): Promise<void>
  /** Local projects only: the stage layout of the whole canvas, planned by the host with the review values its apply needs */
  onPipelinePreview?(): Promise<PipelinePreview>
  /**
   * Applies a reviewed stage layout; `applied` settles once the write's events are in the host's store, and rejects
   * once `signal` aborts, so a closed notice stops waiting.
   */
  onPipelineOrganize?(review: { planDigest: string; reviewToken: string; description: string }, signal?: AbortSignal): Promise<{ changed: number; applied: Promise<void> }>
  /**
   * Reports each project event that can change the stage layout by its sequence number, and null when events may have
   * been missed (a reconnect or a project switch). Present together with onPipelinePreview.
   */
  watchPipeline?(listener: (seq: number | null) => void): () => void
  /** Deletes one top-level frame and keeps its contents in place; the host refuses nested frames and frames with working documents */
  onReleaseFrame?(frameId: string): Promise<void>
  /** Asks the Library's Agent session to look at these media nodes and propose settings for the author to review */
  onSuggestSettings?(nodeIds: string[]): Promise<SuggestSettingsResult>
  onOpenLibrary?(): void
  onResolveOrganize?(params: Omit<Extract<MethodParams<'canvas.organize.resolve'>, { action: 'apply' }>, 'requestId'> | Omit<Extract<MethodParams<'canvas.organize.resolve'>, { action: 'dismiss' }>, 'requestId'>): Promise<MethodResult<'canvas.organize.resolve'>>
  onRenderCode?(nodeId: string, requestId: string): Promise<{ jobId: string; revision: number }>
  onGetRenderJob?(jobId: string): Promise<JobView>
  onLoadHistory?(slotId: string): Promise<void>
  onRestoreVersion?(slotId: string, assetVersionId: string, expectedRevision: number, version: number): Promise<'ok' | 'conflict'>
  onSaveVersion?(node: NodeView, assetVersionId: string, version: number, at: { x: number; y: number }): Promise<string>
  /** Called when dragging or resizing ends; restore the server position on failure */
  onLayout(nodeId: string, layout: Layout): Promise<void>
  /** All layouts from one drag must be submitted in one canvas.apply. */
  onMove(ops: Extract<CanvasOp, { op: 'node.layout' | 'frame.move' }>[]): Promise<void>
  onDelete(nodeIds: string[]): void
  /** Submit text; return conflict if someone edited first. The editor keeps the draft and shows the latest content (RFC 0053). */
  onTextCommit(slotId: string, body: string, expectedRevision: number): Promise<TextCommitResult>
  /**
   * The author chose overwrite or discard for a conflicted draft, so host-level conflict notices can go (RFC 0053).
   * `part` names a piece of the slot when several drafts share it, such as one script row field (`scriptConflictPart`).
   */
  onConflictResolved?(slotId: string, part?: string): void
  /** Display name of whoever wrote a slot revision: an Agent session title or a host person (RFC 0053); undefined when unknown */
  describeWriter?(writer: SlotView['writer']): string | undefined
  /** Double-click on empty space */
  onCreateText(at: { x: number; y: number }): void
  onCreateGenNode(kind: 'image' | 'video' | 'audio', at: { x: number; y: number }): void
  onSetInputs(nodeId: string, inputNodeIds: string[]): Promise<void>
  onSetGeneration?(nodeId: string, generation: NodeView['generation']): Promise<void>
  onExtend(nodeId: string, kind: 'text' | 'image' | 'video' | 'audio', at: { x: number; y: number }): Promise<string>
  onGenerate(nodeId: string, choice?: GenerationChoice): Promise<void>
  onCancelGeneration?(jobId: string): Promise<void>
  onRegenerate?(jobId: string): Promise<void>
  onRegenerateNode?(nodeId: string, jobId: string): Promise<void>
  /** Jobs with unknown results keep querying the original external job rather than resubmitting */
  onRecheck?(jobId: string): Promise<void>
  onClone(nodes: NodeView[], at: { x: number; y: number }): Promise<string[]>
  onExtendReferences(nodeIds: string[], kind: 'image' | 'video' | 'audio', at: { x: number; y: number }): Promise<string>
  onDownload(nodes: NodeView[]): void
  /** An asset version's attachment URL, for links the browser follows natively (middle-click, Save Link As) */
  downloadUrl?(assetVersionId: string): string
  onReference?(nodeIds: string[]): void
  /** Drop local files at a position in canvas coordinates */
  onDropFiles(files: File[], at: { x: number; y: number }): void
  /** Host-defined drag sources resolve through the same canvas coordinate conversion as local files. */
  onDropData?(data: DataTransfer, at: { x: number; y: number }): boolean
  /** Drag data types onDropData handles; other drags (links, text from other pages) keep the browser default. */
  dropDataTypes?: readonly string[]
  /** Selected nodes changed (for references sent to the Agent) */
  onSelectionChange?(nodeIds: string[]): void
  // 0021: node operations. Components call only through the operation catalog and never know the provider
  /** Local processing (media.process); returns the task, and the host pushes progress back to the node via decorations.mediaTask */
  onMediaProcess?(request: MediaProcessRequest, onStarted?: (task: MediaTaskView) => void): Promise<MediaTaskView>
  onResolveAsset?(assetVersionId: string): Promise<import('@vis/protocol').AssetVersionView>
  onMediaCancel?(taskId: string): Promise<MediaTaskView>
  onMediaDismiss?(taskId: string): Promise<MediaTaskView>
  onMediaDownload?(taskId: string): void
  /** Silence detection (media.analyze audio.silence); returns candidate split points */
  onMediaAnalyze?(nodeId: string, slotId: string): Promise<{ durationMs: number; pointsMs: number[] }>
  /** Generation operation (generation.submit with operation); uses the node main slot as input and creates a new node for the result */
  onSubmitOperation?(nodeId: string, request: OperationRequest): Promise<void>
  /** false: this host runs no local media operations (trim, split, ...), so the toolbar does not offer them */
  localMediaOperations?: boolean
  /** false: this host generates nothing from previz panels, so the panel offers no generate action */
  previzGeneration?: boolean
  /** false: this host cannot take new files right now, so the toolbar and canvas menu offer no upload */
  mediaUpload?: boolean
  /** A host without its own header (a cloud project) toggles its asset library from the toolbar */
  library?: { open: boolean; label: string; toggle(): void } | undefined
  /** Generation operations declared by configured providers, per media kind; the toolbar shows entries from this */
  generationOperations?: Partial<Record<MediaKind, readonly GenerationOperation[]>>
  /** Import local files and add them as reference inputs of nodeId (the input panel "Upload") */
  onUploadReference?(nodeId: string, files: File[]): Promise<void>
}

/** media.process params without requestId (the host generates it) */
export type MediaProcessRequest = Omit<MethodParams<'media.process'>, 'requestId'>

/** muted: the user cancelled and the server confirmed; this is not an error, so use a neutral color */
export type JobProblem = { jobId: string; message: string; muted?: boolean; recheckable?: boolean }

/** Generation status on a node, computed by the host from job events */
export type NodeDecoration = {
  scriptShot?: { shotId: string; seq: number }
  sceneProposals?: number
  writingEdits?: number
  /** RFC 0059: where a pinned source copy stands against its work, from writing.sourceStatus */
  sourceCopy?: { state: 'current' | 'newer' | 'chapter_deleted' | 'not_attached' | 'work_unavailable'; latestRevision: number | null }
  /** Number of active jobs targeting this node (or placing new results beside it) */
  running: number
  activeJobs?: JobView[]
  /** Finished jobs with problems, retained until the user dismisses them */
  problems: JobProblem[]
  /** Sequence number of the latest delivery event for this node; highlight once when it changes */
  deliveredSeq?: number
  /** 0021: the latest local processing task on this node (queued, running, or an undismissed failure) */
  mediaTask?: MediaTaskView
  /** 0023: the owning session of a script node and whether it is working on it */
  scriptAgent?: ScriptAgentState
  scriptBatches?: readonly BatchView[]
  scriptBatchJobs?: readonly JobView[]
}

export type CanvasViewProps = CanvasActions & {
  /** A mounted editor owns keyboard input while the canvas remains visible underneath. */
  suspended?: boolean
  /** The canvas is mounted but not displayed, so it has no size to fit or center against. */
  hidden?: boolean
  histories?: ReadonlyMap<string, SlotVersionView[]>
  /** An already-published client snapshot avoids broadcasting each history response through React context. */
  historySource?: CanvasHistorySource
  nodes: NodeView[]
  organizeProposals?: readonly OrganizeProposal[]
  /**
   * False while the host has no authoritative read of the suggestions, such as during a reconnect: a review open on a
   * suggestion missing from the list then stays locked instead of treating it as closed. Absent means the list is current.
   */
  organizeProposalsLoaded?: boolean
  organizeSessionTitles?: ReadonlyMap<string, string>
  organizePreviewRequest?: { proposalId: string; seq: number } | undefined
  focusRequest?: ({ nodeId: string } | { nodeIds: string[] }) & { seq: number } | undefined
  decorations?: ReadonlyMap<string, NodeDecoration>
  /** Dismiss the failure notice on a node */
  onDismissJobs?(jobIds: string[]): void
  onDismissMediaTask?(taskId: string): void
  /** Accessible asset URL determined by the host (web host or Electron custom protocol) */
  assetUrl(assetVersionId: string): string
  /** Cached video poster URL determined by the host; generated on first request. */
  posterUrl(assetVersionId: string): string
  /** Cached image thumbnail URL; hosts without a cache use the immutable asset URL. */
  thumbnailUrl?(assetVersionId: string): string
  /** RFC 0053: presence, comment pins and attribution; omitted unless the host announced collaboration. */
  collaboration?: CanvasCollaboration | undefined
  /** RFC 0053: names the host user behind a slot version; omitted for local projects. */
  versionAuthor?: ((userId: string) => string) | undefined
  /** One small display of the host's at the lower left, at most 160px wide. Pass a stable element: a new one renders the canvas. */
  hudSlot?: ReactNode
  /** Lets the host suspend its popovers while media preview covers the workspace. */
  onPreviewOpenChange?(open: boolean): void
  /** Renders asset tagging controls inside the Lightbox details panel for the shown media version. */
  renderPreviewTags?: ((props: { assetVersionId: string; kind: MediaKind }) => ReactNode) | undefined
}

const MIN_SIZE = 80

type CanvasContext = {
  suspended: boolean
  hidden: boolean
  nodeViews: ReadonlyMap<string, NodeView>
  titleNumbers: ReadonlyMap<string, number>
  decorations: ReadonlyMap<string, NodeDecoration> | undefined
  frameRunning: ReadonlyMap<string, boolean>
  editingFrameId: string | null
  editFrameTitle(id: string | null): void
  saveFrameTitle(id: string, title: string): Promise<void>
  selectNode(id: string): void
  selectedPanel: { nodeId: string; panelId: string } | null
  selectPanel(nodeId: string, panelId: string | null): void
  assetUrl(id: string): string
  posterUrl(id: string): string
  thumbnailUrl(id: string): string
  actions: CanvasActions
  scriptSessions: CanvasActions['scriptSessions']
  currentScriptSessionId: CanvasActions['currentScriptSessionId']
  generationOperations: CanvasActions['generationOperations']
  nodes: NodeView[]
  allNodes: NodeView[]
  selectedId: string | null
  pickingId: string | null
  setPickingId(id: string | null): void
  pickImage(scriptNodeId: string, onPick: (nodeId: string) => void): void
  extendingId: string | null
  extend(node: NodeView, kind: NodeKind): void
  onResize(nodeId: string, layout: Layout): void
  onDismissJobs: ((jobIds: string[]) => void) | undefined
  onDismissMediaTask: ((taskId: string) => void) | undefined
}
// Canvas and each node publish committed snapshots here; readers subscribe to slices (useCanvasSelector).
const Ctx = createContext<SnapshotStore<CanvasContext> | null>(null)
type HistorySnapshot = { nodeViews: ReadonlyMap<string, NodeView>; histories: CanvasViewProps['histories']; source?: CanvasHistorySource | undefined }
const HistoriesCtx = createContext<HistorySnapshot | null>(null)
const noHistorySubscription = () => () => {}
function useHistorySelection(snapshot: HistorySnapshot, view: NodeView | undefined, slotId: string) {
  const source = slotId ? snapshot.source : undefined
  const fallback = snapshot.histories?.get(slotId)
  const getSnapshot = useMemo(() => historySelection(source, view, slotId, fallback), [source, view, slotId, fallback])
  return useSyncExternalStore(source?.subscribe ?? noHistorySubscription, getSnapshot, getSnapshot)
}
function useCanvasHistory(nodeId: string, slotId: string) {
  const snapshot = useContext(HistoriesCtx)!
  return useHistorySelection(snapshot, snapshot.nodeViews.get(nodeId), slotId)
}
/** Re-renders only when the selected slice changes (shallowly). `dependencies` lists what `select` closes over. */
export function useCanvasSelector<S>(select: (state: CanvasContext) => S, dependencies: DependencyList): S {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the caller supplies the selector's dependencies
  const selector = useCallback(select, dependencies)
  return useStoreSelector(useContext(Ctx)!, selector)
}
const actionsSelector = (state: CanvasContext) => state.actions
const useCanvasActions = () => useCanvasSelector(actionsSelector, [])
const EMPTY_NODES: NodeView[] = []
const NO_GUIDES: SnapLines = {}
const NO_MOVES: ReadonlyMap<string, { x: number; y: number }> = new Map()
const PAN_BUTTONS = [0, 1]
const MODIFIER_KEYS = ['Meta', 'Control']
const PRO_OPTIONS = { hideAttribution: true }
const OPEN_FIT_OPTIONS = { maxZoom: 1 }
/**
 * Node changes worth a flow-node update. While picking a reference, clicks must not change the selection. During a
 * pointer drag (`dragging`, which includes the rest of an abandoned one) no position React Flow reports applies: the
 * preview writes the snapped, frame-clamped position on each frame and the stop lays out every dragged card itself.
 * The raw positions would only cost another full node update, and React Flow reports some with `dragging: false` and
 * no stop at all when the grabbed card is deleted mid-drag; the abandoned drag goes back to the stored layout instead.
 */
export function keptNodeChanges(changes: NodeChange<VisNode>[], { picking, dragging }: { picking: boolean; dragging: boolean }) {
  return changes.filter(change => !(picking && change.type === 'select') && !(dragging && change.type === 'position'))
}
/** A context-menu position already in flow coordinates, or a raw pointer with the viewport transform it was seen under. */
export type PointerAt = { at: { x: number; y: number } } | { clientX: number; clientY: number; transform: readonly [number, number, number] }
/** The flow position React Flow's screenToFlowPosition returned at the time of the pointer move (this canvas never snaps to a grid). */
export function pointerAt(pointer: PointerAt, pane: Element | null | undefined): { x: number; y: number } {
  if ('at' in pointer) return pointer.at
  if (!pane) return { x: pointer.clientX, y: pointer.clientY }
  const rect = pane.getBoundingClientRect()
  const [x, y, zoom] = pointer.transform
  return { x: (pointer.clientX - rect.x - x) / zoom, y: (pointer.clientY - rect.y - y) / zoom }
}

/**
 * The card a reference or image pick is for. `pinnedId` keeps naming it through the frame after the pick ends: a script
 * editor closes while the author picks an image and reopens as the pick ends, and until the reopened modal pins the
 * rendered cards itself, an off-screen script card would unmount and take the editor with it.
 */
export function useReferencePick() {
  const [pickingId, setTarget] = useState<string | null>(null)
  const [heldId, setHeldId] = useState<string | null>(null)
  const target = useRef<string | null>(null)
  const holds = useRef(0)
  const imagePick = useRef<((nodeId: string) => void) | null>(null)
  const aim = useCallback((id: string | null) => {
    const ended = target.current
    target.current = id
    setTarget(id)
    if (id !== null || ended === null) return
    const hold = ++holds.current
    setHeldId(ended)
    requestAnimationFrame(() => { if (holds.current === hold) setHeldId(null) })
  }, [])
  const setPickingId = useCallback((id: string | null) => {
    imagePick.current = null
    aim(id)
  }, [aim])
  const pickImage = useCallback((scriptNodeId: string, onPick: (nodeId: string) => void) => {
    imagePick.current = onPick
    aim(scriptNodeId)
  }, [aim])
  return { pickingId, pinnedId: pickingId ?? heldId, setPickingId, imagePick, pickImage }
}

export function CanvasView({ histories, historySource, versionAuthor, ...props }: CanvasViewProps) {
  // Histories belong to the same render as node views, including responses without a node revision change.
  const nodeViews = useMemo(() => new Map(props.nodes.map(node => [node.nodeId, node])), [props.nodes])
  const historySnapshot = useMemo(() => ({ nodeViews, histories, source: historySource }), [nodeViews, histories, historySource])
  return (
    <HistoriesCtx.Provider value={historySnapshot}>
    <VersionAuthorContext.Provider value={versionAuthor ?? null}>
    <ReactFlowProvider>
      <Canvas {...props} nodeViews={nodeViews} />
    </ReactFlowProvider>
    </VersionAuthorContext.Provider>
    </HistoriesCtx.Provider>
  )
}

const Canvas = memo(function Canvas({ nodes: allNodes, nodeViews, decorations, onDismissJobs, onDismissMediaTask, assetUrl, posterUrl, thumbnailUrl = assetUrl, focusRequest, hidden = false, suspended = false, scriptSessions, currentScriptSessionId, generationOperations, organizeProposals, organizeProposalsLoaded = true, organizeSessionTitles, organizePreviewRequest, collaboration, hudSlot, onPreviewOpenChange, renderPreviewTags, ...actionProps }: Omit<CanvasViewProps, 'histories' | 'historySource' | 'versionAuthor'> & { nodeViews: ReadonlyMap<string, NodeView> }) {
  const actions = useShallowValue(actionProps)
  const m = useMessages(messages)
  const cm = useMessages(controlMessages)
  const om = useMessages(organizeProposalMessages)
  const sm = useMessages(scriptMessages)
  const tl = useMessages(timelineMessages)
  const pv = useMessages(previzMessages)
  const sc = useMessages(sceneMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [showWorking, setShowWorking] = useState(() => {
    try { return localStorage.getItem('vis.canvas.working') === 'shown' } catch { return false }
  })
  const [revealedWorkingId, setRevealedWorkingId] = useState<string | null>(null)
  const revealedSelection = useRef<string | null>(null)
  useEffect(() => {
    revealedSelection.current = null
    setRevealedWorkingId(focusRequest && 'nodeId' in focusRequest && allNodes.some(node => node.nodeId === focusRequest.nodeId && node.purpose === 'working') ? focusRequest.nodeId : null)
  }, [focusRequest])
  const nodes = useMemo(() => allNodes.filter(node => showWorking || node.purpose !== 'working' || node.nodeId === revealedWorkingId), [allNodes, showWorking, revealedWorkingId])
  const [help, setHelp] = useState(false)
  const [organizing, setOrganizing] = useState(false)
  const [organizeReview, setOrganizeReview] = useState<OrganizeReview | null>(null)
  const [removeEmptyFrames, setRemoveEmptyFrames] = useState(true)
  const [organizeMode, setOrganizeMode] = useState<Exclude<OrganizeMode, 'pipeline'>>('category')
  const [organizeColumns, setOrganizeColumns] = useState<OrganizeColumns>('auto')
  const [organizeGroups, setOrganizeGroups] = useState<EditableOrganizeGroup[]>([])
  const [organizeDirty, setOrganizeDirty] = useState(false)
  const [organizeRefresh, setOrganizeRefresh] = useState(0)
  const [categoryIds, setCategoryIds] = useState<string[] | null>(null)
  const [category, setCategory] = useState('')
  const [operationError, setOperationError] = useState<{ error: unknown } | null>(null)
  const [operationBusy, setOperationBusy] = useState(false)
  const [frameHint, setFrameHint] = useState(false)
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null)
  const organizeDialog = useRef<HTMLDialogElement>(null)
  const categoryDialog = useRef<HTMLDialogElement>(null)
  const openOrganizeProposal = useStableCallback((proposal: OrganizeProposal) => {
    // A suggestion's review is its own dialog; the whole-canvas overview does not stay open under it.
    closePipeline(false)
    setOperationError(null)
    setRemoveEmptyFrames(true)
    setOrganizeMode(proposal.mode)
    setOrganizeColumns(proposal.columns)
    setOrganizeGroups(proposal.groups ? editableGroupsFromSpecs(proposal.groups) : [])
    setOrganizeReview({ proposal, detached: false })
    setOrganizing(true)
  })
  const previewedRequest = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!organizePreviewRequest || previewedRequest.current === organizePreviewRequest.seq || suspended || hidden) return
    const proposal = organizeProposals?.find(proposal => proposal.proposalId === organizePreviewRequest.proposalId)
    if (!proposal) return
    previewedRequest.current = organizePreviewRequest.seq
    openOrganizeProposal(proposal)
  }, [organizePreviewRequest, organizeProposals, suspended, hidden, openOrganizeProposal])
  const [deleteIds, setDeleteIds] = useState<string[] | null>(null)
  const deleteDialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!deleteIds) return
    const previous = document.activeElement as HTMLElement | null
    deleteDialog.current?.showModal()
    return () => { deleteDialog.current?.close(); previous?.focus() }
  }, [deleteIds])
  const flow = useReactFlow()
  const navigationTarget = useRef<{ viewport: Viewport; expiresAt: number } | null>(null)
  const detail = useCanvasDetail()
  const flowStore = useStoreApi<VisNode>()
  const wrapper = useRef<HTMLDivElement>(null)
  // React Flow owns the edge layer and scales it with CSS, which `non-scaling-stroke` does not see
  const trackEdges = detail.trackers.label
  useLayoutEffect(() => trackEdges(wrapper.current?.querySelector<HTMLElement>('.react-flow__edges') ?? null), [trackEdges])
  // Cards outside the viewport are not rendered; what the author was typing in one waits here until it is back, and goes
  // with the card when it is deleted.
  const [nodeStates] = useState(createNodeStateStore)
  useSaver(() => !nodeStates.unsaved())
  useEffect(() => nodeStates.prune(new Set(allNodes.map(node => node.nodeId))), [allNodes, nodeStates])
  const upload = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (suspended) return
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('.vis-tl-editor')) return
      if (event.key !== '?' || !wrapper.current?.getClientRects().length || isEditing(event.target) || document.querySelector('dialog[open]')) return
      event.preventDefault()
      setHelp(true)
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [suspended])
  useEffect(() => {
    const dialog = organizing ? organizeDialog.current : categoryIds ? categoryDialog.current : null
    if (!dialog) return
    dialog.showModal()
    return () => { dialog.close(); wrapper.current?.focus() }
  }, [organizing, categoryIds])
  const applyOperations = async (ops: CanvasOp[], description: string) => {
    if (!actions.onApply || !ops.length) return
    setOperationBusy(true)
    setOperationError(null)
    try { await actions.onApply(ops, description) }
    catch (error) { setOperationError({ error }); throw error }
    finally { setOperationBusy(false) }
  }
  const editFrameTitle = useStableCallback((id: string | null) => setEditingFrameId(id))
  const saveFrameTitle = useStableCallback(async (id: string, title: string) => {
    await applyOperations([{ op: 'frame.update', nodeId: id, title }], m.renameFrame)
    setEditingFrameId(null)
  })
  const growth = useRef(new Set<number>())
  useEffect(() => {
    if (!actions.onApply || operationBusy) return
    // Batch events arrive one operation at a time; wait for layout to settle before expanding so intermediate organization positions do not enter undo history.
    const timer = setTimeout(() => {
      const ops = growFrames(allNodes)
      if (!ops.length) return
      const signature = growthSignature(ops, allNodes)
      if (growth.current.has(signature)) return
      // Do not immediately write the same layout after undoing automatic expansion, or the user cannot continue undoing.
      // Every growth stays remembered: the author can undo back to the oldest one.
      growth.current.add(signature)
      void actions.onApply!(ops, m.growFrames).catch(error => { growth.current.delete(signature); setOperationError({ error }) })
    }, 150)
    return () => clearTimeout(timer)
  }, [allNodes, actions.onApply, operationBusy, m, locale])
  const [flowNodes, setFlowNodeState] = useState<VisNode[]>([])
  // A node drag previews straight into React Flow's store, one commit per frame that wakes only the store's
  // subscribers; React's copy keeps the drag-start positions until the stop. Any other update meanwhile builds on
  // the preview, so a selection or measurement mid-drag cannot pull the dragged cards back.
  const previewNodes = useRef<VisNode[] | null>(null)
  const setFlowNodes = useCallback((update: SetStateAction<VisNode[]>) => setFlowNodeState(previous => {
    const base = previewNodes.current ?? previous
    const next = typeof update === 'function' ? update(base) : update
    if (previewNodes.current) previewNodes.current = next
    return next
  }), [])
  const [dragging, setDragging] = useState(false)
  const [snapGuides, setSnapGuides] = useState<SnapLines>(NO_GUIDES)
  // Cards own modal dialogs (expanded prompt, script editor, previz and export dialogs). While one is open the canvas is
  // inert, so every card React Flow renders stays mounted until it closes or is removed: a window resize must not
  // unmount the card that owns the dialog. The card that started a pick stays mounted too, because a script editor waits
  // closed while the author picks an image for it and reopens when the pick is done (useReferencePick holds it through
  // that frame). React Flow renders any node
  // flagged `dragging`; the selection box reads the same flag, which is harmless only because neither an inert canvas
  // nor one in a pick (elementsSelectable is off) can start one (docs/lessons/ui.md).
  const [frozen, setFrozen] = useState<ReadonlySet<string> | null>(null)
  useEffect(() => watchModalDialogs(document, open => setFrozen(open ? new Set([...wrapper.current?.querySelectorAll('.react-flow__node') ?? []]
    .map(card => card.getAttribute('data-id')).filter((id): id is string => id !== null)) : null)), [])
  const selected = flowNodes.filter(node => node.selected)
  const selectedIds = useShallowValue(selected.map(node => node.id).sort())
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const selectionNodes = useMemo(() => nodes.filter(node => selectedSet.has(node.nodeId)), [nodes, selectedSet])
  const tidyPlan = useMemo(() => selectedIds.length >= 2 ? planOrganize({
    nodes: allNodes, mode: 'inPlace', nodeIds: selectedIds, columns: 'auto', removeEmptyFrames: false,
    titles: { uncategorized: cm.organizationUncategorized, untitledScript: m.untitledScript },
  }) : null, [allNodes, selectedIds, cm, m])
  const tidyHint = tidyPlan?.untouched.length ? m.tidySkipped(format.number(tidyPlan.untouched.length)) : undefined
  const applySelectionLayout = (targets: LayoutTarget[], description: string) => {
    const moves = constrainedMoves(allNodes, targets)
    if (!moves.some(move => {
      const node = nodeViews.get(move.nodeId)
      return node && (node.x !== move.x || node.y !== move.y)
    })) return
    void applyOperations(memberMoveOps(allNodes, moves), description).catch(() => {})
  }
  const alignSelection = (align: Align) => applySelectionLayout(alignTargets(selectionNodes, align), m[align])
  const distributeSelection = (axis: 'x' | 'y') => applySelectionLayout(distributeTargets(selectionNodes, axis), axis === 'x' ? m.distributeHorizontal : m.distributeVertical)
  const tidySelection = async () => {
    if (!actions.onOrganize || !tidyPlan?.ops.length || tidyPlan.insufficientSelection || tidyPlan.tooLarge) return
    setOperationBusy(true)
    setOperationError(null)
    try {
      await actions.onOrganize({
        mode: 'inPlace', nodeIds: selectedIds, columns: 'auto', removeEmptyFrames: false,
        titles: { uncategorized: cm.organizationUncategorized, untitledScript: m.untitledScript },
        description: m.tidySelection, planDigest: organizePlanDigest(tidyPlan),
      })
    } catch (error) { setOperationError({ error }) }
    finally { setOperationBusy(false) }
  }
  const previousEdges = useRef<ReturnType<typeof inputEdges>>([])
  const edges = useMemo(() => {
    return inputEdges(nodes, selectedSet, locale, previousEdges.current)
  }, [nodes, selectedSet, locale])
  useLayoutEffect(() => { previousEdges.current = edges }, [edges])
  // Keep missing IDs in this nonempty scope: an empty array means the whole canvas to category/script planning.
  const organizeIds = organizeReview
    ? organizeReview.proposal.nodeIds ?? (organizeReview.proposal.groups ? organizeReview.proposal.groups.flatMap(group => group.nodeIds) : undefined)
    : selectedIds.length ? selectedIds : undefined
  const lockedOrganize = organizeReview && !organizeReview.detached
  // Until the host has read the suggestions again, the one under review counts as pending but cannot be applied or dismissed.
  const reviewUnknown = !!organizeReview && !organizeProposalsLoaded
  const reviewPending = reviewUnknown || !!organizeProposals?.some(proposal => proposal.proposalId === organizeReview?.proposal.proposalId)
  // A closed groups suggestion no longer pins mode, columns or scope: the author may reuse it as their own organize.
  const reviewingGroups = !!lockedOrganize && organizeReview.proposal.mode === 'groups' && reviewPending
  // The author's own named groups, opened from More layouts: only the group editor and columns, nothing removed.
  const authorGroups = !organizeReview && organizeMode === 'groups'
  const groupEditorNodes = useMemo(() => {
    if (!reviewingGroups) return allNodes
    const scope = new Set(organizeReview.proposal.groups?.flatMap(group => group.nodeIds))
    return allNodes.filter(node => scope.has(node.nodeId))
  }, [reviewingGroups, organizeReview, allNodes])
  const sanitizedOrganizeGroups = useMemo(
    () => organizeMode === 'groups' ? sanitizeOrganizeGroups(organizeGroups, allNodes) : undefined,
    [organizeMode, organizeGroups, allNodes],
  )
  const hasBlankGroupTitle = useMemo(() => {
    if (organizeMode !== 'groups') return false
    const valid = new Set(allNodes.filter(node => node.kind !== 'frame' && node.purpose !== 'working').map(node => node.nodeId))
    return organizeGroups.some(group => !group.title.trim() && group.nodeIds.some(id => valid.has(id)))
  }, [organizeMode, organizeGroups, allNodes])
  const organizeGroupsTooMany = organizeMode === 'groups' && (sanitizedOrganizeGroups?.length ?? 0) > ORGANIZE_LIMITS.groups
  useEffect(() => { if (!organizing) setOrganizeDirty(false) }, [organizing])
  const arrangement = useMemo(() => {
    if (!organizing) return null
    return planOrganize({ nodes: allNodes, mode: organizeMode, nodeIds: organizeMode === 'groups' ? undefined : organizeIds,
      groups: sanitizedOrganizeGroups, columns: organizeColumns, removeEmptyFrames,
      titles: { uncategorized: cm.organizationUncategorized, untitledScript: m.untitledScript } })
  }, [organizing, allNodes, organizeIds, organizeMode, sanitizedOrganizeGroups, organizeColumns, removeEmptyFrames, cm, m, organizeRefresh])
  const { canScriptOrganize, canInPlaceOrganize, canGroupsOrganize, organizeInScope, organizeOutsideScope } = useMemo(() => {
    if (!organizing) return { canScriptOrganize: false, canInPlaceOrganize: false, canGroupsOrganize: false, organizeInScope: 0, organizeOutsideScope: 0 }
    const artifacts = allNodes.filter(node => node.kind !== 'frame' && node.purpose !== 'working')
    const selection = new Set(organizeIds)
    const organizeItems = selection.size ? artifacts.filter(node => selection.has(node.nodeId)) : artifacts
    const scopeCount = organizeMode === 'groups'
      ? new Set((sanitizedOrganizeGroups ?? []).flatMap(group => group.nodeIds)).size
      : organizeItems.length
    return {
      canScriptOrganize: organizeItems.some(node => node.shot && nodeViews.get(node.shot.scriptNodeId)?.kind === 'script'),
      canInPlaceOrganize: selection.size > 0 && organizeItems.length >= 2,
      canGroupsOrganize: artifacts.length > 0,
      organizeInScope: scopeCount,
      organizeOutsideScope: organizeMode === 'groups' || selection.size ? Math.max(0, artifacts.length - scopeCount) : 0,
    }
  }, [organizing, allNodes, nodeViews, organizeIds, organizeMode, sanitizedOrganizeGroups])
  const dismissOrganizeProposal = async (proposal: OrganizeProposal) => {
    if (!actions.onResolveOrganize || operationBusy || !organizeProposalsLoaded) return
    setOperationBusy(true)
    setOperationError(null)
    try {
      await actions.onResolveOrganize({ proposalId: proposal.proposalId, action: 'dismiss' })
      if (organizeReview?.proposal.proposalId === proposal.proposalId) setOrganizing(false)
    } catch (error) { setOperationError({ error }) }
    finally { setOperationBusy(false) }
  }
  const submitOrganize = async () => {
    if (operationBusy || reviewUnknown || !arrangement?.ops.length || arrangement.tooLarge || arrangement.insufficientSelection || hasBlankGroupTitle) return
    if (lockedOrganize ? !actions.onResolveOrganize || !reviewPending : !actions.onOrganize) return
    setOperationBusy(true)
    setOperationError(null)
    try {
      const preview = { removeEmptyFrames, titles: { uncategorized: cm.organizationUncategorized, untitledScript: m.untitledScript },
        description: m.organizeCanvas, planDigest: organizePlanDigest(arrangement) }
      if (lockedOrganize) {
        const groups = sanitizedOrganizeGroups
        await actions.onResolveOrganize!({ proposalId: organizeReview.proposal.proposalId, action: 'apply', ...preview,
          ...(groups && !sameOrganizeGroups(groups, organizeReview.proposal.groups) ? { groups } : {}) })
      } else if (organizeMode === 'groups') {
        if (!sanitizedOrganizeGroups?.length) return
        await actions.onOrganize!({ mode: 'groups', groups: sanitizedOrganizeGroups, columns: organizeColumns, ...preview })
      } else {
        await actions.onOrganize!({ mode: organizeMode, nodeIds: organizeIds, columns: organizeColumns, ...preview })
      }
      setOrganizing(false)
      if (organizeReview?.detached && reviewPending) {
        await actions.onResolveOrganize?.({ proposalId: organizeReview.proposal.proposalId, action: 'dismiss' })
      }
    } catch (error) {
      setOrganizeRefresh(value => value + 1)
      setOperationError({ error })
    } finally { setOperationBusy(false) }
  }
  // RFC 0052 pipeline: the whole-canvas overview. The host plans it; a live event only marks it stale, so Organize always
  // applies exactly the plan the author is looking at.
  const pm = useMessages(pipelineMessages)
  const [pipeline, setPipeline] = useState<{ state: PipelineOverviewState; stale: boolean } | null>(null)
  const [pipelineError, setPipelineError] = useState<unknown>(null)
  const [pipelineNotice, setPipelineNotice] = useState<string | null>(null)
  const [pipelineMore, setPipelineMore] = useState(false)
  const [pipelineAnchor, setPipelineAnchor] = useState<CSSProperties>({})
  const [pipelineResult, setPipelineResult] = useState<{ id: number; changed: number; bounds: Layout | null; first: Layout | null; ready: boolean } | null>(null)
  const pipelinePanel = useRef<HTMLDivElement>(null)
  const pipelineRequest = useRef(0)
  // Events seen since the current preview was requested: one later than its snapshot, or a gap, makes it stale.
  const pipelineSeen = useRef<{ seq: number; gap: boolean }>({ seq: 0, gap: false })
  const pipelineOpen = pipeline !== null
  const loadPipeline = () => {
    const request = ++pipelineRequest.current
    pipelineSeen.current = { seq: 0, gap: false }
    setPipelineError(null)
    setPipelineNotice(null)
    if (!actions.onPipelinePreview) { setPipeline({ state: { status: 'unavailable' }, stale: false }); return }
    setPipeline({ state: { status: 'loading' }, stale: false })
    actions.onPipelinePreview().then(preview => {
      if (request !== pipelineRequest.current) return
      const seen = pipelineSeen.current
      setPipeline(current => current && { state: { status: 'ready', preview }, stale: seen.gap || seen.seq > preview.eventSeq })
    }, error => {
      if (request === pipelineRequest.current) setPipeline(current => current && { state: { status: 'error', error }, stale: false })
    })
  }
  const organizeButton = () => wrapper.current?.querySelector<HTMLElement>(`.vis-canvas-toolbar > button[aria-label="${CSS.escape(m.organize)}"]`)
  const closePipeline = (restoreFocus = true) => {
    pipelineRequest.current++
    setPipeline(null)
    setPipelineMore(false)
    setPipelineError(null)
    setPipelineNotice(null)
    if (restoreFocus) requestAnimationFrame(() => (organizeButton()?.getClientRects().length ? organizeButton() : wrapper.current)?.focus())
  }
  const openPipeline = (more = false) => {
    setOperationError(null)
    setOrganizing(false)
    setPipelineResult(null)
    loadPipeline()
    setPipelineMore(more || !actions.onPipelinePreview)
  }
  useEffect(() => {
    if (!pipelineOpen || !actions.watchPipeline) return
    return actions.watchPipeline(seq => {
      const seen = pipelineSeen.current
      if (seq === null) seen.gap = true
      else seen.seq = Math.max(seen.seq, seq)
      setPipeline(current => {
        if (!current || current.stale || current.state.status !== 'ready') return current
        return seq === null || seq > current.state.preview.eventSeq ? { ...current, stale: true } : current
      })
    })
  }, [pipelineOpen, actions.watchPipeline])
  useEffect(() => { if (pipelineOpen && (suspended || hidden)) closePipeline(false) }, [pipelineOpen, suspended, hidden])
  // Anchored above the toolbar's Organize button, or centered over the toolbar when the button sits in its overflow menu.
  useLayoutEffect(() => {
    if (!pipelineOpen) return
    const flowElement = wrapper.current?.querySelector('.react-flow')
    if (!flowElement) return
    const visible = visibleArea(flowElement)
    const place = () => {
      const area = visible.getBoundingClientRect()
      const width = Math.min(400, area.width - 32)
      const button = organizeButton()?.getBoundingClientRect()
      const toolbar = wrapper.current?.querySelector('.vis-canvas-toolbar')?.getBoundingClientRect()
      const center = button?.width ? button.left + button.width / 2 : toolbar ? toolbar.left + toolbar.width / 2 : area.left + area.width / 2
      const top = toolbar?.height ? toolbar.top : area.bottom - 16
      setPipelineAnchor({ width, left: Math.round(Math.max(16, Math.min(center - area.left - width / 2, area.width - width - 16))), bottom: Math.round(area.bottom - top + 10) })
    }
    place()
    window.addEventListener('resize', place)
    const observer = new ResizeObserver(place)
    observer.observe(visible)
    return () => { window.removeEventListener('resize', place); observer.disconnect() }
  }, [pipelineOpen])
  useEffect(() => {
    if (!pipelineOpen) return
    pipelinePanel.current?.focus({ preventScroll: true })
    // Escape also closes it while the author looks around the canvas; an open menu or dialog takes Escape first.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || isEditing(event.target) || document.querySelector('dialog:modal, .vis-context-menu')) return
      closePipeline()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [pipelineOpen])
  const pipelineBusy = useRef(false)
  const applyPipeline = async () => {
    const current = pipeline
    if (!current || current.stale || current.state.status !== 'ready' || !actions.onPipelineOrganize || pipelineBusy.current) return
    const { preview } = current.state
    if (!preview.plan.ops.length || preview.plan.tooLarge) return
    pipelineBusy.current = true
    setOperationBusy(true)
    setPipelineError(null)
    // The overview this Apply came from; a late answer must not close or mark one the author opened since.
    const request = pipelineRequest.current
    resultWait.current?.abort()
    const wait = resultWait.current = new AbortController()
    try {
      const { changed, applied } = await actions.onPipelineOrganize({ planDigest: preview.planDigest, reviewToken: preview.reviewToken, description: m.organizeCanvas }, wait.signal)
      const id = ++resultId.current
      if (request === pipelineRequest.current) closePipeline()
      // The viewport stays where it is; the notice offers the way to the result.
      setPipelineResult({ id, changed, bounds: preview.plan.bounds, first: preview.plan.zones[0]?.rect ?? null, ready: false })
      applied.then(() => setPipelineResult(result => result?.id === id ? { ...result, ready: true } : result), () => {})
    } catch (error) {
      if (request !== pipelineRequest.current) return
      if ((error as { code?: unknown } | null)?.code === 'revision_conflict') setPipeline(state => state && { ...state, stale: true })
      setPipelineError(error)
    } finally {
      pipelineBusy.current = false
      setOperationBusy(false)
    }
  }
  const resultId = useRef(0)
  const resultWait = useRef<AbortController | null>(null)
  const [resultHeld, setResultHeld] = useState(false)
  // A closed notice, or a canvas that goes away, stops waiting for the write's events.
  useEffect(() => {
    if (pipelineResult) return
    resultWait.current?.abort()
    setResultHeld(false)
  }, [pipelineResult])
  useEffect(() => () => resultWait.current?.abort(), [])
  // The notice counts down only once Show result works, and starts again when the pointer or focus leaves it.
  const resultReadyId = pipelineResult?.ready ? pipelineResult.id : null
  useEffect(() => {
    if (resultReadyId === null || resultHeld) return
    const timer = setTimeout(() => setPipelineResult(result => result?.id === resultReadyId ? null : result), 15_000)
    return () => clearTimeout(timer)
  }, [resultReadyId, resultHeld])
  const showPipelineResult = () => {
    if (!pipelineResult?.ready || !pipelineResult.bounds || !wrapper.current) return
    const rect = wrapper.current.getBoundingClientRect()
    const padding = 0.1
    const { bounds } = pipelineResult
    // The minimum zoom cannot show a very long strip whole; start at its first area instead of cutting it off midway.
    const fits = Math.min(rect.width / (bounds.w * (1 + padding)), rect.height / (bounds.h * (1 + padding))) >= 0.05
    const target = fits ? bounds : pipelineResult.first ?? bounds
    navigateViewport(getViewportForBounds({ x: target.x, y: target.y, width: target.w, height: target.h }, rect.width, rect.height, 0.05, 1, padding), 300)
  }
  const layoutTitles = { uncategorized: cm.organizationUncategorized, untitledScript: m.untitledScript }
  const categorizedIds = useMemo(() => allNodes.filter(node => node.kind !== 'frame' && node.purpose !== 'working' && node.category).map(node => node.nodeId), [allNodes])
  const runLayout = async (params: Omit<Exclude<MethodParams<'canvas.organize'>, { mode: 'pipeline' }>, 'requestId' | 'planDigest' | 'titles'>, nothing: string, onNothing: (text: string) => void) => {
    if (!actions.onOrganize || operationBusy) return false
    const plan = planOrganize({ nodes: allNodes, ...params, titles: layoutTitles })
    if (plan.insufficientSelection || !plan.ops.length) { onNothing(nothing); return false }
    setOperationBusy(true)
    setOperationError(null)
    try {
      await actions.onOrganize({ ...params, titles: layoutTitles, planDigest: organizePlanDigest(plan) })
      return true
    } catch (error) {
      setOperationError({ error })
      return false
    } finally { setOperationBusy(false) }
  }
  // Explicit categorized nodes only: nothing falls into an uncategorized frame and uncategorized cards stay where they are.
  const frameByCategory = async () => {
    setPipelineMore(false)
    if (await runLayout({ mode: 'category', nodeIds: categorizedIds, columns: 'auto', removeEmptyFrames: false, description: pm.frameByCategory }, pm.frameByCategoryDone, setPipelineNotice)) closePipeline()
  }
  const openFrameGroups = () => {
    closePipeline(false)
    setOperationError(null)
    setRemoveEmptyFrames(false)
    setOrganizeMode('groups')
    setOrganizeColumns('auto')
    setOrganizeGroups(seedOrganizeGroups(allNodes, undefined, cm.organizationUncategorized))
    setOrganizeReview(null)
    setOrganizing(true)
  }
  const arrangeShots = (nodeIds: string[]) => {
    void runLayout({ mode: 'script', nodeIds, columns: 'auto', removeEmptyFrames: false, description: pm.arrangeShots }, pm.arrangeShotsDone, text => setOperationError({ error: new Error(text) }))
  }
  const [releaseId, setReleaseId] = useState<string | null>(null)
  const [releaseError, setReleaseError] = useState<unknown>(null)
  const releaseDialog = useRef<HTMLDialogElement>(null)
  const releaseCancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!releaseId) return
    // Opened from the context menu, whose item is gone by now: Cancel takes the focus, and the canvas gets it back.
    releaseDialog.current?.showModal()
    releaseCancel.current?.focus()
    return () => { releaseDialog.current?.close(); wrapper.current?.focus({ preventScroll: true }) }
  }, [releaseId])
  const releaseFrame = async () => {
    if (!releaseId || !actions.onReleaseFrame || operationBusy) return
    setOperationBusy(true)
    setReleaseError(null)
    try {
      await actions.onReleaseFrame(releaseId)
      setReleaseId(null)
    } catch (error) { setReleaseError(error) }
    finally { setOperationBusy(false) }
  }
  const selectedId = selected.length === 1 ? selected[0]!.id : null
  const { pickingId, pinnedId, setPickingId, imagePick, pickImage } = useReferencePick()
  const pinned = useMemo(() => frozen || pinnedId ? new Set([...frozen ?? [], ...pinnedId ? [pinnedId] : []]) : null, [frozen, pinnedId])
  const shownNodes = useMemo(() => pinned ? moveFlowNodes(flowNodes, NO_MOVES, pinned) : flowNodes, [flowNodes, pinned])
  const [extendingId, setExtendingId] = useState<string | null>(null)
  const [showMinimap, setShowMinimap] = useState(() => {
    try { return localStorage.getItem('vis.canvas.minimap') !== 'hidden' } catch { return true }
  })
  const [previewId, setPreviewId] = useState<string | null>(null)
  const previewOpen = !!previewId && !suspended
  useLayoutEffect(() => {
    if (!previewOpen || !onPreviewOpenChange) return
    onPreviewOpenChange(true)
    return () => onPreviewOpenChange(false)
  }, [previewOpen, onPreviewOpenChange])
  const previewOrigin = useRef<DOMRect | undefined>(undefined)
  const selectPreview = (id: string) => {
    setFlowNodes(prev => selectFlowNodes(prev, new Set([id])))
    setPreviewId(id)
  }
  useEffect(() => {
    if (suspended) return
    const open = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      const node = nodes.find(n => n.nodeId === id)
      if (!node || !mediaSlot(node) || pickingId) return
      previewOrigin.current = wrapper.current?.querySelector(`[data-id="${CSS.escape(id)}"] .vis-version-body`)?.getBoundingClientRect()
      selectPreview(id)
    }
    const key = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('.vis-tl-editor')) return
      if (event.key !== ' ' || previewId || !selectedId || isEditing(event.target) || (event.target instanceof HTMLElement && event.target.closest('button, a'))) return
      const node = nodes.find(n => n.nodeId === selectedId)
      if (!node || node.kind === 'audio' || !mediaSlot(node)) return
      event.preventDefault()
      openPreview(selectedId)
    }
    window.addEventListener('vis:preview', open)
    window.addEventListener('keydown', key)
    return () => { window.removeEventListener('vis:preview', open); window.removeEventListener('keydown', key) }
  }, [nodes, selectedId, previewId, pickingId, suspended])
  const closePreview = () => {
    navigationTarget.current = null
    const node = flowNodes.find(n => n.id === previewId)
    if (node && wrapper.current) {
      const bounds = wrapper.current.getBoundingClientRect()
      const p = flow.flowToScreenPosition(node.position)
      const end = flow.flowToScreenPosition({ x: node.position.x + node.data.view.w, y: node.position.y + node.data.view.h })
      if (end.x < bounds.left || p.x > bounds.right || end.y < bounds.top || p.y > bounds.bottom) {
        void flow.setCenter(node.position.x + node.data.view.w / 2, node.position.y + node.data.view.h / 2, { zoom: flow.getZoom(), duration: 250 })
      }
    }
    setPreviewId(null)
    wrapper.current?.focus()
  }
  useEffect(() => {
    if (previewId && !nodes.some(n => n.nodeId === previewId && mediaSlot(n))) closePreview()
  }, [nodes, previewId])
  const pendingSelect = useRef<string | null>(null)
  const pendingClones = useRef<string[]>([])
  const [clipboard, setClipboard] = useState<NodeView[]>([])
  const [menu, setMenu] = useState<{ x: number; y: number; at: { x: number; y: number }; ids: string[] } | null>(null)
  const [submenu, setSubmenu] = useState(false)
  const [frameColorsOpen, setFrameColorsOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuJobs = [...new Map((menu?.ids ?? []).flatMap(id => decorations?.get(id)?.activeJobs ?? []).map(job => [job.jobId, job])).values()]
  const menuNode = menu?.ids.length === 1 ? nodes.find(node => node.nodeId === menu.ids[0]) : undefined
  const menuFrameFit = menuNode?.kind === 'frame' ? fitFrameOps(menuNode, allNodes) : []
  const menuFrameHasMembers = menuNode?.kind === 'frame' && allNodes.some(node => node.frameId === menuNode.nodeId)
  const menuShotIds = menuNode?.kind === 'script' ? allNodes.filter(node => node.shot?.scriptNodeId === menuNode.nodeId && node.kind !== 'frame' && node.purpose !== 'working').map(node => node.nodeId) : []
  const frameColorNames: Record<FrameColor, string> = { gray: m.frameColorGray, blue: m.frameColorBlue, teal: m.frameColorTeal, green: m.frameColorGreen, amber: m.frameColorAmber, orange: m.frameColorOrange, red: m.frameColorRed, violet: m.frameColorViolet }
  const menuMedia = menuNode && wrapper.current?.querySelector<HTMLImageElement | HTMLVideoElement>(`[data-id="${CSS.escape(menuNode.nodeId)}"] .vis-version-media img:not(.is-previous), [data-id="${CSS.escape(menuNode.nodeId)}"] .vis-version-media > div:not(.is-previous) video`)
  const mediaWidth = menuMedia && menuMedia instanceof HTMLImageElement ? menuMedia.naturalWidth : menuMedia?.videoWidth
  const mediaHeight = menuMedia && menuMedia instanceof HTMLImageElement ? menuMedia.naturalHeight : menuMedia?.videoHeight
  const fittedHeight = menuNode && mediaWidth && mediaHeight ? Math.max(1, Math.round(menuNode.w * mediaHeight / mediaWidth)) : null
  const menuRecheck = menuNode && decorations?.get(menuNode.nodeId)?.problems.find(problem => problem.recheckable)?.jobId
  const menuRetry = menuNode && (decorations?.get(menuNode.nodeId)?.problems[0]?.jobId ?? menuNode.slots.find(slot => slot.slotKey === 'main')?.source?.jobId)
  // The last pointer position over the canvas, converted to flow coordinates only when a paste reads it (see pointerAt).
  const mouse = useRef<PointerAt | null>(null)
  const uploadAt = useRef<{ x: number; y: number } | null>(null)
  const pickingBusy = useRef(false)
  const pendingCreate = useRef<{ kind: NodeView['kind']; x: number; y: number; existing: Set<string> } | null>(null)
  // Fit the view only if nodes exist on opening; do not suddenly zoom in when creating the first node on an empty canvas
  const [fitOnOpen] = useState(() => nodes.length > 0)
  const [openedHidden] = useState(hidden)
  const [fitWhenShown, setFitWhenShown] = useState(hidden && fitOnOpen)
  const [sized, setSized] = useState(!hidden)
  const nodesInitialized = useNodesInitialized()
  useEffect(() => {
    if (!wrapper.current) return
    // Runs after React Flow's own observer, so its dimensions are current when this state changes.
    const observer = new ResizeObserver(([entry]) => setSized(Boolean(entry?.contentRect.width)))
    observer.observe(wrapper.current)
    return () => observer.disconnect()
  }, [])
  // Submitted layouts awaiting server confirmation; prefer local values until confirmed so nodes do not jump back first
  const pendingLayout = useRef(new Map<string, Layout & { layoutRevision?: number }>())
  const actionsRef = useRef(actions)
  // React Flow selection callbacks run in passive effects; the other readers are event handlers.
  useLayoutEffect(() => { actionsRef.current = actions }, [actions])
  const focused = useRef<number | undefined>(undefined)

  useEffect(() => {
    const pending = pendingLayout.current
    for (const v of nodes) {
      const p = pending.get(v.nodeId)
      if (p && ((p.layoutRevision !== undefined && v.layoutRevision > p.layoutRevision) || (p.x === v.x && p.y === v.y && p.w === v.w && p.h === v.h))) pending.delete(v.nodeId)
    }
    const created = pendingCreate.current
    const newNode = created && nodes.find(node => !created.existing.has(node.nodeId) && node.kind === created.kind && node.x === created.x && node.y === created.y)
    if (newNode) {
      navigationTarget.current = null
      pendingSelect.current = newNode.nodeId
      pendingCreate.current = null
      if (newNode.kind === 'frame') setEditingFrameId(newNode.nodeId)
      else void flow.setCenter(newNode.x + newNode.w / 2, newNode.y + newNode.h / 2, { zoom: flow.getZoom(), duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300 })
    }
    const nextSelected = pendingSelect.current
    if (nextSelected && nodes.some(node => node.nodeId === nextSelected)) pendingSelect.current = null
    setFlowNodes(prev => {
      const selected = pendingClones.current.length ? new Set(pendingClones.current) : nextSelected ? new Set([nextSelected]) : new Set(prev.filter(n => n.selected).map(n => n.id))
      if (pendingClones.current.every(id => nodes.some(n => n.nodeId === id))) pendingClones.current = []
      const previous = new Map(prev.map(node => [node.id, node]))
      const next = nodes.map(v => toFlowNode(v, pending.get(v.nodeId), selected.has(v.nodeId), decorations?.get(v.nodeId), previous.get(v.nodeId)))
      return next.length === prev.length && next.every((node, index) => node === prev[index]) ? prev : next
    })
  }, [nodes, decorations, flow])

  useEffect(() => {
    if (!sized || !focusRequest || focused.current === focusRequest.seq) return
    const ids = new Set('nodeIds' in focusRequest ? focusRequest.nodeIds : [focusRequest.nodeId])
    const targets = flowNodes.filter(node => ids.has(node.id))
    const node = targets[0]
    if (!node) return
    focused.current = focusRequest.seq
    navigationTarget.current = null
    setPickingId(null)
    setFlowNodes(prev => selectFlowNodes(prev, ids))
    actionsRef.current.onSelectionChange?.(targets.map(n => n.id))
    if ('nodeIds' in focusRequest) {
      void flow.fitView({ nodes: targets, minZoom: 0, maxZoom: 1, padding: .15, duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300 })
      return
    }
    if (node.data.view.kind === 'frame') {
      void flow.fitBounds(getNodesBounds(targets), { padding: .15, duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300 })
      return
    }
    void flow.setCenter(node.position.x + (node.width ?? node.data.view.w) / 2, node.position.y + (node.height ?? node.data.view.h) / 2, {
      zoom: flow.getZoom(), duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 300,
    })
  }, [focusRequest, flowNodes, flow, sized])

  useEffect(() => {
    if (!fitWhenShown || !sized || !nodesInitialized) return
    setFitWhenShown(false)
    if (!focusRequest || focused.current === focusRequest.seq) void flow.fitView(OPEN_FIT_OPTIONS)
  }, [fitWhenShown, sized, nodesInitialized, focusRequest, flow])

  useEffect(() => {
    if (pickingId && !nodes.some(node => node.nodeId === pickingId)) setPickingId(null)
  }, [nodes, pickingId])

  useEffect(() => {
    if (!pickingId || suspended || hidden) return
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isEditing(event.target) || (event.target instanceof Element && event.target.closest('[role="menu"]'))) return
      event.preventDefault()
      event.stopPropagation()
      setPickingId(null)
    }
    window.addEventListener('keydown', cancel, true)
    return () => window.removeEventListener('keydown', cancel, true)
  }, [pickingId, suspended, hidden])

  // True between a pointer drag's start and its stop or abandonment; read by onNodesChange and the stop handler.
  const dragActive = useRef(false)
  // Detaches the listeners that watch a pointer drag for an end React Flow never reports.
  const dragWatch = useRef<(() => void) | null>(null)
  // The element whose pointerdown started the current gesture: the card or the selection box React Flow drags from.
  const pointerSource = useRef<Element | null>(null)
  // True from an abandoned drag until React Flow's late stop for it, if any, or the next drag: its positions are ignored.
  const dragAbandoned = useRef(false)
  useEffect(() => () => { dragWatch.current?.(); dragWatch.current = null }, [])
  const onNodesChange = useCallback((changes: NodeChange<VisNode>[]) => {
    const kept = keptNodeChanges(changes, { picking: Boolean(pickingId), dragging: dragActive.current || dragAbandoned.current })
    if (kept.length) setFlowNodes(prev => applyNodeChanges(kept, prev))
  }, [pickingId])

  const commitLayout = useCallback((nodeId: string, layout: Layout) => {
    const view = nodes.find(n => n.nodeId === nodeId)
    if (view && view.x === layout.x && view.y === layout.y && view.w === layout.w && view.h === layout.h) return
    pendingLayout.current.set(nodeId, layout)
    const prospective = allNodes.map(node => node.nodeId === nodeId ? { ...node, ...layout } : node)
    const growth = growFrames(prospective)
    const expanded = growth.find(op => op.nodeId === nodeId)
    const finalLayout = expanded ? { ...layout, x: expanded.x!, y: expanded.y!, w: expanded.w!, h: expanded.h! } : layout
    const submit = actionsRef.current.onApply
      ? actionsRef.current.onApply([...growth.filter(op => op.nodeId !== nodeId), { op: 'node.layout', nodeId, ...finalLayout }], m.resizeNode)
      : actionsRef.current.onLayout(nodeId, finalLayout)
    submit.catch(() => {
      pendingLayout.current.delete(nodeId)
      setFlowNodes(prev => prev.map(n => {
        const v = nodes.find(x => x.nodeId === n.id)
        return v ? toFlowNode(v, undefined, Boolean(n.selected), n.data.deco, n) : n
      }))
    })
  }, [nodes, allNodes, m])

  const dragStart = useRef<NodeView[]>([])
  // Built once per drag: every pointer move looks nodes and frame members up here instead of scanning the canvas.
  const dragIndex = useRef<LayoutIndex>(layoutIndex([]))
  const escapeDrag = useRef(false)
  const snapCandidates = useRef<SnapCandidates | null>(null)
  const altDrag = useRef(false)
  const rawDrag = useRef<VisNode[] | null>(null)
  const beginLayout = () => {
    dragStart.current = allNodes.map(node => ({ ...node, ...pendingLayout.current.get(node.nodeId) }))
    dragIndex.current = layoutIndex(dragStart.current)
  }
  const dragLayout = (dragged: VisNode[]) => {
    const roots = dragged.map(node => ({ nodeId: node.id, ...node.position, w: node.data.view.w, h: node.data.view.h }))
    const bounds = selectionBounds(roots)
    const snap = bounds && snapCandidates.current && !altDrag.current ? querySnap(bounds, snapCandidates.current, flow.getZoom()) : { dx: 0, dy: 0, guides: {} }
    const moves = constrainedMoves(dragStart.current, roots.map(node => ({ nodeId: node.nodeId, x: Math.round(node.x + snap.dx), y: Math.round(node.y + snap.dy) })), escapeDrag.current, dragIndex.current)
    // constrainedMoves keeps the input order, so moves[index] belongs to roots[index].
    const finalBounds = selectionBounds(roots.map((node, index) => ({ ...node, ...moves[index]! })))
    return { moves, guides: finalBounds ? matchingSnapLines(finalBounds, snap.guides) : {} }
  }
  // dragLayout already clamped the moves to their frames, and clamping is idempotent, so the batch does not clamp again.
  const dragBatch = (dragged: VisNode[]) => frameMoveBatch(dragStart.current, dragLayout(dragged).moves, dragIndex.current)
  // Commits a pointer drag or a keyboard nudge, once.
  const finishDrag = (dragged: VisNode[]) => {
    // The stop computes the final layout from the latest pointer payload, so a preview still waiting for its frame is dropped.
    preview.cancel()
    dragActive.current = false
    dragWatch.current?.()
    dragWatch.current = null
    const previewed = previewNodes.current !== null
    previewNodes.current = null
    // A card deleted mid-drag is no longer moved: one write for it would fail and take the survivors' moves with it.
    if (dragStart.current.some(node => !nodeViews.has(node.nodeId))) {
      dragStart.current = dragStart.current.filter(node => nodeViews.has(node.nodeId))
      dragIndex.current = layoutIndex(dragStart.current)
    }
    const { moves } = dragLayout((rawDrag.current ?? dragged).filter(node => nodeViews.has(node.id)))
    const start = dragIndex.current
    const finalLayouts = frameMoveBatch(dragStart.current, moves, start)
    const batch = finalLayouts.filter(l => {
      const old = start.byId.get(l.nodeId)
      return old && (old.x !== l.x || old.y !== l.y)
    })
    // React Flow's stop payload can retain its raw pointer position; commit the same snapped/clamped layout as the preview.
    // A new array even when nothing moved: React Flow's store still holds the preview and only resyncs on a new prop.
    setFlowNodes(previous => {
      const next = moveFlowNodes(previous, new Map(finalLayouts.map(layout => [layout.nodeId, layout])))
      return next === previous && previewed ? [...previous] : next
    })
    setDragging(false)
    setSnapGuides(NO_GUIDES)
    snapCandidates.current = null
    rawDrag.current = null
    if (!batch.length) return
    for (const l of batch) pendingLayout.current.set(l.nodeId, { ...l, layoutRevision: start.byId.get(l.nodeId)!.layoutRevision })
    void (actions.onApply ? actions.onApply(memberMoveOps(dragStart.current, moves, start), m.moveNodes) : actions.onMove(frameMoveOps(dragStart.current, moves, start))).catch(() => {
      for (const l of batch) pendingLayout.current.delete(l.nodeId)
      setFlowNodes(prev => prev.map(n => toFlowNode(n.data.view, undefined, Boolean(n.selected), n.data.deco, n)))
    })
  }
  // React Flow reports a selection-box drag through both the node and the selection handlers, so only the node ones are
  // wired; a stop without an active drag (already handled or abandoned) commits nothing.
  const onNodeDragStop = useStableCallback((_: unknown, _node: VisNode, dragged: VisNode[]) => {
    if (dragActive.current) finishDrag(dragged)
    dragAbandoned.current = false
  })
  const requestDelete = (ids: string[]) => {
    if (nodes.some(node => node.kind === 'frame' && ids.includes(node.nodeId))) setDeleteIds(ids)
    else actions.onDelete(ids)
  }

  const extend = (node: NodeView, kind: Exclude<NodeKind, 'script' | 'timeline' | 'previz' | 'scene'>) => {
    if (extendingId) return
    const at = extensionPosition(node, kind, nodes)
    setExtendingId(node.nodeId)
    void actions.onExtend(node.nodeId, kind, at).then(id => {
      pendingSelect.current = id
      setFlowNodes(prev => {
        if (prev.some(n => n.id === id)) pendingSelect.current = null
        return selectFlowNodes(prev, new Set([id]))
      })
      const size = nodeSize(kind)
      navigationTarget.current = null
      void flow.setCenter(at.x + size.w / 2, at.y + size.h / 2, { zoom: flow.getZoom(), duration: 300 })
      setPickingId(null)
    }).catch(() => {}).finally(() => setExtendingId(null))
  }
  const selectNode = useCallback((id: string) => {
    navigationTarget.current = null
    pendingSelect.current = id
    setFlowNodes(prev => {
      if (prev.some(n => n.id === id)) pendingSelect.current = null
      return selectFlowNodes(prev, new Set([id]))
    })
  }, [])
  const [selectedPanel, setSelectedPanel] = useState<{ nodeId: string; panelId: string } | null>(null)
  const selectPanel = useCallback((nodeId: string, panelId: string | null) => {
    if (panelId) selectNode(nodeId)
    setSelectedPanel(panelId ? { nodeId, panelId } : null)
  }, [selectNode])
  useEffect(() => {
    if (selectedPanel && (selectedId !== selectedPanel.nodeId || suspended)) setSelectedPanel(null)
  }, [selectedId, suspended])
  const stableExtend = useStableCallback(extend)
  const onResize = useStableCallback(commitLayout)
  const titleNumbers = useMemo(() => nodeTitleNumbers(nodes), [nodes])
  const frameRunning = useMemo(() => frameRunningStates(nodes, decorations), [nodes, decorations])
  const ctx: CanvasContext = useShallowValue({ suspended, hidden, nodeViews, titleNumbers, decorations, frameRunning, editingFrameId, editFrameTitle, saveFrameTitle, selectNode, selectedPanel, selectPanel, assetUrl, posterUrl, thumbnailUrl, actions, scriptSessions, currentScriptSessionId, generationOperations, nodes, allNodes, selectedId: suspended || previewId ? null : selectedId, pickingId, setPickingId, pickImage, extendingId, extend: stableExtend, onResize, onDismissJobs, onDismissMediaTask })

  // Node gates subscribe to their own slice, so a selection or picking change re-renders only the nodes it touches.
  const canvasStore = usePublishedStore(ctx)

  const viewportCenter = () => {
    const rect = wrapper.current!.getBoundingClientRect()
    return flow.screenToFlowPosition({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 })
  }
  const fitCanvas = (onlySelected = false) => {
    const targets = flow.getNodes().filter(node => !node.hidden && (!onlySelected || node.selected))
    if (!targets.length || !wrapper.current) return
    const rect = wrapper.current.getBoundingClientRect()
    // fitView queues a node update; a following zoom can otherwise be overwritten when that queue drains.
    const viewport = getViewportForBounds(getNodesBounds(targets), rect.width, rect.height, 0.05, 1, 0.2)
    navigateViewport(viewport, 300)
  }
  const navigateViewport = (viewport: Viewport, duration: number) => {
    const ms = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : duration
    navigationTarget.current = { viewport, expiresAt: performance.now() + ms }
    void flow.setViewport(viewport, { duration: ms })
  }
  const zoomCanvas = (direction: 'in' | 'out' | 'reset') => {
    if (!wrapper.current) return
    const target = navigationTarget.current
    const current = target && target.expiresAt > performance.now() ? target.viewport : flow.getViewport()
    const zoom = Math.max(0.05, Math.min(4, direction === 'reset' ? 1 : current.zoom * (direction === 'in' ? 1.2 : 1 / 1.2)))
    const rect = wrapper.current.getBoundingClientRect()
    navigateViewport(zoomedViewport(current, rect.width, rect.height, zoom), 200)
  }
  const resetZoom = useStableCallback(() => zoomCanvas('reset'))
  const createAtCenter = (kind: NodeKind) => {
    const center = viewportCenter()
    const size = nodeSize(kind)
    const at = freePosition({ x: center.x - size.w / 2, y: center.y - size.h / 2 }, size, nodes, 'x')
    pendingCreate.current = { kind, ...at, existing: new Set(nodes.map(node => node.nodeId)) }
    setPickingId(null)
    if (kind === 'text') actions.onCreateText(at)
    else if (kind === 'script') void actions.onCreateScript?.(at).catch(error => setOperationError({ error }))
    else if (kind === 'previz') void actions.onCreatePreviz?.(at).catch(error => setOperationError({ error }))
    else if (kind === 'scene') void actions.onCreateScene?.(at).catch(error => setOperationError({ error }))
    else if (kind === 'timeline') void actions.onCreateTimeline?.(at).catch(error => setOperationError({ error }))
    else actions.onCreateGenNode(kind, at)
  }

  const selectCreated = (ids: string[]) => {
    pendingClones.current = ids
    setFlowNodes(prev => selectFlowNodes(prev, new Set(ids)))
  }
  const createTimelineFrom = (ids: string[]) => {
    const selectedNodes = nodes.filter(node => ids.includes(node.nodeId))
    if (!canCreateTimeline(selectedNodes) || !actions.onCreateTimelineFrom) return
    void actions.onCreateTimelineFrom(timelineReadingOrder(selectedNodes).map(node => node.nodeId)).then(id => selectCreated([id])).catch(error => setOperationError({ error }))
  }
  const copy = (ids: string[]) => {
    const copied = structuredClone(nodes.filter(node => node.kind !== 'frame' && ids.includes(node.nodeId)))
    setClipboard(copied)
    const text = copied.flatMap(node => node.kind === 'text' ? node.slots.filter(s => s.content.type === 'text').map(s => s.content.type === 'text' ? s.content.body : '') : []).join('\n')
    if (text) void navigator.clipboard?.writeText(text).catch(() => {})
  }
  const paste = (source: NodeView[], at: { x: number; y: number }) => {
    if (source.length) void actions.onClone(source, at).then(selectCreated).catch(() => {})
  }
  const duplicate = (ids: string[]) => {
    const source = nodes.filter(node => node.kind !== 'frame' && ids.includes(node.nodeId))
    if (source.length) paste(source, { x: Math.min(...source.map(n => n.x)) + 40, y: Math.min(...source.map(n => n.y)) + 40 })
  }
  const frameSelection = (ids: string[]) => {
    if (!actions.onApply || operationBusy) return
    const selection = frameSelectionBounds(allNodes.filter(node => ids.includes(node.nodeId)))
    if (!selection) return
    setOperationError(null)
    if ('error' in selection) { setFrameHint(true); return }
    setFrameHint(false)
    const create = { op: 'frame.create' as const, tempId: `frame-${crypto.randomUUID()}`, title: m.frame, ...selection.bounds }
    pendingCreate.current = { kind: 'frame', ...selection.bounds, existing: new Set(allNodes.map(node => node.nodeId)) }
    void applyOperations(frameCreationOps(allNodes, create, selection.frameId), m.frameSelection).catch(() => { pendingCreate.current = null })
  }
  useEffect(() => {
    if (suspended) return
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.closest('.vis-tl-editor')) return
      if (event.key === 'Escape') { setMenu(null); return }
      // A modal confirmation owns the keyboard: Delete there must not open a second one.
      if (deleteIds || releaseId) return
      if (isEditing(event.target) || (event.target instanceof HTMLElement && event.target.isContentEditable)) return
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey
          || event.target instanceof Element && event.target.closest('.nokey')) return
        const ids = selected.map(node => node.id)
        if (!ids.length) return
        // React Flow tracks every held key by case-sensitive key values; a missed or differently cased keyup can block Delete.
        event.preventDefault()
        setMenu(null)
        requestDelete(ids)
        return
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      const ids = selected.map(n => n.id)
      switch (event.key.toLowerCase()) {
        // Selected text, such as in the conversation, outranks the selected nodes.
        case 'c': if (!ids.length || window.getSelection()?.toString()) return; copy(ids); break
        case 'v': if (!clipboard.length) return; paste(clipboard, mouse.current ? pointerAt(mouse.current, flowStore.getState().domNode) : viewportCenter()); break
        case 'd': if (!ids.length) return; duplicate(ids); break
        case 'g':
          if (!(event.target instanceof globalThis.Node) || !wrapper.current?.contains(event.target)) return
          frameSelection(ids)
          break
        default: return
      }
      event.preventDefault()
      setMenu(null)
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  })
  // Menu items vary with node state; fit actual menu dimensions inside the viewport on opening, since overflow scrolls into view and any scrolling closes the menu
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!menu || !el) return
    const rect = el.getBoundingClientRect()
    const x = Math.max(4, Math.min(menu.x, window.innerWidth - rect.width - 4))
    const y = Math.max(4, Math.min(menu.y, window.innerHeight - rect.height - 4))
    if (x !== menu.x || y !== menu.y) setMenu({ ...menu, x, y })
  }, [menu, submenu, frameColorsOpen])
  useEffect(() => {
    if (frameColorsOpen) menuRef.current?.querySelector<HTMLButtonElement>('.vis-frame-colors button[aria-pressed="true"]')?.focus()
  }, [frameColorsOpen])
  useEffect(() => {
    if (!menu) return
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as globalThis.Node)) setMenu(null)
    }
    const close = (event: Event) => {
      if (event.target instanceof globalThis.Node && menuRef.current?.contains(event.target)) return
      setMenu(null)
    }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    // Repositioning a taller menu (an open submenu) renews `menu`; only an opening menu takes focus, not one already focused.
    if (!menuRef.current?.contains(document.activeElement)) menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])
  const openMenu = (event: MouseEvent | globalThis.MouseEvent, nodeId?: string) => {
    event.preventDefault()
    const ids = nodeId ? selected.some(n => n.id === nodeId) ? selected.map(n => n.id) : [nodeId] : []
    if (nodeId) setFlowNodes(prev => selectFlowNodes(prev, new Set(ids)))
    setPickingId(null)
    setSubmenu(false)
    setFrameColorsOpen(false)
    const p = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
    const at = { x: Math.round(p.x), y: Math.round(p.y) }
    mouse.current = { at }
    setMenu({ x: Math.max(4, Math.min(event.clientX, window.innerWidth - 248)), y: Math.max(4, Math.min(event.clientY, window.innerHeight - 360)), at, ids })
  }
  const menuAction = (action: () => void) => { action(); setMenu(null) }
  const referenceGenerate = (kind: 'image' | 'video' | 'audio') => {
    if (!menu) return
    const source = nodes.filter(n => menu.ids.includes(n.nodeId))
    if (!source.length) return
    const at = freePosition({ x: Math.max(...source.map(n => n.x + n.w)) + 80, y: Math.min(...source.map(n => n.y)) }, nodeSize(kind), nodes, 'y')
    void actions.onExtendReferences(menu.ids, kind, at).then(id => selectCreated([id])).catch(() => {})
  }
  const onPaneContextMenu = useStableCallback((event: MouseEvent | globalThis.MouseEvent) => openMenu(event))
  const onNodeContextMenu: NodeMouseHandler<VisNode> = useStableCallback((event, node) => openMenu(event, node.id))
  const onSelectionContextMenu = useStableCallback((event: MouseEvent) => openMenu(event, selected[0]?.id))
  const onMoveStart = useCallback((event: unknown) => {
    if (!event) return
    navigationTarget.current = null
    setMenu(null)
  }, [])
  const previewDrag = useStableCallback((dragged: VisNode[]) => {
    const { moves, guides } = dragLayout(dragged)
    const batch = new Map(frameMoveBatch(dragStart.current, moves, dragIndex.current).map(layout => [layout.nodeId, layout]))
    const base = previewNodes.current ?? flowNodes
    const next = moveFlowNodes(base, batch, new Set([...dragged.map(node => node.id), ...pinned ?? []]))
    if (next !== base) {
      previewNodes.current = next
      flowStore.getState().setNodes(next)
    }
    setSnapGuides(previous => sameSnapLines(previous, guides) ? previous : guides)
  })
  // Pointer moves only record the latest payload; one animation frame computes the preview from it.
  const preview = useMemo(() => createFrameScheduler(() => {
    const dragged = rawDrag.current
    // Commit synchronously so the moved nodes, their edges and the snap guides settle in one commit before this frame paints.
    if (dragged) flushSync(() => previewDrag(dragged))
  }), [previewDrag])
  useEffect(() => () => preview.cancel(), [preview])
  const schedulePreview = preview.schedule
  useEffect(() => {
    const modifier = (event: KeyboardEvent) => {
      if (!snapCandidates.current || event.key !== 'Alt') return
      // Read the key itself: Option keyup can report altKey=false before another pointer event arrives.
      event.preventDefault()
      altDrag.current = event.type === 'keydown'
      if (rawDrag.current) schedulePreview()
    }
    window.addEventListener('keydown', modifier)
    window.addEventListener('keyup', modifier)
    return () => {
      window.removeEventListener('keydown', modifier)
      window.removeEventListener('keyup', modifier)
    }
  }, [schedulePreview])
  // React Flow ends a drag without a stop event when the element it drags from unmounts mid-drag (the grabbed card, or
  // every card under the selection box, was deleted). Roll back: drop the preview, put the surviving cards back at their
  // stored positions and ignore whatever positions the rest of the gesture reports.
  const abandonDrag = useStableCallback(() => {
    if (!dragActive.current) return
    preview.cancel()
    dragActive.current = false
    dragAbandoned.current = true
    dragWatch.current?.()
    dragWatch.current = null
    previewNodes.current = null
    setDragging(false)
    setSnapGuides(NO_GUIDES)
    snapCandidates.current = null
    rawDrag.current = null
    const stored = new Map(dragStart.current.flatMap(start => {
      const view = nodeViews.get(start.nodeId)
      return view ? [[view.nodeId, { x: view.x, y: view.y }] as const] : []
    }))
    setFlowNodes(previous => [...moveFlowNodes(previous, stored)])
  })
  const onNodeDragStart: OnNodeDrag<VisNode> = useStableCallback((event, _node, dragged) => {
    escapeDrag.current = event.metaKey || event.ctrlKey
    altDrag.current = event.altKey
    beginLayout()
    preview.cancel()
    previewNodes.current = null
    dragActive.current = true
    dragAbandoned.current = false
    // d3-drag stops the window's mouseup in the capture phase, so the release is watched through pointer events, which it
    // leaves alone. React Flow handles the matching mouseup in the same task; after it, a drag still active whose source
    // left the document was abandoned.
    dragWatch.current?.()
    const source = pointerSource.current
    const check = () => setTimeout(() => { if (dragActive.current && source && !source.isConnected) abandonDrag() })
    window.addEventListener('pointerup', check, true)
    window.addEventListener('pointercancel', check, true)
    window.addEventListener('blur', check)
    dragWatch.current = () => {
      window.removeEventListener('pointerup', check, true)
      window.removeEventListener('pointercancel', check, true)
      window.removeEventListener('blur', check)
    }
    const viewport = flow.getViewport()
    const area = wrapper.current?.getBoundingClientRect()
    snapCandidates.current = buildSnapCandidates(dragStart.current, dragged.map(node => node.id), {
      x: -viewport.x / viewport.zoom, y: -viewport.y / viewport.zoom,
      w: (area?.width ?? 0) / viewport.zoom, h: (area?.height ?? 0) / viewport.zoom,
    }, new Set(nodes.map(node => node.nodeId)))
    rawDrag.current = dragged
    setDragging(true)
    setMenu(null)
  })
  const onNodeDrag: OnNodeDrag<VisNode> = useStableCallback((event, _node, dragged) => {
    if (!dragActive.current) return
    escapeDrag.current = event.metaKey || event.ctrlKey
    altDrag.current = event.altKey
    rawDrag.current = dragged
    schedulePreview()
  })
  const onNodeClick: NodeMouseHandler<VisNode> = useStableCallback((event, node) => {
    if (node.data.view.kind === 'frame') return
    if (!pickingId || pickingBusy.current || node.id === pickingId) return
    event.stopPropagation()
    if (imagePick.current) {
      if (node.data.view.kind !== 'image') return
      const onPick = imagePick.current
      imagePick.current = null
      setPickingId(null)
      onPick(node.id)
      return
    }
    const target = nodes.find(candidate => candidate.nodeId === pickingId)
    if (!target) return
    pickingBusy.current = true
    void actions.onSetInputs(target.nodeId, [...new Set([...(target.inputs ?? []), node.id])])
      .then(() => setPickingId(null)).catch(() => {}).finally(() => { pickingBusy.current = false })
  })
  const onSelectionChange = useCallback(({ nodes: selected }: { nodes: VisNode[] }) => {
    setRevealedWorkingId(current => {
      if (current && selected.some(node => node.id === current)) revealedSelection.current = current
      // React Flow first deselects the previous target while the newly revealed node mounts.
      return current && !selected.some(node => node.id === current) && revealedSelection.current === current ? null : current
    })
    actionsRef.current.onSelectionChange?.(selected.map(node => node.id))
  }, [])
  const onBeforeDelete = useStableCallback(async ({ nodes: removed }: { nodes: VisNode[] }) => {
    if (removed.length) requestDelete(removed.map(node => node.id))
    return false as const
  })

  // screenToFlowPosition reads the pane's bounding rect, which forces layout on every pointer move during drags;
  // keep the raw pointer and the viewport it was seen under instead.
  const onMouseMove = useCallback((event: MouseEvent) => {
    mouse.current = { clientX: event.clientX, clientY: event.clientY, transform: flowStore.getState().transform }
  }, [flowStore])
  const onDragOver = useCallback((e: DragEvent) => {
    // Nested editors own their drag gestures, including move-only shot reordering.
    if (e.defaultPrevented) return
    const types = e.dataTransfer.types
    if (types.includes('Files') || (actionsRef.current.onDropData && actionsRef.current.dropDataTypes?.some(type => types.includes(type)))) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }, [])
  const onDrop = useCallback((e: DragEvent) => {
    if (e.defaultPrevented) return
    const files = [...e.dataTransfer.files]
    const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY })
    const at = { x: Math.round(p.x), y: Math.round(p.y) }
    if (actionsRef.current.onDropData?.(e.dataTransfer, at)) { e.preventDefault(); return }
    if (!files.length) return
    e.preventDefault()
    actionsRef.current.onDropFiles(files, at)
  }, [flow])

  const toggleMinimap = () => {
    setShowMinimap(!showMinimap)
    try { localStorage.setItem('vis.canvas.minimap', showMinimap ? 'hidden' : 'shown') } catch {}
  }
  const canvasTools: CanvasTool[] = [
    { id: 'writing', label: m.importWriting, icon: 'importDocument', disabled: !actions.onImportWriting, run: () => actions.onImportWriting?.(flow.screenToFlowPosition({ x: (wrapper.current?.getBoundingClientRect().left ?? 0) + (wrapper.current?.clientWidth ?? 0) / 2, y: (wrapper.current?.getBoundingClientRect().top ?? 0) + (wrapper.current?.clientHeight ?? 0) / 2 })) },
    { id: 'text', label: m.text, icon: 'text', primary: true, run: () => createAtCenter('text') },
    { id: 'script', label: sm.createScript, icon: 'script', disabled: !actions.onCreateScript, run: () => createAtCenter('script') },
    { id: 'previz', label: pv.create, icon: 'previz', disabled: !actions.onCreatePreviz, run: () => createAtCenter('previz') },
    { id: 'scene', label: sc.create, icon: 'scene', disabled: !actions.onCreateScene, run: () => createAtCenter('scene') },
    { id: 'timeline', label: tl.timeline, icon: 'timeline', disabled: !actions.onCreateTimeline, run: () => createAtCenter('timeline') },
    { id: 'image', label: m.generateImage, icon: 'image', primary: true, divided: true, run: () => createAtCenter('image') },
    { id: 'audio', label: m.generateAudio, icon: 'audio', run: () => createAtCenter('audio') },
    { id: 'video', label: m.generateVideo, icon: 'video', primary: true, run: () => createAtCenter('video') },
    // Always the whole canvas, whatever is selected: the selection has Tidy in its own toolbar.
    // A read-only viewer has neither, so the entry is left out rather than offered and refused.
    ...(actions.onPipelinePreview || actions.onOrganize ? [{ id: 'organize', label: m.organize, ...(actions.onPipelinePreview ? { title: pm.scope } : {}), icon: 'organize' as const, divided: true, expanded: pipelineOpen,
      disabled: !nodes.length, run: () => { if (pipelineOpen) closePipeline(); else openPipeline() } }] : []),
    { id: 'working', label: m.showWorking, icon: 'document', divided: !actions.onPipelinePreview && !actions.onOrganize, pressed: showWorking, run: () => {
      setShowWorking(!showWorking)
      try { localStorage.setItem('vis.canvas.working', !showWorking ? 'shown' : 'hidden') } catch {}
    } },
    ...(actions.mediaUpload !== false ? [{ id: 'upload', label: m.upload, title: m.uploadMedia, icon: 'upload' as const, primary: true, divided: true, run: () => { uploadAt.current = null; upload.current?.click() } }] : []),
    ...(actions.library ? [{ id: 'library', label: actions.library.label, icon: 'library' as const, divided: actions.mediaUpload === false, expanded: actions.library.open, run: actions.library.toggle }] : []),
  ]
  const navigationTools: CanvasTool[] = [
    { id: 'zoom-in', label: m.zoomInCanvas, icon: 'plus', run: () => zoomCanvas('in') },
    { id: 'zoom-out', label: m.zoomOutCanvas, icon: 'minus', run: () => zoomCanvas('out') },
    { id: 'minimap', label: showMinimap ? m.hideMinimap : m.showMinimap, icon: 'map', run: toggleMinimap },
    { id: 'shortcuts', label: m.shortcuts, icon: 'help', run: () => setHelp(true) },
  ]
  // RFC 0060: the same actions for the zoom keys and the command palette
  const zoomTo = (key: CanvasZoomKey) => key === 'fit' ? fitCanvas() : key === 'fitSelection' ? fitCanvas(true) : zoomCanvas(key)
  useCanvasZoomKeys(wrapper, !suspended && !hidden && !previewId, zoomTo)
  const commandIds = selected.map(node => node.id)
  const layoutsCommand: CanvasTool = { id: 'organize-layouts', label: pm.more, icon: 'organize', disabled: !nodes.length || !actions.onOrganize, run: () => openPipeline(true) }
  useCommands(suspended || hidden ? [] : canvasCommands({
    tools: [...canvasTools, layoutsCommand, ...navigationTools], locale, visible: () => canvasVisible(wrapper.current), zoom: zoomTo, history: actions.history,
    selection: { count: commandIds.length, duplicate: () => duplicate(commandIds), delete: () => requestDelete(commandIds), frame: actions.onApply && (() => frameSelection(commandIds)) },
  }))

  return (
    <Ctx.Provider value={canvasStore}>
      <CanvasDetailProvider detail={detail}>
      <NodeStateContext.Provider value={nodeStates}>
      <div ref={wrapper} tabIndex={-1} className={`vis-canvas-wrap${pickingId ? ' is-picking-reference' : ''}${dragging ? ' is-dragging' : ''}${detail.className ? ` ${detail.className}` : ''}`} onKeyDownCapture={event => {
        if (suspended) { event.stopPropagation(); return }
        const direction = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key]
        if (!direction || isEditing(event.target) || !(event.target instanceof Element) || !event.target.matches('.react-flow__node')) return
        event.preventDefault()
        event.stopPropagation()
        const focusedId = event.target.getAttribute('data-id')
        const moving = flowNodes.filter(node => node.selected || node.id === focusedId)
        if (!moving.length) return
        beginLayout()
        escapeDrag.current = event.metaKey || event.ctrlKey
        const step = event.shiftKey ? 20 : 5
        // Start from actual layout (including unconfirmed writes): after dragging, flowNodes may temporarily retain the pointer position without frame constraints
        const layout = dragIndex.current.byId
        const dragged = moving.map(node => {
          const at = layout.get(node.id) ?? node.position
          return { ...node, position: { x: at.x + direction[0]! * step, y: at.y + direction[1]! * step } }
        })
        const batch = new Map(dragBatch(dragged).map(layout => [layout.nodeId, layout]))
        setFlowNodes(previous => moveFlowNodes(previous, batch))
        finishDrag(dragged)
      }} onPointerDownCapture={event => {
        pointerSource.current = event.target instanceof Element ? event.target.closest('.react-flow__node, .react-flow__nodesselection-rect') : null
      }} onDragOver={onDragOver} onDrop={onDrop} onWheelCapture={event => { if (!menuRef.current?.contains(event.target as globalThis.Node)) setMenu(null) }} onMouseMove={onMouseMove}>
        <ReactFlow
          className="vis-canvas"
          nodes={shownNodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          // Only cards and edges that touch the viewport are mounted. React Flow keeps every node's measurements and
          // handle positions, so edges to unmounted cards still draw, and the card under a drag stays mounted.
          // Typed drafts live in node state (node-state.ts) and come back with their card.
          onlyRenderVisibleElements
          onPaneContextMenu={onPaneContextMenu}
          onNodeContextMenu={onNodeContextMenu}
          onSelectionContextMenu={onSelectionContextMenu}
          // Close the menu only on user pan or zoom; programmatic fit/focus moves have no event object, and their animations may start after the menu opens
          onMoveStart={onMoveStart}
          onNodesChange={onNodesChange}
          onNodeDragStart={onNodeDragStart}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          elevateNodesOnSelect={false}
          onNodeClick={onNodeClick}
          onSelectionChange={onSelectionChange}
          // Delegate deletion to the server; nodes disappear only after receiving deletion events
          onBeforeDelete={onBeforeDelete}
          nodesConnectable={false}
          elementsSelectable={!pickingId}
          zoomOnDoubleClick={false}
          // Trackpad: two-finger pan and pinch zoom; mouse: Cmd/Ctrl + wheel to zoom; right-click only opens the menu and never pans
          panOnScroll
          zoomOnScroll={false}
          panOnDrag={PAN_BUTTONS}
          proOptions={PRO_OPTIONS}
          colorMode="dark"
          minZoom={0.05}
          maxZoom={4}
          fitView={fitOnOpen && !openedHidden}
          fitViewOptions={OPEN_FIT_OPTIONS}
          deleteKeyCode={null}
          selectionKeyCode={suspended ? null : 'Shift'}
          multiSelectionKeyCode={suspended ? null : MODIFIER_KEYS}
          panActivationKeyCode={suspended ? null : 'Space'}
          zoomActivationKeyCode={suspended ? null : MODIFIER_KEYS}
          disableKeyboardA11y={suspended}
        >
          {dragging && !suspended ? <SnapGuides guides={snapGuides} /> : null}
          {selectionNodes.length >= 2 && !dragging && !suspended && !menu && !organizing && !pipelineOpen && !releaseId && !categoryIds && !deleteIds && !help && !previewId ? <SelectionToolbar
            selected={selectionNodes} nodes={nodes} busy={operationBusy || !actions.onApply}
            tidyDisabled={!actions.onOrganize ? m.organizeNeedSelection : tidyPlan?.insufficientSelection ? m.organizeNeedSelection
              : tidyPlan?.tooLarge ? m.organizeTooLarge(format.number(tidyPlan.tooLarge.count), format.number(tidyPlan.tooLarge.limit))
              : !tidyPlan?.ops.length ? tidyHint ?? m.tidyNoChanges : null}
            tidyHint={tidyHint}
            onAlign={alignSelection} onDistribute={distributeSelection} onTidy={() => void tidySelection()} /> : null}
          {!allNodes.length ? <EmptyShortcuts /> : null}
          {actions.history ? <CanvasHistoryControls history={actions.history} /> : null}
          <CanvasToolbar tools={canvasTools} navigation={navigationTools} />
          <Background variant={BackgroundVariant.Dots} gap={20} size={1} color="var(--vis-canvas-dot)" />
          {showMinimap ? <CanvasMiniMap /> : null}
          <Panel position="bottom-right" className="vis-canvas-navigation" data-canvas-obstacle="bottom">
            <button className="is-secondary" aria-label={m.shortcuts} title={m.shortcutsHint} onClick={() => setHelp(true)}><Icon kind="help" /></button>
            <button className="is-secondary" aria-label={showMinimap ? m.hideMinimap : m.showMinimap} title={showMinimap ? m.hideMinimap : m.showMinimap} onClick={toggleMinimap}><Icon kind="map" /></button>
            <button className="is-secondary" aria-label={m.zoomOutCanvas} title={m.zoomOut} onClick={() => zoomCanvas('out')}><Icon kind="minus" /></button>
            <ZoomValue label={m.resetZoom} title={m.resetZoomHint} onReset={resetZoom} />
            <button className="is-secondary" aria-label={m.zoomInCanvas} title={m.zoomIn} onClick={() => zoomCanvas('in')}><Icon kind="plus" /></button>
            <button aria-label={m.fitCanvas} title={m.fitCanvas} onClick={() => fitCanvas()}><Icon kind="fit" /></button>
          </Panel>
          {hudSlot ? <CanvasHud>{hudSlot}</CanvasHud> : null}
          {pickingId ? <Panel position="top-center" className="vis-reference-hint" role="status">{m.pickReference}</Panel> : null}
          {collaboration && !hidden ? <CollaborationLayer {...collaboration} placing={collaboration.placing && !suspended} /> : null}
        </ReactFlow>
        <div className="vis-canvas-visible" aria-hidden="true" />
        {!suspended && !hidden && organizeProposals?.length ? <OrganizeProposalBar proposals={organizeProposals} sessionTitles={organizeSessionTitles}
          busy={operationBusy || !actions.onResolveOrganize} onPreview={openOrganizeProposal} onDismiss={proposal => void dismissOrganizeProposal(proposal)} /> : null}
        {pipeline ? <PipelineOverview ref={pipelinePanel} state={pipeline.state} stale={pipeline.stale} busy={operationBusy} error={pipelineError} notice={pipelineNotice}
          nodes={nodeViews} hiddenWorking={allNodes.length - nodes.length} thumbnailUrl={thumbnailUrl} posterUrl={posterUrl} style={pipelineAnchor}
          layouts={{ category: actions.onOrganize ? { count: categorizedIds.length, disabled: !categorizedIds.length || categorizedIds.length > ORGANIZE_LIMITS.nodes } : undefined, groups: !!actions.onOrganize }}
          moreOpen={pipelineMore} onMoreOpen={setPipelineMore} onApply={() => void applyPipeline()} onRefresh={loadPipeline} onClose={() => closePipeline()}
          onFrameByCategory={() => void frameByCategory()} onFrameGroups={openFrameGroups}
          onSuggestSettings={actions.onSuggestSettings} onOpenLibrary={actions.onOpenLibrary} onOpenSession={actions.onOpenSession} /> : null}
        {pipelineResult ? <div className="vis-pipeline-result" role="status" data-canvas-obstacle="top"
          onPointerEnter={() => setResultHeld(true)} onPointerLeave={() => setResultHeld(false)} onFocus={() => setResultHeld(true)} onBlur={() => setResultHeld(false)}>
          <span>{pm.organized(format.number(pipelineResult.changed))}</span>
          {pipelineResult.bounds ? <button disabled={!pipelineResult.ready} onClick={showPipelineResult}>{pm.showResult}</button> : null}
          <IconButton label={pm.closeNotice} onClick={() => setPipelineResult(null)}><CloseIcon /></IconButton>
        </div> : null}
        {operationError && !organizing && !categoryIds ? <div role="alert" className="vis-organization-error">{describeError(operationError.error, locale)}<button onClick={() => setOperationError(null)}>{m.close}</button></div> : null}
        {frameHint ? <div role="alert" className="vis-organization-error"><span>{m.frameAcrossFrames}</span><button onClick={() => setFrameHint(false)}>{m.close}</button></div> : null}
        {help ? <ShortcutDialog onClose={() => setHelp(false)} onRestoreFocus={() => wrapper.current?.focus()} /> : null}
        <dialog ref={organizeDialog} className="vis-dialog vis-organize-dialog" aria-label={authorGroups ? pm.groupsTitle : m.organizeCanvas} onCancel={() => setOrganizing(false)} onClick={event => { if (event.target === event.currentTarget && !organizeDirty && !organizeReview?.detached) setOrganizing(false) }}>
          <header className="vis-dialog-header"><h2>{authorGroups ? pm.groupsTitle : m.organizeCanvas}</h2><IconButton label={m.close} onClick={() => setOrganizing(false)}><CloseIcon /></IconButton></header>
          <div className="vis-dialog-body">
            <p>{authorGroups ? m.organizeGroupsScope(format.number(organizeInScope))
              : organizeReview && (organizeIds?.length || organizeMode === 'groups') && organizeInScope > 0
              ? m.organizeProposalHint(format.number(organizeInScope))
              : m.organizeHint(Boolean(organizeIds?.length))}</p>
            {(organizeReview || organizeMode === 'groups') && organizeOutsideScope > 0 ? <p>{m.organizeProposalOutsideScope(format.number(organizeOutsideScope))}</p> : null}
            {lockedOrganize ? <p className="vis-organize-proposal-reason">{organizeReview.proposal.reason}</p> : null}
            {authorGroups ? null : <fieldset className="vis-organize-modes"><legend>{m.organizeMode}</legend>
              {(['category', 'script', 'inPlace', 'groups'] as const).map(mode => <label key={mode}><input type="radio" name="organize-mode" checked={organizeMode === mode}
                disabled={operationBusy || reviewingGroups || mode === 'script' && !canScriptOrganize || mode === 'inPlace' && !canInPlaceOrganize || mode === 'groups' && !canGroupsOrganize}
                onChange={() => {
                  const nextGroups = mode === 'groups' && !organizeGroups.length
                    ? seedOrganizeGroups(allNodes, organizeIds, cm.organizationUncategorized)
                    : organizeGroups
                  if (mode === 'groups' && nextGroups !== organizeGroups) setOrganizeGroups(nextGroups)
                  setOrganizeMode(mode)
                  setOrganizeReview(review => editOrganizeReview(review, mode, organizeColumns))
                  setOperationError(null)
                }} />{{ category: m.organizeCategory, script: m.organizeScript, inPlace: m.organizeInPlace, groups: m.organizeGroups }[mode]}
                {mode === 'script' && !canScriptOrganize ? <small>{m.organizeNoLinked}</small> : mode === 'inPlace' && !canInPlaceOrganize ? <small>{m.organizeNeedSelection}</small> : null}</label>)}
            </fieldset>}
            {organizeMode === 'inPlace' ? <p>{m.organizeInPlaceHint}</p> : null}
            {organizeMode === 'inPlace' && arrangement?.untouched.length ? <p role="status">{m.tidySkipped(format.number(arrangement.untouched.length))}</p> : null}
            {organizeMode === 'groups' ? <OrganizeGroupEditor groups={organizeGroups} nodes={groupEditorNodes} disabled={operationBusy} onChange={next => {
              setOrganizeGroups(next)
              setOrganizeDirty(true)
              setOperationError(null)
            }} /> : null}
            <label className="vis-organize-columns">{m.organizeColumns}<select aria-label={m.organizeColumns} value={organizeColumns} disabled={operationBusy || reviewingGroups || organizeMode === 'script' && !organizeReview}
              onChange={event => { const columns = event.target.value === 'auto' ? 'auto' : Number(event.target.value); setOrganizeColumns(columns); setOrganizeReview(review => editOrganizeReview(review, organizeMode, columns)); setOperationError(null) }}>
              <option value="auto">{m.organizeAuto}</option>{Array.from({ length: 8 }, (_, index) => <option key={index} value={index + 1}>{format.number(index + 1)}</option>)}
            </select></label>
            {arrangement ? <><OrganizationPreview {...arrangement} nodes={allNodes} />
              {organizeMode === 'script' && arrangement.untouched.length ? <div><p>{m.organizeUntouched(format.number(arrangement.untouched.length))}</p><ul>{arrangement.untouched.map(id => <li key={id}>{allNodes.find(node => node.nodeId === id)?.title || id}</li>)}</ul></div> : null}
              {organizeMode !== 'inPlace' && !authorGroups ? <>
                <label className="vis-organize-removals"><input type="checkbox" checked={removeEmptyFrames} disabled={operationBusy} onChange={event => setRemoveEmptyFrames(event.target.checked)} />{m.removeEmptyFrames}</label>
                {arrangement.removedFrames.length ? <ul>{arrangement.removedFrames.map(frame => <li key={frame.nodeId}>{frame.title}</li>)}</ul> : null}
              </> : null}
              {arrangement.tooLarge ? <p role="alert">{m.organizeTooLarge(format.number(arrangement.tooLarge.count), format.number(arrangement.tooLarge.limit))}</p> : null}
              {organizeGroupsTooMany ? <p role="alert">{m.organizeGroupsTooMany(format.number(sanitizedOrganizeGroups!.length), format.number(ORGANIZE_LIMITS.groups))}</p> : null}
              {arrangement.insufficientSelection ? <p role="alert">{m.organizeNeedSelection}</p> : null}</> : null}
            {lockedOrganize && (!arrangement?.ops.length || arrangement.insufficientSelection) ? <p role="status">{om.empty}</p> : null}
            {lockedOrganize && !reviewPending ? <p role="status">{om.closed}</p> : null}
            {reviewUnknown ? <p role="status">{om.checking}</p> : null}
            {operationError ? <p role="alert">{describeError(operationError.error, locale)}</p> : null}
          </div>
          <footer className="vis-dialog-footer">{lockedOrganize && reviewPending && (!arrangement?.ops.length || arrangement.insufficientSelection)
            ? <button disabled={operationBusy || reviewUnknown} onClick={() => void dismissOrganizeProposal(organizeReview.proposal)}>{om.dismiss}</button>
            : <><button onClick={() => setOrganizing(false)}>{m.cancel}</button><button className="is-primary" disabled={operationBusy || reviewUnknown || hasBlankGroupTitle || organizeGroupsTooMany || !arrangement?.ops.length || !!arrangement?.tooLarge || !!arrangement?.insufficientSelection || !!lockedOrganize && !reviewPending} onClick={() => void submitOrganize()}>{m.confirmOrganize}</button></>}</footer>
        </dialog>
        <dialog ref={categoryDialog} className="vis-dialog vis-frame-delete" aria-label={m.setCategory} onCancel={() => setCategoryIds(null)} onClick={event => { if (event.target === event.currentTarget && category === (nodes.find(node => node.nodeId === categoryIds?.[0])?.category ?? '')) setCategoryIds(null) }}>
          <header className="vis-dialog-header"><h2>{m.setCategory}</h2><IconButton label={m.close} onClick={() => setCategoryIds(null)}><CloseIcon /></IconButton></header>
          <div className="vis-dialog-body">
            <label>{m.category}<input aria-label={m.category} maxLength={20} list="vis-categories" value={category} onChange={event => setCategory(event.target.value)} /></label>
            <datalist id="vis-categories">{[m.characters, m.scenes, m.props, m.shots, m.storyboards, m.copywriting, m.other].map(value => <option key={value} value={value} />)}</datalist>
            <p>{m.categoryHint}</p>
            {operationError ? <p role="alert">{describeError(operationError.error, locale)}</p> : null}
          </div>
          <footer className="vis-dialog-footer"><button onClick={() => setCategoryIds(null)}>{m.cancel}</button><button className="is-primary" disabled={operationBusy} onClick={() => {
            if (categoryIds) void applyOperations(categoryIds.map(nodeId => ({ op: 'node.setMeta', nodeId, category: category.trim() || null })), m.setCategory).then(() => setCategoryIds(null)).catch(() => {})
          }}>{m.save}</button></footer>
        </dialog>
        <dialog ref={deleteDialog} className="vis-dialog vis-frame-delete" aria-labelledby="vis-frame-delete-title" onCancel={() => setDeleteIds(null)} onClick={event => { if (event.target === event.currentTarget) setDeleteIds(null) }}>
          <header className="vis-dialog-header"><h2 id="vis-frame-delete-title">{m.deleteFrame}</h2><IconButton label={m.close} onClick={() => setDeleteIds(null)}><CloseIcon /></IconButton></header>
          <div className="vis-dialog-body">
            {deleteIds && nodes.filter(n => n.kind === 'frame' && deleteIds.includes(n.nodeId)).map(n => <p key={n.nodeId}>{m.deleteFrameHint(n.frame?.title ?? m.frame)}</p>)}
            {deleteIds?.some(id => nodes.some(n => n.nodeId === id && n.kind !== 'frame')) ? <p>{m.deleteContents(format.number(nodes.filter(n => n.kind !== 'frame' && deleteIds.includes(n.nodeId)).length))}</p> : null}
          </div>
          <footer className="vis-dialog-footer"><button autoFocus onClick={() => setDeleteIds(null)}>{m.cancel}</button><button onClick={() => { if (deleteIds) actions.onDelete(deleteIds); setDeleteIds(null) }}>{m.deleteFrame}</button></footer>
        </dialog>
        <dialog ref={releaseDialog} className="vis-dialog vis-frame-delete" aria-labelledby="vis-frame-release-title" onCancel={() => setReleaseId(null)} onClick={event => { if (event.target === event.currentTarget && !operationBusy) setReleaseId(null) }}>
          <header className="vis-dialog-header"><h2 id="vis-frame-release-title">{pm.releaseTitle}</h2><IconButton label={m.close} onClick={() => setReleaseId(null)}><CloseIcon /></IconButton></header>
          <div className="vis-dialog-body">
            {releaseId ? <p>{pm.releaseHint(nodeViews.get(releaseId)?.frame?.title || m.frame, format.number(allNodes.filter(node => node.frameId === releaseId).length))}</p> : null}
            {releaseError ? <p role="alert">{describeError(releaseError, locale)}</p> : null}
          </div>
          <footer className="vis-dialog-footer"><button ref={releaseCancel} autoFocus onClick={() => setReleaseId(null)}>{m.cancel}</button><button className="is-primary" disabled={operationBusy || !!releaseError} onClick={() => void releaseFrame()}>{pm.releaseConfirm}</button></footer>
        </dialog>
        {!suspended && previewId && nodes.find(n => n.nodeId === previewId && mediaSlot(n)) ? <NodePreview key={previewId} running={Boolean(decorations?.get(previewId)?.running)} view={nodes.find(n => n.nodeId === previewId)!} origin={previewOrigin.current} onSelect={selectPreview} onClose={closePreview} renderPreviewTags={renderPreviewTags} /> : null}
        {menu ? <div ref={menuRef} role="menu" aria-label={m.contextMenu} className="vis-context-menu" style={{ left: menu.x, top: menu.y }} onContextMenu={e => e.preventDefault()} onKeyDown={event => {
          if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          event.stopPropagation()
          const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
          const index = items.indexOf(document.activeElement as HTMLButtonElement)
          items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length]?.focus()
        }}>
          {menu.ids.length ? <>
            {actions.onApply ? <>
              {menu.ids.some(id => nodes.some(node => node.nodeId === id && node.kind !== 'frame')) ? <button role="menuitem" disabled={operationBusy} onClick={() => menuAction(() => frameSelection(menu.ids))}>{m.frameSelection}<kbd>{MOD}G</kbd></button> : null}
              {menuNode?.kind === 'frame' ? <>
                <button role="menuitem" onClick={() => menuAction(() => editFrameTitle(menuNode.nodeId))}>{m.renameFrame}</button>
                <button role="menuitem" aria-haspopup="menu" aria-expanded={frameColorsOpen} onClick={() => setFrameColorsOpen(!frameColorsOpen)}>{m.frameColor}<ChevronRightIcon /></button>
                {frameColorsOpen ? <div role="menu" aria-label={m.frameColor} className="vis-context-submenu vis-frame-colors">
                  {(Object.keys(FRAME_COLORS) as FrameColor[]).map(color => <button key={color} aria-label={frameColorNames[color]} aria-pressed={(menuNode.frame?.color ?? 'gray') === color} style={{ '--frame-color': FRAME_COLORS[color] } as CSSProperties} onClick={() => menuAction(() => {
                    if (color !== (menuNode.frame?.color ?? 'gray')) void applyOperations([{ op: 'frame.update', nodeId: menuNode.nodeId, color }], m.frameColor).catch(() => {})
                  })}><span aria-hidden="true" />{frameColorNames[color]}</button>)}
                </div> : null}
                {menuFrameHasMembers ? <button role="menuitem" disabled={!menuFrameFit.length || operationBusy} onClick={() => menuAction(() => { void applyOperations(menuFrameFit, m.fitFrame).catch(() => {}) })}>{m.fitFrame}</button> : null}
                {actions.onReleaseFrame ? <button role="menuitem" disabled={operationBusy} onClick={() => { setReleaseError(null); setReleaseId(menuNode.nodeId); setMenu(null) }}>{pm.releaseFrame}</button> : null}
                <hr />
              </> : null}
              <button role="menuitem" onClick={() => { setCategoryIds(menu.ids); setCategory(menuNode?.category ?? ''); setOperationError(null); setMenu(null) }}>{m.setCategoryMenu}</button>
              <button role="menuitem" onClick={() => menuAction(() => { void applyOperations(menu.ids.map(nodeId => ({ op: 'node.setMeta', nodeId, purpose: menuNode?.purpose === 'working' ? 'artifact' : 'working' })), m.setPurpose).catch(() => {}) })}>{menuNode?.purpose === 'working' ? m.markArtifact : m.markWorking}</button>
              {menuNode?.frameId ? <button role="menuitem" onClick={() => menuAction(() => { void applyOperations(leaveFrameOps(menuNode, allNodes), m.leaveFrame).catch(() => {}) })}>{m.leaveFrame}</button> : null}
              {menuNode && (menuNode.kind === 'image' || menuNode.kind === 'video') ? <button role="menuitem" disabled={!fittedHeight || fittedHeight === menuNode.h} onClick={() => menuAction(() => {
                if (fittedHeight) {
                  const growth = growFrames(allNodes.map(node => node.nodeId === menuNode.nodeId ? { ...node, h: fittedHeight } : node))
                  void applyOperations([...growth, { op: 'node.layout', nodeId: menuNode.nodeId, h: fittedHeight }], m.fitMedia).catch(() => {})
                }
              })}>{m.fitMedia}</button> : null}
              <hr />
            </> : null}
            {menuJobs.length && actions.onCancelGeneration ? <button role="menuitem" disabled={menuJobs.every(job => job.cancelRequestedAt !== undefined)} onClick={() => menuAction(() => { for (const job of menuJobs) void actions.onCancelGeneration!(job.jobId).catch(() => {}) })}>{m.cancelGeneration}</button> : null}
            {menuRecheck && !menuJobs.length && actions.onRecheck ? <button role="menuitem" onClick={() => menuAction(() => { void actions.onRecheck!(menuRecheck).catch(() => {}) })}>{m.recheck}</button> : null}
            {menuRetry && !menuJobs.length && actions.onRegenerate ? <button role="menuitem" onClick={() => menuAction(() => { void actions.onRegenerate!(menuRetry).catch(() => {}) })}>{decorations?.get(menuNode!.nodeId)?.problems.length ? m.regenerate : m.anotherVersion}</button> : null}
            {menuNode?.kind === 'script' && actions.onOrganize ? <button role="menuitem" disabled={operationBusy || !menuShotIds.length} onClick={() => menuAction(() => arrangeShots(menuShotIds))}>{pm.arrangeShots}</button> : null}
            {actions.onCreateTimelineFrom && canCreateTimeline(nodes.filter(node => menu.ids.includes(node.nodeId))) ? <button role="menuitem" onClick={() => menuAction(() => createTimelineFrom(menu.ids))}>{tl.create}</button> : null}
            <button role="menuitem" onClick={() => menuAction(() => copy(menu.ids))}>{m.copy}<kbd>{MOD}C</kbd></button>
            <button role="menuitem" disabled={!clipboard.length} onClick={() => menuAction(() => paste(clipboard, menu.at))}>{m.paste}<kbd>{MOD}V</kbd></button>
            <button role="menuitem" onClick={() => menuAction(() => duplicate(menu.ids))}>{m.duplicate}<kbd>{MOD}D</kbd></button>
            <button role="menuitem" onClick={() => menuAction(() => requestDelete(menu.ids))}>{m.delete}<kbd>Delete</kbd></button>
            <hr />
            <button role="menuitem" onClick={() => menuAction(() => actions.onReference?.(menu.ids))}>{m.sendReference}</button>
            <button role="menuitem" aria-haspopup="menu" aria-expanded={submenu} onClick={() => setSubmenu(!submenu)}>{m.generateReferenceMenu}<ChevronRightIcon /></button>
            {submenu ? <div role="menu" aria-label={m.generateReference} className="vis-context-submenu">
              <button role="menuitem" onClick={() => menuAction(() => referenceGenerate('image'))}>{m.generateImage}</button>
              <button role="menuitem" onClick={() => menuAction(() => referenceGenerate('audio'))}>{m.generateAudio}</button>
              <button role="menuitem" onClick={() => menuAction(() => referenceGenerate('video'))}>{m.generateVideo}</button>
            </div> : null}
            <button role="menuitem" onClick={() => menuAction(() => actions.onDownload(nodes.filter(n => menu.ids.includes(n.nodeId))))}>{m.download}</button>
          </> : <>
            <button role="menuitem" disabled={!actions.onImportWriting} onClick={() => menuAction(() => actions.onImportWriting?.(menu.at))}>{m.importWriting}</button>
            <button role="menuitem" onClick={() => menuAction(() => actions.onCreateText(menu.at))}>{m.newText}</button>
            <button role="menuitem" disabled={!actions.onCreateScript} onClick={() => menuAction(() => { void actions.onCreateScript?.(menu.at).then(id => selectCreated([id])).catch(error => setOperationError({ error })) })}>{sm.createScript}</button>
            <button role="menuitem" disabled={!actions.onCreatePreviz} onClick={() => menuAction(() => { void actions.onCreatePreviz?.(menu.at).then(id => selectCreated([id])).catch(error => setOperationError({ error })) })}>{pv.create}</button>
            <button role="menuitem" disabled={!actions.onCreateScene} onClick={() => menuAction(() => { void actions.onCreateScene?.(menu.at).then(id => selectCreated([id])).catch(error => setOperationError({ error })) })}>{sc.create}</button>
            <button role="menuitem" disabled={!actions.onCreateTimeline} onClick={() => menuAction(() => { void actions.onCreateTimeline?.(menu.at).then(id => selectCreated([id])).catch(error => setOperationError({ error })) })}>{tl.timeline}</button>
            <button role="menuitem" onClick={() => menuAction(() => actions.onCreateGenNode('image', menu.at))}>{m.generateImage}</button>
            <button role="menuitem" onClick={() => menuAction(() => actions.onCreateGenNode('audio', menu.at))}>{m.generateAudio}</button>
            <button role="menuitem" onClick={() => menuAction(() => actions.onCreateGenNode('video', menu.at))}>{m.generateVideo}</button>
            {actions.mediaUpload !== false ? <button role="menuitem" onClick={() => menuAction(() => { uploadAt.current = menu.at; upload.current?.click() })}>{m.uploadMenu}</button> : null}
            <hr />
            <button role="menuitem" disabled={!clipboard.length} onClick={() => menuAction(() => paste(clipboard, menu.at))}>{m.paste}<kbd>{MOD}V</kbd></button>
          </>}
        </div> : null}
        <input ref={upload} className="vis-upload-input" type="file" accept="image/*,video/*,audio/*" multiple aria-label={m.uploadMedia} onChange={event => {
          const files = [...(event.target.files ?? [])]
          if (files.length) {
            const center = uploadAt.current ?? viewportCenter()
            uploadAt.current = null
            actions.onDropFiles(files, { x: Math.round(center.x), y: Math.round(center.y) })
          }
          event.target.value = ''
        }} />
      </div>
      </NodeStateContext.Provider>
      </CanvasDetailProvider>
    </Ctx.Provider>
  )
})

/** The zoom percentage subscribes on its own, so zoom ticks re-render this button instead of the whole canvas. */
export const ZoomValue = memo(function ZoomValue({ label, title, onReset }: { label: string; title: string; onReset(): void }) {
  const format = useFormat()
  const zoom = useStore(zoomSelector)
  return <button className="vis-zoom-value" aria-label={label} title={title} onClick={onReset}>{format.number(Math.round(zoom * 100))}%</button>
})

const SIDES = [Position.Top, Position.Right, Position.Bottom, Position.Left]

/**
 * Relation edges attach to these hidden anchors, which never take pointer input or start connections. React Flow
 * measures any `.source` / `.target` element carrying its handle attributes, so this markup (what <Handle> renders
 * for an idle, non-connectable handle) keeps every edge anchor, while dropping the two store subscriptions each
 * <Handle> holds: 16 selector runs per card on every pan, zoom and drag frame.
 */
const RelationHandles = memo(function RelationHandles({ nodeId }: { nodeId: string }) {
  // rfId is fixed for the lifetime of a flow, so reading it once needs no subscription.
  const rfId = useStoreApi().getState().rfId
  return <>{SIDES.flatMap(side => (['source', 'target'] as const).map(type => {
    const handleId = `${type === 'source' ? 'out' : 'in'}-${side}`
    return <div key={handleId} data-handleid={handleId} data-nodeid={nodeId} data-handlepos={side} data-id={`${rfId}-${nodeId}-${handleId}-${type}`}
      className={`react-flow__handle react-flow__handle-${side} nodrag nopan vis-source-handle ${type} connectablestart connectableend`} />
  }))}</>
})

const NodeFrame = memo(function NodeFrame({ id, data, selected, children, versionBadge, reviewing }: { id: string; data: VisNodeData; selected: boolean; children: ReactNode; versionBadge?: ReactNode; reviewing?: boolean }) {
  const m = useMessages(messages)
  const tm = useMessages(toolbarMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const actions = useCanvasActions()
  const { onResize, onDismissJobs, onDismissMediaTask, singleSelected, extend, extending, ordinal, assetUrl } = useCanvasSelector(state => ({
    onResize: state.onResize, onDismissJobs: state.onDismissJobs, onDismissMediaTask: state.onDismissMediaTask,
    singleSelected: state.selectedId === id, extend: state.extend, extending: state.selectedId === id && Boolean(state.extendingId),
    ordinal: state.titleNumbers.get(id) ?? 1, assetUrl: state.assetUrl,
  }), [id])
  const { view, deco } = data
  const hasPrompt = view.slots.some(s => s.slotKey === 'prompt')
  const problems = deco?.problems ?? []
  const activeJobs = deco?.activeJobs ?? []
  const [jobBusy, setJobBusy] = useState(false)
  const runJob = (work: () => Promise<unknown>) => {
    setJobBusy(true)
    void work().catch(() => {}).finally(() => setJobBusy(false))
  }
  const queued = activeJobs.length > 0 && activeJobs.every(job => job.status === 'queued')
  const concurrencyLimited = queued && activeJobs.some(job => job.queueReason === 'concurrency_limit')
  const cancelling = activeJobs.length > 0 && activeJobs.every(job => job.cancelRequestedAt !== undefined)
  const mainAsset = assetOf(view.slots.find(slot => slot.slotKey === 'main'))
  const mediaTask = deco?.mediaTask
  const processing = mediaTask?.status === 'queued' || mediaTask?.status === 'running'
  const { label: trackHandle } = useZoomTrackers()
  return (
    <>
      <RelationHandles nodeId={id} />
      <NodeResizer
        isVisible={selected}
        minWidth={MIN_SIZE}
        minHeight={view.slots.some(s => s.slotKey === 'prompt') ? 120 : MIN_SIZE}
        color="var(--vis-accent)"
        onResizeEnd={(_, p) => onResize(id, { x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.width), h: Math.round(p.height) })}
      />
      <NodeLabel view={view} ordinal={ordinal} src={mainAsset ? assetUrl(mainAsset.assetVersionId) : undefined} onApply={actions.onApply}>
        {deco?.running ? <span className="vis-node-badge is-running" title={concurrencyLimited ? m.concurrencyHint : undefined}>{cancelling ? m.cancelling : concurrencyLimited ? m.concurrencyQueued : queued ? m.queued : m.generating}{deco.running > 1 ? m.generationCount(format.number(deco.running)) : ''}</span> : null}
        {versionBadge}
      </NodeLabel>
      <div className={`vis-node vis-node-${view.kind}${selected ? ' is-selected' : ''}${reviewing ? ' is-viewing-version' : ''}${deco?.running ? ' is-generating' : ''}${problems.length ? problems.every(p => p.muted) ? ' has-notice' : ' has-problem' : ''}`}>
        {activeJobs.length && actions.onCancelGeneration ? <button
          className="vis-node-cancel nodrag nopan" aria-label={m.cancelGeneration} title={m.cancelGeneration}
          disabled={jobBusy || cancelling}
          onPointerDown={event => event.stopPropagation()}
          onKeyDown={event => event.stopPropagation()}
          onClick={() => runJob(() => Promise.all(activeJobs.map(job => actions.onCancelGeneration!(job.jobId))))}
        ><Icon kind="close" size={16} /></button> : null}
        <div className={`vis-node-body${view.format === 'code' ? ' vis-code-body' : ''}`}>{children}</div>
        {processing ? <div className="vis-node-media-progress" role="status">
          <span>{mediaTask.status === 'queued' ? tm.queued : tm.processing}</span>
          <progress aria-label={tm.processing} max={1} value={mediaTask.progress} />
          {mediaTask.progress !== undefined ? <span>{format.number(Math.round(mediaTask.progress * 100))}%</span> : null}
        </div> : null}
        {mediaTask?.status === 'failed' ? <div className="vis-node-media-failure nodrag nopan" role="alert" onPointerDown={event => event.stopPropagation()}>
          <span>{describeError(mediaTask.error ?? { message: tm.processFailed }, locale)}</span>
          {onDismissMediaTask ? <button aria-label={tm.dismiss} onClick={() => onDismissMediaTask(mediaTask.taskId)}><Icon kind="close" size={14} /></button> : null}
        </div> : null}
        {problems.length
          ? (
            <div className="vis-node-problem nodrag" title={problems.map(p => describeError(p, locale)).join('\n')}>
              <span>{describeError(problems[0]!, locale)}{problems.length > 1 ? m.moreProblems(format.number(problems.length - 1)) : ''}</span>
              {problems[0]!.recheckable && actions.onRecheck ? <button disabled={jobBusy || Boolean(deco?.running)} title={m.recheckHint} onClick={() => runJob(() => actions.onRecheck!(problems[0]!.jobId))}>{m.recheck}</button> : null}
              {actions.onRegenerate ? <button disabled={jobBusy || Boolean(deco?.running)} onClick={() => runJob(() => actions.onRegenerate!(problems[0]!.jobId))}>{m.regenerate}</button> : null}
              {onDismissJobs ? <button onClick={() => onDismissJobs(problems.map(p => p.jobId))}>{m.close}</button> : null}
            </div>
          )
          : null}
        {/* A new key remounts it so the animation plays once */}
        {deco?.deliveredSeq !== undefined ? <div key={deco.deliveredSeq} className="vis-node-flash" /> : null}
      </div>
      {singleSelected ? <>
        {hasPrompt ? <button
          ref={trackHandle}
          className="vis-node-extend vis-node-extend-left nodrag nopan"
          aria-label={m.addTextInput} title={m.addTextInput}
          disabled={extending}
          onPointerDown={event => event.stopPropagation()}
          onKeyDown={event => event.stopPropagation()}
          onClick={() => extend(view, 'text')}
        ><Icon kind="plus" /></button> : null}
        <ExtendControl nodeId={id} disabled={extending} track={trackHandle} onExtend={kind => extend(view, kind)} />
      </> : null}
    </>
  )
})

/**
 * The + beside a card and its menu. The menu renders in the toolbar layer, because inside its own card the next card in the document
 * would paint over it. That puts it elsewhere in the Tab order, so focus moves into it and back to the + by hand.
 */
function ExtendControl({ nodeId, disabled, track, onExtend }: { nodeId: string; disabled: boolean; track: ZoomScaleRef; onExtend(kind: MediaKind): void }) {
  const m = useMessages(messages)
  const zoom = useStore(zoomSelector)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const items = () => [...menu.current?.querySelectorAll('button') ?? []]
  const close = () => { trigger.current?.focus({ preventScroll: true }); setOpen(false) }
  useEffect(() => {
    if (!open) return
    items()[0]?.focus({ preventScroll: true })
    const outside = (event: Event) => {
      if (event.target instanceof Element && !menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) setOpen(false)
    }
    // Capture: the canvas and the dock keep some of these events to themselves
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('focusin', outside, true)
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('focusin', outside, true) }
  }, [open])
  const onKeyDown = (event: ReactKeyboardEvent) => {
    event.stopPropagation()
    if (!open) return
    if (event.key === 'Escape') { event.preventDefault(); close(); return }
    const buttons = items()
    const index = buttons.indexOf(event.target as HTMLButtonElement)
    if (event.key === 'Tab') {
      if (event.shiftKey ? index > 0 : index >= 0 && index < buttons.length - 1) return
      if (index < 0 && !event.shiftKey) { event.preventDefault(); buttons[0]?.focus({ preventScroll: true }); return }
      // Past either end the menu closes: back to the +, or on from it to whatever follows
      if (event.shiftKey && index === 0) event.preventDefault()
      close()
      return
    }
    const next = index < 0 ? undefined : toolbarFocusIndex(event.key, index, buttons.length)
    if (next !== undefined) { event.preventDefault(); buttons[next]?.focus({ preventScroll: true }) }
  }
  const choose = (kind: MediaKind) => { close(); onExtend(kind) }
  return <div ref={track} className="vis-node-extension nodrag nopan" onPointerDown={event => event.stopPropagation()} onKeyDown={onKeyDown}>
    <button ref={trigger} className="vis-node-extend" aria-label={m.extendNode} title={m.extendNode} aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}><Icon kind="plus" /></button>
    {/* Past the handle: 16px off the card and 22px wide, which scale with the canvas only below 100% */}
    {open ? <FloatingNodeToolbar nodeId={nodeId} isVisible position={Position.Right} offset={38 * Math.min(1, zoom) + 8} beside={trigger}>
      <div ref={menu} role="group" aria-label={m.extendNode} tabIndex={-1} className="vis-node-extend-menu nodrag nopan">
        <button aria-label={m.extendImage} onClick={() => choose('image')}><Icon kind="image" />{m.generateImage}</button>
        <button aria-label={m.extendAudio} onClick={() => choose('audio')}><Icon kind="audio" />{m.generateAudio}</button>
        <button aria-label={m.extendVideo} onClick={() => choose('video')}><Icon kind="video" />{m.generateVideo}</button>
      </div>
    </FloatingNodeToolbar> : null}
  </div>
}

function Empty({ kind }: { kind: 'image' | 'video' | 'audio' }) {
  return <div className="vis-node-empty"><Icon kind={kind} /><span className="vis-empty-plus">+</span></div>
}

function assetOf(slot: SlotView | undefined) {
  return slot?.content.type === 'asset' ? slot.content : null
}

function useTextDraft(slot: SlotView | undefined, missingPromptNodeId?: string) {
  const actions = useCanvasActions()
  const body = slot?.content.type === 'text' ? slot.content.body : ''
  // Capture the revision when editing starts; blur and the generate button share the same submission. The draft, a save in
  // flight and its outcome live above the card (node-state.ts): a card that leaves the viewport mid-save finds the result,
  // a conflict included, when it is back. Keyed by the slot's role, not its id, because a first prompt save creates the slot.
  const draftName = `draft:${slot?.slotKey ?? 'prompt'}`
  const [draft, setDraft, restored] = useNodeState<SlotDraft | null>(draftName, null)
  const committing = useNodeRef<Promise<boolean> | null>(`${draftName}:committing`, () => null)
  // A saved draft stays on screen until the slot event with the new revision arrives; the RPC can answer first,
  // and clearing the draft then would briefly show the old body
  const saved = useNodeRef<SlotDraft | null>(`${draftName}:saved`, () => null)
  const [saving, setSaving] = useNodeState(`${draftName}:saving`, false)
  const revision = slot?.revision
  const latest = useNodeRef(`${draftName}:latest`, () => ({ revision, body }))
  // Only the asynchronous commit result reads this; discarded renders must not replace it.
  useLayoutEffect(() => { latest.current = { revision, body } }, [revision, body])
  useEffect(() => {
    const done = saved.current
    if (!done || revision === undefined || (revision <= done.baseRevision && body !== done.text)) return
    saved.current = null
    // Typing that continued from the saved text builds on the user's own write, so it moves to the new revision
    setDraft(current => current === done ? null : current && current.baseRevision === done.baseRevision ? { ...current, baseRevision: revision } : current)
  }, [revision, body])

  // RFC 0053: a rejected save keeps the draft on screen until the author overwrites with it or discards it.
  const [conflicted, setConflicted] = useNodeState(`${draftName}:conflict`, false)
  const conflict = conflicted && draft !== null
  useEffect(() => { if (!draft) setConflicted(false) }, [draft])

  const write = (next: SlotDraft): Promise<boolean> => {
    setSaving(true)
    const request = slot ? actions.onTextCommit(slot.slotId, next.text, next.baseRevision)
      : actions.onApply!([{ op: 'node.setPrompt', nodeId: missingPromptNodeId!, body: next.text, expectedRevision: next.baseRevision }]).then(() => 'ok' as const)
    committing.current = request
      .then(result => {
        if (result === 'conflict') { setConflicted(true); return false }
        if ((latest.current.revision ?? 0) <= next.baseRevision && latest.current.body !== next.text) saved.current = next
        else setDraft(current => current === next ? null : current)
        return true
      })
      .catch(error => {
        if ((error as { code?: unknown } | null)?.code === 'revision_conflict') setConflicted(true)
        return false
      })
      .finally(() => {
        committing.current = null
        setSaving(false)
      })
    return committing.current
  }

  const commit = (): Promise<boolean> => {
    if (committing.current) return committing.current
    // Blur and deselection must not retry a known conflict; the author decides through the notice.
    if (conflict) return Promise.resolve(false)
    if (!draft || (!slot && (!missingPromptNodeId || !actions.onApply))) return Promise.resolve(true)
    if (draft.text === body && draft.baseRevision === (slot?.revision ?? 0)) {
      setDraft(null)
      return Promise.resolve(true)
    }
    return write(draft)
  }

  const keepMine = () => {
    if (!draft || committing.current) return
    // Until the newer revision arrives, overwriting would only send the same stale revision again.
    if ((latest.current.revision ?? 0) <= draft.baseRevision) return
    const next = { text: draft.text, baseRevision: latest.current.revision ?? 0 }
    setConflicted(false)
    setDraft(next)
    if (slot) actions.onConflictResolved?.(slot.slotId)
    void write(next)
  }
  const discard = () => {
    setConflicted(false)
    setDraft(null)
    if (slot) actions.onConflictResolved?.(slot.slotId)
  }
  // Escape and other casual exits must not drop a draft that is waiting on the author's conflict choice.
  const reset = () => { if (!conflict) setDraft(null) }

  return { body, draft, setDraft, commit, saving, reset, restored, conflict: conflict ? { latest: body, writer: actions.describeWriter?.(slot?.writer) } : null, keepMine, discard }
}

function TextDraftConflict({ draft }: { draft: ReturnType<typeof useTextDraft> }) {
  return draft.conflict ? <DraftConflictNotice writer={draft.conflict.writer} latest={draft.conflict.latest} onKeepMine={draft.keepMine} onDiscard={draft.discard} /> : null
}

const TextNode = memo(function TextNode({ id, data, selected }: NodeProps<VisNode>) {
  const m = useMessages(messages)
  const slot = data.view.slots.find(s => s.slotKey === 'main')
  const text = useTextDraft(slot)
  const { body, draft, setDraft, commit, saving } = text
  const actions = useCanvasActions()
  const trackZoom = useContext(ZoomScaleContext)
  const code = data.view.format === 'code'
  const f = useFormat()
  const long = !code && body.length >= WRITING_LIMITS.longText
  const words = useMemo(() => code ? 0 : writingWordCount(body), [body, code])
  const opening = useMemo(() => markdownOpening(body), [body])
  const source = data.view.source

  return (
    <NodeFrame id={id} data={data} selected={selected}>
      <div className="vis-text-card-content">
        {source ? <SourceCopyStrip id={id} revision={source.revision} status={data.deco?.sourceCopy} /> : null}
        {/* The bar is where people grab the card, so only its button opts out of dragging. */}
        {!code && actions.onOpenWriting ? <div className="vis-writing-card-bar"><span>{m.writingWords(f.number(words))}{data.deco?.writingEdits ? ` · ${m.writingReviewCount(f.number(data.deco.writingEdits))}` : ''}</span><button className="nodrag nopan" onClick={() => actions.onOpenWriting?.(id)}>{m.openWriting}</button></div> : null}
        {code ? <CodeRender nodeId={id} revision={slot?.revision ?? 0} edited={Boolean(draft && draft.text !== body)} actions={actions} commit={commit} /> : null}
        <TextDraftConflict draft={text} />
        {draft
          ? (
            <textarea
              aria-label={m.textContent}
              className={`vis-node-text-edit nodrag nowheel nopan${code ? ' vis-code-text' : ''}`}
              autoFocus={!text.restored}
              readOnly={saving}
              value={draft.text}
              onChange={e => setDraft({ ...draft, text: e.target.value })}
              onBlur={() => void commit()}
              onKeyDown={e => {
                e.stopPropagation()
                // Escape and Enter confirm or cancel an IME candidate; they must not discard or commit the card.
                if (e.nativeEvent.isComposing || e.keyCode === 229) return
                if (e.key === 'Escape') text.reset()
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void commit()
                }
              }}
            />
          )
          : (
            <div
              ref={trackZoom}
              className={`vis-node-text-body${code ? ' vis-code-text' : ' vis-node-markdown'}`}
              onWheelCapture={event => nodeWheel(event, selected)}
              onDoubleClick={e => {
                if (!slot) return
                e.stopPropagation()
                if (source) { actions.onOpenWriting?.(id); return }
                if (long && actions.onOpenWriting) actions.onOpenWriting(id)
                else setDraft({ text: body, baseRevision: slot.revision })
              }}
            >
              {body ? code ? body : <TextDisplay body={long ? opening : body} title={data.view.title} /> : <span className="vis-node-placeholder">{m.editHint}</span>}
            </div>
          )}
      </div>
    </NodeFrame>
  )
})

function SourceCopyStrip({ id, revision, status }: { id: string; revision: number; status: NodeDecoration['sourceCopy'] }) {
  const m = useMessages(messages)
  const f = useFormat()
  const actions = useCanvasActions()
  const act = actions.onSourceCopy
  const note = !status ? null
    : status.state === 'newer' && status.latestRevision !== null ? m.sourceNewer(f.number(revision), f.number(status.latestRevision))
    : status.state === 'not_attached' ? m.sourceNotAttached
    : status.state === 'work_unavailable' ? m.sourceUnavailable
    : status.state === 'chapter_deleted' ? m.sourceChapterDeleted
    : null
  const button = (action: 'compare' | 'attach' | 'openWork', label: string) => act ? <button className="nodrag nopan" onClick={() => act(id, action)}>{label}</button> : null
  return (
    <div className={`vis-source-copy-strip${status?.state === 'newer' ? ' is-newer' : ''}`}>
      <span>{m.sourceCopy(f.number(revision))}{note ? <strong>{note}</strong> : null}</span>
      {status?.state === 'newer' ? button('compare', m.sourceCompare) : null}
      {status?.state === 'not_attached' ? button('attach', m.sourceAttach) : null}
      {status && (status.state === 'current' || status.state === 'newer') ? button('openWork', m.sourceOpenWork) : null}
    </div>
  )
}

function PromptEditor({ view, slot, source, operation }: { view: NodeView; slot: SlotView | undefined; source: SlotVersionView['source']; operation?: { operation: GenerationOperation; onClose(settled?: GenerationOperation): void } | undefined }) {
  const { actions, nodes, assetUrl, posterUrl, visible, picking, setPickingId } = useCanvasSelector(state => ({
    actions: state.actions, nodes: state.selectedId === view.nodeId ? state.allNodes : EMPTY_NODES, assetUrl: state.assetUrl, posterUrl: state.posterUrl,
    visible: state.selectedId === view.nodeId, picking: state.pickingId === view.nodeId, setPickingId: state.setPickingId,
  }), [view.nodeId])
  const { nodeId } = view
  const generation = useGenerationChoice(view, actions.onSetGeneration)
  const text = useTextDraft(slot, isOperationSource(source) ? nodeId : undefined)
  const { body, draft, setDraft, commit, saving } = text
  useEffect(() => {
    // Deselecting can unmount the overlay without a browser blur event.
    if (!visible) void commit()
  }, [visible])
  // Hidden React Flow toolbars still subscribe to every viewport update and scan the node list.
  if (!visible) return null
  return <NodeToolbar nodeId={nodeId} isVisible={visible} position={Position.Bottom} offset={16}>
    <PromptPanel view={view} nodes={nodes} text={draft?.text ?? body} saving={saving} generation={generation} actions={actions} assetUrl={assetUrl} posterUrl={posterUrl} source={source} operation={operation} editingDraft={draft !== null} expectedPromptRevision={draft?.baseRevision ?? slot?.revision ?? 0}
      picking={picking} onPick={() => setPickingId(picking ? null : nodeId)}
      onChange={text => setDraft({ text, baseRevision: draft?.baseRevision ?? slot?.revision ?? 0 })}
      onCommit={commit} onReset={text.reset} onRestored={() => setDraft(null)} conflict={<TextDraftConflict draft={text} />} />
  </NodeToolbar>
}

const PrevizNode = memo(function PrevizNode({ id, data, selected }: NodeProps<VisNode>) {
  const { actions, thumbnailUrl, assetUrl, posterUrl, nodes, allNodes, selectedPanel, selectPanel } = useCanvasSelector(state => ({ actions: state.actions, allNodes: state.allNodes, thumbnailUrl: state.thumbnailUrl, assetUrl: state.assetUrl, posterUrl: state.posterUrl,
    nodes: state.nodes, selectedPanel: state.selectedPanel?.nodeId === id ? state.selectedPanel.panelId : null, selectPanel: state.selectPanel }), [id])
  const content = data.view.slots.find(slot => slot.slotKey === 'main')?.content
  return <NodeFrame id={id} data={data} selected={selected}>
    {content?.type === 'previz' ? <PrevizNodeContent node={data.view} doc={content.doc} actions={actions} thumbnailUrl={thumbnailUrl} assetUrl={assetUrl} posterUrl={posterUrl} nodes={nodes} references={allNodes} selected={selected} panelId={selectedPanel} onSelect={panelId => selectPanel(id, panelId)} /> : <Icon kind="previz" />}
  </NodeFrame>
})

const TimelineNode = memo(function TimelineNode({ id, data, selected }: NodeProps<VisNode>) {
  const slot = data.view.slots.find(slot => slot.slotKey === 'main')
  const history = useCanvasHistory(id, slot?.slotId ?? '')
  const { allNodes, nodes, actions, assetUrl, posterUrl, thumbnailUrl, singleSelected } = useCanvasSelector(state => ({
    allNodes: state.allNodes, nodes: state.nodes, actions: state.actions,
    assetUrl: state.assetUrl, posterUrl: state.posterUrl, thumbnailUrl: state.thumbnailUrl, singleSelected: state.selectedId === id,
  }), [id])
  const task = data.deco?.mediaTask
  return <NodeFrame id={id} data={data} selected={selected}>
    {slot?.content.type === 'timeline' ? <TimelineNodeContent view={data.view} slot={slot} doc={slot.content.doc} nodes={allNodes} layoutNodes={nodes} actions={actions} assetUrl={assetUrl} posterUrl={posterUrl} thumbnailUrl={thumbnailUrl} selected={singleSelected} playerSelected={selected} processing={task?.status === 'queued' || task?.status === 'running'} history={history} /> : <Icon kind="timeline" />}
  </NodeFrame>
})

const ScriptNode = memo(function ScriptNode({ id, data, selected }: NodeProps<VisNode>) {
  const { nodes, actions, assetUrl, posterUrl, singleSelected, pickingId, suspended, selectNode, selectPanel } = useCanvasSelector(state => ({
    nodes: state.allNodes, actions: state.actions, assetUrl: state.assetUrl, posterUrl: state.posterUrl, singleSelected: state.selectedId === id,
    pickingId: state.pickingId, suspended: state.suspended, selectNode: state.selectNode, selectPanel: state.selectPanel,
  }), [id])
  const flow = useReactFlow()
  const slot = data.view.slots.find(slot => slot.slotKey === 'main')
  const prompt = data.view.slots.find(slot => slot.slotKey === 'prompt')
  if (slot?.content.type !== 'script') return <NodeFrame id={id} data={data} selected={selected}><Icon kind="script" /></NodeFrame>
  return <NodeFrame id={id} data={data} selected={selected}>
    <ScriptNodeContent view={data.view} slot={slot} doc={slot.content.doc} deco={data.deco} nodes={nodes} actions={actions}
      selected={singleSelected} suspended={suspended || Boolean(pickingId)} onPanelFocus={(nodeId, panelId) => selectPanel(nodeId, panelId)} assetUrl={assetUrl} posterUrl={posterUrl} onFocus={nodeId => {
        selectNode(nodeId)
        const target = nodes.find(node => node.nodeId === nodeId)
        if (target) void flow.setCenter(target.x + target.w / 2, target.y + target.h / 2, { zoom: flow.getZoom(), duration: 0 })
        requestAnimationFrame(() => document.querySelectorAll<HTMLElement>('.react-flow__node').forEach(node => { if (node.getAttribute('data-id') === nodeId) node.focus() }))
      }}>
      {(parts, expanded) => prompt ? <ScriptPromptEditor view={data.view} slot={prompt} parts={parts} expanded={expanded} /> : null}
    </ScriptNodeContent>
  </NodeFrame>
})

function ScriptPromptEditor({ view, slot, parts, expanded }: { view: NodeView; slot: SlotView; parts: ScriptPartProps; expanded: boolean }) {
  const m = useMessages(scriptMessages)
  const { actions, nodes, assetUrl, posterUrl, visible, picking, setPickingId } = useCanvasSelector(state => ({
    actions: state.actions, nodes: state.selectedId === view.nodeId ? state.allNodes : EMPTY_NODES, assetUrl: state.assetUrl, posterUrl: state.posterUrl,
    visible: state.selectedId === view.nodeId, picking: state.pickingId === view.nodeId, setPickingId: state.setPickingId,
  }), [view.nodeId])
  const text = useTextDraft(slot)
  const { body, draft, setDraft, commit, saving } = text
  const input = useRef<PromptRefInputHandle>(null)
  const upload = useRef<HTMLInputElement>(null)
  const replay = useRef(false)
  const [uploading, setUploading] = useState(false)
  const references = useMemo(() => numberedReferences(view.inputs ?? [], nodes), [view.inputs, nodes])
  const shown = visible && !expanded
  useEffect(() => { if (!shown) void commit() }, [shown])
  const panel = useRef<HTMLElement>(null)
  usePromptPanelBounds(panel, shown)
  if (!shown) return null
  return <NodeToolbar nodeId={view.nodeId} isVisible={visible} position={Position.Bottom} offset={16}>
    <section ref={panel} className="vis-script-input-panel vis-prompt-panel is-inline nodrag nopan nowheel" aria-label={m.promptInput} style={{ '--vis-prompt-width': `${view.w}px` } as CSSProperties}
      onPointerDown={event => event.stopPropagation()} onKeyDown={event => {
        if (!((event.metaKey || event.ctrlKey) && ['z', 'y'].includes(event.key.toLowerCase()))) event.stopPropagation()
      }}>
      <div className="vis-prompt-sources">
        <button aria-label={m.addReference} aria-pressed={picking} onClick={() => setPickingId(picking ? null : view.nodeId)}><Icon kind="plus" size={14} />{m.addReference}</button>
        <button aria-label={m.uploadReference} disabled={!actions.onUploadReference || uploading} onClick={() => upload.current?.click()}><Icon kind="upload" size={14} />{m.uploadReference}</button>
        <input ref={upload} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ''
          if (!files.length || !actions.onUploadReference) return
          setUploading(true)
          void actions.onUploadReference(view.nodeId, files).catch(() => {}).finally(() => setUploading(false))
        }} />
      </div>
      {references.length ? <ReferenceStrip references={references} assetUrl={assetUrl} posterUrl={posterUrl} onInsert={id => input.current?.insert(id)}
        onRemove={id => void actions.onSetInputs(view.nodeId, (view.inputs ?? []).filter(input => input !== id)).catch(() => {})} /> : null}
      <PromptRefInput ref={input} value={draft?.text ?? body} references={references} canvas={{ nodeId: view.nodeId, nodes, allKinds: true, attach: nodeId => actions.onSetInputs(view.nodeId, [...new Set([...(view.inputs ?? []), nodeId])]) }} assetUrl={assetUrl} posterUrl={posterUrl} placeholder={m.promptInput} readOnly={saving}
        onChange={text => setDraft({ text, baseRevision: draft?.baseRevision ?? slot.revision })} onCommit={() => void commit()} onReset={text.reset} onComposing={() => {}} />
      <TextDraftConflict draft={text} />
      <div className="vis-prompt-actions" onClickCapture={event => {
        const target = event.target instanceof Element ? event.target.closest('button') : null
        if (!target || !draft || replay.current) return
        // Agent requests read the prompt slot: commit the focused draft before replaying the user's button click.
        event.preventDefault()
        event.stopPropagation()
        void commit().then(ok => {
          if (!ok || !target.isConnected) return
          replay.current = true
          target.click()
          replay.current = false
        })
      }}><ScriptAgentBar {...parts} {...{ requestText: draft?.text ?? body }} tasks={['breakdown', 'custom']} /></div>
    </section>
  </NodeToolbar>
}

const MediaNode = memo(function MediaNode({ id, data, selected }: NodeProps<VisNode>) {
  const { locale } = useLocale()
  const versions = useCanvasHistory(id, data.view.slots.find(slot => slot.slotKey === 'main')!.slotId)
  const { assetUrl, posterUrl, thumbnailUrl, actions, singleSelected, nodes, selectNode, generationOperations, suspended, hidden } = useCanvasSelector(state => ({
    assetUrl: state.assetUrl, posterUrl: state.posterUrl, thumbnailUrl: state.thumbnailUrl, suspended: state.suspended, hidden: state.hidden,
    actions: state.actions, singleSelected: state.selectedId === id, nodes: state.selectedId === id ? state.nodes : EMPTY_NODES, selectNode: state.selectNode,
    generationOperations: state.selectedId === id ? state.generationOperations : undefined,
  }), [id])
  const history = useNodeVersions({ view: data.view, history: versions, actions, selected: singleSelected, nodes, selectNode, assetUrl, posterUrl, thumbnailUrl, running: Boolean(data.deco?.running) })
  const asset = history.content.type === 'asset' ? history.content : null
  const main = data.view.slots.find(s => s.slotKey === 'main')
  const prompt = data.view.slots.find(s => s.slotKey === 'prompt')
  // Provenance identifies whether an unseeded node needs legacy Restore or can start a fresh generate draft.
  const versionSource = versions?.find(version => version.source?.jobId === history.source?.jobId && version.content.type === 'asset' && asset?.assetVersionId === version.content.assetVersionId)?.source
  const [exporting, setExporting] = useState(false)
  const forgetState = useForgetNodeState()
  // An open local operation panel (trim, split, ...) and its settings outlive the card leaving the viewport. A panel
  // belongs to the selection and the media revision it was opened on; closing it forgets its settings.
  const [opened, setOpened, , readOpened] = useNodeState<(ToolbarEntry & { operation: LocalOperation; revision: number | undefined }) | null>(LOCAL_OPERATION_STATE, null)
  const [, , , readEdits] = useNodeState(LOCAL_OPERATION_EDITS, 0)
  const active = opened && singleSelected && opened.revision === main?.revision ? opened : null
  const closeLocal = useCallback(() => {
    setOpened(null)
    forgetState(LOCAL_OPERATION_STATE)
  }, [setOpened, forgetState])
  // An open generation operation, with the prompt and model chosen in it, outlives the card leaving the viewport too;
  // closing the panel forgets all of it. A submission that settles names its operation, and closes the panel only while
  // that operation is still the open one.
  const [operation, setOperation, , readOperation] = useNodeState<GenerationOperation | null>(OPERATION_STATE, null)
  const closeOperation = useCallback((settled?: GenerationOperation) => {
    if (settled !== undefined && readOperation() !== settled) return
    setOperation(null)
    forgetState(OPERATION_STATE)
  }, [setOperation, forgetState, readOperation])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const task = data.deco?.mediaTask
  const processing = task?.status === 'queued' || task?.status === 'running'
  const kind = data.view.kind === 'audio' ? 'audio' : data.view.kind === 'video' ? 'video' : 'image'
  const Panel = active ? OPERATION_PANELS[active.operation] : undefined
  useEffect(() => { if (opened && !active) closeLocal() }, [opened, active, closeLocal])
  useEffect(() => { setError(null) }, [singleSelected, main?.revision])
  useEffect(() => { if (!singleSelected) closeOperation() }, [singleSelected, closeOperation])
  useEffect(() => {
    // Behind the board the panel keeps its settings, and Escape belongs to what is on screen
    if (!active || busy || suspended || hidden) return
    const key = (event: KeyboardEvent) => {
      // Capture runs before the top layer can consume Escape and return focus to its trigger.
      if (event.key !== 'Escape' || document.querySelector(':popover-open')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      closeLocal()
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [active, busy, suspended, hidden, closeLocal])
  const submit = async (operation: LocalOperation, params: Record<string, unknown>) => {
    if (!main || !actions.onMediaProcess) return
    const session = readOpened()
    const edits = readEdits()
    setBusy(true)
    setError(null)
    try {
      const result = await actions.onMediaProcess({ operation, nodeId: id, slotId: main.slotId, expectedRevision: main.revision, params })
      if (result.status === 'failed') throw result.error
      // A panel the author closed, replaced or edited while this ran (the card may have left the viewport and come back)
      // is not this result's to close.
      if (result.status === 'succeeded' && readOpened() === session && readEdits() === edits) closeLocal()
    } finally { setBusy(false) }
  }
  const run = (entry: ToolbarEntry) => {
    setError(null)
    const local = LocalOperation.safeParse(entry.operation)
    if (!local.success) { closeLocal(); setOperation(entry.operation as GenerationOperation); return }
    closeOperation()
    if (OPERATION_PANELS[local.data]) { closeLocal(); setOpened({ ...entry, operation: local.data, revision: main?.revision }); return }
    setBusy(true)
    void submit(local.data, {}).catch(setError).finally(() => setBusy(false))
  }
  return (
    <>
      {singleSelected ? <NodeOperationsToolbar nodeId={id} nodes={nodes} kind={kind} generation={generationOperations?.[kind]} local={actions.localMediaOperations !== false}
        disabled={!asset || busy || processing || history.previewing} onOperation={run}
        sourceJobId={versionSource?.jobId} running={Boolean(data.deco?.running)}
        regenerateDisabled={!asset || busy || processing}
        onRegenerate={actions.onRegenerateNode ? jobId => actions.onRegenerateNode!(id, jobId).catch(setError) : undefined}
        {...(actions.onCreateTimelineFrom && canCreateTimeline([data.view]) ? { onCreateTimeline: () => { void actions.onCreateTimelineFrom!([id]).then(selectNode).catch(setError) } } : {})}
        onDownload={() => actions.onDownload([data.view])} onExportMov={kind === 'video' && actions.onMediaProcess && actions.onResolveAsset && actions.onMediaCancel && actions.onMediaDismiss && actions.onMediaDownload ? () => setExporting(true) : undefined} onFullscreen={() => openPreview(id)} /> : null}
      {exporting && asset && main ? <MovExportDialog key={asset.assetVersionId} node={data.view} slot={main} assetVersionId={asset.assetVersionId} actions={actions} task={task} onClose={() => setExporting(false)} /> : null}
      <NodeFrame id={id} data={data} selected={selected} versionBadge={history.badge} reviewing={history.reviewing}>
        <div ref={history.ref} className="vis-version-body" onDoubleClick={event => { if (asset) { event.stopPropagation(); openPreview(id) } }}>
          {Panel && active && asset && main ? <Panel key={`${active.operation}:${active.variant ?? ''}:${asset.assetVersionId}`} view={data.view} slot={main} assetVersionId={asset.assetVersionId} src={assetUrl(asset.assetVersionId)} onPreview={actions.onPreview}
            {...(active.variant ? { variant: active.variant } : {})} onSubmit={params => submit(active.operation, params)} onCancel={closeLocal}
            {...(actions.onMediaAnalyze ? { onAnalyze: () => actions.onMediaAnalyze!(id, main.slotId) } : {})} />
            : asset && data.view.kind === 'audio' ? <AudioPlayer key={asset.assetVersionId} assetId={asset.assetVersionId} src={assetUrl(asset.assetVersionId)} selected={singleSelected} onPreview={actions.onPreview} /> : asset ? <VersionMedia hasAlpha={asset.hasAlpha} assetId={asset.assetVersionId} kind={data.view.kind === 'video' ? 'video' : 'image'} selected={selected} assetUrl={assetUrl} posterUrl={posterUrl} thumbnailUrl={thumbnailUrl} w={data.view.w} h={data.view.h} previewing={history.previewing} source={history.source} /> : <Empty kind={data.view.kind === 'audio' ? 'audio' : data.view.kind === 'video' ? 'video' : 'image'} />}
          {!active ? history.bar : null}
          {error ? <div className="vis-node-media-failure" role="alert">{describeError(error, locale)}</div> : null}
        </div>
      </NodeFrame>
      {!active ? history.toolbar : null}
      {prompt || versionSource || operation ? <PromptEditor view={data.view} slot={prompt} source={versionSource}
        operation={operation ? { operation, onClose: closeOperation } : undefined} /> : null}
    </>
  )
})

const FrameNode = memo(function FrameNode({ id, data, selected }: NodeProps<VisNode>) {
  const m = useMessages(messages)
  const { running, onResize, editing, editFrameTitle, saveFrameTitle, canRename } = useCanvasSelector(state => ({
    running: state.frameRunning.get(id) ?? false, onResize: state.onResize,
    editing: state.editingFrameId === id, editFrameTitle: state.editFrameTitle, saveFrameTitle: state.saveFrameTitle, canRename: Boolean(state.actions.onApply),
  }), [id])
  return <div className={`vis-frame${selected ? ' is-selected' : ''}${running ? ' is-generating' : ''}`} style={{ '--frame-color': FRAME_COLORS[data.view.frame?.color ?? 'gray'] } as CSSProperties}>
    <NodeResizer isVisible={selected} minWidth={FRAME_MIN_SIZE.w} minHeight={FRAME_MIN_SIZE.h} color="var(--vis-accent)"
      onResizeEnd={(_, p) => onResize(id, { x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.width), h: Math.round(p.height) })} />
    <FrameHeader title={data.view.frame?.title ?? m.frame} editing={editing} canRename={canRename} onEdit={open => editFrameTitle(open ? id : null)} onSave={title => saveFrameTitle(id, title)} />
  </div>
})

const SceneNode = memo(function SceneNode({ id, data, selected }: NodeProps<VisNode>) {
  const m = useMessages(sceneMessages)
  const f = useFormat()
  const { actions, thumbnailUrl } = useCanvasSelector(state => ({ actions: state.actions, thumbnailUrl: state.thumbnailUrl }), [])
  const content = data.view.slots.find(slot => slot.slotKey === 'main')?.content
  const views = content?.type === 'scene' ? content.doc.views : []
  const first = views[0]
  const name = data.view.title ?? m.scene
  return <NodeFrame id={id} data={data} selected={selected}>
    <section className="vis-scene-card" aria-label={m.label(name, f.number(views.length))} onDoubleClick={event => { event.stopPropagation(); actions.onOpenScene?.(id) }}>
      <div className="vis-scene-picture">{first?.still ? <img src={thumbnailUrl(first.still)} alt={first.name} draggable={false} loading="lazy" /> : <div className="vis-scene-empty"><Icon kind="scene" size={36} /><p>{views.length ? m.noStill : m.empty}</p></div>}</div>
      <footer><div><strong>{name}</strong>{data.deco?.sceneProposals ? <span>{m.proposals(f.number(data.deco.sceneProposals))}</span> : null}<span>{m.views(f.number(views.length))}{content?.type === 'scene' && content.doc.durationS !== undefined ? <span className="vis-scene-duration">{m.duration(f.number(content.doc.durationS))}</span> : null}</span></div><button className="nodrag nopan" disabled={!actions.onOpenScene} onPointerDown={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()} onClick={() => actions.onOpenScene?.(id)}>{m.open}</button></footer>
    </section>
  </NodeFrame>
})
const NODE_CONTENTS = { frame: FrameNode, text: TextNode, script: ScriptNode, timeline: TimelineNode, previz: PrevizNode, scene: SceneNode, image: MediaNode, video: MediaNode, audio: MediaNode }
const EMPTY_NODE_VIEWS: ReadonlyMap<string, NodeView> = new Map()
export function selectCanvasNode(state: CanvasContext, history: SlotVersionView[] | undefined, id: string) {
  const view = state.nodeViews.get(id)
  if (!view) return null
  const kind = view.kind
  const selected = state.selectedId === id
  return {
    view, decoration: state.decorations?.get(id), suspended: state.suspended, hidden: state.hidden,
    history,
    ordinal: state.titleNumbers.get(id), running: state.frameRunning.get(id) ?? false,
    editingFrameId: kind === 'frame' && state.editingFrameId === id ? id : null,
    editFrameTitle: state.editFrameTitle, saveFrameTitle: state.saveFrameTitle,
    selectNode: state.selectNode, selectedPanel: selected ? state.selectedPanel : null, selectPanel: state.selectPanel, assetUrl: state.assetUrl, posterUrl: state.posterUrl, thumbnailUrl: state.thumbnailUrl, actions: state.actions,
    setPickingId: state.setPickingId, pickImage: state.pickImage, extend: state.extend, onResize: state.onResize,
    onDismissJobs: state.onDismissJobs, onDismissMediaTask: state.onDismissMediaTask,
    nodes: selected || kind === 'script' || kind === 'timeline' || kind === 'previz' ? state.nodes : EMPTY_NODES,
    // Attached references remain valid when their source nodes are hidden.
    allNodes: selected || kind === 'timeline' || kind === 'script' || kind === 'previz' ? state.allNodes : EMPTY_NODES,
    selectedId: selected ? id : null,
    pickingId: kind === 'script' || state.pickingId === id ? state.pickingId : null,
    extendingId: selected ? state.extendingId : null,
    scriptSessions: kind === 'script' ? state.scriptSessions : undefined,
    currentScriptSessionId: kind === 'script' ? state.currentScriptSessionId : undefined,
    generationOperations: selected ? state.generationOperations : undefined,
  }
}
type NodeSnapshot = NonNullable<ReturnType<typeof selectCanvasNode>>

const CanvasNode = memo(function CanvasNode(props: NodeProps<VisNode> & { snapshot: NodeSnapshot }) {
  const { view, decoration, history, ordinal, running, ...state } = props.snapshot
  const { id } = props
  const data = useMemo(() => ({ view, deco: decoration }), [view, decoration])
  const slotId = data.view.slots.find(slot => slot.slotKey === 'main')?.slotId ?? ''
  const historyViews = useMemo(() => new Map([[id, data.view]]), [id, data.view])
  const histories = useMemo(() => new Map(history ? [[slotId, history]] : []), [slotId, history])
  const historySnapshot = useMemo(() => ({ nodeViews: historyViews, histories }), [historyViews, histories])
  const kind = data.view.kind
  const titleNumbers = useMemo(() => new Map(ordinal === undefined ? [] : [[id, ordinal]]), [id, ordinal])
  const decorations = useMemo(() => decoration ? new Map([[id, decoration]]) : undefined, [id, decoration])
  const frameRunning = useMemo(() => new Map([[id, running]]), [id, running])
  const scoped = useShallowValue({
    ...state, nodeViews: EMPTY_NODE_VIEWS, titleNumbers, decorations, frameRunning,
  })
  const scopedStore = usePublishedStore<CanvasContext>(scoped)
  const Content = NODE_CONTENTS[kind]
  return <Ctx.Provider value={scopedStore}>
    <HistoriesCtx.Provider value={historySnapshot}>
    <Content {...props} data={data} />
    </HistoriesCtx.Provider>
  </Ctx.Provider>
}, sameCanvasNode)

/**
 * React Flow reconciles data later; the immutable snapshot already supplies the current view and decoration.
 * No card reads its absolute position from props, so a moving card keeps its rendered content on every drag frame:
 * React Flow's wrapper moves it with a transform.
 */
export function sameCanvasNode(previous: NodeProps<VisNode> & { snapshot: unknown }, next: NodeProps<VisNode> & { snapshot: unknown }) {
  const { snapshot: previousSnapshot, data: _previousData, positionAbsoluteX: _previousX, positionAbsoluteY: _previousY, ...previousProps } = previous
  const { snapshot: nextSnapshot, data: _nextData, positionAbsoluteX: _nextX, positionAbsoluteY: _nextY, ...nextProps } = next
  return shallowEqual(previousSnapshot, nextSnapshot) && shallowEqual(previousProps, nextProps)
}

const CanvasNodeSelection = memo(function CanvasNodeSelection(props: NodeProps<VisNode>) {
  // Each gate subscribes to its own slice of the canvas store: a canvas change that leaves this node's slice equal
  // does not render this gate at all, and only a changed slice reaches the memoized renderer and allocates Maps.
  const store = useContext(Ctx)!
  const { id } = props
  const view = useStoreSelector(store, useCallback((state: CanvasContext) => state.nodeViews.get(id), [id]), Object.is)
  const slotId = view && view.kind !== 'text' && view.kind !== 'frame' && view.kind !== 'script'
    ? view.slots.find(slot => slot.slotKey === 'main')?.slotId ?? '' : ''
  const history = useHistorySelection(useContext(HistoriesCtx)!, view, slotId)
  const snapshot = useStoreSelector(store, useCallback((state: CanvasContext) => selectCanvasNode(state, history, id), [history, id]))
  return useMemo(() => snapshot ? <CanvasNode {...props} snapshot={snapshot} /> : null, [props, snapshot])
})
const NODE_TYPES = { frame: CanvasNodeSelection, text: CanvasNodeSelection, script: CanvasNodeSelection, timeline: CanvasNodeSelection, previz: CanvasNodeSelection, scene: CanvasNodeSelection, image: CanvasNodeSelection, video: CanvasNodeSelection, audio: CanvasNodeSelection }

function NodePreview({ view, origin, onSelect, onClose, running, renderPreviewTags }: {
  running: boolean; view: NodeView; origin: DOMRect | undefined; onSelect(id: string): void; onClose(): void
  renderPreviewTags?: ((props: { assetVersionId: string; kind: MediaKind }) => ReactNode) | undefined
}) {
  const { nodes, actions, selectNode, assetUrl, posterUrl, thumbnailUrl } = useCanvasSelector(state => ({
    nodes: state.nodes, actions: state.actions, selectNode: state.selectNode, assetUrl: state.assetUrl, posterUrl: state.posterUrl, thumbnailUrl: state.thumbnailUrl,
  }), [])
  const versions = useCanvasHistory(view.nodeId, view.slots.find(slot => slot.slotKey === 'main')!.slotId)
  // The version strip under the full preview shows thumbnails; the Lightbox itself always shows the original.
  const history = useNodeVersions({ view, history: versions, actions, selected: true, nodes, selectNode, assetUrl, posterUrl, thumbnailUrl, running, preview: true })
  const displayed = nodes.map(node => node.nodeId === view.nodeId ? { ...node, slots: node.slots.map(slot => slot.slotKey === 'main' ? { ...slot, content: history.content, source: history.source } : slot) } : node)
  const previewAsset = history.content.type === 'asset' && (view.kind === 'image' || view.kind === 'video' || view.kind === 'audio')
    ? { assetVersionId: history.content.assetVersionId, kind: view.kind } : null
  return <Lightbox nodes={displayed} nodeId={view.nodeId} assetUrl={assetUrl} origin={origin} onSelect={onSelect} onClose={onClose} onPreview={actions.onPreview} downloadUrl={actions.downloadUrl} onDownload={node => actions.onDownload([node])} footer={history.toolbar ? <>{history.toolbar}{history.bar}</> : null} detailsExtra={previewAsset && renderPreviewTags ? renderPreviewTags(previewAsset) : null} />
}
