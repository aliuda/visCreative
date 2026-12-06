import { VisError } from '@vis/domain'
import type { MemoryLinkRelation, MemoryLinkRow } from '@vis/protocol'
import { and, asc, eq, or, spaceSchema as s, type SpaceTx } from '@vis/storage'
import { emitEntry, entryRow } from './entries'

type LinkKey = Pick<MemoryLinkRow, 'fromId' | 'toId' | 'relation'>

const linkWhere = (link: LinkKey) => and(eq(s.memoryLinks.fromId, link.fromId), eq(s.memoryLinks.toId, link.toId), eq(s.memoryLinks.relation, link.relation))

export function readLink(tx: SpaceTx, link: LinkKey): MemoryLinkRow | undefined {
  return tx.select().from(s.memoryLinks).where(linkWhere(link)).get()
}

/** Every link from or to an entry, in a stable order. */
export function linksOf(tx: SpaceTx, entryId: string): MemoryLinkRow[] {
  return tx.select().from(s.memoryLinks).where(or(eq(s.memoryLinks.fromId, entryId), eq(s.memoryLinks.toId, entryId)))
    .orderBy(asc(s.memoryLinks.fromId), asc(s.memoryLinks.toId), asc(s.memoryLinks.relation)).all()
}

function touch(tx: SpaceTx, ids: readonly string[], at: number) {
  for (const id of new Set(ids)) {
    const row = tx.select({ revision: s.memoryEntries.revision }).from(s.memoryEntries).where(eq(s.memoryEntries.id, id)).get()
    if (row) emitEntry(tx, id, at, { revision: row.revision })
  }
}

/** Insert one link between two existing, distinct entries. Linking is not content: no revision is written. */
export function insertLink(tx: SpaceTx, link: LinkKey & { createdAt?: number }, at: number): MemoryLinkRow {
  if (link.fromId === link.toId) throw VisError.of('invalid_params', 'memory.link_self', {}, 'An entry cannot link to itself')
  entryRow(tx, link.fromId)
  entryRow(tx, link.toId)
  const existing = readLink(tx, link)
  if (existing) return existing
  const row = { fromId: link.fromId, toId: link.toId, relation: link.relation as MemoryLinkRelation, createdAt: link.createdAt ?? at }
  tx.insert(s.memoryLinks).values(row).run()
  touch(tx, [link.fromId, link.toId], at)
  return row
}

export function deleteLink(tx: SpaceTx, link: LinkKey, at: number): boolean {
  const removed = tx.delete(s.memoryLinks).where(linkWhere(link)).run().changes > 0
  if (removed) touch(tx, [link.fromId, link.toId], at)
  return removed
}

/** Forget: both directions go with the entry. */
export function deleteLinksOf(tx: SpaceTx, entryId: string) {
  tx.delete(s.memoryLinks).where(or(eq(s.memoryLinks.fromId, entryId), eq(s.memoryLinks.toId, entryId))).run()
}
