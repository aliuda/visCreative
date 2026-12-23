import { z } from 'zod'
import { COMMENT_BODY_MAX, CommentRange } from './collaboration'
import { Id, RequestId, Revision } from './common'
import { TIMELINE_LIMITS } from './timeline'

// RFC 0058 2.6: the author's own review notes on a timeline in a local project. They use the time anchor of RFC 0053
// comments but not its methods: comment.* belongs to a multi-user host and stays unavailable here. There is one author,
// so a thread is one note without replies or a person, and only the author writes, resolves or deletes it.

export const TIMELINE_COMMENT_LIMITS = {
  perTimeline: 500,
  /** One page holds this many threads and about this much text, but always at least one thread */
  page: 100,
  pageChars: 48_000,
  /** Threads one timeline proposal can cite */
  cited: 20,
} as const

const Ms = z.int().nonnegative().max(TIMELINE_LIMITS.maxDurationMs)
/** Sequence milliseconds: a moment or a span. They do not move when the cut changes, see contentRevision. */
const time = { timeMs: Ms.optional(), range: CommentRange.refine(range => range.endMs <= TIMELINE_LIMITS.maxDurationMs, { message: 'range must lie within the timeline limit' }).optional() }
const oneTime = (p: { timeMs?: number | undefined; range?: unknown }) => (p.timeMs === undefined) !== (p.range === undefined)
const oneTimeMessage = { path: ['timeMs'], message: 'pass exactly one of timeMs or range' }

export const TimelineCommentThread = z.object({
  threadId: Id, slotId: Id, nodeId: Id,
  ...time,
  body: z.string().min(1).max(COMMENT_BODY_MAX),
  /** Timeline revision the note was written on; the content at this time may have changed since */
  contentRevision: z.int().nonnegative(),
  resolvedAt: z.int().nullable(),
  revision: Revision,
  createdAt: z.int(), updatedAt: z.int(),
}).refine(oneTime, oneTimeMessage)
export type TimelineCommentThread = z.infer<typeof TimelineCommentThread>

/** Where a note starts and, for a span, ends */
export function commentSpan(note: { timeMs?: number | undefined; range?: { startMs: number; endMs: number } | undefined }): { startMs: number; endMs?: number } {
  return note.range ? { ...note.range } : { startMs: note.timeMs ?? 0 }
}

const Body = z.string().trim().min(1).max(COMMENT_BODY_MAX)
const ThreadResult = z.object({ thread: TimelineCommentThread })

export const timelineComments = {
  list: {
    params: z.strictObject({ slotId: Id, includeResolved: z.boolean().optional(), cursor: z.string().max(96).regex(/^\d{1,8}:[\w-]+$/).optional() }),
    // status lets the gateway's evidence delivery recheck the turn and show the first-use notice, as for media.search
    result: z.object({
      status: z.literal('ready'),
      /** Current timeline revision, to compare with contentRevision */
      revision: z.int().nonnegative(),
      threads: z.array(TimelineCommentThread).max(TIMELINE_COMMENT_LIMITS.page),
      nextCursor: z.string().optional(),
    }),
  },
  create: { params: z.strictObject({ requestId: RequestId, slotId: Id, ...time, body: Body }).refine(oneTime, oneTimeMessage), result: ThreadResult },
  edit: { params: z.strictObject({ requestId: RequestId, threadId: Id, expectedRevision: Revision, body: Body }), result: ThreadResult },
  setResolved: { params: z.strictObject({ requestId: RequestId, threadId: Id, expectedRevision: Revision, resolved: z.boolean() }), result: ThreadResult },
  delete: { params: z.strictObject({ requestId: RequestId, threadId: Id, expectedRevision: Revision }), result: z.object({ threadId: Id }) },
} as const
