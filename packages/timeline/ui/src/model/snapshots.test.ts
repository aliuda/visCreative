import { describe, expect, it, vi } from 'vitest'
import type { NodeView, TextClip, TimelineClip, TimelineDoc } from '@vis/protocol'
import type { TimelineEditorHost } from '../types'
import { createTimelineDraft } from '../draft'
import { snapshotDiff, snapshotIssueSummary, viewOnlyDraft } from './snapshots'

const clip = (id: string, startMs: number, outMs = 1000): TimelineClip => ({ id, source: { nodeId: 'source', assetVersionId: 'v1' }, startMs, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 })
const caption = (id: string, text: string, startMs = 0): TextClip => ({ id, startMs, durationMs: 1000, text, style: { preset: 'cinema' }, fadeInMs: 0, fadeOutMs: 0 }) as TextClip
const doc = (clips: TimelineClip[], captions: TextClip[] = []): TimelineDoc => ({
  version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips }],
  ...(captions.length ? { textTracks: [{ id: 'subs', hidden: false, clips: captions }] } : {}),
}) as TimelineDoc
const node = (document: TimelineDoc, revision = 1): NodeView => ({
  nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 300, h: 200, z: 0, layoutRevision: 1,
  slots: [{ slotId: 'slot', slotKey: 'main', revision, contentType: 'timeline', content: { type: 'timeline', doc: document } }],
})
const host = (document: TimelineDoc): TimelineEditorHost => ({ node: node(document), nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})),
  preview: vi.fn(), commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn() })
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve() }

describe('snapshot diff vs current', () => {
  it('counts what restoring would add, remove and change, with duration and caption deltas', () => {
    const current = doc([clip('a', 0), clip('b', 1000), clip('c', 2000)], [caption('t1', 'Hello'), caption('t2', 'Bye', 1000)])
    const snapshot = doc([clip('a', 0), clip('b', 1000, 2500), clip('d', 3500), clip('e', 4500)], [caption('t1', 'Hello there')])
    expect(snapshotDiff(current, snapshot)).toEqual({
      added: 2, removed: 1, changed: 1, captionsAdded: 0, captionsRemoved: 1, captionsChanged: 1,
      durationDeltaMs: 5500 - 3000, captionDelta: -1, settings: false, same: false,
    })
  })
  it('reports identical documents as the same and is symmetric in sign', () => {
    const a = doc([clip('a', 0)])
    const b = doc([clip('a', 0), clip('b', 1000)], [caption('t', 'Title')])
    expect(snapshotDiff(a, a)).toMatchObject({ added: 0, removed: 0, changed: 0, durationDeltaMs: 0, captionDelta: 0, same: true })
    expect(snapshotDiff(a, b)).toMatchObject({ added: 1, captionsAdded: 1, durationDeltaMs: 1000, captionDelta: 1, same: false })
    expect(snapshotDiff(b, a)).toMatchObject({ removed: 1, captionsRemoved: 1, durationDeltaMs: -1000, captionDelta: -1, same: false })
  })
  it('never calls documents that differ only in track or output settings the same', () => {
    const a = doc([clip('a', 0)])
    const muted = { ...a, tracks: [{ ...a.tracks[0]!, muted: true }] }
    const louder = { ...a, loudnessTargetLufs: -14 }
    const wider = { ...a, output: { width: 1280, height: 720, fps: 25 } }
    for (const other of [muted, louder, wider] as TimelineDoc[]) {
      expect(snapshotDiff(a, other)).toMatchObject({ added: 0, removed: 0, changed: 0, durationDeltaMs: 0, settings: true, same: false })
    }
    // Key order and absent optional fields are not differences
    expect(snapshotDiff(a, JSON.parse(JSON.stringify({ tracks: a.tracks, version: 1 })))).toMatchObject({ settings: false, same: true })
  })
  it('groups issues: missing sources, fonts and rule failures block; deleted nodes and newer versions only inform', () => {
    expect(snapshotIssueSummary([])).toEqual({ blocking: false, sourceMissing: 0, fontMissing: 0, invalid: undefined, sourceDeleted: 0, versionChanged: 0 })
    expect(snapshotIssueSummary([{ kind: 'source_deleted', clipId: 'a' }, { kind: 'version_changed', clipId: 'b' }, { kind: 'version_changed', clipId: 'c' }]))
      .toMatchObject({ blocking: false, sourceDeleted: 1, versionChanged: 2 })
    expect(snapshotIssueSummary([{ kind: 'source_missing', clipId: 'a' }, { kind: 'source_missing', clipId: 'b' }])).toMatchObject({ blocking: true, sourceMissing: 2 })
    expect(snapshotIssueSummary([{ kind: 'invalid', reason: 'overlap' }])).toMatchObject({ blocking: true, invalid: 'overlap' })
    expect(snapshotIssueSummary([{ kind: 'invalid' }])).toMatchObject({ blocking: true, invalid: '' })
  })
})

describe('A/B compare and restore against the working draft', () => {
  it('CE1: viewing B leaves draft A, its unsaved edit and its undo stack untouched', async () => {
    vi.useFakeTimers()
    try {
      const committed = doc([clip('a', 0)])
      const h = host(committed)
      const controller = createTimelineDraft(h)
      const edited = doc([clip('a', 0), clip('b', 1000)])
      controller.getSnapshot().edit(edited)
      const a = controller.getSnapshot()
      expect(a).toMatchObject({ doc: edited, canUndo: true, saveState: 'saving' })
      const b = viewOnlyDraft(a, doc([clip('z', 0, 500)]))
      expect(b).toMatchObject({ canUndo: false, canRedo: false, conflict: null })
      // Every write through B is refused quietly
      expect(b.edit(doc([]), { immediate: true })).toBeUndefined()
      b.undo()
      b.redo()
      b.keepMine()
      b.loadTheirs()
      expect(controller.getSnapshot()).toBe(a)
      expect(h.commit).not.toHaveBeenCalled()
      // A's own pending save still goes out with A's document, and undo still returns to the committed one
      await vi.advanceTimersByTimeAsync(600)
      expect(h.commit).toHaveBeenCalledExactlyOnceWith(edited, 1)
      controller.getSnapshot().undo()
      expect(controller.getSnapshot().doc).toEqual(committed)
      controller.dispose()
    } finally { vi.useRealTimers() }
  })
  it('CE2: restoring is one immediate edit on the base revision, and one undo brings A back', async () => {
    const committed = doc([clip('a', 0)])
    const h = host(committed)
    const controller = createTimelineDraft(h)
    const mine = doc([clip('a', 0), clip('b', 1000)])
    controller.getSnapshot().edit(mine, { immediate: true })
    await settle()
    expect(h.commit).toHaveBeenLastCalledWith(mine, 1)
    const snapshot = doc([clip('x', 0, 3000)], [caption('t', 'Saved')])
    expect(controller.getSnapshot().edit(snapshot, { immediate: true, captionsLinked: true })).toBeUndefined()
    await settle()
    expect(h.commit).toHaveBeenLastCalledWith(snapshot, 2)
    expect(controller.getSnapshot()).toMatchObject({ doc: snapshot, canUndo: true, saveState: 'saved' })
    controller.getSnapshot().undo()
    await settle()
    expect(controller.getSnapshot().doc).toEqual(mine)
    expect(h.commit).toHaveBeenLastCalledWith(mine, 3)
    controller.dispose()
  })
  it('P1: a replace refuses when a remote revision arrived after the author chose to restore, keeping revision 2', async () => {
    const h = host(doc([clip('a', 0)]))
    const controller = createTimelineDraft(h)
    // The author clicks Restore on an unedited A at revision 1; the snapshot read is still in flight
    const base = controller.getSnapshot().doc
    const theirs = doc([clip('a', 0), clip('remote', 1000)])
    controller.updateHost({ ...h, node: node(theirs, 2) })
    expect(controller.getSnapshot()).toMatchObject({ doc: theirs, baseRevision: 2 })
    const result = controller.getSnapshot().replace(doc([clip('x', 0)]), base)
    expect(result).toEqual({ status: 'changed', undoDepth: 0 })
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ doc: theirs, baseRevision: 2, canUndo: false, saveState: 'saved' })
    expect(h.commit).not.toHaveBeenCalled()
    controller.dispose()
  })
  it('P1: a replace refuses after a local edit, but allows the acknowledged save of the same document', async () => {
    const h = host(doc([clip('a', 0)]))
    const controller = createTimelineDraft(h)
    const mine = doc([clip('a', 0), clip('b', 1000)])
    controller.getSnapshot().edit(mine, { immediate: true })
    // Chosen while the save of `mine` was in flight; its acknowledgement moves the base revision only
    const base = controller.getSnapshot().doc
    await settle()
    expect(controller.getSnapshot()).toMatchObject({ baseRevision: 2, saveState: 'saved' })
    const snapshot = doc([clip('x', 0)])
    expect(controller.getSnapshot().replace(snapshot, base)).toEqual({ status: 'replaced', undoDepth: 2 })
    await settle()
    expect(h.commit).toHaveBeenLastCalledWith(snapshot, 2)
    // A local edit after the click refuses it
    const before = controller.getSnapshot().doc
    controller.getSnapshot().edit(doc([clip('y', 0)]))
    expect(controller.getSnapshot().replace(doc([clip('z', 0)]), before).status).toBe('changed')
    expect(controller.getSnapshot().replace(snapshot, snapshot).status).toBe('changed')
    controller.dispose()
  })
  it('CE2: a restore that meets a newer revision becomes the usual conflict, never an overwrite', async () => {
    const h = host(doc([clip('a', 0)]))
    h.commit = vi.fn(async () => 'conflict' as const)
    const controller = createTimelineDraft(h)
    controller.getSnapshot().edit(doc([clip('x', 0)]), { immediate: true, captionsLinked: true })
    await settle()
    expect(h.commit).toHaveBeenCalledTimes(1)
    expect(controller.getSnapshot().saveState).toBe('conflict')
    controller.dispose()
  })
})
