import type { NodeView } from '@vis/protocol'
import { NODE_GAP } from './frames'

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

export function readingOrder(nodes: NodeView[]) {
  const rows: { top: number, members: NodeView[] }[] = []
  for (const node of [...nodes].sort((a, b) => a.y - b.y || a.x - b.x || compare(a.nodeId, b.nodeId))) {
    const row = rows.at(-1)
    // Half a gap absorbs hand-placement drift without merging the grid's separate rows.
    if (!row || node.y - row.top > NODE_GAP / 2) rows.push({ top: node.y, members: [node] })
    else row.members.push(node)
  }
  return rows.flatMap(row => row.members.sort((a, b) => a.x - b.x || compare(a.nodeId, b.nodeId)))
}
