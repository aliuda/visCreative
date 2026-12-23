import { useCallback, useEffect, useRef, useState } from 'react'
import type { TimelineAgentEdit, TimelineCommentThread, TimelineDoc, TimelineProposalView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import type { TimelineDraft, TimelineEditorHost, TimelineReviewHost } from './types'
import { reviewMessages } from './review-messages'
import type { TimelineCommentList } from './TimelineComments'
import { citedComments, commentTimecode } from './model/comments'
import { acceptInput, draftDirty, revertInput, reviewFailure } from './model/review'

export type ReviewList = { proposals: readonly TimelineProposalView[]; edits: readonly TimelineAgentEdit[]; loaded: boolean; error: unknown; reload(): Promise<ReviewList | null> }
type Lists = Omit<ReviewList, 'reload'>

/** Open proposals and Agent edits of this timeline, kept current from the host's change notices like the snapshot list */
export function useReviewList(host: TimelineEditorHost): ReviewList {
  const [list, setList] = useState<Lists>({ proposals: [], edits: [], loaded: false, error: null })
  const latest = useRef(host.review)
  latest.current = host.review
  const generation = useRef(0)
  const live = useRef(true)
  // Each reload supersedes earlier ones, so a slow answer cannot bring back a resolved proposal.
  const reload = useCallback(async (): Promise<ReviewList | null> => {
    const review = latest.current
    if (!review) return null
    const mine = ++generation.current
    try {
      const result = await review.list()
      const next = { proposals: result.proposals, edits: result.edits, loaded: true, error: null }
      if (live.current && mine === generation.current) setList(next)
      return { ...next, reload }
    } catch (error) {
      if (live.current && mine === generation.current) setList(previous => ({ ...previous, loaded: true, error }))
      return null
    }
  }, [])
  const supported = !!host.review
  useEffect(() => {
    if (!supported) return
    live.current = true
    void reload()
    const unsubscribe = latest.current?.subscribe(() => { void reload() })
    return () => { live.current = false; unsubscribe?.() }
  }, [supported, host.node.nodeId, reload])
  return { ...list, reload }
}

export type ReviewCompare = { proposal: TimelineProposalView; doc: TimelineDoc; currentRevision: number; side: 'a' | 'b' }
type Target = { kind: 'proposal'; proposalId: string } | { kind: 'revert'; operationId: string }
type Step =
  | { kind: 'guard'; target: Target }
  | { kind: 'stale'; compare: ReviewCompare }
  | { kind: 'revert'; edit: TimelineAgentEdit }
type Unavailable = NonNullable<TimelineAgentEdit['revert']['reason']>
export type ReviewNotice =
  | { kind: 'accepted' | 'rejected' | 'reverted' | 'changed' | 'nowStale' | 'resolved' | 'gone' | 'needsOverwrite' | 'saveConflict' }
  | { kind: 'unavailable'; reason: Unavailable }
  | { kind: 'error'; error: unknown }

const unavailable = (failure: ReturnType<typeof reviewFailure>): Unavailable | null =>
  failure === 'changed_since' || failure === 'already_reverted' || failure === 'history_missing' || failure === 'author_edited' ? failure : null

/**
 * RFC 0058 1.3 §4.3 and §5: every Accept and Undo Agent edit passes the draft guard first (save, discard or cancel; no
 * background overwrite), then asks the author to confirm against the revision they were shown. A refusal rereads and asks
 * again instead of retrying, and a successful write is adopted by the clean draft as one server-side undo step.
 */
export function useReviewFlow(options: {
  host: TimelineEditorHost
  draft: TimelineDraft
  list: ReviewList
  /** Called before the proposal compare opens, so the editor can leave a snapshot compare and drop its selection */
  onCompare(): void
}) {
  const [compare, setCompare] = useState<ReviewCompare | null>(null)
  const [step, setStep] = useState<Step | null>(null)
  const [notice, setNotice] = useState<ReviewNotice | null>(null)
  const [busy, setBusy] = useState(false)
  const latest = useRef(options)
  latest.current = options
  const review = (): TimelineReviewHost | undefined => latest.current.host.review
  const draftNow = () => latest.current.draft.latest?.() ?? latest.current.draft

  const loadProposal = async (proposalId: string, side: 'a' | 'b' = 'b'): Promise<boolean> => {
    const host = review()
    if (!host) return false
    const read = await host.proposal(proposalId)
    if (read.proposal.status !== 'pending' && read.proposal.status !== 'stale') {
      setCompare(null)
      setNotice({ kind: 'resolved' })
      return false
    }
    latest.current.onCompare()
    setCompare({ ...read, side })
    return true
  }
  const findEdit = async (operationId: string): Promise<TimelineAgentEdit | undefined> => {
    const lists = await latest.current.list.reload()
    return lists?.edits.find(edit => edit.operationId === operationId)
  }
  const offerRevert = (edit: TimelineAgentEdit | undefined) => {
    if (!edit) { setNotice({ kind: 'gone' }); return }
    if (edit.revert.status === 'unavailable') { setNotice({ kind: 'unavailable', reason: edit.revert.reason ?? 'changed_since' }); return }
    setStep({ kind: 'revert', edit })
  }
  const run = async (target: Target) => {
    setBusy(true)
    try {
      if (target.kind === 'proposal') await loadProposal(target.proposalId)
      else offerRevert(await findEdit(target.operationId))
    } catch (error) {
      setNotice(reviewFailure(error) === 'gone' ? { kind: 'gone' } : { kind: 'error', error })
    } finally { setBusy(false) }
  }
  /** Entry point for the panel, the session card's request and the compare banner */
  const start = (target: Target) => {
    setNotice(null)
    if (draftDirty(draftNow())) { setStep({ kind: 'guard', target }); return }
    setStep(null)
    void run(target)
  }
  const saveFirst = async () => {
    if (step?.kind !== 'guard') return
    const target = step.target
    setBusy(true)
    try { await draftNow().flush() } catch (error) { setStep(null); setNotice({ kind: 'error', error }); setBusy(false); return }
    setBusy(false)
    setStep(null)
    // The draft's own conflict flow (keep mine, load theirs) takes over; the review waits for the author.
    if (draftNow().conflict) { setNotice({ kind: 'saveConflict' }); return }
    await run(target)
  }
  const discardMine = async () => {
    if (step?.kind !== 'guard') return
    const target = step.target
    setBusy(true)
    try { await draftNow().discard() } finally { setBusy(false) }
    setStep(null)
    await run(target)
  }

  const send = async (current: ReviewCompare) => {
    const host = review()
    if (!host) return
    setStep(null)
    if (draftDirty(draftNow())) { setStep({ kind: 'guard', target: { kind: 'proposal', proposalId: current.proposal.id } }); return }
    setBusy(true)
    setNotice(null)
    try {
      const result = await host.accept(current.proposal.id, acceptInput(current.proposal, current.currentRevision))
      if (result.revision !== undefined) draftNow().adopt(result.revision)
      setCompare(null)
      setNotice({ kind: 'accepted' })
      void latest.current.list.reload()
    } catch (error) {
      const failure = reviewFailure(error)
      if (failure === 'changed' || failure === 'stale') {
        // Never retried: the author sees the new comparison and confirms again
        try { if (await loadProposal(current.proposal.id, current.side)) setNotice({ kind: failure === 'stale' ? 'nowStale' : 'changed' }) }
        catch (cause) { setCompare(null); setNotice({ kind: 'error', error: cause }) }
      } else if (failure === 'resolved' || failure === 'gone') {
        setCompare(null)
        setNotice({ kind: failure })
        void latest.current.list.reload()
      } else setNotice({ kind: 'error', error })
    } finally { setBusy(false) }
  }
  const accept = () => {
    if (!compare || busy) return
    if (compare.proposal.baseRevision !== compare.currentRevision) { setStep({ kind: 'stale', compare }); return }
    void send(compare)
  }
  const confirmStale = () => { if (step?.kind === 'stale') void send(step.compare) }

  const reject = async (proposalId: string) => {
    const host = review()
    if (!host || busy) return
    setBusy(true)
    setNotice(null)
    try {
      await host.reject(proposalId)
      setNotice({ kind: 'rejected' })
    } catch (error) {
      const failure = reviewFailure(error)
      setNotice(failure === 'resolved' || failure === 'gone' ? { kind: failure } : { kind: 'error', error })
    } finally {
      setBusy(false)
      setCompare(previous => previous?.proposal.id === proposalId ? null : previous)
      void latest.current.list.reload()
    }
  }

  const confirmRevert = async () => {
    const host = review()
    if (step?.kind !== 'revert' || !host) return
    const edit = step.edit
    setStep(null)
    if (draftDirty(draftNow())) { setStep({ kind: 'guard', target: { kind: 'revert', operationId: edit.operationId } }); return }
    setBusy(true)
    setNotice(null)
    try {
      const result = await host.revert(edit.operationId, revertInput(edit))
      if (result.removedNodeId) { latest.current.host.onClose(); return }
      if (result.revision !== undefined) draftNow().adopt(result.revision)
      setNotice({ kind: 'reverted' })
      void latest.current.list.reload()
    } catch (error) {
      const failure = reviewFailure(error)
      const reason = unavailable(failure)
      if (failure === 'changed' || failure === 'needs_overwrite') {
        // The revisions moved: show the reread row and its confirmation again, never a broader overwrite
        try {
          const fresh = await findEdit(edit.operationId)
          if (fresh?.revert.status === 'unavailable' || !fresh) offerRevert(fresh)
          else { setStep({ kind: 'revert', edit: fresh }); setNotice({ kind: failure === 'changed' ? 'changed' : 'needsOverwrite' }) }
        } catch (cause) { setNotice({ kind: 'error', error: cause }) }
      } else if (reason) {
        setNotice({ kind: 'unavailable', reason })
        void latest.current.list.reload()
      } else if (failure === 'gone') setNotice({ kind: 'gone' })
      else setNotice({ kind: 'error', error })
    } finally { setBusy(false) }
  }

  // The session card opens the editor with a request; each new seq runs it once
  const request = options.host.reviewRequest
  const handled = useRef<number | null>(null)
  useEffect(() => {
    if (!request || handled.current === request.seq || !options.host.review) return
    handled.current = request.seq
    start('proposalId' in request ? { kind: 'proposal', proposalId: request.proposalId } : { kind: 'revert', operationId: request.operationId })
    // start reads everything else through refs
  }, [request?.seq])

  return {
    compare, step, notice, busy,
    start, accept, confirmStale, reject, confirmRevert,
    saveFirst: () => void saveFirst(), discardMine: () => void discardMine(),
    cancelStep: () => setStep(null),
    dismiss: () => setNotice(null),
    showSide: (side: 'a' | 'b') => setCompare(previous => previous && previous.side !== side ? { ...previous, side } : previous),
    exit: () => setCompare(null),
  }
}

export type ReviewFlow = ReturnType<typeof useReviewFlow>

function sessionLabel(host: TimelineReviewHost, sessionId: string | null, fallback: string) {
  return host.sessionTitle?.(sessionId) ?? fallback
}

type CitedSource = { list: TimelineCommentList; seek(thread: TimelineCommentThread): void; fps: number }

/** The header popover: this timeline's open proposals and its Agent edit history (slot history) */
export function ReviewPanel({ review, list, flow, onClose, comments }: {
  review: TimelineReviewHost; list: ReviewList; flow: ReviewFlow; onClose(): void
  /** RFC 0058 2.6: resolves the notes a proposal cites; one that is not in the list was deleted */
  comments?: CitedSource
}) {
  const m = useMessages(reviewMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const n = (value: number) => format.number(value)
  return <div className="vis-popover vis-tl-review-popover" role="dialog" aria-label={m.reviewTitle}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }}>
    {list.error ? <p className="vis-tl-snapshot-error" role="alert">{describeError(list.error, locale)}</p> : null}
    <section aria-label={m.proposals}>
      <h3 className="vis-tl-review-heading">{m.proposals}</h3>
      {!list.loaded ? <p className="vis-tl-snapshot-hint">{m.loading}</p> : !list.proposals.length ? <p className="vis-tl-snapshot-hint">{m.noProposals}</p> :
        <ul className="vis-tl-review-list">
          {list.proposals.map(proposal => <li key={proposal.id} aria-label={proposal.summary}>
            <div className="vis-tl-review-row">
              <strong title={proposal.summary}>{proposal.summary}</strong>
              <span className={`vis-tl-review-chip${proposal.status === 'stale' ? ' is-stale' : ''}`}>{proposal.status === 'stale' ? m.stale : m.pending}</span>
            </div>
            <p className="vis-tl-review-meta">{m.from(sessionLabel(review, proposal.sessionId, m.agent))} · <time dateTime={new Date(proposal.createdAt).toISOString()}>{format.dateTime(proposal.createdAt)}</time></p>
            {comments?.list.supported && proposal.commentThreadIds?.length ? <CitedComments ids={proposal.commentThreadIds} comments={comments} /> : null}
            <div className="vis-tl-snapshot-actions">
              <button className="is-primary" disabled={flow.busy} onClick={() => { onClose(); flow.start({ kind: 'proposal', proposalId: proposal.id }) }}>{m.open}</button>
              <button disabled={flow.busy} onClick={() => void flow.reject(proposal.id)}>{m.reject}</button>
            </div>
          </li>)}
        </ul>}
    </section>
    <section aria-label={m.edits}>
      <h3 className="vis-tl-review-heading">{m.edits}</h3>
      {!list.loaded ? null : !list.edits.length ? <p className="vis-tl-snapshot-hint">{m.noEdits}</p> :
        <ul className="vis-tl-review-list">
          {list.edits.map(edit => <li key={`${edit.operationId}:${edit.slotId}`} aria-label={m.revisions(n(edit.firstRevision), n(edit.lastRevision))}>
            <div className="vis-tl-review-row">
              <strong>{m.revisions(n(edit.firstRevision), n(edit.lastRevision))}</strong>
              <time dateTime={new Date(edit.createdAt).toISOString()}>{format.dateTime(edit.createdAt)}</time>
            </div>
            <p className="vis-tl-review-meta">{m.from(sessionLabel(review, edit.sessionId, m.agent))}{edit.revert.laterRevisions ? ` · ${m.laterRevisions(n(edit.revert.laterRevisions))}` : ''}</p>
            <EditAction edit={edit} busy={flow.busy} onUndo={() => { onClose(); flow.start({ kind: 'revert', operationId: edit.operationId }) }} />
          </li>)}
        </ul>}
    </section>
  </div>
}

/** The author's notes a proposal answers. Only the author resolves them: accepting the proposal leaves each as it is. */
function CitedComments({ ids, comments }: { ids: readonly string[]; comments: CitedSource }) {
  const m = useMessages(reviewMessages)
  const format = useFormat()
  const { list, seek, fps } = comments
  if (!list.loaded) return null
  return <div className="vis-tl-cited">
    <p>{m.cited}</p>
    <ul aria-label={m.cited}>{citedComments(ids, list.threads).map(({ threadId, thread }) => {
      // A list that failed to load proves nothing about a note missing from it
      if (!thread) return <li key={threadId} className="vis-tl-cited-deleted">{list.error ? m.citedUnread : m.citedDeleted}</li>
      const time = commentTimecode(thread, fps, format.number)
      return <li key={threadId}><button type="button" aria-label={m.goToComment(time, thread.body)} title={thread.body} onClick={() => seek(thread)}>
        <b>{time}</b><span>{thread.body}</span>{thread.resolvedAt !== null ? <i>{m.citedResolved}</i> : null}
      </button></li>
    })}</ul>
  </div>
}

/** Undo Agent edit, its overwrite and remove forms, or the reason it is unavailable */
export function EditAction({ edit, busy, onUndo }: { edit: TimelineAgentEdit; busy: boolean; onUndo(): void }) {
  const m = useMessages(reviewMessages)
  if (edit.revert.status === 'unavailable') {
    const reason = edit.revert.reason ?? 'changed_since'
    return <p className="vis-tl-review-unavailable" role="note">{m[`unavailable_${reason}`]}</p>
  }
  const label = edit.revert.removesTimeline ? m.removeTimeline : edit.revert.status === 'overwrite' ? m.undoEditOverwrite : m.undoEdit
  return <div className="vis-tl-snapshot-actions"><button className={edit.revert.removesTimeline ? 'is-danger' : undefined} disabled={busy} onClick={onUndo}>{label}</button></div>
}

/** The proposal side of the A/B compare: B is the read-only candidate, A the author's current draft */
export function ReviewBanner({ flow, compare }: { flow: ReviewFlow; compare: ReviewCompare }) {
  const m = useMessages(reviewMessages)
  const format = useFormat()
  const stale = compare.proposal.baseRevision !== compare.currentRevision
  const viewingB = compare.side === 'b'
  return <div className={`vis-tl-compare is-review${viewingB ? ' is-b' : ''}`} role="region" aria-label={m.review}>
    <span className="vis-tl-compare-label" role="status">{viewingB ? m.viewingProposal(compare.proposal.summary) : m.viewingCurrent(compare.proposal.summary)}</span>
    <span className="vis-tl-ab" role="group" aria-label={m.review}>
      <button aria-pressed={!viewingB} aria-label={m.sideATitle} title={m.sideATitle} onClick={() => flow.showSide('a')}>A</button>
      <button aria-pressed={viewingB} aria-label={m.sideBTitle} title={m.sideBTitle} onClick={() => flow.showSide('b')}>B</button>
    </span>
    {stale ? <span className="vis-tl-review-chip is-stale" title={m.staleHint(format.number(compare.proposal.baseRevision), format.number(compare.currentRevision))}>{m.stale}</span>
      : viewingB ? <span className="vis-tl-compare-hint">{m.readOnlyHint}</span> : null}
    {stale ? <span className="vis-tl-compare-hint">{m.staleHint(format.number(compare.proposal.baseRevision), format.number(compare.currentRevision))}</span> : null}
    <span className="vis-tl-compare-actions">
      <button className="is-primary" disabled={flow.busy} onClick={flow.accept}>{stale ? m.acceptReplace : m.accept}</button>
      <button disabled={flow.busy} onClick={() => void flow.reject(compare.proposal.id)}>{m.reject}</button>
      <button onClick={flow.exit}>{m.exitReview}</button>
    </span>
  </div>
}

/** The confirmation steps: the draft guard, the stale overwrite and Undo Agent edit */
export function ReviewDialog({ flow }: { flow: ReviewFlow }) {
  const m = useMessages(reviewMessages)
  const format = useFormat()
  const dialog = useRef<HTMLDivElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const step = flow.step
  useEffect(() => { primary.current?.focus() }, [step])
  if (!step) return null
  const n = (value: number) => format.number(value)
  const title = step.kind === 'guard' ? m.guardTitle : step.kind === 'stale' ? m.staleTitle : step.edit.revert.removesTimeline ? m.removeTitle : m.revertTitle
  const body = step.kind === 'guard' ? [m.guardBody]
    : step.kind === 'stale' ? [m.staleBody(n(step.compare.proposal.baseRevision), n(step.compare.currentRevision)), m.undoHint]
    : step.edit.revert.removesTimeline ? [m.removeBody, ...(step.edit.revert.laterRevisions ? [m.revertOverwrite(n(step.edit.revert.laterRevisions))] : [])]
    : [m.revertBody(n(step.edit.firstRevision - 1)), ...(step.edit.revert.status === 'overwrite' ? [m.revertOverwrite(n(step.edit.revert.laterRevisions))] : []), m.undoHint]
  return <div className="vis-tl-review-backdrop" onMouseDown={event => {
    // A press on the backdrop would focus the editor behind, where Escape no longer reaches this dialog
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    dialog.current?.focus({ preventScroll: true })
  }}>
    <div ref={dialog} tabIndex={-1} className="vis-tl-review-dialog" role="alertdialog" aria-modal="true" aria-label={title}
      onKeyDown={event => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        flow.cancelStep()
      }}>
      <h2>{title}</h2>
      {body.map(line => <p key={line}>{line}</p>)}
      <div className="vis-tl-review-dialog-actions">
        {step.kind === 'guard' ? <>
          <button ref={primary} className="is-primary" disabled={flow.busy} onClick={flow.saveFirst}>{m.saveFirst}</button>
          <button className="is-danger" disabled={flow.busy} onClick={flow.discardMine}>{m.discardMine}</button>
        </> : step.kind === 'stale' ? <button ref={primary} className="is-danger" disabled={flow.busy} onClick={flow.confirmStale}>{m.replace}</button>
          : <button ref={primary} className={step.edit.revert.removesTimeline || step.edit.revert.status === 'overwrite' ? 'is-danger' : 'is-primary'} disabled={flow.busy} onClick={() => void flow.confirmRevert()}>
            {step.edit.revert.removesTimeline ? m.confirmRemove : m.confirmUndo}</button>}
        <button disabled={flow.busy} onClick={flow.cancelStep}>{m.cancel}</button>
      </div>
    </div>
  </div>
}

/** What the last review action did or why it was refused; refusals are alerts, never silent */
export function ReviewNoticeBar({ notice, onDismiss }: { notice: ReviewNotice; onDismiss(): void }) {
  const m = useMessages(reviewMessages)
  const { locale } = useLocale()
  const ok = notice.kind === 'accepted' || notice.kind === 'rejected' || notice.kind === 'reverted'
  const text = notice.kind === 'error' ? describeError(notice.error, locale)
    : notice.kind === 'unavailable' ? m[`unavailable_${notice.reason}`]
    : m[notice.kind]
  return <div className={`vis-tl-snapshot-notice${ok ? '' : ' is-error'}`} role={ok ? 'status' : 'alert'}>
    <span>{text}</span>
    <button aria-label={m.dismiss} onClick={onDismiss}>×</button>
  </div>
}
