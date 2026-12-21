import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CanvasOp as CanvasOpSchema, type CanvasOp, type McpCanvasOp, type MediaKind, type PrevizDoc, type SceneDoc, type TimelineDoc } from '@vis/protocol'
import { currentSeq, eq, openSpaceDb, spaceSchema as s, sql, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'
import { LANE_LIMITS, pruneLane, sweepStaleLanes } from './undo'
import { DELEGATE_LIMITS } from './delegate'
import { applyOps } from './apply'
import { insertOperation } from './write'

// C019 C2a: delegated-agent writes, their history lanes, revert, and the node-removal guard shared by every history step.
const start = 1_800_000_000_000
let clock = start
let db: SpaceDb
let canvas: CanvasService
let request = 0

beforeEach(() => {
  clock = start
  db = openSpaceDb(':memory:')
  canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now: () => clock })
})
afterEach(() => db.$client.close())

const GRANT = `mg_${'a'.repeat(26)}`
const OTHER = `mg_${'b'.repeat(26)}`
const ALICE = 'user_alice'
const BOB = 'user_bob'
const rid = () => `delegate_${++request}`
// What a host does before calling applyDelegate (RFC §7.2): the agent's request ID never meets a person's
const namespaced = (grantId: string, requestId: string) => createHash('sha256').update(JSON.stringify(['mcp', grantId, requestId])).digest('hex')

const agent = (grantId = GRANT, userId = ALICE) => ({
  edit: (...ops: McpCanvasOp[]) => canvas.applyDelegate({ userId, grantId }, { requestId: namespaced(grantId, rid()), ops }),
})
const person = (userId: string | undefined) => {
  const caller = userId ? { userId } : undefined
  return {
    apply: (...ops: CanvasOp[]) => canvas.apply({ kind: 'user', ...(userId ? { userId } : {}) }, { requestId: rid(), ops }),
    undo: () => canvas.undo({ requestId: rid() }, caller),
    redo: () => canvas.redo({ requestId: rid() }, caller),
    revert: (operationId: string) => canvas.revertOperation({ requestId: rid(), operationId }, caller),
  }
}
const alice = person(ALICE)
const bob = person(BOB)
const local = person(undefined)

const draft = (tempId = 'tmp-a', x = 0, y = 0, body = 'draft'): McpCanvasOp => ({ op: 'node.create', tempId, kind: 'text', x, y, w: 320, h: 200, content: { text: body } })
const humanText = (tempId: string, x = 0, y = 0, body?: string): Extract<CanvasOp, { op: 'node.create' }> =>
  ({ op: 'node.create', tempId, kind: 'text', x, y, w: 320, h: 200, ...(body !== undefined ? { content: { text: body } } : {}) })
const node = (nodeId: string) => canvas.get({ nodeIds: [nodeId] }).nodes[0]
const main = (nodeId: string) => node(nodeId)!.slots.find(slot => slot.slotKey === 'main')!
const slotOf = (nodeId: string, key: string) => node(nodeId)!.slots.find(slot => slot.slotKey === key)!
const lane = (grantId = GRANT) => `mcp:${grantId}`
const reason = (code: string, value: string) => expect.objectContaining({ code, details: expect.objectContaining({ reason: value }) })
const conflict = (guard?: 'slots' | 'references' | 'members') =>
  expect.objectContaining({ code: 'revision_conflict', details: expect.objectContaining({ reason: 'canvas.history_conflict', ...(guard ? { params: { reason: guard } } : {}) }) })
const state = () => JSON.stringify({ nodes: canvas.get({}).nodes, seq: currentSeq(db), entries: db.select().from(s.undoEntries).all() })

function seedAsset(id: string, kind: MediaKind = 'image', dims: { width?: number; height?: number } = {}) {
  db.insert(s.blobs).values({ hash: `h_${id}`, byteSize: 1, createdAt: start }).onConflictDoNothing().run()
  db.insert(s.assets).values({ id: `ast_${id}`, kind, origin: 'generation', createdAt: start }).run()
  db.insert(s.assetVersions).values({ id, assetId: `ast_${id}`, version: 1, blobHash: `h_${id}`, mime: { image: 'image/png', video: 'video/mp4', audio: 'audio/wav' }[kind], ...dims, createdAt: start }).run()
  return id
}

/** N27: kind agent, the owner as user, no session, and one entry in the grant's lane only. */
function expectDelegateRow(operationId: string, grantId = GRANT, userId = ALICE) {
  expect(db.select().from(s.operations).where(eq(s.operations.id, operationId)).get()).toMatchObject({ actorKind: 'agent', actorSessionId: null, actorUserId: userId })
  expect(db.select({ lane: s.undoEntries.actorUserId, state: s.undoEntries.state }).from(s.undoEntries).where(eq(s.undoEntries.operationId, operationId)).all()).toEqual([{ lane: lane(grantId), state: 'done' }])
  for (const revision of db.select().from(s.slotRevisions).where(eq(s.slotRevisions.operationId, operationId)).all()) expect(revision.actorUserId).toBe(userId)
}

describe('delegate writes (C019 C2a)', () => {
  it('records the delegate row shape on every write and shows the owner via agent (N27)', () => {
    const created = agent().edit(draft())
    const nodeId = created.idMap['tmp-a']!
    expectDelegateRow(created.operationId)
    expect(main(nodeId)).toMatchObject({ content: { type: 'text', body: 'draft' }, writer: { actor: 'agent', userId: ALICE } })
    const written = agent().edit({ op: 'slot.setText', slotId: main(nodeId).slotId, body: 'second', expectedRevision: 1 })
    expectDelegateRow(written.operationId)
    expect(written.slotRevisions).toEqual({ [main(nodeId).slotId]: 2 })
    expect(db.select().from(s.undoEntries).all().every(entry => entry.actorUserId === lane())).toBe(true)
  })

  it('never lets a person\'s Undo or Redo select an agent lane, hosted or local (N24)', () => {
    const mine = alice.apply(humanText('mine', 2000)).idMap.mine!
    const theirs = agent().edit(draft()).idMap['tmp-a']!
    expect(alice.undo()).toMatchObject({ operationId: expect.any(String) })
    expect(node(mine)).toBeUndefined()
    expect(node(theirs)).toBeDefined()
    expect(alice.undo()).toEqual({ nothing: true })
    alice.redo()
    expect(node(mine)).toBeDefined()
    local.apply(humanText('local', 4000))
    agent().edit(draft('tmp-b', 6000))
    local.undo()
    expect(local.undo()).toEqual({ nothing: true })
    // A host can never pass a lane key as a person
    expect(() => canvas.undo({ requestId: rid() }, { userId: lane() })).toThrow(reason('invalid_params', 'canvas.invalid_user_id'))
    expect(db.select().from(s.undoEntries).where(eq(s.undoEntries.actorUserId, lane())).all().map(entry => entry.state)).toEqual(['done', 'done'])
  })

  describe('slot ownership (I8, N19)', () => {
    const setText = (slotId: string, expectedRevision: number, grantId = GRANT, userId = ALICE) =>
      () => agent(grantId, userId).edit({ op: 'slot.setText', slotId, body: 'agent', expectedRevision })
    const protectedSlot = reason('forbidden', 'cloud.content_protected')

    it('writes an empty never-written slot and its own revisions only', () => {
      const empty = alice.apply(humanText('empty')).idMap.empty!
      expect(main(empty).revision).toBe(0)
      setText(main(empty).slotId, 0)()
      expect(main(empty)).toMatchObject({ revision: 1, writer: { actor: 'agent', userId: ALICE } })
      setText(main(empty).slotId, 1)()
      expect(main(empty).revision).toBe(2)
    })

    it.each([
      ['a person\'s text', () => { const id = alice.apply(humanText('t', 0, 0, 'mine')).idMap.t!; return main(id) }],
      ['a person\'s clear', () => {
        const id = alice.apply(humanText('t')).idMap.t!
        alice.apply({ op: 'slot.clear', slotId: main(id).slotId, expectedRevision: 0 })
        return main(id)
      }],
      ['another grant of the same owner', () => { const id = agent(OTHER, ALICE).edit(draft()).idMap['tmp-a']!; return main(id) }],
      ['a local or imported agent session', () => {
        db.insert(s.sessions).values({ id: 'session_1', agentKind: 'codex', title: '', createdAt: start }).run()
        const id = canvas.apply({ kind: 'agent', sessionId: 'session_1' }, { requestId: rid(), ops: [humanText('t', 0, 0, 'agent')] }).idMap.t!
        return main(id)
      }],
      ['a pruned lane entry', () => {
        const id = agent().edit(draft()).idMap['tmp-a']!
        clock += LANE_LIMITS.maxAgeMs + 1
        expect(db.transaction(tx => pruneLane(tx, lane(), clock))).toBe(1)
        return main(id)
      }],
      ['a reverted write', () => {
        const id = alice.apply(humanText('t')).idMap.t!
        const written = setText(main(id).slotId, 0)()
        alice.revert(written.operationId)
        return main(id)
      }],
    ])('refuses %s with content_protected and changes nothing', (_, target) => {
      const slot = target()
      const before = state()
      expect(setText(slot.slotId, slot.revision)).toThrow(protectedSlot)
      expect(() => agent().edit({ op: 'slot.clear', slotId: slot.slotId, expectedRevision: slot.revision })).toThrow(protectedSlot)
      expect(state()).toBe(before)
    })

    it('refuses prompt and non-content slots as op_forbidden (N19b)', () => {
      const image = alice.apply({ op: 'node.create', tempId: 'i', kind: 'image', x: 0, y: 0, w: 200, h: 200, prompt: 'p' }).idMap.i!
      expect(setText(slotOf(image, 'prompt').slotId, 1)).toThrow(expect.objectContaining({ code: 'forbidden', details: { reason: 'cloud.op_forbidden', params: expect.objectContaining({ reason: 'prompt_slot' }) } }))
      expect(setText(main(image).slotId, 0)).toThrow(expect.objectContaining({ details: { reason: 'cloud.op_forbidden', params: expect.objectContaining({ reason: 'slot_key' }) } }))
      const text = alice.apply(humanText('t')).idMap.t!
      const asset = seedAsset('av_1')
      expect(() => agent().edit({ op: 'slot.setAsset', slotId: main(text).slotId, assetVersionId: asset, expectedRevision: 0 })).toThrow(reason('forbidden', 'cloud.op_forbidden'))
    })
  })

  describe('effects guard (N20–N22)', () => {
    it('keeps a human frame unchanged when a node is created inside or across it (N20)', () => {
      const frameId = alice.apply({ op: 'frame.create', tempId: 'f', x: 0, y: 0, w: 1000, h: 800, title: 'Frame' }).idMap.f!
      const before = node(frameId)
      const inside = agent().edit(draft('tmp-in', 100, 100)).idMap['tmp-in']!
      agent().edit(draft('tmp-edge', 900, 700))
      expect(node(frameId)).toEqual(before)
      expect(node(inside)!.frameId).toBe(frameId)
    })

    it('refuses an asset write that would resize a node, even one the same grant created (N20)', () => {
      const square = seedAsset('av_square', 'image', { width: 100, height: 100 })
      const wide = seedAsset('av_wide', 'image', { width: 400, height: 100 })
      const created = agent().edit({ op: 'node.create', tempId: 'tmp-i', kind: 'image', x: 0, y: 0, w: 200, h: 200, content: { assetVersionId: square } })
      const nodeId = created.idMap['tmp-i']!
      const before = state()
      expect(() => agent().edit({ op: 'slot.setAsset', slotId: main(nodeId).slotId, assetVersionId: wide, expectedRevision: 1 }))
        .toThrow(expect.objectContaining({ details: { reason: 'cloud.content_protected', params: { rule: 'effects', nodeId } } }))
      expect(state()).toBe(before)
      // Same proportions: nothing resizes, so the grant may replace its own media
      expect(agent().edit({ op: 'slot.setAsset', slotId: main(nodeId).slotId, assetVersionId: seedAsset('av_square2', 'image', { width: 300, height: 300 }), expectedRevision: 1 }).slotRevisions).toEqual({ [main(nodeId).slotId]: 2 })
    })

    it('moves only the new node off an occupied spot, never the neighbour (N20)', () => {
      const neighbour = alice.apply(humanText('n')).idMap.n!
      const before = node(neighbour)
      const result = agent().edit(draft('tmp-a', 10, 10))
      expect(node(neighbour)).toEqual(before)
      expect(result.placements!['tmp-a']).toBeDefined()
    })

    it('refuses a region crowded by more than 32 frames before any write (N20)', () => {
      const frames = (count: number) => Array.from({ length: count }, (_, i) => ({ op: 'frame.create' as const, tempId: `f${i}`, x: -i, y: -i, w: 2000 + 2 * i, h: 2000 + 2 * i, title: `F${i}` }))
      alice.apply(...frames(32))
      expect(agent().edit(draft('tmp-ok', 500, 500)).idMap['tmp-ok']).toBeDefined()
      alice.apply({ op: 'frame.create', tempId: 'extra', x: 400, y: 400, w: 600, h: 600, title: 'Extra' })
      const before = state()
      expect(() => agent().edit(draft('tmp-no', 500, 500))).toThrow(expect.objectContaining({ details: { reason: 'cloud.op_forbidden', params: expect.objectContaining({ reason: 'crowded_region' }) } }))
      expect(state()).toBe(before)
    })

    it('lets a new node consume existing nodes with thousands of consumers, reading only their own inputs (N20b)', () => {
      const { idMap } = alice.apply(humanText('source', 0, 0, 'source'), humanText('upstream', 400, 0, 'up'))
      alice.apply({ op: 'node.setInputs', nodeId: idMap.source!, inputNodeIds: [idMap.upstream!] })
      const consumers = Array.from({ length: 1500 }, (_, i) => ({ id: `consumer_${i}`, kind: 'text' as const, x: 10_000 + i * 10, y: 0, w: 5, h: 5, z: 0, createdAt: start }))
      for (let i = 0; i < consumers.length; i += 200) {
        db.insert(s.nodes).values(consumers.slice(i, i + 200)).run()
        db.insert(s.nodeInputs).values(consumers.slice(i, i + 200).map(consumer => ({ nodeId: consumer.id, ordinal: 0, inputNodeId: idMap.source! }))).run()
      }
      const created = agent().edit({ op: 'node.create', tempId: 'tmp-c', kind: 'text', x: 0, y: 2000, inputNodeIds: [idMap.source!, idMap.upstream!] }).idMap['tmp-c']!
      expect(node(created)!.inputs).toEqual([idMap.source, idMap.upstream])
      expect(node(idMap.source!)!.inputs).toEqual([idMap.upstream])
      // A captured node's own input list is bounded before it loads
      db.insert(s.nodes).values({ id: 'hub', kind: 'text', x: -5000, y: 0, w: 5, h: 5, z: 0, createdAt: start }).run()
      for (let i = 0; i < 1100; i += 200) db.insert(s.nodeInputs).values(consumers.slice(i, i + 200).map((consumer, j) => ({ nodeId: 'hub', ordinal: i + j, inputNodeId: consumer.id }))).run()
      expect(() => agent().edit({ op: 'node.create', tempId: 'tmp-d', kind: 'text', x: 0, y: 3000, inputNodeIds: ['hub'] })).toThrow(expect.objectContaining({ details: { reason: 'cloud.op_forbidden', params: expect.objectContaining({ reason: 'too_many_edges' }) } }))
      const ids = Array.from({ length: 17 }, (_, i) => `consumer_${i}`)
      expect(() => agent().edit({ op: 'node.create', tempId: 'tmp-e', kind: 'text', x: 0, y: 4000, inputNodeIds: ids })).toThrow(reason('forbidden', 'cloud.op_forbidden'))
    })

    it('refuses a mixed batch atomically, with no event and no operation (N21)', () => {
      const mine = alice.apply(humanText('t', 2000, 0, 'mine')).idMap.t!
      const before = state()
      const operations = db.select().from(s.operations).all().length
      expect(() => agent().edit(draft(), { op: 'slot.setText', slotId: main(mine).slotId, body: 'x', expectedRevision: 1 })).toThrow(reason('forbidden', 'cloud.content_protected'))
      expect(state()).toBe(before)
      expect(db.select().from(s.operations).all().length).toBe(operations)
    })

    it('refuses alias collisions, unknown references and oversized batches, and gates project size (N22, N22b)', () => {
      db.insert(s.nodes).values({ id: 'tmp-taken', kind: 'text', x: 0, y: 0, w: 5, h: 5, z: 0, createdAt: start, deletedAt: start }).run()
      expect(() => agent().edit(draft('tmp-taken'))).toThrow(expect.objectContaining({ details: { reason: 'cloud.op_forbidden', params: expect.objectContaining({ reason: 'temp_id_taken' }) } }))
      expect(() => agent().edit({ op: 'node.create', tempId: 'tmp-a', kind: 'image', x: 0, y: 0, content: { assetVersionId: 'missing' } })).toThrow(reason('not_found', 'canvas.asset_version_not_found'))
      expect(() => agent().edit({ op: 'node.create', tempId: 'tmp-a', kind: 'text', x: 0, y: 0, inputNodeIds: ['missing'] })).toThrow(reason('not_found', 'canvas.input_node_not_found'))
      expect(() => agent().edit({ op: 'slot.clear', slotId: 'missing', expectedRevision: 0 })).toThrow(reason('not_found', 'canvas.slot_not_found'))
      expect(() => agent().edit(...Array.from({ length: 11 }, (_, i) => draft(`tmp-${i}`, i * 1000)))).toThrow(reason('forbidden', 'cloud.op_forbidden'))
      expect(() => agent().edit({ op: 'frame.create', tempId: 'f', x: 0, y: 0, w: 10, h: 10, title: 'F' } as never)).toThrow(reason('forbidden', 'cloud.op_forbidden'))
      expect(() => canvas.applyDelegate({ userId: ALICE, grantId: 'not-a-grant' }, { requestId: rid(), ops: [draft()] })).toThrow(reason('invalid_params', 'canvas.invalid_grant_id'))
      alice.apply(humanText('a', 0), humanText('b', 1000))
      expect(() => canvas.applyDelegate({ userId: ALICE, grantId: GRANT }, { requestId: rid(), ops: [draft('tmp-a', 3000)] }, { maxEditNodes: 1 }))
        .toThrow(expect.objectContaining({ code: 'unavailable', details: { reason: 'cloud.capacity', params: { reason: 'project_too_large' } } }))
    })

    it('replays an MCP request ID once and keeps a person\'s identical raw ID independent (N26)', () => {
      const raw = 'same-request'
      const requestId = namespaced(GRANT, raw)
      const first = canvas.applyDelegate({ userId: ALICE, grantId: GRANT }, { requestId, ops: [draft()] })
      // A reconnect retries with the same ID: the first result comes back and nothing is written twice
      expect(canvas.applyDelegate({ userId: ALICE, grantId: GRANT }, { requestId, ops: [draft()] })).toEqual(first)
      expect(db.select().from(s.operations).where(eq(s.operations.actorKind, 'agent')).all()).toHaveLength(1)
      const human = canvas.apply({ kind: 'user', userId: ALICE }, { requestId: raw, ops: [humanText('h', 3000)] })
      expect(human.operationId).toBe(raw)
      expect(human.operationId).not.toBe(first.operationId)
    })
  })

  describe('revert and history guard (N25)', () => {
    const image = (tempId = 'tmp-i'): McpCanvasOp => ({ op: 'node.create', tempId, kind: 'image', x: 0, y: 0, w: 200, h: 200, content: { assetVersionId: seedAsset(`av_${tempId}`, 'image', { width: 100, height: 100 }) } })

    it('refuses a revert after a person edited the slot (N25)', () => {
      const { operationId, idMap } = agent().edit(draft())
      alice.apply({ op: 'slot.setText', slotId: main(idMap['tmp-a']!).slotId, body: 'mine', expectedRevision: 1 })
      const before = state()
      expect(() => bob.revert(operationId)).toThrow(conflict())
      expect(state()).toBe(before)
    })

    it('refuses a revert after the agent node gained a prompt slot or a consumer (N25b, N25c)', () => {
      const prompted = agent().edit(image())
      const imageId = prompted.idMap['tmp-i']!
      bob.apply({ op: 'node.setPrompt', nodeId: imageId, body: 'Bob prompt', expectedRevision: 0 })
      let before = state()
      expect(() => alice.revert(prompted.operationId)).toThrow(conflict('slots'))
      expect(state()).toBe(before)

      const consumed = agent().edit(draft('tmp-t', 3000))
      bob.apply({ op: 'node.create', tempId: 'c', kind: 'text', x: 6000, y: 0, inputNodeIds: [consumed.idMap['tmp-t']!] })
      before = state()
      expect(() => alice.revert(consumed.operationId)).toThrow(conflict('references'))
      expect(state()).toBe(before)
    })

    it('reverts onto the editor\'s Undo stack; undoing it restores content the grant no longer owns; a second revert is nothing (N25d)', () => {
      const { operationId, idMap } = agent().edit(draft())
      const nodeId = idMap['tmp-a']!
      bob.apply(humanText('elsewhere', 4000))
      expect(alice.revert(operationId)).toMatchObject({ operationId: expect.any(String) })
      expect(node(nodeId)).toBeUndefined()
      expect(db.select().from(s.undoEntries).where(eq(s.undoEntries.id, operationId)).get()).toBeUndefined()
      expect(bob.revert(operationId)).toEqual({ nothing: true })
      expect(alice.undo()).toMatchObject({ operationId: expect.any(String) })
      expect(main(nodeId)).toMatchObject({ content: { type: 'text', body: 'draft' } })
      expect(() => agent().edit({ op: 'slot.setText', slotId: main(nodeId).slotId, body: 'again', expectedRevision: main(nodeId).revision })).toThrow(reason('forbidden', 'cloud.content_protected'))
      expect(alice.redo()).toMatchObject({ operationId: expect.any(String) })
      expect(node(nodeId)).toBeUndefined()
    })

    it('refuses a redo of a revert once someone built on the restored node, and keeps their work (N25e)', () => {
      const text = agent().edit(draft())
      const textId = text.idMap['tmp-a']!
      alice.revert(text.operationId)
      alice.undo()
      const consumer = bob.apply({ op: 'node.create', tempId: 'c', kind: 'text', x: 6000, y: 0, inputNodeIds: [textId] }).idMap.c!
      expect(() => alice.redo()).toThrow(conflict('references'))
      expect(node(textId)).toBeDefined()
      expect(node(consumer)!.inputs).toEqual([textId])

      const media = agent().edit(image('tmp-m'))
      const mediaId = media.idMap['tmp-m']!
      alice.revert(media.operationId)
      alice.undo()
      bob.apply({ op: 'node.setPrompt', nodeId: mediaId, body: 'Bob prompt', expectedRevision: 0 })
      expect(() => alice.redo()).toThrow(conflict('slots'))
      expect(slotOf(mediaId, 'prompt').content).toEqual({ type: 'text', body: 'Bob prompt' })
    })

    it('guards a person\'s own creation the same way once another editor builds on it (N25e)', () => {
      const created = alice.apply(humanText('h', 0, 0, 'mine')).idMap.h!
      bob.apply({ op: 'node.create', tempId: 'c', kind: 'text', x: 6000, y: 0, inputNodeIds: [created] })
      expect(() => alice.undo()).toThrow(conflict('references'))
      const imageId = alice.apply({ op: 'node.create', tempId: 'i', kind: 'image', x: 3000, y: 0, w: 200, h: 200 }).idMap.i!
      bob.apply({ op: 'node.setPrompt', nodeId: imageId, body: 'Bob prompt', expectedRevision: 0 })
      expect(() => alice.undo()).toThrow(conflict('slots'))
      expect(slotOf(imageId, 'prompt').content).toEqual({ type: 'text', body: 'Bob prompt' })
    })

    it('lists agent operations by grant after a missed event, and a stale revert is nothing (N25f)', () => {
      const a1 = agent().edit(draft('tmp-1', 0))
      clock += 1
      const b1 = agent(OTHER).edit(draft('tmp-2', 1000))
      clock += 1
      const a2 = agent().edit(draft('tmp-3', 2000))
      alice.apply(humanText('h', 5000))
      const all = canvas.agentOperations({ limit: 20 })
      expect(all.items.map(item => [item.operationId, item.grantId, item.ownerUserId])).toEqual([[a2.operationId, GRANT, ALICE], [b1.operationId, OTHER, ALICE], [a1.operationId, GRANT, ALICE]])
      expect(all.items[0]!.nodeIds).toEqual([a2.idMap['tmp-3']])
      expect(canvas.agentOperations({ limit: 20, grantId: GRANT }).items.map(item => item.operationId)).toEqual([a2.operationId, a1.operationId])
      const first = canvas.agentOperations({ limit: 2 })
      expect(first.items).toHaveLength(2)
      expect(canvas.agentOperations({ limit: 2, cursor: first.nextCursor! })).toEqual({ items: [all.items[2]] })
      bob.revert(b1.operationId)
      expect(alice.revert(b1.operationId)).toEqual({ nothing: true })
      expect(canvas.agentOperations({ limit: 20 }).items.map(item => item.operationId)).toEqual([a2.operationId, a1.operationId])
    })
  })

  describe('frame undo with the removal guard (N25g)', () => {
    const frameAround = (tempId = 'f'): CanvasOp => ({ op: 'frame.create', tempId, x: -100, y: -100, w: 1000, h: 800, title: 'Frame' })
    const stripN2Fields = () => db.update(s.undoEntries).set({ inverse: sql`json_remove(${s.undoEntries.inverse}, '$.createdSlots', '$.createdRefs')` }).run()

    it.each(['current', 'pre-N2'] as const)('undoes a frame created around existing content and restores membership (%s record)', record => {
      const textId = alice.apply(humanText('t', 100, 100, 'keep')).idMap.t!
      const frameId = alice.apply(frameAround()).idMap.f!
      expect(node(textId)!.frameId).toBe(frameId)
      if (record === 'pre-N2') stripN2Fields()
      alice.undo()
      expect(node(textId)).toMatchObject({ frameId: null, slots: [{ content: { body: 'keep' } }] })
      alice.redo()
      expect(node(textId)!.frameId).toBe(frameId)
    })

    it('refuses the undo when another editor attached a new child first', () => {
      local.apply(humanText('t', 100, 100))
      const frameId = local.apply(frameAround()).idMap.f!
      db.insert(s.sessions).values({ id: 'session_1', agentKind: 'codex', title: '', createdAt: start }).run()
      const child = canvas.apply({ kind: 'agent', sessionId: 'session_1' }, { requestId: rid(), ops: [humanText('c', 300, 300)] }).idMap.c!
      expect(node(child)!.frameId).toBe(frameId)
      expect(() => local.undo()).toThrow(conflict('members'))
      expect(node(frameId)).toBeDefined()
      expect(node(child)!.frameId).toBe(frameId)

      alice.apply(humanText('t2', 3100, 100))
      const hosted = alice.apply({ op: 'frame.create', tempId: 'g', x: 2900, y: -100, w: 1000, h: 800, title: 'Hosted' }).idMap.g!
      bob.apply(humanText('b', 3300, 300))
      expect(() => alice.undo()).toThrow(conflict())
      expect(node(hosted)).toBeDefined()
    })

    it('redo re-adopts members after another editor added a slot to one, and a later undo still restores membership', () => {
      const imageId = alice.apply({ op: 'node.create', tempId: 'i', kind: 'image', x: 100, y: 100, w: 200, h: 200 }).idMap.i!
      const frameId = alice.apply(frameAround()).idMap.f!
      alice.undo()
      expect(node(imageId)!.frameId).toBeNull()
      bob.apply({ op: 'node.setPrompt', nodeId: imageId, body: 'Bob prompt', expectedRevision: 0 })
      alice.redo()
      expect(node(imageId)!.frameId).toBe(frameId)
      alice.undo()
      expect(node(imageId)!.frameId).toBeNull()
      expect(slotOf(imageId, 'prompt').content).toEqual({ type: 'text', body: 'Bob prompt' })
    })
  })

  describe('lane retention', () => {
    function seedLane(laneKey: string, count: number, createdAt: number) {
      for (let i = 0; i < count; i += 200) {
        const ids = Array.from({ length: Math.min(200, count - i) }, (_, j) => `${laneKey}_${i + j}`)
        db.insert(s.operations).values(ids.map(id => ({ id, actorKind: 'agent' as const, actorUserId: ALICE, createdAt }))).run()
        db.insert(s.undoEntries).values(ids.map(id => ({ id, operationId: id, state: 'done' as const, actorUserId: laneKey, inverse: { steps: [], nodes: {}, slots: {} }, createdAt }))).run()
      }
    }
    const count = (laneKey: string) => db.select().from(s.undoEntries).where(eq(s.undoEntries.actorUserId, laneKey)).all().length

    it('keeps a lane to its newest 1,000 and 8 days, 200 rows at a time, and sweeps retired lanes without touching people (N47)', () => {
      seedLane(lane(), 1050, start)
      expect(db.transaction(tx => pruneLane(tx, lane(), start))).toBe(50)
      expect(count(lane())).toBe(1000)
      seedLane(lane(OTHER), 450, start)
      local.apply(humanText('h'))
      clock = start + LANE_LIMITS.maxAgeMs + 1
      expect(db.transaction(tx => sweepStaleLanes(tx, clock))).toBe(200)
      expect(count(lane()) + count(lane(OTHER))).toBe(1250)
      while (db.transaction(tx => sweepStaleLanes(tx, clock)) > 0) { /* drain */ }
      expect(count(lane()) + count(lane(OTHER))).toBe(0)
      expect(local.undo()).toMatchObject({ operationId: expect.any(String) })
    })
  })
})

describe('C2 review round 1 regressions', () => {
  const crowd = (count: number, at: { x: number; y: number; w: number; h: number }) => local.apply(...Array.from({ length: count }, (_, i): CanvasOp =>
    ({ op: 'frame.create', tempId: `f${i}`, ...at, title: `F${i}` })))

  it('fills an empty image slot linked to a pending setting without adopting the cover or touching any script (P1)', () => {
    const scriptId = alice.apply({ op: 'node.create', tempId: 's', kind: 'script', x: 4000, y: 0, title: 'Episode' }).idMap.s!
    const scriptSlot = () => main(scriptId)
    const hero = alice.apply({ op: 'script.patch', slotId: scriptSlot().slotId, ops: [
      { kind: 'asset.insert', tempId: 'hero', asset: { kind: 'character', name: 'Hero' } },
      { kind: 'shot.insert', tempId: 'shot', afterShotId: null, shot: { description: 'Walk', characterIds: ['hero'], framePrompt: 'Walking' } },
    ] }).idMap.hero!
    const imageId = alice.apply({ op: 'node.create', tempId: 'ref', kind: 'image', x: 0, y: 0, w: 200, h: 200 }).idMap.ref!
    alice.apply({ op: 'script.patch', slotId: scriptSlot().slotId, ops: [{ kind: 'asset.update', assetId: hero, rev: 1, fields: { imageNodeId: imageId } }] })
    const entity = () => db.select().from(s.entities).where(eq(s.entities.id, hero)).get()!
    expect(entity().pendingSourceNodeId).toBe(imageId)
    const before = { entity: entity(), script: scriptSlot().revision, revisions: db.select().from(s.slotRevisions).all().length }

    const written = agent().edit({ op: 'slot.setAsset', slotId: main(imageId).slotId, assetVersionId: seedAsset('av_cover'), expectedRevision: 0 })
    expect(main(imageId).content).toMatchObject({ type: 'asset', assetVersionId: 'av_cover' })
    expect(entity()).toEqual(before.entity)
    expect(scriptSlot().revision).toBe(before.script)
    // Exactly the image slot's revision; no system revision on any script
    expect(db.select().from(s.slotRevisions).all().length).toBe(before.revisions + 1)
    expect(db.select().from(s.slotRevisions).where(eq(s.slotRevisions.operationId, written.operationId)).all().map(row => row.slotId)).toEqual([main(imageId).slotId])
    // Revert leaves nothing behind, and a person's later fill still adopts the cover
    alice.revert(written.operationId)
    expect(entity()).toEqual(before.entity)
    alice.apply({ op: 'slot.setAsset', slotId: main(imageId).slotId, assetVersionId: seedAsset('av_mine'), expectedRevision: main(imageId).revision })
    expect(entity()).toMatchObject({ pendingSourceNodeId: null, refs: [{ assetVersionId: 'av_mine', sourceNodeId: imageId }] })
  })

  it('reverts a delegated image replacement, and undoes the revert, without adopting a cover or touching a script (R2 P1)', () => {
    const scriptId = alice.apply({ op: 'node.create', tempId: 's', kind: 'script', x: 4000, y: 0, title: 'Episode' }).idMap.s!
    const scriptSlot = () => main(scriptId)
    const hero = alice.apply({ op: 'script.patch', slotId: scriptSlot().slotId, ops: [
      { kind: 'asset.insert', tempId: 'hero', asset: { kind: 'character', name: 'Hero' } },
      { kind: 'shot.insert', tempId: 'shot', afterShotId: null, shot: { description: 'Walk', characterIds: ['hero'], framePrompt: 'Walking' } },
    ] }).idMap.hero!
    const imageId = alice.apply({ op: 'node.create', tempId: 'ref', kind: 'image', x: 0, y: 0, w: 200, h: 200 }).idMap.ref!
    alice.apply({ op: 'script.patch', slotId: scriptSlot().slotId, ops: [{ kind: 'asset.update', assetId: hero, rev: 1, fields: { imageNodeId: imageId } }] })
    const entity = () => db.select().from(s.entities).where(eq(s.entities.id, hero)).get()!
    const slotId = main(imageId).slotId
    agent().edit({ op: 'slot.setAsset', slotId, assetVersionId: seedAsset('av_first'), expectedRevision: 0 })
    const second = agent().edit({ op: 'slot.setAsset', slotId, assetVersionId: seedAsset('av_second'), expectedRevision: 1 })
    const before = { entity: entity(), script: scriptSlot().revision }
    expect(before.entity.pendingSourceNodeId).toBe(imageId)

    alice.revert(second.operationId)
    expect(main(imageId).content).toMatchObject({ type: 'asset', assetVersionId: 'av_first' })
    expect(entity()).toEqual(before.entity)
    expect(scriptSlot().revision).toBe(before.script)
    alice.undo()
    expect(main(imageId).content).toMatchObject({ type: 'asset', assetVersionId: 'av_second' })
    expect(entity()).toEqual(before.entity)
    expect(scriptSlot().revision).toBe(before.script)
    alice.redo()
    expect(main(imageId).content).toMatchObject({ type: 'asset', assetVersionId: 'av_first' })
    expect(entity()).toEqual(before.entity)
    expect(scriptSlot().revision).toBe(before.script)
  })

  it('sweeps an expired entry of another lane under 100 delegate writes interleaved with 100 person writes (R2 P2)', () => {
    db.insert(s.operations).values({ id: 'stale_op', actorKind: 'agent', actorUserId: BOB, createdAt: start }).run()
    db.insert(s.undoEntries).values({ id: 'stale_op', operationId: 'stale_op', state: 'done', actorUserId: lane(OTHER), inverse: { steps: [], nodes: {}, slots: {} }, createdAt: start }).run()
    clock = start + LANE_LIMITS.maxAgeMs + 1
    const stale = () => db.select().from(s.undoEntries).where(eq(s.undoEntries.id, 'stale_op')).get()
    // Person first, so every shared multiple of 50 would belong to a person
    for (let round = 0; round < 100; round++) {
      bob.apply(humanText(`h${round}`, round * 400, 5000))
      agent().edit(draft(`tmp-${round}`, round * 400, 0))
      if (round === 0) expect(stale()).toBeUndefined()
    }
    expect(stale()).toBeUndefined()
    expect(canvas.agentOperations({ limit: 20, grantId: OTHER }).items).toEqual([])
  })

  it('refuses a redo that would hide an input another editor detached and reattached since (P1)', () => {
    const input = alice.apply(humanText('x', 0, 0, 'source')).idMap.x!
    const consumer = bob.apply({ op: 'node.create', tempId: 'y', kind: 'text', x: 2000, y: 0, inputNodeIds: [input] }).idMap.y!
    alice.apply({ op: 'node.delete', nodeId: input })
    alice.undo()
    // Untouched consumer: redo hides the same reference the deletion hid
    alice.redo()
    expect(node(input)).toBeUndefined()
    alice.undo()
    expect(node(consumer)!.inputs).toEqual([input])

    bob.apply({ op: 'node.setInputs', nodeId: consumer, inputNodeIds: [] })
    bob.apply({ op: 'node.setInputs', nodeId: consumer, inputNodeIds: [input] })
    const before = state()
    expect(() => alice.redo()).toThrow(conflict('references'))
    expect(state()).toBe(before)
    expect(node(consumer)!.inputs).toEqual([input])
  })

  it('refuses a frame Undo once a node laid out outside the frame was later resized into it (P1)', () => {
    const imageId = local.apply({ op: 'node.create', tempId: 'i', kind: 'image', x: 3000, y: 3000, w: 200, h: 100 }).idMap.i!
    const frameId = local.apply(
      { op: 'frame.create', tempId: 'f', x: -100, y: 0, w: 1000, h: 1000, title: 'Frame' },
      { op: 'node.layout', nodeId: imageId, x: 100, y: -280, w: 200, h: 100 },
    ).idMap.f!
    expect(node(imageId)!.frameId).toBeNull()
    // A later asset write by someone else grows the image down into the frame
    db.insert(s.sessions).values({ id: 'session_1', agentKind: 'codex', title: '', createdAt: start }).run()
    canvas.apply({ kind: 'agent', sessionId: 'session_1' }, { requestId: rid(), ops: [
      { op: 'slot.setAsset', slotId: main(imageId).slotId, assetVersionId: seedAsset('av_tall', 'image', { width: 200, height: 600 }), expectedRevision: 0 },
    ] })
    expect(node(imageId)).toMatchObject({ frameId, h: 600 })
    const before = state()
    expect(() => local.undo()).toThrow(conflict('members'))
    expect(state()).toBe(before)
    expect(node(imageId)).toMatchObject({ frameId, h: 600 })
  })

  it('measures frames on the rectangle a create actually takes (P2)', () => {
    // Frames start below a 160-wide square image's real bottom (y=160), though within its default media height
    crowd(DELEGATE_LIMITS.frames + 1, { x: 0, y: 250, w: 100, h: 100 })
    const square = agent().edit({ op: 'node.create', tempId: 'tmp-sq', kind: 'image', x: 0, y: 0, w: 160, content: { assetVersionId: seedAsset('av_sq', 'image', { width: 1000, height: 1000 }) } })
    expect(node(square.idMap['tmp-sq']!)).toMatchObject({ y: 0, h: 160 })

    // A create moved off an occupied spot is measured where it lands, not where it asked to be
    local.apply(humanText('occupied', 5000, 0))
    crowd(DELEGATE_LIMITS.frames + 1, { x: 5000, y: 250, w: 100, h: 100 })
    const before = state()
    expect(() => agent().edit(draft('tmp-moved', 5000, 0))).toThrow(reason('forbidden', 'cloud.op_forbidden'))
    expect(state()).toBe(before)
    expect(() => agent().edit(draft('tmp-moved', 5000, 0))).toThrow(expect.objectContaining({ details: expect.objectContaining({ params: expect.objectContaining({ reason: 'crowded_region' }) }) }))
  })

  it('uses imported durable IDs that start with tmp- as ordinary references, ownership included (P2)', () => {
    // As a project package may import them: a node and its slot whose IDs look like aliases
    db.insert(s.nodes).values({ id: 'tmp-source', kind: 'text', x: 0, y: 0, w: 320, h: 200, z: 1, createdAt: start }).run()
    db.insert(s.slots).values({ id: 'tmp-slot', nodeId: 'tmp-source', slotKey: 'main', contentType: 'text' }).run()
    const created = agent().edit({ ...draft('tmp-b', 2000), inputNodeIds: ['tmp-source'] } as McpCanvasOp)
    expect(node(created.idMap['tmp-b']!)!.inputs).toEqual(['tmp-source'])
    agent().edit({ op: 'slot.setText', slotId: 'tmp-slot', body: 'filled', expectedRevision: 0 })
    expect(main('tmp-source').content).toEqual({ type: 'text', body: 'filled' })
    alice.apply({ op: 'slot.setText', slotId: 'tmp-slot', body: 'mine', expectedRevision: 1 })
    expect(() => agent().edit({ op: 'slot.setText', slotId: 'tmp-slot', body: 'again', expectedRevision: 2 })).toThrow(reason('forbidden', 'cloud.content_protected'))
  })

  it('refuses a batch over 256 KiB in core even when every op fits its own limit (P2)', () => {
    const big = (i: number) => draft(`tmp-${i}`, i * 400, 0, 'x'.repeat(64 * 1024))
    const before = state()
    expect(() => agent().edit(big(0), big(1), big(2), big(3))).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'cloud.op_forbidden', params: expect.objectContaining({ reason: 'request_too_large' }) }) }))
    expect(state()).toBe(before)
  })

  it('keeps a grant lane at 1,000 entries under alternating person and agent writes (P2)', () => {
    const count = () => db.select().from(s.undoEntries).where(eq(s.undoEntries.actorUserId, lane())).all().length
    // Seed the lane full, so every delegate write lands on an odd seq and the people's on the multiples of 50
    db.insert(s.operations).values(Array.from({ length: LANE_LIMITS.keep }, (_, i) => ({ id: `seed_${i}`, actorKind: 'agent' as const, actorUserId: ALICE, createdAt: clock }))).run()
    db.insert(s.undoEntries).values(Array.from({ length: LANE_LIMITS.keep }, (_, i) => ({ id: `seed_${i}`, operationId: `seed_${i}`, state: 'done' as const, actorUserId: lane(), inverse: { steps: [], nodes: {}, slots: {} }, createdAt: clock }))).run()
    for (let round = 0; round < 100; round++) {
      agent().edit(draft(`tmp-${round}`, round * 400, 0))
      expect(count()).toBeLessThanOrEqual(LANE_LIMITS.keep)
      bob.apply(humanText(`h${round}`, round * 400, 5000))
    }
    expect(count()).toBe(LANE_LIMITS.keep)
    expect(db.select().from(s.undoEntries).where(eq(s.undoEntries.id, 'seed_0')).get()).toBeUndefined()
  })
})

describe('applyOps history contract', () => {
  // The effects guard reads the change record; it is complete only because every mutation path emits a step for what it changes.
  it('emits a history step naming the target of every CanvasOp variant', () => {
    const user = { kind: 'user' } as const
    const apply = (...ops: CanvasOp[]) => canvas.apply(user, { requestId: rid(), ops })
    const asset = seedAsset('av_contract', 'image', { width: 100, height: 100 })
    const { idMap } = apply(
      { op: 'frame.create', tempId: 'frame', x: 5000, y: 0, w: 1000, h: 1000, title: 'F' },
      humanText('text', 0, 0, 'body'), humanText('gone', 400, 0),
      { op: 'node.create', tempId: 'image', kind: 'image', x: 800, y: 0, w: 200, h: 200, prompt: 'p', content: { assetVersionId: asset } },
      { op: 'node.create', tempId: 'script', kind: 'script', x: 0, y: 1000 },
      { op: 'node.create', tempId: 'timeline', kind: 'timeline', x: 1000, y: 1000 },
      { op: 'node.create', tempId: 'previz', kind: 'previz', x: 2000, y: 1000 },
      { op: 'node.create', tempId: 'scene', kind: 'scene', x: 3000, y: 1000 },
    )
    const slotId = (key: string) => main(idMap[key]!).slotId
    const doc = <T>(key: string) => (main(idMap[key]!).content as unknown as { doc: T }).doc
    const samples: Record<CanvasOp['op'], [CanvasOp, string]> = {
      'node.create': [humanText('new', 0, 3000), 'new'],
      'node.layout': [{ op: 'node.layout', nodeId: idMap.text!, x: 10 }, idMap.text!],
      'frame.move': [{ op: 'frame.move', nodeId: idMap.frame!, dx: 10, dy: 0 }, idMap.frame!],
      'frame.create': [{ op: 'frame.create', tempId: 'frame2', x: 9000, y: 0, w: 100, h: 100, title: 'G' }, 'frame2'],
      'frame.update': [{ op: 'frame.update', nodeId: idMap.frame!, title: 'H' }, idMap.frame!],
      'node.setInputs': [{ op: 'node.setInputs', nodeId: idMap.text!, inputNodeIds: [idMap.image!] }, idMap.text!],
      'node.setMeta': [{ op: 'node.setMeta', nodeId: idMap.text!, title: 'Title' }, idMap.text!],
      'node.setGeneration': [{ op: 'node.setGeneration', nodeId: idMap.image!, generation: { provider: 'mock' } }, idMap.image!],
      'node.setPrompt': [{ op: 'node.setPrompt', nodeId: idMap.image!, body: 'q', expectedRevision: 1 }, idMap.image!],
      'node.delete': [{ op: 'node.delete', nodeId: idMap.gone! }, idMap.gone!],
      'slot.setText': [{ op: 'slot.setText', slotId: slotId('text'), body: 'b2', expectedRevision: 1 }, idMap.text!],
      'slot.setAsset': [{ op: 'slot.setAsset', slotId: slotId('image'), assetVersionId: seedAsset('av_contract2', 'image', { width: 100, height: 100 }), expectedRevision: 1 }, idMap.image!],
      'slot.clear': [{ op: 'slot.clear', slotId: slotId('text'), expectedRevision: 2 }, idMap.text!],
      'script.patch': [{ op: 'script.patch', slotId: slotId('script'), ops: [{ kind: 'doc.set', rev: 0, fields: {} }] }, idMap.script!],
      'script.replace': [{ op: 'script.replace', slotId: slotId('script'), expectedRevision: 2, doc: { shots: [], assets: [] } }, idMap.script!],
      'timeline.set': [{ op: 'timeline.set', slotId: slotId('timeline'), expectedRevision: 1, doc: doc<TimelineDoc>('timeline') }, idMap.timeline!],
      'timeline.patch': [{ op: 'timeline.patch', slotId: slotId('timeline'), expectedRevision: 2, ops: [{ kind: 'output.set', loudnessTargetLufs: -14 }] }, idMap.timeline!],
      'previz.set': [{ op: 'previz.set', slotId: slotId('previz'), expectedRevision: 1, doc: doc<PrevizDoc>('previz') }, idMap.previz!],
      'scene.set': [{ op: 'scene.set', slotId: slotId('scene'), expectedRevision: 1, doc: doc<SceneDoc>('scene') }, idMap.scene!],
    }
    expect(Object.keys(samples).sort()).toEqual(CanvasOpSchema.options.map(option => option.shape.op.value).sort())
    for (const [name, [op, target]] of Object.entries(samples)) {
      const result = apply(op)
      const entry = db.select().from(s.undoEntries).where(eq(s.undoEntries.id, result.operationId)).get()
      const steps = (entry?.inverse as { steps: { nodeId: string }[] } | undefined)?.steps ?? []
      expect(steps.map(step => step.nodeId), name).toContain(result.idMap[target] ?? target)
    }
  })
})

describe('delegated timeline export output (C019 C3b)', () => {
  const OUTPUT = 'node_01JF00000000000000000000EX'
  let exportCount = 0

  /** What finishTimelineExport does for a grant: the agent operation first, then applyOps reusing it and the fixed node ID. */
  function registerExport(grantId = GRANT, nodeId = OUTPUT, overrides: { ops?: CanvasOp[]; exportOf?: false; operation?: 'none' | 'user' } = {}) {
    const timeline = bob.apply({ op: 'node.create', tempId: 'cut', kind: 'timeline', x: 0, y: 4000 }).idMap.cut!
    const version = seedAsset(`astv_export_${++exportCount}`, 'video', { width: 1920, height: 1080 })
    const operationId = `op_export_${exportCount}`
    const run = () => db.transaction(tx => {
      if (overrides.operation !== 'none') {
        insertOperation(tx, { id: operationId, actor: overrides.operation === 'user' ? { kind: 'user', userId: ALICE } : { kind: 'agent', delegate: { userId: ALICE, grantId } }, description: 'timeline.export' }, clock)
      }
      return applyOps(tx, { spaceKind: 'project', actor: { kind: 'user' } }, {
        requestId: operationId, description: 'timeline.export',
        ops: overrides.ops ?? [{ op: 'node.create', tempId: 'output', kind: 'video', inputNodeIds: [timeline], content: { assetVersionId: version } }],
      }, clock, { ...(overrides.exportOf === false ? {} : { exportOf: { timelineNodeId: timeline, timelineRevision: 1 } }), delegatedExport: { operationId, nodeId, grantId } })
    }, { behavior: 'immediate' })
    return { timeline, version, operationId, run }
  }

  it('creates the output under the inserted operation with its fixed ID, in the grant lane only', () => {
    const before = db.select().from(s.undoEntries).all().length
    const { operationId, version, run } = registerExport()
    const result = run()
    expect(result.idMap).toEqual({ output: OUTPUT })
    expect(node(OUTPUT)).toMatchObject({ kind: 'video', exportOf: { timelineRevision: 1 } })
    expectDelegateRow(operationId)
    const entry = db.select().from(s.undoEntries).where(eq(s.undoEntries.operationId, operationId)).get()!
    expect((entry.inverse as { steps: unknown[] }).steps).toEqual([{ kind: 'presence', nodeId: OUTPUT, deleted: true }])
    // Only bob's timeline create and the lane entry: no person's stack holds the export
    expect(db.select().from(s.undoEntries).all().length).toBe(before + 2)
    expect(alice.undo()).toEqual({ nothing: true })
    expect(local.undo()).toEqual({ nothing: true })
    expect(node(OUTPUT)).toBeDefined()
    expect(db.select().from(s.assetVersions).where(eq(s.assetVersions.id, version)).get()).toBeDefined()
  })

  it('lets an editor revert the export, which removes the output node and keeps the asset', () => {
    const { operationId, version, run } = registerExport()
    run()
    expect(canvas.agentOperations({ limit: 10 }).items).toEqual([expect.objectContaining({ operationId, grantId: GRANT, nodeIds: [OUTPUT], ownerUserId: ALICE, description: 'timeline.export' })])
    alice.revert(operationId)
    expect(node(OUTPUT)).toBeUndefined()
    expect(db.select().from(s.assetVersions).where(eq(s.assetVersions.id, version)).get()).toBeDefined()
    expect(db.select().from(s.undoEntries).where(eq(s.undoEntries.actorUserId, lane())).all()).toEqual([])
    // The revert is alice's own step: her Undo brings the output back, and nothing else
    alice.undo()
    expect(node(OUTPUT)).toBeDefined()
  })

  it('protects the output from every grant, the one that exported it included (cloud.content_protected)', () => {
    registerExport().run()
    const slot = main(OUTPUT)
    const other = seedAsset('astv_other', 'video')
    for (const grantId of [GRANT, OTHER]) {
      for (const op of [
        { op: 'slot.setAsset', slotId: slot.slotId, assetVersionId: other, expectedRevision: slot.revision },
        { op: 'slot.clear', slotId: slot.slotId, expectedRevision: slot.revision },
        { op: 'slot.setText', slotId: slot.slotId, body: 'x', expectedRevision: slot.revision },
      ] as McpCanvasOp[]) {
        expect(() => agent(grantId).edit(op), `${grantId} ${op.op}`).toThrow(reason('forbidden', 'cloud.content_protected'))
      }
    }
    expect(main(OUTPUT)).toMatchObject({ revision: slot.revision, content: slot.content })
    // A person edits it like any node
    alice.apply({ op: 'slot.clear', slotId: slot.slotId, expectedRevision: slot.revision })
    expect(main(OUTPUT).revision).toBe(slot.revision + 1)
  })

  it('fails closed and writes nothing unless it is one exportOf create under an inserted agent operation', () => {
    const cases = [
      registerExport(GRANT, OUTPUT, { operation: 'none' }),
      registerExport(GRANT, OUTPUT, { operation: 'user' }),
      registerExport(GRANT, OUTPUT, { exportOf: false }),
      registerExport(GRANT, OUTPUT, { ops: [humanText('a'), humanText('b', 1000)] }),
      registerExport(GRANT, OUTPUT, { ops: [{ op: 'node.setMeta', nodeId: 'x', title: 't' }] }),
      registerExport('not-a-grant', OUTPUT),
    ]
    for (const { run, operationId } of cases) {
      const before = state()
      expect(run, operationId).toThrow()
      expect(state(), operationId).toBe(before)
      expect(db.select().from(s.operations).where(eq(s.operations.id, operationId)).get(), operationId).toBeUndefined()
    }
    // A taken node ID rolls the whole registration back, the operation included
    const first = registerExport()
    first.run()
    const second = registerExport()
    expect(second.run).toThrow()
    expect(db.select().from(s.operations).where(eq(s.operations.id, second.operationId)).get()).toBeUndefined()
  })
})
