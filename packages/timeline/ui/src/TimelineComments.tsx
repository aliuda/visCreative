import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { COMMENT_BODY_MAX, type TimelineCommentThread, type TimelineDoc, timelineDurationMs } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages, useSaver } from '@vis/ui-kit'
import type { PlaybackClock, TimelineCommentsHost } from './types'
import type { ReviewRange } from './model/review-range'
import { commentMessages } from './comment-messages'
import { subscribePlaybackFrames } from './player'
import { HEADER_WIDTH, timeToPx } from './model/geometry'
import {
  commentMarks, commentMoved, commentTimeAt, commentTimecode, commentsUnsupported, cutChangedSince, editState, EMPTY_DRAFT, keepMine, listedComments,
  nextInPin, openComments, startEdit, timeOf, typeDraft, type CommentEdit, type CommentTime,
} from './model/comments'
import './comments.css'

/** RFC 0058 2.6: the review notes of this timeline, resolved ones included, kept current from the host's change notices */
export type TimelineCommentList = {
  threads: readonly TimelineCommentThread[]
  /** Timeline revision the list was read at */
  revision: number
  loaded: boolean
  /** False without the seam and with an older daemon, which has no such method; the editor then shows no comments */
  supported: boolean
  error: unknown
  reload(): Promise<void>
}

type Lists = Omit<TimelineCommentList, 'reload'>
const NONE: Lists = { threads: [], revision: 0, loaded: true, supported: false, error: null }
const UNREAD: Lists = { threads: [], revision: 0, loaded: false, supported: true, error: null }

/** One list per editor; hosts without the seam give an empty, loaded list */
export function useTimelineComments(comments: TimelineCommentsHost | undefined): TimelineCommentList {
  const [state, setState] = useState<{ host: TimelineCommentsHost | undefined; list: Lists }>({ host: comments, list: comments ? UNREAD : NONE })
  const live = useRef<TimelineCommentsHost | undefined>(undefined)
  const generation = useRef(0)
  // Each reload supersedes earlier ones, so a slow answer cannot bring back a deleted note
  const reload = useCallback(async () => {
    const host = live.current
    if (!host) return
    const mine = ++generation.current
    const current = () => live.current === host && mine === generation.current
    try {
      const result = await host.list()
      if (current()) setState({ host, list: { ...result, loaded: true, supported: true, error: null } })
    } catch (error) {
      if (!current()) return
      setState(previous => ({ host, list: commentsUnsupported(error) ? NONE : { ...(previous.host === host ? previous.list : UNREAD), loaded: true, error } }))
    }
  }, [])
  useEffect(() => {
    live.current = comments
    if (!comments) return
    void reload()
    const unsubscribe = comments.subscribe(() => { void reload() })
    return () => { live.current = undefined; unsubscribe() }
  }, [comments, reload])
  return { ...(state.host === comments ? state.list : comments ? UNREAD : NONE), reload }
}

/** Pins and spans on the ruler. Pointer down stops at a pin, so the ruler's scrub never starts from one. */
export function CommentPins({ list, doc, zoom, fromMs, toMs, fps, active, onOpen }: { list: TimelineCommentList; doc: TimelineDoc; zoom: number; fromMs: number; toMs: number; fps: number; active: string | null; onOpen(thread: TimelineCommentThread): void }) {
  const m = useMessages(commentMessages)
  const f = useFormat()
  const { pins, bars } = commentMarks(list.threads, timelineDurationMs(doc), zoom)
  return <>
    {bars.filter(bar => bar.endMs >= fromMs && bar.startMs <= toMs).map(bar => <span key={bar.threadId} aria-hidden="true" className={`vis-tl-comment-span${bar.threadId === active ? ' is-active' : ''}`}
      style={{ left: HEADER_WIDTH + timeToPx(bar.startMs, zoom), width: Math.max(2, timeToPx(bar.endMs - bar.startMs, zoom)) }} />)}
    {pins.filter(pin => pin.atMs >= fromMs && pin.atMs <= toMs).map(pin => {
      const first = pin.threads[0]!
      const time = commentTimecode(first, fps, f.number)
      const name = pin.threads.length > 1 ? m.pinGroup(f.number(pin.threads.length), time) : m.pin(time, first.body.length > 120 ? `${first.body.slice(0, 119)}…` : first.body)
      const current = pin.threads.some(thread => thread.threadId === active)
      return <button key={first.threadId} type="button" className={`vis-tl-comment-pin${current ? ' is-active' : ''}`} aria-label={name} title={name} aria-current={current || undefined}
        style={{ left: HEADER_WIDTH + timeToPx(pin.atMs, zoom) }}
        onPointerDown={event => event.stopPropagation()} onClick={() => onOpen(nextInPin(pin, active))}>
        <svg viewBox="0 0 16 13" aria-hidden="true"><path d="M2 0h12a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H4l-4 3V2a2 2 0 0 1 2-2Z" /></svg>
        {pin.threads.length > 1 ? <span aria-hidden="true">{pin.threads.length > 9 ? '9+' : f.number(pin.threads.length)}</span> : null}
      </button>
    })}
  </>
}

/** The time a new note would get now; follows playback until the author starts typing */
function LiveTime({ clock, label }: { clock: PlaybackClock; label(playheadMs: number): string }) {
  const [text, setText] = useState(() => label(clock.now()))
  const latest = useRef(label)
  latest.current = label
  useEffect(() => subscribePlaybackFrames(clock, () => setText(latest.current(clock.now()))), [clock])
  useEffect(() => setText(label(clock.now())), [clock, label])
  return <>{text}</>
}

type ControlProps = {
  comments: TimelineCommentsHost; list: TimelineCommentList; clock: PlaybackClock; range: ReviewRange; durationMs: number; fps: number
  /** A snapshot or proposal is on screen: its clock is not this timeline's, so no new note can take a time from it */
  viewOnly: boolean
  open: boolean; onOpen(open: boolean): void; active: string | null; onActive(threadId: string | null): void
  /** Seeks the timeline and shows it in the monitor */
  seek(thread: TimelineCommentThread): void
}

/** The header button with its panel: the list, and a new note at the playhead or on the In/Out range */
export function CommentsControl({ comments, list, clock, range, durationMs, fps, viewOnly, open, onOpen, active, onActive, seek }: ControlProps) {
  const m = useMessages(commentMessages)
  const f = useFormat()
  const { locale } = useLocale()
  // Unsaved text lives here, above the panel, so closing the panel or another popover never loses it
  const [draft, setDraft] = useState(EMPTY_DRAFT)
  const [edits, setEdits] = useState<readonly CommentEdit[]>([])
  const [showResolved, setShowResolved] = useState(false)
  const [removed, setRemoved] = useState<TimelineCommentThread | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const working = useRef(false)
  // Asked here and not in the panel: what was typed outlives it. A note deleted elsewhere leaves its text only in the edit
  useSaver(() => !working.current && !draft.body.trim() && edits.every(edit => edit.body === edit.base.body && editState(edit, list.threads).kind !== 'gone'))
  const toggle = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const byToggle = useRef(false)
  useEffect(() => {
    if (!open) return
    // Opened from its button the panel takes the keyboard; from a pin the focus stays there, so Space still plays
    if (byToggle.current) composer.current?.focus()
    byToggle.current = false
  }, [open])
  useEffect(() => {
    if (open && active) panel.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, active])
  const live = useCallback((playheadMs: number) => {
    const time = commentTimeAt(playheadMs, range, durationMs)
    return 'range' in time ? m.onRange(commentTimecode(time, fps, f.number)) : m.atPlayhead(commentTimecode(time, fps, f.number))
  }, [range, durationMs, fps, m, f])
  if (!list.supported) return null

  /** Controls that act unmount or change; without a new home the focus would drop to the page and keys would reach nothing */
  const focusSoon = (selector?: string) => requestAnimationFrame(() => {
    const target = selector ? panel.current?.querySelector<HTMLElement>(selector) : null
    ;(target ?? panel.current)?.focus({ preventScroll: !target })
  })
  /** One write at a time. A refusal rereads the notes and leaves everything typed as it is. */
  const run = async (write: () => Promise<void>): Promise<boolean> => {
    if (working.current) return false
    working.current = true
    setBusy(true)
    setError(null)
    try {
      await write()
      await list.reload()
      return true
    } catch (cause) {
      setError(cause)
      if (commentMoved(cause)) await list.reload()
      return false
    } finally { working.current = false; setBusy(false) }
  }
  const add = () => {
    const body = draft.body.trim()
    const time = draft.time
    if (!body || !time) return
    void run(async () => {
      const thread = await comments.create({ ...time, body })
      setDraft(EMPTY_DRAFT)
      onActive(thread.threadId)
    })
  }
  const patchEdit = (threadId: string, next: CommentEdit | null) => setEdits(previous => next ? previous.map(edit => edit.threadId === threadId ? next : edit) : previous.filter(edit => edit.threadId !== threadId))
  const closeEdit = (threadId: string) => { patchEdit(threadId, null); focusSoon(`[data-edit="${CSS.escape(threadId)}"]`) }
  const save = (edit: CommentEdit) => {
    const state = editState(edit, list.threads)
    const body = edit.body.trim()
    if (state.kind !== 'ready' || !body) return
    void run(async () => {
      if (body !== edit.base.body) await comments.edit(edit.threadId, state.revision, body)
      closeEdit(edit.threadId)
    })
  }
  const addEditAsNew = (edit: CommentEdit) => void run(async () => {
    const thread = await comments.create({ ...edit.time, body: edit.body.trim() })
    patchEdit(edit.threadId, null)
    onActive(thread.threadId)
    focusSoon()
  })
  const setResolved = (thread: TimelineCommentThread, resolved: boolean) => void run(async () => {
    await comments.setResolved(thread.threadId, thread.revision, resolved)
    if (resolved && active === thread.threadId) onActive(null)
    focusSoon()
  })
  const remove = (thread: TimelineCommentThread) => void run(async () => {
    await comments.delete(thread.threadId, thread.revision)
    setRemoved(thread)
    if (active === thread.threadId) onActive(null)
    focusSoon('[data-undo]')
  })
  const undoRemove = () => {
    if (!removed) return
    const note = removed
    void run(async () => {
      const thread = await comments.create({ ...timeOf(note), body: note.body })
      // The text is back from here on; a second Undo would only add it twice
      setRemoved(null)
      onActive(thread.threadId)
      focusSoon()
      if (note.resolvedAt !== null) await comments.setResolved(thread.threadId, thread.revision, true)
    })
  }

  const openCount = openComments(list.threads).length
  const resolvedCount = list.threads.length - openCount
  const shown = listedComments(list.threads, showResolved, new Set([...(active ? [active] : []), ...edits.map(edit => edit.threadId)]))
  const orphans = list.loaded ? edits.filter(edit => editState(edit, list.threads).kind === 'gone') : []
  const time = (value: CommentTime | TimelineCommentThread) => commentTimecode(value, fps, f.number)
  const submitKey = (event: KeyboardEvent, submit: () => void) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
    event.preventDefault()
    submit()
  }
  return <div className="vis-tl-snapshots-anchor">
    <button ref={toggle} className="vis-tl-snapshots-toggle" title={m.title} aria-label={m.toggle(f.number(openCount))} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { byToggle.current = !open; onOpen(!open) }}>
      {m.comments}{openCount ? <span className="vis-tl-snapshots-badge" aria-hidden="true">{f.number(openCount)}</span> : null}
    </button>
    {open ? <div ref={panel} tabIndex={-1} className="vis-popover vis-tl-comments-popover" role="dialog" aria-label={m.title} onKeyDown={event => {
      // The editor plays, marks and steps on plain keys, and the canvas behind it undoes: nothing pressed here is theirs.
      // Tab goes on to the editor, which keeps the focus inside itself.
      if (event.key === 'Tab') return
      event.stopPropagation()
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
      event.preventDefault()
      onOpen(false)
      toggle.current?.focus()
    }}>
      <form className="vis-tl-comment-new" onSubmit={event => { event.preventDefault(); add() }}>
        <p className="vis-tl-comment-time">{draft.time ? m.fixedAt(time(draft.time)) : viewOnly ? m.viewOnly : <LiveTime clock={clock} label={live} />}</p>
        <textarea ref={composer} aria-label={m.newComment} placeholder={viewOnly ? undefined : m.placeholder} rows={3} maxLength={COMMENT_BODY_MAX} value={draft.body} readOnly={busy || (viewOnly && !draft.time)}
          onChange={event => { const body = event.target.value; setDraft(previous => typeDraft(previous, body, () => commentTimeAt(clock.now(), range, durationMs))) }}
          onKeyDown={event => submitKey(event, add)} />
        {/* Not disabled while adding: a disabled button drops the focus, and the next key would play the timeline */}
        <button type="submit" className="is-primary" disabled={!draft.body.trim()} aria-busy={busy || undefined}>{busy ? m.adding : m.add}</button>
      </form>
      {error || list.error ? <div className="vis-tl-comment-error" role="alert"><span>{describeError(error || list.error, locale)}</span>
        {!error ? <button type="button" onClick={() => void list.reload()}>{m.retry}</button> : null}</div> : null}
      {removed ? <div className="vis-tl-comment-notice" role="status"><span>{m.deleted}</span>
        <button type="button" data-undo onClick={undoRemove}>{m.undo}</button>
        <button type="button" aria-label={m.dismiss} onClick={() => { setRemoved(null); focusSoon() }}>×</button></div> : null}
      {orphans.map(edit => <div key={edit.threadId} className="vis-tl-comment-orphan" role="group" aria-label={m.editBody}>
        <p role="status">{m.gone}</p>
        <textarea aria-label={m.editBody} rows={3} maxLength={COMMENT_BODY_MAX} value={edit.body} readOnly={busy} onChange={event => patchEdit(edit.threadId, { ...edit, body: event.target.value })} />
        <div className="vis-tl-comment-actions">
          <button type="button" className="is-primary" disabled={!edit.body.trim()} onClick={() => addEditAsNew(edit)}>{m.addAsNew}</button>
          <button type="button" onClick={() => { patchEdit(edit.threadId, null); focusSoon() }}>{m.discard}</button>
        </div>
      </div>)}
      {!list.loaded ? <p className="vis-tl-snapshot-hint">{m.loading}</p>
        : !list.threads.length ? list.error ? null : <p className="vis-tl-snapshot-hint">{m.empty}</p>
        : !shown.length ? <p className="vis-tl-snapshot-hint">{m.noneOpen}</p> : null}
      {shown.length ? <ul className="vis-tl-comment-list" aria-label={m.list}>
        {shown.map(thread => {
          const edit = edits.find(candidate => candidate.threadId === thread.threadId)
          const state = edit && editState(edit, list.threads)
          const resolved = thread.resolvedAt !== null
          return <li key={thread.threadId} className={resolved ? 'is-resolved' : undefined} aria-current={thread.threadId === active || undefined}>
            <div className="vis-tl-comment-head">
              <button type="button" className="vis-tl-comment-seek" aria-label={m.goTo(time(thread))} onClick={() => seek(thread)}>{time(thread)}</button>
              {resolved ? <span className="vis-tl-comment-tag">{m.resolved}</span> : null}
              <time dateTime={new Date(thread.createdAt).toISOString()}>{f.dateTime(thread.createdAt)}</time>
            </div>
            {cutChangedSince(thread, list.revision) ? <p className="vis-tl-comment-changed">{m.cutChanged}</p> : null}
            {edit && state ? <form className="vis-tl-comment-edit" onSubmit={event => { event.preventDefault(); save(edit) }}>
              {state.kind === 'changed' ? <div className="vis-tl-comment-latest" role="status"><span>{m.latest}</span><p>{state.latest.body}</p>
                <button type="button" onClick={() => { patchEdit(edit.threadId, keepMine(edit, state.latest)); focusSoon(`[data-editing="${CSS.escape(edit.threadId)}"]`) }}>{m.keepMine}</button></div> : null}
              <textarea autoFocus data-editing={thread.threadId} aria-label={m.editBody} rows={3} maxLength={COMMENT_BODY_MAX} value={edit.body} readOnly={busy}
                onChange={event => patchEdit(edit.threadId, { ...edit, body: event.target.value })} onKeyDown={event => submitKey(event, () => save(edit))} />
              <div className="vis-tl-comment-actions">
                <button type="submit" className="is-primary" disabled={!edit.body.trim() || state.kind !== 'ready'}>{m.save}</button>
                <button type="button" onClick={() => closeEdit(edit.threadId)}>{m.cancel}</button>
              </div>
            </form> : <>
              <p className="vis-tl-comment-body">{thread.body}</p>
              <div className="vis-tl-comment-actions">
                <button type="button" onClick={() => setResolved(thread, !resolved)}>{resolved ? m.reopen : m.resolve}</button>
                <button type="button" data-edit={thread.threadId} onClick={() => setEdits(previous => [...previous, startEdit(thread)])}>{m.edit}</button>
                <button type="button" onClick={() => remove(thread)}>{m.delete}</button>
              </div>
            </>}
          </li>
        })}
      </ul> : null}
      {resolvedCount ? <button type="button" className="vis-tl-comment-resolved-toggle" aria-pressed={showResolved} onClick={() => setShowResolved(!showResolved)}>{m.showResolved(f.number(resolvedCount))}</button> : null}
    </div> : null}
  </div>
}
