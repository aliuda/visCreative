import { describe, expect, it, vi } from 'vitest'
import type { NodeView, TextClip, TimelineClip, TimelineDoc } from '@vis/protocol'
import type { TimelineEditorHost } from '../types'
import { createTimelineDraft } from '../draft'
import { createPlaybackClock } from '../player'
import { deleteClips, moveAudio, setTransition, splitClip, trimClip, updateClip, updateTrack } from './edit'
import { updateText } from './text'
import { changesLockedTrack, monitorGain, NO_TRACKS, pruneTrackIds, toggled, trackOfClip } from './tracks'

const clip = (id: string, startMs: number, length = 2000): TimelineClip => ({ id, startMs, inMs: 0, outMs: length, source: { nodeId: id, assetVersionId: id }, volume: 1, fadeInMs: 0, fadeOutMs: 0 })
const text = (id: string, startMs: number): TextClip => ({ id, startMs, durationMs: 400, text: id, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
const doc = (): TimelineDoc => ({
  version: 1,
  tracks: [
    { id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('one', 0), clip('two', 2000)] },
    { id: 'music', kind: 'audio', muted: false, volume: 0.8, clips: [clip('song', 0)] },
    { id: 'voice', kind: 'audio', muted: true, volume: 1, clips: [clip('line', 500)] },
  ],
  textTracks: [{ id: 'subs', hidden: false, clips: [text('caption', 2500)] }],
})
const ok = (result: { ok: true; doc: TimelineDoc } | { ok: false }) => { if (!result.ok) throw new Error('edit refused'); return result.doc }

describe('solo monitoring (I3)', () => {
  it('silences every track outside the solo set and keeps mute decisive', () => {
    const [video, music, voice] = doc().tracks
    expect(monitorGain(music!, NO_TRACKS)).toBe(0.8)
    expect(monitorGain(voice!, NO_TRACKS)).toBe(0)
    expect(monitorGain(video!, new Set(['music']))).toBe(0)
    expect(monitorGain(music!, new Set(['music']))).toBe(0.8)
    // Solo never overrides the author's own mute
    expect(monitorGain(voice!, new Set(['voice']))).toBe(0)
  })
  it('lives on the playback clock and never changes the document', () => {
    const document = doc()
    const before = structuredClone(document)
    const clock = createPlaybackClock(document)
    clock.setSolo!(new Set(['music']))
    expect(document.tracks.map(track => clock.trackGain!(track))).toEqual([0, 0.8, 0])
    clock.setSolo!(NO_TRACKS)
    expect(document.tracks.map(track => clock.trackGain!(track))).toEqual([1, 0.8, 0])
    expect(document).toEqual(before)
    clock.dispose()
  })
})

describe('track ID pruning (F3)', () => {
  it('keeps the same set while every track exists and drops removed tracks', () => {
    const ids = new Set(['music', 'subs'])
    expect(pruneTrackIds(ids, doc())).toBe(ids)
    expect(pruneTrackIds(NO_TRACKS, doc())).toBe(NO_TRACKS)
    const removed = { ...doc(), tracks: doc().tracks.filter(track => track.id !== 'music'), textTracks: [] }
    expect([...pruneTrackIds(ids, removed)]).toEqual([])
    // A ghost solo ID would otherwise keep every remaining track silent
    const pruned = pruneTrackIds(new Set(['music']), removed)
    expect(removed.tracks.map(track => monitorGain(track, pruned))).toEqual([1, 0])
  })
  it('toggles membership without mutating the previous set', () => {
    const first = toggled(NO_TRACKS, 'music')
    expect([...first]).toEqual(['music'])
    expect(NO_TRACKS.size).toBe(0)
    expect(toggled(first, 'music').size).toBe(0)
    expect(trackOfClip(doc(), 'caption')).toBe('subs')
    expect(trackOfClip(doc(), 'line')).toBe('voice')
    expect(trackOfClip(doc(), 'gone')).toBeUndefined()
  })
})

describe('track lock (I3)', () => {
  const locked = new Set(['music', 'subs'])
  it.each([
    ['move', (d: TimelineDoc) => ok(moveAudio(d, 'song', 'music', 4000))],
    ['trim', (d: TimelineDoc) => ok(trimClip(d, 'song', 'out', 1000, { kind: 'audio', durationMs: 2000 }))],
    ['fade', (d: TimelineDoc) => ok(updateClip(d, 'song', { fadeInMs: 300 }))],
    ['split', (d: TimelineDoc) => ok(splitClip(d, 'song', 1000, { kind: 'audio', durationMs: 2000 }))],
    ['delete', (d: TimelineDoc) => ok(deleteClips(d, ['song']))],
    ['move in from another track', (d: TimelineDoc) => ok(moveAudio(d, 'line', 'music', 3000))],
    ['remove the track', (d: TimelineDoc) => ({ ...d, tracks: d.tracks.filter(track => track.id !== 'music') })],
    ['restyle text', (d: TimelineDoc) => ok(updateText(d, 'caption', { text: 'changed' }))],
  ])('refuses %s on a locked track', (_, change) => {
    const before = doc()
    expect(changesLockedTrack(before, change(before), locked)).toBe(true)
  })
  it('guards every static picture field and new transition on a locked main track', () => {
    const before = doc()
    const locked = new Set(['video'])
    for (const patch of [{ color: { contrast: 0.5 } }, { transform: { scale: 2 } }, { opacity: 0 }]) {
      expect(changesLockedTrack(before, ok(updateClip(before, 'one', patch)), locked)).toBe(true)
    }
    expect(changesLockedTrack(before, ok(setTransition(before, 'two', { kind: 'slideleft', durationMs: 500 })), locked)).toBe(true)
  })
  it('allows track settings and edits on other tracks', () => {
    const before = doc()
    expect(changesLockedTrack(before, ok(updateTrack(before, 'music', { muted: true, volume: 0.5, name: 'Score' })), locked)).toBe(false)
    expect(changesLockedTrack(before, ok(setTransition(before, 'two', { kind: 'crossfade', durationMs: 500 })), locked)).toBe(false)
    expect(changesLockedTrack(before, ok(deleteClips(before, ['song'])), NO_TRACKS)).toBe(false)
  })
})

describe('draft lock guard', () => {
  const node = (document: TimelineDoc): NodeView => ({
    nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 300, h: 200, z: 0, layoutRevision: 1,
    slots: [{ slotId: 'slot', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: document } }],
  })
  const host = (document: TimelineDoc): TimelineEditorHost => ({ node: node(document), nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})),
    preview: vi.fn(), commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn() })
  it('refuses after caption linkage, so a linked caption on a locked text track cannot move either', () => {
    vi.useFakeTimers()
    const controller = createTimelineDraft(host(doc()))
    controller.setGuard((before, after) => changesLockedTrack(before, after, new Set(['subs'])) ? 'locked' : undefined)
    const draft = controller.getSnapshot()
    expect(draft.captionLinkage).toBe(true)
    // Deleting the first video clip moves the caption linked to the second one, which sits on the locked text track
    expect(draft.edit(ok(deleteClips(draft.doc, ['one'])), { immediate: true })).toBe('locked')
    expect(controller.getSnapshot().doc).toEqual(doc())
    expect(controller.getSnapshot().canUndo).toBe(false)
    // A track setting on the same track is not a clip change
    expect(draft.edit({ ...draft.doc, textTracks: [{ ...draft.doc.textTracks![0]!, name: 'Subtitles' }] })).toBeUndefined()
    expect(controller.getSnapshot().doc.textTracks![0]!.name).toBe('Subtitles')
    controller.setGuard(undefined)
    expect(controller.getSnapshot().edit(ok(deleteClips(controller.getSnapshot().doc, ['one'])))).toBeUndefined()
    expect(controller.getSnapshot().doc.textTracks![0]!.clips[0]!.startMs).toBe(500)
    controller.dispose()
    vi.useRealTimers()
  })
})
