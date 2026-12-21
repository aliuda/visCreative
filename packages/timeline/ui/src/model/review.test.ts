import { describe, expect, it } from 'vitest'
import { acceptInput, draftDirty, revertInput, reviewFailure } from './review'

const failure = (reason: string, params?: Record<string, unknown>) => ({ code: 'revision_conflict', message: reason, data: { reason, ...(params ? { params } : {}) } })
const edit = (status: 'available' | 'overwrite' | 'unavailable', laterRevisions = 0) => ({ lastRevision: 4, revert: { status, removesTimeline: false, laterRevisions } })

describe('RFC 0058 1.3 review model', () => {
  it('treats anything unsaved or conflicting as a dirty draft', () => {
    expect(draftDirty({ saveState: 'saved', conflict: null })).toBe(false)
    for (const saveState of ['saving', 'unsaved', 'conflict'] as const) expect(draftDirty({ saveState, conflict: null })).toBe(true)
    expect(draftDirty({ saveState: 'saved', conflict: { theirs: { version: 1, tracks: [] }, revision: 3 } })).toBe(true)
  })

  it('accepts against the shown revision and overwrites only a stale proposal', () => {
    expect(acceptInput({ baseRevision: 3 }, 3)).toEqual({ expectedRevision: 3 })
    expect(acceptInput({ baseRevision: 3 }, 5)).toEqual({ expectedRevision: 5, overwrite: true })
  })

  it('reverts against the revision the row was read at, overwriting exactly the later revisions', () => {
    expect(revertInput(edit('available'))).toEqual({ expectedRevision: 4 })
    expect(revertInput(edit('overwrite', 2))).toEqual({ expectedRevision: 6, overwrite: true })
  })

  it('maps every refusal to a next step instead of a silent failure', () => {
    expect(reviewFailure(failure('revision_conflict'))).toBe('changed')
    expect(reviewFailure({ code: 'revision_conflict', message: 'changed' })).toBe('changed')
    expect(reviewFailure(failure('timeline.proposal_stale'))).toBe('stale')
    expect(reviewFailure(failure('timeline.proposal_resolved', { status: 'accepted' }))).toBe('resolved')
    expect(reviewFailure(failure('timeline.revert_needs_overwrite'))).toBe('needs_overwrite')
    expect(reviewFailure(failure('canvas.history_conflict', { reason: 'node_changed' }))).toBe('changed_since')
    expect(reviewFailure(failure('canvas.history_conflict'))).toBe('changed_since')
    expect(reviewFailure(failure('canvas.history_conflict', { reason: 'history_missing' }))).toBe('history_missing')
    for (const reason of ['already_reverted', 'history_missing', 'author_edited'] as const) expect(reviewFailure(failure('timeline.revert_unavailable', { reason }))).toBe(reason)
    expect(reviewFailure(failure('timeline.revert_unavailable', { reason: 'not_agent' }))).toBe('other')
    expect(reviewFailure(failure('canvas.slot_not_found'))).toBe('gone')
    expect(reviewFailure(failure('timeline.proposal_not_found'))).toBe('gone')
    expect(reviewFailure(new Error('socket closed'))).toBe('other')
    expect(reviewFailure(null)).toBe('other')
  })
})
