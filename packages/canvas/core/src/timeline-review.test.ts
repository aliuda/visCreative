import { describe, expect, it } from 'vitest'
import { eq, openSpaceDb, spaceSchema as s } from '@vis/storage'
import { createCanvasService } from './service'
import { timelineReviewState } from './timeline-review'
import { PROJECT_ROLE } from './roles'

describe('timeline review state (RFC 0058 1.3)', () => {
  it('reads the revisions of the slot itself: author cut, non-author history, stripped history', () => {
    const db = openSpaceDb(':memory:')
    let clock = 1_800_000_000_000
    const canvas = createCanvasService({ db, role: PROJECT_ROLE, now: () => ++clock })
    canvas.apply({ kind: 'user' }, { requestId: 'create', ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Cut', x: 0, y: 0 }] })
    const slot = db.select().from(s.slots).where(eq(s.slots.contentType, 'timeline')).get()!
    expect(timelineReviewState(db, slot.id)).toBe('author_edited')

    // The same revision written by a non-author no longer makes the timeline the author's cut
    db.update(s.operations).set({ actorKind: 'system' }).run()
    expect(timelineReviewState(db, slot.id)).toBeNull()

    // A gap in the kept revisions fails closed
    db.delete(s.slotRevisions).where(eq(s.slotRevisions.slotId, slot.id)).run()
    expect(timelineReviewState(db, slot.id)).toBe('history_missing')
  })
})
