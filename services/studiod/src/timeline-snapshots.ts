// RFC 0024 named snapshots (#45). Snapshots are stored in timeline_snapshots, apart from slot_revisions: creating,
// renaming or deleting one never writes a revision, an operation or an undo entry. Restore is the caller's own
// timeline.set, so it goes through the normal revision check and becomes one ordinary, undoable edit.
import { validateTimeline } from '@vis/canvas-core'
import { ulid, VisError } from '@vis/domain'
import {
  BLOCKING_SNAPSHOT_ISSUES, TIMELINE_SNAPSHOT_LIMITS, timelineDocStats,
  type MethodParams, type MethodResult, type TimelineDoc, type TimelineSnapshotIssue, type TimelineSnapshotSummary,
} from '@vis/protocol'
import { and, appendEvent, desc, eq, isNull, runIdempotent, spaceSchema as s, type SpaceDb, type SpaceTx } from '@vis/storage'

type Row = typeof s.timelineSnapshots.$inferSelect
/** Who is asking. An Agent's `authorize` runs inside the write transaction (its session is still unarchived). */
export type SnapshotActor = { kind: 'user' } | { kind: 'agent'; authorize(tx: SpaceTx): void }

const EMPTY: TimelineDoc = { version: 1, tracks: [] }
// Names compare as the author reads them: trimmed by the schema, then case and Unicode form folded
const nameKey = (name: string) => name.normalize('NFC').toLocaleLowerCase('en')

function summary(row: Row): TimelineSnapshotSummary {
  return {
    snapshotId: row.id, slotId: row.slotId, name: row.name, note: row.note, sourceRevision: row.sourceRevision, actorKind: row.actorKind,
    createdAt: row.createdAt, updatedAt: row.updatedAt, ...timelineDocStats(row.timelineDoc),
  }
}

/** A live timeline slot and its node; snapshots of a deleted timeline are kept for undo but not served. */
function timelineSlot(tx: SpaceTx, slotId: string) {
  const row = tx.select({ slot: s.slots, nodeDeletedAt: s.nodes.deletedAt }).from(s.slots).innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
    .where(and(eq(s.slots.id, slotId), isNull(s.slots.deletedAt))).get()
  if (!row || row.nodeDeletedAt !== null) throw VisError.of('not_found', 'canvas.slot_not_found', { slotId }, 'The timeline slot does not exist or has been deleted')
  if (row.slot.contentType !== 'timeline') throw VisError.of('invalid_params', 'timeline.slot_required', {}, 'Timeline snapshots require a timeline slot. See guide "timeline".')
  return row.slot
}

function currentDoc(tx: SpaceTx, slot: { id: string; currentRevision: number }): TimelineDoc {
  if (!slot.currentRevision) return EMPTY
  const revision = tx.select({ doc: s.slotRevisions.timelineDoc }).from(s.slotRevisions)
    .where(and(eq(s.slotRevisions.slotId, slot.id), eq(s.slotRevisions.revision, slot.currentRevision))).get()
  return revision?.doc ?? EMPTY
}

export function snapshotRow(tx: SpaceTx, snapshotId: string) {
  const row = tx.select().from(s.timelineSnapshots).where(eq(s.timelineSnapshots.id, snapshotId)).get()
  if (!row) throw VisError.of('not_found', 'timeline.snapshot_not_found', { snapshotId }, 'The timeline snapshot does not exist')
  const slot = timelineSlot(tx, row.slotId)
  return { row, slot }
}

function assertUniqueName(tx: SpaceTx, slotId: string, name: string, except?: string) {
  const key = nameKey(name)
  const taken = tx.select({ id: s.timelineSnapshots.id, name: s.timelineSnapshots.name }).from(s.timelineSnapshots).where(eq(s.timelineSnapshots.slotId, slotId)).all()
    .some(other => other.id !== except && nameKey(other.name) === key)
  if (taken) throw VisError.of('invalid_params', 'timeline.snapshot_name_taken', { name }, 'This timeline already has a snapshot with that name')
}

/** Only the author changes the author's snapshots; an Agent may tidy up the ones an Agent saved. */
function assertWritable(row: Row, actor: SnapshotActor) {
  if (actor.kind === 'agent' && row.actorKind !== 'agent') throw VisError.of('forbidden', 'timeline.snapshot_author_owned', { snapshotId: row.id }, 'Only the author can rename or delete a snapshot the author saved')
}

const noteOf = (note: string | null | undefined) => note ? note : null

function changed(tx: SpaceTx, row: Pick<Row, 'id' | 'slotId'>, at: number, deleted = false) {
  appendEvent(tx, { type: 'timeline.snapshotChanged', entityType: 'timelineSnapshot', entityId: row.id, payload: { slotId: row.slotId, snapshotId: row.id, ...(deleted ? { deleted: true } : {}) } }, at)
}

/**
 * What would stop this document from restoring as it was saved, checked against the project now. Sources and fonts
 * are named per clip; anything else timeline.set refuses surfaces once as invalid with its reason.
 */
export function snapshotIssues(tx: SpaceTx, doc: TimelineDoc, timelineNodeId: string, files: SnapshotFiles = {}): TimelineSnapshotIssue[] {
  const issues: TimelineSnapshotIssue[] = []
  // Each distinct blob is checked once; export would refuse the same missing files (hosting render.ts)
  const present = new Map<string, boolean>()
  const onDisk = (hash: string) => {
    if (!files.blobExists) return true
    let found = present.get(hash)
    if (found === undefined) present.set(hash, found = files.blobExists(hash))
    return found
  }
  for (const track of doc.tracks) for (const clip of track.clips) {
    const { nodeId, assetVersionId } = clip.source
    const node = tx.select({ deletedAt: s.nodes.deletedAt }).from(s.nodes).where(eq(s.nodes.id, nodeId)).get()
    const version = tx.select({ blobHash: s.assetVersions.blobHash }).from(s.assetVersions).where(eq(s.assetVersions.id, assetVersionId)).get()
    // A database row whose file is gone restores into a timeline that cannot preview or export, so it blocks too
    if (!node || !version || !onDisk(version.blobHash)) { issues.push({ kind: 'source_missing', clipId: clip.id, nodeId, assetVersionId }); continue }
    if (node.deletedAt !== null) { issues.push({ kind: 'source_deleted', clipId: clip.id, nodeId, assetVersionId }); continue }
    const current = tx.select({ assetVersionId: s.slotRevisions.assetVersionId }).from(s.slots)
      .innerJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
      .where(and(eq(s.slots.nodeId, nodeId), eq(s.slots.slotKey, 'main'))).get()
    if (current?.assetVersionId && current.assetVersionId !== assetVersionId) issues.push({ kind: 'version_changed', clipId: clip.id, nodeId, assetVersionId })
  }
  for (const track of doc.textTracks ?? []) for (const clip of track.clips) {
    const font = clip.style.font
    if (!font || !('assetVersionId' in font)) continue
    const asset = tx.select({ kind: s.assets.kind, blobHash: s.assetVersions.blobHash }).from(s.assetVersions).innerJoin(s.assets, eq(s.assets.id, s.assetVersions.assetId))
      .where(eq(s.assetVersions.id, font.assetVersionId)).get()
    if (asset?.kind !== 'font' || !onDisk(asset.blobHash)) issues.push({ kind: 'font_missing', clipId: clip.id, assetVersionId: font.assetVersionId })
  }
  if (!issues.some(issue => BLOCKING_SNAPSHOT_ISSUES.has(issue.kind))) {
    try { validateTimeline(tx, doc, timelineNodeId) } catch (error) {
      if (!(error instanceof VisError)) throw error
      const reason = error.details?.reason
      issues.push({ kind: 'invalid', ...(typeof reason === 'string' ? { reason } : {}) })
    }
  }
  return issues
}

/**
 * How the service sees the project's files. Without blobExists only database records are checked, as in tests that
 * never write blobs; studiod always passes it.
 */
export type SnapshotFiles = { blobExists?(blobHash: string): boolean }

export function createTimelineSnapshotService(db: SpaceDb, now = Date.now, files: SnapshotFiles = {}) {
  return {
    create(params: MethodParams<'timeline.snapshotCreate'>, actor: SnapshotActor): MethodResult<'timeline.snapshotCreate'> {
      return runIdempotent(db, { requestId: params.requestId, method: 'timeline.snapshotCreate', params: { ...params, actor: actor.kind } }, tx => {
        if (actor.kind === 'agent') actor.authorize(tx)
        const slot = timelineSlot(tx, params.slotId)
        // A supplied draft must be one timeline.set would accept, so a restore can never be refused for its shape.
        if (params.doc) validateTimeline(tx, params.doc, slot.nodeId)
        const existing = tx.select({ id: s.timelineSnapshots.id }).from(s.timelineSnapshots).where(eq(s.timelineSnapshots.slotId, slot.id)).all()
        if (existing.length >= TIMELINE_SNAPSHOT_LIMITS.perTimeline) {
          throw VisError.of('invalid_params', 'timeline.snapshot_limit', { limit: TIMELINE_SNAPSHOT_LIMITS.perTimeline }, `A timeline keeps at most ${TIMELINE_SNAPSHOT_LIMITS.perTimeline} snapshots; delete one first`)
        }
        assertUniqueName(tx, slot.id, params.name)
        const at = now()
        const row: Row = {
          id: `timelineSnapshot_${ulid(at)}`, slotId: slot.id, name: params.name, note: noteOf(params.note), timelineDoc: params.doc ?? currentDoc(tx, slot),
          sourceRevision: slot.currentRevision, actorKind: actor.kind, createdAt: at, updatedAt: at,
        }
        tx.insert(s.timelineSnapshots).values(row).run()
        changed(tx, row, at)
        return summary(row)
      }, now)
    },
    list(params: MethodParams<'timeline.snapshotList'>): MethodResult<'timeline.snapshotList'> {
      return db.transaction(tx => {
        const slot = timelineSlot(tx, params.slotId)
        const rows = tx.select().from(s.timelineSnapshots).where(eq(s.timelineSnapshots.slotId, slot.id))
          .orderBy(desc(s.timelineSnapshots.createdAt), desc(s.timelineSnapshots.id)).all()
        return { snapshots: rows.map(summary), limit: TIMELINE_SNAPSHOT_LIMITS.perTimeline }
      })
    },
    get(params: MethodParams<'timeline.snapshotGet'>): MethodResult<'timeline.snapshotGet'> {
      return db.transaction(tx => {
        const { row, slot } = snapshotRow(tx, params.snapshotId)
        const issues = snapshotIssues(tx, row.timelineDoc, slot.nodeId, files)
        return { ...summary(row), doc: row.timelineDoc, issues, restorable: !issues.some(issue => BLOCKING_SNAPSHOT_ISSUES.has(issue.kind)) }
      })
    },
    rename(params: MethodParams<'timeline.snapshotRename'>, actor: SnapshotActor): MethodResult<'timeline.snapshotRename'> {
      return db.transaction(tx => {
        if (actor.kind === 'agent') actor.authorize(tx)
        const { row } = snapshotRow(tx, params.snapshotId)
        assertWritable(row, actor)
        assertUniqueName(tx, row.slotId, params.name, row.id)
        const note = params.note === undefined ? row.note : noteOf(params.note)
        if (row.name === params.name && row.note === note) return summary(row)
        const next: Row = { ...row, name: params.name, note, updatedAt: now() }
        tx.update(s.timelineSnapshots).set({ name: next.name, note: next.note, updatedAt: next.updatedAt }).where(eq(s.timelineSnapshots.id, row.id)).run()
        changed(tx, next, next.updatedAt)
        return summary(next)
      }, { behavior: 'immediate' })
    },
    delete(params: MethodParams<'timeline.snapshotDelete'>, actor: SnapshotActor): MethodResult<'timeline.snapshotDelete'> {
      return db.transaction(tx => {
        if (actor.kind === 'agent') actor.authorize(tx)
        const { row } = snapshotRow(tx, params.snapshotId)
        assertWritable(row, actor)
        tx.delete(s.timelineSnapshots).where(eq(s.timelineSnapshots.id, row.id)).run()
        changed(tx, row, now(), true)
        return { snapshotId: row.id, deleted: true as const }
      }, { behavior: 'immediate' })
    },
  }
}
export type TimelineSnapshotService = ReturnType<typeof createTimelineSnapshotService>
