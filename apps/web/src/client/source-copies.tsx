import type { MethodParams, MethodResult, NodeView, SourceCopyStatus } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { writingMessages, type PassageShot } from '@vis/writing-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RpcError } from './rpc'
import type { ProjectSummary, SpaceConnection } from './space'
import { sourceMessages } from './source-messages'

/**
 * RFC 0059 1B: where each pinned source copy in the open project stands against its work. Read on open, after a
 * reconnect, when copies come and go, on writing.workChanged (it names a chapter, never its text) and on
 * events.spacesChanged, which is how a work's deletion or restore arrives.
 */
export function useSourceStatus(conn: SpaceConnection, spaceId: string | undefined, ready: boolean, nodes: readonly NodeView[]) {
  const [copies, setCopies] = useState<ReadonlyMap<string, SourceCopyStatus>>(new Map())
  const copyKey = useMemo(() => nodes.filter(node => node.source).map(node => node.nodeId).sort().join(','), [nodes])
  const read = useRef(0)
  const refresh = useCallback(() => {
    if (!spaceId || !ready) return
    const seq = ++read.current
    conn.rpc.call<MethodResult<'writing.sourceStatus'>>('writing.sourceStatus', {}).then(result => {
      if (seq === read.current && conn.getView().space?.spaceId === spaceId) setCopies(new Map(result.copies.map(copy => [copy.nodeId, copy])))
    }).catch(() => { /* A stale badge is harmless; the next change or reconnect reads again */ })
  }, [conn, spaceId, ready])
  useEffect(() => {
    setCopies(new Map())
    if (copyKey) refresh()
  }, [refresh, copyKey])
  useEffect(() => {
    if (!copyKey) return
    // A work deleted or restored changes every copy's state without a chapter event; the sequence guard keeps the newest
    const offNotification = conn.onNotification?.(method => { if (method === 'writing.workChanged' || method === 'events.spacesChanged') refresh() })
    const offOpen = conn.onOpen?.(refresh)
    return () => { offNotification?.(); offOpen?.() }
  }, [conn, refresh, copyKey])
  return { copies, refresh }
}

type DiffLine = { kind: 'same' | 'added' | 'removed'; text: string }

/** A line diff by longest common subsequence; past the size limit it shows the two texts as one replacement. */
export function lineDiff(before: string, after: string, limit = 4_000_000): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length, endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }
  const head = a.slice(0, start).map(text => ({ kind: 'same' as const, text }))
  const tail = a.slice(endA).map(text => ({ kind: 'same' as const, text }))
  const x = a.slice(start, endA), y = b.slice(start, endB)
  if (x.length * y.length > limit) {
    return [...head, ...x.map(text => ({ kind: 'removed' as const, text })), ...y.map(text => ({ kind: 'added' as const, text })), ...tail]
  }
  const width = y.length + 1
  const table = new Uint32Array((x.length + 1) * width)
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) {
      table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
    }
  }
  const middle: DiffLine[] = []
  let i = 0, j = 0
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { middle.push({ kind: 'same', text: x[i]! }); i++; j++ }
    else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) middle.push({ kind: 'removed', text: x[i++]! })
    else middle.push({ kind: 'added', text: y[j++]! })
  }
  while (i < x.length) middle.push({ kind: 'removed', text: x[i++]! })
  while (j < y.length) middle.push({ kind: 'added', text: y[j++]! })
  return [...head, ...middle, ...tail]
}

/** Unchanged runs fold to their edges so a long chapter shows what moved. */
function foldDiff(lines: DiffLine[], context = 2) {
  const keep = lines.map(line => line.kind !== 'same')
  const shown = lines.map((_, index) => lines.slice(Math.max(0, index - context), index + context + 1).some((_, offset) => keep[Math.max(0, index - context) + offset]))
  const rows: Array<DiffLine | { kind: 'fold'; count: number }> = []
  lines.forEach((line, index) => {
    if (shown[index]) rows.push(line)
    else {
      const last = rows[rows.length - 1]
      if (last?.kind === 'fold') last.count++
      else rows.push({ kind: 'fold', count: 1 })
    }
  })
  return rows
}

function useDialog() {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])
  return ref
}

function scriptRevision(node: NodeView | undefined) {
  return node?.slots.find(slot => slot.slotKey === 'main')?.revision
}

/** Compare a copy with the work's newer text, pin the newer text beside it, and move the shots that still match. */
export function SourceCompareDialog({ conn, copy, statuses, nodes, close, focus }: {
  conn: SpaceConnection
  copy: NodeView
  statuses: ReadonlyMap<string, SourceCopyStatus>
  nodes: ReadonlyMap<string, NodeView>
  close(): void
  focus(nodeId: string): void
}) {
  const m = useMessages(sourceMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const dialog = useDialog()
  const [compared, setCompared] = useState<MethodResult<'writing.compare'> | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [notice, setNotice] = useState('')
  // One pin per dialog: a retried click replays the same receipt instead of pinning twice
  const pinRequest = useMemo(() => `source-refresh-${crypto.randomUUID()}`, [])
  const pendingRebind = useRef<{ key: string; params: MethodParams<'writing.rebind'> } | null>(null)
  const load = useCallback(async () => {
    setError(null)
    try {
      const result = await conn.rpc.call<MethodResult<'writing.compare'>>('writing.compare', { nodeId: copy.nodeId })
      setCompared(result)
      setSelected(new Set(result.shots.filter(shot => shot.status === 'unique').map(shot => shot.shotId)))
    } catch (cause) { setError(cause) }
  }, [conn, copy.nodeId])
  useEffect(() => { void load() }, [load])
  const source = copy.source!
  // A copy of the newer revision already on the canvas is the rebind target; refreshing again would only duplicate it
  const target = compared ? [...statuses.values()].find(status => status.chapterId === source.chapterId && status.workId === source.workId && status.sourceRevision === compared.newer.revision && status.nodeId !== copy.nodeId) : undefined
  const [pinned, setPinned] = useState<{ nodeId: string } | null>(null)
  const targetId = pinned?.nodeId ?? target?.nodeId
  const rows = useMemo(() => compared ? foldDiff(lineDiff(compared.pinned.body, compared.newer.body)) : [], [compared])
  const changed = rows.some(row => row.kind === 'added' || row.kind === 'removed')

  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice('')
    try { await action() } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  const pin = async () => {
    const result = await conn.rpc.call<MethodResult<'writing.pinChapter'>>('writing.pinChapter', { requestId: pinRequest, workId: source.workId, chapterId: source.chapterId, revision: compared!.newer.revision, placeNear: copy.nodeId })
    // Set before any move: if the move then fails, the dialog offers moving to this copy instead of pinning again
    setPinned({ nodeId: result.nodeId })
    focus(result.nodeId)
    return { nodeId: result.nodeId, notice: m.refreshed(f.number(result.sourceRevision)) }
  }
  const refresh = () => run(async () => { setNotice((await pin()).notice) })
  // Two calls, in order, each with its own receipt: pinning stays its own step even when one click asks for both
  const pinAndMove = () => run(async () => {
    const pinnedCopy = await pin()
    setNotice(pinnedCopy.notice)
    setNotice(`${pinnedCopy.notice} ${await moveShots(pinnedCopy.nodeId)}`)
  })
  const rebind = () => run(async () => { setNotice(await moveShots(targetId!)) })
  const moveShots = async (toNodeId: string) => {
    const shots = compared!.shots.filter(shot => shot.status === 'unique' && selected.has(shot.shotId)).map(shot => ({ scriptNodeId: shot.scriptNodeId, shotId: shot.shotId }))
    const key = JSON.stringify([toNodeId, shots])
    const fresh = (): MethodParams<'writing.rebind'> => ({
      requestId: `source-rebind-${crypto.randomUUID()}`, fromNodeId: copy.nodeId, toNodeId, shots,
      expectedRevisions: Object.fromEntries([...new Set(shots.map(shot => shot.scriptNodeId))].flatMap(id => {
        const revision = scriptRevision(conn.getView().state.nodes.get(id) ?? nodes.get(id))
        return revision === undefined ? [] : [[id, revision]]
      })),
    })
    // Retrying the same selection after a lost response resends the exact request, so the receipt answers it; a
    // changed selection or target is a new action
    if (pendingRebind.current?.key !== key) pendingRebind.current = { key, params: fresh() }
    const send = () => conn.rpc.call<MethodResult<'writing.rebind'>>('writing.rebind', pendingRebind.current!.params)
    let result: MethodResult<'writing.rebind'>
    // A script edited meanwhile: reread once and retry as a new request, then the statuses are read again (AGENTS data rule)
    try { result = await send() }
    catch (cause) {
      if (!(cause instanceof RpcError) || cause.code !== 'revision_conflict') throw cause
      await conn.refreshNodes([...new Set(shots.map(shot => shot.scriptNodeId))])
      pendingRebind.current = { key, params: fresh() }
      result = await send()
    }
    pendingRebind.current = null
    await load()
    return m.rebound(f.number(result.rebound))
  }
  const scriptTitle = (id: string) => nodes.get(id)?.title ?? m.untitledScript
  const movable = compared?.shots.filter(shot => shot.status === 'unique' && selected.has(shot.shotId)).length ?? 0

  return <dialog ref={dialog} className="vis-dialog app-source-dialog" aria-label={m.compareTitle(copy.title ?? '')} onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <header className="vis-dialog-header"><h2>{m.compareTitle(copy.title ?? '')}</h2>{compared ? <span>{m.revisions(f.number(compared.pinned.revision), f.number(compared.newer.revision))}</span> : null}</header>
    <div className="vis-dialog-body">
      {!compared && !error ? <p role="status">{m.comparing}</p> : null}
      {compared ? <>
        {changed ? <div className="app-source-diff" role="region" aria-label={m.revisions(f.number(compared.pinned.revision), f.number(compared.newer.revision))}>
          {rows.map((row, index) => row.kind === 'fold'
            ? <div key={index} className="is-fold">⋯</div>
            : <div key={index} className={`is-${row.kind}`}><span aria-hidden="true">{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ' '}</span>{row.text || ' '}</div>)}
        </div> : <p>{m.noTextChange}</p>}
        <h3>{m.shotsTitle}</h3>
        {compared.shots.length ? <ul className="app-source-shots">{compared.shots.map(shot => <li key={`${shot.scriptNodeId}:${shot.shotId}`} className={`is-${shot.status}`}>
          <label><input type="checkbox" disabled={shot.status !== 'unique' || busy} checked={shot.status === 'unique' && selected.has(shot.shotId)} onChange={event => {
            const next = new Set(selected)
            if (event.target.checked) next.add(shot.shotId)
            else next.delete(shot.shotId)
            setSelected(next)
          }} /><span>{m.shotLabel(scriptTitle(shot.scriptNodeId), shot.quote)}</span></label>
          <small>{m[shot.status]}</small>
        </li>)}</ul> : <p>{m.noShots}</p>}
        {compared.shots.length ? <p className="app-source-hint">{m.rebindHint}</p> : null}
      </> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {error ? <p role="alert" className="app-error">{describeError(error, locale)}</p> : null}
    </div>
    <footer className="vis-dialog-footer">
      <button disabled={busy} onClick={close}>{m.close}</button>
      {compared && !targetId ? movable
        ? <>
          <button disabled={busy} onClick={() => void refresh()}>{m.pinOnly(f.number(compared.newer.revision))}</button>
          <button className="is-primary" disabled={busy} onClick={() => void pinAndMove()}>{m.pinAndMove(f.number(compared.newer.revision), f.number(movable))}</button>
        </>
        : <button className="is-primary" disabled={busy} onClick={() => void refresh()}>{m.refresh(f.number(compared.newer.revision))}</button> : null}
      {/* Nothing quotes this copy: there is nothing to move, so no move action at all */}
      {compared && targetId && compared.shots.length ? <button className="is-primary" disabled={busy || !movable} onClick={() => void rebind()}>{m.rebind(f.number(movable))}</button> : null}
    </footer>
  </dialog>
}

/** Confirmation before a project can read a work: attaching is the author's decision, never an Agent's. */
export function AttachWorkDialog({ conn, workId, workName, project, close, attached }: { conn: SpaceConnection; workId: string; workName: string; project: { spaceId: string; name: string }; close(): void; attached(): void }) {
  const m = useMessages(sourceMessages)
  const { locale } = useLocale()
  const dialog = useDialog()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  return <dialog ref={dialog} className="vis-dialog app-source-dialog is-small" aria-label={m.stepAttach} onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <div className="vis-dialog-body"><p>{m.attachConfirm(workName, project.name)}</p>
      {error ? <p role="alert" className="app-error">{describeError(error, locale)}</p> : null}</div>
    <footer className="vis-dialog-footer">
      <button disabled={busy} onClick={close}>{m.cancel}</button>
      <button className="is-primary" disabled={busy} onClick={() => {
        setBusy(true); setError(null)
        conn.rpc.call('writing.attach', { projectSpaceId: project.spaceId, workId }).then(attached, cause => { setError(cause); setBusy(false) })
      }}>{m.attach}</button>
    </footer>
  </dialog>
}

type AdaptStep = 'attach' | 'pin' | 'send' | 'done'
type AdaptRun = {
  base: string; projectSpaceId: string; sessionId: string; sessionTitle: string; script: { nodeId: string; title: string } | null
  chapterId: string; revision: number; attach: boolean; step: AdaptStep; copy?: { nodeId: string; slotId: string; sourceRevision: number }
}
const runKey = (workId: string, chapterId: string) => `vis.adapt.${workId}.${chapterId}`
function readRun(workId: string, chapterId: string): AdaptRun | null {
  try {
    const raw = sessionStorage.getItem(runKey(workId, chapterId))
    return raw ? JSON.parse(raw) as AdaptRun : null
  } catch { return null }
}
function writeRun(workId: string, run: AdaptRun | null, chapterId: string) {
  try {
    if (run) sessionStorage.setItem(runKey(workId, chapterId), JSON.stringify(run))
    else sessionStorage.removeItem(runKey(workId, chapterId))
  } catch { /* Session storage unavailable: the run still works, it only cannot resume after a reload */ }
}

/** The Agent-facing task: the copy is the passage, its node and pinned revision are the reference. */
function adaptTask(run: AdaptRun, chapterTitle: string) {
  const script = run.script ? `the script ${run.script.nodeId} ${JSON.stringify(run.script.title)}` : 'a new script node'
  return `Writing task: shots\nnodeId: ${run.copy!.nodeId}\nslotId: ${run.copy!.slotId}\nChapter: ${JSON.stringify(chapterTitle)}\nRead the writing and script guides. Break this source copy, a pinned revision of a chapter in an attached work, into shots in ${script}. Put source: { nodeId: ${JSON.stringify(run.copy!.nodeId)}, quote } on every shot using an exact unique passage quote. The copy cannot be edited.`
}

/**
 * Break into shots in…, from the work page: attach (confirmed here), pin, then send to a session in the chosen
 * project. Each step's request ID derives from one base, so Retry and Resume replay receipts instead of repeating work.
 */
export function BreakIntoShotsDialog({ conn, workId, chapter, projects, close, openProject }: {
  conn: SpaceConnection
  workId: string
  chapter: { nodeId: string; title: string; revision: number }
  projects: readonly ProjectSummary[]
  close(): void
  openProject(spaceId: string): void
}) {
  const m = useMessages(sourceMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const dialog = useDialog()
  const candidates = projects.filter(project => project.kind !== 'work')
  const [run, setRun] = useState<AdaptRun | null>(() => readRun(workId, chapter.nodeId))
  const resumable = useRef(!!run && run.step !== 'done')
  // With one project there is nothing to choose; attaching it still waits for the author's own tick below
  const [projectId, setProjectId] = useState(run?.projectSpaceId ?? (candidates.length === 1 ? candidates[0]!.spaceId : ''))
  const [targets, setTargets] = useState<MethodResult<'writing.adaptTargets'> | null>(null)
  const [sessionId, setSessionId] = useState(run?.sessionId ?? '')
  const [scriptId, setScriptId] = useState(run?.script?.nodeId ?? '')
  const [confirmAttach, setConfirmAttach] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const project = candidates.find(item => item.spaceId === projectId)

  useEffect(() => {
    setTargets(null)
    if (!projectId || run) return
    let live = true
    conn.rpc.call<MethodResult<'writing.adaptTargets'>>('writing.adaptTargets', { projectSpaceId: projectId, workId }).then(result => {
      if (!live) return
      setTargets(result)
      setSessionId(current => result.sessions.some(session => session.sessionId === current) ? current : result.sessions[0]?.sessionId ?? '')
      setScriptId(current => result.scripts.some(script => script.nodeId === current) ? current : '')
    }, cause => { if (live) setError(cause) })
    return () => { live = false }
  }, [conn, projectId, workId, run])

  const save = (next: AdaptRun | null) => { writeRun(workId, next, chapter.nodeId); setRun(next) }
  const advance = async (start: AdaptRun) => {
    setBusy(true); setError(null)
    let current = start
    try {
      if (current.step === 'attach') {
        if (current.attach) await conn.rpc.call('writing.attach', { projectSpaceId: current.projectSpaceId, workId })
        current = { ...current, step: 'pin' }; save(current)
      }
      if (current.step === 'pin') {
        const pinned = await conn.rpc.call<MethodResult<'writing.pinChapter'>>('writing.pinChapter', { requestId: `${current.base}:pin`, spaceId: current.projectSpaceId, workId, chapterId: current.chapterId, revision: current.revision })
        current = { ...current, step: 'send', copy: { nodeId: pinned.nodeId, slotId: pinned.slotId, sourceRevision: pinned.sourceRevision } }; save(current)
      }
      if (current.step === 'send') {
        await conn.rpc.call('session.sendMessage', { requestId: `${current.base}:send`, spaceId: current.projectSpaceId, sessionId: current.sessionId, text: adaptTask(current, chapter.title),
          refs: [{ nodeId: current.copy!.nodeId, slotId: current.copy!.slotId, versionPolicy: 'pinned', pinnedRevision: 1 }], source: 'task' })
        current = { ...current, step: 'done' }; save(current)
      }
      resumable.current = false
    } catch (cause) { setError(cause) } finally { setBusy(false) }
  }
  const start = () => {
    if (!project || !targets || !sessionId) return
    const script = targets.scripts.find(item => item.nodeId === scriptId)
    const initial: AdaptRun = {
      base: `adapt-${crypto.randomUUID()}`, projectSpaceId: project.spaceId, sessionId,
      sessionTitle: targets.sessions.find(item => item.sessionId === sessionId)?.title ?? '',
      script: script ? { nodeId: script.nodeId, title: script.title ?? m.untitledScript } : null,
      chapterId: chapter.nodeId, revision: chapter.revision, attach: !targets.attached, step: 'attach',
    }
    // Stored before the first call: a reload while it is in flight resumes with the same base, so the pin and the
    // message replay their receipts instead of making a second copy or sending twice
    save(initial)
    void advance(initial)
  }
  const finish = () => { if (run?.step === 'done') save(null); close() }
  const steps: AdaptStep[] = ['attach', 'pin', 'send', 'done']
  const label = { attach: m.stepAttach, pin: m.stepPin, send: m.stepSend, done: m.stepDone }

  return <dialog ref={dialog} className="vis-dialog app-source-dialog" aria-label={m.breakTitle(chapter.title)} onCancel={event => { event.preventDefault(); if (!busy) finish() }}>
    <header className="vis-dialog-header"><h2>{m.breakTitle(chapter.title)}</h2></header>
    <div className="vis-dialog-body app-adapt-body">
      {run ? <>
        {resumable.current && !busy ? <p>{m.interrupted}</p> : null}
        <ol className="app-adapt-steps">{steps.filter(step => step !== 'attach' || run.attach).map(step => {
          const index = steps.indexOf(step), at = steps.indexOf(run.step)
          const state = index < at || run.step === 'done' ? 'done' : index === at ? (error ? 'failed' : busy ? 'running' : 'waiting') : 'waiting'
          return <li key={step} className={`is-${state}`}>{label[step]}{state === 'failed' ? ` · ${m.stepFailed}` : ''}</li>
        })}</ol>
        {run.step === 'done' ? <p role="status">{m.sent(run.sessionTitle)}</p> : null}
      </> : <>
        {candidates.length ? <label className="app-adapt-field"><span>{m.project}</span>
          <select value={projectId} disabled={busy} onChange={event => { setError(null); setConfirmAttach(false); setProjectId(event.target.value) }}>
            <option value="" disabled>{m.chooseProject}</option>
            {candidates.map(item => <option key={item.spaceId} value={item.spaceId}>{item.name}</option>)}
          </select></label> : <p>{m.noProjects}</p>}
        {targets && project ? <>
          {!targets.attached ? <label className="app-adapt-check"><input type="checkbox" checked={confirmAttach} onChange={event => setConfirmAttach(event.target.checked)} /><span>{m.attachHere(project.name)}</span></label> : null}
          {!targets.attached && !confirmAttach ? <p className="app-source-hint">{m.attachNeeded}</p> : null}
          {targets.sessions.length ? <label className="app-adapt-field"><span>{m.session}</span>
            <select value={sessionId} onChange={event => setSessionId(event.target.value)}>
              {targets.sessions.map(session => <option key={session.sessionId} value={session.sessionId}>{session.title}</option>)}
            </select></label> : <p className="app-adapt-missing">{m.noSessions}<button onClick={() => { finish(); openProject(project.spaceId) }}>{m.openProject(project.name)}</button></p>}
          <label className="app-adapt-field"><span>{m.script}</span>
            <select value={scriptId} onChange={event => setScriptId(event.target.value)}>
              <option value="">{m.newScript}</option>
              {targets.scripts.map(script => <option key={script.nodeId} value={script.nodeId}>{script.title ?? m.untitledScript}</option>)}
            </select></label>
          <p className="app-source-hint">{m.pinsRevision(f.number(chapter.revision))}</p>
        </> : null}
      </>}
      {error ? <p role="alert" className="app-error">{describeError(error, locale)}</p> : null}
    </div>
    <footer className="vis-dialog-footer">
      {run && run.step !== 'done' ? <span className="app-dialog-aside"><button disabled={busy} onClick={() => { save(null); resumable.current = false; setError(null) }}>{m.discard}</button></span> : null}
      <button disabled={busy} onClick={finish}>{m.close}</button>
      {run && run.step !== 'done' ? <button className="is-primary" disabled={busy} onClick={() => void advance(run)}>{error ? m.retry : resumable.current ? m.resume : m.retry}</button> : null}
      {run?.step === 'done' ? <button className="is-primary" onClick={() => { const id = run.projectSpaceId; finish(); openProject(id) }}>{m.openProject(candidates.find(item => item.spaceId === run.projectSpaceId)?.name ?? '')}</button> : null}
      {!run ? <button className="is-primary" disabled={busy || !targets || !sessionId || (!targets.attached && !confirmAttach)} onClick={start}>{m.start}</button> : null}
    </footer>
  </dialog>
}

export type ShotTarget = { scriptNodeId: string; shotId: string }

/**
 * The open chapter's adaptations as pieces of its editor: the projects adapting it (only when there are any), the Break
 * into shots action with its dialog, and the shots that quote it. A document that is not a chapter has none.
 */
export function useChapterAdaptations({ conn, workId, chapter, projects, flush, openProject }: {
  conn: SpaceConnection
  workId: string
  chapter: { nodeId: string; title: string; revision: number } | null
  projects: readonly ProjectSummary[]
  flush(): Promise<boolean>
  openProject(spaceId: string, target?: ShotTarget): void
}) {
  const m = useMessages(sourceMessages)
  const w = useMessages(writingMessages)
  const f = useFormat()
  const chapterId = chapter?.nodeId
  const [copies, setCopies] = useState<MethodResult<'writing.adaptations'>['copies']>([])
  const [adapting, setAdapting] = useState<{ revision: number } | null>(null)
  const [seq, setSeq] = useState(0)
  // Another document's copies never show beside this one; a refresh keeps the list it replaces
  useEffect(() => { setCopies([]) }, [chapterId])
  // Projects change elsewhere without telling this work, so coming back to the window reads again
  useEffect(() => {
    const refresh = () => setSeq(value => value + 1)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  useEffect(() => {
    let live = true
    if (!chapterId) return
    conn.rpc.call<MethodResult<'writing.adaptations'>>('writing.adaptations', { chapterId }).then(result => { if (live) setCopies(result.copies) }, () => { /* The list is informational; a failed read leaves it as it was */ })
    return () => { live = false }
  }, [conn, chapterId, seq])
  const byProject = useMemo(() => {
    const grouped = new Map<string, { name: string; revisions: number[]; unavailable: boolean; omitted: number }>()
    for (const copy of copies) {
      const entry = grouped.get(copy.projectSpaceId) ?? { name: copy.projectName, revisions: [], unavailable: false, omitted: 0 }
      entry.revisions.push(copy.sourceRevision)
      entry.unavailable ||= !!copy.shotsUnavailable
      entry.omitted += copy.shotsOmitted ?? 0
      grouped.set(copy.projectSpaceId, entry)
    }
    return [...grouped.entries()]
  }, [copies])
  const shots = useMemo(() => copies.flatMap(copy => (copy.shots ?? []).map((shot): PassageShot => ({
    projectSpaceId: copy.projectSpaceId, sourceRevision: copy.sourceRevision, scriptNodeId: shot.scriptNodeId, shotId: shot.shotId, quote: shot.quote,
    label: w.projectShotMarker(copy.projectName, shot.scriptTitle ?? m.untitledScript, f.number(shot.shotNumber)),
  }))), [copies, w, m, f])
  if (!chapter) return { meta: null, action: null, dialog: null, shots: [] }
  return {
    shots,
    meta: byProject.length ? <span className="app-work-adaptations">
      <span>{m.adaptations}</span>
      {byProject.map(([spaceId, entry]) => <span key={spaceId} className="app-work-adaptation">
        <button aria-label={m.openProject(entry.name)} onClick={() => { void flush().then(saved => { if (saved) openProject(spaceId) }, () => { /* The editor shows why the draft was not saved */ }) }}>
          {m.adaptationLabel(entry.name, [...new Set(entry.revisions)].sort((a, b) => a - b).map(revision => f.number(revision)).join(m.revisionJoin))}
        </button>
        {entry.unavailable ? <span title={m.shotsUnavailableHint}>{m.shotsUnavailable}</span> : null}
        {entry.omitted ? <span>{m.shotsOmitted(f.number(entry.omitted))}</span> : null}
      </span>)}
    </span> : null,
    action: <button onClick={() => {
      // The pin names a saved revision, so the open draft is saved first
      void flush().then(saved => { if (saved) setAdapting({ revision: conn.getView().state.docs?.get(chapter.nodeId)?.revision ?? chapter.revision }) })
    }}>{m.breakIntoShots}</button>,
    dialog: adapting ? <BreakIntoShotsDialog conn={conn} workId={workId} chapter={{ ...chapter, revision: adapting.revision }} projects={projects}
      close={() => { setAdapting(null); setSeq(value => value + 1) }} openProject={openProject} /> : null,
  }
}
