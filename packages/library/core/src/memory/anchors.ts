import { VisError } from '@vis/domain'
import { containsSecretLike, MEMORY_LIMITS, MEMORY_REASONS, type MemoryAnchorInput, type MemoryAnchorSnapshot, type MemoryAnchorStale, type MemoryQuote, type MemoryStaleReason } from '@vis/protocol'
import { and, eq, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import { idList, rows } from './rows'

const clip = (text: string, max: number = MEMORY_LIMITS.frozenLabel) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const missing = (anchor: Pick<MemoryAnchorInput, 'targetKind' | 'targetId'>) =>
  VisError.of('invalid_params', 'memory.anchor_not_found', { targetKind: anchor.targetKind, targetId: anchor.targetId }, `Anchor target ${anchor.targetKind} ${anchor.targetId} does not exist in this project`)

/** Occurrences of a quote in a body, filtered by its context; 1 is the only healthy answer. */
export function quoteMatches(body: string, quote: MemoryQuote): number {
  let count = 0
  for (let from = body.indexOf(quote.find); from !== -1; from = body.indexOf(quote.find, from + 1)) {
    const to = from + quote.find.length
    if (quote.before !== undefined && !body.slice(0, from).endsWith(quote.before)) continue
    if (quote.after !== undefined && !body.slice(to).startsWith(quote.after)) continue
    if (++count > 1) return count
  }
  return count
}

function liveSlot(tx: SpaceTx, slotId: string) {
  const row = tx.select({ slot: s.slots, node: s.nodes }).from(s.slots).innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId)).where(eq(s.slots.id, slotId)).get()
  return row && row.slot.deletedAt === null && row.node.deletedAt === null ? row : undefined
}

function currentText(tx: SpaceTx, slotId: string, revision: number): string | null {
  return tx.select({ body: s.slotRevisions.textBody }).from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, slotId), eq(s.slotRevisions.revision, revision))).get()?.body ?? null
}

/**
 * Pin each anchor to its target's current state and freeze a readable label. Targets must exist now. Frozen labels
 * copy canvas and setting text into memory, where agents read it, so they pass the same secret refusal as the input
 * text (the match is never echoed).
 */
export function resolveAnchors(tx: SpaceTx, inputs: readonly MemoryAnchorInput[]): MemoryAnchorSnapshot[] {
  const anchors = inputs.map(input => resolveAnchor(tx, input))
  const frozen = anchors.flatMap(anchor => [anchor.frozen.label, anchor.frozen.name, anchor.frozen.description, anchor.frozen.title])
  if (frozen.some(text => text && containsSecretLike(text))) throw VisError.of('invalid_params', MEMORY_REASONS.secretLike, {}, 'Linked content looks like a key or token; remove it and try again')
  return anchors
}

function resolveAnchor(tx: SpaceTx, input: MemoryAnchorInput): MemoryAnchorSnapshot {
  {
    const role = input.role ?? 'subject'
    const base = { role, optionIndex: input.optionIndex ?? null, targetKind: input.targetKind, targetId: input.targetId, quote: null } as const
    switch (input.targetKind) {
      case 'entity': {
        const entity = tx.select().from(s.entities).where(eq(s.entities.id, input.targetId)).get()
        if (!entity || entity.deletedAt !== null) throw missing(input)
        const cover = entity.refs[0]?.assetVersionId
        return { ...base, pinnedRevision: entity.revision, frozen: {
          label: clip(entity.name), kind: entity.kind, name: clip(entity.name), description: clip(entity.description, MEMORY_LIMITS.frozenDescription), ...(cover ? { coverAssetVersionId: cover } : {}),
        } }
      }
      case 'node': {
        const node = tx.select().from(s.nodes).where(eq(s.nodes.id, input.targetId)).get()
        if (!node || node.deletedAt !== null) throw missing(input)
        return { ...base, pinnedRevision: null, frozen: { label: clip(node.title ?? node.kind), kind: node.kind, ...(node.title ? { title: clip(node.title) } : {}) } }
      }
      case 'slot': {
        const live = liveSlot(tx, input.targetId)
        if (!live) throw missing(input)
        const revision = input.revision ?? live.slot.currentRevision
        const exists = revision > 0 && tx.select({ r: s.slotRevisions.revision }).from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, live.slot.id), eq(s.slotRevisions.revision, revision))).get()
        if (!exists) throw VisError.of('invalid_params', 'memory.anchor_revision', { slotId: input.targetId, revision }, 'An anchored slot version must exist')
        const title = live.node.title ?? live.node.kind
        return { ...base, pinnedRevision: revision, frozen: { label: clip(`${title} · ${live.slot.slotKey} r${revision}`), kind: live.slot.contentType, ...(live.node.title ? { title: clip(live.node.title) } : {}) } }
      }
      case 'asset_version': {
        const version = tx.select({ v: s.assetVersions, a: s.assets }).from(s.assetVersions).innerJoin(s.assets, eq(s.assets.id, s.assetVersions.assetId)).where(eq(s.assetVersions.id, input.targetId)).get()
        if (!version) throw missing(input)
        return { ...base, pinnedRevision: null, frozen: { label: clip(`${version.a.displayName ?? version.a.kind} v${version.v.version}`), kind: version.a.kind } }
      }
      case 'quote': {
        const live = liveSlot(tx, input.targetId)
        if (!live) throw missing(input)
        const body = live.slot.currentRevision > 0 ? currentText(tx, live.slot.id, live.slot.currentRevision) : null
        if (body === null || quoteMatches(body, input.quote!) !== 1) throw VisError.of('invalid_params', 'memory.anchor_quote', { slotId: input.targetId }, 'A quote anchor must match its manuscript exactly once')
        return { ...base, quote: input.quote!, pinnedRevision: null, frozen: { label: clip(`“${input.quote!.find}”`), kind: 'quote', ...(live.node.title ? { title: clip(live.node.title) } : {}) } }
      }
    }
  }
}

/** The anchor inputs that would pin the same targets again at their current state (the repair path). */
export function repinInputs(tx: SpaceTx, anchors: readonly MemoryAnchorSnapshot[]): MemoryAnchorInput[] {
  return anchors.map(anchor => {
    const input: MemoryAnchorInput = { role: anchor.role, targetKind: anchor.targetKind, targetId: anchor.targetId, ...(anchor.optionIndex !== null ? { optionIndex: anchor.optionIndex } : {}), ...(anchor.quote ? { quote: anchor.quote } : {}) }
    // A reference or rejected version is pinned on purpose: keep it while it still exists
    if (anchor.targetKind === 'slot' && anchor.role !== 'subject' && anchor.pinnedRevision !== null) {
      const kept = tx.select({ r: s.slotRevisions.revision }).from(s.slotRevisions).where(and(eq(s.slotRevisions.slotId, anchor.targetId), eq(s.slotRevisions.revision, anchor.pinnedRevision))).get()
      if (kept) input.revision = anchor.pinnedRevision
    }
    return input
  })
}


type AnchorHealth = { entryId: string; ordinal: number; stale: MemoryAnchorStale | null }

/**
 * Which anchors a targeted recheck reads. Omitted: every anchor of the scoped entries. With quoteSlots, quote anchors
 * are matched again only for those slots and every other quote keeps its stored state, so a layout move or a change
 * elsewhere never rescans manuscripts.
 */
export type HealthScope = { quoteSlots?: ReadonlySet<string> }

/**
 * Recompute anchor health with one set-based query per target kind over memory_anchors_target, then derive each
 * entry's condition. Returns the entries whose condition or any anchor state changed. Never touches content or status.
 */
export function refreshAnchorHealth(tx: SpaceTx, entryIds?: readonly string[], opts: HealthScope = {}): string[] {
  if (entryIds && !entryIds.length) return []
  const scope = entryIds ? sql`and a.entry_id in (${idList(entryIds)})` : sql``
  const read = (query: ReturnType<typeof sql>) => rows<AnchorHealth>(tx, ['entryId', 'ordinal', 'stale'], query)
  const health: AnchorHealth[] = [
    ...read(sql`select a.entry_id as entryId, a.ordinal, case
        when e.id is null or e.deleted_at is not null then 'gone'
        when a.role = 'subject' and e.revision is not a.pinned_revision then 'changed' end as stale
      from memory_anchors a left join entities e on e.id = a.target_id where a.target_kind = 'entity' ${scope}`),
    ...read(sql`select a.entry_id as entryId, a.ordinal, case when n.id is null or n.deleted_at is not null then 'gone' end as stale
      from memory_anchors a left join nodes n on n.id = a.target_id where a.target_kind = 'node' ${scope}`),
    ...read(sql`select a.entry_id as entryId, a.ordinal, case
        when sl.id is null or sl.deleted_at is not null or n.deleted_at is not null then 'gone'
        when a.role = 'subject' and sl.current_revision is not a.pinned_revision then 'changed'
        when a.role <> 'subject' and not exists (select 1 from slot_revisions r where r.slot_id = sl.id and r.revision = a.pinned_revision) then 'gone' end as stale
      from memory_anchors a left join slots sl on sl.id = a.target_id left join nodes n on n.id = sl.node_id where a.target_kind = 'slot' ${scope}`),
    ...read(sql`select a.entry_id as entryId, a.ordinal, case when v.id is null then 'gone' end as stale
      from memory_anchors a left join asset_versions v on v.id = a.target_id where a.target_kind = 'asset_version' ${scope}`),
  ]
  const quoteScope = opts.quoteSlots ? sql`and a.target_id in (${opts.quoteSlots.size ? idList([...opts.quoteSlots]) : sql`null`})` : sql``
  const quotes = rows<{ entryId: string; ordinal: number; quote: string | null; live: number; body: string | null }>(tx, ['entryId', 'ordinal', 'quote', 'live', 'body'], sql`select a.entry_id as entryId, a.ordinal, a.quote,
      (sl.id is not null and sl.deleted_at is null and n.deleted_at is null) as live, r.text_body as body
    from memory_anchors a left join slots sl on sl.id = a.target_id left join nodes n on n.id = sl.node_id
      left join slot_revisions r on r.slot_id = sl.id and r.revision = sl.current_revision
    where a.target_kind = 'quote' ${scope} ${quoteScope}`)
  for (const row of quotes) {
    let stale: MemoryAnchorStale | null = 'gone'
    if (row.live && row.quote) {
      const count = row.body === null ? 0 : quoteMatches(row.body, JSON.parse(row.quote) as MemoryQuote)
      stale = count === 1 ? null : count === 0 ? 'changed' : 'ambiguous'
    }
    health.push({ entryId: row.entryId, ordinal: row.ordinal, stale })
  }

  const stored = rows<AnchorHealth>(tx, ['entryId', 'ordinal', 'stale'], sql`select a.entry_id as entryId, a.ordinal, a.stale_reason as stale from memory_anchors a where 1 ${scope}`)
  const current = new Map(stored.map(row => [`${row.entryId}\0${row.ordinal}`, row.stale]))
  // Start from the stored state, so anchors this pass did not read (out-of-scope quotes) still count for their entry
  const states = new Map(current)
  const touched = new Set<string>()
  for (const row of health) {
    const key = `${row.entryId}\0${row.ordinal}`
    if ((current.get(key) ?? null) !== row.stale) {
      tx.update(s.memoryAnchors).set({ staleReason: row.stale }).where(and(eq(s.memoryAnchors.entryId, row.entryId), eq(s.memoryAnchors.ordinal, row.ordinal))).run()
      touched.add(row.entryId)
    }
    states.set(key, row.stale)
  }
  const byEntry = new Map<string, (MemoryAnchorStale | null)[]>()
  for (const row of stored) byEntry.set(row.entryId, [...(byEntry.get(row.entryId) ?? []), states.get(`${row.entryId}\0${row.ordinal}`) ?? null])
  const entries = entryIds
    ? tx.select({ id: s.memoryEntries.id, staleReason: s.memoryEntries.staleReason }).from(s.memoryEntries).where(sql`${s.memoryEntries.id} in (${idList(entryIds)})`).all()
    : tx.select({ id: s.memoryEntries.id, staleReason: s.memoryEntries.staleReason }).from(s.memoryEntries).all()
  for (const entry of entries) {
    const anchors = byEntry.get(entry.id) ?? []
    // Orphan quarantine: every anchor gone. Any other unhealthy anchor pauses the entry until the author repairs it.
    const next: MemoryStaleReason | null = !anchors.length ? null : anchors.every(stale => stale === 'gone') ? 'anchor_gone' : anchors.some(stale => stale !== null) ? 'anchor_changed' : null
    if (next !== entry.staleReason) {
      tx.update(s.memoryEntries).set({ staleReason: next }).where(eq(s.memoryEntries.id, entry.id)).run()
      touched.add(entry.id)
    }
  }
  return [...touched]
}
