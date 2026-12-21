import { VisError } from '@vis/domain'
import { writingCardSize, type TextFormat } from '@vis/protocol'
import { and, eq, isNull, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { placeNewNode } from './placement'
import type { RoleContext } from './roles'
import { liveNodeRects } from './views'
import { createNodeWithSlot, insertOperation, type SourceCopy } from './write'

/**
 * RFC 0059 slice 1B: the only writer of a node's source columns. The copy is a project artifact holding one revision of
 * a work's chapter; its single slot revision is written here, and G5 refuses every later write from any path.
 * Not a user undo batch, like the targets of writing.split: deleting the copy is the ordinary, undoable way back.
 */
export function createSourceCopy(
  tx: SpaceTx,
  role: RoleContext,
  input: { operationId: string; source: SourceCopy; title: string | null; format: TextFormat; body: string; placeNear?: string | undefined },
  now: number,
): { nodeId: string; slotId: string } {
  if (role.spaceKind !== 'project') throw VisError.of('forbidden', 'writing.work_unsupported', {}, 'Source copies live in canvas projects')
  insertOperation(tx, { id: input.operationId, actor: role.actor, description: 'writing.pinChapter' }, now)
  const size = writingCardSize(input.body, true)
  const near = input.placeNear
    ? tx.select({ x: s.nodes.x, y: s.nodes.y, w: s.nodes.w, h: s.nodes.h }).from(s.nodes).where(and(eq(s.nodes.id, input.placeNear), isNull(s.nodes.deletedAt))).get()
    : undefined
  const pos = placeNewNode(size, liveNodeRects(tx), near)
  const created = createNodeWithSlot(tx, role, {
    kind: 'text', ...pos, ...size, content: { text: input.body }, title: input.title, format: input.format, purpose: 'artifact', source: input.source,
  }, input.operationId, now)
  return { nodeId: created.nodeId, slotId: created.slotId }
}
