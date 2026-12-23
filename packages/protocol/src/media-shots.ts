import { z } from 'zod'
import { Id, RequestId, Revision } from './common'

// RFC 0058 2.2: shots of a source, the descriptions people and Agents write on them, and search over timed text.
// Times on a source are source milliseconds of one immutable asset version.

export const SHOT_LIMITS = {
  /** Cuts closer together than this are one cut, so a flash does not become a shot */
  minShotMs: 200,
  /** One analysis keeps this many shots; the last one then runs to the end and the result says truncated */
  shots: 5000,
  /** Shots per page; also the most keyframes one call extracts */
  page: 60,
  labelChars: 500,
  labelsPerVersion: 2000,
  opsPerCall: 100,
} as const

/**
 * What the flags compare with. They describe the picture, never its worth, and every result carries them. blur is
 * FFmpeg blurdetect at the analysis size, shake the mean change of frame-to-frame motion in percent of the frame.
 * Shake sees the picture, not the camera: below 2 a busy but locked-off shot would be flagged, and a subject that fills
 * the frame and sways still can be.
 */
export const SHOT_REFERENCE = { blackShare: 0.5, blur: 12, shakePercent: 2 } as const

const Ms = z.int().nonnegative()
const span = { startMs: Ms, endMs: Ms.positive() }
const ordered = (p: { startMs: number; endMs: number }) => p.endMs > p.startMs
const orderedMessage = { message: 'endMs must be greater than startMs' }
export const ShotRange = z.strictObject(span).refine(ordered, orderedMessage)

export const ShotMetric = z.enum(['black', 'blur', 'shake'])
export type ShotMetric = z.infer<typeof ShotMetric>
export const ShotFlag = z.enum(['black', 'blurry', 'shaky'])
export type ShotFlag = z.infer<typeof ShotFlag>

/** null: not measured, because this FFmpeg lacks the filter (see unavailable) or the shot is too short or black */
export const ShotMeasure = z.strictObject({
  ...span,
  keyframeMs: Ms,
  blackMs: Ms.nullable(),
  blur: z.number().nonnegative().nullable(),
  shakePercent: z.number().nonnegative().nullable(),
})
export type ShotMeasure = z.infer<typeof ShotMeasure>

/** The whole source, as the local cache keeps it. Flags are derived on read, so new references need no new decode. */
export const ShotAnalysis = z.strictObject({
  durationMs: Ms,
  shots: z.array(ShotMeasure).max(SHOT_LIMITS.shots),
  unavailable: z.array(ShotMetric),
  truncated: z.boolean(),
})
export type ShotAnalysis = z.infer<typeof ShotAnalysis>

export function shotFlags(shot: ShotMeasure): ShotFlag[] {
  const flags: ShotFlag[] = []
  if (shot.blackMs !== null && shot.blackMs >= (shot.endMs - shot.startMs) * SHOT_REFERENCE.blackShare) flags.push('black')
  if (shot.blur !== null && shot.blur >= SHOT_REFERENCE.blur) flags.push('blurry')
  if (shot.shakePercent !== null && shot.shakePercent >= SHOT_REFERENCE.shakePercent) flags.push('shaky')
  return flags
}

export const ShotLabel = z.strictObject({
  labelId: Id,
  assetVersionId: Id,
  ...span,
  text: z.string().min(1).max(SHOT_LIMITS.labelChars),
  /** user once the author wrote or changed it; an Agent can no longer change or remove it */
  editedBy: z.enum(['user', 'agent']),
  revision: Revision,
  updatedAt: z.int(),
})
export type ShotLabel = z.infer<typeof ShotLabel>

const Text = z.string().trim().min(1).max(SHOT_LIMITS.labelChars)
export const ShotLabelOp = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), ...span, text: Text }),
  z.strictObject({ op: z.literal('update'), labelId: Id, expectedRevision: Revision, startMs: Ms.optional(), endMs: Ms.positive().optional(), text: Text.optional() }),
  z.strictObject({ op: z.literal('delete'), labelId: Id, expectedRevision: Revision }),
])
export type ShotLabelOp = z.infer<typeof ShotLabelOp>

export const SHOT_LABEL_REASONS = [
  'media.label_author_owned', 'media.label_overlap', 'media.label_not_found', 'media.label_revision_conflict', 'media.label_limit', 'media.time_out_of_bounds',
] as const
export type ShotLabelReason = (typeof SHOT_LABEL_REASONS)[number]
export type ShotLabelResult =
  | { ok: true; labels: ShotLabel[]; written: string[]; deleted: string[] }
  | { ok: false; reason: ShotLabelReason; opIndex: number; labelId?: string }

/**
 * The one rule for label writes: ops apply in order, all or none. The author may do anything. An Agent never changes or
 * removes a label the author wrote or edited, and never adds over an existing label, so its descriptions stay one lane
 * and a repeated run cannot pile up copies.
 */
export function applyShotLabelOps(current: readonly ShotLabel[], ops: readonly ShotLabelOp[], ctx: {
  assetVersionId: string; actor: 'user' | 'agent'; now: number; newId(): string; durationMs?: number
}): ShotLabelResult {
  const labels = new Map(current.map(label => [label.labelId, label]))
  const written = new Set<string>()
  const deleted = new Set<string>()
  for (const [opIndex, op] of ops.entries()) {
    const refuse = (reason: ShotLabelReason, labelId?: string): ShotLabelResult => ({ ok: false, reason, opIndex, ...(labelId ? { labelId } : {}) })
    const blocked = (startMs: number, endMs: number, except?: string) => ctx.actor === 'agent'
      ? [...labels.values()].find(label => label.labelId !== except && label.startMs < endMs && label.endMs > startMs) : undefined
    const old = op.op === 'add' ? undefined : labels.get(op.labelId)
    if (op.op !== 'add') {
      if (!old) return refuse('media.label_not_found', op.labelId)
      if (ctx.actor === 'agent' && old.editedBy === 'user') return refuse('media.label_author_owned', old.labelId)
      if (old.revision !== op.expectedRevision) return refuse('media.label_revision_conflict', old.labelId)
      if (op.op === 'delete') {
        labels.delete(old.labelId)
        // A label added and removed in one call never existed
        if (current.some(label => label.labelId === old.labelId)) deleted.add(old.labelId)
        written.delete(old.labelId)
        continue
      }
    }
    const startMs = op.startMs ?? old!.startMs
    const endMs = op.endMs ?? old!.endMs
    if (endMs <= startMs || (ctx.durationMs !== undefined && endMs > ctx.durationMs)) return refuse('media.time_out_of_bounds', old?.labelId)
    const clash = blocked(startMs, endMs, old?.labelId)
    if (clash) return refuse(clash.editedBy === 'user' ? 'media.label_author_owned' : 'media.label_overlap', clash.labelId)
    if (!old && labels.size >= SHOT_LIMITS.labelsPerVersion) return refuse('media.label_limit')
    const labelId = old?.labelId ?? ctx.newId()
    labels.set(labelId, { labelId, assetVersionId: ctx.assetVersionId, startMs, endMs, text: op.text ?? old!.text, editedBy: ctx.actor, revision: (old?.revision ?? 0) + 1, updatedAt: ctx.now })
    written.add(labelId)
  }
  const sorted = [...labels.values()].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || (a.labelId < b.labelId ? -1 : 1))
  return { ok: true, labels: sorted, written: [...written], deleted: [...deleted] }
}

// -- media.analyze video.shots ---------------------------------------

export const ShotsParams = z.strictObject({
  range: ShotRange.optional(),
  cursor: z.string().max(64).optional(),
  keyframes: z.boolean().optional(),
})

export const ShotView = ShotMeasure.extend({
  flags: z.array(ShotFlag),
  /** Local path of the frame at keyframeMs, with keyframes: true */
  keyframePath: z.string().optional(),
})
export type ShotView = z.infer<typeof ShotView>

export const ShotsReady = z.strictObject({
  status: z.literal('ready'), operation: z.literal('video.shots'), assetVersionId: Id, nextCursor: z.string().max(64).optional(),
  durationMs: Ms, truncated: z.boolean(),
  reference: z.strictObject({ blackShare: z.number(), blur: z.number(), shakePercent: z.number() }),
  unavailable: z.array(ShotMetric),
  shots: z.array(ShotView).max(SHOT_LIMITS.page),
  /** Labels that overlap the shots on this page */
  labels: z.array(ShotLabel).max(SHOT_LIMITS.labelsPerVersion),
})
export type ShotsReady = z.infer<typeof ShotsReady>

// -- media.search ----------------------------------------------------

export const MEDIA_SEARCH_LIMITS = { query: 200, hits: 50, snippet: 300, bytes: 32 * 1024, trigram: 3 } as const
export const MediaSearchKind = z.enum(['transcript', 'label', 'caption'])
export type MediaSearchKind = z.infer<typeof MediaSearchKind>

const hit = { ...span, snippet: z.string().max(MEDIA_SEARCH_LIMITS.snippet) }
export const MediaSearchHit = z.discriminatedUnion('kind', [
  // Source milliseconds. nodeId and slotId name a live slot that holds or held this version; absent when none does.
  z.strictObject({ kind: z.literal('transcript'), ...hit, assetVersionId: Id, nodeId: Id.optional(), slotId: Id.optional(), title: z.string().optional() }),
  z.strictObject({ kind: z.literal('label'), ...hit, assetVersionId: Id, nodeId: Id.optional(), slotId: Id.optional(), title: z.string().optional(), labelId: Id, editedBy: z.enum(['user', 'agent']) }),
  // Sequence milliseconds of the timeline's current revision
  z.strictObject({ kind: z.literal('caption'), ...hit, nodeId: Id, slotId: Id, title: z.string().optional(), revision: Revision, clipId: Id }),
])
export type MediaSearchHit = z.infer<typeof MediaSearchHit>

export const mediaShots = {
  labelShots: {
    params: z.strictObject({ requestId: RequestId, assetVersionId: Id, ops: z.array(ShotLabelOp).min(1).max(SHOT_LIMITS.opsPerCall) }),
    result: z.strictObject({ labels: z.array(ShotLabel).max(SHOT_LIMITS.opsPerCall), deletedLabelIds: z.array(Id).max(SHOT_LIMITS.opsPerCall) }),
  },
  shotLabels: {
    params: z.strictObject({ assetVersionId: Id }),
    result: z.strictObject({ labels: z.array(ShotLabel).max(SHOT_LIMITS.labelsPerVersion) }),
  },
  search: {
    params: z.strictObject({
      query: z.string().trim().min(1).max(MEDIA_SEARCH_LIMITS.query),
      kinds: z.array(MediaSearchKind).min(1).max(3).optional(),
      assetVersionId: Id.optional(),
      limit: z.int().min(1).max(MEDIA_SEARCH_LIMITS.hits).default(20),
    }),
    // status lets the gateway's evidence delivery recheck the turn and show the first-use notice, as for media.analyze
    result: z.strictObject({ status: z.literal('ready'), hits: z.array(MediaSearchHit).max(MEDIA_SEARCH_LIMITS.hits), truncated: z.boolean() }),
  },
} as const
