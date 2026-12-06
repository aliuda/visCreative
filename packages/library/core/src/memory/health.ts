import { eq, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { refreshAnchorHealth } from './anchors'
import { bump, emitEntry, emitState, telemetry } from './entries'
import { idList, rows } from './rows'

/** Targets a write changed. Slots in textSlots changed their text, which is the only reason to match quotes again. */
export type HealthChanges = { nodeIds?: readonly string[]; slotIds?: readonly string[]; textSlotIds?: readonly string[]; entityIds?: readonly string[] }

// Past this many unread events a full recheck is cheaper and simpler than mapping them one by one
const MAX_EVENTS = 2000

/**
 * The targets changed by the events appended since the last health pass. Every write path that can stale an anchor
 * appends an event in its own transaction (canvas mutations and undo, generation delivery, placeholder release, entity
 * writes including series publish, link and detach), so this one reader covers paths that bypass the canvas callback.
 * Layout-only moves append node.updated, which never changes what an anchor pins, so they are not read at all.
 */
function changedSince(tx: SpaceTx, after: number): { changes: Required<HealthChanges>; last: number } | 'all' {
  const events = rows<{ seq: number; type: string; entityId: string }>(tx, ['seq', 'type', 'entityId'], sql`select seq, type, entity_id as entityId from events
    where seq > ${after} and type in ('slot.revised', 'node.deleted', 'node.created', 'entity.created', 'entity.updated', 'entity.deleted')
    order by seq limit ${MAX_EVENTS + 1}`)
  if (events.length > MAX_EVENTS) return 'all'
  const changes = { nodeIds: [] as string[], slotIds: [] as string[], textSlotIds: [] as string[], entityIds: [] as string[] }
  for (const event of events) {
    if (event.type === 'slot.revised') { changes.slotIds.push(event.entityId); changes.textSlotIds.push(event.entityId) }
    else if (event.type.startsWith('node.')) changes.nodeIds.push(event.entityId)
    else changes.entityIds.push(event.entityId)
  }
  return { changes, last: events.at(-1)?.seq ?? after }
}

const currentSeq = (tx: SpaceTx) => tx.select({ seq: sql<number>`coalesce(max(${s.events.seq}), 0)` }).from(s.events).get()!.seq

/**
 * Called right after a full health pass. Every anchor was just verified against the current state, so the first such
 * pass sets the watermark; without it the next unrelated write would take the full rescan branch once more.
 */
export function seedHealthWatermark(tx: SpaceTx, at: number) {
  if (telemetry(tx, 'prefix', 'project', 'health_seq')) return
  if (!tx.select({ one: sql<number>`1` }).from(s.memoryAnchors).limit(1).get()) return
  bump(tx, 'prefix', 'project', 'health_seq', at, { count: 0, lastValue: currentSeq(tx) })
}

/**
 * RFC 0057 Phase 2: mark anchors and entries stale in the same transaction as the write that changed their targets.
 * changed names targets explicitly; the events appended since the last pass are read as well, so a caller that only
 * knows "something changed" passes nothing. Lookups go through memory_anchors_target. A deleted or restored node also
 * reports its child slots. Quote anchors are matched again only for slots whose text changed. Emits memory.entryChanged
 * for every entry whose condition or anchor state moved, and returns those ids.
 */
export function refreshMemoryHealth(tx: SpaceTx, at: number, changed: HealthChanges = {}): string[] {
  // Most projects have no memory: nothing to read and nothing to record
  if (!tx.select({ one: sql<number>`1` }).from(s.memoryAnchors).limit(1).get()) return []
  const mark = telemetry(tx, 'prefix', 'project', 'health_seq')
  const since = mark ? changedSince(tx, mark.lastValue ?? 0) : 'all'
  let touched: string[]
  if (since === 'all') {
    touched = refreshAnchorHealth(tx)
  } else {
    const nodeIds = [...new Set([...(changed.nodeIds ?? []), ...since.changes.nodeIds])]
    // Deleting or restoring a node changes the life of every slot on it
    const childSlots = nodeIds.length ? tx.select({ id: s.slots.id }).from(s.slots).where(sql`${s.slots.nodeId} in (${idList(nodeIds)})`).all().map(row => row.id) : []
    const slotIds = [...new Set([...(changed.slotIds ?? []), ...since.changes.slotIds, ...childSlots])]
    const textSlots = new Set([...(changed.textSlotIds ?? []), ...since.changes.textSlotIds, ...childSlots])
    const entityIds = [...new Set([...(changed.entityIds ?? []), ...since.changes.entityIds])]
    const any = (ids: readonly string[]) => (ids.length ? idList(ids) : sql`null`)
    const entryIds = !nodeIds.length && !slotIds.length && !entityIds.length ? [] : rows<{ id: string }>(tx, ['id'], sql`select distinct entry_id as id from memory_anchors
      where (target_kind = 'node' and target_id in (${any(nodeIds)}))
        or (target_kind = 'slot' and target_id in (${any(slotIds)}))
        or (target_kind = 'quote' and target_id in (${any([...textSlots])}))
        or (target_kind = 'entity' and target_id in (${any(entityIds)}))`).map(row => row.id)
    touched = refreshAnchorHealth(tx, entryIds, { quoteSlots: textSlots })
  }
  for (const id of touched) {
    const row = tx.select({ revision: s.memoryEntries.revision }).from(s.memoryEntries).where(eq(s.memoryEntries.id, id)).get()
    if (row) emitEntry(tx, id, at, { revision: row.revision })
  }
  if (touched.length) emitState(tx, at)
  // The watermark sits after our own events, so the next pass starts with the next write
  bump(tx, 'prefix', 'project', 'health_seq', at, { count: 0, lastValue: currentSeq(tx) })
  return touched
}
