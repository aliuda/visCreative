import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAssetStore } from '@vis/assets'
import { createCanvasService, readNodes, type CanvasService } from '@vis/canvas-core'
import { VisError } from '@vis/domain'
import { METHODS, TIMELINE_SNAPSHOT_LIMITS, type TimelineDoc } from '@vis/protocol'
import { eq, openSpaceDb, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createTimelineSnapshotService, type TimelineSnapshotService } from './timeline-snapshots'

const user = { kind: 'user' } as const
const agent = { kind: 'agent', authorize: () => {} } as const
let dir: string
let db: SpaceDb
let canvas: CanvasService
let snapshots: TimelineSnapshotService
let clock = 1_000
let n = 0
const rid = () => `req_${++n}`

async function project() {
  const assets = createAssetStore({ blobsDir: join(dir, 'blobs') })
  const v1 = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('frame one')), kind: 'image', mime: 'image/png', origin: 'import', width: 640, height: 360 })
  const v2 = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('frame two')), kind: 'image', mime: 'image/png', origin: 'import', assetId: v1.assetId, width: 640, height: 360 })
  const font = assets.registerVersion(db, { staged: await assets.stageBytes(Buffer.from('font bytes')), kind: 'font', mime: 'font/ttf', origin: 'import', fontFamily: 'Snapshot Sans' })
  const { image, tl } = canvas.apply(user, { requestId: rid(), ops: [
    { op: 'node.create', tempId: 'image', kind: 'image', x: 0, y: 0, w: 100, h: 100, content: { assetVersionId: v1.assetVersionId } },
    { op: 'node.create', tempId: 'tl', kind: 'timeline', x: 200, y: 0, w: 100, h: 100 },
  ] }).idMap
  const timeline = readNodes(db, [tl!])[0]!
  const slot = timeline.slots[0]!
  const doc = (outMs = 3000): TimelineDoc => ({
    version: 1,
    tracks: [{ id: 'v', kind: 'video', muted: false, volume: 1, clips: [{ id: 'c1', source: { nodeId: image!, assetVersionId: v1.assetVersionId }, startMs: 0, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 }] }],
    textTracks: [{ id: 't', hidden: false, clips: [{ id: 'x1', startMs: 0, durationMs: 1000, text: 'Dawn', style: { preset: 'subtitle', position: 'bottom', font: { assetVersionId: font.assetVersionId } }, fadeInMs: 0, fadeOutMs: 0 }] }],
  })
  canvas.apply(user, { requestId: rid(), ops: [{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc: doc() }] })
  return { imageId: image!, timelineId: tl!, slotId: slot.slotId, v1, v2, font, doc, assets }
}

/** Everything restore and undo depend on: if a snapshot call changed any of these, I1 would be broken. */
const history = () => ({
  revisions: db.select().from(s.slotRevisions).all(),
  slots: db.select().from(s.slots).all(),
  operations: db.select().from(s.operations).all(),
  undo: db.select().from(s.undoEntries).all(),
})

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-snapshots-'))
  db = openSpaceDb(join(dir, 'space.db'))
  clock = 1_000
  canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  snapshots = createTimelineSnapshotService(db, () => clock++)
})
afterEach(() => {
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('timeline snapshots (RFC 0024 #45)', () => {
  it('migrates an additive table with a slot-ordered index and a cascading slot reference', () => {
    const columns = db.$client.prepare(`SELECT name FROM pragma_table_info('timeline_snapshots') ORDER BY cid`).pluck().all()
    expect(columns).toEqual(['id', 'slot_id', 'name', 'note', 'timeline_doc', 'source_revision', 'actor_kind', 'created_at', 'updated_at'])
    expect(db.$client.prepare(`SELECT "table", on_delete FROM pragma_foreign_key_list('timeline_snapshots')`).all()).toEqual([{ table: 'slots', on_delete: 'CASCADE' }])
    expect(db.$client.prepare(`SELECT name FROM pragma_index_list('timeline_snapshots') WHERE origin = 'c'`).pluck().all()).toEqual(['timeline_snapshots_slot_created'])
    expect(db.$client.prepare(`SELECT name FROM pragma_index_info('timeline_snapshots_slot_created') ORDER BY seqno`).pluck().all()).toEqual(['slot_id', 'created_at'])
  })

  it('saves the current revision or a draft without touching revisions, operations or undo (I1)', async () => {
    const { slotId, doc } = await project()
    const before = history()
    const saved = snapshots.create({ requestId: rid(), slotId, name: 'Rough cut' }, user)
    expect(saved).toMatchObject({ slotId, name: 'Rough cut', note: null, sourceRevision: 2, actorKind: 'user', durationMs: 3000, clipCount: 1, textCount: 1 })
    // The gateway hands services the parsed params, which trim the name and note
    const draft = snapshots.create(METHODS['timeline.snapshotCreate'].params.parse({ requestId: rid(), slotId, name: ' Tighter ', note: '  shorter opening  ', doc: doc(2000) }), user)
    expect(draft).toMatchObject({ name: 'Tighter', note: 'shorter opening', sourceRevision: 2, durationMs: 2000 })
    expect(snapshots.get({ snapshotId: saved.snapshotId }).doc).toEqual(doc())
    expect(snapshots.get({ snapshotId: draft.snapshotId }).doc.tracks[0]!.clips[0]!.outMs).toBe(2000)
    snapshots.rename({ snapshotId: saved.snapshotId, name: 'First cut' }, user)
    snapshots.delete({ snapshotId: draft.snapshotId }, user)
    expect(history()).toEqual(before)
  })

  it('lists newest first and emits one change event per write', async () => {
    const { slotId } = await project()
    const first = snapshots.create({ requestId: rid(), slotId, name: 'A' }, user)
    const second = snapshots.create({ requestId: rid(), slotId, name: 'B' }, user)
    expect(snapshots.list({ slotId })).toEqual({ snapshots: [second, first], limit: TIMELINE_SNAPSHOT_LIMITS.perTimeline })
    snapshots.rename({ snapshotId: first.snapshotId, name: 'A2', note: 'kept' }, user)
    // Renaming to the same name and note writes nothing
    snapshots.rename({ snapshotId: first.snapshotId, name: 'A2' }, user)
    snapshots.delete({ snapshotId: second.snapshotId }, user)
    const events = db.select().from(s.events).where(eq(s.events.type, 'timeline.snapshotChanged')).all()
    expect(events.map(event => event.payload)).toEqual([
      { slotId, snapshotId: first.snapshotId }, { slotId, snapshotId: second.snapshotId }, { slotId, snapshotId: first.snapshotId },
      { slotId, snapshotId: second.snapshotId, deleted: true },
    ])
    expect(snapshots.list({ slotId }).snapshots.map(item => [item.name, item.note])).toEqual([['A2', 'kept']])
    // Omitted note keeps it, null and empty clear it
    expect(snapshots.rename({ snapshotId: first.snapshotId, name: 'A3' }, user).note).toBe('kept')
    expect(snapshots.rename({ snapshotId: first.snapshotId, name: 'A3', note: '' }, user).note).toBeNull()
  })

  it('replays an identical retry and refuses a reused requestId with different content', async () => {
    const { slotId } = await project()
    const first = snapshots.create({ requestId: 'same', slotId, name: 'Once' }, user)
    expect(snapshots.create({ requestId: 'same', slotId, name: 'Once' }, user)).toEqual(first)
    expect(() => snapshots.create({ requestId: 'same', slotId, name: 'Other' }, user)).toThrow(expect.objectContaining({ code: 'idempotency_conflict' }))
    expect(snapshots.list({ slotId }).snapshots).toHaveLength(1)
  })

  it('validates names and notes in the contract and refuses duplicate names per timeline (CE3)', async () => {
    const { slotId } = await project()
    const params = METHODS['timeline.snapshotCreate'].params
    expect(params.safeParse({ requestId: 'r', slotId, name: '   ' }).success).toBe(false)
    expect(params.safeParse({ requestId: 'r', slotId, name: 'x'.repeat(81) }).success).toBe(false)
    expect(params.safeParse({ requestId: 'r', slotId, name: 'x'.repeat(80) }).success).toBe(true)
    expect(params.safeParse({ requestId: 'r', slotId, name: 'ok', note: 'x'.repeat(281) }).success).toBe(false)
    expect(params.parse({ requestId: 'r', slotId, name: '  Padded  ' }).name).toBe('Padded')
    const saved = snapshots.create({ requestId: rid(), slotId, name: 'Final' }, user)
    expect(() => snapshots.create({ requestId: rid(), slotId, name: 'final' }, user)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.snapshot_name_taken' }) }))
    const other = snapshots.create({ requestId: rid(), slotId, name: 'Alt' }, user)
    expect(() => snapshots.rename({ snapshotId: other.snapshotId, name: 'FINAL' }, user)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.snapshot_name_taken' }) }))
    // Changing only the case of its own name is allowed
    expect(snapshots.rename({ snapshotId: saved.snapshotId, name: 'FINAL' }, user).name).toBe('FINAL')
  })

  it('refuses the snapshot past the cap without evicting any (I3)', async () => {
    const { slotId } = await project()
    for (let i = 0; i < TIMELINE_SNAPSHOT_LIMITS.perTimeline; i++) snapshots.create({ requestId: rid(), slotId, name: `Take ${i}` }, user)
    const error = (() => { try { snapshots.create({ requestId: rid(), slotId, name: 'One more' }, user) } catch (e) { return e } })()
    expect(error).toBeInstanceOf(VisError)
    expect(error).toMatchObject({ code: 'invalid_params', details: { reason: 'timeline.snapshot_limit', params: { limit: 50 } } })
    const listed = snapshots.list({ slotId }).snapshots
    expect(listed).toHaveLength(50)
    expect(listed.at(-1)!.name).toBe('Take 0')
  })

  it('refuses a draft timeline.set would refuse, and non-timeline or deleted slots', async () => {
    const { slotId, doc, imageId } = await project()
    const broken = doc()
    broken.tracks[0]!.clips[0]!.source.assetVersionId = 'assetVersion_missing'
    expect(() => snapshots.create({ requestId: rid(), slotId, name: 'Broken', doc: broken }, user)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.source_missing' }) }))
    const imageSlot = readNodes(db, [imageId])[0]!.slots[0]!.slotId
    expect(() => snapshots.list({ slotId: imageSlot })).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.slot_required' }) }))
    expect(() => snapshots.get({ snapshotId: 'timelineSnapshot_none' })).toThrow(expect.objectContaining({ code: 'not_found' }))
  })

  it('keeps snapshots while a timeline is soft-deleted and cascades when the slot row goes (I3)', async () => {
    const { slotId, timelineId } = await project()
    const saved = snapshots.create({ requestId: rid(), slotId, name: 'Keep' }, user)
    canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: timelineId }] })
    expect(() => snapshots.list({ slotId })).toThrow(expect.objectContaining({ code: 'not_found' }))
    canvas.undo({ requestId: rid() })
    expect(snapshots.list({ slotId }).snapshots.map(item => item.snapshotId)).toEqual([saved.snapshotId])
    db.delete(s.slotRevisions).where(eq(s.slotRevisions.slotId, slotId)).run()
    db.delete(s.slots).where(eq(s.slots.id, slotId)).run()
    expect(db.select().from(s.timelineSnapshots).all()).toEqual([])
  })

  it('reports deleted sources and changed versions without blocking, and missing sources and fonts as blocking (CE3)', async () => {
    const { slotId, imageId, v2, doc } = await project()
    const saved = snapshots.create({ requestId: rid(), slotId, name: 'Before' }, user)
    expect(snapshots.get({ snapshotId: saved.snapshotId })).toMatchObject({ issues: [], restorable: true })

    const imageSlot = readNodes(db, [imageId])[0]!.slots[0]!
    canvas.apply(user, { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId: imageSlot.slotId, assetVersionId: v2.assetVersionId, expectedRevision: imageSlot.revision }] })
    expect(snapshots.get({ snapshotId: saved.snapshotId })).toMatchObject({ issues: [{ kind: 'version_changed', clipId: 'c1', nodeId: imageId }], restorable: true })

    canvas.apply(user, { requestId: rid(), ops: [{ op: 'node.delete', nodeId: imageId }] })
    expect(snapshots.get({ snapshotId: saved.snapshotId })).toMatchObject({ issues: [{ kind: 'source_deleted', clipId: 'c1', nodeId: imageId }], restorable: true })

    // A row whose sources are gone (as an imported or hand-edited database could hold) blocks restore
    const gone = doc()
    gone.tracks[0]!.clips[0]!.source = { nodeId: 'node_gone', assetVersionId: 'assetVersion_gone' }
    gone.textTracks![0]!.clips[0]!.style.font = { assetVersionId: 'assetVersion_font_gone' }
    db.insert(s.timelineSnapshots).values({ id: 'timelineSnapshot_gone', slotId, name: 'Gone', note: null, timelineDoc: gone, sourceRevision: 1, actorKind: 'user', createdAt: 1, updatedAt: 1 }).run()
    expect(snapshots.get({ snapshotId: 'timelineSnapshot_gone' })).toMatchObject({
      issues: [
        { kind: 'source_missing', clipId: 'c1', nodeId: 'node_gone', assetVersionId: 'assetVersion_gone' },
        { kind: 'font_missing', clipId: 'x1', assetVersionId: 'assetVersion_font_gone' },
      ],
      restorable: false,
    })
  })

  it('blocks restore when a pinned media or font file is gone from disk, checking each blob once (CE3)', async () => {
    const { slotId, v1, font, assets } = await project()
    const checked: string[] = []
    const files = createTimelineSnapshotService(db, () => clock++, { blobExists: hash => { checked.push(hash); return existsSync(assets.blobPath(hash)) } })
    const doubled = snapshots.get({ snapshotId: snapshots.create({ requestId: rid(), slotId, name: 'Before' }, user).snapshotId })
    expect(files.get({ snapshotId: doubled.snapshotId })).toMatchObject({ issues: [], restorable: true })
    expect(checked).toHaveLength(2)
    const before = history()
    const blob = (assetVersionId: string) => assets.blobPath(db.select().from(s.assetVersions).where(eq(s.assetVersions.id, assetVersionId)).get()!.blobHash)
    // The rows stay; only the media file goes
    rmSync(blob(v1.assetVersionId))
    expect(files.get({ snapshotId: doubled.snapshotId })).toMatchObject({ issues: [{ kind: 'source_missing', clipId: 'c1', assetVersionId: v1.assetVersionId }], restorable: false })
    rmSync(blob(font.assetVersionId))
    expect(files.get({ snapshotId: doubled.snapshotId })).toMatchObject({
      issues: [{ kind: 'source_missing', clipId: 'c1' }, { kind: 'font_missing', clipId: 'x1', assetVersionId: font.assetVersionId }], restorable: false,
    })
    // Reading a snapshot never writes the timeline
    expect(history()).toEqual(before)
  })

  it('lets an Agent save and tidy its own snapshots but never the author’s', async () => {
    const { slotId } = await project()
    const mine = snapshots.create({ requestId: rid(), slotId, name: 'Author pick' }, user)
    const theirs = snapshots.create({ requestId: rid(), slotId, name: 'Agent option' }, agent)
    expect(theirs.actorKind).toBe('agent')
    for (const call of [() => snapshots.rename({ snapshotId: mine.snapshotId, name: 'Renamed' }, agent), () => snapshots.delete({ snapshotId: mine.snapshotId }, agent)]) {
      expect(call).toThrow(expect.objectContaining({ code: 'forbidden', details: expect.objectContaining({ reason: 'timeline.snapshot_author_owned' }) }))
    }
    expect(snapshots.rename({ snapshotId: theirs.snapshotId, name: 'Agent option 2' }, agent).name).toBe('Agent option 2')
    expect(snapshots.delete({ snapshotId: theirs.snapshotId }, agent)).toEqual({ snapshotId: theirs.snapshotId, deleted: true })
    // The author may change anything, an Agent's snapshot included
    const again = snapshots.create({ requestId: rid(), slotId, name: 'Agent again' }, agent)
    expect(snapshots.delete({ snapshotId: again.snapshotId }, user).deleted).toBe(true)
    expect(snapshots.list({ slotId }).snapshots.map(item => item.name)).toEqual(['Author pick'])
  })

  it('runs an Agent authorization inside the write so a failed check writes nothing', async () => {
    const { slotId } = await project()
    const refused = { kind: 'agent', authorize: () => { throw VisError.of('forbidden', 'runtime.session_inactive', {}, 'archived') } } as const
    expect(() => snapshots.create({ requestId: rid(), slotId, name: 'No' }, refused)).toThrow(expect.objectContaining({ code: 'forbidden' }))
    expect(db.select().from(s.timelineSnapshots).all()).toEqual([])
    expect(db.select().from(s.idempotencyKeys).all().filter(row => row.method === 'timeline.snapshotCreate')).toEqual([])
  })
})
