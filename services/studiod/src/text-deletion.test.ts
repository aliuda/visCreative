import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createCanvasService, type CanvasService } from '@vis/canvas-core'
import type { CanvasOp } from '@vis/protocol'
import { openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createTextDeletionService, refreshTextDeletionApprovals } from './text-deletion'

it('expires deletion approvals without deleting text and never treats session grants or auto mode as authorization', () => {
  const db = openSpaceDb(':memory:')
  let at = 1000
  const deletion = createTextDeletionService(db, { spaceKind: 'project' }, () => at)
  try {
    db.insert(s.sessions).values({ id: 'session', title: 'Writer', agentKind: 'codex', approvalMode: 'auto', createdAt: 1 }).run()
    db.insert(s.messages).values({ id: 'message', sessionId: 'session', text: 'Request', deliveryState: 'delivered', createdAt: 1 }).run()
    db.insert(s.turns).values({ id: 'turn', sessionId: 'session', messageId: 'message', status: 'running' }).run()
    const canvas = createCanvasService({ db, role: { spaceKind: 'project' }, onChanged: tx => refreshTextDeletionApprovals(tx, at) })
    const nodeId = canvas.apply({ kind: 'user' }, { requestId: 'seed', ops: [{ op: 'node.create', tempId: 'book', kind: 'text', content: { text: 'Author prose' } }] }).idMap.book!
    const requested = deletion.request({ requestId: 'request', nodeId, expectedRevision: 1 }, 'session', 'turn')
    expect(requested.status).toBe('pending')
    expect(canvas.get({}).nodes).toHaveLength(1)
    expect(() => deletion.respond({ requestId: 'session-grant', approvalId: requested.approvalId, decision: 'allow_session' })).toThrowError(expect.objectContaining({ details: { reason: 'writing.delete_once_only', params: {} } }))
    at += 10 * 60_000
    deletion.expire()
    expect(deletion.respond({ requestId: 'expired', approvalId: requested.approvalId, decision: 'allow_once' })).toEqual({ status: 'expired' })
    expect(canvas.get({}).nodes[0]!.slots[0]!.content).toEqual({ type: 'text', body: 'Author prose' })
  } finally { deletion.close(); db.$client.close() }
})

describe('a deletion card stands for the node exactly as it was', () => {
  // One fixed millisecond for everything, and no onChanged: the check on approval has to notice by itself
  const now = () => 1000
  let db: SpaceDb
  let canvas: CanvasService
  let deletion: ReturnType<typeof createTextDeletionService>
  let request = 0
  const user = { kind: 'user' } as const
  const apply = (...ops: CanvasOp[]) => canvas.apply(user, { requestId: `edit-${++request}`, ops }).idMap
  const undo = () => canvas.undo({ requestId: `undo-${++request}` })
  const node = (nodeId: string) => canvas.get({ nodeIds: [nodeId] }).nodes[0]
  /** Asks for deletion and returns the author's Allow. */
  const card = (nodeId: string) => {
    const { approvalId } = deletion.request({ requestId: `card-${++request}`, nodeId, expectedRevision: node(nodeId)!.slots.find(slot => slot.slotKey === 'main')!.revision }, 'session', 'turn')
    return () => deletion.respond({ requestId: `answer-${++request}`, approvalId, decision: 'allow_once' })!.status
  }

  beforeEach(() => {
    db = openSpaceDb(':memory:')
    deletion = createTextDeletionService(db, { spaceKind: 'project' }, now)
    canvas = createCanvasService({ db, role: { spaceKind: 'project' }, now })
    db.insert(s.sessions).values({ id: 'session', title: 'Writer', agentKind: 'codex', createdAt: 1 }).run()
    db.insert(s.messages).values({ id: 'message', sessionId: 'session', text: 'Request', deliveryState: 'delivered', createdAt: 1 }).run()
    db.insert(s.turns).values({ id: 'turn', sessionId: 'session', messageId: 'message', status: 'running' }).run()
  })
  afterEach(() => { deletion.close(); db.$client.close() })

  describe.each(['image', 'text'] as const)('%s', kind => {
    let nodeId: string
    let reference: string
    beforeEach(() => {
      const ids = apply({ op: 'node.create', tempId: 'reference', kind: 'text', x: 2000, y: 0, content: { text: 'Notes' } },
        { op: 'node.create', tempId: 'target', kind, x: 0, y: 0, w: 300, h: 200, inputNodeIds: ['reference'], ...(kind === 'text' ? { content: { text: 'Dawn.' } } : {}) })
      nodeId = ids.target!
      reference = ids.reference!
    })
    const frame = (): CanvasOp => ({ op: 'frame.create', tempId: 'frame', title: 'Harbour', x: -50, y: -50, w: 400, h: 300 })

    it.each([
      ['put in a frame', () => {}, () => apply(frame())],
      ['taken out of a frame', () => { apply(frame()) }, () => apply({ op: 'node.delete', nodeId: node(nodeId)!.frameId! })],
      ['connected to an input that was then deleted', () => {}, () => apply({ op: 'node.delete', nodeId: reference })],
      ['connected to an input that was then restored', () => { apply({ op: 'node.delete', nodeId: reference }) }, undo],
      ['given other settings', () => {}, () => apply({ op: 'node.setGeneration', nodeId, generation: { provider: 'mock' } })],
      ['renamed', () => {}, () => apply({ op: 'node.setMeta', nodeId, title: 'Final' })],
    ])('expires once the node was %s', (_change, before, change) => {
      before()
      const allow = card(nodeId)
      const seen = node(nodeId)
      change()
      expect(node(nodeId)).not.toEqual(seen)
      expect(allow()).toBe('expired')
      expect(node(nodeId)).toBeDefined()
    })

    it('stays good through work elsewhere, such as editing the input, another node or reading', () => {
      const allow = card(nodeId)
      const other = apply({ op: 'node.create', tempId: 'other', kind: 'image', x: 0, y: 900 }).other!
      apply({ op: 'node.layout', nodeId: other, x: 40 }, { op: 'node.setInputs', nodeId: other, inputNodeIds: [nodeId] }, { op: 'node.setMeta', nodeId: reference, title: 'Notes' },
        { op: 'slot.setText', slotId: node(reference)!.slots[0]!.slotId, expectedRevision: 1, body: 'More notes' }, { ...frame(), y: 850 } as CanvasOp)
      canvas.history({ slotId: node(nodeId)!.slots[0]!.slotId, limit: 50 })
      deletion.expire()
      expect(allow()).toBe('approved')
      expect(node(nodeId)).toBeUndefined()
    })
  })

  it('notices a new prompt on an image', () => {
    const nodeId = apply({ op: 'node.create', tempId: 'image', kind: 'image' }).image!
    const allow = card(nodeId)
    apply({ op: 'node.setPrompt', nodeId, expectedRevision: 0, body: 'A harbour at dawn' })
    expect(allow()).toBe('expired')
  })
})
