import { z } from 'zod'
import { Id, RequestId, Revision } from './common'
import { TimelineDoc, timelineDurationMs } from './timeline'

// RFC 0024 named snapshots (#45): named copies of a timeline document that the author can compare against the
// working draft and restore. They live beside revision history, never inside it: restoring writes a normal
// timeline.set revision, so undo, conflicts and exports behave exactly as for any other edit.

export const TIMELINE_SNAPSHOT_LIMITS = {
  /** Per timeline. Creation past the cap is refused rather than evicting the oldest: snapshots are the author's work. */
  perTimeline: 50,
  nameMax: 80,
  noteMax: 280,
} as const

const Count = z.int().nonnegative()
const Name = z.string().trim().min(1).max(TIMELINE_SNAPSHOT_LIMITS.nameMax)
// An empty note after trimming is stored as no note
const Note = z.string().trim().max(TIMELINE_SNAPSHOT_LIMITS.noteMax)

export const TimelineSnapshotActor = z.enum(['user', 'agent'])
export type TimelineSnapshotActor = z.infer<typeof TimelineSnapshotActor>

export const TimelineSnapshotSummary = z.object({
  snapshotId: Id,
  slotId: Id,
  name: z.string(),
  note: z.string().nullable(),
  /** Slot revision current when the snapshot was taken; the document may be an unsaved draft on top of it */
  sourceRevision: Revision,
  actorKind: TimelineSnapshotActor,
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
  durationMs: Count,
  /** Media clips on every track */
  clipCount: Count,
  /** Text clips (captions and titles) */
  textCount: Count,
})
export type TimelineSnapshotSummary = z.infer<typeof TimelineSnapshotSummary>

/**
 * Why a snapshot may not restore as it was saved, checked against the project as it is now.
 * source_missing and font_missing block restore (timeline.set would refuse the document); invalid is any other rule
 * timeline.set enforces, with its reason. source_deleted and version_changed only inform: a deleted node stays a valid
 * pin, and clips always pin the version they were cut from.
 */
export const TimelineSnapshotIssue = z.object({
  kind: z.enum(['source_missing', 'source_deleted', 'version_changed', 'font_missing', 'invalid']),
  clipId: Id.optional(),
  nodeId: Id.optional(),
  assetVersionId: Id.optional(),
  reason: z.string().optional(),
})
export type TimelineSnapshotIssue = z.infer<typeof TimelineSnapshotIssue>

export const TimelineSnapshotView = TimelineSnapshotSummary.extend({
  doc: TimelineDoc,
  issues: z.array(TimelineSnapshotIssue),
  /** False when an issue blocks restore */
  restorable: z.boolean(),
})
export type TimelineSnapshotView = z.infer<typeof TimelineSnapshotView>

export const BLOCKING_SNAPSHOT_ISSUES: ReadonlySet<TimelineSnapshotIssue['kind']> = new Set(['source_missing', 'font_missing', 'invalid'])

/** Summary figures of a document, shared by the server's list and the editor's "save" preview */
export function timelineDocStats(doc: TimelineDoc): { durationMs: number; clipCount: number; textCount: number } {
  return {
    durationMs: timelineDurationMs(doc),
    clipCount: doc.tracks.reduce((n, track) => n + track.clips.length, 0),
    textCount: (doc.textTracks ?? []).reduce((n, track) => n + track.clips.length, 0),
  }
}

export const timelineSnapshot = {
  create: {
    // doc omitted: the slot's current revision. The editor passes its working draft, which may be unsaved.
    params: z.strictObject({ requestId: RequestId, slotId: Id, name: Name, note: Note.optional(), doc: TimelineDoc.optional() }),
    result: TimelineSnapshotSummary,
  },
  list: {
    params: z.strictObject({ slotId: Id }),
    // Newest first
    result: z.object({ snapshots: z.array(TimelineSnapshotSummary), limit: Count }),
  },
  get: {
    params: z.strictObject({ snapshotId: Id }),
    result: TimelineSnapshotView,
  },
  rename: {
    // note omitted keeps the note; null or an empty string removes it
    params: z.strictObject({ snapshotId: Id, name: Name, note: Note.nullable().optional() }),
    result: TimelineSnapshotSummary,
  },
  delete: {
    params: z.strictObject({ snapshotId: Id }),
    result: z.object({ snapshotId: Id, deleted: z.literal(true) }),
  },
} as const
