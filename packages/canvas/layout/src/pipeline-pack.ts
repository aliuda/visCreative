import type { NodeView, PipelinePlan } from '@vis/protocol'
import { NODE_GAP as gap, type FrameBounds } from './frames'

export type Zone = PipelinePlan['zones'][number]
type Card = { node: NodeView, x: number, y: number }
export type Block = { w: number, h: number, cards: Card[], rows: Zone['rows'] }
export const card = (node: NodeView): Block => ({ w: node.w, h: node.h, cards: [{ node, x: 0, y: 0 }], rows: [] })
export const label = (key: string, block: Block) => ({
  ...block, rows: [{ key, nodeIds: block.cards.map(c => c.node.nodeId) }],
})

function join(blocks: Block[], vertical: boolean, gutter: number): Block {
  const result: Block = { w: 0, h: 0, cards: [], rows: [] }
  for (const block of blocks) {
    if (!block.cards.length) continue
    const spacing = result.cards.length ? gutter : 0
    const x = vertical ? 0 : result.w + spacing
    const y = vertical ? result.h + spacing : 0
    for (const c of block.cards) result.cards.push({ node: c.node, x: c.x + x, y: c.y + y })
    result.rows.push(...block.rows)
    result.w = Math.max(result.w, x + block.w)
    result.h = Math.max(result.h, y + block.h)
  }
  return result
}
export const across = (blocks: Block[], gutter = gap) => join(blocks, false, gutter)
export const down = (blocks: Block[], gutter = gap) => join(blocks, true, gutter)

/** Fixed order only. An oversized item gets a column of its own. */
export function wrapped(blocks: Block[], height: number) {
  const columns: Block[] = []
  let column: Block[] = []
  let used = 0
  for (const block of blocks) {
    if (!block.cards.length) continue
    if (column.length && used + block.h > height) {
      columns.push(down(column))
      column = []
      used = 0
    }
    column.push(block)
    used += block.h + gap
  }
  if (column.length) columns.push(down(column))
  return across(columns)
}

/** Top-aligned row-major packing preserves the reading order used to break ties on the next run. */
export function grid(nodes: NodeView[], height: number, columns?: number) {
  if (!nodes.length) return across([])
  let count = columns ?? 1
  if (!columns) {
    const min = Math.min(...nodes.map(n => n.h))
    count = Math.ceil(nodes.length / Math.max(1, Math.floor((height + gap) / (min + gap))))
    while (count < nodes.length) {
      let used = -gap
      for (let i = 0; i < nodes.length && used <= height; i += count) {
        let tallest = 0
        for (let j = i; j < Math.min(i + count, nodes.length); j++) tallest = Math.max(tallest, nodes[j]!.h)
        used += gap + tallest
      }
      if (used <= height) break
      count++
    }
  }
  const widths = Array<number>(count).fill(0)
  nodes.forEach((n, i) => { widths[i % count] = Math.max(widths[i % count]!, n.w) })
  const rows: Block[] = []
  for (let i = 0; i < nodes.length; i += count) {
    rows.push(across(nodes.slice(i, i + count).map((n, j) => ({ ...card(n), w: widths[j]! }))))
  }
  return down(rows)
}

export function union(rects: FrameBounds[]): FrameBounds {
  const x = Math.min(...rects.map(r => r.x))
  const y = Math.min(...rects.map(r => r.y))
  return { x, y, w: Math.max(...rects.map(r => r.x + r.w)) - x, h: Math.max(...rects.map(r => r.y + r.h)) - y }
}

/** Scan a fixed-width column only down. Carrying its realized bottom keeps wrapping independent of obstacles. */
export function firstFree(rect: FrameBounds, obstacles: FrameBounds[]) {
  let y = rect.y
  for (const obstacle of obstacles) {
    if (rect.x + rect.w + gap <= obstacle.x || obstacle.x + obstacle.w + gap <= rect.x) continue
    if (y + rect.h + gap <= obstacle.y) break
    if (y < obstacle.y + obstacle.h + gap) y = Math.ceil(obstacle.y + obstacle.h + gap)
  }
  return y
}
