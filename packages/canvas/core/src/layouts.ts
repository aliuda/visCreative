import { eq, inArray, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { recomputeFrameMembershipBatch } from './frames'
import { appendNodeUpdates } from './views'

type Layout = Pick<typeof s.nodes.$inferSelect, 'x' | 'y' | 'w' | 'h' | 'z'>
type LayoutChange = { nodeId: string; layout: { [Key in keyof Layout]?: number | undefined } }
export type LayoutStep = { kind: 'layout'; nodeId: string; layout: Layout }

export function writeLayoutBatch(tx: SpaceTx, changes: LayoutChange[], operationId: string, now: number, missingNode: (nodeId: string) => never): LayoutStep[] {
  const nodeIds = [...new Set(changes.map(change => change.nodeId))]
  const nodes = tx.select({ id: s.nodes.id, kind: s.nodes.kind, deletedAt: s.nodes.deletedAt, layoutRevision: s.nodes.layoutRevision,
    x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h, z: s.nodes.z,
  }).from(s.nodes).where(inArray(s.nodes.id, nodeIds)).all()
  const byId = new Map(nodes.map(node => [node.id, node]))
  const previous = changes.map(({ nodeId, layout }) => {
    const node = byId.get(nodeId)
    if (!node || node.deletedAt !== null) return missingNode(nodeId)
    const { x, y, w, h, z } = node
    node.x = layout.x ?? x
    node.y = layout.y ?? y
    node.w = layout.w ?? w
    node.h = layout.h ?? h
    node.z = layout.z ?? z
    node.layoutRevision += 1
    return { kind: 'layout' as const, nodeId, layout: { x, y, w, h, z } }
  })
  const positions = nodes.map(({ id, x, y, w, h, z, layoutRevision }) => ({ id, x, y, w, h, z, layoutRevision }))
  tx.update(s.nodes).set({
    x: sql`json_extract(position.value, '$.x')`, y: sql`json_extract(position.value, '$.y')`,
    w: sql`json_extract(position.value, '$.w')`, h: sql`json_extract(position.value, '$.h')`,
    z: sql`json_extract(position.value, '$.z')`, layoutRevision: sql`json_extract(position.value, '$.layoutRevision')`,
  }).from(sql`json_each(${JSON.stringify(positions)}) as position`)
    .where(eq(s.nodes.id, sql`json_extract(position.value, '$.id')`)).run()
  const memberships = recomputeFrameMembershipBatch(tx, nodes.some(node => node.kind === 'frame') ? undefined : nodeIds)
  appendNodeUpdates(tx, [...memberships.map(member => member.nodeId), ...nodeIds], operationId, now)
  return previous
}
