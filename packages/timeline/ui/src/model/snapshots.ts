import { BLOCKING_SNAPSHOT_ISSUES, timelineDocStats, type TimelineDoc, type TimelineSnapshotIssue } from '@vis/protocol'
import type { TimelineDraft } from '../types'
import { diffClips, sameValue } from './edit'

// RFC 0024 named snapshots (#45): what the Snapshots panel and A/B compare derive from documents. Pure, so the panel's
// figures and the read-only view of a snapshot are tested without a browser.

export type SnapshotDiff = {
  /** Media clips restoring the snapshot would add, remove or change, by clip ID */
  added: number
  removed: number
  changed: number
  /** Captions and titles, counted the same way */
  captionsAdded: number
  captionsRemoved: number
  captionsChanged: number
  /** Snapshot duration minus current duration */
  durationDeltaMs: number
  /** Snapshot caption count minus current caption count */
  captionDelta: number
  /** Track settings (mute, volume, hidden, ducking, names, order), output or loudness target differ */
  settings: boolean
  /** True only when the documents are wholly equal, so restoring would change nothing at all */
  same: boolean
}

/** What restoring `snapshot` over `current` would do, read from the current draft's side */
export function snapshotDiff(current: TimelineDoc, snapshot: TimelineDoc): SnapshotDiff {
  const clips = diffClips(current, snapshot)
  const captions = diffCaptions(current, snapshot)
  const now = timelineDocStats(current)
  const then = timelineDocStats(snapshot)
  const count = (list: readonly { type: string }[], type: string) => list.filter(entry => entry.type === type).length
  const diff = {
    added: count(clips, 'added'), removed: count(clips, 'removed'), changed: count(clips, 'changed'),
    captionsAdded: count(captions, 'added'), captionsRemoved: count(captions, 'removed'), captionsChanged: count(captions, 'changed'),
    durationDeltaMs: then.durationMs - now.durationMs,
    captionDelta: then.textCount - now.textCount,
  }
  // Everything but the clips themselves, which the counts above already cover
  const settingsOf = (doc: TimelineDoc) => ({ ...doc, tracks: doc.tracks.map(({ clips: _, ...track }) => track), textTracks: (doc.textTracks ?? []).map(({ clips: _, ...track }) => track) })
  const same = sameValue(current, snapshot)
  return { ...diff, settings: !same && !sameValue(settingsOf(current), settingsOf(snapshot)), same }
}

function diffCaptions(before: TimelineDoc, after: TimelineDoc): { type: 'added' | 'removed' | 'changed' }[] {
  const flatten = (doc: TimelineDoc) => new Map((doc.textTracks ?? []).flatMap(track => track.clips.map(clip => [clip.id, JSON.stringify({ track: track.id, clip })] as const)))
  const a = flatten(before)
  const b = flatten(after)
  const out: { type: 'added' | 'removed' | 'changed' }[] = []
  for (const [id, value] of a) {
    const other = b.get(id)
    if (other === undefined) out.push({ type: 'removed' })
    else if (other !== value) out.push({ type: 'changed' })
  }
  for (const id of b.keys()) if (!a.has(id)) out.push({ type: 'added' })
  return out
}

/** Issues grouped for the panel: blocking ones explain why Restore is off, the rest only inform */
export function snapshotIssueSummary(issues: readonly TimelineSnapshotIssue[]) {
  const clips = (kind: TimelineSnapshotIssue['kind']) => new Set(issues.filter(issue => issue.kind === kind).map(issue => issue.clipId ?? '')).size
  return {
    blocking: issues.some(issue => BLOCKING_SNAPSHOT_ISSUES.has(issue.kind)),
    sourceMissing: clips('source_missing'),
    fontMissing: clips('font_missing'),
    invalid: issues.find(issue => issue.kind === 'invalid')?.reason ?? (issues.some(issue => issue.kind === 'invalid') ? '' : undefined),
    sourceDeleted: clips('source_deleted'),
    versionChanged: clips('version_changed'),
  }
}

/**
 * The working draft as the editor parts see it while the author views snapshot B: B's document, with every write a
 * no-op. Draft A keeps its own document, unsaved edits, undo stack and background saves underneath, untouched.
 */
export function viewOnlyDraft(draft: TimelineDraft, doc: TimelineDoc): TimelineDraft {
  return {
    ...draft, doc, conflict: null, readOnly: true,
    edit: () => undefined, replace: () => ({ status: 'conflict', undoDepth: 0 }), undo() {}, redo() {}, canUndo: false, canRedo: false, undoDepth: 0,
    loadTheirs() {}, keepMine() {}, setCaptionLinkage() {},
  }
}
