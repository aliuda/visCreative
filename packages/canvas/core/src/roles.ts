import { VisError } from '@vis/domain'
import type { CanvasOp, SpaceKind } from '@vis/protocol'
import { and, eq, isNotNull, isNull, spaceSchema as s, type SpaceTx } from '@vis/storage'
import type { ApplyActor } from './apply'

/**
 * RFC 0059: what a write may do depends on the kind of space it lands in. Every mutating entry point takes the space
 * kind as a required argument and checks it inside its own transaction, so a new caller cannot forget it and a check
 * never reads state another transaction may still change.
 */
export type SpaceRole = { spaceKind: SpaceKind }
export type RoleContext = SpaceRole & { actor: ApplyActor }

export const PROJECT_ROLE: SpaceRole = { spaceKind: 'project' }

/** A node of a work is a chapter while it has a row in chapters; everything else there is a working document. */
export function isChapter(tx: SpaceTx, nodeId: string): boolean {
  return !!tx.select({ nodeId: s.chapters.nodeId }).from(s.chapters).where(eq(s.chapters.nodeId, nodeId)).get()
}

export const workTextOnly = (op: string): never => {
  throw VisError.of('forbidden', 'writing.work_text_only', { op }, 'A work holds only text documents; this change belongs to a canvas project')
}

const chapterProposalOnly = (nodeId: string): never => {
  throw VisError.of('forbidden', 'writing.chapter_proposal_only', { nodeId }, 'Chapters belong to the author. Use text.propose for reviewable edits, or write a working document')
}

/** G3, for writes below canvas.apply: an Agent never writes a chapter, even one it wrote before the author made it a chapter. */
export function assertAgentNotOnChapter(tx: SpaceTx, role: SpaceRole, actorKind: string | undefined, nodeId: string): void {
  if (role.spaceKind === 'work' && actorKind === 'agent' && isChapter(tx, nodeId)) chapterProposalOnly(nodeId)
}

/**
 * Check a canvas.apply batch before any of it is written (G1 to G4), and derive the purpose of what it creates (G2).
 * Projects pass through unchanged.
 */
export function guardWorkOps(tx: SpaceTx, role: RoleContext, ops: readonly CanvasOp[]): CanvasOp[] {
  if (role.spaceKind === 'project') return [...ops]
  const agent = role.actor.kind === 'agent'
  // Nodes created earlier in this batch are working documents, never chapters
  const created = new Set<string>()
  const chapterOf = (nodeId: string) => !created.has(nodeId) && isChapter(tx, nodeId)
  const slotNode = (slotId: string) => {
    const [tempId, key] = slotId.split(':')
    if (key !== undefined && created.has(tempId!)) return key === 'main' ? tempId! : workTextOnly('slot')
    const slot = tx.select({ nodeId: s.slots.nodeId, contentType: s.slots.contentType, slotKey: s.slots.slotKey })
      .from(s.slots).where(and(eq(s.slots.id, slotId), isNull(s.slots.deletedAt))).get()
    // A missing slot fails later with the ordinary not-found error
    if (slot && (slot.contentType !== 'text' || slot.slotKey !== 'main')) workTextOnly('slot')
    return slot?.nodeId
  }
  return ops.map(op => {
    switch (op.op) {
      case 'node.create': {
        if (op.kind !== 'text' || op.inputNodeIds?.length || op.generation || op.prompt !== undefined || op.shot) workTextOnly(op.op)
        if (op.content && !('text' in op.content)) workTextOnly(op.op)
        created.add(op.tempId)
        // G2: whatever the caller asks, a new document in a work is a working document; chapters come from Make chapter
        return { ...op, purpose: 'working' as const }
      }
      case 'slot.setText': {
        const nodeId = slotNode(op.slotId)
        if (agent && nodeId && chapterOf(nodeId)) chapterProposalOnly(nodeId)
        return op
      }
      case 'node.setMeta': {
        if (op.purpose !== undefined) throw VisError.of('forbidden', 'writing.work_purpose_derived', {}, 'In a work, chapter or working document follows Make chapter and chapter deletion, not the purpose field')
        if (op.shot !== undefined) workTextOnly(op.op)
        if (agent && chapterOf(op.nodeId)) chapterProposalOnly(op.nodeId)
        return op
      }
      case 'node.delete': {
        if (chapterOf(op.nodeId)) {
          if (agent) chapterProposalOnly(op.nodeId)
          throw VisError.of('forbidden', 'writing.chapter_use_delete', { nodeId: op.nodeId }, 'Delete a chapter from the chapter list, which also updates the chapter order')
        }
        return op
      }
      default:
        return workTextOnly(op.op)
    }
  })
}

/** G5 (slice 1B): a source copy holds one revision of a work's chapter, and nothing ever writes its text again. */
export function sourceCopyImmutable(nodeId: string): never {
  throw VisError.of('forbidden', 'writing.source_copy_immutable', { nodeId }, 'A source copy keeps the chapter text it was pinned with. Pin the chapter again to adapt newer text')
}

export function isSourceCopy(tx: SpaceTx, nodeId: string): boolean {
  return !!tx.select({ id: s.nodes.id }).from(s.nodes).where(and(eq(s.nodes.id, nodeId), isNotNull(s.nodes.sourceWorkId))).get()
}

/** Below canvas.apply: a work's content is text only, whichever path writes it. */
export function assertWorkContent(role: SpaceRole, content: { text: string } | object): void {
  if (role.spaceKind === 'work' && !('text' in content)) workTextOnly('slot')
}
