import { MEMORY_FORGETTABLE_METHODS, MEMORY_STATE_RESULT_METHODS, type MemoryStateView } from '@vis/protocol'
import { and, eq, inArray, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { emitEntry } from './entries'
import { deleteLinksOf } from './links'

/**
 * The Forget cleanup (RFC 0057 Forget), shared by memory.forget and by a run revert that removes an entry the run
 * created. Runs inside the caller's immediate transaction and leaves foreign_key_check clean.
 */
export function forgetEntry(tx: SpaceTx, id: string, at: number) {
  // 1. Open proposals on the entry expire; resolved ones keep their status and lose the link. Proposals that name the
  // entry only inside their payload (a merge source, the far end of a link) cannot apply any more either.
  const mentions = sql`(${s.memoryProposals.targetEntryId} = ${id} or ${s.memoryProposals.resolvedEntryId} = ${id}
    or exists (select 1 from json_each(${s.memoryProposals.payload}, '$.mergeEntryIds') m where json_extract(m.value, '$.entryId') = ${id})
    or json_extract(${s.memoryProposals.payload}, '$.link.toId') = ${id})`
  const mentioning = tx.select().from(s.memoryProposals).where(mentions).all()
  for (const proposal of mentioning) {
    const open = proposal.status === 'pending' || proposal.status === 'conflict'
    // Proposals that wrote, targeted or named the entry keep their outcome but not the proposed text
    tx.update(s.memoryProposals).set({
      payload: {},
      ...(proposal.targetEntryId === id ? { targetEntryId: null } : {}),
      ...(proposal.resolvedEntryId === id ? { resolvedEntryId: null } : {}),
      ...(open ? { status: 'expired', resolvedAt: at } : {}),
    }).where(eq(s.memoryProposals.id, proposal.id)).run()
  }
  // 2. Predecessors keep status superseded; only the link to the forgotten entry goes
  tx.update(s.memoryEntries).set({ supersededBy: null }).where(eq(s.memoryEntries.supersededBy, id)).run()
  // 3. The entry's own rows: links in both directions, anchors, revisions, then the entry
  deleteLinksOf(tx, id)
  tx.delete(s.memoryAnchors).where(eq(s.memoryAnchors.entryId, id)).run()
  tx.delete(s.memoryRevisions).where(eq(s.memoryRevisions.entryId, id)).run()
  tx.delete(s.memoryEntries).where(eq(s.memoryEntries.id, id)).run()
  // 4. Run changes of the entry, and of links that ended at it, become tombstones: a later revert skips their whole
  // group and can never bring the text back
  tx.update(s.memoryRunChanges).set({ before: null, after: null, forgotten: true }).where(sql`(${s.memoryRunChanges.subjectKind} = 'entry' and ${s.memoryRunChanges.subjectId} = ${id})
    or (${s.memoryRunChanges.subjectKind} = 'link' and (instr(${s.memoryRunChanges.subjectId}, ${`${id}>`}) = 1 or instr(${s.memoryRunChanges.subjectId}, ${`>${id}:`}) > 0))`).run()
  // 5. Telemetry for the entry goes with it
  tx.delete(s.memoryTelemetry).where(and(eq(s.memoryTelemetry.subjectKind, 'entry'), eq(s.memoryTelemetry.subjectId, id))).run()
  // 6. Cached responses that carried the entry become tombstones. Fingerprints stay, so replaying an old create or
  // edit with its requestId returns the tombstone instead of writing the entry again, and no copy of the text is left.
  // Only methods whose result schema declares MemoryForgotten are rewritten, so every replay still matches the contract.
  // A receipt can hold the proposed text before the entry had an id, such as a run view cached when an earlier item of
  // the bundle was accepted, so receipts naming any proposal about the entry go as well.
  // Receipts are matched on their parsed values, never on the raw JSON text: a portable id may hold characters JSON
  // escapes, and one SQL branch per proposal would outgrow SQLite's expression depth on a long history.
  const markers = new Set([id, ...mentioning.map(proposal => proposal.id)])
  const forgettable = new Set<string>(MEMORY_FORGETTABLE_METHODS)
  const methods = [...MEMORY_FORGETTABLE_METHODS, ...MEMORY_STATE_RESULT_METHODS]
  const receipts = tx.select({ requestId: s.idempotencyKeys.requestId, method: s.idempotencyKeys.method, result: s.idempotencyKeys.result }).from(s.idempotencyKeys)
    .where(inArray(s.idempotencyKeys.method, methods)).all()
  for (const receipt of receipts) {
    if (forgettable.has(receipt.method)) {
      if (!carriesMarker(receipt.result, markers)) continue
      tx.update(s.idempotencyKeys).set({ result: { entryId: id, forgotten: true } }).where(eq(s.idempotencyKeys.requestId, receipt.requestId)).run()
      continue
    }
    // State views name entries only in their demoted list; the id leaves the list and the replay stays a valid state view
    const state = receipt.result as MemoryStateView
    if (!Array.isArray(state?.demoted) || !state.demoted.includes(id)) continue
    tx.update(s.idempotencyKeys).set({ result: { ...state, demoted: state.demoted.filter(entryId => entryId !== id) } }).where(eq(s.idempotencyKeys.requestId, receipt.requestId)).run()
  }
  emitEntry(tx, id, at, { forgotten: true })
}

/** Whether any string value or key in a parsed receipt equals one of the markers. Iterative, so depth never matters. */
function carriesMarker(value: unknown, markers: ReadonlySet<string>): boolean {
  const stack: unknown[] = [value]
  while (stack.length) {
    const item = stack.pop()
    if (typeof item === 'string') { if (markers.has(item)) return true }
    else if (Array.isArray(item)) stack.push(...item)
    else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        if (markers.has(key)) return true
        stack.push(child)
      }
    }
  }
  return false
}
