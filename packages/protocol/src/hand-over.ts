import { z } from 'zod'
import { Id, MediaKind, RequestId } from './common'

// RFC 0062: the author hands one task over. Until it ends, its sessions work without asking and with the author's own reach
// on this computer, the login Keychain included. One count of pictures, clips and audio covers what they generate through the
// app. It guards against mistakes: an Agent that takes a provider key can generate outside the app, uncounted. Only the author
// can start or end one; no Agent caller is registered for any method.

/** Outputs requested from paid services, by kind. Rendering on this computer is free and not counted. */
export const HandOverCounts = z.strictObject({ image: z.int().nonnegative(), video: z.int().nonnegative(), audio: z.int().nonnegative() })
export type HandOverCounts = z.infer<typeof HandOverCounts>
export const HAND_OVER_LIMIT_MAX = 999
const Limit = z.int().min(0).max(HAND_OVER_LIMIT_MAX)
export const HandOverLimits = z.strictObject({ image: Limit, video: Limit, audio: Limit })
export type HandOverLimits = z.infer<typeof HandOverLimits>

/** Why a session cannot be handed over. The error reason is `handover.<block>`. session_busy: its work is not in progress, or it organizes the memory or compacts its context. */
export const HandOverBlock = z.enum(['not_top_level', 'session_busy', 'already_active', 'sandbox_unavailable', 'agent_unsupported'])
export type HandOverBlock = z.infer<typeof HandOverBlock>

/** no_slot: work was left, and no execution slot could free up for it. finished: nothing left to do. author: ended or stopped by them. errors: the retry failed too. restarted: the app was restarted. */
export const HandOverEndReason = z.enum(['finished', 'no_slot', 'author', 'errors', 'restarted'])
export type HandOverEndReason = z.infer<typeof HandOverEndReason>

/** Carried by the summary of every session that takes part, so the status line needs no event of its own. */
export const HandOverSummary = z.object({
  handOverId: Id,
  /** The session the author handed over; the others are children created during it */
  leadSessionId: Id,
  status: z.enum(['active', 'ended']),
  /** The session was idle at Start, so the author's next message is the task. It begins with that message, which also sets startedAt. */
  awaitingTask: z.boolean(),
  endReason: HandOverEndReason.nullable(),
  startedAt: z.int(),
  endedAt: z.int().nullable(),
  limits: HandOverLimits,
  used: HandOverCounts,
  /** Requests refused so far, repeats included */
  refused: z.int().nonnegative(),
})
export type HandOverSummary = z.infer<typeof HandOverSummary>

/** One kind of refusal. The reason and params are those of the error the Agent got, so the UI words both the same way. */
export const HandOverRefusal = z.object({
  reason: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  /** What was asked for, in a few words, such as a method or a command */
  subject: z.string().max(200),
  /** The canvas node it was about, when the error names one, with its title at that time */
  target: z.object({ nodeId: Id, title: z.string() }).optional(),
  sessionId: Id,
  count: z.int().positive(),
  lastAt: z.int(),
})
export type HandOverRefusal = z.infer<typeof HandOverRefusal>
export const HAND_OVER_REFUSALS_MAX = 100

/**
 * What became of everything asked for, in outputs, free local renders included: used says what counts against the limit.
 * requested = delivered + library + failed + unknown + cancelled + pending.
 */
export const HandOverOutcome = z.object({
  requested: z.int().nonnegative(), delivered: z.int().nonnegative(),
  /** Arrived, but only in the library: its node was deleted or changed in the meantime */
  library: z.int().nonnegative(),
  failed: z.int().nonnegative(), unknown: z.int().nonnegative(),
  /** Never sent, shots a batch did not get to included, or a local render that was stopped */
  cancelled: z.int().nonnegative(),
  pending: z.int().nonnegative(),
  /** Sent by the service on top of what was asked for, and not part of the sum */
  extra: z.int().nonnegative(),
})
export type HandOverOutcome = z.infer<typeof HandOverOutcome>
export const HandOverGeneration = z.object({ image: HandOverOutcome, video: HandOverOutcome, audio: HandOverOutcome })
export type HandOverGeneration = z.infer<typeof HandOverGeneration>

/** The version this hand-over put on a node. It is pinned, so the report stays the same when the author goes on working. */
export const HandOverMedia = z.object({
  assetVersionId: Id,
  kind: MediaKind,
  width: z.int().nullable(),
  height: z.int().nullable(),
  durationMs: z.int().nullable(),
  /** A finished film: the node is the export of a timeline */
  exported: z.boolean(),
  hasAlpha: z.boolean(),
})
export type HandOverMedia = z.infer<typeof HandOverMedia>

export const HandOverChange = z.object({
  nodeId: Id,
  nodeKind: z.string(),
  title: z.string(),
  change: z.enum(['created', 'updated', 'deleted']),
  /** What was made, free local renders included. null when nothing arrived (yet), or when only the node itself changed. */
  media: HandOverMedia.nullable(),
})
export type HandOverChange = z.infer<typeof HandOverChange>
export const HAND_OVER_CHANGES_MAX = 200

/** One thing that waits for the author, by name and with where to open it. */
export const HandOverWaiting = z.object({
  /** library: the result arrived, but only in the library. unstarted: a child that never got an execution slot. */
  kind: z.enum(['suggestion', 'failed', 'unknown', 'library', 'unstarted']),
  /** null when no single node stands for it: an arrangement of the canvas, a library entry, a result whose node is gone */
  nodeId: Id.nullable(),
  nodeKind: z.string().nullable(),
  title: z.string(),
  /** Suggestions, or missing outputs */
  count: z.int().positive(),
  /** Which review to open; null for generation */
  proposal: z.enum(['text', 'scene', 'timeline', 'organize', 'entity', 'memory']).nullable(),
  /** The oldest of them that is still open; null for generation */
  proposalId: Id.nullable(),
  /** library only: what arrived */
  media: HandOverMedia.nullable(),
})
export type HandOverWaiting = z.infer<typeof HandOverWaiting>

/** A shot a batch left out, because the author set its picture or clip. The node is theirs. */
export const HandOverLeftAlone = z.object({ nodeId: Id, title: z.string(), shotNumber: z.int().positive() })
export type HandOverLeftAlone = z.infer<typeof HandOverLeftAlone>
export const HAND_OVER_ITEMS_MAX = 50

export const HandOverReport = HandOverSummary.extend({
  /** Canvas nodes this hand-over made or changed, newest first. Files changed elsewhere on the computer are not known. */
  changes: z.array(HandOverChange).max(HAND_OVER_CHANGES_MAX),
  changeCount: z.int().nonnegative(),
  generation: HandOverGeneration,
  refusals: z.array(HandOverRefusal).max(HAND_OVER_REFUSALS_MAX),
  /** Read when the report is: an item leaves once the author decided, or once a later result filled its node or shot */
  waiting: z.array(HandOverWaiting).max(HAND_OVER_ITEMS_MAX),
  waitingCount: z.int().nonnegative(),
  leftAlone: z.array(HandOverLeftAlone).max(HAND_OVER_ITEMS_MAX),
  leftAloneCount: z.int().nonnegative(),
  /** New turns the app started after a failed one */
  retries: z.int().nonnegative(),
})
export type HandOverReport = z.infer<typeof HandOverReport>

/** What the dialog needs before the author decides. */
export const HandOverPlan = z.object({
  /** null when it can start */
  blocked: HandOverBlock.nullable(),
  /** Its task is running, or waits to go on: Start takes it over instead of asking for one */
  working: z.boolean(),
  /** False in a written work, which has no generation: the dialog leaves the numbers out */
  generation: z.boolean(),
  /** Paid Agent jobs left today, by kind; null when there is no daily limit */
  remainingToday: z.object({ image: z.int().nonnegative().nullable(), video: z.int().nonnegative().nullable(), audio: z.int().nonnegative().nullable() }),
})
export type HandOverPlan = z.infer<typeof HandOverPlan>

/** The payload of a transcript notice with this code carries handOverId; the UI shows the report card in its place. */
export const HAND_OVER_ENDED_NOTICE = 'hand_over_ended'

export const handOver = {
  plan: { params: z.strictObject({ sessionId: Id }), result: HandOverPlan },
  // working: what the plan said when the author decided. Start refuses if that is no longer so. Optional only so that a page
  // from before the field gets a refusal in words; without it nothing starts.
  start: { params: z.strictObject({ requestId: RequestId, sessionId: Id, limits: HandOverLimits, working: z.boolean().optional() }), result: HandOverSummary },
  // Ending twice returns the ended one
  end: { params: z.strictObject({ requestId: RequestId, handOverId: Id }), result: HandOverSummary },
  report: { params: z.strictObject({ handOverId: Id }), result: HandOverReport },
} as const
