// RFC 0058 2.6 notes in the service: paging, revisions, events, citations, and everything a write must not touch.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { TIMELINE_COMMENT_LIMITS } from '@vis/protocol'
import { eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createTimelineCommentService, requireCitedComments, type TimelineCommentService } from './timeline-comments'

let db: SpaceDb
let service: TimelineCommentService
let clock: number
let req = 0
const rid = () => `req_${++req}`

beforeEach(() => {
  clock = 1000
  db = openSpaceDb(':memory:')
  for (const [id, kind] of [['cut', 'timeline'], ['other', 'timeline'], ['words', 'text']] as const) {
    db.insert(s.nodes).values({ id, kind, x: 0, y: 0, w: 1, h: 1, z: 0, createdAt: 1 }).run()
    db.insert(s.slots).values({ id: `slot-${id}`, nodeId: id, slotKey: 'main', contentType: kind, currentRevision: 4 }).run()
  }
  service = createTimelineCommentService(db, () => ++clock)
})
afterEach(() => { db.$client.close() })

const add = (timeMs: number, body = 'Hold this longer', slotId = 'slot-cut') => service.create({ requestId: rid(), slotId, timeMs, body }).thread
const list = (includeResolved = false) => service.list({ slotId: 'slot-cut', includeResolved }).threads
const reasonOf = (run: () => unknown) => { try { run() } catch (error) { return error as { code: string; details: unknown } } throw new Error('Expected a refusal') }

it('writes, edits, resolves, reopens and deletes a note, each with one event and no canvas history', () => {
  const span = service.create({ requestId: rid(), slotId: 'slot-cut', range: { startMs: 500, endMs: 900 }, body: 'Too dark' }).thread
  expect(span).toMatchObject({ slotId: 'slot-cut', nodeId: 'cut', range: { startMs: 500, endMs: 900 }, contentRevision: 4, resolvedAt: null, revision: 1 })
  expect(span).not.toHaveProperty('timeMs')
  const moment = add(100)
  expect(moment).toMatchObject({ timeMs: 100 })
  expect(moment).not.toHaveProperty('range')
  expect(list().map(note => note.threadId)).toEqual([moment.threadId, span.threadId])
  expect(service.edit({ requestId: rid(), threadId: moment.threadId, expectedRevision: 1, body: 'Two more seconds' }).thread).toMatchObject({ body: 'Two more seconds', timeMs: 100, revision: 2, createdAt: moment.createdAt })
  const resolved = service.setResolved({ requestId: rid(), threadId: moment.threadId, expectedRevision: 2, resolved: true }).thread
  expect(resolved.resolvedAt).toBeGreaterThan(0)
  expect([list().length, list(true).length]).toEqual([1, 2])
  expect(service.setResolved({ requestId: rid(), threadId: moment.threadId, expectedRevision: 3, resolved: false }).thread.resolvedAt).toBeNull()
  service.delete({ requestId: rid(), threadId: moment.threadId, expectedRevision: 4 })
  expect(list(true)).toEqual([span])
  const events = readEventsAfter(db, 0, 20)
  expect(events).toHaveLength(6)
  expect(events.every(event => event.type === 'timeline.commentsChanged' && (event.payload as { slotId: string }).slotId === 'slot-cut')).toBe(true)
  for (const table of [s.operations, s.undoEntries, s.slotRevisions]) expect(db.select().from(table).all()).toEqual([])
})

it('refuses a stale write, an unknown note, a slot that is no timeline and a deleted timeline', () => {
  const { threadId } = add(0)
  for (const run of [() => service.edit({ requestId: rid(), threadId, expectedRevision: 9, body: 'x' }), () => service.delete({ requestId: rid(), threadId, expectedRevision: 9 })]) {
    expect(reasonOf(run)).toMatchObject({ code: 'revision_conflict', details: { reason: 'timeline.comment_changed', params: { threadId, currentRevision: 1 } } })
  }
  expect(reasonOf(() => service.edit({ requestId: rid(), threadId: 'missing', expectedRevision: 1, body: 'x' }))).toMatchObject({ code: 'not_found', details: { reason: 'timeline.comment_not_found' } })
  expect(reasonOf(() => add(0, 'x', 'slot-words'))).toMatchObject({ details: { reason: 'timeline.slot_required' } })
  db.update(s.nodes).set({ deletedAt: 5 }).where(eq(s.nodes.id, 'cut')).run()
  expect(reasonOf(() => list())).toMatchObject({ code: 'not_found', details: { reason: 'canvas.slot_not_found' } })
  // Undoing the delete brings the notes back with the timeline
  db.update(s.nodes).set({ deletedAt: null }).where(eq(s.nodes.id, 'cut')).run()
  expect(list()).toHaveLength(1)
})

it('replays a request once', () => {
  const params = { requestId: rid(), slotId: 'slot-cut', timeMs: 5, body: 'Once' }
  expect(service.create(params)).toEqual(service.create(params))
  expect(list()).toHaveLength(1)
  expect(reasonOf(() => service.create({ ...params, body: 'Twice' }))).toMatchObject({ code: 'idempotency_conflict' })
})

it('pages by count and by text without losing or repeating a note, ties in time included', () => {
  const row = { slotId: 'slot-cut', contentRevision: 1, revision: 1, createdAt: 1, updatedAt: 1 }
  db.insert(s.timelineComments).values(Array.from({ length: 230 }, (_, i) => ({ ...row, id: `n${String(i).padStart(3, '0')}`, startMs: Math.floor(i / 7), body: i < 30 ? 'x'.repeat(4000) : 'short' }))).run()
  const seen: string[] = []
  const sizes: number[] = []
  let cursor: string | undefined
  do {
    const page = service.list({ slotId: 'slot-cut', ...(cursor ? { cursor } : {}) })
    expect(page.threads.reduce((sum, note) => sum + note.body.length, 0)).toBeLessThanOrEqual(TIMELINE_COMMENT_LIMITS.pageChars)
    sizes.push(page.threads.length)
    seen.push(...page.threads.map(note => note.threadId))
    cursor = page.nextCursor
  } while (cursor)
  expect(seen).toEqual(Array.from({ length: 230 }, (_, i) => `n${String(i).padStart(3, '0')}`))
  expect(sizes[0]).toBe(12)
  expect(Math.max(...sizes)).toBe(TIMELINE_COMMENT_LIMITS.page)
})

it('stops at the cap', () => {
  const row = { slotId: 'slot-cut', startMs: 0, body: 'x', contentRevision: 1, revision: 1, createdAt: 1, updatedAt: 1 }
  db.insert(s.timelineComments).values(Array.from({ length: TIMELINE_COMMENT_LIMITS.perTimeline }, (_, i) => ({ ...row, id: `n${i}` }))).run()
  expect(reasonOf(() => add(0))).toMatchObject({ code: 'invalid_params', details: { reason: 'timeline.comment_limit', params: { limit: 500 } } })
  expect(add(0, 'Elsewhere', 'slot-other').slotId).toBe('slot-other')
})

it('accepts citations of this timeline only, resolved notes included, each once', () => {
  const [mine, done, theirs] = [add(0), add(1), add(2, 'x', 'slot-other')]
  service.setResolved({ requestId: rid(), threadId: done!.threadId, expectedRevision: 1, resolved: true })
  const cite = (ids: string[]) => db.transaction(tx => requireCitedComments(tx, 'slot-cut', ids))
  expect(cite([mine!.threadId, done!.threadId, mine!.threadId])).toEqual([mine!.threadId, done!.threadId])
  expect(cite([])).toEqual([])
  for (const id of [theirs!.threadId, 'missing']) expect(reasonOf(() => cite([mine!.threadId, id]))).toMatchObject({ code: 'not_found', details: { reason: 'timeline.comment_not_found', params: { threadId: id } } })
})
