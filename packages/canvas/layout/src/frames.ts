import type { CanvasOp, NodeView } from '@vis/protocol'

export const NODE_GAP = 80
export const FRAME_MIN_SIZE = { w: 320, h: 200 }
export const FRAME_PADDING = 24
export const FRAME_HEADER = 56

export type FrameBounds = { x: number; y: number; w: number; h: number }

type FrameNode = FrameBounds & { id: string; kind: string }

/** Preview and write use the same inclusive center test. Strictly larger parents prevent cycles. */
export function innermostFrameId(node: FrameNode, frames: FrameNode[]): string | null {
  const x = node.x + node.w / 2
  const y = node.y + node.h / 2
  let best: FrameNode | undefined
  for (const frame of frames) {
    if (frame.id === node.id || x < frame.x || x > frame.x + frame.w || y < frame.y || y > frame.y + frame.h) continue
    const area = frame.w * frame.h
    if (node.kind === 'frame' && area <= node.w * node.h) continue
    if (!best || area < best.w * best.h || area === best.w * best.h && frame.id.localeCompare(best.id) < 0) best = frame
  }
  return best?.id ?? null
}

export function frameContentBounds(members: NodeView[]): FrameBounds | null {
  if (!members.length) return null
  const x = Math.min(...members.map(node => node.x)) - FRAME_PADDING
  const y = Math.min(...members.map(node => node.y)) - FRAME_HEADER
  return {
    x, y,
    w: Math.max(FRAME_MIN_SIZE.w, Math.max(...members.map(node => node.x + node.w)) + FRAME_PADDING - x),
    h: Math.max(FRAME_MIN_SIZE.h, Math.max(...members.map(node => node.y + node.h)) + FRAME_PADDING - y),
  }
}

export function frameSelectionBounds(selection: NodeView[]): { bounds: FrameBounds; frameId: string | null } | { error: 'cross-frame' } | null {
  const members = selection.filter(node => node.kind !== 'frame')
  const bounds = frameContentBounds(members)
  if (!bounds) return null
  const frameIds = new Set(members.map(node => node.frameId ?? null))
  if (frameIds.size > 1) return { error: 'cross-frame' }
  return { bounds, frameId: members[0]!.frameId ?? null }
}

export function fitFrameBounds(frame: NodeView, nodes: NodeView[]): FrameBounds | null {
  // Include nested frames themselves, rather than flattening their descendants into the parent's padding.
  return frameContentBounds(frameMembers(frame.nodeId, nodes).filter(node => node.frameId === frame.nodeId))
}

/** Server membership is the sole authority; cycles or duplicate memberships still move each node only once. */
export function frameMembers(frameId: string, nodes: NodeView[]): NodeView[] {
  return indexFrameMembers(nodes).descendants(frameId)
}

export function indexFrameMembers(nodes: NodeView[]) {
  const children = new Map<string, NodeView[]>()
  for (const node of nodes) {
    if (!node.frameId) continue
    const siblings = children.get(node.frameId) ?? []
    siblings.push(node)
    children.set(node.frameId, siblings)
  }
  return { children, descendants: (frameId: string) => descendants(frameId, children) }
}

function descendants(frameId: string, children: Map<string, NodeView[]>): NodeView[] {
  const ids = new Set([frameId])
  const members: NodeView[] = []
  for (const id of ids) {
    for (const node of children.get(id) ?? []) {
      if (ids.has(node.nodeId)) continue
      ids.add(node.nodeId)
      members.push(node)
    }
  }
  return members
}

/** No persisted manual-size marker exists, so conservatively retain all existing dimensions and only expand outward. */
export function growFrames(nodes: NodeView[]): Extract<CanvasOp, { op: 'node.layout' }>[] {
  const updated = nodes.map(node => ({ ...node }))
  const tree = indexFrameMembers(updated)
  const frames = updated.filter(node => node.kind === 'frame')
    .map(frame => ({ frame, count: tree.descendants(frame.nodeId).length })).sort((a, b) => a.count - b.count)
  const ops: Extract<CanvasOp, { op: 'node.layout' }>[] = []
  for (const { frame } of frames) {
    const members = tree.children.get(frame.nodeId) ?? []
    const x = Math.min(frame.x, ...members.map(node => node.x - FRAME_PADDING))
    const y = Math.min(frame.y, ...members.map(node => node.y - FRAME_HEADER))
    const w = Math.max(FRAME_MIN_SIZE.w, frame.x + frame.w - x, ...members.map(node => node.x + node.w + FRAME_PADDING - x))
    const h = Math.max(FRAME_MIN_SIZE.h, frame.y + frame.h - y, ...members.map(node => node.y + node.h + FRAME_PADDING - y))
    if (x === frame.x && y === frame.y && w === frame.w && h === frame.h) continue
    Object.assign(frame, { x, y, w, h })
    ops.push({ op: 'node.layout', nodeId: frame.nodeId, x, y, w, h })
  }
  return ops
}
