import { innermostFrameId } from '@vis/canvas-layout'
import { newId, VisError } from '@vis/domain'
import type { FrameColor } from '@vis/protocol'
import { and, appendEvent, eq, inArray, isNull, min, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { NODE_GAP, type Rect } from './placement'
import type { UndoStep } from './undo'
import { appendNodeUpdates, readNodes } from './views'

export type FrameMembership = { nodeId: string, frameId: string | null }
export type FramePosition = { nodeId: string, x: number, y: number }
type FrameNode = Rect & { id: string, kind: string }

/** Include the frame itself and all active descendants for whole-frame moves. */
export function frameMemberIds(tx: SpaceTx, frameNodeId: string): string[] {
  const nodes = tx.select({ id: s.nodes.id, kind: s.nodes.kind, frameId: s.nodes.frameId }).from(s.nodes).where(isNull(s.nodes.deletedAt)).all()
  const frame = nodes.find(node => node.id === frameNodeId)
  if (!frame) throw VisError.of('not_found', 'canvas.node_not_found', { nodeId: frameNodeId }, `Node ${frameNodeId} does not exist or has been deleted`)
  if (frame.kind !== 'frame') throw VisError.of('invalid_params', 'canvas.not_frame', {}, 'The target node is not a frame')
  const children = new Map<string, string[]>()
  for (const node of nodes) {
    if (node.frameId === null) continue
    const ids = children.get(node.frameId) ?? []
    ids.push(node.id)
    children.set(node.frameId, ids)
  }
  const ids = new Set([frameNodeId])
  for (const id of ids) {
    for (const child of children.get(id) ?? []) ids.add(child)
  }
  return [...ids]
}

/** The ordinary delete inverse already records the shell and every direct membership. Validate its exact effect. */
export function assertFrameRelease(tx: SpaceTx, frameId: string) {
  const subtree = new Set(frameMemberIds(tx, frameId))
  const nodes = tx.select({ id: s.nodes.id, kind: s.nodes.kind, frameId: s.nodes.frameId, purpose: s.nodes.purpose,
    x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h }).from(s.nodes).where(isNull(s.nodes.deletedAt)).all()
  const frame = nodes.find(n => n.id === frameId)!
  if (frame.frameId) throw VisError.of('invalid_params', 'canvas.frame_nested', {}, 'Only a top-level frame can be released')
  if (nodes.some(n => subtree.has(n.id) && n.purpose === 'working')) {
    throw VisError.of('invalid_params', 'canvas.frame_working', {}, 'This frame contains a working document')
  }
  const remaining = nodes.filter(n => n.kind === 'frame' && n.id !== frameId)
  if (remaining.some(n => !subtree.has(n.id) && n.x < frame.x + frame.w && frame.x < n.x + n.w
    && n.y < frame.y + frame.h && frame.y < n.y + n.h)) {
    throw VisError.of('invalid_params', 'canvas.frame_overlap', {}, 'The frame overlaps another frame')
  }
  for (const node of nodes) {
    if (node.id === frameId || !subtree.has(node.id)) continue
    const expected = node.frameId === frameId ? null : node.frameId
    if (innermostFrameId(node, remaining) !== expected) {
      throw VisError.of('invalid_params', 'canvas.frame_parent_conflict', {}, 'Releasing this frame would leave inconsistent membership')
    }
  }
}

/** Whole-frame translation does not reassign membership, so intermediate layouts cannot eject unmoved members. */
export function writeFramePositions(tx: SpaceTx, positions: FramePosition[], operationId: string, now: number): FramePosition[] {
  const nodes = tx.select().from(s.nodes).where(and(inArray(s.nodes.id, positions.map(position => position.nodeId)), isNull(s.nodes.deletedAt))).all()
  const byId = new Map(nodes.map(node => [node.id, node]))
  const previous = positions.map(position => {
    const node = byId.get(position.nodeId)
    if (!node) throw VisError.of('revision_conflict', 'canvas.frame_member_deleted', {}, 'A node in the frame has been deleted; cannot move')
    return { nodeId: node.id, x: node.x, y: node.y }
  })
  for (const position of positions) {
    tx.update(s.nodes).set({ x: position.x, y: position.y, layoutRevision: byId.get(position.nodeId)!.layoutRevision + 1 }).where(eq(s.nodes.id, position.nodeId)).run()
  }
  for (const view of readNodes(tx, positions.map(position => position.nodeId))) {
    appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: view.nodeId, payload: view, operationId }, now)
  }
  return previous
}

export function frameIdAt(tx: SpaceTx, node: FrameNode): string | null {
  const frames = tx.select().from(s.nodes).where(and(eq(s.nodes.kind, 'frame'), isNull(s.nodes.deletedAt))).all()
  return innermostFrameId(node, frames)
}

export function writeFrameMembership(tx: SpaceTx, membership: FrameMembership, operationId: string, now: number): void {
  tx.update(s.nodes).set({ frameId: membership.frameId }).where(eq(s.nodes.id, membership.nodeId)).run()
  const view = readNodes(tx, [membership.nodeId])[0]
  if (view) appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: membership.nodeId, payload: view, operationId }, now)
}

function frameMembershipChanges(tx: SpaceTx, onlyNodeIds?: string[]) {
  const geometry = { id: s.nodes.id, kind: s.nodes.kind, x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h }
  const nodes = tx.select({ ...geometry, frameId: s.nodes.frameId }).from(s.nodes)
    .where(and(isNull(s.nodes.deletedAt), onlyNodeIds ? inArray(s.nodes.id, onlyNodeIds) : undefined)).all()
  const frames = onlyNodeIds
    ? tx.select(geometry).from(s.nodes).where(and(eq(s.nodes.kind, 'frame'), isNull(s.nodes.deletedAt))).all()
    : nodes.filter(node => node.kind === 'frame')
  return nodes.flatMap(node => {
    const frameId = innermostFrameId(node, frames)
    return frameId === node.frameId ? [] : [{ nodeId: node.id, frameId, previousFrameId: node.frameId }]
  })
}

/** Moving, resizing, and creating frames affect other nodes, so updating only the operation target is insufficient. */
export function recomputeFrameMemberships(tx: SpaceTx, operationId: string, now: number, onlyNodeId?: string, omitEventFor?: string): FrameMembership[] {
  const changes = frameMembershipChanges(tx, onlyNodeId ? [onlyNodeId] : undefined)
  for (const { nodeId, frameId } of changes) {
    tx.update(s.nodes).set({ frameId }).where(eq(s.nodes.id, nodeId)).run()
    if (nodeId !== omitEventFor) {
      appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: nodeId, payload: readNodes(tx, [nodeId])[0], operationId }, now)
    }
  }
  return changes.map(({ nodeId, previousFrameId }) => ({ nodeId, frameId: previousFrameId }))
}

export function writeFrameMembershipBatch(tx: SpaceTx, memberships: FrameMembership[]): void {
  if (!memberships.length) return
  tx.update(s.nodes).set({ frameId: sql`json_extract(member.value, '$.frameId')` })
    .from(sql`json_each(${JSON.stringify(memberships)}) as member`)
    .where(eq(s.nodes.id, sql`json_extract(member.value, '$.nodeId')`)).run()
}

export function recomputeFrameMembershipBatch(tx: SpaceTx, onlyNodeIds?: string[]): FrameMembership[] {
  const changes = frameMembershipChanges(tx, onlyNodeIds)
  writeFrameMembershipBatch(tx, changes)
  return changes.map(({ nodeId, previousFrameId }) => ({ nodeId, frameId: previousFrameId }))
}

/** Frames only organize canvas content and have no slots. */
export function createFrameNode(tx: SpaceTx, input: Rect & { title: string, color?: FrameColor | undefined }, operationId: string, now: number, batchMemberships = false): { nodeId: string, memberships: FrameMembership[] } {
  const nodeId = newId('node')
  const bottomZ = tx.select({ z: min(s.nodes.z) }).from(s.nodes).where(isNull(s.nodes.deletedAt)).get()?.z ?? 0
  tx.insert(s.nodes).values({ id: nodeId, kind: 'frame', x: input.x, y: input.y, w: input.w, h: input.h, z: bottomZ - 1,
    frame: { title: input.title, color: input.color ?? 'gray' }, createdAt: now }).run()
  const memberships = (batchMemberships ? recomputeFrameMembershipBatch(tx) : recomputeFrameMemberships(tx, operationId, now, undefined, nodeId))
    .filter(member => member.nodeId !== nodeId)
  if (batchMemberships) appendNodeUpdates(tx, memberships.map(member => member.nodeId), operationId, now)
  appendEvent(tx, { type: 'node.created', entityType: 'node', entityId: nodeId, payload: readNodes(tx, [nodeId])[0], operationId }, now)
  return { nodeId, memberships }
}

export function detachFrame(tx: SpaceTx, nodeId: string, operationId: string, now: number, batchMemberships = false): FrameMembership[] {
  const memberships = tx.select({ nodeId: s.nodes.id, frameId: s.nodes.frameId }).from(s.nodes)
    .where(and(eq(s.nodes.frameId, nodeId), isNull(s.nodes.deletedAt))).all()
  if (batchMemberships) {
    writeFrameMembershipBatch(tx, memberships.map(member => ({ nodeId: member.nodeId, frameId: null })))
    appendNodeUpdates(tx, memberships.map(member => member.nodeId), operationId, now)
  } else {
    for (const member of memberships) writeFrameMembership(tx, { nodeId: member.nodeId, frameId: null }, operationId, now)
  }
  return memberships
}

/** Expand existing ancestors before recalculating members; creation and media replacement share this rule. */
export function expandFrameToFit(tx: SpaceTx, frameId: string, bounds: Rect, operationId: string, now: number, inverse: UndoStep[] = []): void {
  const resized: string[] = []
  const liveFrame = (nodeId: string) => {
    const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, nodeId), isNull(s.nodes.deletedAt))).get()
    if (!node) throw VisError.of('not_found', 'canvas.node_not_found', { nodeId }, `Node ${nodeId} does not exist or has been deleted`)
    return node
  }
  let container = liveFrame(frameId)
  for (;;) {
    const x = Math.min(container.x, bounds.x - NODE_GAP)
    const y = Math.min(container.y, bounds.y - NODE_GAP)
    const w = Math.max(container.x + container.w, bounds.x + bounds.w + NODE_GAP) - x
    const h = Math.max(container.y + container.h, bounds.y + bounds.h + NODE_GAP) - y
    if (x === container.x && y === container.y && w === container.w && h === container.h) break
    inverse.push({ kind: 'layout', nodeId: container.id, layout: { x: container.x, y: container.y, w: container.w, h: container.h, z: container.z } })
    tx.update(s.nodes).set({ x, y, w, h, layoutRevision: container.layoutRevision + 1 }).where(eq(s.nodes.id, container.id)).run()
    resized.push(container.id)
    // Expand existing ancestors before reassessing membership so an enlarged child frame cannot swallow its parent.
    if (!container.frameId) break
    bounds = { x, y, w, h }
    container = liveFrame(container.frameId)
  }
  if (resized.length) {
    inverse.push(...recomputeFrameMemberships(tx, operationId, now).map(member => ({ kind: 'frameId' as const, ...member })))
    for (const view of readNodes(tx, resized)) appendEvent(tx, { type: 'node.updated', entityType: 'node', entityId: view.nodeId, payload: view, operationId }, now)
  }
}
