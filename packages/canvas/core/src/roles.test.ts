import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasOp } from '@vis/protocol'
import { eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'
import { createChapter, deleteChapter, moveChapter, promoteChapter, publishChapter, readWorkDocs, updateChapter, chapterOrder } from './chapters'
import { deliverOutput, releasePlaceholders, reservePlaceholder } from './delivery'
import { createNodeWithSlot, insertOperation, writeSlotRevision } from './write'
import { changeHistory } from './undo'
import type { SpaceRole } from './roles'

const work: SpaceRole = { spaceKind: 'work' }
const user = { kind: 'user' } as const
const agent = { kind: 'agent', sessionId: 'ses_1' } as const
let db: SpaceDb
let canvas: CanvasService
let clock: number
let seq = 0
const rid = () => `req_${++seq}`

const reason = (fn: () => unknown) => {
  try { fn() } catch (error) { return (error as { details?: { reason?: string } }).details?.reason }
  throw new Error('expected a refusal')
}
const apply = (actor: typeof user | typeof agent, ...ops: CanvasOp[]) => canvas.apply(actor, { requestId: rid(), ops })
const createDoc = (actor: typeof user | typeof agent = user, body = 'draft') => {
  const result = apply(actor, { op: 'node.create', tempId: 'd', kind: 'text', content: { text: body } })
  const nodeId = result.idMap.d!
  return { nodeId, slotId: canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!.slotId }
}
/** Chapter services run under a user operation the caller inserts, as the studiod handlers do. */
const asUser = <T>(fn: (tx: Parameters<Parameters<SpaceDb['transaction']>[0]>[0], operationId: string) => T): T => db.transaction(tx => {
  const operationId = rid()
  insertOperation(tx, { id: operationId, actor: user }, ++clock)
  return fn(tx, operationId)
})

beforeEach(() => {
  clock = 1_800_000_000_000
  db = openSpaceDb(':memory:')
  db.insert(s.sessions).values({ id: 'ses_1', agentKind: 'codex', title: 's', createdAt: clock }).run()
  canvas = createCanvasService({ db, role: work, now: () => ++clock })
})
afterEach(() => db.$client.close())

describe('role guards in a work', () => {
  it('G1: allows text create, write, setMeta and delete, and refuses everything else for every actor', () => {
    const doc = createDoc()
    apply(user, { op: 'slot.setText', slotId: doc.slotId, body: 'next', expectedRevision: 1 })
    apply(user, { op: 'node.setMeta', nodeId: doc.nodeId, title: 'Notes', category: 'plan', format: 'markdown' })
    for (const actor of [user, agent]) {
      for (const op of [
        { op: 'node.create', tempId: 'i', kind: 'image' },
        { op: 'node.create', tempId: 't', kind: 'text', prompt: 'x' },
        { op: 'node.create', tempId: 't', kind: 'text', inputNodeIds: [doc.nodeId] },
        { op: 'node.layout', nodeId: doc.nodeId, x: 1, y: 1 },
        { op: 'frame.create', tempId: 'f', title: 'Frame', x: 0, y: 0, w: 400, h: 300 },
        { op: 'slot.clear', slotId: doc.slotId, expectedRevision: 2 },
        { op: 'node.setInputs', nodeId: doc.nodeId, inputNodeIds: [] },
      ] as CanvasOp[]) expect(reason(() => apply(actor, op)), `${actor.kind} ${op.op}`).toBe('writing.work_text_only')
    }
    apply(agent, { op: 'node.delete', nodeId: doc.nodeId })
    expect(readWorkDocs(db)).toEqual([])
  })

  it('G2: a new document is always a working document, and purpose cannot be set', () => {
    const { idMap } = apply(user, { op: 'node.create', tempId: 'a', kind: 'text', purpose: 'artifact' })
    expect(canvas.get({ nodeIds: [idMap.a!] }).nodes[0]!.purpose).toBe('working')
    expect(reason(() => apply(user, { op: 'node.setMeta', nodeId: idMap.a!, purpose: 'artifact' }))).toBe('writing.work_purpose_derived')
  })

  it('G3: protects a chapter from Agent writes from the commit of Make chapter, even when the Agent wrote it last', () => {
    const doc = createDoc(agent)
    apply(agent, { op: 'slot.setText', slotId: doc.slotId, body: 'agent draft', expectedRevision: 1 })
    asUser((tx, operationId) => promoteChapter(tx, work, { nodeId: doc.nodeId, beforeNodeId: null }, operationId, clock))
    expect(reason(() => apply(agent, { op: 'slot.setText', slotId: doc.slotId, body: 'over', expectedRevision: 2 }))).toBe('writing.chapter_proposal_only')
    expect(reason(() => apply(agent, { op: 'node.setMeta', nodeId: doc.nodeId, title: 'x' }))).toBe('writing.chapter_proposal_only')
    expect(reason(() => apply(agent, { op: 'node.delete', nodeId: doc.nodeId }))).toBe('writing.chapter_proposal_only')
    // The author still writes and renames it
    apply(user, { op: 'slot.setText', slotId: doc.slotId, body: 'author', expectedRevision: 2 })
    apply(user, { op: 'node.setMeta', nodeId: doc.nodeId, title: 'One' })
  })

  it('G4: a chapter is deleted from the chapter list only', () => {
    const chapter = asUser((tx, operationId) => createChapter(tx, work, { title: 'One', beforeNodeId: null }, operationId, clock))
    expect(reason(() => apply(user, { op: 'node.delete', nodeId: chapter.nodeId }))).toBe('writing.chapter_use_delete')
  })

  it('refuses at each primitive below canvas.apply, not only in apply', () => {
    const chapter = asUser((tx, operationId) => createChapter(tx, work, { title: 'One', beforeNodeId: null }, operationId, clock))
    db.transaction(tx => {
      insertOperation(tx, { id: 'agent-op', actor: agent }, clock)
      expect(reason(() => writeSlotRevision(tx, work, chapter.slotId, 1, { text: 'x' }, 'agent-op', clock))).toBe('writing.chapter_proposal_only')
      insertOperation(tx, { id: 'user-op', actor: user }, clock)
      expect(reason(() => createNodeWithSlot(tx, work, { kind: 'image', x: 0, y: 0, w: 1, h: 1 }, 'user-op', clock))).toBe('writing.work_text_only')
      expect(reason(() => writeSlotRevision(tx, work, chapter.slotId, 1, { clear: true }, 'user-op', clock))).toBe('writing.work_text_only')
      expect(reason(() => deliverOutput(tx, work, { bindingId: 'b', assetVersionId: 'v' }, clock))).toBe('writing.work_text_only')
      expect(reason(() => reservePlaceholder(tx, work, { bindingId: 'b' }, clock))).toBe('writing.work_text_only')
      expect(reason(() => releasePlaceholders(tx, work, { jobId: 'j' }, clock))).toBe('writing.work_text_only')
    })
  })

  it('takes a chapter out of the order when undo removes its node', () => {
    const doc = createDoc()
    const other = asUser((tx, operationId) => createChapter(tx, work, { title: 'Two', beforeNodeId: null }, operationId, clock))
    asUser((tx, operationId) => promoteChapter(tx, work, { nodeId: doc.nodeId, beforeNodeId: null }, operationId, clock))
    expect(db.transaction(tx => chapterOrder(tx))).toEqual([other.nodeId, doc.nodeId])
    // Undo of the document's creation; projects reach this through canvas.undo, which works do not admit
    db.transaction(tx => changeHistory(tx, work, 'undo', 'undo-1', ++clock))
    expect(db.transaction(tx => chapterOrder(tx))).toEqual([other.nodeId])
    expect(db.select().from(s.chapters).all()).toMatchObject([{ nodeId: other.nodeId, position: 0 }])
  })
})

describe('working documents', () => {
  // Enough documents that random order cannot pass by luck, all in one frozen millisecond
  const titles = Array.from({ length: 30 }, (_, i) => `Note ${i}`)
  const create = (title: string, i: number): CanvasOp => ({ op: 'node.create', tempId: `d${i}`, kind: 'text', title, content: { text: title } })
  afterEach(() => { vi.restoreAllMocks() })

  it.each([
    ['one batch', () => { apply(agent, ...titles.map(create)) }],
    ['separate calls', () => { titles.forEach((title, i) => apply(agent, create(title, i))) }],
  ])('lists documents made in the same millisecond in creation order: %s', (_, write) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000)
    write()
    expect(readWorkDocs(db).map(doc => doc.title)).toEqual(titles)
  })
})

describe('chapters', () => {
  it('creates, moves, updates, publishes and deletes with dense positions and the right events', () => {
    const [a, b, c] = ['A', 'B', 'C'].map(title => asUser((tx, operationId) => createChapter(tx, work, { title, beforeNodeId: null }, operationId, clock)))
    const order = () => db.transaction(tx => chapterOrder(tx))
    expect(order()).toEqual([a!.nodeId, b!.nodeId, c!.nodeId])
    const before = readEventsAfter(db, 0).at(-1)!.seq
    asUser((tx, operationId) => moveChapter(tx, work, { nodeId: c!.nodeId, beforeNodeId: a!.nodeId }, operationId, clock))
    expect(order()).toEqual([c!.nodeId, a!.nodeId, b!.nodeId])
    const moved = readEventsAfter(db, before)
    expect(moved.map(event => event.type)).toEqual(['chapter.updated', 'chapter.updated', 'chapter.updated'])
    // A stale beforeNodeId (no longer a chapter) places last
    asUser((tx, operationId) => moveChapter(tx, work, { nodeId: c!.nodeId, beforeNodeId: 'node_gone' }, operationId, clock))
    expect(order()).toEqual([a!.nodeId, b!.nodeId, c!.nodeId])

    const long = '长'.repeat(150)
    asUser((tx, operationId) => updateChapter(tx, work, { nodeId: a!.nodeId, expectedRevision: 1, title: long, status: 'revising', targetWords: 3000 }, operationId, clock))
    expect(reason(() => asUser((tx, operationId) => updateChapter(tx, work, { nodeId: a!.nodeId, expectedRevision: 1, status: 'final' }, operationId, clock)))).toBe('writing.chapter_revision_conflict')
    apply(user, { op: 'slot.setText', slotId: a!.slotId, body: 'text', expectedRevision: 1 })
    expect(reason(() => asUser((tx, operationId) => publishChapter(tx, work, { nodeId: a!.nodeId, expectedRevision: 2, marker: { revision: 3, title: long } }, operationId, clock)))).toBe('writing.publish_revision_invalid')
    asUser((tx, operationId) => publishChapter(tx, work, { nodeId: a!.nodeId, expectedRevision: 2, marker: { revision: 2, title: long } }, operationId, clock))
    const docA = readWorkDocs(db).find(doc => doc.nodeId === a!.nodeId)!
    expect(docA).toMatchObject({ title: long, revision: 2, words: 1, units: 4, chapter: { position: 0, status: 'revising', targetWords: 3000, revision: 3, published: { revision: 2, title: long } } })

    asUser((tx, operationId) => deleteChapter(tx, work, { nodeId: a!.nodeId }, operationId, clock))
    expect(order()).toEqual([b!.nodeId, c!.nodeId])
    expect(db.select().from(s.nodes).where(eq(s.nodes.id, a!.nodeId)).get()!.deletedAt).not.toBeNull()
    const listed = readWorkDocs(db).map(doc => ({ nodeId: doc.nodeId, position: doc.chapter!.position }))
    expect(listed.sort((x, y) => x.position - y.position)).toEqual([{ nodeId: b!.nodeId, position: 0 }, { nodeId: c!.nodeId, position: 1 }])
    expect(reason(() => asUser((tx, operationId) => promoteChapter(tx, work, { nodeId: b!.nodeId, beforeNodeId: null }, operationId, clock)))).toBe('writing.already_chapter')
  })

  it('refuses chapter services outside a work', () => {
    expect(reason(() => asUser((tx, operationId) => createChapter(tx, { spaceKind: 'project' }, { title: 'A', beforeNodeId: null }, operationId, clock)))).toBe('writing.space_kind_refused')
  })
})
