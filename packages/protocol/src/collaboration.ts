import { z } from 'zod'
import { Id, RequestId, Revision } from './common'

// RFC 0053: host-agnostic collaboration contract. A multi-user host implements these; local studiod advertises
// collaboration: false and answers every method below with unavailable, so local projects behave as before.

/** Opaque, host-assigned identity of a person. Never derived from an email or account name by the client. */
export const UserId = z.string().min(1).max(128)
export type UserId = z.infer<typeof UserId>

export const Person = z.object({
  name: z.string().min(1).max(200),
  avatar: z.string().max(2048).optional(),
  // A CSS color the host chose for presence and attribution; the client falls back to its own palette.
  color: z.string().max(32).optional(),
})
export type Person = z.infer<typeof Person>

/** userId -> person. Ids that are missing here render as a former member. */
export const People = z.record(UserId, Person)
export type People = z.infer<typeof People>

export const HostCapabilities = z.object({ collaboration: z.boolean() })
export type HostCapabilities = z.infer<typeof HostCapabilities>

export const EffectiveCapabilities = z.object({
  role: z.enum(['owner', 'admin', 'editor', 'reviewer', 'viewer']),
  write: z.boolean(), exportReady: z.boolean(), assetUpload: z.boolean(),
})
// A partial effective set must never be accepted as a legacy collaboration-only advertisement.
const CollaborationOnly = HostCapabilities.extend({
  role: z.never().optional(), write: z.never().optional(),
  exportReady: z.never().optional(), assetUpload: z.never().optional(),
})
export const HelloCapabilities = z.union([
  EffectiveCapabilities.extend({ collaboration: z.literal(true) }), CollaborationOnly,
])
// A live downgrade can replace the four effective flags without repeating the handshake flag.
export const RuntimeCapabilities = z.union([
  EffectiveCapabilities.extend({ collaboration: z.boolean().optional() }), CollaborationOnly,
])
export type RuntimeCapabilities = z.infer<typeof RuntimeCapabilities>

// -- Presence (ephemeral, never stored, no seq) ----------------------

export const PresenceState = z.strictObject({
  // Canvas coordinates; null hides the cursor.
  cursor: z.strictObject({ x: z.number(), y: z.number() }).nullable().optional(),
  selection: z.array(Id).max(200).optional(),
  editing: z.strictObject({ nodeId: Id, slotId: Id.optional() }).nullable().optional(),
  viewport: z.strictObject({ x: z.number(), y: z.number(), zoom: z.number().positive() }).optional(),
})
export type PresenceState = z.infer<typeof PresenceState>

export const PresenceChanged = z.strictObject({
  spaceId: Id,
  userId: UserId,
  // null: the person left the project or their connection timed out.
  state: PresenceState.nullable(),
})
export type PresenceChanged = z.infer<typeof PresenceChanged>

// -- Comments and review requests -----------------------------------

export const CommentAnchor = z.discriminatedUnion('kind', [
  // revision pins the content the comment was written against; the client may show "changed since".
  // slotItemId points at an item inside the slot by its stable id, such as a script row or a timeline clip.
  z.strictObject({ kind: z.literal('node'), nodeId: Id, slotId: Id.optional(), slotItemId: z.string().min(1).max(128).optional(), revision: Revision.optional() }),
  z.strictObject({ kind: z.literal('canvas'), x: z.number(), y: z.number() }),
])
export type CommentAnchor = z.infer<typeof CommentAnchor>

/** Comment bodies are plain text. */
export const COMMENT_BODY_MAX = 4000

/** People a comment mentions; the host decides whom to notify. */
export const Mentions = z.array(UserId).max(50)

export const CommentView = z.object({
  commentId: Id,
  authorId: UserId,
  // Empty after deletion; the entry stays so replies keep their place.
  body: z.string().max(COMMENT_BODY_MAX),
  mentions: Mentions.optional(),
  createdAt: z.int(),
  editedAt: z.int().optional(),
  deletedAt: z.int().optional(),
  revision: Revision,
  // C019 §7.5: written by authorId's delegated agent through a grant; the grant itself stays with the host.
  via: z.literal('agent').optional(),
})
export type CommentView = z.infer<typeof CommentView>

export const ReviewAnswer = z.enum(['approved', 'changes_requested'])
export type ReviewAnswer = z.infer<typeof ReviewAnswer>

export const ReviewView = z.object({
  requestedBy: UserId,
  // complete: every reviewer answered; withdrawn: the requester took it back.
  status: z.enum(['open', 'complete', 'withdrawn']),
  reviewers: z.array(z.object({ userId: UserId, answer: ReviewAnswer.optional(), answeredAt: z.int().optional() })),
})
export type ReviewView = z.infer<typeof ReviewView>

export const CommentThreadView = z.object({
  threadId: Id,
  anchor: CommentAnchor,
  comments: z.array(CommentView),
  resolvedAt: z.int().optional(),
  resolvedBy: UserId.optional(),
  review: ReviewView.optional(),
  revision: Revision,
})
export type CommentThreadView = z.infer<typeof CommentThreadView>

export const CommentChanged = z.strictObject({
  spaceId: Id,
  threadId: Id,
  // Absent when the thread was removed; reread comment.list on reconnect.
  thread: CommentThreadView.optional(),
})
export type CommentChanged = z.infer<typeof CommentChanged>

const Body = z.string().trim().min(1).max(COMMENT_BODY_MAX)
const ThreadResult = z.object({ thread: CommentThreadView })

export const presence = {
  update: { params: PresenceState, result: z.object({}) },
} as const

export const comment = {
  list: {
    params: z.object({ nodeId: Id.optional(), includeResolved: z.boolean().optional() }),
    result: z.object({ threads: z.array(CommentThreadView) }),
  },
  create: { params: z.object({ requestId: RequestId, anchor: CommentAnchor, body: Body, mentions: Mentions.optional() }), result: ThreadResult },
  reply: { params: z.object({ requestId: RequestId, threadId: Id, body: Body, mentions: Mentions.optional() }), result: ThreadResult },
  // The host decides who may edit or delete a comment (typically its author) and enforces it; the client only hides actions.
  edit: { params: z.object({ requestId: RequestId, commentId: Id, body: Body, mentions: Mentions.optional(), expectedRevision: Revision }), result: ThreadResult },
  delete: { params: z.object({ requestId: RequestId, commentId: Id, expectedRevision: Revision }), result: ThreadResult },
  resolve: { params: z.object({ requestId: RequestId, threadId: Id, expectedRevision: Revision }), result: ThreadResult },
  reopen: { params: z.object({ requestId: RequestId, threadId: Id, expectedRevision: Revision }), result: ThreadResult },
} as const

export const review = {
  request: {
    params: z.object({ requestId: RequestId, nodeId: Id, reviewerIds: z.array(UserId).min(1).max(20), message: Body.optional() }),
    result: ThreadResult,
  },
  answer: { params: z.object({ requestId: RequestId, threadId: Id, answer: ReviewAnswer, message: Body.optional() }), result: ThreadResult },
  withdraw: { params: z.object({ requestId: RequestId, threadId: Id, expectedRevision: Revision }), result: ThreadResult },
} as const

export const COLLABORATION_METHOD_NAMES = [
  'presence.update',
  'comment.list', 'comment.create', 'comment.reply', 'comment.edit', 'comment.delete', 'comment.resolve', 'comment.reopen',
  'review.request', 'review.answer', 'review.withdraw',
] as const
export type CollaborationMethodName = (typeof COLLABORATION_METHOD_NAMES)[number]

export function isCollaborationMethod(name: string): name is CollaborationMethodName {
  return (COLLABORATION_METHOD_NAMES as readonly string[]).includes(name)
}
