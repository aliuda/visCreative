import { describe, expect, it } from 'vitest'
import type { NodeView } from '@vis/protocol'
import { moveFlowNodes, selectFlowNodes, toFlowNode } from './flow-nodes'

const view: NodeView = { nodeId: 'text', kind: 'text', x: 20, y: 40, w: 320, h: 240, z: 0, layoutRevision: 0, slots: [] }

describe('Flow node reconciliation', () => {
  it('Preserves pending measurements without inventing dimensions during content and status updates', () => {
    const initial = toFlowNode(view, undefined, false, undefined)
    expect(initial.measured).toEqual({})
    const updated = toFlowNode({ ...view, title: 'Delivered' }, undefined, false, { running: 0, problems: [] }, initial)
    expect(updated.measured).toBe(initial.measured)
    const acknowledged = { ...updated, measured: { width: 320, height: 240 } }
    expect(toFlowNode(updated.data.view, undefined, false, updated.data.deco, acknowledged)).toBe(acknowledged)
  })

  it('Reuses unchanged nodes including measurements returned by React Flow', () => {
    const previous = { ...toFlowNode(view, undefined, false, undefined), measured: { width: 320, height: 240 } }
    expect(toFlowNode(view, undefined, false, undefined, previous)).toBe(previous)
  })

  it('Keeps measured bounds when content, decoration, selection or position changes', () => {
    const previous = { ...toFlowNode(view, undefined, false, undefined), measured: { width: 320, height: 240 } }
    const changes = [
      toFlowNode({ ...view, title: 'Updated' }, undefined, false, undefined, previous),
      toFlowNode(view, undefined, false, { running: 1, problems: [] }, previous),
      toFlowNode(view, undefined, true, undefined, previous),
      toFlowNode(view, { x: 50, y: 40, w: 320, h: 240 }, false, undefined, previous),
    ]
    for (const next of changes) {
      expect(next).not.toBe(previous)
      expect(next.measured).toBe(previous.measured)
    }
    expect(changes[3]).toMatchObject({ position: { x: 50, y: 40 }, width: 320 })
    expect(changes[2]!.data).toBe(previous.data)
  })

  it('Drops the measurement of a card resized from outside so React Flow sizes and measures it again', () => {
    // An off-screen card at x=-400 grows from 200 to 700 wide: with the old measurement kept, culling would test the
    // old extent and never render it, and its edges would keep the old handles.
    const narrow = { ...view, x: -400, w: 200 }
    const previous = { ...toFlowNode(narrow, undefined, false, undefined), measured: { width: 200, height: 240 } }
    const grown = toFlowNode({ ...narrow, w: 700 }, undefined, false, undefined, previous)
    expect('measured' in grown).toBe(false)
    expect(grown).toMatchObject({ width: 700, height: 240, position: { x: -400, y: 40 } })
    // Until the next measurement arrives, later updates keep an empty record rather than the stale one.
    expect(toFlowNode({ ...narrow, w: 700, title: 'Grown' }, undefined, false, undefined, grown).measured).toEqual({})
  })

  it('Selection and dragging replace only affected nodes and skip unchanged updates', () => {
    const first = toFlowNode(view, undefined, false, undefined)
    const second = toFlowNode({ ...view, nodeId: 'second' }, undefined, false, undefined)
    const nodes = [first, second]
    const selected = selectFlowNodes(nodes, new Set(['text']))
    expect(selected[0]).not.toBe(first)
    expect(selected[1]).toBe(second)
    expect(selectFlowNodes(selected, new Set(['text']))).toBe(selected)
    const moved = moveFlowNodes(selected, new Map([['text', { x: 80, y: 60 }]]))
    expect(moved[0]!.position).toEqual({ x: 80, y: 60 })
    expect(moved[1]).toBe(second)
    expect(moveFlowNodes(moved, new Map([['text', { x: 80, y: 60 }]]))).toBe(moved)
  })

  it('flags exactly the dragged cards and clears the flag when the drag settles', () => {
    const first = toFlowNode(view, undefined, false, undefined)
    const second = toFlowNode({ ...view, nodeId: 'second' }, undefined, false, undefined)
    const dragging = moveFlowNodes([first, second], new Map([['text', { x: 5, y: 6 }]]), new Set(['text', 'second']))
    expect(dragging.map(node => node.dragging)).toEqual([true, true])
    expect(dragging[1]!.position).toBe(second.position)
    // Same positions and flags: the same array, so the store is not touched.
    expect(moveFlowNodes(dragging, new Map([['text', { x: 5, y: 6 }]]), new Set(['text', 'second']))).toBe(dragging)
    // Counterexample: a settle without the flag argument must not leave cards flagged (they would never be culled).
    const settled = moveFlowNodes(dragging, new Map())
    expect(settled.map(node => 'dragging' in node)).toEqual([false, false])
    expect(settled[0]!.position).toEqual({ x: 5, y: 6 })
  })
})
