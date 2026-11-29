import { VisError } from '@vis/domain'
import type { FrameView, MethodResult, NodeGeneration } from '@vis/protocol'
import { and, appendEvent, asc, desc, eq, inArray, isNull, or, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { appendNodeUpdates, readNodes } from './views'
import { detachFrame, writeFrameMembershipBatch, writeFramePositions, type FrameMembership, type FramePosition } from './frames'
import { hostUserId, insertOperation, writeSlotRevision, type SlotContentWrite } from './write'
import { restoreScriptCast } from './script-entities'
import { writeLayoutBatch, type LayoutStep } from './layouts'

type MembershipState = Pick<typeof s.nodes.$inferSelect, 'frameId' | 'x' | 'y' | 'w' | 'h'>
export type UndoStep =
  | { kind: 'presence'; nodeId: string; deleted: boolean }
  | LayoutStep
  | { kind: 'inputs'; nodeId: string; inputs: string[] }
  | { kind: 'meta'; nodeId: string; meta: Partial<Pick<typeof s.nodes.$inferSelect, 'title' | 'category' | 'purpose' | 'format' | 'shot'>> }
  | { kind: 'generation'; nodeId: string; generation: NodeGeneration | null }
  | { kind: 'frame'; nodeId: string; frame: Partial<Pick<FrameView, 'title' | 'color'>> }
  | { kind: 'frameId'; nodeId: string; frameId: string | null }
  | { kind: 'frameMove'; nodeId: string; positions: FramePosition[] }
  | { kind: 'slot'; nodeId: string; slotId: string; revision: number; content: SlotContentWrite }
/**
 * fields: values of the node fields the entry would restore, recorded only for entries owned by a host user.
 * With per-user stacks another user's later edit no longer sits above this entry, so undo must refuse instead of overwriting it.
 */
type History = { steps: UndoStep[]; nodes: Record<string, boolean>; slots: Record<string, number>; memberships?: Record<string, MembershipState>; fields?: Record<string, Record<string, unknown>> }

/** SQLite equality never matches null; the local single-author stack is the null user. */
function sameUser(userId: string | null) {
  return userId === null ? isNull(s.undoEntries.actorUserId) : eq(s.undoEntries.actorUserId, userId)
}

/** Everything on a node besides its slots; creating or deleting it again must not drop another user's edit to any of these. */
const NODE_FIELDS = ['x', 'y', 'w', 'h', 'z', 'frameId', 'title', 'category', 'purpose', 'format', 'shot', 'generation', 'inputs']
const FRAME_FIELDS = ['frame.title', 'frame.color', 'members']

function guardedFields(step: UndoStep, node: typeof s.nodes.$inferSelect): string[] {
  switch (step.kind) {
    // A frame's members count too: undoing its creation would detach nodes another user placed in it.
    case 'presence': return node.kind === 'frame' ? [...NODE_FIELDS, ...FRAME_FIELDS] : NODE_FIELDS
    // Moving a node back must not pull it out of a frame another user moved over it.
    case 'layout': return ['x', 'y', 'w', 'h', 'z', 'frameId']
    case 'meta': return Object.keys(step.meta)
    case 'frame': return Object.keys(step.frame).map(key => `frame.${key}`)
    case 'generation': return ['generation']
    case 'inputs': return ['inputs']
    default: return []
  }
}

function fieldValue(tx: SpaceTx, node: typeof s.nodes.$inferSelect, field: string): unknown {
  if (field === 'inputs') return previousInputs(tx, node.id)
  if (field === 'members') return tx.select({ id: s.nodes.id }).from(s.nodes).where(and(eq(s.nodes.frameId, node.id), isNull(s.nodes.deletedAt))).all().map(row => row.id).sort()
  if (field.startsWith('frame.')) return node.frame?.[field.slice('frame.'.length) as 'title' | 'color'] ?? null
  return node[field as keyof typeof node] ?? null
}

export function previousSlot(tx: SpaceTx, slotId: string): Extract<UndoStep, { kind: 'slot' }> {
  const slot = tx.select().from(s.slots).where(eq(s.slots.id, slotId)).get()!
  const row = tx.select().from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, slotId), eq(s.slotRevisions.revision, slot.currentRevision))).get()
  return { kind: 'slot', nodeId: slot.nodeId, slotId, revision: slot.currentRevision,
    content: row?.scriptDoc ? { script: row.scriptDoc } : row?.timelineDoc ? { timeline: row.timelineDoc } : row?.previzDoc ? { previz: row.previzDoc } : row?.sceneDoc ? { scene: row.sceneDoc } : row?.assetVersionId ? { assetVersionId: row.assetVersionId } : row?.textBody != null ? { text: row.textBody } : { clear: true } }
}

export function previousInputs(tx: SpaceTx, nodeId: string): string[] {
  return tx.select().from(s.nodeInputs).where(eq(s.nodeInputs.nodeId, nodeId)).orderBy(s.nodeInputs.ordinal).all().map(r => r.inputNodeId)
}

function historyOf(tx: SpaceTx, steps: UndoStep[], guardFields: boolean): History {
  const fields: NonNullable<History['fields']> = {}
  const nodeIds = new Set<string>()
  const membershipIds = new Set<string>()
  const slotIds = new Set<string>()
  const presenceIds = new Set<string>()
  for (const step of steps) {
    nodeIds.add(step.nodeId)
    if (step.kind === 'slot') slotIds.add(step.slotId)
    if (step.kind === 'presence') presenceIds.add(step.nodeId)
    if (step.kind === 'frameId' || step.kind === 'frameMove') {
      for (const nodeId of step.kind === 'frameMove' ? step.positions.map(position => position.nodeId) : [step.nodeId]) {
        nodeIds.add(nodeId)
        membershipIds.add(nodeId)
      }
    }
  }
  const rows = readHistoryNodes(tx, [...nodeIds])
  const nodes = Object.fromEntries([...nodeIds].map(nodeId => [nodeId, rows.get(nodeId)!.deletedAt !== null]))
  const memberships = Object.fromEntries([...membershipIds].map(nodeId => {
    const { frameId, x, y, w, h } = rows.get(nodeId)!
    return [nodeId, { frameId, x, y, w, h }]
  }))
  const slots = slotIds.size || presenceIds.size ? Object.fromEntries(tx.select({ id: s.slots.id, revision: s.slots.currentRevision }).from(s.slots)
    .where(or(slotIds.size ? inArray(s.slots.id, [...slotIds]) : undefined, presenceIds.size ? inArray(s.slots.nodeId, [...presenceIds]) : undefined))
    .all().map(slot => [slot.id, slot.revision])) : {}
  if (guardFields) {
    for (const step of steps) {
      const node = rows.get(step.nodeId)!
      for (const field of guardedFields(step, node)) (fields[step.nodeId] ??= {})[field] = fieldValue(tx, node, field)
    }
  }
  return { steps, nodes, slots, memberships, ...(guardFields ? { fields } : {}) }
}

function readHistoryNodes(tx: SpaceTx, nodeIds: string[]) {
  if (!nodeIds.length) return new Map<string, typeof s.nodes.$inferSelect>()
  // Field guards need kind, z, metadata and frame values as well as membership geometry.
  const nodes = new Map<string, typeof s.nodes.$inferSelect>()
  for (let offset = 0; offset < nodeIds.length; offset += 500) {
    const rows = tx.select().from(s.nodes).where(inArray(s.nodes.id, nodeIds.slice(offset, offset + 500))).all()
    for (const node of rows) nodes.set(node.id, node)
  }
  return nodes
}

/** The entry belongs to the operation's user; a new write clears only that user's redo entries. */
export function recordUndo(tx: SpaceTx, operationId: string, steps: UndoStep[], now: number): void {
  const userId = tx.select({ userId: s.operations.actorUserId }).from(s.operations).where(eq(s.operations.id, operationId)).get()?.userId ?? null
  tx.delete(s.undoEntries).where(and(eq(s.undoEntries.state, 'undone'), sameUser(userId))).run()
  tx.insert(s.undoEntries).values({ id: operationId, operationId, state: 'done', actorUserId: userId, inverse: historyOf(tx, steps.reverse(), userId !== null), createdAt: now }).run()
}

/** userId is the calling host user, never a request parameter; null is the local single-author stack. */
export function changeHistory(tx: SpaceTx, direction: 'undo' | 'redo', operationId: string, now: number, caller: string | null = null): MethodResult<'canvas.undo'> {
  const userId = hostUserId(caller ?? undefined)
  const entry = tx.select().from(s.undoEntries).where(and(eq(s.undoEntries.state, direction === 'undo' ? 'done' : 'undone'), sameUser(userId)))
    .orderBy(direction === 'undo' ? desc(s.undoEntries.seq) : asc(s.undoEntries.seq)).get()
  if (!entry) return { nothing: true }
  const history = entry.inverse as History
  const conflict = (): never => { throw VisError.of('revision_conflict', 'canvas.history_conflict', {}, 'Content has been changed by someone else; cannot undo or redo') }
  const rows = readHistoryNodes(tx, [...new Set([...Object.keys(history.nodes), ...Object.keys(history.memberships ?? {}), ...Object.keys(history.fields ?? {})])])
  for (const [nodeId, deleted] of Object.entries(history.nodes)) {
    const node = rows.get(nodeId)
    if (!node || (node.deletedAt !== null) !== deleted) conflict()
  }
  const slotIds = Object.keys(history.slots)
  if (slotIds.length) {
    const slots = tx.select({ id: s.slots.id, revision: s.slots.currentRevision }).from(s.slots).where(inArray(s.slots.id, slotIds)).all()
    if (slots.length !== slotIds.length || slots.some(slot => slot.revision !== history.slots[slot.id])) conflict()
  }
  for (const [nodeId, expected] of Object.entries(history.memberships ?? {})) {
    const node = rows.get(nodeId) ?? conflict()
    if (node.frameId !== expected.frameId || node.x !== expected.x || node.y !== expected.y || node.w !== expected.w || node.h !== expected.h) conflict()
  }
  for (const [nodeId, expected] of Object.entries(history.fields ?? {})) {
    const node = rows.get(nodeId) ?? conflict()
    for (const [field, value] of Object.entries(expected)) {
      if (JSON.stringify(fieldValue(tx, node, field)) !== JSON.stringify(value)) conflict()
    }
  }
  const original = tx.select().from(s.operations).where(eq(s.operations.id, entry.operationId)).get()!
  const description = `${direction === 'undo' ? '撤销' : '重做'}：${original.description ?? '画布操作'}`
  insertOperation(tx, { id: operationId, actor: { kind: 'user', ...(userId !== null ? { userId } : {}) }, description }, now)
  const opposite: UndoStep[] = []
  const restored: { slotId: string; from: number; to: number }[] = []
  for (let index = 0; index < history.steps.length; index++) {
    const step = history.steps[index]!
    if (step.kind === 'layout') {
      const layouts = [step]
      for (let next = history.steps[index + 1]; next?.kind === 'layout'; next = history.steps[index + 1]) {
        layouts.push(next)
        index++
      }
      opposite.push(...writeLayoutBatch(tx, layouts, operationId, now, conflict))
      continue
    }
    if (step.kind === 'frameId') {
      const memberships = [step]
      for (let next = history.steps[index + 1]; next?.kind === 'frameId'; next = history.steps[index + 1]) {
        memberships.push(next)
        index++
      }
      const nodes = readHistoryNodes(tx, [...new Set(memberships.map(member => member.nodeId))])
      const changes = new Map<string, FrameMembership>()
      for (const { nodeId, frameId } of memberships) {
        const node = nodes.get(nodeId) ?? conflict()
        opposite.push({ kind: 'frameId', nodeId, frameId: node.frameId })
        node.frameId = frameId
        changes.set(nodeId, { nodeId, frameId })
      }
      writeFrameMembershipBatch(tx, [...changes.values()])
      appendNodeUpdates(tx, [...changes.keys()], operationId, now)
      continue
    }
    const node = tx.select().from(s.nodes).where(eq(s.nodes.id, step.nodeId)).get()!
    switch (step.kind) {
      case 'presence': {
        opposite.push({ kind: 'presence', nodeId: node.id, deleted: node.deletedAt !== null })
        if (step.deleted && node.kind === 'frame') {
          const detached = detachFrame(tx, node.id, operationId, now, true)
          opposite.push(...detached.map(member => ({ kind: 'frameId' as const, ...member })))
        }
        tx.update(s.nodes).set({ deletedAt: step.deleted ? now : null }).where(eq(s.nodes.id, node.id)).run()
        tx.update(s.slots).set({ deletedAt: step.deleted ? now : null }).where(eq(s.slots.nodeId, node.id)).run()
        appendEvent(tx, { type: step.deleted ? 'node.deleted' : 'node.created', entityType: 'node', entityId: node.id,
          payload: step.deleted ? { nodeId: node.id } : readNodes(tx, [node.id])[0], operationId }, now)
        if (!step.deleted) {
          const dependentIds = tx.select({ id: s.nodeInputs.nodeId }).from(s.nodeInputs).where(eq(s.nodeInputs.inputNodeId, node.id)).all().map(row => row.id)
          for (const dependent of readNodes(tx, dependentIds)) {
            appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: dependent.nodeId, payload: dependent, operationId }, now)
          }
        }
        break
      }
      case 'frameMove': {
        opposite.push({ kind: 'frameMove', nodeId: step.nodeId, positions: writeFramePositions(tx, step.positions, operationId, now) })
        break
      }
      case 'slot': {
        const previous = previousSlot(tx, step.slotId)
        opposite.push(previous)
        const content = 'script' in step.content ? { script: restoreScriptCast(tx, step.content.script, step.slotId, now) } : step.content
        const revision = writeSlotRevision(tx, step.slotId, previous.revision, content, operationId, now)
        restored.push({ slotId: step.slotId, from: step.revision, to: revision })
        break
      }
      case 'inputs':
      case 'meta':
      case 'generation':
      case 'frame': {
        if (step.kind === 'meta') {
          opposite.push({ kind: 'meta', nodeId: node.id, meta: Object.fromEntries(Object.keys(step.meta).map(key => [key, node[key as keyof typeof step.meta]])) })
          tx.update(s.nodes).set(step.meta).where(eq(s.nodes.id, node.id)).run()
        } else if (step.kind === 'inputs') {
          opposite.push({ kind: 'inputs', nodeId: node.id, inputs: previousInputs(tx, node.id) })
          // Preserve original references, including deleted inputs; views still show only active inputs.
          tx.delete(s.nodeInputs).where(eq(s.nodeInputs.nodeId, node.id)).run()
          if (step.inputs.length) tx.insert(s.nodeInputs).values(step.inputs.map((inputNodeId, ordinal) => ({ nodeId: node.id, inputNodeId, ordinal }))).run()
        } else if (step.kind === 'frame') {
          if (!node.frame) conflict()
          opposite.push({ kind: 'frame', nodeId: node.id, frame: { ...(step.frame.title !== undefined ? { title: node.frame!.title } : {}), ...(step.frame.color !== undefined ? { color: node.frame!.color } : {}) } })
          tx.update(s.nodes).set({ frame: { ...node.frame!, ...step.frame } }).where(eq(s.nodes.id, node.id)).run()
        } else {
          opposite.push({ kind: 'generation', nodeId: node.id, generation: node.generation })
          tx.update(s.nodes).set({ generation: step.generation }).where(eq(s.nodes.id, node.id)).run()
        }
        tx.update(s.nodes).set({ layoutRevision: node.layoutRevision + 1 }).where(eq(s.nodes.id, node.id)).run()
        appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: node.id, payload: readNodes(tx, [node.id])[0], operationId }, now)
      }
    }
  }
  // Our inverse writes create new revisions: migrate only conditions pointing to the same historical content, without relaxing external-write checks.
  for (const other of restored.length ? tx.select().from(s.undoEntries).all() : []) {
    if (other.id === entry.id) continue
    const inverse = other.inverse as History
    let changed = false
    for (const change of restored) {
      if (inverse.slots[change.slotId] === change.from) {
        inverse.slots[change.slotId] = change.to
        changed = true
      }
      for (const step of inverse.steps) {
        if (step.kind === 'slot' && step.slotId === change.slotId && step.revision === change.from) {
          step.revision = change.to
          changed = true
        }
      }
    }
    if (changed) tx.update(s.undoEntries).set({ inverse }).where(eq(s.undoEntries.id, other.id)).run()
  }
  tx.update(s.undoEntries).set({ state: direction === 'undo' ? 'undone' : 'done', inverse: historyOf(tx, opposite.reverse(), userId !== null) }).where(eq(s.undoEntries.id, entry.id)).run()
  return { operationId, description }
}
