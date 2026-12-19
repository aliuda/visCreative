import type { CanvasOp, NodeView } from '@vis/protocol'
import { frameMembers, frameMoveBatch, frameMoveOps, layoutIndex, NODE_GAP, type LayoutIndex } from './graph'

import { FRAME_PADDING, FRAME_HEADER, fitFrameBounds, growFrames } from '@vis/canvas-layout'
export { FRAME_PADDING, FRAME_HEADER, growFrames } from '@vis/canvas-layout'

type Move = { nodeId: string; x: number; y: number }

function ancestorGrowth(frame: NodeView, nodes: NodeView[]): CanvasOp[] {
  const ancestors = new Set<string>()
  let parentId = frame.frameId
  while (parentId && !ancestors.has(parentId)) {
    ancestors.add(parentId)
    parentId = nodes.find(node => node.nodeId === parentId)?.frameId
  }
  const prospective = nodes.filter(node => ancestors.has(node.nodeId) || (node.frameId && ancestors.has(node.frameId)))
  // Grow outer frames first: each layout immediately recomputes geometric membership on the server.
  return growFrames(prospective).filter(op => ancestors.has(op.nodeId)).reverse()
}

export function frameCreationOps(nodes: NodeView[], create: Extract<CanvasOp, { op: 'frame.create' }>, frameId: string | null): CanvasOp[] {
  const frame: NodeView = { nodeId: create.tempId, kind: 'frame', ...create, frameId, z: 0, layoutRevision: 0, slots: [] }
  return [...ancestorGrowth(frame, [...nodes, frame]), create]
}

export function fitFrameOps(frame: NodeView, nodes: NodeView[]): CanvasOp[] {
  const bounds = fitFrameBounds(frame, nodes)
  if (!bounds || (['x', 'y', 'w', 'h'] as const).every(key => frame[key] === bounds[key])) return []
  const prospective = nodes.map(node => node.nodeId === frame.nodeId ? { ...node, ...bounds } : node)
  return [...ancestorGrowth(frame, prospective), { op: 'node.layout', nodeId: frame.nodeId, ...bounds }]
}

/** Keeps each moved member inside its frame unless the frame moves too. Output matches `moves` index for index. */
export function constrainedMoves(nodes: readonly NodeView[], moves: Move[], escape = false, index?: LayoutIndex): Move[] {
  if (escape) return moves
  const lookup = index ?? layoutIndex(nodes)
  const moving = new Set(moves.map(move => move.nodeId))
  return moves.map(move => {
    const node = lookup.byId.get(move.nodeId)
    const frame = node?.frameId ? lookup.byId.get(node.frameId) : undefined
    if (!node || !frame || moving.has(frame.nodeId)) return move
    return { ...move,
      x: Math.round(Math.max(frame.x + FRAME_PADDING, Math.min(move.x, frame.x + frame.w - node.w - FRAME_PADDING))),
      y: Math.round(Math.max(frame.y + FRAME_HEADER, Math.min(move.y, frame.y + frame.h - node.h - FRAME_PADDING))),
    }
  })
}

/** Translate recursively before refreshing geometric frame membership; the last step does not move members again. */
export function memberMoveOps(nodes: readonly NodeView[], moves: Move[], index = layoutIndex(nodes)): CanvasOp[] {
  const ops: CanvasOp[] = frameMoveOps(nodes, moves, index)
  for (const op of [...ops]) {
    if (op.op !== 'frame.move') continue
    const node = index.byId.get(op.nodeId)!
    ops.push({ op: 'node.layout', nodeId: op.nodeId, x: node.x + op.dx, y: node.y + op.dy })
  }
  return ops
}

export function leaveFrameOps(node: NodeView, nodes: NodeView[]): CanvasOp[] {
  const frame = nodes.find(frame => frame.nodeId === node.frameId)
  if (!frame) return []
  const descendants = new Set(frameMembers(node.nodeId, nodes).map(node => node.nodeId))
  const others = nodes.filter(other => other.nodeId !== node.nodeId && !descendants.has(other.nodeId))
  // Move to the right of all frames to avoid immediate reassignment caused by overlapping neighboring or ancestor frames.
  const x = Math.max(frame.x + frame.w, ...others.map(other => other.x + other.w)) + NODE_GAP
  return memberMoveOps(nodes, [{ nodeId: node.nodeId, x, y: node.y }])
}

export function movedFrameBounds(nodes: readonly NodeView[], moves: Move[], escape = false, index = layoutIndex(nodes)) {
  return frameMoveBatch(nodes, constrainedMoves(nodes, moves, escape, index), index)
}

/**
 * Identifies the layout automatic frame growth started from, as a 53-bit hash (cyrb53). The canvas remembers every one for
 * its lifetime: undoing a growth brings its layout back, and growing from it again would wipe the author's redo stack.
 * A hash per growth keeps that memory small without ever forgetting an old one.
 */
export function growthSignature(ops: readonly CanvasOp[], nodes: readonly NodeView[]): number {
  const text = JSON.stringify([ops, nodes.filter(node => node.frameId).map(({ nodeId, frameId, x, y, w, h }) => ({ nodeId, frameId, x, y, w, h }))])
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    h1 = Math.imul(h1 ^ code, 2654435761)
    h2 = Math.imul(h2 ^ code, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return 4294967296 * (2097151 & h2) + (h1 >>> 0)
}
