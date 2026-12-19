import type { Node } from '@xyflow/react'
import type { NodeView } from '@vis/protocol'
import type { Layout, NodeDecoration } from './CanvasView'

export type VisNodeData = { view: NodeView; deco: NodeDecoration | undefined }
export type VisNode = Node<VisNodeData>

export function selectFlowNodes(nodes: VisNode[], ids: ReadonlySet<string>): VisNode[] {
  let changed = false
  const next = nodes.map(node => {
    const selected = ids.has(node.id)
    if (Boolean(node.selected) === selected) return node
    changed = true
    return { ...node, selected }
  })
  return changed ? next : nodes
}

const NOT_DRAGGING: ReadonlySet<string> = new Set()

/**
 * Moves nodes and sets React Flow's `dragging` flag on exactly the ids in `dragging`, clearing it everywhere else.
 * React Flow renders a node with the flag even outside the viewport, as it does for its own drags, so every card of a
 * multi-card drag stays mounted until the stop clears the flag.
 */
export function moveFlowNodes(nodes: VisNode[], positions: ReadonlyMap<string, { x: number; y: number }>, dragging = NOT_DRAGGING): VisNode[] {
  let changed = false
  const next = nodes.map(node => {
    const position = positions.get(node.id)
    const moved = position !== undefined && (node.position.x !== position.x || node.position.y !== position.y)
    const flagged = dragging.has(node.id)
    if (!moved && Boolean(node.dragging) === flagged) return node
    changed = true
    const { dragging: _, ...rest } = node
    return { ...rest, position: moved ? { x: position.x, y: position.y } : node.position, ...(flagged ? { dragging: true } : {}) }
  })
  return changed ? next : nodes
}

export function toFlowNode(view: NodeView, layout: Layout | undefined, selected: boolean, deco: NodeDecoration | undefined, previous?: VisNode): VisNode {
  const l = layout ?? view
  if (previous?.measured && previous.data.view === view && previous.data.deco === deco && previous.selected === selected
    && previous.position.x === l.x && previous.position.y === l.y && previous.width === l.w && previous.height === l.h) return previous
  // A new size from outside (another client, frame growth) drops the measurement, which also drops React Flow's cached
  // handles: until the card is measured again React Flow sizes it from width and height, so culling sees its new extent,
  // and it renders the card to measure it, so edges attach to the new handles.
  const resized = previous !== undefined && (previous.width !== l.w || previous.height !== l.h)
  const { measured, ...kept } = previous ?? ({} as Partial<VisNode>)
  return {
    ...kept,
    // Otherwise keep a record even before the first dimensions callback, or intervening updates clear React Flow's cached handles.
    ...resized ? {} : { measured: measured ?? {} },
    id: view.nodeId,
    type: view.kind,
    position: previous?.position.x === l.x && previous.position.y === l.y ? previous.position : { x: l.x, y: l.y },
    width: l.w,
    height: l.h,
    zIndex: view.kind === 'frame' ? -1000 : Math.max(0, view.z),
    ...(view.kind === 'frame' ? { dragHandle: '.vis-frame-header', className: 'vis-flow-frame' } : {}),
    selected,
    data: previous?.data.view === view && previous.data.deco === deco ? previous.data : { view, deco },
  }
}
