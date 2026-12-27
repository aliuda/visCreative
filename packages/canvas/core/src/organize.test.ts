import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { organizePlanDigest, planOrganize, type OrganizePlan } from '@vis/canvas-layout'
import type { MethodParams, NodeView } from '@vis/protocol'
import { currentSeq, eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { applyOrganize } from './organize'
import { applyOps } from './apply'
import { recordUndo, type UndoStep } from './undo'
import { createCanvasService, type CanvasService } from './service'

let db: SpaceDb
let canvas: CanvasService
const user = { kind: 'user' } as const
const titles = { uncategorized: 'Uncategorized', untitledScript: 'Untitled script' }
beforeEach(() => { db = openSpaceDb(':memory:'); canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now: () => 1 }) })
afterEach(() => db.$client.close())
type LegacyParams = Exclude<MethodParams<'canvas.organize'>, { mode: 'pipeline' }>
const preview = (extra: Partial<LegacyParams> = {}) => {
  const params = { requestId: 'organize', mode: 'category' as const, columns: 'auto' as const, removeEmptyFrames: true, titles, description: 'Organize canvas', ...extra }
  return { ...params, planDigest: organizePlanDigest(planOrganize({ ...params, nodes: canvas.get({}).nodes })) }
}
const layout = (nodes: NodeView[]) => nodes.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId }))
const author = { kind: 'user', userId: 'user_a' } as const
const other = { kind: 'user', userId: 'user_b' } as const
// RFC 0053 leaves public Organize on the null stack; exercise its internal batch path with a host-stamped actor.
const organizeAsAuthor = (extra: Partial<LegacyParams> = {}) => {
  const params = preview(extra)
  const plan = planOrganize({ ...params, nodes: canvas.get({}).nodes })
  return db.transaction(tx => applyOps(tx, { spaceKind: 'project', actor: author }, { requestId: params.requestId, description: params.description, ops: plan.ops }, 1, { organize: true }))
}

it('skips frame growth when a distant translated frame left a working note with a stale parent', () => {
  const { idMap } = canvas.apply(user, { requestId: 'seed-tidy', ops: [
    { op: 'frame.create', tempId: 'moved', title: 'Moved', x: 0, y: 0, w: 400, h: 300 },
    { op: 'node.create', tempId: 'note', kind: 'text', purpose: 'working', x: 1100, y: 90, w: 120, h: 100 },
    { op: 'frame.create', tempId: 'f', title: 'F', x: 2400, y: 0, w: 368, h: 720 },
    { op: 'node.create', tempId: 'a', kind: 'image', x: 2424, y: 56, w: 320, h: 320 },
    { op: 'node.create', tempId: 'b', kind: 'image', x: 2424, y: 376, w: 320, h: 320 },
    { op: 'node.create', tempId: 'c', kind: 'image', x: 4200, y: 0 },
    { op: 'node.create', tempId: 'd', kind: 'image', x: 4400, y: 0 },
  ] })
  canvas.apply(user, { requestId: 'translate', ops: [{ op: 'frame.move', nodeId: idMap.moved!, dx: 1000, dy: 0 }] })
  const before = layout(canvas.get({}).nodes)
  const params = preview({ mode: 'inPlace', nodeIds: [idMap.a!, idMap.b!, idMap.c!, idMap.d!] })
  const plan = () => planOrganize({ ...params, nodes: canvas.get({}).nodes })
  expect(plan().untouched).toEqual([idMap.a!, idMap.b!].sort())
  expect(plan().ops).toMatchObject([{ op: 'node.layout', nodeId: idMap.d! }])
  canvas.organize(params)
  const after = layout(canvas.get({}).nodes)
  expect(after.find(node => node.nodeId === idMap.note)?.frameId).toBeNull()
  expect(plan().ops).toEqual([])
  canvas.undo({ requestId: 'undo-tidy' })
  expect(layout(canvas.get({}).nodes)).toEqual(before)
  canvas.redo({ requestId: 'redo-tidy' })
  expect(layout(canvas.get({}).nodes)).toEqual(after)
})

it('organizes through the shared view builder, replays after later edits and keeps one undo entry', () => {
  canvas.apply(user, { requestId: 'create', ops: [
    { op: 'node.create', tempId: 'a', kind: 'image', x: 500, y: 500 },
    { op: 'node.create', tempId: 'b', kind: 'video', x: 0, y: 0 },
  ] })
  const before = layout(canvas.get({}).nodes)
  const params = preview()
  const result = canvas.organize(params)
  expect(result.changed).toBe(3)
  expect(Object.keys(result.idMap)).toHaveLength(1)
  const after = layout(canvas.get({}).nodes)
  const seq = readEventsAfter(db, 0).at(-1)!.seq
  expect(canvas.organize(params)).toEqual(result)
  expect(readEventsAfter(db, seq)).toEqual([])
  expect(canvas.undo({ requestId: 'undo' })).toMatchObject({ description: expect.stringContaining('Organize canvas') })
  expect(layout(canvas.get({}).nodes)).toEqual(before)
  canvas.redo({ requestId: 'redo' })
  expect(layout(canvas.get({}).nodes)).toEqual(after)
  expect(canvas.organize(params)).toEqual(result)
})

it('rejects empty plans, changed plans and oversized plans without writing events or history', () => {
  expect(() => canvas.organize(preview())).toThrow(expect.objectContaining({ code: 'invalid_params', details: { reason: 'canvas.organize_nothing', params: {} } }))
  canvas.apply(user, { requestId: 'seed', ops: [{ op: 'node.create', tempId: 'a', kind: 'image' }] })
  const params = preview()
  canvas.apply(user, { requestId: 'category', ops: [{ op: 'node.setMeta', nodeId: canvas.get({}).nodes[0]!.nodeId, category: 'New' }] })
  const seq = readEventsAfter(db, 0).at(-1)!.seq
  expect(() => canvas.organize(params)).toThrow(expect.objectContaining({ code: 'revision_conflict', details: { reason: 'canvas.organize_plan_changed', params: {} } }))
  expect(readEventsAfter(db, seq)).toEqual([])
  db.transaction(tx => {
    for (let index = 0; index < 1000; index++) tx.insert(s.nodes).values({ id: `bulk-${index}`, kind: 'image', x: 0, y: 0, w: 320, h: 320, z: 0, createdAt: 1 }).run()
  })
  expect(() => canvas.organize(preview({ requestId: 'large' }))).toThrow(expect.objectContaining({
    code: 'invalid_params', details: { reason: 'canvas.organize_too_large', params: { count: 1003, limit: 1000 } },
  }))
})

it('keeps layouts, memberships and history across frame creation and deletion', () => {
  const { idMap } = canvas.apply(user, { requestId: 'seed-mixed', ops: [
    { op: 'frame.create', tempId: 'moving', title: 'Moving', x: 0, y: 0, w: 450, h: 450 },
    { op: 'frame.create', tempId: 'empty', title: 'Empty', x: 1600, y: 0, w: 450, h: 450 },
    { op: 'node.create', tempId: 'outgoing', kind: 'image', x: 20, y: 20, w: 100, h: 100 },
    { op: 'node.create', tempId: 'incoming', kind: 'image', x: 700, y: 20, w: 100, h: 100 },
    { op: 'node.create', tempId: 'stationary', kind: 'image', x: 220, y: 20, w: 100, h: 100 },
  ] })
  const moving = idMap.moving!
  const empty = idMap.empty!
  const outgoing = idMap.outgoing!
  const incoming = idMap.incoming!
  const stationary = idMap.stationary!
  const before = canvas.get({}).nodes
  const plan: OrganizePlan = { groups: [], removedFrames: [], untouched: [], ops: [
    { op: 'node.layout', nodeId: moving, x: 1150 },
    { op: 'frame.create', tempId: 'new-frame', title: 'New', x: 650, y: 0, w: 450, h: 450 },
    { op: 'node.layout', nodeId: outgoing, x: 730, y: 120 },
    { op: 'node.layout', nodeId: incoming, x: 1190 },
    { op: 'node.layout', nodeId: outgoing, w: 120 },
    { op: 'node.delete', nodeId: empty },
  ] }
  const params = { requestId: 'mixed', description: 'Mixed organize', planDigest: organizePlanDigest(plan) }
  const seq = currentSeq(db)
  const result = db.transaction(tx => applyOrganize(tx, { spaceKind: 'project' }, params, plan, 1))
  const created = result.idMap['new-frame']!
  expect(result).toMatchObject({ operationId: 'mixed', changed: 5, idMap: { 'new-frame': expect.any(String) } })
  const expectedChanges = new Map<string, Partial<NodeView>>([
    [moving, { x: 1150, layoutRevision: 2 }],
    [outgoing, { x: 730, y: 120, w: 120, frameId: created, layoutRevision: 3 }],
    [incoming, { x: 1190, frameId: moving, layoutRevision: 2 }],
    [stationary, { frameId: null }],
  ])
  const after = canvas.get({}).nodes
  expect(after).toEqual([
    { nodeId: created, kind: 'frame', frame: { title: 'New', color: 'gray' }, x: 650, y: 0, w: 450, h: 450, z: -3,
      frameId: null, layoutRevision: 1, title: null, category: null, purpose: 'artifact', format: 'plain', shot: null, exportOf: null, slots: [] },
    ...before.filter(node => node.nodeId !== empty).map(node => ({ ...node, ...expectedChanges.get(node.nodeId) })),
  ])
  const events = readEventsAfter(db, seq)
  expect(events.every(event => event.operationId === result.operationId)).toBe(true)
  expect(events.at(-1)?.seq).toBe(result.eventSeq)
  for (const node of after) expect(events.findLast(event => event.entityId === node.nodeId)?.payload).toEqual(node)
  expect(events.findLast(event => event.entityId === empty)).toMatchObject({ type: 'node.deleted', payload: { nodeId: empty } })
  const entry = db.select().from(s.undoEntries).where(eq(s.undoEntries.id, result.operationId)).get()
  expect(entry?.inverse).toMatchObject({ steps: [
    { kind: 'presence', nodeId: empty, deleted: false },
    { kind: 'layout', nodeId: outgoing, layout: { x: 730, y: 120, w: 100, h: 100 } },
    { kind: 'layout', nodeId: incoming, layout: { x: 700, y: 20, w: 100, h: 100 } },
    { kind: 'layout', nodeId: outgoing, layout: { x: 20, y: 20, w: 100, h: 100 } },
    { kind: 'frameId', nodeId: incoming, frameId: null },
    { kind: 'presence', nodeId: created, deleted: true },
    { kind: 'layout', nodeId: moving, layout: { x: 0, y: 0, w: 450, h: 450 } },
  ] })

  const layoutWrites = new Map([[moving, 1], [incoming, 1], [outgoing, 2]])
  const withRevisions = (nodes: NodeView[], bumps: number) => nodes.map(node => ({
    ...node, layoutRevision: node.layoutRevision + bumps * (layoutWrites.get(node.nodeId) ?? 0),
  }))
  canvas.undo({ requestId: 'undo-mixed' })
  expect(canvas.get({}).nodes).toEqual(withRevisions(before, 2))
  canvas.redo({ requestId: 'redo-mixed' })
  expect(canvas.get({}).nodes).toEqual(withRevisions(after, 2))

  db.insert(s.sessions).values({ id: 'external', agentKind: 'codex', title: '', createdAt: 1 }).run()
  canvas.apply({ kind: 'agent', sessionId: 'external' }, { requestId: 'external-layout', ops: [{ op: 'node.layout', nodeId: incoming, x: 1200 }] })
  const external = canvas.get({}).nodes
  const externalSeq = currentSeq(db)
  expect(() => canvas.undo({ requestId: 'conflict-mixed' })).toThrow(expect.objectContaining({
    code: 'revision_conflict', details: { reason: 'canvas.history_conflict', params: {} },
  }))
  expect(readEventsAfter(db, externalSeq)).toEqual([])
  expect(canvas.get({}).nodes).toEqual(external)
})

it.each(['missing', 'deleted'])('rolls back an organize layout batch with a %s node', state => {
  const { idMap } = canvas.apply(user, { requestId: 'seed-invalid', ops: [
    { op: 'node.create', tempId: 'valid', kind: 'image', x: 500, y: 500 },
    { op: 'node.create', tempId: 'deleted', kind: 'image', x: 600, y: 600 },
    { op: 'node.delete', nodeId: 'deleted' },
  ] })
  const nodeId = state === 'deleted' ? idMap.deleted! : 'missing'
  const plan: OrganizePlan = { groups: [], removedFrames: [], untouched: [], ops: [
    { op: 'frame.create', tempId: 'new-frame', title: 'New', x: 0, y: 0, w: 1000, h: 1000 },
    { op: 'node.layout', nodeId: idMap.valid!, x: 100 },
    { op: 'node.layout', nodeId, x: 200 },
  ] }
  const before = canvas.get({}).nodes
  const seq = currentSeq(db)
  expect(() => db.transaction(tx => applyOrganize(tx, { spaceKind: 'project' }, { requestId: 'invalid', planDigest: organizePlanDigest(plan) }, plan, 1)))
    .toThrow(expect.objectContaining({ code: 'not_found', details: { reason: 'canvas.node_not_found', params: { nodeId } } }))
  expect(canvas.get({}).nodes).toEqual(before)
  expect(readEventsAfter(db, seq)).toEqual([])
  expect(db.select().from(s.undoEntries).all()).toHaveLength(1)
})

it.each([0, 501])('captures %s history nodes with no empty query and at most 500 IDs per read', count => {
  const steps: UndoStep[] = Array.from({ length: count }, (_, index) => ({
    kind: 'layout', nodeId: `history-${index}`, layout: { x: index, y: 0, w: 100, h: 100, z: 0 },
  }))
  db.transaction(tx => {
    tx.insert(s.operations).values({ id: 'history-read', actorKind: 'user', actorUserId: author.userId, createdAt: 1 }).run()
    for (const step of steps) tx.insert(s.nodes).values({
      id: step.nodeId, kind: 'image', x: 0, y: 0, w: 100, h: 100, z: 0, createdAt: 1,
    }).run()
  })
  const prepare = vi.spyOn(db.$client, 'prepare')
  try {
    db.transaction(tx => recordUndo(tx, 'history-read', steps, 1))
    const queries = prepare.mock.calls.map(([query]) => query).filter(query => /^select\b.*\bfrom "nodes"/i.test(query))
    expect(queries).toHaveLength(Math.ceil(count / 500))
    const sizes = queries.map(query => query.match(/\?/g)?.length ?? 0)
    for (const size of sizes) {
      expect(size).toBeGreaterThan(0)
      expect(size).toBeLessThanOrEqual(500)
    }
    expect(sizes.reduce((total, size) => total + size, 0)).toBe(count)
    const history = db.select().from(s.undoEntries).where(eq(s.undoEntries.id, 'history-read')).get()!.inverse as {
      nodes: Record<string, boolean>; fields: Record<string, Record<string, unknown>>
    }
    expect(Object.keys(history.nodes)).toHaveLength(count)
    expect(Object.keys(history.fields)).toHaveLength(count)
    if (count) expect(history.fields[`history-${count - 1}`]).toEqual({ x: 0, y: 0, w: 100, h: 100, z: 0, frameId: null })
  } finally {
    prepare.mockRestore()
  }
})

it.each([8, 128])('keeps per-user organize history and writer attribution with bounded node reads for %s nodes', count => {
  const { idMap } = canvas.apply(other, { requestId: 'seed-users', ops: Array.from({ length: count }, (_, index) => ({
    op: 'node.create' as const, tempId: `text-${index}`, kind: 'text' as const, x: index * 500, y: 500,
    content: { text: `Draft ${index}` },
  })) })
  const nodeId = idMap['text-0']!
  canvas.apply(other, { requestId: 'other-title', ops: [{ op: 'node.setMeta', nodeId, title: 'Other title' }] })
  canvas.undo({ requestId: 'undo-other-title' }, other)
  const before = layout(canvas.get({}).nodes)
  const prepare = vi.spyOn(db.$client, 'prepare')
  const nodeReads: number[] = []
  const measureReads = <T,>(action: () => T): T => {
    prepare.mockClear()
    const result = action()
    nodeReads.push(prepare.mock.calls.filter(([query]) => /^select\b.*\bfrom "nodes"/i.test(query)).length)
    return result
  }
  try {
    const seq = currentSeq(db)
    const result = measureReads(() => organizeAsAuthor({ columns: 8 }))
    expect(db.select().from(s.undoEntries).where(eq(s.undoEntries.id, 'other-title')).get()?.state).toBe('undone')
    canvas.redo({ requestId: 'redo-other-title' }, other)
    const after = layout(canvas.get({}).nodes)
    expect(canvas.undo({ requestId: 'local-empty' })).toEqual({ nothing: true })
    measureReads(() => canvas.undo({ requestId: 'undo-user-organize' }, author))
    expect(layout(canvas.get({}).nodes)).toEqual(before)
    expect(canvas.get({ nodeIds: [nodeId] }).nodes[0]?.title).toBe('Other title')
    expect(canvas.undo({ requestId: 'author-empty' }, author)).toEqual({ nothing: true })
    measureReads(() => canvas.redo({ requestId: 'redo-user-organize' }, author))
    expect(layout(canvas.get({}).nodes)).toEqual(after)
    expect(canvas.redo({ requestId: 'author-redo-empty' }, author)).toEqual({ nothing: true })
    const entry = db.select().from(s.undoEntries).where(eq(s.undoEntries.id, result.operationId)).get()!
    expect(entry).toMatchObject({ actorUserId: author.userId, state: 'done', inverse: { fields: {
      [nodeId]: { x: expect.any(Number), y: expect.any(Number), w: expect.any(Number), h: expect.any(Number), z: expect.any(Number), frameId: expect.any(String) },
    } } })
    const events = readEventsAfter(db, seq).filter(event => event.type === 'node.updated' && event.entityId === nodeId)
    for (const operationId of ['organize', 'undo-user-organize', 'redo-user-organize']) {
      expect(events.some(event => event.operationId === operationId)).toBe(true)
      expect(db.select().from(s.operations).where(eq(s.operations.id, operationId)).get()?.actorUserId).toBe(author.userId)
    }
    for (const event of events) expect(event.payload).toMatchObject({ slots: [
      { content: { type: 'text', body: 'Draft 0' }, writer: { actor: 'user', userId: other.userId } },
    ] })
    // The bound is independent of batch size and covers guard capture, validation and opposite history.
    expect(nodeReads).toHaveLength(3)
    for (const reads of nodeReads) expect(reads).toBeLessThan(20)
  } finally {
    prepare.mockRestore()
  }
})

it.each([
  ['undo', 'x'], ['undo', 'z'], ['redo', 'x'], ['redo', 'z'],
] as const)('rejects per-user batched organize %s after another user changes %s without writing anything', (direction, field) => {
  const { idMap } = canvas.apply(other, { requestId: 'seed-conflict-users', ops: [
    { op: 'node.create', tempId: 'a', kind: 'image', x: 500, y: 500 },
    { op: 'node.create', tempId: 'b', kind: 'image', x: 0, y: 0 },
  ] })
  organizeAsAuthor({ mode: 'inPlace', nodeIds: [idMap.a!, idMap.b!] })
  if (direction === 'redo') canvas.undo({ requestId: 'undo-before-conflict' }, author)
  const nodeId = idMap.a!
  const node = canvas.get({ nodeIds: [nodeId] }).nodes[0]!
  const entry = db.select().from(s.undoEntries).where(eq(s.undoEntries.id, 'organize')).get()!
  expect(entry.inverse).toMatchObject({ memberships: {}, fields: { [nodeId]: { [field]: node[field] } } })
  canvas.apply(other, { requestId: 'other-layout', ops: [{ op: 'node.layout', nodeId, [field]: node[field] + 50 }] })
  const before = canvas.get({}).nodes
  const history = db.select().from(s.undoEntries).all()
  const operations = db.select().from(s.operations).all()
  const seq = currentSeq(db)
  const params = { requestId: 'conflicting-user-history' }
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(() => canvas[direction](params, author)).toThrow(expect.objectContaining({
      code: 'revision_conflict', details: { reason: 'canvas.history_conflict', params: {} },
    }))
    expect(canvas.get({}).nodes).toEqual(before)
    expect(db.select().from(s.undoEntries).all()).toEqual(history)
    expect(db.select().from(s.operations).all()).toEqual(operations)
    expect(readEventsAfter(db, seq)).toEqual([])
  }
})

it('applies, undoes and redoes a 1000-node organize as one history step', () => {
  db.transaction(tx => {
    for (let index = 0; index < 999; index++) tx.insert(s.nodes).values({ id: `bulk-${index}`, kind: 'image', x: index, y: index, w: 320, h: 320, z: 0, createdAt: 1 }).run()
  })
  const before = layout(canvas.get({}).nodes)
  const result = canvas.organize(preview({ columns: 8 }))
  expect(result.changed).toBe(1000)
  expect(db.select().from(s.undoEntries).all()).toHaveLength(1)
  const after = layout(canvas.get({}).nodes)
  canvas.undo({ requestId: 'undo-large' })
  expect(layout(canvas.get({}).nodes)).toEqual(before)
  expect(canvas.undo({ requestId: 'undo-again' })).toEqual({ nothing: true })
  canvas.redo({ requestId: 'redo-large' })
  expect(layout(canvas.get({}).nodes)).toEqual(after)
  expect(planOrganize({ nodes: canvas.get({}).nodes, mode: 'category', columns: 8, removeEmptyFrames: true, titles }).ops).toEqual([])
}, 20_000)
