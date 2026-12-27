import { afterEach, beforeEach, expect, it } from 'vitest'
import { growFrames, innermostFrameId, organizePlanDigest, planPipelineOrganize } from '@vis/canvas-layout'
import { createEntityService } from '@vis/library-core'
import { METHODS, type CanvasOp } from '@vis/protocol'
import { currentSeq, eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'

let db: SpaceDb
let canvas: CanvasService
const user = { kind: 'user' } as const
beforeEach(() => {
  db = openSpaceDb(':memory:')
  canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now: () => 1 })
})
afterEach(() => db.$client.close())
const layout = () => canvas.get({}).nodes.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId }))
const request = ({ reviewToken, planDigest } = canvas.organizePreview()) =>
  ({ mode: 'pipeline', requestId: 'pipeline', removeEmptyFrames: false, reviewToken, planDigest } as const)
const conflict = expect.objectContaining({ code: 'revision_conflict', details: { reason: 'canvas.organize_plan_changed', params: {} } })
function seed(ops: CanvasOp[]) {
  return canvas.apply(user, { requestId: 'seed', ops }).idMap
}
const frame = (tempId: string, x = 0, y = 0, w = 1500, h = 1200): CanvasOp =>
  ({ op: 'frame.create', title: tempId, tempId, x, y, w, h })
function picture() {
  db.insert(s.blobs).values({ hash: 'blob', byteSize: 1, createdAt: 1 }).run()
  db.insert(s.assets).values({ id: 'asset', kind: 'image', origin: 'import', createdAt: 1 }).run()
  db.insert(s.assetVersions).values({ id: 'v1', assetId: 'asset', version: 1, blobHash: 'blob', mime: 'image/png', createdAt: 1 }).run()
}

it('uses one coherent live review, preserves stale bystanders and replays exact rectangles and memberships', () => {
  picture()
  const docs: CanvasOp[] = []
  for (let i = 0; i < 9; i++) {
    docs.push({ op: 'node.create', kind: 'text', tempId: 'source' + i, x: 0.5, y: -i * 25, w: 300, h: 320 })
    docs.push({ op: 'node.create', kind: 'text', tempId: 'sink' + i, x: 600, y: i * 50, w: 300, h: 320, inputNodeIds: ['source' + i] })
  }
  const ids = seed([
    frame('outer', 2500), frame('inner', 2600, 100, 1100, 800), frame('far', 12000),
    { op: 'node.create', kind: 'text', tempId: 'bystander', x: 14100, y: 150, purpose: 'working' },
    { op: 'node.create', kind: 'text', tempId: 'note', x: 2700, y: 570, w: 250, h: 200, purpose: 'working' },
    ...docs,
    { op: 'node.create', kind: 'script', tempId: 'fixed', x: 2700, y: 200, inputNodeIds: ['sink3', 'sink4', 'sink5', 'sink6'] },
    { op: 'node.create', kind: 'script', tempId: 'loose', x: 0, y: -600, inputNodeIds: ['sink0', 'sink1', 'sink2'] },
    { op: 'node.create', kind: 'text', tempId: 'obstacle', x: 2500, y: 1360, purpose: 'working' },
    { op: 'node.create', kind: 'image', tempId: 'art', x: 800, y: 800, content: { assetVersionId: 'v1' } },
    { op: 'node.create', kind: 'timeline', tempId: 'cut', x: 1400, y: 800, content: { timelineFrom: ['art'] } },
    { op: 'frame.move', nodeId: 'far', dx: 2000, dy: 0 },
  ])
  const before = layout()
  const member = (id: string) => before.find(n => n.nodeId === ids[id])!
  expect(member('note').frameId).toBe(ids.inner)
  expect(member('fixed').frameId).toBe(ids.inner)
  expect(member('bystander').frameId).toBeNull()
  expect(innermostFrameId({ ...member('bystander'), id: ids.bystander!, kind: 'text' },
    [{ ...member('far'), id: ids.far!, kind: 'frame' }])).toBe(ids.far)
  const checkGrowth = () => expect(growFrames(canvas.get({}).nodes)).toEqual([])
  checkGrowth()
  const preview = METHODS['canvas.organize.preview'].result.parse(canvas.organizePreview())
  expect(preview.eventSeq).toBe(currentSeq(db))
  expect(preview.plan.bounds?.x).toBe(2500)
  expect(preview.zones.find(z => z.key === 'docs')?.rect.w).toBeGreaterThan(1000)
  expect(preview.planDigest).toBe(organizePlanDigest(planPipelineOrganize({ nodes: canvas.get({}).nodes.reverse(), facts: preview.facts })))
  const req = request(preview)
  const applied = canvas.organize(req)
  expect(applied.changed).toBe(preview.plan.ops.length)
  expect(readEventsAfter(db, preview.eventSeq).every(e => e.type === 'node.updated' && e.operationId === applied.operationId)).toBe(true)
  const after = layout()
  expect(after).not.toEqual(before)
  for (const fixed of before.filter(n => preview.plan.untouched.includes(n.nodeId))) expect(after).toContainEqual(fixed)
  expect(after.map(n => n.frameId)).toEqual(before.map(n => n.frameId))
  expect(canvas.organizePreview().plan.ops).toEqual([])
  checkGrowth()
  canvas.undo({ requestId: 'undo' })
  expect(layout()).toEqual(before)
  checkGrowth()
  expect(canvas.organize(req)).toEqual(applied)
  expect(layout()).toEqual(before)
  canvas.redo({ requestId: 'redo' })
  expect(layout()).toEqual(after)
  checkGrowth()
  expect(canvas.organizePreview().plan.ops).toEqual([])
})

it('refuses both forged fields and changed Library labels or bands even with identical layout operations', () => {
  picture()
  const ids = seed([
    { op: 'node.create', kind: 'image', tempId: 'art', x: 900, y: 0, content: { assetVersionId: 'v1' } },
    { op: 'node.create', kind: 'text', tempId: 'other', x: 0, y: 0 },
  ])
  const service = createEntityService({ db })
  const entity = service.create({ requestId: 'setting', kind: 'character', name: 'Lead', refs: [{ assetVersionId: 'v1', sourceNodeId: ids.art! }] })
  const preview = canvas.organizePreview()
  expect(preview.facts.entities[0]?.coverNodeIds).toEqual([ids.art])
  const params = request(preview)
  const before = layout()
  const seq = currentSeq(db)
  expect(() => canvas.organize({ ...params, reviewToken: 'tampered' })).toThrow(conflict)
  expect(() => canvas.organize({ ...params, planDigest: 'old' })).toThrow(conflict)
  expect(currentSeq(db)).toBe(seq)
  service.update({ entityId: entity.id, name: 'Renamed', expectedRevision: entity.revision })
  const renamed = canvas.organizePreview()
  expect(renamed.planDigest).toBe(preview.planDigest)
  expect(renamed.reviewToken).not.toBe(preview.reviewToken)
  expect(() => canvas.organize(params)).toThrow(conflict)
  db.update(s.entities).set({ kind: 'prop' }).where(eq(s.entities.id, entity.id)).run()
  const reclassified = canvas.organizePreview()
  expect(reclassified.plan.ops).toEqual(preview.plan.ops)
  expect(reclassified.zones.map(z => z.key)).toContain('props_scenes')
  expect(() => canvas.organize(request(renamed))).toThrow(conflict)
  expect(layout()).toEqual(before)
  expect(canvas.organize(request(reclassified)).changed).toBe(1)
  expect(canvas.organizePreview().plan.ops).toEqual([])
  expect(() => canvas.organize({ ...params, requestId: 'stale-empty' })).toThrow(conflict)
})

it.each(['undo', 'redo'] as const)('refuses pipeline %s onto later protected work and keeps the entry', direction => {
  const ids = seed([
    { op: 'node.create', kind: 'image', tempId: 'image', x: 1500, y: 0 },
    { op: 'node.create', kind: 'text', tempId: 'text', x: 0, y: 0 },
  ])
  const preview = canvas.organizePreview()
  canvas.organize(request(preview))
  const applied = preview.plan.ops.find(op => op.nodeId === ids.image)!
  if (direction === 'redo') canvas.undo({ requestId: 'undo-first' })
  db.insert(s.nodes).values({ id: 'later', kind: 'text', purpose: 'working', x: direction === 'redo' ? applied.x : 1500,
    y: direction === 'redo' ? applied.y : 0, w: 100, h: 100, z: 0, createdAt: 2 }).run()
  const before = layout()
  const seq = currentSeq(db)
  expect(() => canvas[direction]({ requestId: 'history' })).toThrow(expect.objectContaining({
    code: 'revision_conflict', details: { reason: 'canvas.history_conflict', params: {} },
  }))
  expect(layout()).toEqual(before)
  expect(currentSeq(db)).toBe(seq)
  db.update(s.nodes).set({ x: 5000 }).where(eq(s.nodes.id, 'later')).run()
  expect(canvas[direction]({ requestId: 'history' })).toMatchObject({ operationId: 'history' })
})

it.each([1000, 1001])('enforces the physical change limit at %i eligible layouts', count => {
  db.transaction(tx => {
    for (let i = 0; i < count; i++) tx.insert(s.nodes).values({ id: 'bulk-' + i, kind: 'image', x: 0.25, y: 0, w: 320, h: 320, z: 0, createdAt: 1 }).run()
  })
  const before = layout()
  const preview = canvas.organizePreview()
  expect(preview.plan.ops).toHaveLength(count)
  if (count === 1001) {
    expect(() => canvas.organize(request(preview))).toThrow(expect.objectContaining({ code: 'invalid_params',
      details: { reason: 'canvas.organize_too_large', params: { count, limit: 1000 } } }))
    expect(layout()).toEqual(before)
    expect(currentSeq(db)).toBe(0)
  } else {
    expect(canvas.organize(request(preview)).changed).toBe(1000)
    const after = layout()
    expect(canvas.organizePreview().plan.ops).toEqual([])
    canvas.undo({ requestId: 'undo' })
    expect(layout()).toEqual(before)
    expect(canvas.undo({ requestId: 'empty' })).toEqual({ nothing: true })
    canvas.redo({ requestId: 'redo' })
    expect(layout()).toEqual(after)
  }
}, 20_000)

it('releases exactly the top-level shell and restores nested membership in a single undo step', () => {
  const ids = seed([frame('outer'), frame('inner', 100, 100, 650, 650),
    { op: 'node.create', kind: 'image', tempId: 'nested', x: 200, y: 200 },
    { op: 'node.create', kind: 'text', tempId: 'direct', x: 900, y: 300, w: 100, h: 100 }])
  const before = layout()
  const params = { requestId: 'release', frameId: ids.outer! }
  const receipt = canvas.releaseFrame(params)
  const after = layout()
  expect(after).toEqual(before.filter(n => n.nodeId !== ids.outer).map(n => n.frameId === ids.outer ? { ...n, frameId: null } : n))
  expect(after.find(n => n.nodeId === ids.nested)?.frameId).toBe(ids.inner)
  canvas.undo({ requestId: 'undo' })
  expect(layout()).toEqual(before)
  expect(canvas.releaseFrame(params)).toEqual(receipt)
  canvas.redo({ requestId: 'redo' })
  expect(layout()).toEqual(after)
})

it('rejects nested, protected, overlapping and stale releases without mutating any node or history', () => {
  const ids = seed([frame('outer'), frame('inner', 100, 100, 650, 650),
    { op: 'node.create', kind: 'text', purpose: 'working', tempId: 'doc', x: 200, y: 200, w: 100, h: 100 },
    frame('one', 2000), frame('two', 3400), frame('three', 6000),
    { op: 'node.create', kind: 'text', tempId: 'stale', x: 3500, y: 200, w: 100, h: 100 },
  ])
  db.update(s.nodes).set({ frameId: ids.three! }).where(eq(s.nodes.id, ids.stale!)).run()
  const before = layout()
  const seq = currentSeq(db)
  for (const [key, reason] of [['inner', 'frame_nested'], ['outer', 'frame_working'], ['one', 'frame_overlap'],
    ['doc', 'not_frame'], ['three', 'frame_parent_conflict']] as const) {
    expect(() => canvas.releaseFrame({ requestId: 'release', frameId: ids[key]! })).toThrow(expect.objectContaining({
      code: 'invalid_params', details: { reason: 'canvas.' + reason, params: {} },
    }))
  }
  expect(layout()).toEqual(before)
  expect(currentSeq(db)).toBe(seq)
  expect(db.select().from(s.undoEntries).all()).toHaveLength(1)
})
