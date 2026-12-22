import { useEffect, useId, useRef, useState } from 'react'
import type { InterchangeFormat, InterchangeOutput } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { TimelineInterchangeHost } from './types'
import { interchangeMessages } from './interchange-messages'
import { activeInterchange, interchangeFormats, interchangeOutcome, recallFolder, rememberFolder, type InterchangeRun } from './model/interchange'
import { exportCancelled } from './model/export'

/**
 * RFC 0058 1.4: one dialog for the editable export: a folder, an optional reference render, then progress with Cancel
 * and a short result. `prepare` saves the draft and returns the committed revision, or undefined when it cannot; the
 * dialog then closes so the editor's own save or conflict message is in view. `followTaskId` opens on that task: the
 * result of an export that finished while the dialog was closed, or one still running.
 */
export function InterchangeDialog({ host, prepare, onClose, followTaskId }: { host: TimelineInterchangeHost; prepare(): Promise<number | undefined>; onClose(): void; followTaskId?: string | undefined }) {
  const m = useMessages(interchangeMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const titleId = useId()
  const formats = useRef(interchangeFormats()).current
  // The (OTIO) names hold only while OTIO is the one format offered
  const neutral = formats.length > 1
  const [chosenFormat, setFormat] = useState<InterchangeFormat>(formats[0]?.format ?? 'otio')
  const [folder, setFolder] = useState(recallFolder)
  const [folderNote, setFolderNote] = useState<{ kind: 'unsupported' } | { kind: 'error'; error: unknown } | null>(null)
  const [referenceRender, setReferenceRender] = useState(false)
  // Reopened on a task (followed, or the export still running), the dialog shows that one
  const [taskId, setTaskId] = useState<string | null>(() => followTaskId ?? activeInterchange(host.tasks)?.taskId ?? null)
  const [run, setRun] = useState<InterchangeRun>(() => {
    if (!taskId) return { kind: 'idle' }
    return interchangeOutcome(host.tasks.find(task => task.taskId === taskId)) ?? { kind: 'running' }
  })
  const [picking, setPicking] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [copied, setCopied] = useState(false)
  const [revealNote, setRevealNote] = useState(false)
  const dialog = useRef<HTMLDivElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const pathInput = useRef<HTMLInputElement>(null)
  const scrollPathEnd = useRef(false)
  const tracked = taskId ? host.tasks.find(task => task.taskId === taskId) : undefined

  // The task's own transitions end a followed run too, so a reopened dialog finishes without the original promise
  const outcome = run.kind === 'running' ? interchangeOutcome(tracked) : undefined
  useEffect(() => { if (outcome) setRun(outcome) }, [outcome?.kind, tracked?.status])
  // Export is disabled until a folder is chosen and a disabled button takes no focus, so the form starts at the path
  useEffect(() => { (run.kind === 'idle' ? pathInput : primary).current?.focus() }, [run.kind])
  // A picked path shows its end, the folder just chosen, rather than the drive and the first folders
  useEffect(() => {
    if (!scrollPathEnd.current || !pathInput.current) return
    scrollPathEnd.current = false
    pathInput.current.scrollLeft = pathInput.current.scrollWidth
  }, [folder])

  const changeFolder = (value: string) => {
    setFolder(value)
    setFolderNote(null)
    // A corrected folder is a fresh attempt; the old failure no longer applies
    if (run.kind === 'failed') setRun({ kind: 'idle' })
  }
  const pick = async () => {
    setPicking(true)
    setFolderNote(null)
    try {
      const chosen = await host.pickFolder(folder || undefined)
      if (typeof chosen === 'string') { scrollPathEnd.current = true; changeFolder(chosen) }
      else if (chosen) setFolderNote({ kind: 'unsupported' })
    } catch (cause) { setFolderNote({ kind: 'error', error: cause }) }
    finally {
      setPicking(false)
      // Choose… is disabled while the picker is open and drops the focus to the page, outside this dialog's keys
      if (!dialog.current?.contains(document.activeElement)) pathInput.current?.focus()
    }
  }
  const start = async () => {
    const target = folder.trim()
    if (!target || run.kind === 'running') return
    setRun({ kind: 'running' })
    setTaskId(null)
    setCopied(false)
    setRevealNote(false)
    try {
      const revision = await prepare()
      // The editor shows why it cannot save (a conflict or a save error); the dialog would cover that message
      if (revision === undefined) { onClose(); return }
      rememberFolder(target)
      const task = await host.export(revision, { format: chosenFormat, targetDir: target, referenceRender }, setTaskId)
      setRun({ kind: 'done', task })
    } catch (cause) {
      setRun(exportCancelled(cause) ? { kind: 'cancelled' } : { kind: 'failed', error: cause })
    }
  }
  const cancel = async () => {
    if (!taskId || cancelling) return
    setCancelling(true)
    try { await host.cancel(taskId) } catch (cause) { setRun({ kind: 'failed', error: cause }) }
    finally { setCancelling(false) }
  }
  const copy = async () => {
    const path = run.kind === 'done' ? run.task.interchange?.bundleDir : undefined
    if (!path || !host.copyText) return
    try { await host.copyText(path); setCopied(true) } catch { setCopied(false) }
  }
  const reveal = async () => {
    if (run.kind !== 'done' || !host.reveal) return
    try {
      if (await host.reveal(run.task.taskId)) return
    } catch { /* fall back to the path below */ }
    // No file manager here: the path is the next best thing
    setRevealNote(true)
    await copy()
  }

  const percent = Math.round((tracked?.progress ?? 0) * 100)
  const result = run.kind === 'done' ? run.task.interchange : undefined
  const n = (value: number) => format.number(value)
  return <div className="vis-tl-review-backdrop" onMouseDown={event => {
    // A press on the backdrop would focus the editor behind, where Escape no longer reaches this dialog
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    dialog.current?.focus({ preventScroll: true })
  }}>
    <div ref={dialog} tabIndex={-1} className="vis-tl-review-dialog vis-tl-interchange" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}>
      <h2 id={titleId}>{neutral ? m.titleAny : m.title}</h2>
      {run.kind === 'idle' || run.kind === 'failed' ? <>
        <p>{neutral ? m.introAny : m.intro}</p>
        <div className="vis-tl-interchange-folder">
          <span className="vis-tl-interchange-label">{m.folder}</span>
          {/* Typing or pasting a path also works, as where the system folder dialog cannot open */}
          <input ref={pathInput} className="vis-tl-interchange-path" aria-label={m.folder} placeholder={m.noFolder} value={folder} title={folder || undefined} spellCheck={false}
            onChange={event => changeFolder(event.target.value)} onKeyDown={event => { if (event.key === 'Enter' && folder.trim()) void start() }} />
          <button disabled={picking} onClick={() => void pick()}>{m.chooseFolder}</button>
        </div>
        {folderNote ? <p className="vis-tl-interchange-note" role={folderNote.kind === 'error' ? 'alert' : 'status'}>
          {folderNote.kind === 'unsupported' ? m.pickerUnsupported : describeError(folderNote.error, locale)}
        </p> : null}
        {neutral ? <fieldset className="vis-tl-interchange-formats"><legend>{m.format}</legend>
          {formats.map(item => <label key={item.format}>
            <input type="radio" name="vis-tl-interchange-format" checked={chosenFormat === item.format} onChange={() => setFormat(item.format)} />
            {item.format.toUpperCase()}{item.verified ? null : <span className="vis-tl-interchange-unverified"> ({m.unverified})</span>}
          </label>)}
        </fieldset> : null}
        <label className="vis-tl-interchange-check">
          <input type="checkbox" checked={referenceRender} onChange={event => setReferenceRender(event.target.checked)} />
          <span>{m.referenceRender}<small>{m.referenceHint}</small></span>
        </label>
        {run.kind === 'failed' ? <p className="vis-tl-interchange-error" role="alert">{m.failed(describeError(run.error, locale))}</p> : null}
        <div className="vis-tl-review-dialog-actions">
          <button onClick={onClose}>{m.cancel}</button>
          <button ref={primary} className="is-primary" disabled={!folder.trim() || picking} onClick={() => void start()}>{run.kind === 'failed' ? m.tryAgain : m.export}</button>
        </div>
      </> : run.kind === 'running' ? <>
        <div className="vis-tl-interchange-progress" role="status">
          <progress max={100} value={percent} aria-label={m.progress(n(percent))} />
          <span>{taskId ? m.progress(n(percent)) : m.starting}</span>
        </div>
        <p>{m.keepsRunning}</p>
        {/* Close takes the focus: Enter or Space must never stop the export by accident */}
        <div className="vis-tl-review-dialog-actions">
          <button className="is-danger" disabled={!taskId || cancelling} onClick={() => void cancel()}>{m.cancelExport}</button>
          <button ref={primary} className="is-primary" onClick={onClose}>{m.close}</button>
        </div>
      </> : run.kind === 'cancelled' ? <>
        <p role="status">{m.cancelled}</p>
        <div className="vis-tl-review-dialog-actions">
          <button onClick={onClose}>{m.close}</button>
          <button ref={primary} className="is-primary" onClick={() => setRun({ kind: 'idle' })}>{m.tryAgain}</button>
        </div>
      </> : <>
        <p className="vis-tl-interchange-done" role="status">{m.done}</p>
        {result ? <>
          <div className="vis-tl-interchange-folder">
            <span className="vis-tl-interchange-label">{m.savedTo}</span>
            <code className="vis-tl-interchange-path" title={result.bundleDir}>{result.bundleDir}</code>
            <span className="vis-tl-interchange-folder-actions">
              {host.copyText ? <button onClick={() => void copy()}>{copied ? m.copied : m.copyPath}</button> : null}
              {host.reveal && !revealNote ? <button onClick={() => void reveal()}>{m.openFolder}</button> : null}
            </span>
          </div>
          {revealNote ? <p className="vis-tl-interchange-note" role="status">{m.revealUnavailable}</p> : null}
          <p>{m.summary(n(result.summary.clips), n(result.summary.transitions), n(result.summary.durationFrames), n(Math.round(result.summary.rate.num / result.summary.rate.den * 1000) / 1000))}</p>
          <IssueSummary result={result} />
          {result.summary.maxAudioDriftMs >= 1 ? <p>{m.audioDrift(n(Math.round(result.summary.maxAudioDriftMs * 10) / 10))}</p> : null}
        </> : null}
        <div className="vis-tl-review-dialog-actions">
          <button ref={primary} className="is-primary" onClick={onClose}>{m.close}</button>
        </div>
      </>}
    </div>
  </div>
}

/** Non-zero counts only, then the grouped items with their report labels; the report keeps the full list */
function IssueSummary({ result }: { result: InterchangeOutput }) {
  const m = useMessages(interchangeMessages)
  const format = useFormat()
  const { lost, approximated, warnings } = result.summary
  if (lost + approximated + warnings === 0) return <p>{m.allCarried}</p>
  const totals = [
    lost ? { severity: 'lost', text: m.lostCount(format.number(lost)) } : null,
    approximated ? { severity: 'approximated', text: m.approximatedCount(format.number(approximated)) } : null,
    warnings ? { severity: 'warning', text: m.warningCount(format.number(warnings)) } : null,
  ].filter(item => item !== null)
  const issues = result.issues ?? []
  return <>
    <p className="vis-tl-interchange-totals">
      {totals.map((item, index) => <span key={item.severity} className={`is-${item.severity}`}>{index ? ' · ' : null}{item.text}</span>)}
    </p>
    {issues.length ? <ul className="vis-tl-interchange-issues" aria-label={m.issuesLabel}>
      {issues.map(issue => <li key={`${issue.severity}:${issue.code}`} className={`is-${issue.severity}`}>{m.issueLine(issue.label, format.number(issue.count))}</li>)}
    </ul> : null}
    <p>{m.reportHint}</p>
  </>
}
