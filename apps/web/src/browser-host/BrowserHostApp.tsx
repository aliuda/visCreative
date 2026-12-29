import { detectLocale, LocaleProvider, messagesFor, useMessages, type Locale } from '@vis/ui-kit'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Notice } from '../client/actions'
import { CloudCanvasWorkspace, CloudEndedCard } from '../client/CloudCanvas'
import { WEBSITE_HOST } from '../client/cloud-capabilities'
import { cloudCanvasMessages } from '../client/cloud-canvas-messages'
import type { CommentTarget } from '../client/CollaborationUI'
import { messages } from '../client/messages'
import { refLabel } from '../client/node-labels'
import { NoticeStack } from '../client/NoticeStack'
import type { SpaceConnection } from '../client/space'
import { createWebsiteUploadClient, type UploadClient } from '../client/upload-client'
import type { HostFragment, HostLocale, ParentBridge } from './bridge'
import { createProjectNotices } from './notices'
import { createBrowserSession } from './session'
import type { HostedTelemetry } from './telemetry'
import { TelemetryButton, TelemetryConsentBar } from './TelemetryConsent'

const toLocale = (locale: HostLocale): Locale => locale === 'en' ? 'en' : 'zh-CN'

export function BrowserHostApp({ fragment, bridge, telemetry, onMounted, buildCommit }: { fragment: HostFragment; bridge: ParentBridge; telemetry: HostedTelemetry; onMounted(): void; buildCommit?: string | undefined }) {
  const [locale, setLocale] = useState(() => toLocale(fragment.locale))
  const localeRef = useRef(locale)
  localeRef.current = locale
  useEffect(() => {
    document.documentElement.lang = locale
    document.title = messagesFor(messages, locale).appTitle
  }, [locale])
  const [target, setTarget] = useState<CommentTarget>({ threadId: fragment.threadId, review: fragment.review, seq: 1 })
  const [session] = useState(() => createBrowserSession({
    projectId: fragment.projectId, getLocale: () => localeRef.current, buildCommit,
    onConnection: (state, reason) => bridge.post({ v: 1, type: 'connection', state, ...(reason ? { reason } : {}) }),
    onReloadRequired: () => bridge.post({ v: 1, type: 'reload-required' }),
    onFirstConnection: telemetry.connected,
  }))
  const state = useSyncExternalStore(session.subscribe, session.getState)
  // Usage moves when an upload or a timeline export settles; the parent refreshes its storage meter, nothing else
  // crosses the frame. Work that settles after access ended says nothing.
  const usageChanged = useCallback(() => { if (session.getState().connection !== 'ended') bridge.post({ v: 1, type: 'usage-changed' }) }, [bridge, session])
  const uploads = useMemo(() => createWebsiteUploadClient(fragment.projectId, { onUsageChanged: usageChanged }), [fragment.projectId, usageChanged])
  // The parent allows this path; lost access sends the author to their teams there.
  const openTeams = useCallback(() => bridge.post({ v: 1, type: 'navigate', path: '/account/teams' }), [bridge])
  useEffect(() => {
    const off = bridge.listen(message => {
      if (message.type === 'locale') setLocale(toLocale(message.locale))
      else setTarget(previous => ({ threadId: message.threadId, review: message.review, seq: previous.seq + 1 }))
    })
    bridge.post({ v: 1, type: 'ready' })
    telemetry.startup('succeeded', performance.now())
    onMounted()
    bridge.post({ v: 1, type: 'connection', state: 'connecting' })
    session.start()
    return () => { off(); session.dispose() }
  }, [bridge, session, telemetry, onMounted])
  // Report only real changes, so a target the parent just sent is not echoed back to it. The author's own choice also
  // becomes the target under the same seq: it is not reapplied now, but it reopens once a reconnect has the project back.
  const lastTarget = useRef(`${fragment.threadId}:${fragment.review}`)
  const onTargetChange = useCallback((next: { threadId: string | null; review: boolean }) => {
    const key = `${next.threadId}:${next.review}`
    if (key === lastTarget.current) return
    lastTarget.current = key
    setTarget(previous => ({ ...next, seq: previous.seq }))
    bridge.post({ v: 1, type: 'target', ...next })
  }, [bridge])
  useEffect(() => { lastTarget.current = `${target.threadId}:${target.review}` }, [target])

  const [projectNotices] = useState(() => createProjectNotices({ ended: () => session.getState().connection === 'ended' }))
  const notices = useSyncExternalStore(projectNotices.subscribe, projectNotices.getSnapshot)
  // Access ended: drop every notice and the deep link, so nothing of the project stays on the page.
  useEffect(() => {
    if (state.connection !== 'ended') return
    projectNotices.clear()
    setTarget(previous => ({ threadId: null, review: false, seq: previous.seq + 1 }))
  }, [state.connection, projectNotices])

  return <LocaleProvider locale={locale} setLocale={next => setLocale(next ?? detectLocale())}>
    <div className="app">
      <TelemetryConsentBar telemetry={telemetry} />
      <main className="app-main">
        {state.conn
          ? <BrowserWorkspace conn={state.conn} uploads={uploads} notify={projectNotices.notify} onReconnect={session.reconnect}
            reconnecting={state.pending} target={target} onTargetChange={onTargetChange} onUsageChanged={usageChanged} onExportEnded={telemetry.exported} onOpenTeams={bridge.embedded ? openTeams : undefined} />
          : state.connection === 'ended' ? <div className="app-workspace"><CloudEndedCard ended="access_ended" onOpenTeams={bridge.embedded ? openTeams : undefined} /></div>
          : <ConnectingNotice />}
      </main>
      <TelemetryButton telemetry={telemetry} />
      <Notices notices={notices} onDismiss={projectNotices.dismiss} />
    </div>
  </LocaleProvider>
}

type WorkspaceProps = {
  conn: SpaceConnection
  uploads: UploadClient
  notify(notice: Omit<Notice, 'id'>): void
  onReconnect(): void
  reconnecting: boolean
  target: CommentTarget
  onTargetChange(target: { threadId: string | null; review: boolean }): void
  onUsageChanged(): void
  onExportEnded: HostedTelemetry['exported']
  onOpenTeams?: (() => void) | undefined
}

/**
 * One workspace for the project across its connections: a reconnect keeps open editors and their drafts (W4 §6.4), and
 * lost access, signing out or a downgrade closes them inside the workspace.
 */
function BrowserWorkspace({ conn, uploads, notify, onReconnect, reconnecting, target, onTargetChange, onUsageChanged, onExportEnded, onOpenTeams }: WorkspaceProps) {
  const shell = useMessages(messages)
  const nodeLabel = useCallback((node: Parameters<typeof refLabel>[0]) => refLabel(node, shell), [shell])
  return <CloudCanvasWorkspace conn={conn} host={WEBSITE_HOST} uploadClient={uploads} notify={notify} nodeLabel={nodeLabel}
    onReconnect={onReconnect} reconnecting={reconnecting} target={target} onTargetChange={onTargetChange} onUsageChanged={onUsageChanged} onExportEnded={onExportEnded} onOpenTeams={onOpenTeams} />
}

function ConnectingNotice() {
  const m = useMessages(cloudCanvasMessages)
  return <div className="app-loading">{m.connecting}</div>
}

function Notices({ notices, onDismiss }: { notices: readonly Notice[]; onDismiss(id: number): void }) {
  const m = useMessages(messages)
  return <NoticeStack notices={notices} copyLabel={m.copyDraft} closeLabel={m.close} closeName={m.closeNotice} onDismiss={onDismiss} />
}
