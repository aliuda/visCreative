import { CanvasView, GenerationSettingsContext, type CanvasActions } from '@vis/canvas-ui'
import type { NodeView } from '@vis/protocol'
import { describeError, useLocale, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Notice } from './actions'
import { useCanvasCallbacks } from './canvas-callbacks'
import { cloudCanvasMessages } from './cloud-canvas-messages'
import { messages } from './messages'
import { useCollaborationUI } from './CollaborationUI'
import { type CloudCanvasEnd, type SpaceConnection, useSpaceView } from './space'
import { nodeDecorations, sortedNodes } from './store'

const noop = () => {}
const rid = () => `web-${crypto.randomUUID()}`

/**
 * RFC 0055: a cloud project's canvas, on its own connection to the collaboration host. Agents, sessions, work items,
 * generation and uploads stay with local projects, so this workspace mounts only the canvas and RFC 0053
 * collaboration; the local connection keeps serving the header, the Work inbox and the Team inbox meanwhile.
 */
export function CloudCanvasWorkspace({ conn, notify, nodeLabel, onReconnect, reconnecting = false, onReturnLocal, signedIn = true, onSignIn, signIn }: {
  conn: SpaceConnection
  notify(notice: Omit<Notice, 'id'>): void
  nodeLabel(node: NodeView): string
  onReconnect(): void
  /** A ticket request is in flight; Reconnect waits for it */
  reconnecting?: boolean
  onReturnLocal(): void
  /** Whether the cloud account is signed in now; a signed_out project offers Reconnect again once it is */
  signedIn?: boolean
  onSignIn?(): void
  /** The device sign-in in progress (code and link), shown inside the signed-out card instead of its button */
  signIn?: ReactNode
}) {
  const m = useMessages(cloudCanvasMessages)
  const shell = useMessages(messages)
  const { locale } = useLocale()
  const view = useSpaceView(conn)
  const spaceId = view.space?.spaceId
  const nodes = useMemo(() => sortedNodes(view.state), [view.state.nodes])
  const deco = useMemo(() => nodeDecorations(view.state, locale), [view.state.nodes, view.state.jobs, view.state.mediaTasks, view.state.scriptBatches, view.state.delivered, locale])
  const [selected, setSelected] = useState<string[]>([])
  const [focusRequest, setFocusRequest] = useState<{ nodeId: string; seq: number }>()
  const focus = useCallback((nodeId: string) => setFocusRequest(previous => ({ nodeId, seq: (previous?.seq ?? 0) + 1 })), [])
  const unsupported = useCallback(() => notify({ kind: 'info', text: m.unsupported }), [notify, m.unsupported])
  const bindings = useMemo(() => ({
    agents: [], locale, openSession: unsupported, openTimeline: unsupported, focus, reference: unsupported, record: noop,
    selection: (ids: string[]) => setSelected(previous => previous.length === ids.length && previous.every((id, index) => id === ids[index]) ? previous : ids),
  }), [locale, unsupported, focus])
  const callbacks = useCanvasCallbacks(conn, notify, spaceId, bindings)
  // Uploads, downloads, exports, Agents, generation and media processing are local-only: the local web host serves them
  // with its token, and the cloud host refuses the rest. Each says so in the author's language instead.
  const actions = useMemo((): CanvasActions => {
    const refuse = async (): Promise<never> => { unsupported(); throw new Error(m.unsupported) }
    return {
      ...callbacks,
      onDropFiles: unsupported,
      onUploadReference: async () => unsupported(),
      onDownload: unsupported,
      onMediaDownload: unsupported,
      onGenerate: async () => unsupported(),
      onSubmitOperation: async () => unsupported(),
      onCreateScriptSession: refuse,
      onScriptAgent: refuse,
      onRenderCode: refuse,
      onMediaProcess: refuse,
    }
  }, [callbacks, unsupported, m.unsupported])
  const ended = view.cloudEnded
  const live = view.ready && !ended
  // Undo and redo go to this project's host; App's local handler stands down while a cloud project is open.
  useEffect(() => {
    if (!live) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea') || target.closest('.vis-comments-panel'))) return
      const key = event.key.toLowerCase()
      const method = (event.metaKey || event.ctrlKey) && key === 'z'
        ? event.shiftKey ? 'canvas.redo' : 'canvas.undo'
        : event.ctrlKey && key === 'y' && !event.shiftKey ? 'canvas.redo' : null
      if (!method) return
      event.preventDefault()
      const label = method === 'canvas.undo' ? shell.undo : shell.redo
      conn.rpc.call<{ operationId: string } | { nothing: true }>(method, { requestId: rid() }).then(result => {
        if ('nothing' in result) notify({ kind: 'info', text: shell.nothingTo(label) })
      }, error => notify({ kind: 'error', text: shell.failed(label, describeError(error, locale)) }))
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [live, conn, notify, shell, locale])
  // Media comes from the cloud host with this connection's key; there are no cached posters or thumbnails there.
  const assetUrl = useCallback((assetVersionId: string) => conn.mediaUrl?.(assetVersionId) ?? '', [conn])
  const posterUrl = useCallback(() => '', [])
  const historySource = useMemo(() => ({ subscribe: conn.subscribe, getSnapshot: () => conn.getView().state }), [conn])
  const generationSettings = useMemo(() => ({ catalog: null, spaceId: spaceId ?? '', onManage: unsupported }), [spaceId, unsupported])
  const collaboration = useCollaborationUI({
    conn, view, selected, editing: null, nodeLabel, onFocusNode: focus,
    onError: text => notify({ kind: 'error', text }),
  })
  // A dropped or expired connection keeps the last snapshot visible, dimmed and inert, so the author sees nothing was
  // lost. Lost access or a lost account hides the content: this device may no longer show it.
  const keepsSnapshot = ended === 'disconnected' || ended === 'expired'
  return <>
    <div className="app-workspace" data-canvas-surface>
      {ended ? <CloudEndedCard ended={ended} reconnecting={reconnecting} signedIn={signedIn} onReconnect={onReconnect} onReturnLocal={onReturnLocal} onSignIn={onSignIn} signIn={signIn} /> : null}
      {view.ready && (!ended || keepsSnapshot)
        ? <div className={`app-canvas${ended ? ' app-cloud-snapshot' : ''}`} style={{ display: 'flex', flex: 1, minWidth: 0 }} inert={ended ? true : undefined} aria-hidden={ended ? true : undefined}>
          <GenerationSettingsContext.Provider value={generationSettings}>
            <CanvasView key={spaceId} nodes={nodes} historySource={historySource} decorations={deco.byNode} onDismissJobs={conn.dismissJobs} onDismissMediaTask={conn.dismissMediaTask}
              assetUrl={assetUrl} posterUrl={posterUrl} focusRequest={focusRequest} {...actions}
              collaboration={collaboration.canvas} versionAuthor={collaboration.versionAuthor} />
          </GenerationSettingsContext.Provider>
        </div>
        : !ended ? <div className="app-loading">{m.connecting}</div> : null}
    </div>
    {ended ? null : collaboration.panel}
  </>
}

const WarnIcon = () => <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.5 2.5 20h19L12 3.5Z" /><path d="M12 10v4.5M12 17.2v.3" /></svg>

/** The final or transient state of a cloud project, centered over the workspace with its way forward. */
function CloudEndedCard({ ended, reconnecting, signedIn, onReconnect, onReturnLocal, onSignIn, signIn }: {
  ended: CloudCanvasEnd; reconnecting: boolean; signedIn: boolean
  onReconnect(): void; onReturnLocal(): void; onSignIn?: (() => void) | undefined; signIn?: ReactNode
}) {
  const m = useMessages(cloudCanvasMessages)
  const title = ended === 'access_ended' ? m.accessEnded : ended === 'signed_out' ? m.signedOut : ended === 'expired' ? m.expired : m.disconnected
  const detail = ended === 'access_ended' ? m.accessEndedDetail : ended === 'signed_out' ? m.signedOutDetail : m.lastSnapshot
  // Access that ended is final. A signed-out project can reconnect once the author has signed in again.
  const canReconnect = ended === 'disconnected' || ended === 'expired' || (ended === 'signed_out' && signedIn)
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
        <button type="button" className={canReconnect || askSignIn ? '' : 'is-primary'} onClick={onReturnLocal}>{m.backToLocal}</button>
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
  return <span role="status" className={`app-status is-cloud is-${state}`} aria-label={label} title={[label, m.localOnly].join(' · ')}>{state !== 'open' ? m.statusShort(state) : null}</span>
}
