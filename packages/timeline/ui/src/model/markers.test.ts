import { describe, expect, it, vi } from 'vitest'
import { TIMELINE_LIMITS, TimelineDoc, type NodeView, type TimelineClip } from '@vis/protocol'
import { createTimelineDraft } from '../draft'
import type { TimelineEditorHost } from '../types'
import { addMarker, applyBeatMarkers, clipBeatTimes, markersOf, removeBeatMarkers, removeMarker, updateMarker, visibleClipBeats, visibleMarkers } from './markers'
import { sameDocument } from './edit'
import { snapCandidates, snapTime } from './geometry'
import { changesLockedTrack } from './tracks'
import { markerShortcut } from './shortcuts'

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, startMs: 0, inMs: 0, outMs: 6000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const doc = (): TimelineDoc => ({ version: 1, tracks: [
  { id: 'v', kind: 'video', muted: false, volume: 1, clips: [clip('a')] },
  { id: 'm', kind: 'audio', muted: false, volume: 1, clips: [clip('music', { startMs: 1000, inMs: 500, outMs: 4500 })] },
] })
const ok = <T extends { ok: boolean }>(result: T) => {
  if (!result.ok) throw new Error(`edit refused: ${JSON.stringify(result)}`)
  return result as Extract<T, { ok: true }>
}

function draftOf(initial: TimelineDoc) {
  const host: TimelineEditorHost = {
    node: { nodeId: 'tl', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: initial } }] } as NodeView,
    nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})), preview: vi.fn(),
    commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn(),
  }
  return { host, controller: createTimelineDraft(host) }
}

describe('Timeline markers (issue #27)', () => {
  it('adds sorted cue markers, clamps negative and late times and keeps the document valid', () => {
    let next = ok(addMarker(doc(), 3000)).doc
    next = ok(addMarker(next, -250)).doc
    next = ok(addMarker(next, TIMELINE_LIMITS.maxDurationMs + 5000, 'cue', { label: '  Drop  ' })).doc
    expect(markersOf(next).map(marker => [marker.timeMs, marker.kind, marker.label])).toEqual([[0, 'cue', undefined], [3000, 'cue', undefined], [TIMELINE_LIMITS.maxDurationMs, 'cue', 'Drop']])
    expect(TimelineDoc.safeParse(next).success).toBe(true)
  })

  it('returns the existing cue instead of stacking a duplicate at the same time', () => {
    const first = ok(addMarker(doc(), 1234.4))
    const again = ok(addMarker(first.doc, 1234))
    expect(again.doc).toBe(first.doc)
    expect(again.id).toBe(first.id)
  })

  it('refuses past the 500 marker cap without changing the document', () => {
    const full = { ...doc(), markers: Array.from({ length: TIMELINE_LIMITS.markers }, (_, i) => ({ id: `m${i}`, timeMs: i * 10, kind: 'cue' as const })) }
    expect(addMarker(full, 99_999)).toEqual({ ok: false, reason: 'limit' })
  })

  it('edits, renames and deletes markers; removing the last one drops the field entirely', () => {
    const added = ok(addMarker(doc(), 2000))
    const renamed = ok(updateMarker(added.doc, added.id!, { label: 'Verse\ntwo', timeMs: 2500 }))
    expect(markersOf(renamed.doc)[0]).toMatchObject({ timeMs: 2500, label: 'Verse two' })
    expect(markersOf(ok(updateMarker(renamed.doc, added.id!, { label: '' })).doc)[0]!.label).toBeUndefined()
    const removed = ok(removeMarker(renamed.doc, added.id!))
    expect('markers' in removed.doc).toBe(false)
    expect(JSON.stringify(removed.doc)).toBe(JSON.stringify(doc()))
    expect(removeMarker(removed.doc, added.id!)).toEqual({ ok: false, reason: 'missing' })
  })

  it('treats absent and empty markers as the same document', () => {
    expect(sameDocument(doc(), { ...doc(), markers: [] })).toBe(true)
    expect(sameDocument(doc(), ok(addMarker(doc(), 10)).doc)).toBe(false)
  })

  it('snaps to markers within 8 px alongside clip edges and the playhead', () => {
    const marked = ok(addMarker(doc(), 7300)).doc
    expect(snapCandidates(marked, 0)).toContain(7300)
    // 100 px per second: 8 px is 80 ms
    expect(snapTime(7360, snapCandidates(marked, 0), 100)).toEqual({ time: 7300, guide: 7300 })
    expect(snapTime(7400, snapCandidates(marked, 0), 100)).toEqual({ time: 7400, guide: null })
  })

  it('lists only markers in the visible window', () => {
    let next = doc()
    for (const at of [100, 5000, 9000]) next = ok(addMarker(next, at)).doc
    expect(visibleMarkers(next, 1000, 8000).map(marker => marker.timeMs)).toEqual([5000])
  })

  it('M adds markers only as a plain key outside text entry', () => {
    const field = { closest: (selector: string) => selector.includes('input') ? {} : null }
    expect(markerShortcut({ key: 'm' })).toBe(true)
    expect(markerShortcut({ key: 'M' })).toBe(true)
    expect(markerShortcut({ key: 'm', target: field })).toBe(false)
    expect(markerShortcut({ key: 'm', target: { isContentEditable: true } })).toBe(false)
    expect(markerShortcut({ key: 'm', metaKey: true })).toBe(false)
    expect(markerShortcut({ key: 'm', shiftKey: true })).toBe(false)
    expect(markerShortcut({ key: 'n' })).toBe(false)
  })

  it('each marker edit is one undo step through the draft', () => {
    const { controller } = draftOf(doc())
    const draft = () => controller.getSnapshot()
    draft().edit(ok(addMarker(draft().doc, 1000)).doc, { immediate: true })
    draft().edit(ok(addMarker(draft().doc, 2000)).doc, { immediate: true })
    expect(markersOf(draft().doc)).toHaveLength(2)
    draft().undo()
    expect(markersOf(draft().doc).map(marker => marker.timeMs)).toEqual([1000])
    draft().undo()
    expect('markers' in draft().doc).toBe(false)
    controller.dispose()
  })
})

describe('Beat markers (issue #28)', () => {
  const music = clip('music', { startMs: 1000, inMs: 500, outMs: 4500 })

  it('maps source beats inside the clip range to timeline time through speed', () => {
    expect(clipBeatTimes(music, [0, 500, 1000, 4499, 4500, 6000])).toEqual([1000, 1500, 4999])
    expect(clipBeatTimes({ ...music, speed: 2 }, [500, 1500, 2500])).toEqual([1000, 1500, 2000])
    expect(visibleClipBeats(music, [500, 1000, 1500, 2000], 1400, 2100)).toEqual([1500, 2000])
  })

  it('replaces earlier beat markers and keeps cues, as one undoable edit that never touches a locked track', () => {
    const { controller } = draftOf(doc())
    const draft = () => controller.getSnapshot()
    draft().edit(ok(addMarker(draft().doc, 250, 'cue', { label: 'Intro' })).doc, { immediate: true })
    const first = applyBeatMarkers(draft().doc, [1000, 1500, 2000])
    if (!first.ok) throw new Error('apply failed')
    draft().edit(first.doc, { immediate: true })
    const before = draft().doc
    const second = applyBeatMarkers(draft().doc, clipBeatTimes(music, [500, 1000, 1500, 2000, 2500]))
    if (!second.ok) throw new Error('apply failed')
    expect(second.added).toBe(5)
    // A beat import changes markers only, so the track lock guard has nothing to refuse
    expect(changesLockedTrack(before, second.doc, new Set(['m', 'v']))).toBe(false)
    expect(second.doc.tracks).toEqual(before.tracks)
    draft().edit(second.doc, { immediate: true })
    expect(markersOf(draft().doc).filter(marker => marker.kind === 'beat').map(marker => marker.timeMs)).toEqual([1000, 1500, 2000, 2500, 3000])
    expect(markersOf(draft().doc).filter(marker => marker.kind === 'cue')).toHaveLength(1)
    // One Cmd+Z removes the whole import and brings back the previous grid
    draft().undo()
    expect(sameDocument(draft().doc, before)).toBe(true)
    controller.dispose()
  })

  it('keeps the earliest beats when cues and beats would pass the cap, and refuses an empty import', () => {
    const cues = Array.from({ length: TIMELINE_LIMITS.markers - 3 }, (_, i) => ({ id: `c${i}`, timeMs: i, kind: 'cue' as const }))
    const result = applyBeatMarkers({ ...doc(), markers: cues }, [9000, 8000, 7000, 6000, 8000])
    if (!result.ok) throw new Error('apply failed')
    expect(result).toMatchObject({ added: 3, limited: true })
    expect(markersOf(result.doc).filter(marker => marker.kind === 'beat').map(marker => marker.timeMs)).toEqual([6000, 7000, 8000])
    expect(TimelineDoc.safeParse(result.doc).success).toBe(true)
    expect(applyBeatMarkers(doc(), [])).toEqual({ ok: false, reason: 'noBeats' })
    const full = { ...doc(), markers: Array.from({ length: TIMELINE_LIMITS.markers }, (_, i) => ({ id: `c${i}`, timeMs: i, kind: 'cue' as const })) }
    expect(applyBeatMarkers(full, [1000])).toEqual({ ok: false, reason: 'limit' })
  })

  it('removes all beat markers at once', () => {
    const applied = applyBeatMarkers(ok(addMarker(doc(), 5)).doc, [100, 200])
    if (!applied.ok) throw new Error('apply failed')
    const cleared = ok(removeBeatMarkers(applied.doc))
    expect(markersOf(cleared.doc).map(marker => marker.kind)).toEqual(['cue'])
    expect(removeBeatMarkers(cleared.doc)).toEqual({ ok: false, reason: 'missing' })
  })
})
