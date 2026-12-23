// RFC 0058 2.2 label writes: ownership, idempotency, the event, and everything a write must not touch.
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ShotLabelOp } from '@vis/protocol'
import { openSpaceDb, readEventsAfter, spaceSchema as s, eq, type SpaceDb } from '@vis/storage'
import { saveShotAnalysis } from './shot-analysis-store'
import { createShotLabelService, type ShotLabelService } from './shot-labels'

let db: SpaceDb
let service: ShotLabelService
let clock: number
let req = 0
const agent = { kind: 'agent', sessionId: 'logger' } as const
const user = { kind: 'user' } as const
const rid = () => `req_${++req}`

beforeEach(() => {
  clock = 1000
  db = openSpaceDb(':memory:')
  db.insert(s.blobs).values({ hash: 'h', byteSize: 1, createdAt: 1 }).run()
  for (const [id, kind] of [['film', 'video'], ['song', 'audio']] as const) db.insert(s.assets).values({ id, kind, origin: 'import', createdAt: 1 }).run()
  const version = { blobHash: 'h', mime: 'video/mp4', createdAt: 1, durationMs: 10_000 } as const
  db.insert(s.assetVersions).values([
    { ...version, id: 'v1', assetId: 'film', version: 1 }, { ...version, id: 'v2', assetId: 'film', version: 2 }, { ...version, id: 'tune', assetId: 'song', version: 1 },
  ]).run()
  db.insert(s.workItems).values({ id: 'work', title: 'Log', workDir: '/w', status: 'in_progress', createdBy: { kind: 'user' }, statusChangedAt: 1, createdAt: 1 }).run()
  db.insert(s.sessions).values({ id: 'logger', workItemId: 'work', agentKind: 'codex', title: 'Logger', createdAt: 1 }).run()
  service = createShotLabelService(db, () => ++clock)
})
afterEach(() => { db.$client.close() })

const write = (actor: typeof agent | typeof user, ops: ShotLabelOp[], over: { requestId?: string; assetVersionId?: string } = {}) =>
  service.write({ requestId: rid(), assetVersionId: 'v1', ops, ...over }, actor)
const add = (startMs: number, endMs: number, text = 'Gulls over the pier'): ShotLabelOp => ({ op: 'add', startMs, endMs, text })
const reasonOf = (run: () => unknown) => { try { run() } catch (error) { return error as { code: string; details: unknown } } throw new Error('Expected a refusal') }
const list = (assetVersionId = 'v1') => service.list({ assetVersionId }).labels

it('writes, updates and deletes in one transaction and returns only what changed', () => {
  const { labels: [first, second] } = write(agent, [add(0, 1000), add(1000, 2000, 'Harbor gate')])
  expect(first).toMatchObject({ assetVersionId: 'v1', editedBy: 'agent', revision: 1 })
  const result = write(agent, [
    { op: 'update', labelId: second!.labelId, expectedRevision: 1, text: 'Harbor gate at dusk' },
    { op: 'delete', labelId: first!.labelId, expectedRevision: 1 },
  ])
  expect(result).toMatchObject({ labels: [{ labelId: second!.labelId, text: 'Harbor gate at dusk', revision: 2 }], deletedLabelIds: [first!.labelId] })
  expect(list()).toEqual(result.labels)
  expect(db.select().from(s.mediaShotLabels).all()).toMatchObject([{ sessionId: 'logger', createdAt: expect.any(Number) }])
  // All or none: the second op fails, so the first is not kept either
  const before = list()
  expect(() => write(agent, [add(5000, 6000), add(5500, 7000)])).toThrow()
  expect(list()).toEqual(before)
})

it('announces a write without touching canvas revisions, operations or undo', () => {
  write(user, [add(0, 1000)])
  expect(readEventsAfter(db, 0, 10)).toMatchObject([{ type: 'media.labelsChanged', payload: { assetVersionId: 'v1' } }])
  for (const table of [s.operations, s.undoEntries, s.slotRevisions]) expect(db.select().from(table).all()).toEqual([])
  expect(() => write(agent, [add(500, 700)])).toThrow()
  expect(readEventsAfter(db, 0, 10)).toHaveLength(1)
})

it("refuses an Agent's edit or delete of an author's label for that reason, even with a stale revision", () => {
  const { labels: [mine] } = write(user, [add(0, 1000, 'Keep this look')])
  const { labelId } = mine!
  for (const expectedRevision of [1, 7]) {
    for (const op of [{ op: 'update', labelId, expectedRevision, text: 'x' }, { op: 'delete', labelId, expectedRevision }] as ShotLabelOp[]) {
      expect(reasonOf(() => write(agent, [add(5000, 6000), op]))).toMatchObject({ code: 'forbidden', details: { reason: 'media.label_author_owned', params: { labelId, opIndex: 1 } } })
    }
  }
  expect(list()).toEqual([mine])
})

it("refuses an Agent's label over an author's one, and copies from a repeated run", () => {
  const { labels: [mine] } = write(user, [add(0, 1000)])
  expect(reasonOf(() => write(agent, [add(900, 2000)]))).toMatchObject({ code: 'forbidden', details: { reason: 'media.label_author_owned', params: { labelId: mine!.labelId } } })
  const ops = [add(2000, 3000), add(3000, 4000)]
  const { labels: [theirs] } = write(agent, ops)
  expect(reasonOf(() => write(agent, ops))).toMatchObject({ code: 'invalid_params', details: { reason: 'media.label_overlap', params: { labelId: theirs!.labelId, opIndex: 0 } } })
  expect(list()).toHaveLength(3)
})

it("locks an Agent's label once the author corrects it, and frees the range once the author deletes it", () => {
  const { labels: [draft] } = write(agent, [add(0, 1000)])
  const { labelId } = draft!
  expect(write(user, [{ op: 'update', labelId, expectedRevision: 1, text: 'Terns, not gulls' }])).toMatchObject({ labels: [{ editedBy: 'user', revision: 2 }] })
  expect(db.select().from(s.mediaShotLabels).get()).toMatchObject({ editedBy: 'user', sessionId: null })
  expect(reasonOf(() => write(agent, [{ op: 'update', labelId, expectedRevision: 2, text: 'Gulls' }]))).toMatchObject({ details: { reason: 'media.label_author_owned' } })
  expect(reasonOf(() => write(agent, [add(0, 1000)]))).toMatchObject({ details: { reason: 'media.label_author_owned' } })
  // No tombstone: an accepted limit
  write(user, [{ op: 'delete', labelId, expectedRevision: 2 }])
  expect(write(agent, [add(0, 1000)])).toMatchObject({ labels: [{ editedBy: 'agent' }] })
})

it('keeps an imported author label locked although its session is unknown', () => {
  db.insert(s.mediaShotLabels).values({ id: 'imported', assetVersionId: 'v1', startMs: 0, endMs: 1000, text: 'Keep', editedBy: 'user', sessionId: null, revision: 3, createdAt: 1, updatedAt: 1 }).run()
  expect(reasonOf(() => write(agent, [{ op: 'delete', labelId: 'imported', expectedRevision: 3 }]))).toMatchObject({ details: { reason: 'media.label_author_owned' } })
})

it('keeps labels on the version they were written for', () => {
  const { labels: [old] } = write(user, [add(0, 1000)])
  expect(list('v2')).toEqual([])
  expect(reasonOf(() => write(user, [{ op: 'delete', labelId: old!.labelId, expectedRevision: 1 }], { assetVersionId: 'v2' }))).toMatchObject({ code: 'not_found', details: { reason: 'media.label_not_found' } })
  expect(write(agent, [add(0, 1000)], { assetVersionId: 'v2' }).labels).toHaveLength(1)
  expect(list()).toEqual([old])
})

it('replays a request once and tells the author from an Agent in its fingerprint', () => {
  const requestId = rid()
  const first = write(agent, [add(0, 1000)], { requestId })
  expect(write(agent, [add(0, 1000)], { requestId })).toEqual(first)
  expect(list()).toHaveLength(1)
  expect(readEventsAfter(db, 0, 10)).toHaveLength(1)
  expect(reasonOf(() => write(user, [add(0, 1000)], { requestId }))).toMatchObject({ code: 'idempotency_conflict' })
})

it('refuses an unlinked, archived or stopped Agent session, and leaves the author alone', () => {
  const session = (set: Partial<typeof s.sessions.$inferInsert>) => { db.update(s.sessions).set(set).where(eq(s.sessions.id, 'logger')).run() }
  session({ workItemId: null })
  expect(reasonOf(() => write(agent, [add(0, 1000)]))).toMatchObject({ code: 'forbidden', details: { reason: 'runtime.work_item_required' } })
  session({ workItemId: 'work', archivedAt: 5 })
  expect(reasonOf(() => write(agent, [add(0, 1000)]))).toMatchObject({ code: 'forbidden', details: { reason: 'runtime.session_inactive' } })
  session({ archivedAt: null })
  db.update(s.workItems).set({ status: 'done' }).run()
  expect(reasonOf(() => write(agent, [add(0, 1000)]))).toMatchObject({ code: 'forbidden', details: { reason: 'work.execution_forbidden' } })
  expect(list()).toEqual([])
  expect(write(user, [add(0, 1000)]).labels).toHaveLength(1)
})

it('takes only a video version, a current revision and a range inside the source', () => {
  expect(reasonOf(() => write(user, [add(0, 1)], { assetVersionId: 'missing' }))).toMatchObject({ code: 'not_found', details: { reason: 'media.source_not_found' } })
  expect(reasonOf(() => write(user, [add(0, 1)], { assetVersionId: 'tune' }))).toMatchObject({ code: 'invalid_params', details: { reason: 'media.kind_mismatch' } })
  expect(reasonOf(() => list('tune'))).toMatchObject({ details: { reason: 'media.kind_mismatch' } })
  const { labels: [label] } = write(user, [add(0, 1000)])
  expect(reasonOf(() => write(user, [{ op: 'update', labelId: label!.labelId, expectedRevision: 2, text: 'x' }]))).toMatchObject({ code: 'revision_conflict', details: { reason: 'media.label_revision_conflict' } })
  expect(reasonOf(() => write(user, [add(9000, 10_004)]))).toMatchObject({ code: 'invalid_params', details: { reason: 'media.time_out_of_bounds', params: { opIndex: 0 } } })
  // The last detected shot can end a little past the registered duration, and it must be labelable
  saveShotAnalysis(db, 'v1', { durationMs: 10_004, shots: [], unavailable: [], truncated: false })
  expect(write(user, [add(9000, 10_004)]).labels).toHaveLength(1)
})
