import { CanvasView, GenerationSettingsContext, releaseAudioPeaks, type CanvasActions } from '@vis/canvas-ui'
import { LibraryPanel, PreviewAssetMetadata, libraryShellMessages, type LibraryHost } from '@vis/library-ui'
import { PrevizEditor } from '@vis/previz-ui'
import { timelineDurationMs, timelineHasPicture, type AssetVersionView, type MediaKind, type NodeView } from '@vis/protocol'
import { TimelineEditor } from '@vis/timeline-ui'
import { WritingEditor } from '@vis/writing-ui'
import { CommandPaletteProvider, messagesFor, useLocale, useMessages } from '@vis/ui-kit'
// The workspace brings its editors' styles, so a host that mounts only it (the browser host) renders them too. The
// scene editor loads its own with its lazy chunk.
import '@vis/library-ui/library.css'
import '@vis/previz-ui/previz.css'
import '@vis/timeline-ui/timeline.css'
import '@vis/writing-ui/writing.css'
import '@vis/ui-kit/command-palette.css'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ImportFile, Notice } from './actions'
import { useCanvasCallbacks } from './canvas-callbacks'
import { useCanvasHistory } from './canvas-history'
import { deriveCloudCapabilities, type CloudCapabilities, type CloudHostFlags } from './cloud-capabilities'
import { cloudCanvasMessages } from './cloud-canvas-messages'
import { cloudDraftScope, endCloudDrafts } from './cloud-drafts'
import { cloudLabelAccess } from './cloud-label-access'
import { actionMessages } from './messages'
import { useCollaborationUI, type CommentTarget } from './CollaborationUI'
import { RpcError } from './rpc'
import { type CloudCanvasEnd, type SpaceConnection, useSpaceView } from './space'
import { hostedPrevizMedia, previzEditorHost } from './previz-editor'
import { hostedSceneHost, SceneEditorView } from './scene-editor'
import { nodeDecorations, sortedNodes } from './store'
import { timelineEditorHost, useTimelineEditorNodes } from './timeline-editor'
import type { UploadClient } from './upload-client'
import { createLiveGate, useLiveHost } from './cloud-editor-hosts'
import { libraryHost } from './library-host'
import { hostedWritingHost } from './writing-editor'

const noop = () => {}
const rid = () => `web-${crypto.randomUUID()}`

/** Canvas actions that only read or navigate; every other action is a write and is withheld from read-only roles. */
const READ_ACTIONS = new Set(['onPreview', 'onLoadHistory', 'onSelectionChange', 'onResolveAsset', 'onDownload', 'downloadUrl', 'onGetRenderJob', 'describeWriter', 'onConflictResolved',
  'onOpenTimeline', 'onOpenPreviz', 'onOpenScene', 'onOpenWriting', 'onOpenSession', 'onReference', 'onCreateScriptSession', 'onScriptAgent'])

/**
 * Fails closed: an action added later counts as a write until it is listed above. The returned promise rejects for
 * callers that roll back (a drag restores its position) and is marked handled for callers that ignore it.
 */
export function readOnlyActions(actions: CanvasActions, refused: () => Error): CanvasActions {
  const refuse = () => {
    const rejected = Promise.reject(refused())
    rejected.catch(() => {})
    return rejected
  }
  return Object.fromEntries(Object.entries(actions).map(([key, value]) => [key, typeof value === 'function' && !READ_ACTIONS.has(key) ? refuse : value])) as CanvasActions
}

/**
 * Optional actions a hosted project never offers (W4 §5.9, §6.6): media analysis, MOV tasks, blockout extraction,
 * generation retries, script batch generation, code render and script agents. They are left out, not refused, so the
 * canvas hides their controls. The writing and scene editors open with the operations a hosted project serves; their
 * hosts leave out imports, splits, renders and Agent proposals.
 */
const HOSTED_OMITTED: readonly string[] = ['onMediaAnalyze', 'onMediaCancel', 'onMediaDismiss', 'onMediaDownload', 'onPrevizExtract', 'onPrevizDraft', 'onRegenerate',
  'onRegenerateNode', 'onRecheck', 'onCancelGeneration', 'onSubmitOperation', 'onRenderCode', 'onGetRenderJob', 'onCreateScriptSession', 'onScriptAgent',
  'onPlanScriptBatch', 'onStartScriptBatch', 'onCancelScriptBatch', 'onResumeScriptBatch',
  // The stage layout, its review values and single-frame release are local-only until the host supports hosted actors
  // and their undo; the toolbar then offers the explicit layouts alone instead of a callback the host would refuse.
  'onPipelinePreview', 'onPipelineOrganize', 'watchPipeline', 'onReleaseFrame', 'onSuggestSettings', 'onOpenLibrary']

/** Write-only actions a read-only role never sees, instead of a refusing stub that would keep their controls enabled. */
const VIEWER_OMITTED: readonly string[] = ['onOrganize', 'onResolveOrganize']

/**
 * A cloud workspace's file transport, owned by its connection. Every file goes through the host's UploadClient, never
 * the local host's import route; the placed node then reads its kind and size from the new version. Losing the upload
 * permission, the connection or the workspace aborts every upload in flight, and a batch asks again before each file.
 */
export function createCloudImport(rpc: Pick<SpaceConnection['rpc'], 'call'>, options: { stopped(): Error; unavailable(): Error; onTransportMissing(): void }) {
  let allowed = false
  let client: UploadClient | undefined
  let controller: AbortController | undefined
  const stop = () => {
    allowed = false
    controller?.abort()
    controller = undefined
  }
  const importFile: ImportFile = async file => {
    if (!allowed || !client) throw options.stopped()
    const { signal } = controller ??= new AbortController()
    let assetVersionId: string
    try { ({ assetVersionId } = await client.upload(file, { signal })) }
    catch (error) {
      if (signal.aborted) throw options.stopped()
      if (error instanceof RpcError && error.code === 'method_not_found') {
        options.onTransportMissing()
        throw options.unavailable()
      }
      throw error
    }
    if (signal.aborted) throw options.stopped()
    const asset = await rpc.call<AssetVersionView>('asset.get', { assetVersionId })
    if (signal.aborted) throw options.stopped()
    return { kind: asset.kind, assetVersionId, ...(asset.width ? { width: asset.width } : {}), ...(asset.height ? { height: asset.height } : {}) }
  }
  return {
    importFile,
    update(next: { allowed: boolean; client: UploadClient | undefined }) {
      if (!next.allowed || !next.client) return stop()
      allowed = true
      client = next.client
    },
    stop,
  }
}

export type CloudExportResult = { outcome: 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'; durationMs: number; errorCode?: string; errorReason?: string }
/** What was exported, read before it starts: the author can edit or delete the timeline meanwhile. */
export type CloudExportSource = { format: 'mp4' | 'm4a'; lengthMs: number }

/** How a failed export call ended, or undefined when the host refused the request and nothing ran. */
export function exportFailure(error: unknown, started: boolean): Omit<CloudExportResult, 'durationMs'> | undefined {
  const code = error instanceof RpcError ? error.code : undefined
  const reason = (error as { data?: { reason?: unknown } } | null)?.data?.reason
  // The connection ended first; the host goes on rendering, and this page will not learn the result
  if (code === 'unavailable' && reason === undefined) return { outcome: 'unknown', errorCode: code }
  if (!started) return undefined
  if (code === 'media.cancelled') return { outcome: 'cancelled' }
  if (code === 'media.interrupted') return { outcome: 'interrupted' }
  return { outcome: 'failed', ...(code ? { errorCode: code } : {}), ...(typeof reason === 'string' && reason !== code ? { errorReason: reason } : {}) }
}

/**
 * Agents, generation and local files never run on a cloud project, and the host refuses them; required actions say so
 * in the author's language instead. Uploads, downloads and timeline export follow the capability matrix (§6.6).
 */
export function cloudCanvasActions(callbacks: CanvasActions, caps: CloudCapabilities, options: {
  /** The host's UploadClient is wired into callbacks' file imports */
  uploads: boolean
  unsupported(): void
  unsupportedError(): Error
  readOnly(): Error
  /** A timeline export finished: the team's storage grew */
  exported?(): void
  /** RFC 0063: called before an export, and its answer once with how the export ended; a refused request started none */
  watchExport?(request: Parameters<NonNullable<CanvasActions['onMediaProcess']>>[0]): ((result: CloudExportResult) => void) | undefined
}): CanvasActions {
  const { unsupported } = options
  const refuse = async (): Promise<never> => { unsupported(); throw options.unsupportedError() }
  const process = callbacks.onMediaProcess
  const kept = Object.fromEntries(Object.entries(callbacks).filter(([key]) => !HOSTED_OMITTED.includes(key))) as CanvasActions
  const uploads = options.uploads && caps.assetUpload
  const previz = callbacks.onPrevizPanel
  const base: CanvasActions = {
    ...kept,
    // A drop still answers in the author's language; the buttons that start an upload are not offered.
    ...(uploads ? {} : { onDropFiles: unsupported }),
    mediaUpload: uploads,
    // A previz panel still sets its frames; generating from it is not offered, and refused if asked anyway.
    previzGeneration: false,
    ...(previz ? { onPrevizPanel: request => request.action === 'generate' ? refuse() : previz(request) } : {}),
    onDownload: caps.mediaDownload ? callbacks.onDownload : unsupported,
    onGenerate: async () => unsupported(),
    // Trim, split and the other local media operations are not offered; the host processes timeline exports only,
    // and only once its export runner is ready (exportReady).
    localMediaOperations: false,
    // Without timelineExport the timeline card offers no Export, like the full-screen editor. It is left out rather
    // than refused, so readOnlyActions cannot turn it back into an enabled button for a viewer.
    ...(caps.timelineExport && process ? {
      onMediaProcess: async (request, onStarted) => {
        if (request.operation !== 'timeline.export') return refuse()
        const ended = options.watchExport?.(request)
        const began = performance.now()
        let started = false
        let task: Awaited<ReturnType<typeof process>>
        try { task = await process(request, view => { started = true; onStarted?.(view) }) }
        catch (error) {
          const result = exportFailure(error, started)
          if (result) ended?.({ ...result, durationMs: performance.now() - began })
          throw error
        }
        ended?.({ outcome: 'succeeded', durationMs: performance.now() - began })
        // Only a finished export stored a new file; a cancelled one changed nothing.
        if (task.status === 'succeeded') options.exported?.()
        return task
      },
    } satisfies Pick<CanvasActions, 'onMediaProcess'> : {}),
  }
  // The local callback carried over in `kept` goes too.
  if (!caps.timelineExport || !process) delete base.onMediaProcess
  // The script card's image picker uploads through the same transport, so it goes with the upload permission.
  if (!uploads) { delete base.onScriptAssetImage; delete base.onUploadReference }
  // Without R11 attachments there is no download link either.
  if (!caps.mediaDownload) delete base.downloadUrl
  if (caps.edit) return base
  // Organize has no read-only form: a viewer gets no entry for it rather than one the host refuses.
  for (const key of VIEWER_OMITTED) delete (base as Record<string, unknown>)[key]
  return readOnlyActions(base, options.readOnly)
}

/**
 * RFC 0055: a cloud project's canvas, on its own connection to the collaboration host. Agents, sessions, work items and
 * generation stay with local projects, so this workspace mounts only the canvas and RFC 0053 collaboration; the local
 * connection keeps serving the header, the Work inbox and the Team inbox meanwhile. W4 adds what the host's
 * capabilities allow (§6.6): uploads through the host's UploadClient, previews, downloads and timeline export.
 */
export function CloudCanvasWorkspace({ conn, host: hostFlags, uploadClient, notify, nodeLabel, onReconnect, reconnecting = false, onReturnLocal, signedIn = true, onSignIn, signIn, target, onTargetChange, onUsageChanged, onExportEnded, onOpenTeams }: {
  conn: SpaceConnection
  /** What the surrounding host offers beyond the socket (website child or Desktop) */
  host: CloudHostFlags
  /** How this host sends files to the project; absent means uploads are not offered */
  uploadClient?: UploadClient | undefined
  notify(notice: Omit<Notice, 'id'>): void
  nodeLabel(node: NodeView): string
  onReconnect(): void
  /** A ticket request is in flight; Reconnect waits for it */
  reconnecting?: boolean
  /** Desktop only: leave the cloud project for the local one */
  onReturnLocal?: (() => void) | undefined
  /** A comment or review deep link from the embedding page */
  target?: CommentTarget | undefined
  onTargetChange?: ((target: { threadId: string | null; review: boolean }) => void) | undefined
  /** Whether the cloud account is signed in now; a signed_out project offers Reconnect again once it is */
  signedIn?: boolean
  onSignIn?(): void
  /** The device sign-in in progress (code and link), shown inside the signed-out card instead of its button */
  signIn?: ReactNode
  /** Something this workspace did changed the team's storage usage (a finished timeline export) */
  onUsageChanged?: (() => void) | undefined
  /** Website only (RFC 0063 Phase 1b); Desktop reports nothing about cloud projects yet */
  onExportEnded?: ((result: CloudExportResult & CloudExportSource) => void) | undefined
  /** Website only: the access-ended card leads to the author's teams on the embedding page */
  onOpenTeams?: (() => void) | undefined
}) {
  const m = useMessages(cloudCanvasMessages)
  const libraryCopy = useMessages(libraryShellMessages)
  const { locale } = useLocale()
  const view = useSpaceView(conn)
  const spaceId = view.space?.spaceId
  const nodes = useMemo(() => sortedNodes(view.state), [view.state.nodes])
  const deco = useMemo(() => nodeDecorations(view.state, locale), [view.state.nodes, view.state.jobs, view.state.mediaTasks, view.state.scriptBatches, view.state.delivered, locale])
  const [selected, setSelected] = useState<string[]>([])
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number }>()
  const focus = useCallback((nodeId: string) => setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })), [])
  const unsupported = useCallback(() => notify({ kind: 'info', text: m.unsupported }), [notify, m.unsupported])
  const caps = useMemo(() => deriveCloudCapabilities(view.cloudCapabilities, hostFlags), [view.cloudCapabilities, hostFlags])
  // An older daemon has no cloud upload transport yet; after its first refusal, uploads stop being offered at all.
  const [transportMissing, setTransportMissing] = useState(false)
  // A reconnect may reach an upgraded daemon, so the next connection asks again.
  useEffect(() => setTransportMissing(false), [conn])
  const ended = view.cloudEnded
  const uploadsAllowed = caps.assetUpload && uploadClient !== undefined && !transportMissing && !ended
  const text = useRef(m)
  text.current = m
  const cloudImport = useMemo(() => createCloudImport(conn.rpc, {
    stopped: () => new Error(text.current.uploadsStopped),
    unavailable: () => new Error(text.current.uploadUnavailable),
    onTransportMissing: () => setTransportMissing(true),
  }), [conn])
  useLayoutEffect(() => cloudImport.update({ allowed: uploadsAllowed, client: uploadClient }), [cloudImport, uploadsAllowed, uploadClient])
  useEffect(() => () => cloudImport.stop(), [cloudImport])
  const importFile = cloudImport.importFile
  // The editors write, so they open only for a role that may edit a live project (§6.6). They close when that ends for
  // good: a role or host downgrade (runtime.hostChanged), lost access or signing out. A dropped or expired connection
  // keeps them, and so does the reconnect after it: until the new connection says otherwise, the last role stands.
  const [editable, setEditable] = useState(false)
  const nextEditable = ended === 'access_ended' || ended === 'signed_out' ? false
    : view.cloudCapabilities !== undefined || view.ready ? caps.edit : editable
  // Derived state, adjusted during render so the editors never see a stale role for a frame.
  if (nextEditable !== editable) setEditable(nextEditable)
  // Saves made while the project reconnects wait for the new connection; anything that closes the editors refuses them.
  const [gate] = useState(createLiveGate)
  const writable = view.ready && !ended && caps.edit
  useLayoutEffect(() => {
    if (editable) gate.set(writable)
    else gate.refuse(() => new Error(text.current.readOnly))
  }, [gate, editable, writable])
  useEffect(() => () => gate.refuse(() => new Error(text.current.readOnly)), [gate])
  const awaitingProject = editable && !view.ready
  const saveWait = useMemo(() => ({ ms: 20_000, error: () => new Error(text.current.saveOffline) }), [])
  const editorClosed = useCallback(() => new Error(text.current.saveOffline), [])
  const editableRef = useRef(false)
  editableRef.current = editable && !ended
  const [timelineId, setTimelineId] = useState<string | null>(null)
  // RFC 0058 2.6: where a timed comment opened the editor; any other way of opening it has none
  const [timelineSeek, setTimelineSeek] = useState<{ ms: number; seq: number }>()
  const [previzRequest, setPrevizRequest] = useState<{ nodeId: string; panelId?: string | undefined } | null>(null)
  const [writingId, setWritingId] = useState<string | null>(null)
  const [sceneId, setSceneId] = useState<string | null>(null)
  useEffect(() => {
    if (editable) return
    setTimelineId(null)
    setPrevizRequest(null)
    setWritingId(null)
    setSceneId(null)
  }, [editable])
  const openEditor = useCallback((open: () => void) => {
    if (editableRef.current) open()
    else notify({ kind: 'info', text: text.current.readOnly })
  }, [notify])
  const bindings = useMemo(() => ({
    agents: [], locale, openSession: unsupported, focus, reference: unsupported, record: noop, importFile,
    openTimeline: (nodeId: string) => openEditor(() => { setTimelineSeek(undefined); setTimelineId(nodeId) }),
    openPreviz: (nodeId: string, panelId?: string) => openEditor(() => setPrevizRequest({ nodeId, panelId })),
    openWriting: (nodeId: string) => openEditor(() => setWritingId(nodeId)),
    openScene: (nodeId: string) => openEditor(() => setSceneId(nodeId)),
    selection: (ids: string[]) => setSelected(previous => previous.length === ids.length && previous.every((id, index) => id === ids[index]) ? previous : ids),
  }), [locale, unsupported, focus, importFile, openEditor])
  const callbacks = useCanvasCallbacks(conn, notify, spaceId, bindings)
  const readOnly = useCallback(() => {
    notify({ kind: 'info', text: m.readOnly })
    return new Error(m.readOnly)
  }, [notify, m.readOnly])
  const usageChanged = useRef(onUsageChanged)
  usageChanged.current = onUsageChanged
  const exportEnded = useRef(onExportEnded)
  exportEnded.current = onExportEnded
  const [libraryOpen, setLibraryOpen] = useState(false)
  const toggleLibrary = useCallback(() => setLibraryOpen(open => !open), [])
  const actions = useMemo(() => ({
    ...cloudCanvasActions(callbacks, caps, {
      uploads: uploadsAllowed, unsupported, unsupportedError: () => new Error(m.unsupported), readOnly, exported: () => usageChanged.current?.(),
      watchExport: request => {
        const content = conn.getView().state.nodes.get(request.nodeId)?.slots.find(slot => slot.slotId === request.slotId)?.content
        if (content?.type !== 'timeline') return undefined
        const source: CloudExportSource = { format: timelineHasPicture(content.doc) ? 'mp4' : 'm4a', lengthMs: timelineDurationMs(content.doc) }
        return result => exportEnded.current?.({ ...result, ...source })
      },
    }),
    library: { open: libraryOpen, label: libraryCopy.library, toggle: toggleLibrary },
  }), [conn, callbacks, caps, uploadsAllowed, unsupported, m.unsupported, readOnly, libraryOpen, libraryCopy.library, toggleLibrary])
  const closeTimeline = useCallback(() => setTimelineId(null), [])
  const closePreviz = useCallback(() => setPrevizRequest(null), [])
  const timelineNode = timelineId && editable ? view.state.nodes.get(timelineId) : undefined
  const timelineNodes = useTimelineEditorNodes(timelineNode, nodes)
  const timelinePicker = useRef<HTMLInputElement>(null)
  const timelineReady = useMemo(() => {
    if (!timelineNode || !view.ready) return null
    const host = timelineEditorHost({ conn, node: timelineNode, nodes: timelineNodes, actions, locale, notify, seekRequest: timelineSeek, close: closeTimeline, focus, upload: () => timelinePicker.current?.click() })
    // Fonts come only through the local host's import route; media goes through the media bin while uploads are allowed.
    delete host.uploadFont
    // Silence analysis runs on the local studiod only; the editor explains its absence (Pack C)
    delete host.analyzeSilence
    // Transcription needs the local studiod's OpenAI service or whisper CLI (#44 Part B)
    delete host.transcribe
    delete host.transcribeEngines
    if (!uploadsAllowed) delete host.upload
    // Export is offered only while the role may write and the host's export runner is ready (§6.6).
    if (!caps.timelineExport) delete host.export
    // The collaboration host's export runner ignores options and has no cancel; the editor then offers neither.
    delete host.exportOptions
    delete host.cancelExport
    // RFC 0058 1.4: an editable export writes a folder on the machine running studiod; a shared project has none
    delete host.interchange
    return host
  }, [conn, timelineNode, timelineNodes, actions, locale, notify, closeTimeline, focus, uploadsAllowed, caps.timelineExport, view.ready, view.state.mediaTasks, timelineSeek])
  const previzNode = previzRequest && editable ? view.state.nodes.get(previzRequest.nodeId) : undefined
  const previzReady = useMemo(() => {
    if (!previzNode || !view.ready) return null
    // Pictures never take the local import route; without the upload permission the editor gets no upload at all.
    const { upload: _local, ...host } = previzEditorHost({ conn, node: previzNode, nodes, locale, close: closePreviz })
    return { ...host, ...hostedPrevizMedia(conn, uploadsAllowed ? file => importFile(file, spaceId ?? '') : undefined, () => new Error(messagesFor(actionMessages, locale).projectChanged)),
    initialPanelId: previzRequest?.panelId }
  }, [conn, previzNode, nodes, locale, closePreviz, uploadsAllowed, importFile, spaceId, view.ready, previzRequest?.panelId])
  const closeWriting = useCallback(() => setWritingId(null), [])
  const writingNode = writingId && editable ? view.state.nodes.get(writingId) : undefined
  const writingReady = useMemo(() => writingNode && writingNode.format !== 'code' && view.ready ? hostedWritingHost(conn, writingNode, locale, closeWriting) : null,
    [conn, writingNode, locale, closeWriting, view.ready])
  const closeScene = useCallback(() => setSceneId(null), [])
  const sceneNode = sceneId && editable ? view.state.nodes.get(sceneId) : undefined
  const sceneReady = useMemo(() => sceneNode && view.ready ? hostedSceneHost({ conn, node: sceneNode, nodes, locale, close: closeScene }, {
    assetUrl: id => conn.mediaUrl?.(id) ?? '',
    importFile: uploadsAllowed ? file => importFile(file, spaceId ?? '') : undefined,
  }) : null, [conn, sceneNode, nodes, locale, closeScene, uploadsAllowed, importFile, spaceId, view.ready])
  // An open editor and its draft stay across a reconnect; their saves go to the new connection once it is live.
  const timelineHost = useLiveHost(timelineReady, awaitingProject && !!timelineId, gate, saveWait, editorClosed)
  const previzHost = useLiveHost(previzReady, awaitingProject && !!previzRequest, gate, saveWait, editorClosed)
  const writingHost = useLiveHost(writingReady, awaitingProject && !!writingId, gate, saveWait, editorClosed)
  const sceneHost = useLiveHost(sceneReady, awaitingProject && !!sceneId, gate, saveWait, editorClosed)
  // Others see which card this author has open in an editor (RFC 0053 presence).
  const editingId = timelineHost?.node.nodeId ?? previzHost?.node.nodeId ?? writingHost?.node.nodeId ?? sceneHost?.node.nodeId ?? null
  const editing = useMemo(() => editingId ? { nodeId: editingId } : null, [editingId])
  // The asset library (W4 §6.4): every role browses the project's media through this connection. Labels change through
  // asset.update only for a role that may edit; imports go through the host's uploads while they are allowed. Settings,
  // library runs and Agent sessions belong to local projects.
  const closeLibrary = useCallback(() => setLibraryOpen(false), [])
  const labelAccess = useMemo(() => cloudLabelAccess(conn, hostFlags), [conn, hostFlags])
  useLayoutEffect(() => labelAccess.watch(), [labelAccess])
  const library = useMemo((): LibraryHost | null => {
    if (!view.ready || ended || !spaceId) return null
    const { importFiles: _local, sessions: _sessions, sendLibraryTask: _send, ...host } = libraryHost({ conn, close: closeLibrary, focus, openSession: unsupported, showMedia: noop })
    // This host object speaks for one person; both answers come from the connection as it is now, not from this render
    const draftScope = cloudDraftScope(spaceId, view.userId)
    const labelsEditable = () => labelAccess.editable(draftScope)
    return {
      ...host,
      call: (method, params) => method === 'asset.update' && !labelsEditable() ? Promise.reject(new Error(text.current.readOnly)) : host.call(method, params),
      draftScope,
      settings: false,
      labels: caps.edit,
      labelsEditable,
      labelsGeneration: labelAccess.generation,
      sessions: async () => [],
      sendLibraryTask: async () => { unsupported(); throw new Error(text.current.unsupported) },
      assetUrl: id => conn.mediaUrl?.(id) ?? '',
      posterUrl: id => (view.cloudCapabilities !== undefined ? conn.previewUrl?.(id, 'poster') : undefined) || (conn.mediaUrl?.(id) ?? ''),
      thumbnailUrl: id => (view.cloudCapabilities !== undefined ? conn.previewUrl?.(id, 'thumbnail') : undefined) || (conn.mediaUrl?.(id) ?? ''),
      ...(uploadsAllowed ? { importFiles: async (files: File[]) => { for (const file of files) await importFile(file, spaceId) } } : {}),
    }
  }, [conn, labelAccess, view.ready, view.cloudCapabilities, view.userId, ended, spaceId, closeLibrary, focus, unsupported, caps.edit, uploadsAllowed, importFile])
  const renderPreviewTags = useMemo(() => library
    ? (props: { assetVersionId: string; kind: MediaKind }) => <PreviewAssetMetadata host={library} {...props} />
    : undefined, [library])
  // Waveforms are cached per loader, which is this connection's; they go when it does or when access ends.
  const loader = callbacks.onPreview
  useEffect(() => () => releaseAudioPeaks(loader), [loader])
  useEffect(() => { if (ended === 'access_ended') releaseAudioPeaks(loader) }, [ended, loader])
  useEffect(() => { if (!signedIn) endCloudDrafts() }, [signedIn])
  // Undo and redo go to this project's host; App's local history stands down while a cloud project is open. They are
  // writes too, so read-only roles never send them. The timeline has a history of its own and lets some keys through
  // (during a save conflict), which must not undo the canvas behind it.
  const canvasHistory = useCanvasHistory({
    conn, notify, enabled: writable && !timelineId,
    ignores: target => target instanceof HTMLElement && !!target.closest('.vis-comments-panel'),
  })
  // Media comes from the cloud host with this connection's key. Hosts with the capability handshake also serve cached
  // posters and thumbnails (R12); older ones have none, so images fall back to the media itself.
  const previews = view.cloudCapabilities !== undefined
  const assetUrl = useCallback((assetVersionId: string) => conn.mediaUrl?.(assetVersionId) ?? '', [conn])
  const posterUrl = useCallback((assetVersionId: string) => previews ? conn.previewUrl?.(assetVersionId, 'poster') ?? '' : '', [conn, previews])
  const thumbnailUrl = useCallback((assetVersionId: string) => (previews ? conn.previewUrl?.(assetVersionId, 'thumbnail') : undefined) || assetUrl(assetVersionId), [conn, previews, assetUrl])
  const historySource = useMemo(() => ({ subscribe: conn.subscribe, getSnapshot: () => conn.getView().state }), [conn])
  const generationSettings = useMemo(() => ({ catalog: null, spaceId: spaceId ?? '', onManage: unsupported }), [spaceId, unsupported])
  // Reverting an agent change is a canvas write, so it follows the edit capability like any other (C019 §7.4)
  const permissions = useMemo(() => view.cloudCapabilities ? { comment: caps.comment, reviewRequest: caps.edit, revert: caps.edit } : undefined, [view.cloudCapabilities, caps.comment, caps.edit])
  const refused = useCallback(() => new Error(m.readOnly), [m.readOnly])
  const collaboration = useCollaborationUI({
    conn, view, selected, editing, nodeLabel, onFocusNode: focus,
    // A role that cannot open the editor still gets to the node
    onOpenTimeline: editable ? (nodeId, ms) => { setTimelineSeek(previous => ({ ms, seq: (previous?.seq ?? 0) + 1 })); setTimelineId(nodeId) } : undefined,
    onError: text => notify({ kind: 'error', text }),
    permissions, refused, target, onTargetChange,
  })
  // A dropped or expired connection keeps the last snapshot visible, dimmed and inert, so the author sees nothing was
  // lost. Lost access or a lost account hides the content: this device may no longer show it.
  const keepsSnapshot = ended === 'disconnected' || ended === 'expired'
  // The app around it has a palette already; on the website this workspace brings the only one
  return <CommandPaletteProvider>
    <div className="app-workspace" data-canvas-surface>
      {ended ? <CloudEndedCard ended={ended} reconnecting={reconnecting} signedIn={signedIn} onReconnect={onReconnect} onReturnLocal={onReturnLocal} onSignIn={onSignIn} signIn={signIn} onOpenTeams={onOpenTeams} /> : null}
      {view.ready && (!ended || keepsSnapshot)
        ? <div className={`app-canvas${ended ? ' app-cloud-snapshot' : ''}`} style={{ display: 'flex', flex: 1, minWidth: 0 }} inert={ended ? true : undefined} aria-hidden={ended ? true : undefined}>
          <GenerationSettingsContext.Provider value={generationSettings}>
            <CanvasView key={spaceId} nodes={nodes} historySource={historySource} decorations={deco.byNode} onDismissJobs={conn.dismissJobs} onDismissMediaTask={conn.dismissMediaTask}
              assetUrl={assetUrl} posterUrl={posterUrl} thumbnailUrl={thumbnailUrl} focusRequest={focusRequest} {...actions} history={caps.edit ? canvasHistory : undefined}
              renderPreviewTags={renderPreviewTags}
              collaboration={collaboration.canvas} versionAuthor={collaboration.versionAuthor} />
          </GenerationSettingsContext.Provider>
        </div>
        : !ended ? <div className="app-loading">{m.connecting}</div> : null}
    </div>
    {ended ? null : collaboration.panel}
    {libraryOpen && library ? <LibraryPanel key={cloudDraftScope(spaceId ?? '', view.userId)} host={library} tab="media" onTabChange={noop} /> : null}
    {timelineHost ? <TimelineEditor key={timelineHost.node.nodeId} host={timelineHost} /> : null}
    {previzHost ? <PrevizEditor key={previzHost.node.nodeId} host={previzHost} /> : null}
    {writingHost ? <WritingEditor key={writingHost.node.nodeId} host={writingHost} /> : null}
    {sceneHost ? <SceneEditorView key={sceneHost.node.nodeId} host={sceneHost} close={closeScene} /> : null}
    {uploadsAllowed ? <input ref={timelinePicker} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => {
      const files = [...(event.currentTarget.files ?? [])]
      if (files.length) actions.onDropFiles(files, { x: 40, y: 40 })
      event.currentTarget.value = ''
    }} /> : null}
  </CommandPaletteProvider>
}

const WarnIcon = () => <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.5 2.5 20h19L12 3.5Z" /><path d="M12 10v4.5M12 17.2v.3" /></svg>

/** The final or transient state of a cloud project, centered over the workspace with its way forward. */
export function CloudEndedCard({ ended, reconnecting = false, signedIn = true, onReconnect, onReturnLocal, onSignIn, signIn, onOpenTeams }: {
  ended: CloudCanvasEnd; reconnecting?: boolean; signedIn?: boolean
  onReconnect?: (() => void) | undefined; onReturnLocal?: (() => void) | undefined; onSignIn?: (() => void) | undefined; signIn?: ReactNode
  /** Lost access leads to the author's teams, where a new invitation or role shows up */
  onOpenTeams?: (() => void) | undefined
}) {
  const m = useMessages(cloudCanvasMessages)
  const title = ended === 'access_ended' ? m.accessEnded : ended === 'signed_out' ? m.signedOut : ended === 'expired' ? m.expired : m.disconnected
  // Without a local project to go back to (the website), the access-ended copy does not mention one.
  const detail = ended === 'access_ended' ? onReturnLocal ? m.accessEndedDetail : m.accessEndedHere : ended === 'signed_out' ? m.signedOutDetail : m.lastSnapshot
  // Access that ended is final. A signed-out project can reconnect once the author has signed in again.
  const canReconnect = Boolean(onReconnect) && (ended === 'disconnected' || ended === 'expired' || (ended === 'signed_out' && signedIn))
  const askSignIn = ended === 'signed_out' && !signedIn
  return <div className="app-cloud-ended">
    <div role="alert" className={`app-cloud-ended-card is-${ended}`}>
      <span className="app-cloud-ended-icon"><WarnIcon /></span>
      <h2>{title}</h2>
      <p>{detail}</p>
      {askSignIn && signIn ? <div className="app-cloud-ended-signin">{signIn}</div> : null}
      <div className="app-cloud-ended-actions">
        {canReconnect ? <button type="button" className="is-primary" disabled={reconnecting} onClick={onReconnect}>{m.reconnect}</button> : null}
        {askSignIn && !signIn && onSignIn ? <button type="button" className="is-primary" onClick={onSignIn}>{m.signInAgain}</button> : null}
        {onReturnLocal ? <button type="button" className={canReconnect || askSignIn ? '' : 'is-primary'} onClick={onReturnLocal}>{m.backToLocal}</button> : null}
        {ended === 'access_ended' && onOpenTeams ? <button type="button" className="is-primary" onClick={onOpenTeams}>{m.openTeams}</button> : null}
      </div>
    </div>
  </div>
}

/** The header connection dot while a cloud project is open: it follows the cloud connection, never the local one. */
export function CloudStatus({ conn }: { conn: SpaceConnection }) {
  const m = useMessages(cloudCanvasMessages)
  const view = useSpaceView(conn)
  const ended = view.cloudEnded
  const label = ended === 'access_ended' ? m.accessEnded : ended === 'signed_out' ? m.signedOut : ended === 'expired' ? m.expired
    : ended || view.status === 'closed' ? m.disconnected : view.status === 'open' && view.ready ? m.live : m.connecting
  // Red when this device can no longer reach the project, amber while a reconnect can fix it; green only when live.
  const state = ended === 'access_ended' ? 'closed' : ended === 'signed_out' ? 'signed_out' : ended || view.status === 'closed' ? 'ended' : view.status === 'open' && view.ready ? 'open' : 'connecting'
  // Hosts that negotiate uploads take files too; only agents and generation stay local then.
  const localOnly = view.cloudCapabilities?.assetUpload ? m.localOnlyAgents : m.localOnly
  return <span role="status" className={`app-status is-cloud is-${state}`} aria-label={label} title={[label, localOnly].join(' · ')}>{state !== 'open' ? m.statusShort(state) : null}</span>
}
