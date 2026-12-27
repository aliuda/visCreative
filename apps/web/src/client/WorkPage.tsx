import { ChapterList, WritingEditor, workMessages, type ChapterListHost, type WritingHost } from '@vis/writing-ui'
import type { MethodParams, NodeView, SessionSummary, TextProposal, WorkItemView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RpcError } from './rpc'
import { useChapterAdaptations, type ShotTarget } from './source-copies'
import type { ProjectSummary, SpaceConnection, SpaceView } from './space'
import { workChapters, workDocuments } from './work-docs'
import { BackupDialog, ExportDialog } from './work-export'
import { workExportMessages } from './work-export-messages'
import { workDocHost } from './writing-editor'

type ChapterUpdate = Omit<MethodParams<'writing.chapterUpdate'>, 'requestId' | 'nodeId' | 'expectedRevision'>

/** Shot -> Work: the chapter to open and the passage to show in it. */
/** suggestion: it is shown for the open suggestion on it, and not at all once that is decided */
export type PassageTarget = { workId: string; chapterId: string; quote: string; suggestion?: boolean }

const openKey = (workId: string) => `vis.work.open.${workId}`

type Adaptation = { conn: SpaceConnection; workId: string; chapter: { nodeId: string; title: string; revision: number } | null; projects: readonly ProjectSummary[]; flush(): Promise<boolean>; openProject(spaceId: string, target?: ShotTarget): void }

/**
 * The open document with a chapter's adaptations folded into the editor header, so the page keeps one bar. Documents
 * and chapters share this component, so promoting the open document never remounts its draft.
 */
function ChapterEditor({ host, adaptation }: { host: WritingHost; adaptation: Adaptation }) {
  const parts = useChapterAdaptations(adaptation)
  const { openProject } = adaptation
  const linked = useMemo((): WritingHost => ({
    ...host, shots: parts.shots,
    async openShot(shot) { if (shot.projectSpaceId) openProject(shot.projectSpaceId, { scriptNodeId: shot.scriptNodeId, shotId: shot.shotId }) },
  }), [host, parts.shots, openProject])
  return <>
    <WritingEditor host={linked} headerMeta={parts.meta} headerActions={parts.action} />
    {parts.dialog}
  </>
}

/**
 * RFC 0059 §2.4: one chapter at a time in the Phase 0 editor. Switching saves the draft first; a conflict holds the
 * switch with the conflict bar showing, so a draft is never dropped.
 */
export function WorkPage({ conn, view, proposals, updateProposals, session, items, queuePositions, release, openProject, passage, passageShown }: {
  conn: SpaceConnection
  view: SpaceView
  proposals: readonly TextProposal[]
  updateProposals(proposals: TextProposal[]): void
  session?: SessionSummary | undefined
  /** This work's work items: the slot state shows here instead of on a board */
  items: readonly WorkItemView[]
  queuePositions: Readonly<Record<string, number>>
  release(item: WorkItemView): Promise<unknown>
  /** RFC 0059 1B: Break into shots in… and the adaptations list lead into a project */
  openProject(spaceId: string, target?: ShotTarget): void
  /** RFC 0059 W2-1: a shot's passage to show, handed over once */
  passage?: PassageTarget | undefined
  passageShown(): void
}) {
  const m = useMessages(workMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const workId = view.space!.spaceId
  const docs = view.state.docs ?? new Map()
  const chapters = useMemo(() => workChapters(docs), [docs])
  const documents = useMemo(() => workDocuments(docs), [docs])
  const [openId, setOpenId] = useState<string | null>(() => { try { return localStorage.getItem(openKey(workId)) } catch { return null } })
  const [error, setError] = useState<unknown>(null)
  const flush = useRef<(() => Promise<boolean>) | null>(null)
  const bindFlush = useCallback((next: (() => Promise<boolean>) | null) => { flush.current = next }, [])
  // An open document that went away (deleted here or elsewhere) gives way to the first chapter
  const current = openId && docs.has(openId) ? openId : chapters[0]?.nodeId ?? documents[0]?.nodeId ?? null
  useEffect(() => {
    try { if (current) localStorage.setItem(openKey(workId), current) } catch { /* Preference storage unavailable */ }
  }, [workId, current])
  // The editor keeps the last full view it had, so evicting it from the small body cache never unmounts a draft
  const cached = current ? view.state.bodies.get(current) : undefined
  const shown = useRef<NodeView | undefined>(undefined)
  if (cached) shown.current = cached
  else if (shown.current?.nodeId !== current) shown.current = undefined
  const node = shown.current
  useEffect(() => {
    if (current && !cached) void conn.loadBody(current).catch(setError)
  }, [conn, current, cached])

  // Saving takes a moment. The last choice wins, also when it is the chapter that is open already.
  const choice = useRef(0)
  const openSuggestions = useRef(proposals)
  openSuggestions.current = proposals
  const open = useCallback(async (nodeId: string, suggestion = false) => {
    const chosen = ++choice.current
    if (nodeId === current) return
    const exists = () => conn.getView().state.docs?.has(nodeId) ?? false
    // A chapter that was just made is not listed yet
    const existed = exists()
    setError(null)
    try { if (flush.current && !await flush.current()) return }
    catch (cause) { setError(cause); return }
    if (chosen !== choice.current || existed && !exists() || suggestion && !openSuggestions.current.some(item => item.nodeId === nodeId)) return
    setOpenId(nodeId)
    setSource(previous => previous?.chapterId === nodeId ? previous : null)
  }, [conn, current])
  const [source, setSource] = useState<PassageTarget | null>(null)
  useEffect(() => {
    if (!passage || passage.workId !== workId) return
    setSource(passage)
    void open(passage.chapterId, passage.suggestion)
    passageShown()
  }, [passage, workId, open, passageShown])
  const sourceQuote = source && source.chapterId === node?.nodeId ? source.quote : undefined

  const call = useCallback(<M extends 'writing.chapterCreate' | 'writing.chapterPromote' | 'writing.chapterUpdate' | 'writing.chapterMove' | 'writing.chapterPublish' | 'writing.chapterDelete'>(method: M, params: Omit<MethodParams<M>, 'requestId'>) =>
    conn.rpc.call(method, { requestId: `writing-chapter-${crypto.randomUUID()}`, ...params } as MethodParams<M>), [conn])
  // Metadata edits reread and retry once after a conflict (AGENTS data rule)
  const withRevision = useCallback(async (nodeId: string, run: (expectedRevision: number) => Promise<unknown>) => {
    const revision = () => conn.getView().state.docs?.get(nodeId)?.chapter?.revision ?? 1
    try { await run(revision()) }
    catch (cause) {
      if (!(cause instanceof RpcError) || cause.code !== 'revision_conflict') throw cause
      await run((cause.data as { currentRevision?: number } | undefined)?.currentRevision ?? revision())
    }
  }, [conn])

  const host: ChapterListHost = {
    chapters, documents, openId: current,
    open: nodeId => { void open(nodeId) },
    async create(title) {
      const result = await call('writing.chapterCreate', { title, beforeNodeId: null })
      await open(result.nodeId)
    },
    async promote(nodeId) { await call('writing.chapterPromote', { nodeId, beforeNodeId: null }) },
    update: (nodeId, patch: ChapterUpdate) => withRevision(nodeId, expectedRevision => call('writing.chapterUpdate', { nodeId, expectedRevision, ...patch })),
    async move(nodeId, beforeNodeId) { await call('writing.chapterMove', { nodeId, beforeNodeId }) },
    async publish(nodeId, mark) {
      // The marker names a saved revision, so the open draft is saved first
      if (mark && nodeId === current && flush.current && !await flush.current()) return
      await withRevision(nodeId, expectedRevision => {
        const doc = conn.getView().state.docs?.get(nodeId)
        return call('writing.chapterPublish', { nodeId, expectedRevision, marker: mark && doc ? { revision: doc.revision, title: doc.title ?? '' } : null })
      })
    },
    async remove(nodeId) { await call('writing.chapterDelete', { nodeId }) },
  }

  const editorHost = useMemo(() => node ? workDocHost(conn, node, locale, bindFlush, proposals.filter(proposal => proposal.nodeId === node.nodeId), session, updateProposals, sourceQuote) : null,
    [conn, node, locale, bindFlush, proposals, session, updateProposals, sourceQuote])
  const busyItems = items.filter(item => item.status === 'in_progress')
  const chapter = current ? docs.get(current) : undefined
  const saveOpen = useCallback(async () => !flush.current || await flush.current(), [])
  const [dialog, setDialog] = useState<'export' | 'backup' | null>(null)
  const xm = useMessages(workExportMessages)
  const exportChapters = useMemo(() => chapters.map(item => ({ nodeId: item.nodeId, title: item.title ?? '' })), [chapters])

  return <div className="app-work-page">
    <ChapterList host={host} footer={<>
      <button disabled={!chapters.length} onClick={() => setDialog('export')}>{xm.exportButton}</button>
      <button onClick={() => setDialog('backup')}>{xm.backupButton}</button>
    </>} />
    <div className="app-work-editor">
      {dialog === 'export' ? <ExportDialog conn={conn} workId={workId} chapters={exportChapters} currentId={chapter?.chapter ? current : null} flush={saveOpen} close={() => setDialog(null)} /> : null}
      {dialog === 'backup' ? <BackupDialog conn={conn} flush={saveOpen} close={() => setDialog(null)} openWork={openProject} /> : null}
      {busyItems.length ? <div className="app-work-slots" role="status">{busyItems.map(item => <span key={item.workItemId}>
        <strong>{item.title}</strong>
        {item.waitingSlotSince !== null ? <span>{queuePositions[item.workItemId] ? m.waitingSlot(f.number(queuePositions[item.workItemId]!)) : m.waitingSlotUnknown}</span> : null}
        <button aria-label={m.releaseLabel(item.title)} onClick={() => { void release(item).catch(setError) }}>{m.release}</button>
      </span>)}</div> : null}
      {error ? <p role="alert" className="app-error">{describeError(error, locale)}</p> : null}
      {editorHost ? <ChapterEditor key={editorHost.node.nodeId} host={editorHost} adaptation={{ conn, workId, projects: view.projects, flush: saveOpen, openProject,
        chapter: chapter?.chapter && chapter.nodeId === editorHost.node.nodeId ? { nodeId: chapter.nodeId, title: chapter.title ?? '', revision: chapter.revision } : null }} />
        : current ? <div className="app-loading">{m.reading}</div>
        : <div className="app-work-empty">
          <h2>{m.emptyTitle}</h2>
          <p>{m.emptyHint}</p>
          <button className="is-primary" onClick={() => { void host.create(m.newChapterTitle(f.number(1))).catch(setError) }}>{m.addChapter}</button>
        </div>}
    </div>
  </div>
}
