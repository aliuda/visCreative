import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CanvasOp } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'

// RFC 0053: per-user undo and redo when a multi-user host passes userId; null keeps the local single-author stack.
const now = 1_800_000_000_000
let db: SpaceDb
let canvas: CanvasService
let request = 0

beforeEach(() => {
  db = openSpaceDb(':memory:')
  canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now: () => now })
})
afterEach(() => db.$client.close())

const rid = () => `collab_${++request}`
const as = (userId: string | undefined) => ({
  apply: (...ops: CanvasOp[]) => canvas.apply({ kind: 'user', ...(userId ? { userId } : {}) }, { requestId: rid(), ops }),
  undo: () => canvas.undo({ requestId: rid() }, userId ? { userId } : undefined),
  redo: () => canvas.redo({ requestId: rid() }, userId ? { userId } : undefined),
})
const alice = as('user_alice')
const bob = as('user_bob')
const local = as(undefined)
const create = (tempId: string, x = 0): Extract<CanvasOp, { op: 'node.create' }> => ({ op: 'node.create', tempId, kind: 'text', x, y: 0, w: 320, h: 200 })
const node = (nodeId: string) => canvas.get({ nodeIds: [nodeId] }).nodes[0]
const conflict = expect.objectContaining({ code: 'revision_conflict', details: expect.objectContaining({ reason: 'canvas.history_conflict' }) })

describe('Per-user canvas history (RFC 0053)', () => {
  it('lets each user undo and redo only their own interleaved creates and moves', () => {
    const a = alice.apply(create('a', 0)).idMap.a!
    const b = bob.apply(create('b', 1000)).idMap.b!
    alice.apply({ op: 'node.layout', nodeId: a, x: 50 })
    bob.apply({ op: 'node.layout', nodeId: b, x: 1050 })

    expect(alice.undo()).toMatchObject({ operationId: expect.any(String) })
    expect(node(a)!.x).toBe(0)
    expect(node(b)!.x).toBe(1050)
    alice.undo()
    expect(node(a)).toBeUndefined()
    expect(node(b)).toBeDefined()
    expect(alice.undo()).toEqual({ nothing: true })

    bob.undo()
    expect(node(b)!.x).toBe(1000)
    alice.redo()
    alice.redo()
    expect(node(a)!.x).toBe(50)
    expect(alice.redo()).toEqual({ nothing: true })
    bob.redo()
    expect(node(b)!.x).toBe(1050)
  })

  it('keeps a user redo entry when another user writes, and clears only the writer redo entries', () => {
    const a = alice.apply(create('a')).idMap.a!
    alice.apply({ op: 'node.layout', nodeId: a, x: 50 })
    alice.undo()
    const b = bob.apply(create('b', 1000)).idMap.b!
    bob.apply({ op: 'node.layout', nodeId: b, x: 1100 })
    bob.undo()

    alice.apply(create('c', 2000))
    expect(db.select().from(s.undoEntries).all().filter(entry => entry.state === 'undone').map(entry => entry.actorUserId)).toEqual(['user_bob'])
    expect(bob.redo()).toMatchObject({ operationId: expect.any(String) })
    expect(node(b)!.x).toBe(1100)
    expect(alice.redo()).toEqual({ nothing: true })
  })

  it('refuses undo with history_conflict when another user changed the content or layout underneath', () => {
    const nodeId = alice.apply(create('a')).idMap.a!
    const slotId = node(nodeId)!.slots[0]!.slotId
    alice.apply({ op: 'slot.setText', slotId, body: 'Alice draft', expectedRevision: 0 })
    bob.apply({ op: 'slot.setText', slotId, body: 'Bob rewrite', expectedRevision: 1 })
    expect(() => alice.undo()).toThrow(conflict)
    expect(node(nodeId)!.slots[0]!.content).toEqual({ type: 'text', body: 'Bob rewrite' })

    const moved = alice.apply(create('m', 500)).idMap.m!
    alice.apply({ op: 'node.layout', nodeId: moved, x: 600 })
    bob.apply({ op: 'node.layout', nodeId: moved, x: 700 })
    expect(() => alice.undo()).toThrow(conflict)
    expect(node(moved)!.x).toBe(700)

    const titled = alice.apply(create('t', 900)).idMap.t!
    alice.apply({ op: 'node.setMeta', nodeId: titled, title: 'Alice' })
    bob.apply({ op: 'node.setMeta', nodeId: titled, title: 'Bob' })
    expect(() => alice.undo()).toThrow(conflict)
    expect(node(titled)!.title).toBe('Bob')
  })

  it.each([
    ['moves', (nodeId: string) => bob.apply({ op: 'node.layout', nodeId, x: 400 }), (nodeId: string) => expect(node(nodeId)!.x).toBe(400)],
    ['retitles', (nodeId: string) => bob.apply({ op: 'node.setMeta', nodeId, title: 'Bob title' }), (nodeId: string) => expect(node(nodeId)!.title).toBe('Bob title')],
    ['rewires the inputs of', (nodeId: string) => {
      const source = bob.apply(create('source', 2000)).idMap.source!
      bob.apply({ op: 'node.setInputs', nodeId, inputNodeIds: [source] })
    }, (nodeId: string) => expect(node(nodeId)!.inputs).toHaveLength(1)],
  ])('refuses to undo a create after another user %s the node, keeping their work', (_, edit, kept) => {
    const nodeId = alice.apply(create('a')).idMap.a!
    edit(nodeId)
    expect(() => alice.undo()).toThrow(conflict)
    expect(node(nodeId)).toBeDefined()
    kept(nodeId)
  })

  it('refuses to undo a frame create after another user placed a node in the frame', () => {
    const frameId = alice.apply({ op: 'frame.create', tempId: 'f', title: 'Act one', x: 0, y: 0, w: 800, h: 800 }).idMap.f!
    const placed = bob.apply(create('b', 3000)).idMap.b!
    bob.apply({ op: 'node.layout', nodeId: placed, x: 100, y: 100 })
    expect(node(placed)!.frameId).toBe(frameId)
    expect(() => alice.undo()).toThrow(conflict)
    expect(node(frameId)).toBeDefined()
    expect(node(placed)!.frameId).toBe(frameId)
  })

  it('still undoes an untouched frame create, including members its author placed', () => {
    const nodeId = alice.apply(create('a', 100)).idMap.a!
    const frameId = alice.apply({ op: 'frame.create', tempId: 'f', title: 'Act one', x: 0, y: -100, w: 800, h: 800 }).idMap.f!
    expect(node(nodeId)!.frameId).toBe(frameId)
    alice.undo()
    expect(node(frameId)).toBeUndefined()
    expect(node(nodeId)!.frameId ?? null).toBeNull()
  })

  it('refuses to undo a move that would pull the node out of a frame another user created over it', () => {
    const nodeId = alice.apply(create('a', 3000)).idMap.a!
    alice.apply({ op: 'node.layout', nodeId, x: 100, y: 100 })
    const frameId = bob.apply({ op: 'frame.create', tempId: 'f', title: 'Bob frame', x: 0, y: 0, w: 800, h: 800 }).idMap.f!
    expect(node(nodeId)!.frameId).toBe(frameId)
    expect(() => alice.undo()).toThrow(conflict)
    expect(node(nodeId)).toMatchObject({ x: 100, frameId })
  })

  it('refuses redo when another user changed the restored state after the undo', () => {
    const nodeId = alice.apply(create('a')).idMap.a!
    alice.apply({ op: 'node.layout', nodeId, x: 50 })
    alice.undo()
    bob.apply({ op: 'node.layout', nodeId, x: 80 })
    expect(() => alice.redo()).toThrow(conflict)
    expect(node(nodeId)!.x).toBe(80)
  })

  it('still undoes repeated own moves of one node in order', () => {
    const nodeId = alice.apply(create('a')).idMap.a!
    alice.apply({ op: 'node.layout', nodeId, x: 10 })
    alice.apply({ op: 'node.layout', nodeId, x: 20 })
    bob.apply(create('b', 1000))
    alice.undo()
    alice.undo()
    expect(node(nodeId)!.x).toBe(0)
    alice.redo()
    alice.redo()
    expect(node(nodeId)!.x).toBe(20)
  })

  it('records the writing user on operations, slot revisions, undo entries and views', () => {
    const nodeId = alice.apply(create('a')).idMap.a!
    const slotId = node(nodeId)!.slots[0]!.slotId
    bob.apply({ op: 'slot.setText', slotId, body: 'Bob', expectedRevision: 0 })
    expect(node(nodeId)!.slots[0]!.writer).toEqual({ actor: 'user', userId: 'user_bob' })
    expect(canvas.history({ slotId, limit: 10 }).versions).toMatchObject([{ revision: 1, actor: 'user', userId: 'user_bob' }])
    expect(db.select().from(s.slotRevisions).where(eq(s.slotRevisions.slotId, slotId)).get()!.actorUserId).toBe('user_bob')
    expect(db.select().from(s.undoEntries).all().map(entry => entry.actorUserId)).toEqual(['user_alice', 'user_bob'])
    const undone = bob.undo()
    expect('operationId' in undone && db.select().from(s.operations).where(eq(s.operations.id, undone.operationId)).get()!.actorUserId).toBe('user_bob')
  })

  it('rejects an empty or oversized userId instead of opening a ghost history stack', () => {
    const invalid = expect.objectContaining({ code: 'invalid_params', details: expect.objectContaining({ reason: 'canvas.invalid_user_id' }) })
    for (const userId of ['', 'u'.repeat(129)]) {
      expect(() => canvas.apply({ kind: 'user', userId }, { requestId: rid(), ops: [create('ghost')] })).toThrow(invalid)
      expect(() => canvas.undo({ requestId: rid() }, { userId })).toThrow(invalid)
      expect(() => canvas.redo({ requestId: rid() }, { userId })).toThrow(invalid)
    }
    expect(canvas.get({}).nodes).toEqual([])
    expect(db.select().from(s.operations).all()).toEqual([])
    expect(db.select().from(s.undoEntries).all()).toEqual([])
  })

  it('keeps the local null-user stack identical: null matches null and never another user', () => {
    const nodeId = local.apply(create('a')).idMap.a!
    const slotId = node(nodeId)!.slots[0]!.slotId
    local.apply({ op: 'slot.setText', slotId, body: 'Local', expectedRevision: 0 })
    expect(node(nodeId)!.slots[0]!.writer).toEqual({ actor: 'user' })
    expect(canvas.history({ slotId, limit: 10 }).versions[0]).not.toHaveProperty('userId')
    expect(db.select().from(s.operations).all().every(op => op.actorUserId === null)).toBe(true)
    expect(db.select().from(s.slotRevisions).all().every(row => row.actorUserId === null)).toBe(true)
    expect(db.select().from(s.undoEntries).all().every(entry => entry.actorUserId === null && !('fields' in (entry.inverse as object)))).toBe(true)

    expect(alice.undo()).toEqual({ nothing: true })
    local.undo()
    expect(node(nodeId)!.slots[0]!.content).toEqual({ type: 'empty' })
    // A local entry keeps today's behavior: a later agent move is not a history condition for the author's move.
    db.insert(s.sessions).values({ id: 'session', agentKind: 'codex', title: '', createdAt: now }).run()
    local.apply({ op: 'node.layout', nodeId, x: 40 })
    canvas.apply({ kind: 'agent', sessionId: 'session' }, { requestId: rid(), ops: [{ op: 'node.layout', nodeId, x: 90 }] })
    local.undo()
    expect(node(nodeId)!.x).toBe(0)
  })
})
