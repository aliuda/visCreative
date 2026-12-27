import { VisError } from '@vis/domain'
import type { FrameView, MethodParams, MethodResult, NodeGeneration } from '@vis/protocol'
import { and, appendEvent, asc, desc, eq, inArray, isNull, lt, or, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { appendNodeUpdates, readNodes } from './views'
import { detachFrame, writeFrameMembershipBatch, writeFramePositions, type FrameMembership, type FramePosition } from './frames'
import { AGENT_LANE_PREFIX, hostUserId, insertOperation, writeSlotRevision, type SlotContentWrite } from './write'
import { restoreScriptCast } from './script-entities'
import { removeChapterRow } from './chapters'
import type { SpaceRole } from './roles'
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

 * as an input when the entry was recorded. Records written before them lack both, and skip only the slot comparison.
 * refRevisions: each such consumer's layoutRevision then. A recorded reference counts as the entry's own only while its
 * consumer is untouched, because detaching and reattaching the same input leaves an identical edge behind.
 * layoutFrames: the frame each node with a layout step sat in when recorded, the only evidence that a layout step
 * restores membership of that frame (a position alone proves nothing about which frame the node was in).
 */
export type History = {
  steps: UndoStep[]; nodes: Record<string, boolean>; slots: Record<string, number>; memberships?: Record<string, MembershipState>; fields?: Record<string, Record<string, unknown>>
  createdSlots?: Record<string, string[]>; createdRefs?: Record<string, string[]>; refRevisions?: Record<string, number>
  layoutFrames?: Record<string, string | null>
  pipelineObstacles?: Record<string, MembershipState>
}

/** SQLite equality never matches null; the local single-author stack is the null user. Agent lanes (`mcp:`) never match either. */
function sameUser(userId: string | null) {
  return userId === null ? isNull(s.undoEntries.actorUserId) : eq(s.undoEntries.actorUserId, userId)
}

// Lane keys are `mcp:<grantId>`; no person's ID contains a colon (hostUserId refuses the prefix)
const inAgentLane = sql`${s.undoEntries.actorUserId} LIKE ${`${AGENT_LANE_PREFIX}%`}`

// Revision and field conflicts keep their original empty params; the C019 removal guard names what it found.
const historyConflict = (reason: 'changed' | 'slots' | 'references' | 'members'): never => {
  throw VisError.of('revision_conflict', 'canvas.history_conflict', reason === 'changed' ? {} : { reason }, 'Content has been changed by someone else; cannot undo or redo')
}

function chunked<T>(items: T[], size = 500): T[][] {
  const chunks: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) chunks.push(items.slice(offset, offset + size))
  return chunks
}

function liveSlotIds(tx: SpaceTx, nodeIds: string[]): Map<string, string[]> {
  const byNode = new Map<string, string[]>(nodeIds.map(id => [id, []]))
  for (const ids of chunked(nodeIds)) {
    for (const slot of tx.select({ id: s.slots.id, nodeId: s.slots.nodeId }).from(s.slots).where(and(inArray(s.slots.nodeId, ids), isNull(s.slots.deletedAt))).all()) byNode.get(slot.nodeId)!.push(slot.id)
  }
  for (const list of byNode.values()) list.sort()
  return byNode
}

/** Live nodes that list one of nodeIds among their inputs, as [consumer, input] pairs with the consumer's layoutRevision. */
function liveConsumers(tx: SpaceTx, nodeIds: string[]): { nodeId: string; inputNodeId: string; layoutRevision: number }[] {
  return chunked(nodeIds).flatMap(ids => tx.select({ nodeId: s.nodeInputs.nodeId, inputNodeId: s.nodeInputs.inputNodeId, layoutRevision: s.nodes.layoutRevision }).from(s.nodeInputs)
    .innerJoin(s.nodes, eq(s.nodes.id, s.nodeInputs.nodeId)).where(and(inArray(s.nodeInputs.inputNodeId, ids), isNull(s.nodes.deletedAt))).all())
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

/** A loose card may have started over a note. Preserve that Undo, but never cover protected work added later. */
function pipelineObstacles(tx: SpaceTx, steps: UndoStep[]) {
  const targets = steps.filter(step => step.kind === 'layout').map(step => step.layout)
  const protectedNodes = tx.select({ id: s.nodes.id, frameId: s.nodes.frameId, x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h })
    .from(s.nodes).where(and(isNull(s.nodes.deletedAt), or(eq(s.nodes.kind, 'frame'), eq(s.nodes.purpose, 'working'), sql`${s.nodes.frameId} is not null`))).all()
  return Object.fromEntries(protectedNodes.filter(n => targets.some(t => n.x < t.x + t.w && t.x < n.x + n.w
    && n.y < t.y + t.h && t.y < n.y + n.h)).map(({ id, ...rect }) => [id, rect]))
}

function historyOf(tx: SpaceTx, steps: UndoStep[], guardFields: boolean, pipeline = false): History {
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
  if (guardFields || pipeline) {
    for (const step of steps) {
      const node = rows.get(step.nodeId)!
      for (const field of guardedFields(step, node)) (fields[step.nodeId] ??= {})[field] = fieldValue(tx, node, field)
    }
  }
  // As of this moment, so a later slot or reference someone else adds to a node this entry would remove is a conflict.
  const removals = [...new Set(steps.filter(step => step.kind === 'presence' && step.deleted).map(step => step.nodeId))]
  const createdSlots = Object.fromEntries(liveSlotIds(tx, removals))
  const createdRefs: Record<string, string[]> = Object.fromEntries(removals.map(id => [id, []]))
  const refRevisions: Record<string, number> = {}
  for (const { nodeId, inputNodeId, layoutRevision } of liveConsumers(tx, removals)) {
    createdRefs[inputNodeId]!.push(nodeId)
    refRevisions[nodeId] = layoutRevision
  }
  for (const list of Object.values(createdRefs)) list.sort()
  const layoutFrames = Object.fromEntries(steps.filter(step => step.kind === 'layout').map(step => [step.nodeId, rows.get(step.nodeId)!.frameId]))
  return { steps, nodes, slots, memberships, ...(guardFields || pipeline ? { fields } : {}), createdSlots, createdRefs, refRevisions, layoutFrames,
    ...(pipeline ? { pipelineObstacles: pipelineObstacles(tx, steps) } : {}) }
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
export function recordUndo(tx: SpaceTx, operationId: string, steps: UndoStep[], now: number, pipeline = false): void {
  const userId = tx.select({ userId: s.operations.actorUserId }).from(s.operations).where(eq(s.operations.id, operationId)).get()?.userId ?? null
  tx.delete(s.undoEntries).where(and(eq(s.undoEntries.state, 'undone'), sameUser(userId))).run()
  tx.insert(s.undoEntries).values({ id: operationId, operationId, state: 'done', actorUserId: userId, inverse: historyOf(tx, steps.reverse(), userId !== null, pipeline), createdAt: now }).run()
}

/**

 * so nothing is truncated; the entry is field-guarded like a host user's, because people keep editing around it. Every
 * delegate write trims its own lane and sweeps expired entries of every lane, so neither the 1,000-entry cap nor the
 * 8-day age depends on what other writers do in between. Both are bounded deletes; hosts also sweep on close.
 */
export function recordLaneUndo(tx: SpaceTx, operationId: string, steps: UndoStep[], lane: string, now: number): void {
  if (!lane.startsWith(AGENT_LANE_PREFIX)) throw new Error('Agent history lanes start with mcp:')
  tx.insert(s.undoEntries).values({ id: operationId, operationId, state: 'done', actorUserId: lane, inverse: historyOf(tx, steps.reverse(), true), createdAt: now }).run()
  pruneLane(tx, lane, now)
  sweepStaleLanes(tx, now)
}

export const LANE_LIMITS = { maxAgeMs: 8 * 24 * 60 * 60 * 1000, keep: 1000, batch: 200 } as const

/** Deletes this lane's entries older than 8 days or beyond its newest 1,000, at most 200 rows. Pruning ends ownership. */
export function pruneLane(tx: SpaceTx, lane: string, now: number): number {
  const newestKept = tx.select({ seq: s.undoEntries.seq }).from(s.undoEntries).where(eq(s.undoEntries.actorUserId, lane))
    .orderBy(desc(s.undoEntries.seq)).limit(1).offset(LANE_LIMITS.keep - 1)
  const victims = tx.select({ seq: s.undoEntries.seq }).from(s.undoEntries)
    .where(and(eq(s.undoEntries.actorUserId, lane), or(lt(s.undoEntries.createdAt, now - LANE_LIMITS.maxAgeMs), sql`${s.undoEntries.seq} < (${newestKept})`)))
    .orderBy(asc(s.undoEntries.seq)).limit(LANE_LIMITS.batch)
  return tx.delete(s.undoEntries).where(inArray(s.undoEntries.seq, victims)).run().changes
}

/**
 * Deletes at most 200 entries older than 8 days across every agent lane, so grants that never write again still age out.
 * Hosts call it when a project closes; delegate writes call it with lane retention.
 */
export function sweepStaleLanes(tx: SpaceTx, now: number): number {
  const victims = tx.select({ seq: s.undoEntries.seq }).from(s.undoEntries)
    .where(and(inAgentLane, lt(s.undoEntries.createdAt, now - LANE_LIMITS.maxAgeMs))).orderBy(asc(s.undoEntries.seq)).limit(LANE_LIMITS.batch)
  return tx.delete(s.undoEntries).where(inArray(s.undoEntries.seq, victims)).run().changes
}

/**
 * Every check runs before any mutation, for undo, redo and revert alike. Besides revisions and fields, each step that

 * entry removes or disconnects that consumer, or recorded it and the consumer is untouched since; and, for a frame,
 * every live member removed by an earlier step of this entry, or restored by one while the record shows it in this
 * frame. A slot, reference or child someone added since would otherwise vanish with the node.
 */
export function checkHistoryEntry(tx: SpaceTx, history: History): void {
  const conflict = () => historyConflict('changed')
  const rows = readHistoryNodes(tx, [...new Set([...Object.keys(history.nodes), ...Object.keys(history.memberships ?? {}), ...Object.keys(history.fields ?? {})])])
  for (const [nodeId, deleted] of Object.entries(history.nodes)) {
    const node = rows.get(nodeId)
    if (!node || (node.deletedAt !== null) !== deleted) conflict()
  }
  const slotIds = Object.keys(history.slots)
  if (slotIds.length) {
    const slots = chunked(slotIds).flatMap(ids => tx.select({ id: s.slots.id, revision: s.slots.currentRevision }).from(s.slots).where(inArray(s.slots.id, ids)).all())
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

  if (history.pipelineObstacles) {
    for (const node of rows.values()) if (node.purpose === 'working' || node.frameId || node.kind === 'frame') conflict()
    for (const [id, geometry] of Object.entries(pipelineObstacles(tx, history.steps))) {
      if (JSON.stringify(history.pipelineObstacles[id]) !== JSON.stringify(geometry)) conflict()
    }
  }

  const removedAt = new Map<string, number>()
  history.steps.forEach((step, index) => { if (step.kind === 'presence' && step.deleted && !removedAt.has(step.nodeId)) removedAt.set(step.nodeId, index) })
  if (!removedAt.size) return
  const removals = [...removedAt.keys()]
  if (history.createdSlots) {
    for (const [nodeId, live] of liveSlotIds(tx, removals)) {
      if (JSON.stringify(live) !== JSON.stringify([...(history.createdSlots[nodeId] ?? [])].sort())) historyConflict('slots')
    }
  }
  const restoredInputs = new Map<string, string[]>()
  for (const step of history.steps) if (step.kind === 'inputs') restoredInputs.set(step.nodeId, step.inputs)
  for (const { nodeId, inputNodeId, layoutRevision } of liveConsumers(tx, removals)) {
    if (removedAt.has(nodeId)) continue
    // Recorded and untouched since: the reference this entry itself hides again. Any later setInputs bumps the revision.
    if (history.createdRefs?.[inputNodeId]?.includes(nodeId) && history.refRevisions?.[nodeId] === layoutRevision) continue
    const restored = restoredInputs.get(nodeId)
    if (restored && !restored.includes(inputNodeId)) continue
    historyConflict('references')
  }
  const members = chunked(removals).flatMap(ids => tx.select({ id: s.nodes.id, frameId: s.nodes.frameId }).from(s.nodes)
    .where(and(inArray(s.nodes.frameId, ids), isNull(s.nodes.deletedAt))).all())
  for (const member of members) {
    const until = removedAt.get(member.frameId!)!
    // A recorded member: an earlier step removes it, or restores its membership or position while the record shows it in
    // this frame. A node laid out elsewhere and moved in later (by anyone) belongs to whoever moved it.
    const recorded = history.steps.slice(0, until).some(step => step.nodeId === member.id && (
      (step.kind === 'frameId' && history.memberships?.[member.id]?.frameId === member.frameId)
      || (step.kind === 'layout' && history.layoutFrames?.[member.id] === member.frameId)
      || (step.kind === 'presence' && step.deleted)))
    if (!recorded) historyConflict('members')
  }
}

type Restored = { slotId: string; from: number; to: number }

/** Applies checked steps as operationId and returns their opposite (in application order) and the slot revisions it rewrote. */
function applyHistorySteps(tx: SpaceTx, role: SpaceRole, history: History, operationId: string, now: number): { opposite: UndoStep[]; restored: Restored[] } {
  const conflict = () => historyConflict('changed')
  const opposite: UndoStep[] = []
  const restored: Restored[] = []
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
        // RFC 0059: undoing the creation of what is now a chapter takes it out of the chapter order, as chapter deletion does
        if (step.deleted && role.spaceKind === 'work') removeChapterRow(tx, node.id, operationId, now)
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
        const content = 'script' in step.content ? { script: restoreScriptCast(tx, role, step.content.script, step.slotId, now) } : step.content
        // Replay restores recorded content only; adopting a cover here would change settings and scripts no entry records
        const revision = writeSlotRevision(tx, role, step.slotId, previous.revision, content, operationId, now, { adoptEntityImage: false })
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
  return { opposite, restored }
}

/** Our inverse writes create new revisions: migrate only conditions pointing to the same historical content, without relaxing external-write checks. */
function migrateRevisionConditions(tx: SpaceTx, restored: Restored[], exceptId: string): void {
  for (const other of restored.length ? tx.select().from(s.undoEntries).all() : []) {
    if (other.id === exceptId) continue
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
}

/** userId is the calling host user, never a request parameter; null is the local single-author stack. */
export function changeHistory(tx: SpaceTx, role: SpaceRole, direction: 'undo' | 'redo', operationId: string, now: number, caller: string | null = null): MethodResult<'canvas.undo'> {
  const userId = hostUserId(caller ?? undefined)
  const entry = tx.select().from(s.undoEntries).where(and(eq(s.undoEntries.state, direction === 'undo' ? 'done' : 'undone'), sameUser(userId)))
    .orderBy(direction === 'undo' ? desc(s.undoEntries.seq) : asc(s.undoEntries.seq)).get()
  if (!entry) return { nothing: true }
  const history = entry.inverse as History
  checkHistoryEntry(tx, history)
  const original = tx.select().from(s.operations).where(eq(s.operations.id, entry.operationId)).get()!
  const description = `${direction === 'undo' ? '撤销' : '重做'}：${original.description ?? '画布操作'}`

  insertOperation(tx, { id: operationId, actor: { kind: 'user', ...(userId !== null ? { userId } : {}) }, description }, now)
  const { opposite, restored } = applyHistorySteps(tx, role, history, operationId, now)
  const revert = tx.select({ seq: s.events.seq }).from(s.events)
    .where(and(eq(s.events.type, 'timeline.agentEditReverted'), eq(s.events.operationId, entry.operationId))).get()
  if (revert) appendEvent(tx, { type: 'canvas.historyApplied', entityType: 'operation', entityId: entry.operationId, payload: { direction }, operationId }, now)
  migrateRevisionConditions(tx, restored, entry.id)
  tx.update(s.undoEntries).set({ state: direction === 'undo' ? 'undone' : 'done',
    inverse: historyOf(tx, opposite.reverse(), userId !== null, !!history.pipelineObstacles) }).where(eq(s.undoEntries.id, entry.id)).run()
  return { operationId, description }
}

const agentEntry = (operationId: string) => and(eq(s.undoEntries.id, operationId), inAgentLane, eq(s.undoEntries.state, 'done'))

/**

 * nothing. The revert is the editor's own operation and lands on the editor's Undo stack; the lane entry then goes, so
 * the grant no longer owns that content.
 */
export function revertOperation(tx: SpaceTx, role: SpaceRole, params: MethodParams<'canvas.revertOperation'>, now: number, caller: string | null = null): MethodResult<'canvas.revertOperation'> {
  const userId = hostUserId(caller ?? undefined)
  const entry = tx.select().from(s.undoEntries).where(agentEntry(params.operationId)).get()
  if (!entry) return { nothing: true }
  const history = entry.inverse as History
  checkHistoryEntry(tx, history)
  const original = tx.select().from(s.operations).where(eq(s.operations.id, entry.operationId)).get()!
  const description = `撤回 Agent 修改：${original.description ?? '画布操作'}`

  insertOperation(tx, { id: params.requestId, actor: { kind: 'user', ...(userId !== null ? { userId } : {}) }, description }, now)
  const { opposite, restored } = applyHistorySteps(tx, role, history, params.requestId, now)
  tx.delete(s.undoEntries).where(eq(s.undoEntries.id, entry.id)).run()
  migrateRevisionConditions(tx, restored, entry.id)
  tx.delete(s.undoEntries).where(and(eq(s.undoEntries.state, 'undone'), sameUser(userId))).run()
  tx.insert(s.undoEntries).values({ id: params.requestId, operationId: params.requestId, state: 'done', actorUserId: userId, inverse: historyOf(tx, opposite.reverse(), userId !== null), createdAt: now }).run()
  return { operationId: params.requestId, description }
}

/** Agent operations whose lane entry still exists, newest first, keyset on (created_at, seq). Bounded by lane retention. */
export function agentOperations(tx: SpaceTx, params: MethodParams<'canvas.agentOperations'>): MethodResult<'canvas.agentOperations'> {
  const after = params.cursor?.split('_').map(Number)
  const lane = params.grantId === undefined ? inAgentLane : eq(s.undoEntries.actorUserId, `${AGENT_LANE_PREFIX}${params.grantId}`)
  const rows = tx.select({ id: s.undoEntries.id, seq: s.undoEntries.seq, lane: s.undoEntries.actorUserId, createdAt: s.undoEntries.createdAt, owner: s.operations.actorUserId, description: s.operations.description })
    .from(s.undoEntries).innerJoin(s.operations, eq(s.operations.id, s.undoEntries.operationId))
    .where(and(lane, eq(s.undoEntries.state, 'done'), after ? sql`(${s.undoEntries.createdAt}, ${s.undoEntries.seq}) < (${after[0]}, ${after[1]})` : undefined))
    .orderBy(desc(s.undoEntries.createdAt), desc(s.undoEntries.seq)).limit(params.limit + 1).all()
  const page = rows.slice(0, params.limit)
  const items = page.map(row => {
    // Node IDs straight from the stored steps, so a page never loads whole inverse documents into JS
    const nodeId = sql<string>`json_extract(step.value, '$.nodeId')`
    const nodeIds = tx.select({ nodeId }).from(sql`json_each((SELECT inverse FROM undo_entries WHERE seq = ${row.seq}), '$.steps') AS step`)
      .where(sql`${nodeId} IS NOT NULL`).groupBy(nodeId).limit(20).all().map(r => r.nodeId)
    return {
      operationId: row.id, grantId: row.lane!.slice(AGENT_LANE_PREFIX.length), createdAt: row.createdAt, nodeIds,
      ...(row.owner ? { ownerUserId: row.owner } : {}), ...(row.description ? { description: row.description.slice(0, 500) } : {}),
    }
  })
  const last = page.at(-1)
  return { items, ...(rows.length > params.limit && last ? { nextCursor: `${last.createdAt}_${last.seq}` } : {}) }
}
