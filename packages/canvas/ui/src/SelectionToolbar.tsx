import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Position, useViewport } from '@xyflow/react'
import type { NodeView } from '@vis/protocol'
import { useMessages } from '@vis/ui-kit'
import { FloatingNodeToolbar } from './FloatingNodeToolbar'
import { Icon } from './Icon'
import { messages } from './messages'
import { selectionBounds, type Align, type SnapLines } from './selectionLayout'
import { toolbarFocusIndex, toolbarOffset } from './toolbar'
import './node-toolbar.css'

type HorizontalNodeIndex = { sorted: NodeView[]; maxRight: Float64Array; leaves: number }

/** Index right edges so a zoom change can skip whole subtrees left of the toolbar. */
export function buildHorizontalNodeIndex(nodes: readonly NodeView[]): HorizontalNodeIndex {
  const sorted = nodes.filter(node => node.kind !== 'frame').sort((a, b) => a.x - b.x)
  const leaves = 2 ** Math.ceil(Math.log2(Math.max(1, sorted.length)))
  const maxRight = new Float64Array(leaves * 2).fill(-Infinity)
  for (const [index, node] of sorted.entries()) maxRight[leaves + index] = node.x + node.w
  for (let index = leaves - 1; index > 0; index--) maxRight[index] = Math.max(maxRight[index * 2]!, maxRight[index * 2 + 1]!)
  return { sorted, maxRight, leaves }
}

export function horizontalToolbarNodes(index: HorizontalNodeIndex, zoom: number, left: number, right: number): NodeView[] {
  const { sorted, maxRight, leaves } = index
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (sorted[middle]!.x * zoom < right) low = middle + 1
    else high = middle
  }
  const end = low
  const matches: NodeView[] = []
  const visit = (start: number, stop: number, treeIndex: number) => {
    if (start >= end || maxRight[treeIndex]! * zoom <= left) return
    if (stop - start === 1) {
      const node = sorted[start]
      if (node && node.x * zoom < right && (node.x + node.w) * zoom > left) matches.push(node)
      return
    }
    const middle = Math.floor((start + stop) / 2)
    visit(start, middle, treeIndex * 2)
    visit(middle, stop, treeIndex * 2 + 1)
  }
  visit(0, leaves, 1)
  return matches
}

export function SelectionToolbar({ selected, nodes, busy, tidyDisabled, tidyHint, onAlign, onDistribute, onTidy }: {
  selected: NodeView[]
  nodes: NodeView[]
  busy: boolean
  tidyDisabled: string | null
  tidyHint?: string | undefined
  onAlign(align: Align): void
  onDistribute(axis: 'x' | 'y'): void
  onTidy(): void
}) {
  const m = useMessages(messages)
  const { x, y, zoom } = useViewport()
  const root = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 360, h: 44 })
  useLayoutEffect(() => {
    if (!root.current) return
    const observer = new ResizeObserver(() => {
      const bounds = root.current?.getBoundingClientRect()
      if (bounds) setSize({ w: bounds.width, h: bounds.height })
    })
    observer.observe(root.current)
    return () => observer.disconnect()
  }, [])
  const geometry = useMemo(() => {
    const selection = selectionBounds(selected)!
    const selectedIds = new Set(selected.map(node => node.nodeId))
    const anchor = { ...selected[0]!, ...selection }
    const otherNodes = nodes.filter(node => !selectedIds.has(node.nodeId))
    return {
      anchor,
      bounds: selection,
      nodeIds: selected.map(node => node.nodeId),
      index: buildHorizontalNodeIndex(otherNodes),
      zIndex: Math.max(1, ...selected.map(node => node.z + 1)),
    }
  }, [nodes, selected])
  const { anchor, bounds, nodeIds, index, zIndex } = geometry
  const offset = useMemo(() => {
    const center = (anchor.x + anchor.w / 2) * zoom
    const candidates = horizontalToolbarNodes(index, zoom, center - size.w / 2, center + size.w / 2)
    return toolbarOffset(anchor.nodeId, [anchor, ...candidates], zoom, size)
  }, [anchor, index, zoom, size])
  const distributeDisabled = selected.length < 3 ? m.distributeNeedThree : null
  const button = (kind: Align | 'distributeHorizontal' | 'distributeVertical' | 'organize', label: string, action: () => void, reason: string | null = null, hint = label) => (
    <span key={kind} title={reason ?? hint}><button type="button" aria-label={label} title={reason ?? hint} disabled={busy || Boolean(reason)} onClick={action}>
      <Icon kind={kind} size={16} />
    </button></span>
  )
  return <>
    {/* The shared toolbar recognizes a single-node anchor; expose group bounds to its existing obstacle placement. */}
    <div className="vis-selection-obstacle" aria-hidden="true" data-canvas-obstacle="selection" style={{
      left: x + bounds.x * zoom, top: y + (bounds.y - 27) * zoom, width: bounds.w * zoom, height: (bounds.h + 27) * zoom,
    }} />
    <FloatingNodeToolbar nodeId={nodeIds} isVisible position={Position.Top} offset={offset} style={{ zIndex }}>
    <div ref={root} role="toolbar" aria-label={m.selectionToolbar} className="vis-operations-toolbar vis-selection-toolbar nodrag nopan"
      onPointerDown={event => event.stopPropagation()} onKeyDown={event => {
        event.stopPropagation()
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
        const next = toolbarFocusIndex(event.key, buttons.indexOf(event.target as HTMLButtonElement), buttons.length)
        if (next !== undefined) { event.preventDefault(); buttons[next]?.focus() }
      }}>
      {(['alignLeft', 'alignCenter', 'alignRight', 'alignTop', 'alignMiddle', 'alignBottom'] as const).map(align => button(align, m[align], () => onAlign(align)))}
      <span className="vis-operation-divider" />
      {button('distributeHorizontal', m.distributeHorizontal, () => onDistribute('x'), distributeDisabled)}
      {button('distributeVertical', m.distributeVertical, () => onDistribute('y'), distributeDisabled)}
      <span className="vis-operation-divider" />
      {button('organize', m.tidySelection, onTidy, tidyDisabled, tidyHint)}
    </div>
    </FloatingNodeToolbar>
  </>
}

export function SnapGuides({ guides }: { guides: SnapLines }) {
  const { x, y, zoom } = useViewport()
  return <div className="vis-snap-guides" aria-hidden="true">
    {guides.x !== undefined ? <i style={{ left: Math.round(x + guides.x * zoom) }} /> : null}
    {guides.y !== undefined ? <b style={{ top: Math.round(y + guides.y * zoom) }} /> : null}
  </div>
}
