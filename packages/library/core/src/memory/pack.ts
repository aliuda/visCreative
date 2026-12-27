import type { MemoryKind, MemoryTelemetryDetail, RejectedOption } from '@vis/protocol'
import { admittedToMemoryPrefix } from '@vis/protocol'
import { and, eq, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { admittedRows, bump, entryCount, KIND_ORDER, memoryConfirmed, readAnchors, recordReferences, telemetry, type EntryRow } from './entries'
import { idList, rows } from './rows'
import { sweepMemory } from './sweep'

export type PrefixEntry = { entryId: string; kind: MemoryKind; title: string; stale: boolean }
export type SliceEntry = PrefixEntry & { statement: string; authorQuote: string | null; rejectedOptions: RejectedOption[]; anchors: string[] }

export type TurnMemory = {
  /** Lines of the always-loaded block, do_not first. Empty when there is nothing confirmed to show. */
  prefix: PrefixEntry[]
  /** Imported entries exist but the author has not confirmed them yet. */
  awaitingConfirmation: boolean
  /** Slice candidates in packing order; the renderer keeps whole entries within the slice budget. */
  slice: SliceEntry[]
  /** What this session last received: the digest and the entry ids of that block. */
  delivered: MemoryTelemetryDetail | null
}

const kindRank = (kind: MemoryKind) => (kind === 'do_not' ? 0 : kind === 'decision_log' ? 1 : 2)
const prefixEntry = (row: EntryRow): PrefixEntry => ({ entryId: row.id, kind: row.kind, title: row.title, stale: row.staleReason !== null })

/**
 * Everything the turn needs from memory, read in the dispatch transaction after one Tier A sweep. Selection is plain
 * SQL with no model call: the same input gives the same entries in the same order.
 */
export function packTurnMemory(tx: SpaceTx, input: { sessionId: string; slotIds: readonly string[]; nodeIds: readonly string[]; assetVersionIds: readonly string[]; habits?: number }, at: number): TurnMemory {
  bump(tx, 'prefix', 'project', 'turns', at)
  const turns = tx.select({ n: sql<number>`count(*)` }).from(s.turns).where(sql`${s.turns.sessionId} = ${input.sessionId}`).get()!.n
  // A session's first turn is a clean boundary for demotion
  sweepMemory(tx, at, { boundary: turns <= 1, habits: input.habits ?? 0 })
  const delivered = telemetry(tx, 'session', input.sessionId, 'delivered')?.detail ?? null
  const confirmed = memoryConfirmed(tx) || entryCount(tx) === 0
  if (!confirmed) return { prefix: [], awaitingConfirmation: true, slice: [], delivered }

  const admitted = admittedRows(tx)
  const prefix = [
    ...admitted.filter(row => row.kind === 'do_not').sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
    ...admitted.filter(row => row.kind !== 'do_not').sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
  ].map(prefixEntry)

  // Tiers: anchors on referenced nodes and slots, settings citing a referenced node, attached asset versions
  const tiers = new Map<string, number>()
  const hit = (ids: string[], tier: number) => { for (const id of ids) tiers.set(id, Math.min(tiers.get(id) ?? tier, tier)) }
  if (input.nodeIds.length || input.slotIds.length) {
    const nodes = input.nodeIds.length ? idList(input.nodeIds) : sql`null`
    const slots = input.slotIds.length ? idList(input.slotIds) : sql`null`
    hit(rows<{ id: string }>(tx, ['id'], sql`select distinct a.entry_id as id from memory_anchors a
      where (a.target_kind = 'node' and a.target_id in (${nodes}))
        or (a.target_kind in ('slot', 'quote') and (a.target_id in (${slots}) or a.target_id in (select id from slots where node_id in (${nodes}))))`).map(row => row.id), 1)
  }
  if (input.nodeIds.length) {
    hit(rows<{ id: string }>(tx, ['id'], sql`select distinct a.entry_id as id from memory_anchors a
      where a.target_kind = 'entity' and a.target_id in (
        select e.id from entities e, json_each(e.refs) r where e.deleted_at is null and json_extract(r.value, '$.sourceNodeId') in (${idList(input.nodeIds)}))`).map(row => row.id), 2)
  }
  if (input.assetVersionIds.length) {
    hit(rows<{ id: string }>(tx, ['id'], sql`select distinct a.entry_id as id from memory_anchors a
      where a.target_kind = 'asset_version' and a.target_id in (${idList(input.assetVersionIds)})`).map(row => row.id), 3)
  }
  const eligible = (ids: readonly string[]) => ids.length
    ? tx.select().from(s.memoryEntries).where(sql`${s.memoryEntries.id} in (${idList(ids)}) and ${s.memoryEntries.status} in ('active', 'pinned')`).all()
      // Stale entries pause, except do_not and locked ones, which keep their warning
      .filter(row => admittedToMemoryPrefix({ ...row, status: 'pinned' }))
    : []
  const direct = eligible([...tiers.keys()])
  // Phase 2: one hop of typed links from the entries that matched, in either direction, ranked after every direct match
  if (direct.length) {
    const ids = idList(direct.map(row => row.id))
    const linked = rows<{ id: string }>(tx, ['id'], sql`select to_id as id from memory_links where from_id in (${ids}) union select from_id as id from memory_links where to_id in (${ids})`)
      .map(row => row.id).filter(id => !tiers.has(id))
    hit(linked, 4)
  }
  const candidates = [...direct, ...eligible([...tiers.keys()].filter(id => tiers.get(id) === 4))]
  const hop = (id: string) => (tiers.get(id) === 4 ? 1 : 0)
  candidates.sort((a, b) => hop(a.id) - hop(b.id) || kindRank(a.kind) - kindRank(b.kind) || tiers.get(a.id)! - tiers.get(b.id)! || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  const slice = candidates.map(row => ({
    ...prefixEntry(row), statement: row.statement, authorQuote: row.authorQuote, rejectedOptions: row.rejectedOptions,
    anchors: readAnchors(tx, row.id).map(anchor => anchor.frozen.label),
  }))
  return { prefix, awaitingConfirmation: false, slice, delivered }
}

/** Slice inclusions are references for LRU; recorded when the turn is packed. */
export function recordSliceInclusions(tx: SpaceTx, entryIds: readonly string[], prefixTokens: number, at: number) {
  recordReferences(tx, entryIds, at, 'slice')
  bump(tx, 'prefix', 'project', 'tokens', at, { total: prefixTokens, lastValue: prefixTokens })
}

/** After a compaction the Agent may no longer hold the block, so the next turn carries it whole again. */
export function forgetMemoryDelivery(tx: SpaceTx, sessionId: string) {
  tx.delete(s.memoryTelemetry).where(and(eq(s.memoryTelemetry.subjectKind, 'session'), eq(s.memoryTelemetry.subjectId, sessionId), eq(s.memoryTelemetry.metric, 'delivered'))).run()
}

/** The block a session received, recorded only after the agent accepted the turn. */
export function recordMemoryDelivery(tx: SpaceTx, sessionId: string, delivered: MemoryTelemetryDetail, at: number) {
  bump(tx, 'session', sessionId, 'delivered', at, { detail: delivered })
}
