import { commentSpan, TIMELINE_LIMITS, type TimelineCommentThread } from '@vis/protocol'
import { timecode, timeToPx } from './geometry'
import { activeSpan, type ReviewRange } from './review-range'

/** What a new note points at: a moment, or the In/Out range */
export type CommentTime = { timeMs: number } | { range: { startMs: number; endMs: number } }

/** The In/Out range when both marks are set, otherwise the playhead, in the integer milliseconds the contract takes */
export function commentTimeAt(playheadMs: number, range: ReviewRange, durationMs: number): CommentTime {
  const span = activeSpan(range)
  if (span) return { range: span }
  const end = Math.min(TIMELINE_LIMITS.maxDurationMs, Math.max(0, Math.floor(durationMs)))
  return { timeMs: Math.max(0, Math.min(end, Math.round(Number.isFinite(playheadMs) ? playheadMs : 0))) }
}

/** The time of an existing note, to write the same note again */
export function timeOf(thread: Pick<TimelineCommentThread, 'timeMs' | 'range'>): CommentTime {
  return thread.range ? { range: { ...thread.range } } : { timeMs: thread.timeMs ?? 0 }
}

export function commentTimecode(time: { timeMs?: number | undefined; range?: { startMs: number; endMs: number } | undefined }, fps: number, number?: (value: number) => string): string {
  const { startMs, endMs } = commentSpan(time)
  return endMs === undefined ? timecode(startMs, fps, number) : `${timecode(startMs, fps, number)} – ${timecode(endMs, fps, number)}`
}

/** A new note's text and its time. The time is taken when typing starts and stays until the text is empty again. */
export type CommentDraft = { body: string; time: CommentTime | null }
export const EMPTY_DRAFT: CommentDraft = { body: '', time: null }

export function typeDraft(draft: CommentDraft, body: string, now: () => CommentTime): CommentDraft {
  return { body, time: body ? draft.time ?? now() : null }
}

export const openComments = (threads: readonly TimelineCommentThread[]) => threads.filter(thread => thread.resolvedAt === null)

/** Resolved notes stay out of the list unless asked for, except one the author opened or has unsaved text in */
export function listedComments(threads: readonly TimelineCommentThread[], showResolved: boolean, keep: ReadonlySet<string>): TimelineCommentThread[] {
  return threads.filter(thread => showResolved || thread.resolvedAt === null || keep.has(thread.threadId))
}

/** True when the timeline has a newer revision than the one the note was written on */
export const cutChangedSince = (thread: Pick<TimelineCommentThread, 'contentRevision'>, revision: number) => thread.contentRevision < revision

/** Smallest click target, and so the smallest distance between two pins */
export const PIN_TARGET_PX = 24

/** One pin on the ruler. Notes closer together than a click target share it, in time order. */
export type CommentPin = { atMs: number; threads: TimelineCommentThread[] }
export type CommentBar = { threadId: string; startMs: number; endMs: number }

/**
 * Pins and span bars of the open notes. A note past the end of the cut sits at the end. Pins are grouped before the
 * caller drops those out of view, so scrolling never regroups them.
 */
export function commentMarks(threads: readonly TimelineCommentThread[], durationMs: number, zoom: number): { pins: CommentPin[]; bars: CommentBar[] } {
  const clamp = (ms: number) => Math.max(0, Math.min(ms, durationMs))
  const pins: CommentPin[] = []
  const bars: CommentBar[] = []
  const placed = openComments(threads).map(thread => ({ thread, ...commentSpan(thread) })).sort((a, b) => a.startMs - b.startMs)
  for (const { thread, startMs, endMs } of placed) {
    const atMs = clamp(startMs)
    const last = pins.at(-1)
    if (last && timeToPx(atMs - last.atMs, zoom) < PIN_TARGET_PX) last.threads.push(thread)
    else pins.push({ atMs, threads: [thread] })
    if (endMs !== undefined && clamp(endMs) > atMs) bars.push({ threadId: thread.threadId, startMs: atMs, endMs: clamp(endMs) })
  }
  return { pins, bars }
}

/** The note a click on a shared pin opens: the first, then each next one, then the first again */
export function nextInPin(pin: CommentPin, active: string | null): TimelineCommentThread {
  return pin.threads[(pin.threads.findIndex(thread => thread.threadId === active) + 1) % pin.threads.length]!
}

/** Unsaved text for an existing note, with the version it started from */
export type CommentEdit = { threadId: string; body: string; base: { body: string; revision: number }; time: CommentTime }

export function startEdit(thread: TimelineCommentThread): CommentEdit {
  return { threadId: thread.threadId, body: thread.body, base: { body: thread.body, revision: thread.revision }, time: timeOf(thread) }
}

/**
 * What saving an edit would do now. A newer revision with the same text (resolved elsewhere, say) loses nothing; other
 * text is shown to the author before it is replaced, and a deleted note leaves only the typed text.
 */
export type EditState = { kind: 'ready'; revision: number } | { kind: 'changed'; latest: TimelineCommentThread } | { kind: 'gone' }

export function editState(edit: CommentEdit, threads: readonly TimelineCommentThread[]): EditState {
  const latest = threads.find(thread => thread.threadId === edit.threadId)
  if (!latest) return { kind: 'gone' }
  if (latest.revision <= edit.base.revision) return { kind: 'ready', revision: edit.base.revision }
  return latest.body === edit.base.body ? { kind: 'ready', revision: latest.revision } : { kind: 'changed', latest }
}

/** The author has seen the newer text and keeps their own */
export function keepMine(edit: CommentEdit, latest: TimelineCommentThread): CommentEdit {
  return { ...edit, base: { body: latest.body, revision: latest.revision } }
}

const failure = (error: unknown) => error as { code?: unknown; data?: { reason?: unknown } } | null

/** An older daemon has no review notes; anything else is a failure worth showing */
export const commentsUnsupported = (error: unknown) => failure(error)?.code === 'method_not_found'

/** The note is not what the author saw: reread it before they decide */
export function commentMoved(error: unknown): boolean {
  const reason = failure(error)?.data?.reason
  return reason === 'timeline.comment_changed' || reason === 'timeline.comment_not_found' || failure(error)?.code === 'revision_conflict'
}

/** The notes a proposal cites, in its order; thread is null for one deleted since */
export function citedComments(ids: readonly string[] | undefined, threads: readonly TimelineCommentThread[]): { threadId: string; thread: TimelineCommentThread | null }[] {
  return (ids ?? []).map(threadId => ({ threadId, thread: threads.find(thread => thread.threadId === threadId) ?? null }))
}
