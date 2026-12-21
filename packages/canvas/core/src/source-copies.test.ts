import { beforeEach, describe, expect, it } from 'vitest'
import type { CanvasOp } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'
import { createSourceCopy } from './source-copies'
import { insertOperation, writeSlotRevision } from './write'
import { changeHistory, revertOperation } from './undo'
import type { RoleContext, SpaceRole } from './roles'

const project: SpaceRole = { spaceKind: 'project' }
const user = { kind: 'user' } as const
const agent = { kind: 'agent', sessionId: 'ses_1' } as const
const source = { workId: 'space_work', chapterId: 'node_chapter', revision: 3 }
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
const pin = (role: RoleContext = { ...project, actor: user }) => db.transaction(tx => createSourceCopy(tx, role, { operationId: rid(), source, title: '第一章', format: 'markdown', body: '甲乙丙' }, ++clock))
const body = (nodeId: string) => canvas.get({ nodeIds: [nodeId] }).nodes[0]!.slots[0]!

beforeEach(() => {
  clock = 1_800_000_000_000
  db = openSpaceDb(':memory:')
  db.insert(s.sessions).values({ id: 'ses_1', agentKind: 'codex', title: 's', createdAt: clock }).run()
  canvas = createCanvasService({ db, role: project, now: () => ++clock })
})

describe('source copies (RFC 0059 slice 1B)', () => {
  it('writes the text and provenance once, in the node.created view', () => {
    const copy = pin()
    const [node] = canvas.get({ nodeIds: [copy.nodeId] }).nodes
    expect(node).toMatchObject({ kind: 'text', purpose: 'artifact', format: 'markdown', title: '第一章', source })
    expect(node!.slots[0]).toMatchObject({ revision: 1, content: { type: 'text', body: '甲乙丙' } })
    // Pinning is not a user undo batch: there is nothing to undo
    expect(db.select().from(s.undoEntries).all()).toEqual([])
    expect(reason(() => db.transaction(tx => createSourceCopy(tx, { spaceKind: 'work', actor: user }, { operationId: rid(), source, title: null, format: 'plain', body: 'x' }, ++clock)))).toBe('writing.work_unsupported')
  })

  it('refuses every write of the text (G5), from any actor and any route', () => {
    const copy = pin()
    for (const actor of [user, agent]) {
      expect(reason(() => apply(actor, { op: 'slot.setText', slotId: copy.slotId, expectedRevision: 1, body: 'x' }))).toBe('writing.source_copy_immutable')
    }
    // The primitive below every service refuses too
    expect(reason(() => db.transaction(tx => {
      const operationId = rid()
      insertOperation(tx, { id: operationId, actor: user }, ++clock)
      writeSlotRevision(tx, project, copy.slotId, 1, { text: 'x' }, operationId, ++clock)
    }))).toBe('writing.source_copy_immutable')
    // How the text reads and what it is stay as pinned; its title and place are the author's
    expect(reason(() => apply(user, { op: 'node.setMeta', nodeId: copy.nodeId, format: 'plain' }))).toBe('writing.source_copy_immutable')
    expect(reason(() => apply(user, { op: 'node.setMeta', nodeId: copy.nodeId, purpose: 'working' }))).toBe('writing.source_copy_immutable')
    apply(user, { op: 'node.setMeta', nodeId: copy.nodeId, title: '改名' }, { op: 'node.layout', nodeId: copy.nodeId, x: 900, y: 900 })
    expect(canvas.get({ nodeIds: [copy.nodeId] }).nodes[0]).toMatchObject({ title: '改名', x: 900, source })
    expect(body(copy.nodeId)).toMatchObject({ revision: 1, content: { body: '甲乙丙' } })
  })

  it('refuses the first revision too, so an imported copy with an empty slot can never be filled in', () => {
    // An empty text slot under provenance, as a hostile package could carry
    const created = apply(user, { op: 'node.create', tempId: 'e', kind: 'text', content: { text: '' } })
    const nodeId = created.idMap.e!
    db.insert(s.nodes).values({ ...db.select().from(s.nodes).where(eq(s.nodes.id, nodeId)).get()!, id: 'node_empty', ...{ sourceWorkId: source.workId, sourceChapterId: source.chapterId, sourceRevision: 1 } }).run()
    db.insert(s.slots).values({ id: 'slot_empty', nodeId: 'node_empty', slotKey: 'main', contentType: 'text', currentRevision: 0 }).run()
    expect(reason(() => db.transaction(tx => {
      const operationId = rid()
      insertOperation(tx, { id: operationId, actor: user }, ++clock)
      writeSlotRevision(tx, project, 'slot_empty', 0, { text: 'x' }, operationId, ++clock)
    }))).toBe('writing.source_copy_immutable')
    for (const actor of [user, agent]) {
      expect(reason(() => apply(actor, { op: 'slot.setText', slotId: 'slot_empty', expectedRevision: 0, body: 'x' }))).toBe('writing.source_copy_immutable')
    }
    expect(db.select().from(s.slotRevisions).where(eq(s.slotRevisions.slotId, 'slot_empty')).all()).toEqual([])
  })

  it('keeps provenance out of every op: the schema has no field for it', () => {
    const copy = pin()
    const sneaky = { op: 'node.setMeta', nodeId: copy.nodeId, title: 't', source: { workId: 'other', chapterId: 'c', revision: 9 }, sourceWorkId: 'other' } as unknown as CanvasOp
    apply(user, sneaky)
    expect(canvas.get({ nodeIds: [copy.nodeId] }).nodes[0]!.source).toEqual(source)
  })

  it('refuses undo, redo and revert steps that would write a copy, and allows delete and restore', () => {
    // A node that has history before it carries provenance, as a rebuilt package could
    const created = apply(user, { op: 'node.create', tempId: 'd', kind: 'text', content: { text: 'one' } })
    const nodeId = created.idMap.d!
    const slotId = body(nodeId).slotId
    const edit = apply(user, { op: 'slot.setText', slotId, expectedRevision: 1, body: 'two' })
    db.update(s.nodes).set({ sourceWorkId: source.workId, sourceChapterId: source.chapterId, sourceRevision: 2 }).where(eq(s.nodes.id, nodeId)).run()
    expect(reason(() => canvas.undo({ requestId: rid() }))).toBe('writing.source_copy_immutable')
    // Revert reads a delegated Agent's lane (C019); file the same edit there to exercise that route
    db.update(s.undoEntries).set({ actorUserId: 'mcp:grant_1' }).where(eq(s.undoEntries.operationId, edit.operationId)).run()
    expect(reason(() => db.transaction(tx => revertOperation(tx, project, { requestId: rid(), operationId: edit.operationId }, ++clock)))).toBe('writing.source_copy_immutable')
    db.update(s.undoEntries).set({ actorUserId: null }).where(eq(s.undoEntries.operationId, edit.operationId)).run()
    expect(body(nodeId)).toMatchObject({ revision: 2, content: { body: 'two' } })

    // Redo of a text write is refused the same way: undo it first while the node is ordinary
    db.update(s.nodes).set({ sourceWorkId: null, sourceChapterId: null, sourceRevision: null }).where(eq(s.nodes.id, nodeId)).run()
    canvas.undo({ requestId: rid() })
    db.update(s.nodes).set({ sourceWorkId: source.workId, sourceChapterId: source.chapterId, sourceRevision: 1 }).where(eq(s.nodes.id, nodeId)).run()
    expect(reason(() => db.transaction(tx => changeHistory(tx, project, 'redo', rid(), ++clock)))).toBe('writing.source_copy_immutable')

    // Deleting a copy and undoing that deletion never write its text
    const copy = pin()
    apply(user, { op: 'node.delete', nodeId: copy.nodeId })
    expect(canvas.get({ nodeIds: [copy.nodeId] }).nodes).toEqual([])
    canvas.undo({ requestId: rid() })
    expect(canvas.get({ nodeIds: [copy.nodeId] }).nodes[0]).toMatchObject({ source, slots: [{ revision: 1, content: { body: '甲乙丙' } }] })
  })
})
