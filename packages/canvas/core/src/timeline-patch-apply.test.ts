import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { METHODS, type CanvasOp, type MediaKind, type MethodParams, type TimelineDoc, type TimelinePatchOp } from '@vis/protocol'
import { eq, openSpaceDb, readEventsAfter, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createCanvasService, type CanvasService } from './service'
import type { Actor } from './apply'
import { validateTimelineRequest, type TimelineFileProbe } from './timeline'

// 0024f: canvas.apply timeline.patch against a real space database, and the timeline.validate dry run

const user = { kind: 'user' } as const
const agent = { kind: 'agent', sessionId: 'session' } as const
let db: SpaceDb
let canvas: CanvasService
let serial: number
const rid = () => `request_${++serial}`
const apply = (ops: CanvasOp[], actor: Actor = user, requestId = rid()) => canvas.apply(actor, { requestId, ops })
const node = (id: string) => canvas.get({ nodeIds: [id] }).nodes[0]!
const main = (id: string) => node(id).slots.find(slot => slot.slotKey === 'main')!
const document = (id: string): TimelineDoc => {
  const content = main(id).content
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  return content.doc
}
const patchOp = (id: string, ops: TimelinePatchOp[], extra: { expectedRevision?: number; linkCaptions?: boolean } = {}): CanvasOp =>
  ({ op: 'timeline.patch', slotId: main(id).slotId, expectedRevision: extra.expectedRevision ?? main(id).revision, ops, ...(extra.linkCaptions !== undefined ? { linkCaptions: extra.linkCaptions } : {}) })
const patch = (id: string, ops: TimelinePatchOp[], actor: Actor = user, extra: { expectedRevision?: number; linkCaptions?: boolean } = {}) => apply([patchOp(id, ops, extra)], actor)
const validate = (params: MethodParams<'timeline.validate'>, probe?: TimelineFileProbe) => db.transaction(tx => validateTimelineRequest(tx, params, probe))
// SQLite counts even statements that a later rollback would mask.
const totalChanges = () => db.$client.prepare('SELECT total_changes()').pluck().get()
const revisions = (id: string) => db.select().from(s.slotRevisions).where(eq(s.slotRevisions.slotId, main(id).slotId)).all().length
const inputRows = (id: string) => db.select().from(s.nodeInputs).where(eq(s.nodeInputs.nodeId, id)).all()
const snapshot = (id: string) => ({ revision: main(id).revision, revisions: revisions(id), inputs: inputRows(id), doc: document(id),
  operations: db.select().from(s.operations).all().length, events: readEventsAfter(db, 0).length })

beforeEach(() => {
  serial = 0
  db = openSpaceDb(':memory:')
  canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  db.insert(s.sessions).values({ id: 'session', agentKind: 'codex', title: 'Editor', createdAt: 1 }).run()
})
afterEach(() => db.$client.close())

function asset(kind: MediaKind | 'font', durationMs: number | null = 5000, extra: { fontFamily?: string | null } = {}) {
  const id = `version_${++serial}`
  db.insert(s.blobs).values({ hash: id, byteSize: 1, createdAt: 1 }).run()
  db.insert(s.assets).values({ id, kind, origin: 'import', createdAt: 1 }).run()
  db.insert(s.assetVersions).values({
    id, assetId: id, version: 1, blobHash: id, mime: { image: 'image/png', video: 'video/mp4', audio: 'audio/wav', font: 'font/ttf' }[kind],
    durationMs, ...(kind === 'font' ? { fontFamily: extra.fontFamily === undefined ? 'Family' : extra.fontFamily } : {}), createdAt: 1,
  }).run()
  return id
}
const source = (kind: MediaKind, durationMs: number | null = 5000) =>
  apply([{ op: 'node.create', tempId: 'source', kind, content: { assetVersionId: asset(kind, durationMs) } }]).idMap.source!
const timeline = (from?: string[]) =>
  apply([{ op: 'node.create', tempId: 'timeline', kind: 'timeline', ...(from ? { content: { timelineFrom: from } } : {}) }]).idMap.timeline!
const pinned = (id: string) => (main(id).content as { assetVersionId: string }).assetVersionId
const reason = (value: string, params: Record<string, unknown> = {}) => expect.objectContaining({ code: 'invalid_params', details: expect.objectContaining({ reason: `timeline.${value}`, params: expect.objectContaining(params) }) })

describe('timeline.patch writes', () => {
  it('applies every op as one revision with one history step and synced inputs', () => {
    const first = source('video', 2000)
    const second = source('video', 3000)
    const music = source('audio', 8000)
    const id = timeline([first])
    const before = snapshot(id)
    const result = patch(id, [
      { kind: 'clip.insert', id: 'shot2', source: { nodeId: second } },
      { kind: 'transition.set', clipId: 'shot2', transition: { kind: 'crossfade', durationMs: 500 } },
      { kind: 'clip.insert', source: { nodeId: music } },
      { kind: 'text.add', startMs: 0, durationMs: 1000, text: 'Shot one' },
    ])
    expect(result.slotRevisions[main(id).slotId]).toBe(before.revision + 1)
    expect(revisions(id)).toBe(before.revisions + 1)
    expect(db.select().from(s.undoEntries).where(eq(s.undoEntries.id, result.operationId)).all()).toHaveLength(1)
    expect(readEventsAfter(db, 0).slice(before.events).map(event => event.type)).toEqual(['slot.revised', 'node.updated'])
    const doc = document(id)
    expect(doc.tracks[0]!.clips.map(c => [c.id === 'shot2' ? 'shot2' : 'first', c.startMs, c.outMs, c.source.assetVersionId])).toEqual([
      ['first', 0, 2000, pinned(first)], ['shot2', 1500, 3000, pinned(second)],
    ])
    expect(doc.tracks[1]!.clips).toMatchObject([{ startMs: 0, outMs: 8000, source: { nodeId: music } }])
    expect(doc.textTracks![0]!.clips).toMatchObject([{ text: 'Shot one', style: { preset: 'subtitle' } }])
    expect(node(id).inputs).toEqual([first, second, music])
    expect(main(id).writer).toEqual({ actor: 'user' })
  })

  it('replays an identical agent patch without adding undo or grant history', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    const op = patchOp(id, [{ kind: 'output.set', loudnessTargetLufs: -16 }])
    const history = db.select().from(s.undoEntries).all()
    const first = apply([op], agent, 'same')
    expect(apply([op], agent, 'same')).toEqual(first)
    expect(revisions(id)).toBe(2)
    expect(document(id).loudnessTargetLufs).toBe(-16)
    expect(db.select().from(s.undoEntries).all()).toEqual(history)
    expect(canvas.agentOperations({ limit: 10 }).items).toEqual([])
    expect(canvas.revertOperation({ requestId: rid(), operationId: 'same' })).toEqual({ nothing: true })
    expect(main(id).writer).toEqual({ actor: 'agent', sessionId: 'session' })
  })

  it('resolves earlier temporary node and slot ids inside a batch', () => {
    const version = asset('video')
    const { idMap } = apply([
      { op: 'node.create', tempId: 'shot', kind: 'video', content: { assetVersionId: version } },
      { op: 'node.create', tempId: 'cut', kind: 'timeline' },
      { op: 'timeline.patch', slotId: 'cut:main', expectedRevision: 1, ops: [{ kind: 'clip.insert', source: { nodeId: 'shot' } }] },
    ])
    expect(document(idMap.cut!).tracks[0]!.clips[0]!.source).toEqual({ nodeId: idMap.shot, assetVersionId: version })
  })

  it('undoes and redoes the whole patch as one step, document and inputs together', () => {
    const first = source('video', 2000)
    const second = source('video', 3000)
    const id = timeline([first])
    const before = document(id)
    patch(id, [{ kind: 'clip.insert', source: { nodeId: second } }, { kind: 'clip.delete', clipId: before.tracks[0]!.clips[0]!.id }, { kind: 'output.set', loudnessTargetLufs: -14 }])
    const after = document(id)
    expect(node(id).inputs).toEqual([second])
    canvas.undo({ requestId: rid() })
    expect(document(id)).toEqual(before)
    expect(node(id).inputs).toEqual([first])
    canvas.redo({ requestId: rid() })
    expect(document(id)).toEqual(after)
    expect(node(id).inputs).toEqual([second])
  })

  it('rolls back other ops of the same canvas.apply batch when a patch fails', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    const before = snapshot(id)
    expect(() => apply([
      { op: 'node.setMeta', nodeId: id, title: 'Renamed' },
      patchOp(id, [{ kind: 'clip.delete', clipId: 'nope' }]),
    ])).toThrow(reason('patch_clip_missing', { opIndex: 0, clipId: 'nope' }))
    expect(node(id).title ?? null).toBeNull()
    expect(snapshot(id)).toEqual(before)
  })

  it('CE1: a failing third op leaves revision, history, inputs, events and the document untouched', () => {
    const first = source('video', 2000)
    const second = source('video', 3000)
    const id = timeline([first])
    const firstClip = document(id).tracks[0]!.clips[0]!.id
    const before = snapshot(id)
    const undoSteps = db.select().from(s.undoEntries).all().length
    const changes = totalChanges()
    expect(() => patch(id, [
      { kind: 'clip.insert', id: 'shot2', source: { nodeId: second } },
      { kind: 'transition.set', clipId: 'shot2', transition: { kind: 'dip', durationMs: 400 } },
      { kind: 'clip.trim', clipId: firstClip, outMs: 9000 },
    ])).toThrow(reason('source_range', { opIndex: 2, opKind: 'clip.trim', clipId: firstClip }))
    expect(snapshot(id)).toEqual(before)
    expect(db.select().from(s.undoEntries).all()).toHaveLength(undoSteps)
    expect(totalChanges()).toEqual(changes)
  })

  it('CE1: a font asset that does not exist fails the resulting document and names the op behind it', () => {
    const first = source('video', 2000)
    const second = source('video', 3000)
    const id = timeline([first])
    const before = snapshot(id)
    let error: unknown
    try {
      patch(id, [
        { kind: 'clip.insert', id: 'shot2', source: { nodeId: second } },
        { kind: 'transition.set', clipId: 'shot2', transition: { kind: 'crossfade', durationMs: 400 } },
        { kind: 'text.add', id: 'caption', startMs: 0, durationMs: 800, text: 'Hello', style: { preset: 'subtitle', font: { assetVersionId: 'missing-font' } } },
      ])
    } catch (caught) { error = caught }
    expect(error).toEqual(reason('font_missing', { opIndex: 2, opKind: 'text.add', clipId: 'caption', assetVersionId: 'missing-font', path: 'textTracks.0.clips.0.style.font' }))
    expect(snapshot(id)).toEqual(before)
  })

  it('reports structural rules of the resulting document with the path and op behind them', () => {
    const first = source('video', 2000)
    const id = timeline([first])
    const clipId = document(id).tracks[0]!.clips[0]!.id
    expect(() => patch(id, [{ kind: 'clip.update', clipId, fields: { fadeInMs: 1500, fadeOutMs: 1500 } }]))
      .toThrow(reason('invalid_doc', { opIndex: 0, clipId, path: 'tracks.0.clips.0.fadeOutMs' }))
    expect(() => patch(id, [{ kind: 'clip.insert', source: { nodeId: first }, outMs: 1000, speed: 2 }, { kind: 'transition.set', clipId: clipId, transition: null },
      { kind: 'clip.insert', id: 'late', source: { nodeId: first }, transitionIn: { kind: 'crossfade', durationMs: 1500 } }]))
      .toThrow(reason('invalid_doc', { opIndex: 2, clipId: 'late' }))
  })

  it('CE2: a stale expectedRevision is a revision_conflict that keeps the author\'s edit', () => {
    const first = source('video', 2000)
    const id = timeline([first])
    const stale = main(id).revision
    patch(id, [{ kind: 'output.set', loudnessTargetLufs: -14 }])
    const human = document(id)
    const before = snapshot(id)
    const changes = totalChanges()
    expect(() => patch(id, [{ kind: 'output.set', loudnessTargetLufs: -20 }], agent, { expectedRevision: stale })).toThrow(expect.objectContaining({
      code: 'revision_conflict', conflicts: [{ slotId: main(id).slotId, expectedRevision: stale, currentRevision: stale + 1 }],
    }))
    expect(document(id)).toEqual(human)
    expect(snapshot(id)).toEqual(before)
    expect(totalChanges()).toEqual(changes)
  })

  it('CE3: existing pins to deleted nodes stay valid while new clips need a live node of a matching kind', () => {
    const kept = source('video', 2000)
    const gone = source('video', 2000)
    const music = source('audio', 2000)
    const id = timeline([kept, gone])
    apply([{ op: 'node.delete', nodeId: gone }])
    expect(node(id).inputs).toEqual([kept])
    patch(id, [{ kind: 'output.set', loudnessTargetLufs: -14 }])
    expect(document(id).tracks[0]!.clips.map(c => c.source.nodeId)).toEqual([kept, gone])
    expect(node(id).inputs).toEqual([kept])
    const before = snapshot(id)
    expect(() => patch(id, [{ kind: 'clip.insert', source: { nodeId: gone } }])).toThrow(reason('source_node_missing', { nodeId: gone, opIndex: 0 }))
    expect(() => patch(id, [{ kind: 'clip.insert', source: { nodeId: 'node_never' } }])).toThrow(reason('source_node_missing'))
    expect(() => patch(id, [{ kind: 'clip.insert', trackId: document(id).tracks[0]!.id, source: { nodeId: music } }])).toThrow(reason('source_kind'))
    expect(() => patch(id, [{ kind: 'clip.insert', source: { nodeId: kept, assetVersionId: pinned(music) } }])).toThrow(reason('source_version_mismatch'))
    const script = apply([{ op: 'node.create', tempId: 'script', kind: 'script' }]).idMap.script!
    expect(() => patch(id, [{ kind: 'clip.insert', source: { nodeId: script } }])).toThrow(reason('source_node_kind'))
    const empty = apply([{ op: 'node.create', tempId: 'empty', kind: 'video' }]).idMap.empty!
    expect(() => patch(id, [{ kind: 'clip.insert', source: { nodeId: empty } }])).toThrow(reason('source_asset_required'))
    expect(snapshot(id)).toEqual({ ...before, operations: before.operations + 2, events: before.events + 2 })
  })

  it('pins an earlier version of the same node and never the timeline itself as an input', () => {
    const old = asset('video', 2000)
    const shot = apply([{ op: 'node.create', tempId: 'shot', kind: 'video', content: { assetVersionId: old } }]).idMap.shot!
    apply([{ op: 'slot.setAsset', slotId: main(shot).slotId, assetVersionId: asset('video', 4000), expectedRevision: 1 }])
    const id = timeline()
    patch(id, [{ kind: 'clip.insert', source: { nodeId: shot, assetVersionId: old } }, { kind: 'clip.insert', source: { nodeId: shot } }])
    expect(document(id).tracks[0]!.clips.map(c => [c.source.assetVersionId, c.outMs])).toEqual([[old, 2000], [pinned(shot), 4000]])
  })

  it('refuses a patch on a slot that is not a timeline, and timeline slots still refuse plain slot writes', () => {
    const shot = source('video')
    expect(() => apply([{ op: 'timeline.patch', slotId: main(shot).slotId, expectedRevision: 1, ops: [{ kind: 'output.set', output: null }] }])).toThrow(reason('slot_required'))
    const id = timeline()
    expect(() => apply([{ op: 'slot.setText', slotId: main(id).slotId, body: 'x', expectedRevision: 1 }])).toThrow(reason('edit_required'))
  })
})

describe('timeline.validate', () => {
  it('returns contract-safe issues for malformed ids, operation fields, transitions and limits without any SQL writes', () => {
    const id = timeline([source('video')])
    const slotId = main(id).slotId
    const changes = totalChanges()
    const malformed = document(id)
    malformed.tracks[0]!.id = ''
    malformed.tracks[0]!.clips[0]!.id = 'x'.repeat(65)
    const report = validate({ doc: malformed })
    expect(METHODS['timeline.validate'].result.parse(report).issues).toHaveLength(2)
    const ops = [{ kind: 'clip.trim', clipId: 'c', durationMs: -1 }, { kind: 'transition.set', clipId: 'c', transition: { kind: 'dip', durationMs: 5 } }]
    expect(validate({ slotId, ops })).toMatchObject({ writable: false, issues: [
      { code: 'timeline.invalid_patch', opIndex: 0, path: ['ops', 0, 'durationMs'] },
      { code: 'timeline.invalid_patch', opIndex: 1, path: ['ops', 1, 'transition', 'durationMs'] },
    ] })
    expect(validate({ slotId, ops: Array(101).fill(ops[0]) })).toMatchObject({ writable: false, issues: [{ path: ['ops'] }] })
    expect(validate({ slotId, ops: [{ kind: 'track.add', trackKind: 'video' }] })).toMatchObject({ writable: false, issues: [{ path: ['tracks'] }] })
    expect(totalChanges()).toEqual(changes)
  })

  it('collects structural issues of a candidate document with paths and ids instead of stopping at the first', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    const doc = structuredClone(document(id)) as unknown as Record<string, unknown>
    const track = (doc.tracks as { clips: Record<string, unknown>[] }[])[0]!
    track.clips[0]!.fadeInMs = 3000
    track.clips[0]!.volume = 5
    const result = validate({ slotId: main(id).slotId, doc })
    expect(result).toMatchObject({ valid: false, writable: false, revision: 1 })
    expect(result.summary).toBeUndefined()
    const clipId = document(id).tracks[0]!.clips[0]!.id
    expect(result.issues.map(issue => [issue.code, issue.path?.join('.'), issue.clipId, issue.stage])).toEqual(expect.arrayContaining([
      ['timeline.invalid_doc', 'tracks.0.clips.0.volume', clipId, 'write'], ['timeline.invalid_doc', 'tracks.0.clips.0.fadeOutMs', clipId, 'write'],
    ]))
    expect(validate({ doc: { version: 2 } }).issues.length).toBeGreaterThan(0)
  })

  it('reports every asset rule a write would refuse, first issue matching the error timeline.set throws', () => {
    const shot = source('video', 2000)
    const music = source('audio', 2000)
    const id = timeline([shot])
    const doc = structuredClone(document(id))
    doc.tracks[0]!.clips[0]!.outMs = 4000
    doc.tracks[0]!.clips.push({ ...doc.tracks[0]!.clips[0]!, id: 'wrong', startMs: 4000, outMs: 1000, source: { nodeId: music, assetVersionId: pinned(music) } })
    doc.textTracks = [{ id: 'subs', hidden: false, clips: [{ id: 'c', startMs: 0, durationMs: 500, text: 'x', style: { preset: 'subtitle', font: { assetVersionId: 'nope' } }, fadeInMs: 0, fadeOutMs: 0 }] }]
    const result = validate({ slotId: main(id).slotId, expectedRevision: 1, doc })
    expect(result).toMatchObject({ valid: false, writable: false, revision: 1, summary: { durationMs: 5000, clipCount: 2, trackCount: 3, textCount: 1 } })
    expect(result.issues.map(issue => [issue.severity, issue.stage, issue.code, issue.clipId])).toEqual([
      ['error', 'write', 'timeline.source_range', doc.tracks[0]!.clips[0]!.id], ['error', 'write', 'timeline.source_kind', 'wrong'], ['error', 'write', 'timeline.font_missing', 'c'],
    ])
    expect(() => apply([{ op: 'timeline.set', slotId: main(id).slotId, expectedRevision: 1, doc }])).toThrow(reason('source_range'))
  })

  it('agrees with timeline.set on documents it calls writable', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    const doc = structuredClone(document(id))
    doc.tracks[0]!.clips[0]!.volume = 0.5
    expect(validate({ slotId: main(id).slotId, doc })).toMatchObject({ valid: true, writable: true, issues: [] })
    apply([{ op: 'timeline.set', slotId: main(id).slotId, expectedRevision: 1, doc }])
  })

  it('reports export blockers render-free: missing files, fonts without a family, missing bundled fonts, empty timelines and late in points', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    const doc = structuredClone(document(id))
    const font = asset('font', null, { fontFamily: null })
    doc.textTracks = [
      { id: 'subs', hidden: false, clips: [{ id: 'c1', startMs: 0, durationMs: 500, text: 'x', style: { preset: 'subtitle', font: { assetVersionId: font } }, fadeInMs: 0, fadeOutMs: 0 }] },
      { id: 'titles', hidden: false, clips: [{ id: 'c2', startMs: 0, durationMs: 500, text: 'y', style: { preset: 'title' }, fadeInMs: 0, fadeOutMs: 0 }] },
    ]
    doc.tracks[0]!.clips[0]!.inMs = 2010
    doc.tracks[0]!.clips[0]!.outMs = 2040
    const result = validate({ slotId: main(id).slotId, doc }, { blobExists: hash => hash !== pinned(shot), builtinFontExists: font => font !== 'smiley-sans' })
    expect(result).toMatchObject({ valid: false, writable: true })
    expect(result.issues.map(issue => [issue.stage, issue.code, issue.clipId ?? null])).toEqual([
      ['export', 'timeline.source_missing', doc.tracks[0]!.clips[0]!.id], ['export', 'timeline.source_range', doc.tracks[0]!.clips[0]!.id],
      ['export', 'timeline.font_missing', 'c1'], ['export', 'media.font_missing', 'c2'],
    ])
    // Hidden text exports no captions and needs no fonts; without probes file checks are skipped
    doc.textTracks.forEach(track => { track.hidden = true })
    doc.tracks[0]!.clips[0]!.inMs = 0
    expect(validate({ doc })).toMatchObject({ valid: true, writable: true, issues: [] })
    expect(validate({ doc: { version: 1, tracks: [] } })).toMatchObject({ valid: false, writable: true, issues: [{ stage: 'export', code: 'timeline.empty' }] })
  })

  it('warns about pins to deleted nodes without blocking anything', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    apply([{ op: 'node.delete', nodeId: shot }])
    expect(validate({ slotId: main(id).slotId, doc: document(id) })).toMatchObject({
      valid: true, writable: true, issues: [{ severity: 'warning', stage: 'export', code: 'timeline.source_deleted', path: ['tracks', 0, 'clips', 0, 'source'] }],
    })
  })

  it('validates, inserts, replaces and clears picture settings and sets a wipe in one patch', () => {
    const id = timeline([source('video', 2000)])
    const slotId = main(id).slotId
    const fields = { color: { exposure: 0.4 }, transform: { scale: 0.5, y: -0.25 }, opacity: 0 }
    const ops: TimelinePatchOp[] = [
      { kind: 'clip.insert', id: 'two', source: { nodeId: source('video', 3000) }, ...fields },
      { kind: 'clip.update', clipId: 'two', fields: { color: { warmth: -1 } } },
      { kind: 'transition.set', clipId: 'two', transition: { kind: 'wipeleft', durationMs: 500 } },
    ]
    const dry = validate({ slotId, ops, returnDoc: true })
    expect(dry.valid).toBe(true)
    patch(id, ops)
    expect(document(id)).toEqual(dry.doc)
    const added = document(id).tracks[0]!.clips[1]!
    expect(added).toMatchObject({ ...fields, color: { warmth: -1 }, startMs: 1500, transitionIn: { kind: 'wipeleft' } })
    expect(added.color).toEqual({ warmth: -1 })
    patch(id, [{ kind: 'clip.update', clipId: 'two', fields: { color: null, transform: null, opacity: null } }])
    for (const key of Object.keys(fields)) expect(document(id).tracks[0]!.clips[1]).not.toHaveProperty(key)
    for (const invalid of [{ kind: 'clip.update', fields: { opacity: 2 } }, { kind: 'transition.set', transition: { kind: 'custom', durationMs: 500 } }]) {
      expect(validate({ slotId, ops: [{ ...invalid, clipId: 'two' }] })).toMatchObject({ valid: false, issues: [{ opIndex: 0 }] })
    }
  })

  it('simulates a patch on the current document without writing anything', () => {
    const shot = source('video', 2000)
    const second = source('video', 3000)
    const id = timeline([shot])
    const before = snapshot(id)
    const ops: TimelinePatchOp[] = [{ kind: 'clip.insert', id: 'two', source: { nodeId: second } }, { kind: 'transition.set', clipId: 'two', transition: { kind: 'dip', durationMs: 300 } }]
    const changes = totalChanges()
    const result = validate({ slotId: main(id).slotId, expectedRevision: 1, ops, returnDoc: true })
    expect(result).toMatchObject({ valid: true, writable: true, revision: 1, issues: [], summary: { durationMs: 4700, clipCount: 2, trackCount: 2, textCount: 0 } })
    expect(result.doc!.tracks[0]!.clips.map(c => c.startMs)).toEqual([0, 1700])
    expect(totalChanges()).toEqual(changes)
    expect(snapshot(id)).toEqual(before)
    // The dry run and the write produce the same document
    patch(id, ops)
    expect(document(id)).toEqual(result.doc)
  })

  it('reports the failing op, the stale revision and the op behind a broken result', () => {
    const shot = source('video', 2000)
    const id = timeline([shot])
    const clipId = document(id).tracks[0]!.clips[0]!.id
    expect(validate({ slotId: main(id).slotId, ops: [{ kind: 'output.set', loudnessTargetLufs: -14 }, { kind: 'clip.trim', clipId, outMs: 9000 }] })).toMatchObject({
      valid: false, writable: false, revision: 1, issues: [{ severity: 'error', stage: 'write', code: 'timeline.source_range', opIndex: 1, clipId }],
    })
    expect(validate({ slotId: main(id).slotId, expectedRevision: 0, ops: [{ kind: 'output.set', output: null }] })).toMatchObject({
      valid: false, writable: false, revision: 1, issues: [{ code: 'timeline.revision_conflict' }],
    })
    const broken = validate({ slotId: main(id).slotId, ops: [{ kind: 'output.set', output: null }, { kind: 'clip.update', clipId, fields: { fadeInMs: 2000, fadeOutMs: 100 } }], returnDoc: true })
    expect(broken).toMatchObject({ writable: false, issues: [{ code: 'timeline.invalid_doc', opIndex: 1, clipId, path: ['tracks', 0, 'clips', 0, 'fadeOutMs'] }] })
    expect(broken.doc).toBeUndefined()
  })

  it('needs an existing timeline slot', () => {
    const shot = source('video')
    expect(() => validate({ slotId: 'slot_missing', doc: { version: 1, tracks: [] } })).toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(() => validate({ slotId: main(shot).slotId, doc: { version: 1, tracks: [] } })).toThrow(reason('slot_required'))
  })
})
