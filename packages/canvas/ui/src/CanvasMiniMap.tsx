import { MiniMap, Panel, useStore, type InternalNode, type Node } from '@xyflow/react'
import { memo } from 'react'
import { FRAME_COLORS } from './graph'
import type { VisNode } from './flow-nodes'

// React Flow sizes the SVG from these inline values, not from CSS; a CSS size alone clips the map.
const SIZE = { width: 164, height: 110 }

const frameColor = (node: VisNode) => FRAME_COLORS[node.data.view.frame?.color ?? 'gray']
export const minimapNodeColor = (node: VisNode) => node.data.view.kind === 'frame' ? `color-mix(in srgb, ${frameColor(node)} 18%, transparent)`
  : node.data.deco?.problems.some(p => !p.muted) ? 'var(--vis-danger)'
  : node.data.deco?.running ? 'var(--vis-warn)' : `var(--vis-minimap-${node.data.view.kind}, var(--vis-minimap-text))`
export const minimapNodeStroke = (node: VisNode) => node.data.view.kind === 'frame' ? `color-mix(in srgb, ${frameColor(node)} 60%, transparent)` : 'transparent'

type MapState = { width: number; height: number; transform: [number, number, number]; nodeLookup: ReadonlyMap<string, Pick<InternalNode<Node>, 'hidden' | 'measured' | 'width' | 'height' | 'internals'>> }

/** The map says nothing the canvas does not already show: it is empty, or every card is fully in view. */
export function minimapIdle({ width, height, transform: [x, y, zoom], nodeLookup }: MapState) {
  for (const node of nodeLookup.values()) {
    if (node.hidden) continue
    const left = node.internals.positionAbsolute.x * zoom + x
    const top = node.internals.positionAbsolute.y * zoom + y
    if (left < 0 || top < 0 || left + (node.measured.width ?? node.width ?? 0) * zoom > width || top + (node.measured.height ?? node.height ?? 0) * zoom > height) return false
  }
  return true
}

export const CanvasMiniMap = memo(function CanvasMiniMap() {
  const idle = useStore(minimapIdle)
  return <Panel position="bottom-right" className={`vis-minimap-slot${idle ? ' is-idle' : ''}`} aria-hidden={idle || undefined} data-canvas-obstacle={idle ? undefined : 'minimap'}>
    <MiniMap<VisNode> className="vis-minimap" style={SIZE} pannable zoomable bgColor="var(--vis-panel)" maskColor="var(--vis-minimap-mask)"
      nodeColor={minimapNodeColor} nodeStrokeColor={minimapNodeStroke} />
  </Panel>
})
