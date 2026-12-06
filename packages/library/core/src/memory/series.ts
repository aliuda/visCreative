// RFC 0057 Phase 3: series memory. A project never reads series memory live: linking copies a published revision into
// the project as an ordinary entry pinned to that revision, and a newer series revision only raises a count until the
// author updates the copy. Every path here is an author action (UI only), mirroring series settings (RFC 0027).
import { VisError } from '@vis/domain'
import { MEMORY_REASONS, parseMemoryEntry, type MemoryAnchorSnapshot, type MemoryStatus, type MethodParams, type MethodResult, type RejectedOption, type SpaceSeries } from '@vis/protocol'
import { eq, fingerprint, isNotNull, seriesSchema, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'
import { seriesMemoryRevisionView, type SeriesLibrary, type SeriesMemoryContent, type SeriesMemoryRevision } from '../series-library'
import { assertNoSecret, assertRevision, changeEntry, confirmOnFirstWrite, emitEntry, entryRow, entryTexts, insertEntry, recordReferences, seriesContentKey, storedAnchors, type EntryRow } from './entries'

export type SeriesMemoryDeps = {
  libraries: SeriesLibrary
  series(): SpaceSeries | null
  spaceId: string
  // Test hook: runs after the series revision committed and before the project copy is pinned
  afterSeriesWrite?: () => void
}

const closed = (status: string) => status === 'superseded' || status === 'archived'

export function requireSeries(deps: SeriesMemoryDeps | undefined): { seriesId: string; name: string } {
  const series = deps?.series()
  if (!deps || !series) throw VisError.of('invalid_params', 'series.project_required', {}, 'This project does not belong to a series')
  return series
}

function linked(tx: SpaceTx, entryId: string) {
  const row = entryRow(tx, entryId)
  if (!row.seriesMemoryId || row.seriesRevision === null) throw VisError.of('invalid_params', MEMORY_REASONS.seriesRequired, { entryId }, 'The memory entry is not linked to a series')
  return row as EntryRow & { seriesMemoryId: string; seriesRevision: number }
}

/** The content a revision holds, parsed as an entry so a series copy passes the same checks as any author write. */
function revisionContent(revision: SeriesMemoryRevision) {
  const content = parseMemoryEntry({
    kind: revision.kind, title: revision.title, statement: revision.statement, rationale: revision.rationale,
    ...(revision.authorQuote !== null ? { authorQuote: revision.authorQuote } : {}), rejectedOptions: revision.rejectedOptions, scopeTags: revision.scopeTags,
  })
  assertNoSecret(entryTexts(content))
  return content
}

function pin(tx: SpaceTx, entryId: string, seriesMemoryId: string, seriesRevision: number, seriesBaseRevision: number) {
  tx.update(s.memoryEntries).set({ seriesMemoryId, seriesRevision, seriesBaseRevision }).where(eq(s.memoryEntries.id, entryId)).run()
}

/**
 * Where an option went in a new list: the option with the same label and reason, else the option with the same label,
 * and only when that match is one-to-one, unique in the old list and in the new one. Two identically worded old options
 * cannot both move onto one survivor; anything ambiguous or gone is dropped by the caller.
 */
function optionIndexIn(option: RejectedOption, before: readonly RejectedOption[], after: readonly RejectedOption[]): number | undefined {
  const matches = (list: readonly RejectedOption[], same: (other: RejectedOption) => boolean) => list.flatMap((other, index) => same(other) ? [index] : [])
  const exactly = (other: RejectedOption) => other.label === option.label && other.reason === option.reason
  const exact = matches(after, exactly)
  if (exact.length) return exact.length === 1 && matches(before, exactly).length === 1 ? exact[0] : undefined
  const labelled = (other: RejectedOption) => other.label === option.label
  const candidates = matches(after, labelled)
  return candidates.length === 1 && matches(before, labelled).length === 1 ? candidates[0] : undefined
}

/**
 * Rejected-option anchors are evidence for one option, and options have no ids, so an index would silently move a
 * reference onto a different choice when the series removes, inserts or reorders options. They follow their option by
 * content instead, and an anchor whose option is gone or cannot be matched unambiguously is dropped.
 */
export function remapRejectedAnchors(anchors: readonly MemoryAnchorSnapshot[], before: readonly RejectedOption[], after: readonly RejectedOption[]): MemoryAnchorSnapshot[] {
  return anchors.flatMap(anchor => {
    if (anchor.role !== 'rejected') return [anchor]
    const option = before[anchor.optionIndex ?? 0]
    const index = option ? optionIndexIn(option, before, after) : undefined
    return index === undefined ? [] : [{ ...anchor, optionIndex: index }]
  })
}

/**
 * Replace a copy's content with a series revision and pin it. Anchors are the project's own and stay; rejected-option
 * anchors follow their option (remapRejectedAnchors). Identical content and anchors write no revision.
 */
export function copyRevisionInto(tx: SpaceTx, row: EntryRow & { seriesMemoryId: string | null }, seriesMemoryId: string, revision: SeriesMemoryRevision, at: number): EntryRow {
  const content = revisionContent(revision)
  const stored = storedAnchors(tx, row.id)
  const anchors = remapRejectedAnchors(stored, row.rejectedOptions, content.kind === 'decision_log' ? content.rejectedOptions : [])
  const same = seriesContentKey({ ...content, authorQuote: content.authorQuote ?? null }) === seriesContentKey(row) && JSON.stringify(anchors) === JSON.stringify(stored)
  const next = same ? row : changeEntry(tx, row, { content, anchors }, { kind: 'user' }, at, `Copy series memory revision ${revision.revision}`)
  pin(tx, row.id, seriesMemoryId, revision.revision, next.revision)
  if (same) emitEntry(tx, row.id, at, { revision: row.revision })
  return entryRow(tx, row.id)
}

export function listSeriesMemory(db: SpaceDb, deps: SeriesMemoryDeps | undefined, params: MethodParams<'memory.seriesList'>): MethodResult<'memory.seriesList'> {
  const series = deps?.series()
  if (!deps || !series) return { series: null, items: [] }
  const links = db.select({ id: s.memoryEntries.id, seriesMemoryId: s.memoryEntries.seriesMemoryId, seriesRevision: s.memoryEntries.seriesRevision, status: s.memoryEntries.status })
    .from(s.memoryEntries).where(isNotNull(s.memoryEntries.seriesMemoryId)).all()
  const query = params.query?.trim().toLowerCase()
  return {
    series: { seriesId: series.seriesId, name: series.name },
    items: deps.libraries.memoryLatest(series.seriesId)
      .filter(row => (!params.kind || row.latest.kind === params.kind)
        && (!query || `${row.latest.title}\n${row.latest.statement}\n${row.latest.rationale}`.toLowerCase().includes(query)))
      .map(row => {
        // An open copy wins over a superseded or archived one
        const copies = links.filter(link => link.seriesMemoryId === row.entry.id)
        const link = copies.find(copy => !closed(copy.status)) ?? copies[0]
        return { seriesMemoryId: row.entry.id, kind: row.latest.kind, latest: seriesMemoryRevisionView(row.latest),
          ...(link && link.seriesRevision !== null ? { linkedEntryId: link.id, linkedRevision: link.seriesRevision } : {}) }
      }),
  }
}

/** Link: an open copy of the same series memory is returned as is; otherwise the latest revision becomes a new entry. */
export function linkSeriesMemory(tx: SpaceTx, deps: SeriesMemoryDeps | undefined, params: MethodParams<'memory.linkSeries'>, at: number): string {
  const { seriesId } = requireSeries(deps)
  const open = tx.select().from(s.memoryEntries).where(eq(s.memoryEntries.seriesMemoryId, params.seriesMemoryId)).all().find(row => !closed(row.status))
  if (open) return open.id
  const latest = deps!.libraries.memoryRevision(seriesId, params.seriesMemoryId)
  const content = revisionContent(latest)
  const status: MemoryStatus = params.status ?? (content.kind === 'do_not' ? 'pinned' : 'active')
  // Using series memory is an author write like any create: a native project's first one confirms its memory, so Agents
  // see the copy and the prefix admission runs; imported entries still waiting for confirmation stay hidden
  confirmOnFirstWrite(tx, at)
  const row = insertEntry(tx, { content, status, origin: 'author' }, { kind: 'user' }, at)
  pin(tx, row.id, params.seriesMemoryId, latest.revision, row.revision)
  if (status === 'pinned') recordReferences(tx, [row.id], at, 'referenced')
  return row.id
}

export function seriesMemoryDiff(tx: SpaceTx, deps: SeriesMemoryDeps | undefined, entryId: string) {
  const { seriesId } = requireSeries(deps)
  const row = linked(tx, entryId)
  return {
    pinned: seriesMemoryRevisionView(deps!.libraries.memoryRevision(seriesId, row.seriesMemoryId, row.seriesRevision)),
    latest: seriesMemoryRevisionView(deps!.libraries.memoryRevision(seriesId, row.seriesMemoryId)),
  }
}

/** Update copies the latest revision; reset copies the pinned one again and never pulls a newer one. */
export function replaceFromSeries(tx: SpaceTx, deps: SeriesMemoryDeps | undefined, params: MethodParams<'memory.resetToSeries'> & { expectedSeriesRevision?: number }, reset: boolean, at: number): string {
  const { seriesId } = requireSeries(deps)
  const row = linked(tx, params.entryId)
  assertRevision(row, params.expectedRevision)
  if (closed(row.status)) throw VisError.of('invalid_transition', 'memory.target_closed', { entryId: row.id }, 'The memory entry is superseded or archived')
  const revision = deps!.libraries.memoryRevision(seriesId, row.seriesMemoryId, reset ? row.seriesRevision : undefined)
  // Update applies the revision the author compared, never a newer one published in between (the contract requires it)
  if (!reset && revision.revision !== params.expectedSeriesRevision) {
    throw VisError.of('revision_conflict', MEMORY_REASONS.seriesMoved, { seriesRevision: revision.revision }, 'The series has a newer revision than the one compared; compare again')
  }
  copyRevisionInto(tx, row, row.seriesMemoryId, revision, at)
  return row.id
}

/**
 * Publish commits the series revision and its receipt first (series database, immediate transaction), then pins the
 * project copy in the caller's project transaction. If the project write fails after the series commit, a retry with
 * the same requestId finds the receipt and only pins; a changed payload under that requestId is refused before the
 * entry revision is checked. A first publish also leaves a provenance receipt for this project, entry and revision, so
 * a retry under a fresh requestId (the dialog closed and reopened) recovers that series memory instead of adding a twin.
 * Overwrite and take-series are answers to one conflict: they need the pin the conflict was shown for and never create
 * a series memory.
 */
export function publishSeriesMemory(tx: SpaceTx, deps: SeriesMemoryDeps | undefined, params: MethodParams<'memory.publish'>, at: number): { entryId: string; seriesMemoryId: string; seriesRevision: number } {
  const { seriesId } = requireSeries(deps)
  const libraries = deps!.libraries
  const row = entryRow(tx, params.entryId)
  const fp = fingerprint('memory.publish', { ...params, spaceId: deps!.spaceId })
  const known = libraries.open(seriesId).db.select().from(seriesSchema.seriesMemoryPublishRequests)
    .where(eq(seriesSchema.seriesMemoryPublishRequests.requestId, params.requestId)).get()
  if (known && known.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', {}, 'Publication request has different content')
  assertRevision(row, params.expectedRevision)
  if (closed(row.status)) throw VisError.of('invalid_transition', 'memory.target_closed', { entryId: row.id }, 'The memory entry is superseded or archived')
  if (params.resolve && (!row.seriesMemoryId || row.seriesMemoryId !== params.seriesMemoryId)) {
    throw VisError.of('revision_conflict', MEMORY_REASONS.seriesRequired, { entryId: row.id }, 'The series copy this choice was made for is gone; compare again')
  }
  if (!known && row.seriesMemoryId) {
    const latest = libraries.memoryRevision(seriesId, row.seriesMemoryId)
    if (params.resolve === 'takeSeries') {
      copyRevisionInto(tx, row, row.seriesMemoryId, latest, at)
      return { entryId: row.id, seriesMemoryId: row.seriesMemoryId, seriesRevision: latest.revision }
    }
    if (latest.revision > (row.seriesRevision ?? 0) && !params.resolve) {
      throw VisError.of('revision_conflict', MEMORY_REASONS.seriesMoved, { seriesRevision: latest.revision }, 'The series has a newer revision; choose which version to keep')
    }
  }
  let published = known ? { seriesMemoryId: known.seriesMemoryId, revision: known.revision } : undefined
  if (!published) {
    const content: SeriesMemoryContent = { kind: row.kind, title: row.title, statement: row.statement, rationale: row.rationale, authorQuote: row.authorQuote,
      rejectedOptions: row.rejectedOptions, scopeTags: row.scopeTags }
    // Series memory reaches every episode, so it passes the secret check again even though the entry did once
    assertNoSecret([content.title, content.statement, content.rationale, content.authorQuote, ...content.rejectedOptions.flatMap(option => [option.label, option.reason]), ...content.scopeTags])
    published = libraries.publishMemory(seriesId, { requestId: params.requestId, fingerprint: fp, content, spaceId: deps!.spaceId,
      ...(row.seriesMemoryId ? { seriesMemoryId: row.seriesMemoryId } : { provenanceKey: `memory-first:${deps!.spaceId}:${row.id}:${row.revision}` }) })
    deps!.afterSeriesWrite?.()
  }
  // A revision marks the publication in the entry's history and keeps a concurrent publish of the old revision out
  const next = changeEntry(tx, row, {}, { kind: 'user' }, at, `Publish memory as series revision ${published.revision}`)
  pin(tx, row.id, published.seriesMemoryId, published.revision, next.revision)
  return { entryId: row.id, seriesMemoryId: published.seriesMemoryId, seriesRevision: published.revision }
}

/**
 * Leaving a series keeps every copy's content and drops only the pin, in the detach transaction. Each copy gets a new
 * revision, so a decision prepared against the old pin (a pending publish choice) fails its revision check instead of
 * reaching the next series.
 */
export function detachSeriesMemory(tx: SpaceTx, at: number) {
  const pinned = tx.select({ id: s.memoryEntries.id }).from(s.memoryEntries).where(isNotNull(s.memoryEntries.seriesMemoryId)).all()
  if (!pinned.length) return
  tx.update(s.memoryEntries).set({ seriesMemoryId: null, seriesRevision: null, seriesBaseRevision: null }).run()
  for (const { id } of pinned) changeEntry(tx, entryRow(tx, id), {}, { kind: 'user' }, at, 'Leave the series: keep the content, drop the series pin')
}
