import { describe, expect, it, vi } from 'vitest'
import { TimelineDoc, TIMELINE_LIMITS, clipDurationMs, clipEndMs, type NodeView, type TextClip, type TimelineClip, type TimelineTrack } from '@vis/protocol'
import { createTimelineDraft } from '../draft'
import type { TimelineEditorHost } from '../types'
import { canDetachAudio, detachAudio, removeClipSilences, setLoudnessTarget, setTrackDucking, type PolishResult } from './av-polish'
import { sameDocument } from './edit'

const clip = (id: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
  id, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, startMs: 0, inMs: 0, outMs: 4000, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...overrides,
})
const track = (id: string, kind: TimelineTrack['kind'], clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack => ({ id, kind, muted: false, volume: 1, clips, ...overrides })
const caption = (id: string, startMs: number, durationMs = 400): TextClip => ({ id, startMs, durationMs, text: id, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
function valid<T extends object>(result: PolishResult<T>) {
  if (!result.ok) throw new Error(`refused: ${result.reason}`)
  expect(TimelineDoc.safeParse(result.doc).success).toBe(true)
  return result
}
const video = { kind: 'video' as const, hasAudio: true }

describe('Detach audio (Pack C)', () => {
  it('places a time-aligned copy of the sound on a free audio track and mutes the video clip (I2)', () => {
    const doc: TimelineDoc = { version: 1, tracks: [
      track('v', 'video', [clip('a', { outMs: 3000 }), clip('b', { startMs: 2500, inMs: 1000, outMs: 5000, speed: 2, volume: 0.8, fadeOutMs: 300, transitionIn: { kind: 'crossfade', durationMs: 500 } })], { volume: 0.5 }),
      track('music', 'audio', [clip('m', { startMs: 2000, outMs: 2000 })]),
      track('sfx', 'audio', []),
    ] }
    const result = valid(detachAudio(doc, 'b', video))
    const audio = result.doc.tracks.find(t => t.id === result.trackId)!
    // The music track is busy at 2.5 s, so the next free audio track takes it
    expect(result).toMatchObject({ trackId: 'sfx', trackAdded: false })
    const sound = audio.clips.find(c => c.id === result.audioClipId)!
    // The transition's fade-in is what was heard, so it carries over; volume folds in the track level
    expect(sound).toMatchObject({ source: { nodeId: 'node_b', assetVersionId: 'asset_b' }, startMs: 2500, inMs: 1000, outMs: 5000, speed: 2, volume: 0.4, fadeInMs: 500, fadeOutMs: 300 })
    expect(clipEndMs(sound)).toBe(clipEndMs(result.doc.tracks[0]!.clips[1]!))
    expect(result.doc.tracks[0]!.clips[1]).toMatchObject({ id: 'b', volume: 0, startMs: 2500 })
    expect(result.doc.tracks[0]!.clips[0]!.volume).toBe(1)
  })

  it('adds an audio track when none is free and refuses at the four-track limit (F2)', () => {
    const busy = (id: string) => track(id, 'audio', [clip(`${id}_c`, { outMs: 9000 })])
    const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('a')]), busy('a1'), busy('a2')] }
    const added = valid(detachAudio(doc, 'a', video))
    expect(added).toMatchObject({ trackAdded: true })
    expect(added.doc.tracks.filter(t => t.kind === 'audio')).toHaveLength(3)
    const full: TimelineDoc = { ...doc, tracks: [...doc.tracks, busy('a3'), busy('a4')] }
    expect(detachAudio(full, 'a', video)).toEqual({ ok: false, reason: 'tracksFull' })
  })

  it('refuses sources without sound, muted clips and tracks, images and audio clips (F2)', () => {
    const doc: TimelineDoc = { version: 1, tracks: [
      track('v', 'video', [clip('a'), clip('silent', { startMs: 4000, volume: 0 })]),
      track('o', 'overlay', [clip('logo', { overlay: { x: 0.5, y: 0.5, width: 0.2, opacity: 1 } })], { muted: true }),
      track('m', 'audio', [clip('music')]),
    ] }
    expect(detachAudio(doc, 'a', { kind: 'video', hasAudio: false })).toEqual({ ok: false, reason: 'noAudio' })
    expect(detachAudio(doc, 'silent', video)).toEqual({ ok: false, reason: 'alreadyMuted' })
    expect(detachAudio(doc, 'logo', video)).toEqual({ ok: false, reason: 'alreadyMuted' })
    expect(detachAudio(doc, 'a', { kind: 'image', hasAudio: false })).toEqual({ ok: false, reason: 'kind' })
    expect(detachAudio(doc, 'music', { kind: 'audio', hasAudio: true })).toEqual({ ok: false, reason: 'kind' })
    expect(detachAudio(doc, 'gone', video)).toEqual({ ok: false, reason: 'missing' })
    expect([canDetachAudio(doc, 'a', 'video'), canDetachAudio(doc, 'silent', 'video'), canDetachAudio(doc, 'music', 'audio')]).toEqual([true, false, false])
  })
})

describe('Ripple silence removal (Pack C)', () => {
  const speechDoc = (): TimelineDoc => ({ version: 1, tracks: [
    track('v', 'video', [clip('talk', { outMs: 10_000, fadeInMs: 200, fadeOutMs: 300, crop: { x: 0.1, y: 0, width: 0.8, height: 1 } }), clip('next', { startMs: 9600, outMs: 2000, transitionIn: { kind: 'dip', durationMs: 400 } })]),
    track('m', 'audio', [clip('music', { outMs: 12_000 })]),
  ], textTracks: [{ id: 't', hidden: false, clips: [caption('hello', 500), caption('world', 6200), caption('after', 10_500)] }] })

  it('cuts padded silences, keeps word edges and ripples the main track (I2)', () => {
    // Pauses 2–4 s and 5–8 s inside a 10 s clip
    const result = valid(removeClipSilences(speechDoc(), 'talk', [{ startMs: 2000, endMs: 4000 }, { startMs: 5000, endMs: 8000 }]))
    const [a, b, c, next] = result.doc.tracks[0]!.clips
    expect([a, b, c].map(piece => [piece!.inMs, piece!.outMs])).toEqual([[0, 2120], [3880, 5120], [7880, 10_000]])
    expect([a!.id, b!.id === 'talk', c!.id === 'talk']).toEqual(['talk', false, false])
    expect([a!.fadeInMs, a!.fadeOutMs, b!.fadeInMs, b!.fadeOutMs, c!.fadeInMs, c!.fadeOutMs]).toEqual([200, 0, 0, 0, 0, 300])
    expect(b!.crop).toEqual(a!.crop)
    expect([b!.startMs, c!.startMs]).toEqual([2120, 3360])
    expect(next).toMatchObject({ id: 'next', startMs: clipEndMs(c!) - 400, transitionIn: { kind: 'dip', durationMs: 400 } })
    expect(result).toMatchObject({ removedCount: 2, removedMs: 1760 + 2760, limited: false })
    // Other tracks keep their place: the music is untouched
    expect(result.doc.tracks[1]).toEqual(speechDoc().tracks[1])
  })

  it('moves linked captions with their words, and the draft records one undo step', async () => {
    const host: TimelineEditorHost = { node: { nodeId: 'tl', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: speechDoc() } }] } as NodeView,
      nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})), preview: vi.fn(), commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn() }
    const draft = createTimelineDraft(host)
    const before = draft.getSnapshot().doc
    const result = valid(removeClipSilences(before, 'talk', [{ startMs: 2000, endMs: 4000 }, { startMs: 5000, endMs: 8000 }], { captionLinkage: true }))
    expect(draft.getSnapshot().edit(result.doc, { immediate: true })).toBeUndefined()
    const captions = draft.getSnapshot().doc.textTracks![0]!.clips
    // 'world' sat at 6.2 s inside the second pause, so it moves to the next kept word at 3.36 s
    expect(captions.map(c => [c.id, c.startMs])).toEqual([['hello', 500], ['world', 3360], ['after', 10_500 - 4520]])
    draft.getSnapshot().undo()
    expect(sameDocument(draft.getSnapshot().doc, before)).toBe(true)
    expect(draft.getSnapshot().canUndo).toBe(false)
    draft.dispose()
  })

  it('removes edge pauses without padding the clip boundary and handles speed', () => {
    const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('talk', { inMs: 1000, outMs: 9000, speed: 2 })])] }
    const result = valid(removeClipSilences(doc, 'talk', [{ startMs: 0, endMs: 2000 }, { startMs: 8000, endMs: 9500 }]))
    const pieces = result.doc.tracks[0]!.clips
    expect(pieces.map(p => [p.inMs, p.outMs, p.speed])).toEqual([[1880, 8120, 2]])
    expect(result.removedMs).toBe(clipDurationMs({ inMs: 1000, outMs: 9000, speed: 2 }) - clipDurationMs(pieces[0]!))
  })

  it('leaves the freed time as a gap on audio tracks so neighbours stay put', () => {
    const doc: TimelineDoc = { version: 1, tracks: [track('a', 'audio', [clip('vo', { startMs: 1000 }), clip('later', { startMs: 6000, outMs: 1000 })])] }
    const result = valid(removeClipSilences(doc, 'vo', [{ startMs: 1000, endMs: 2000 }], { sourceKind: 'audio' }))
    const clips = result.doc.tracks[0]!.clips
    expect(clips.map(c => [c.id === 'vo' ? 'vo' : c.id === 'later' ? 'later' : 'new', c.startMs, c.inMs, c.outMs])).toEqual([['vo', 1000, 0, 1120], ['new', 2120, 1880, 4000], ['later', 6000, 0, 1000]])
  })

  it('refuses without mutating when nothing is long enough to remove or everything is silent (F3)', () => {
    const doc = speechDoc()
    expect(removeClipSilences(doc, 'talk', [])).toEqual({ ok: false, reason: 'noSilences' })
    // 300 ms of pause minus 2 × 120 ms padding leaves 60 ms: below the 100 ms minimum
    expect(removeClipSilences(doc, 'talk', [{ startMs: 3000, endMs: 3300 }])).toEqual({ ok: false, reason: 'noSilences' })
    expect(removeClipSilences(doc, 'talk', [{ startMs: 20_000, endMs: 30_000 }])).toEqual({ ok: false, reason: 'noSilences' })
    expect(removeClipSilences(doc, 'talk', [{ startMs: 0, endMs: 10_000 }])).toEqual({ ok: false, reason: 'allSilent' })
    // A sliver of sound under the 100 ms minimum at the edge counts as silent too (30 ms of sound + 20 ms padding)
    expect(removeClipSilences(doc, 'talk', [{ startMs: 30, endMs: 10_000 }], { padMs: 20 })).toEqual({ ok: false, reason: 'allSilent' })
    // With the default padding the same sound keeps 150 ms and survives
    expect(removeClipSilences(doc, 'talk', [{ startMs: 30, endMs: 10_000 }])).toMatchObject({ ok: true, removedCount: 1 })
    expect(removeClipSilences(doc, 'talk', [{ startMs: 1000, endMs: 2000 }], { sourceKind: 'image' })).toEqual({ ok: false, reason: 'kind' })
    expect(doc).toEqual(speechDoc())
  })

  it('never creates zero-length or overlapping pieces and keeps the shortest pauses at the clip limit', () => {
    const pauses = Array.from({ length: TIMELINE_LIMITS.clipsPerTrack + 20 }, (_, i) => ({ startMs: 1000 + i * 2000, endMs: 1000 + i * 2000 + 600 + (i % 7) * 100 }))
    const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('long', { outMs: 1000 + pauses.length * 2000 })])] }
    const result = valid(removeClipSilences(doc, 'long', pauses, { padMs: 120 }))
    const pieces = result.doc.tracks[0]!.clips
    expect(pieces).toHaveLength(TIMELINE_LIMITS.clipsPerTrack)
    expect(result.limited).toBe(true)
    expect(pieces.every(piece => piece.outMs > piece.inMs && clipDurationMs(piece) >= 1)).toBe(true)
    // The longest pauses (1200 ms) were all removed before any shorter one
    const kept = pieces.slice(1).map((piece, i) => piece.inMs - pieces[i]!.outMs)
    expect(kept.filter(gap => gap === 1200 - 240).length).toBe(pauses.filter(p => p.endMs - p.startMs === 1200).length)
  })
})

describe('Ducking and loudness edits (Pack C)', () => {
  const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', []), track('m', 'audio', [])] }
  it('sets ducking on audio tracks only and records it as a document change', () => {
    const on = valid(setTrackDucking(doc, 'm', { enabled: true }))
    expect(on.doc.tracks[1]!.ducking).toEqual({ enabled: true, amountDb: 12 })
    expect(sameDocument(doc, on.doc)).toBe(false)
    const deeper = valid(setTrackDucking(on.doc, 'm', { enabled: true, amountDb: 18 }))
    expect(sameDocument(on.doc, deeper.doc)).toBe(false)
    expect(valid(setTrackDucking(deeper.doc, 'm', null)).doc).toEqual(doc)
    expect(setTrackDucking(doc, 'v', { enabled: true })).toEqual({ ok: false, reason: 'kind' })
  })
  it('sets and clears the loudness target (I1: cleared is the old document)', () => {
    const set = valid(setLoudnessTarget(doc, -14))
    expect(set.doc.loudnessTargetLufs).toBe(-14)
    expect(sameDocument(doc, set.doc)).toBe(false)
    expect(valid(setLoudnessTarget(set.doc, null)).doc).toEqual(doc)
    expect(setLoudnessTarget(doc, -50)).toEqual({ ok: false, reason: 'limit' })
  })
})

describe('Pack C review corrections', () => {
  it('detaches onto an audible, un-ducked track and keeps the heard gain (item 2)', () => {
    const doc: TimelineDoc = { version: 1, tracks: [
      track('v', 'video', [clip('a', { volume: 1.5 })], { volume: 1.2 }),
      track('muted', 'audio', [], { muted: true }),
      track('music', 'audio', [], { ducking: { enabled: true, amountDb: 12 } }),
      track('quiet', 'audio', [], { volume: 0 }),
      track('open', 'audio', []),
    ] }
    // Muted, ducked and silent tracks are skipped; 1.5 × 1.2 = 1.8 lands on the audible track at unity
    const result = valid(detachAudio(doc, 'a', video))
    expect(result).toMatchObject({ trackId: 'open', trackAdded: false })
    expect(result.doc.tracks[4]!.clips[0]!.volume).toBe(1.8)
    // At 0.5 the open track would need a 3.6 clip, beyond one clip's range, and all four tracks exist
    const half = structuredClone(doc)
    half.tracks[4]!.volume = 0.5
    expect(detachAudio(half, 'a', video)).toEqual({ ok: false, reason: 'tracksFull' })
  })

  it('creates a track when every free one is muted, ducked or silent, preserving clip × track gain', () => {
    const doc: TimelineDoc = { version: 1, tracks: [
      track('v', 'video', [clip('a', { volume: 2 })], { volume: 2 }),
      track('muted', 'audio', [], { muted: true }),
      track('music', 'audio', [], { ducking: { enabled: true } }),
      track('quiet', 'audio', [], { volume: 0 }),
    ] }
    const result = valid(detachAudio(doc, 'a', video))
    const target = result.doc.tracks.find(t => t.id === result.trackId)!
    expect(result.trackAdded).toBe(true)
    expect(target.ducking).toBeUndefined()
    expect(target.muted).toBe(false)
    // 2 × 2 = 4 heard: a clip carries at most 2, so the new track carries the rest
    expect(target.clips[0]!.volume * target.volume).toBe(4)
    // A reused track at 0.5 gets a louder clip so the product stays what was heard
    const half: TimelineDoc = { version: 1, tracks: [track('v', 'video', [clip('b', { volume: 0.6 })]), track('half', 'audio', [], { volume: 0.5 })] }
    const reused = valid(detachAudio(half, 'b', video))
    expect(reused.trackId).toBe('half')
    expect(reused.doc.tracks[1]!.clips[0]!.volume).toBe(1.2)
  })

  it('shifts linked captions once when ripple shrinks the incoming transition (item 3)', () => {
    // A 0–3 s, B from 2 s with a 1 s transition; a pause in B leaves a 420 ms first piece, so the transition becomes 420 ms
    const doc: TimelineDoc = { version: 1, tracks: [track('v', 'video', [
      clip('a', { outMs: 3000 }),
      clip('b', { startMs: 2000, outMs: 6000, transitionIn: { kind: 'crossfade', durationMs: 1000 } }),
    ])], textTracks: [{ id: 't', hidden: false, clips: [caption('word', 2040)] }] }
    const host = { node: { nodeId: 'tl', kind: 'timeline', x: 0, y: 0, w: 1, h: 1, z: 0, layoutRevision: 1, slots: [{ slotId: 's', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc } }] } as NodeView,
      nodes: [], assetUrl: (id: string) => id, filmstripUrl: (id: string) => id, assetInfo: vi.fn(async () => ({})), preview: vi.fn(), commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn() } satisfies TimelineEditorHost
    const draft = createTimelineDraft(host)
    const result = valid(removeClipSilences(draft.getSnapshot().doc, 'b', [{ startMs: 300, endMs: 4000 }], { captionLinkage: true }))
    const first = result.doc.tracks[0]!.clips[1]!
    expect([first.inMs, first.outMs, first.transitionIn?.durationMs, first.startMs]).toEqual([0, 420, 420, 2580])
    expect(draft.getSnapshot().edit(result.doc, { immediate: true })).toBeUndefined()
    // 40 ms into B's first piece, which now starts at 2580 ms
    expect(draft.getSnapshot().doc.textTracks![0]!.clips[0]!.startMs).toBe(2620)
    draft.dispose()
  })
})
