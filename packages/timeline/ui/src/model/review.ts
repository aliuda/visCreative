import type { TimelineAgentEdit, TimelineProposalView } from '@vis/protocol'
import type { TimelineDraft } from '../types'

/** RFC 0058 1.3 draft guard: anything not yet saved, or a conflict, must be settled by the author before a review write */
export function draftDirty(draft: Pick<TimelineDraft, 'saveState' | 'conflict'>): boolean {
  return draft.saveState !== 'saved' || !!draft.conflict
}

/**
 * Accept carries the revision the author was shown. A stale proposal (made from an older revision) replaces the current
 * cut only with overwrite, which the author confirms separately; the server still refuses it if the revision moved again.
 */
export function acceptInput(proposal: Pick<TimelineProposalView, 'baseRevision'>, currentRevision: number): { expectedRevision: number; overwrite?: true } {
  return proposal.baseRevision === currentRevision ? { expectedRevision: currentRevision } : { expectedRevision: currentRevision, overwrite: true }
}

/** The live revision an Agent edit row was computed against */
export function editCurrentRevision(edit: Pick<TimelineAgentEdit, 'lastRevision' | 'revert'>): number {
  return edit.lastRevision + edit.revert.laterRevisions
}

/** Undo Agent edit names the exact revision the author saw; overwrite discards exactly the later revisions listed */
export function revertInput(edit: Pick<TimelineAgentEdit, 'lastRevision' | 'revert'>): { expectedRevision: number; overwrite?: true } {
  const expectedRevision = editCurrentRevision(edit)
  return edit.revert.status === 'overwrite' ? { expectedRevision, overwrite: true } : { expectedRevision }
}

export type ReviewFailure =
  /** The slot revision moved since the author looked: reread and ask again, never retry on their behalf */
  | 'changed'
  | 'stale'
  | 'resolved'
  | 'needs_overwrite'
  | 'changed_since'
  | 'already_reverted'
  | 'history_missing'
  | 'author_edited'
  | 'gone'
  | 'other'

/** Maps a review RPC failure to what the editor does next; the reason comes from ErrorData.reason and its params */
export function reviewFailure(error: unknown): ReviewFailure {
  const failure = error as { code?: unknown; data?: { reason?: unknown; params?: { reason?: unknown } } } | null
  const reason = failure?.data?.reason
  const detail = failure?.data?.params?.reason
  if (reason === 'timeline.proposal_stale') return 'stale'
  if (reason === 'timeline.proposal_resolved') return 'resolved'
  if (reason === 'timeline.revert_needs_overwrite') return 'needs_overwrite'
  if (reason === 'canvas.history_conflict') return detail === 'history_missing' ? 'history_missing' : 'changed_since'
  if (reason === 'timeline.revert_unavailable') {
    return detail === 'already_reverted' || detail === 'history_missing' || detail === 'author_edited' ? detail : 'other'
  }
  if (reason === 'canvas.slot_not_found' || reason === 'timeline.proposal_not_found') return 'gone'
  if (reason === 'revision_conflict' || (reason === undefined && failure?.code === 'revision_conflict')) return 'changed'
  return 'other'
}
