import type { CommentAnchor, CommentThreadView, CommentView, NodeView, People, ReviewAnswer } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { collabMessages } from './collab-messages'
import { createRequestIds, filterThreads, insertMention, mentionCandidates, mentionQuery, mentionSegments, mentionsIn, personInfo, withRequestId, type ThreadFilter, type Threads } from './collaboration'
import type { CollaborationStore } from './collab-store'
import { anchorTimecode } from './timeline-comments'
import { COMMENT_BODY_MAX } from '@vis/protocol'

// RFC 0053 comments and review requests. Bodies are plain text end to end: they render as React text children,
// never as HTML or Markdown, so a body such as <img onerror=…> shows literally.

export const REVIEWERS_MAX = 20

export type CommentActions = Pick<CollaborationStore, 'createThread' | 'reply' | 'edit' | 'remove' | 'resolve' | 'reopen' | 'requestReview' | 'answerReview' | 'withdrawReview' | 'loadThreads'>

export type CommentsPanelProps = {
  threads: Threads
  loaded: boolean
  loadError: unknown
  people: People | undefined
  me: string | undefined
  colors: ReadonlyMap<string, string>
  nodes: ReadonlyMap<string, NodeView>
  nodeLabel(node: NodeView): string
  /** The single selected node, if any, for new comments and review requests. */
  selectedNodeId: string | null
  activeThreadId: string | null
  /** A thread opened from its canvas pin; seq changes on every open, even of the active thread. */
  openRequest?: { threadId: string; seq: number } | undefined
  onActiveThread(threadId: string | null): void
  /** Where a new thread goes; set by placing a pin on the canvas or by "New comment". */
  draftAnchor: CommentAnchor | null
  onDraftAnchor(anchor: CommentAnchor | null): void
  /** Center of the current view, for a new comment with nothing selected. */
  viewCenter(): { x: number; y: number }
  actions: CommentActions
  /** Shows the reviews waiting for me (or stops), for a review deep link; each new seq applies once */
  reviewRequest?: { assignedToMe: boolean; seq: number } | undefined
  /** The author switched the "assigned to me" chip, for the embedding page's address */
  onAssignedToMe?(on: boolean): void
  /** Hosted roles without the right to comment or request reviews see no composers for them (W4 §6.6) */
  canComment?: boolean
  canRequestReview?: boolean
  /** C019: the agent changes section, for hosted editors only */
  agentChanges?: ReactNode
  onJump(anchor: CommentAnchor): void
  onError(text: string): void
  onClose(): void
}

type Person = ReturnType<typeof personInfo>

export type ComposerDraft = { text: string; picked: string[] }
/** An edit draft remembers the revision it started from; saving sends that, never the live revision. */
type Draft = ComposerDraft & { baseRevision?: number }
type Drafts = {
  get(key: string): Draft | undefined
  set(key: string, draft: Draft | null): void
}
/** Sends one write with a request id bound to its method and parameters (see createRequestIds). */
type Send = <T>(method: string, params: unknown, call: (requestId: string) => Promise<T>) => Promise<T>

const replyKey = (threadId: string) => `reply:${threadId}`
const editKey = (commentId: string) => `edit:${commentId}`

export function CommentsPanel(props: CommentsPanelProps) {
  const m = useMessages(collabMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const canComment = props.canComment ?? true
  const canRequestReview = props.canRequestReview ?? true
  const [filter, setFilter] = useState<ThreadFilter>({ status: 'open', mentionsMe: false, assignedToMe: props.reviewRequest?.assignedToMe === true && props.me !== undefined })
  // A review link changes only the filter; the panel, its composers and their drafts stay as they are.
  const appliedReview = useRef(props.reviewRequest?.seq)
  useEffect(() => {
    const request = props.reviewRequest
    if (!request || appliedReview.current === request.seq) return
    appliedReview.current = request.seq
    setFilter(current => ({ ...current, assignedToMe: request.assignedToMe && props.me !== undefined }))
  }, [props.reviewRequest, props.me])
  const [reviewing, setReviewing] = useState(false)
  useEffect(() => { if (!canRequestReview) setReviewing(false) }, [canRequestReview])
  // Reply and edit drafts live here, above the filtered list, so a thread leaving the list (resolved live, a tab
  // switch) and coming back keeps what the author typed.
  const [draftMap, setDraftMap] = useState<ReadonlyMap<string, Draft>>(new Map())
  const drafts = useMemo((): Drafts => ({
    get: key => draftMap.get(key),
    set: (key, draft) => setDraftMap(current => {
      const next = new Map(current)
      if (draft) next.set(key, draft)
      else next.delete(key)
      return next
    }),
  }), [draftMap])
  const [ids] = useState(() => createRequestIds())
  const send = useCallback<Send>((method, params, call) => withRequestId(ids, method, params, call), [ids])
  const person = (userId: string) => personInfo(userId, props.people, props.colors, m.formerMember)
  const shown = useMemo(() => filterThreads(props.threads, filter, props.me), [props.threads, filter, props.me])
  const anchorLabel = (anchor: CommentAnchor) => {
    if (anchor.kind === 'canvas') return m.canvasPoint
    const node = props.nodes.get(anchor.nodeId)
    const label = node ? props.nodeLabel(node) : m.deletedNode
    // RFC 0058 2.6: a timed anchor is shown and jumped to, never made here; hosts that predate it refuse the time
    const time = anchorTimecode(anchor, format.number)
    return time === undefined ? label : m.atTime(label, time)
  }
  // A thread opened from its canvas pin may be filtered out; show its tab so the click lands somewhere. Only opening a
  // thread switches tabs: resolving the open one keeps the author on the tab they were reading.
  // A deep link can arrive before comment.list does, so the request stays pending until its thread is known (or the
  // list has loaded without it); after that the tabs are the author's again.
  const appliedOpen = useRef<number>(undefined)
  useEffect(() => {
    const request = props.openRequest
    if (!request || appliedOpen.current === request.seq) return
    const active = props.threads.get(request.threadId)
    if (!active) {
      if (props.loaded) appliedOpen.current = request.seq
      return
    }
    appliedOpen.current = request.seq
    setFilter(current => filterThreads(new Map([[active.threadId, active]]), current, props.me).length
      ? current
      : { status: active.resolvedAt !== undefined ? 'resolved' : 'open', mentionsMe: false, assignedToMe: false })
  }, [props.openRequest, props.threads, props.loaded, props.me])
  const fail = (error: unknown) => {
    const code = (error as { code?: unknown } | null)?.code
    props.onError(code === 'revision_conflict' ? m.conflict : m.failed(describeError(error, locale)))
    // A conflict means our revision is stale; reread so the latest version shows next to the kept draft.
    if (code === 'revision_conflict') void props.actions.loadThreads()
  }
  const selectedNode = props.selectedNodeId ? props.nodes.get(props.selectedNodeId) : undefined
  const reviewHintId = useId()
  const startThread = () => props.onDraftAnchor(props.selectedNodeId && selectedNode ? { kind: 'node', nodeId: props.selectedNodeId } : { kind: 'canvas', ...props.viewCenter() })

  return (
    <aside className="vis-comments-panel" aria-label={m.panel}>
      <div className="vis-comments-header">
        <h2>{m.panel}</h2>
        <button className="vis-icon-button" aria-label={m.close} title={m.close} onClick={props.onClose}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
        </button>
      </div>
      {canComment || canRequestReview ? <div className="vis-comments-actions">
        {canComment ? <button className="vis-comments-text-button is-primary" onClick={startThread}>{m.newComment}</button> : null}
        {canRequestReview ? <>
          <button className="vis-comments-text-button" disabled={!selectedNode} title={selectedNode ? m.requestReview : m.reviewNeedsNode} aria-expanded={reviewing} aria-describedby={selectedNode ? undefined : reviewHintId} onClick={() => setReviewing(!reviewing)}>{m.requestReview}</button>
          {/* A disabled button shows no tooltip to keyboard or touch users, so the reason is written next to it. */}
          {selectedNode ? null : <span id={reviewHintId} className="vis-comments-hint">{m.reviewNeedsNode}</span>}
        </> : null}
      </div> : null}
      {props.agentChanges}
      {/* Open and Resolved are one exclusive choice; the chips beside it narrow either list and combine freely. */}
      <div className="vis-comments-filters" role="group" aria-label={m.filters}>
        <div className="vis-comments-tabs" role="tablist">
          {(['open', 'resolved'] as const).map(status => <button key={status} role="tab" aria-selected={filter.status === status} onClick={() => setFilter({ ...filter, status })}>{status === 'open' ? m.open : m.resolved}</button>)}
        </div>
        <button className="vis-comments-chip" aria-pressed={filter.mentionsMe} disabled={!props.me} onClick={() => setFilter({ ...filter, mentionsMe: !filter.mentionsMe })}><ChipCheck />{m.mentionsMe}</button>
        <button className="vis-comments-chip" aria-pressed={filter.assignedToMe} disabled={!props.me} onClick={() => {
          setFilter({ ...filter, assignedToMe: !filter.assignedToMe })
          props.onAssignedToMe?.(!filter.assignedToMe)
        }}><ChipCheck />{m.assignedToMe}</button>
      </div>
      {reviewing && selectedNode && canRequestReview ? <ReviewRequestForm key={selectedNode.nodeId} target={props.nodeLabel(selectedNode)} people={props.people} me={props.me} person={person}
        onCancel={() => setReviewing(false)}
        onSubmit={async (reviewers, message) => {
          try {
            const params = { nodeId: selectedNode.nodeId, reviewers, message }
            const thread = await send('review.request', params, id => props.actions.requestReview(id, selectedNode.nodeId, reviewers, message))
            setReviewing(false)
            props.onActiveThread(thread.threadId)
          } catch (error) { fail(error); throw error }
        }} /> : null}
      {props.draftAnchor && canComment ? <section className="vis-comments-new" aria-label={m.newCommentOn(anchorLabel(props.draftAnchor))}>
        <div className="vis-comments-anchor">{m.newCommentOn(anchorLabel(props.draftAnchor))}</div>
        <CommentComposer label={m.commentBody} submitLabel={m.send} people={props.people} person={person} autoFocus onCancel={() => props.onDraftAnchor(null)}
          onSubmit={async (body, mentions) => {
            const anchor = props.draftAnchor!
            try {
              const thread = await send('comment.create', { anchor, body, mentions }, id => props.actions.createThread(id, anchor, body, mentions))
              props.onDraftAnchor(null)
              props.onActiveThread(thread.threadId)
            } catch (error) { fail(error); throw error }
          }} />
      </section> : null}
      <div className="vis-comments-list">
        {/* Shown whenever a reload failed, also over an already loaded list, which stays usable underneath. */}
        {props.loadError ? <div role="alert" className="vis-comments-error">{m.loadFailed(describeError(props.loadError, locale))}<button onClick={() => void props.actions.loadThreads()}>{m.retry}</button></div> : null}
        {!props.loaded ? (props.loadError ? null : <div className="vis-comments-empty">{m.loading}</div>)
          : !shown.length ? <div className="vis-comments-empty">{m.empty}</div>
          : shown.map(thread => <ThreadCard key={thread.threadId} thread={thread} label={anchorLabel(thread.anchor)} deleted={thread.anchor.kind === 'node' && !props.nodes.has(thread.anchor.nodeId)}
            me={props.me} people={props.people} person={person} active={thread.threadId === props.activeThreadId} actions={props.actions} send={send} drafts={drafts} fail={fail} canComment={canComment}
            onSelect={() => props.onActiveThread(thread.threadId)} onJump={() => { props.onActiveThread(thread.threadId); props.onJump(thread.anchor) }} />)}
      </div>
    </aside>
  )
}

type Shared = { people: People | undefined; person(userId: string): Person; actions: CommentActions; send: Send; drafts: Drafts; fail(error: unknown): void; canComment: boolean }

function ThreadCard({ thread, label, deleted, me, active, onSelect, onJump, ...shared }: Shared & {
  thread: CommentThreadView; label: string; deleted: boolean; me: string | undefined
  active: boolean; onSelect(): void; onJump(): void
}) {
  const person = shared.person
  const m = useMessages(collabMessages)
  const { actions, send, fail, drafts } = shared
  const ref = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (active) ref.current?.scrollIntoView?.({ block: 'nearest' }) }, [active])
  const resolved = thread.resolvedAt !== undefined
  const toggleResolved = async () => {
    setBusy(true)
    const params = { threadId: thread.threadId, expectedRevision: thread.revision }
    try {
      if (resolved) await send('comment.reopen', params, id => actions.reopen(id, thread.threadId, thread.revision))
      else await send('comment.resolve', params, id => actions.resolve(id, thread.threadId, thread.revision))
    } catch (error) { fail(error) } finally { setBusy(false) }
  }
  // A reply started before someone resolved the thread stays visible, so the author decides what happens to it.
  const replying = drafts.get(replyKey(thread.threadId)) !== undefined
  return (
    <article ref={ref} className={`vis-comment-thread${active ? ' is-active' : ''}${resolved ? ' is-resolved' : ''}`} aria-label={m.thread(label)} onClick={onSelect}>
      <div className="vis-comment-thread-head">
        <button className={`vis-comments-anchor${deleted ? ' is-deleted' : ''}`} aria-label={m.jumpTo(label)} title={m.jump} disabled={deleted} onClick={event => { event.stopPropagation(); onJump() }}>{label}</button>
        {resolved ? <span className="vis-comment-badge is-resolved">{m.resolved}</span> : null}
        {thread.review ? <span className={`vis-comment-badge is-review is-${thread.review.status}`}>{m.reviewStatus(thread.review.status)}</span> : null}
      </div>
      {thread.review ? <ReviewBlock thread={thread} me={me} person={person} actions={actions} send={send} fail={fail} canComment={shared.canComment} /> : null}
      <ol className="vis-comment-list">
        {thread.comments.map(comment => <CommentItem key={comment.commentId} comment={comment} mine={comment.authorId === me} author={person(comment.authorId)} {...shared} />)}
      </ol>
      {shared.canComment ? <div className="vis-comment-thread-actions" onClick={event => event.stopPropagation()}>
        {!resolved || replying ? <ReplyBox thread={thread} {...shared} /> : null}
        <button disabled={busy} onClick={() => void toggleResolved()}>{resolved ? m.reopen : m.resolve}</button>
      </div> : null}
    </article>
  )
}

function ReplyBox({ thread, people, person, actions, send, drafts, fail }: Shared & { thread: CommentThreadView }) {
  const m = useMessages(collabMessages)
  const key = replyKey(thread.threadId)
  const draft = drafts.get(key)
  if (!draft) return <button onClick={() => drafts.set(key, { text: '', picked: [] })}>{m.reply}</button>
  return <CommentComposer label={m.replyBody} submitLabel={m.reply} people={people} person={person} autoFocus draft={draft} onDraft={next => drafts.set(key, next)} onCancel={() => drafts.set(key, null)}
    onSubmit={async (body, mentions) => {
      try {
        await send('comment.reply', { threadId: thread.threadId, body, mentions }, id => actions.reply(id, thread.threadId, body, mentions))
        drafts.set(key, null)
      } catch (error) { fail(error); throw error }
    }} />
}

function CommentItem({ comment, mine: own, author, people, person, actions, send, drafts, fail, canComment }: Shared & { comment: CommentView; mine: boolean; author: Person }) {
  const m = useMessages(collabMessages)
  const format = useFormat()
  // Editing and deleting are comment writes; a role without them reads only.
  const mine = own && canComment
  const [busy, setBusy] = useState(false)
  // Deleting leaves a permanent placeholder, so it asks once, in place, before it runs.
  const [confirming, setConfirming] = useState(false)
  const key = editKey(comment.commentId)
  const draft = drafts.get(key)
  const deleted = comment.deletedAt !== undefined
  const baseRevision = draft?.baseRevision ?? comment.revision
  // Someone saved a newer version while we edit (or our save hit a conflict and we reread): show it beside the draft.
  const stale = draft !== undefined && comment.revision > baseRevision
  const remove = async () => {
    setBusy(true)
    try { await send('comment.delete', { commentId: comment.commentId, expectedRevision: comment.revision }, id => actions.remove(id, comment.commentId, comment.revision)) }
    catch (error) { fail(error) }
    finally { setBusy(false); setConfirming(false) }
  }
  return (
    <li className={`vis-comment${deleted ? ' is-deleted' : ''}`}>
      <div className="vis-comment-meta">
        <span className="vis-comment-dot" style={{ '--vis-person': author.color } as CSSProperties} aria-hidden="true" />
        <span className="vis-comment-author">{author.name}</span>
        {comment.via === 'agent' ? <span className="vis-comment-via" title={m.viaAgentTitle}>{m.viaAgent}</span> : null}
        <time dateTime={new Date(comment.createdAt).toISOString()} title={format.dateTime(comment.createdAt)}>{format.relativeTime(Math.min(comment.createdAt, Date.now()), Date.now())}</time>
        {comment.editedAt && !deleted ? <span className="vis-comment-edited">{m.edited}</span> : null}
        {mine && !deleted && !draft && !confirming ? <span className="vis-comment-tools">
          <button onClick={() => drafts.set(key, { text: comment.body, picked: [...(comment.mentions ?? [])], baseRevision: comment.revision })}>{m.edit}</button>
          <button onClick={() => setConfirming(true)}>{m.remove}</button>
        </span> : null}
      </div>
      {mine && !deleted && !draft && confirming ? <InlineConfirm question={m.removeConfirm} confirmLabel={m.remove} cancelLabel={m.cancel} busy={busy} onConfirm={() => void remove()} onCancel={() => setConfirming(false)} /> : null}
      {/* An edit in progress closes when the right to comment goes; its draft stays in the map should the right return. */}
      {deleted ? <p className="vis-comment-body is-placeholder">{m.deletedComment}</p>
        : draft && canComment ? <>
          {stale ? <div className="vis-comment-latest" role="note" aria-label={m.latestVersion}>
            <div className="vis-comment-latest-label">{m.latestVersion}</div>
            <p className="vis-comment-body">{comment.body}</p>
            <button onClick={() => drafts.set(key, { ...draft, baseRevision: comment.revision })}>{m.editOnLatest}</button>
          </div> : null}
          <CommentComposer label={m.commentBody} submitLabel={m.save} people={people} person={person} autoFocus draft={draft} onDraft={next => drafts.set(key, { ...next, baseRevision })} onCancel={() => drafts.set(key, null)}
            onSubmit={async (body, mentions) => {
              const params = { commentId: comment.commentId, body, mentions, expectedRevision: baseRevision }
              try {
                await send('comment.edit', params, id => actions.edit(id, comment.commentId, body, mentions, baseRevision))
                drafts.set(key, null)
              } catch (error) { fail(error); throw error }
            }} />
        </>
        : <p className="vis-comment-body"><CommentBody body={comment.body} mentions={comment.mentions} people={people} person={person} /></p>}
    </li>
  )
}

function ReviewBlock({ thread, me, person, actions, send, fail, canComment }: { thread: CommentThreadView; me: string | undefined; person(userId: string): Person; actions: CommentActions; send: Send; fail(error: unknown): void; canComment: boolean }) {
  const m = useMessages(collabMessages)
  const review = thread.review!
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmingWithdraw, setConfirmingWithdraw] = useState(false)
  const mine = review.reviewers.find(reviewer => reviewer.userId === me)
  const open = review.status === 'open'
  const run = async (action: () => Promise<unknown>, clear: boolean) => {
    setBusy(true)
    try {
      await action()
      if (clear) setNote('')
    } catch (error) { fail(error) } finally { setBusy(false) }
  }
  return (
    <div className="vis-review" onClick={event => event.stopPropagation()}>
      <div className="vis-review-head">{m.requestedBy(person(review.requestedBy).name)}</div>
      <ul className="vis-review-reviewers" aria-label={m.reviewers}>
        {review.reviewers.map(reviewer => {
          const answer = reviewer.answer ?? 'pending'
          return <li key={reviewer.userId}>
            <span className="vis-comment-dot" style={{ '--vis-person': person(reviewer.userId).color } as CSSProperties} aria-hidden="true" />
            <span>{person(reviewer.userId).name}</span>
            <span className={`vis-comment-badge is-answer is-${answer}`}>{m.answer(answer)}</span>
          </li>
        })}
      </ul>
      {open && mine && canComment ? <div className="vis-review-answer">
        <textarea aria-label={m.answerMessage} placeholder={m.answerMessage} value={note} maxLength={COMMENT_BODY_MAX} rows={2} onChange={event => setNote(event.target.value)} />
        <div className="vis-review-buttons">
          {(['approved', 'changes_requested'] as ReviewAnswer[]).map(answer => <button key={answer} className={answer === 'approved' ? 'is-primary' : ''} disabled={busy} aria-pressed={mine.answer === answer}
            onClick={() => void run(() => send('review.answer', { threadId: thread.threadId, answer, message: note }, id => actions.answerReview(id, thread.threadId, answer, note)), true)}>{answer === 'approved' ? m.approve : m.requestChanges}</button>)}
        </div>
      </div> : null}
      {open && review.requestedBy === me && canComment ? confirmingWithdraw
        ? <InlineConfirm question={m.withdrawConfirm} confirmLabel={m.withdraw} cancelLabel={m.cancel} busy={busy} onCancel={() => setConfirmingWithdraw(false)}
          onConfirm={() => { void run(() => send('review.withdraw', { threadId: thread.threadId, expectedRevision: thread.revision }, id => actions.withdrawReview(id, thread.threadId, thread.revision)), false).finally(() => setConfirmingWithdraw(false)) }} />
        : <button className="vis-review-withdraw" disabled={busy} onClick={() => setConfirmingWithdraw(true)}>{m.withdraw}</button> : null}
    </div>
  )
}

function ReviewRequestForm({ target, people, me, person, onCancel, onSubmit }: {
  target: string; people: People | undefined; me: string | undefined; person(userId: string): Person
  onCancel(): void; onSubmit(reviewers: string[], message: string): Promise<void>
}) {
  const m = useMessages(collabMessages)
  const format = useFormat()
  const [picked, setPicked] = useState<string[]>([])
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const candidates = Object.keys(people ?? {}).filter(userId => userId !== me)
  // Someone picked may have left the project since; only people still here are sent.
  const reviewers = picked.filter(userId => candidates.includes(userId))
  const tooMany = reviewers.length > REVIEWERS_MAX
  return (
    <section className="vis-review-form" aria-label={m.requestReview}>
      <div className="vis-comments-anchor">{`${m.requestReview} · ${target}`}</div>
      <fieldset>
        <legend>{m.reviewers}</legend>
        {candidates.length ? candidates.map(userId => <label key={userId}>
          <input type="checkbox" checked={picked.includes(userId)} onChange={event => setPicked(event.target.checked ? [...picked, userId] : picked.filter(id => id !== userId))} />
          <span className="vis-comment-dot" style={{ '--vis-person': person(userId).color } as CSSProperties} aria-hidden="true" />
          {person(userId).name}
        </label>) : <div className="vis-comments-empty">{m.noReviewers}</div>}
      </fieldset>
      <textarea aria-label={m.reviewMessage} placeholder={m.reviewMessage} value={message} maxLength={COMMENT_BODY_MAX} rows={2} onChange={event => setMessage(event.target.value)} />
      {tooMany ? <div role="alert" className="vis-comments-error">{m.tooManyReviewers(format.number(REVIEWERS_MAX))}</div> : null}
      <div className="vis-comments-composer-buttons">
        <button onClick={onCancel}>{m.cancel}</button>
        <button className="is-primary" disabled={busy || !reviewers.length || tooMany} title={reviewers.length ? undefined : m.pickReviewers} onClick={async () => {
          setBusy(true)
          try { await onSubmit(reviewers, message) }
          catch { /* The panel already reported it; the form keeps the picks and the message. */ }
          finally { setBusy(false) }
        }}>{m.requestReview}</button>
      </div>
    </section>
  )
}

/**
 * Plain-text composer with an @mention picker sourced from the people map. The body keeps the readable "@Name";
 * the picked ids travel separately in mentions. The draft survives every failure and clears only on success. With
 * draft and onDraft the owner keeps the text, so it outlives this component (a thread filtered out and back).
 */
export function CommentComposer({ label, submitLabel, people, person, autoFocus, draft, onDraft, onSubmit, onCancel }: {
  label: string; submitLabel: string; people: People | undefined; person?: ((userId: string) => Person) | undefined; autoFocus?: boolean
  draft?: ComposerDraft | undefined; onDraft?: ((draft: ComposerDraft) => void) | undefined
  onSubmit(body: string, mentions: string[]): Promise<void>; onCancel?(): void
}) {
  const m = useMessages(collabMessages)
  const listId = useId()
  const [local, setLocal] = useState<ComposerDraft>({ text: '', picked: [] })
  const controlled = draft !== undefined && onDraft !== undefined
  const value = controlled ? draft : local
  const latest = useRef(value)
  latest.current = value
  const update = (patch: Partial<ComposerDraft>) => {
    const next = { ...latest.current, ...patch }
    latest.current = next
    if (controlled) onDraft(next)
    else setLocal(next)
  }
  const { text, picked } = value
  const [caret, setCaret] = useState(text.length)
  const [highlight, setHighlight] = useState(0)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const mentionCaret = useRef<number>(undefined)
  useLayoutEffect(() => {
    const selection = mentionCaret.current
    if (selection === undefined) return
    mentionCaret.current = undefined
    // Restore the caret as soon as the mention text commits, before another keystroke can move it.
    area.current?.focus()
    area.current?.setSelectionRange(selection, selection)
  }, [text])
  const query = mentionQuery(text, caret)
  const picking = Boolean(query && dismissed !== query.start)
  const candidates = picking ? mentionCandidates(people, query!.query) : []
  // The list can shrink while the highlight points past its end, e.g. one more letter typed.
  const active = candidates.length ? Math.min(highlight, candidates.length - 1) : -1
  const choose = (candidate: { userId: string; name: string }) => {
    const next = insertMention(text, caret, candidate.name)
    if (!next) return
    mentionCaret.current = next.caret
    update({ text: next.text, picked: picked.includes(candidate.userId) ? picked : [...picked, candidate.userId] })
    setCaret(next.caret)
    setHighlight(0)
  }
  const submit = async () => {
    const body = text.trim()
    if (!body || busy) return
    setBusy(true)
    try {
      await onSubmit(body, mentionsIn(body, picked, people))
      if (!controlled) setLocal({ text: '', picked: [] })
    } catch { /* The owner reported the failure; the draft stays. */ } finally { setBusy(false) }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (picking && candidates.length) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setHighlight((active + (event.key === 'ArrowDown' ? 1 : candidates.length - 1)) % candidates.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        choose(candidates[active]!)
        return
      }
    }
    if (picking && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setDismissed(query!.start); return }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void submit() }
    if (event.key === 'Escape' && onCancel) { event.stopPropagation(); onCancel() }
  }
  const optionId = (index: number) => `${listId}-${index}`
  let picker: ReactNode = null
  if (picking) {
    picker = <ul id={listId} role="listbox" aria-label={m.mentionPicker} className="vis-mention-picker">
      {candidates.length ? candidates.map((candidate, index) => <li key={candidate.userId} id={optionId(index)} role="option" aria-selected={index === active}
        onMouseDown={event => { event.preventDefault(); choose(candidate) }}>
        {person ? <span className="vis-comment-dot" style={{ '--vis-person': person(candidate.userId).color } as CSSProperties} aria-hidden="true" /> : null}{candidate.name}</li>)
        : <li role="option" aria-selected={false} aria-disabled="true" className="vis-mention-empty">{m.noPeople}</li>}
    </ul>
  }
  return (
    <div className="vis-comments-composer" onClick={event => event.stopPropagation()}>
      <textarea ref={area} aria-label={label} placeholder={label} value={text} maxLength={COMMENT_BODY_MAX} rows={3} autoFocus={autoFocus}
        role="combobox" aria-expanded={picking} aria-controls={picking ? listId : undefined} aria-autocomplete="list" aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        onChange={event => { update({ text: event.target.value }); setCaret(event.target.selectionStart ?? event.target.value.length); setDismissed(null) }}
        onSelect={event => setCaret(event.currentTarget.selectionStart ?? 0)} onKeyDown={onKeyDown} />
      {picker}
      <div className="vis-comments-composer-buttons">
        {onCancel ? <button onClick={onCancel}>{m.cancel}</button> : null}
        <button className="is-primary" disabled={busy || !text.trim()} onClick={() => void submit()}>{submitLabel}</button>
      </div>
    </div>
  )
}

const ChipCheck = () => <svg className="vis-comments-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7" /></svg>

/** Asks once, in place, before an action that cannot be taken back; Escape or Cancel leaves everything as it was. */
function InlineConfirm({ question, confirmLabel, cancelLabel, busy, onConfirm, onCancel }: { question: string; confirmLabel: string; cancelLabel: string; busy: boolean; onConfirm(): void; onCancel(): void }) {
  const cancel = useRef<HTMLButtonElement>(null)
  // Focus starts on Cancel, so a stray Enter never confirms.
  useEffect(() => { cancel.current?.focus() }, [])
  return <div className="vis-inline-confirm" role="group" aria-label={question} onClick={event => event.stopPropagation()}
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onCancel() } }}>
    <span>{question}</span>
    <button className="is-danger" disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
    <button ref={cancel} disabled={busy} onClick={onCancel}>{cancelLabel}</button>
  </div>
}

/** Mentions are tinted as plain React text nodes; the body never reaches the DOM as HTML. */
function CommentBody({ body, mentions, people, person }: { body: string; mentions: readonly string[] | undefined; people: People | undefined; person(userId: string): Person }) {
  return <>{mentionSegments(body, mentions, people).map((segment, index) => segment.userId
    ? <span key={index} className="vis-comment-mention" style={{ '--vis-person': person(segment.userId).color } as CSSProperties}>{segment.text}</span>
    : segment.text)}</>
}
