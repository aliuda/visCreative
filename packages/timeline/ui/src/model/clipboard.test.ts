import { describe, expect, it, vi } from 'vitest'
import { TimelineDoc, TIMELINE_LIMITS, clipEndMs, type NodeView, type TextClip, type TimelineClip } from '@vis/protocol'
import { createTimelineDraft } from '../draft'
import type { TimelineEditorHost } from '../types'
import { copyClips, pasteClips, type PasteResult } from './clipboard'
import { removeAudioTrack } from './edit'

const clip = (id: string, startMs: number, length = 2000, extra: Partial<TimelineClip> = {}): TimelineClip => ({
  id, startMs, inMs: 0, outMs: length, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...extra,
})
const text = (id: string, startMs: number): TextClip => ({ id, startMs, durationMs: 1000, text: id, style: { preset: 'cinema', color: '#FF0000' }, fadeInMs: 100, fadeOutMs: 0 })
const doc = (): TimelineDoc => ({
  version: 1,
  tracks: [
    { id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('v1', 0), clip('v2', 2000, 3000, { inMs: 500, outMs: 3500, speed: 1.5, volume: 0.4, fadeInMs: 200, crop: { x: 0.1, y: 0, width: 0.5, height: 1 } })] },
    { id: 'pip', kind: 'overlay', hidden: false, muted: false, volume: 1, clips: [clip('o1', 1000, 1500, { overlay: { x: 0.2, y: 0.3, width: 0.25, opacity: { keys: [{ t: 0, value: 0.5, ease: 'linear' }, { t: 1000, value: 1, ease: 'linear' }] } } })] },
    { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip('a1', 0, 1000, { fadeOutMs: 300 }), clip('a2', 6000, 1000)] },
  ],
  textTracks: [{ id: 'subs', hidden: false, clips: [text('t1', 1200)] }],
})
function pasted(result: PasteResult) {
  if (!result.ok) throw new Error(`paste refused: ${result.reason}`)
  expect(TimelineDoc.safeParse(result.doc).success).toBe(true)
  return result
}
const find = (document: TimelineDoc, id: string) => document.tracks.flatMap(track => track.clips.map(clip => ({ track: track.id, clip }))).find(entry => entry.clip.id === id)

describe('timeline clipboard copy', () => {
  it('keeps every clip property and the offsets from the earliest copied clip', () => {
    const items = copyClips(doc(), ['a2', 'o1', 't1'])
    expect(items.map(item => [item.kind, item.trackId, item.offsetMs, item.clip.id])).toEqual([
      ['media', 'pip', 0, 'o1'], ['media', 'music', 5000, 'a2'], ['text', 'subs', 200, 't1'],
    ])
    expect(items[0]!.clip).toEqual(doc().tracks[1]!.clips[0])
    expect(copyClips(doc(), ['missing'])).toEqual([])
  })
  it('is a snapshot: editing the document after copying does not change the clipboard', () => {
    const source = doc()
    const items = copyClips(source, ['a1'])
    source.tracks[2]!.clips[0]!.volume = 0
    expect(items[0]!.clip).toMatchObject({ volume: 1 })
  })
})

describe('timeline clipboard paste', () => {
  it('places free-track clips at the playhead with fresh IDs, selecting exactly the new clips', () => {
    const before = doc()
    const result = pasted(pasteClips(before, copyClips(before, ['a1']), 3000))
    expect(result.ids).toHaveLength(1)
    const added = find(result.doc, result.ids[0]!)!
    expect(added.track).toBe('music')
    expect(added.clip).toEqual({ ...before.tracks[2]!.clips[0], id: result.ids[0], startMs: 3000 })
    expect(result.ids[0]).not.toBe('a1')
    // Pasting never mutates the document it started from
    expect(before).toEqual(doc())
  })
  it('moves to the next free time instead of overlapping, and keeps relative offsets for several clips', () => {
    const before = doc()
    const blocked = pasted(pasteClips(before, copyClips(before, ['a1']), 6200))
    expect(find(blocked.doc, blocked.ids[0]!)!.clip.startMs).toBe(7000)
    const multi = pasted(pasteClips(before, copyClips(before, ['o1', 't1']), 10_000))
    const [overlay, caption] = multi.ids
    expect(find(multi.doc, overlay!)!.clip.startMs).toBe(10_000)
    expect(find(multi.doc, overlay!)!.clip.overlay).toEqual(before.tracks[1]!.clips[0]!.overlay)
    const pastedText = multi.doc.textTracks![0]!.clips.find(clip => clip.id === caption)!
    expect(pastedText).toMatchObject({ startMs: 10_200, style: { preset: 'cinema', color: '#FF0000' }, fadeInMs: 100 })
  })
  it('inserts main video clips at the nearest cut and ripples later clips, dropping a copied transition', () => {
    const before = doc()
    before.tracks[0]!.clips[1]!.transitionIn = { kind: 'crossfade', durationMs: 500 }
    before.tracks[0]!.clips[1]!.startMs = 1500
    const result = pasted(pasteClips(before, copyClips(before, ['v2']), 1500))
    const video = result.doc.tracks[0]!.clips
    expect(video.map(clip => clip.id)).toEqual(['v1', result.ids[0], 'v2'])
    expect(video[1]).toMatchObject({ startMs: 2000, speed: 1.5, volume: 0.4, crop: { x: 0.1, y: 0, width: 0.5, height: 1 } })
    expect(video[1]!.transitionIn).toBeUndefined()
    expect(video[2]!.startMs).toBe(clipEndMs(video[1]!) - 500)
  })
  it('recreates a removed source track and refuses beyond the timeline limits', () => {
    const before = doc()
    const items = copyClips(before, ['a1'])
    const removed = removeAudioTrack(before, 'music')
    if (!removed.ok) throw new Error('remove failed')
    const result = pasted(pasteClips(removed.doc, items, 0))
    expect(result.doc.tracks.at(-1)).toMatchObject({ kind: 'audio', clips: [{ id: result.ids[0] }] })
    expect(pasteClips(before, items, TIMELINE_LIMITS.maxDurationMs - 10)).toEqual({ ok: false, reason: 'limit' })
    expect(pasteClips(before, [], 0)).toEqual({ ok: false, reason: 'missing' })
    expect(pasteClips(before, items, Number.NaN)).toEqual({ ok: false, reason: 'invalid' })
  })
  it.each([['music', ['a1']], ['video', ['v1']], ['subs', ['t1']], ['pip', ['o1']]])('refuses the whole paste onto locked %s (F3)', (locked, ids) => {
    const before = doc()
    const items = copyClips(before, [...ids, 'a2'].filter((id, index, all) => all.indexOf(id) === index))
    expect(pasteClips(before, items, 2000, { locked: new Set([locked]) })).toEqual({ ok: false, reason: 'locked' })
  })
})

describe('timeline clipboard group placement', () => {
  const music = (clips: TimelineClip[]): TimelineDoc => ({ version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [] }, { id: 'music', kind: 'audio', muted: false, volume: 1, clips }] })
  it('keeps the copied order on a free track, each clip after the one before it, past every occupied range', () => {
    const items = copyClips(music([clip('long', 0, 4000), clip('short', 4000, 1000)]), ['long', 'short'])
    // The 4 s clip cannot fit before 14 s; the 1 s clip would fit at its own offset (10 s) but must not jump ahead of it.
    const result = pasted(pasteClips(music([clip('b1', 7000, 2000), clip('b2', 11_000, 3000)]), items, 6000))
    const [long, short] = result.ids.map(id => find(result.doc, id)!.clip)
    expect([long!.startMs, clipEndMs(long!)]).toEqual([14_000, 18_000])
    expect(short!.startMs).toBe(18_000)
    expect(result.doc.tracks[1]!.clips.map(item => item.id)).toEqual(['b1', 'b2', ...result.ids])
  })
  it('keeps the copied order of text clips too', () => {
    const source: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 'subs', hidden: false, clips: [{ ...text('a', 0), durationMs: 4000 }, text('b', 4000)] }] }
    const target: TimelineDoc = { version: 1, tracks: [], textTracks: [{ id: 'subs', hidden: false, clips: [{ ...text('x', 7000), durationMs: 2000 }, { ...text('y', 11_000), durationMs: 3000 }] }] }
    const result = pasted(pasteClips(target, copyClips(source, ['a', 'b']), 6000))
    const starts = result.ids.map(id => result.doc.textTracks![0]!.clips.find(item => item.id === id)!.startMs)
    expect(starts).toEqual([14_000, 18_000])
  })
})

describe('timeline clipboard video and caption paste with linkage', () => {
  // A 2 s shot with its caption inside it
  const linked = (): TimelineDoc => ({
    version: 1,
    tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('v1', 0)] }],
    textTracks: [{ id: 'subs', hidden: false, clips: [text('t1', 500)] }],
  })
  const node = (document: TimelineDoc): NodeView => ({
    nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 300, h: 200, z: 0, layoutRevision: 1,
    slots: [{ slotId: 'slot', slotKey: 'main', revision: 1, contentType: 'timeline', content: { type: 'timeline', doc: document } }],
  })
  const host = (document: TimelineDoc): TimelineEditorHost => ({ node: node(document), nodes: [], assetUrl: id => id, filmstripUrl: id => id, assetInfo: vi.fn(async () => ({})),
    preview: vi.fn(), commit: vi.fn(async () => 'ok' as const), download: vi.fn(), showOnCanvas: vi.fn(), onClose: vi.fn() })

  it('ripples the existing caption with its shot first, then places the pasted caption on the pasted shot', () => {
    const before = linked()
    const result = pasted(pasteClips(before, copyClips(before, ['v1', 't1']), 0, { linkCaptions: true }))
    const [video, caption] = result.ids
    expect(result.doc.tracks[0]!.clips.map(item => [item.id, item.startMs])).toEqual([[video, 0], ['v1', 2000]])
    expect(result.doc.textTracks![0]!.clips.map(item => [item.id, item.startMs])).toEqual([[caption, 500], ['t1', 2500]])
  })
  it('without linkage leaves the existing caption and places the pasted one after it', () => {
    const before = linked()
    const result = pasted(pasteClips(before, copyClips(before, ['v1', 't1']), 0))
    expect(result.doc.textTracks![0]!.clips.map(item => [item.id, item.startMs])).toEqual([['t1', 500], [result.ids[1], 1500]])
  })
  it('anchors the group to where the pasted video lands, which is the nearest cut rather than the playhead', () => {
    const before = linked()
    // 1.5 s is past the middle of v1, so the copy goes in after it at 2 s; its caption follows to 2.5 s.
    const result = pasted(pasteClips(before, copyClips(before, ['v1', 't1']), 1500, { linkCaptions: true }))
    expect(find(result.doc, result.ids[0]!)!.clip.startMs).toBe(2000)
    expect(result.doc.textTracks![0]!.clips.map(item => [item.id, item.startMs])).toEqual([['t1', 500], [result.ids[1], 2500]])
  })
  it('keeps a caption on its own shot in a mixed audio, video and caption paste at 0', () => {
    // Audio at 0, a later shot at 5–10 s and its caption at 5.5 s: the shot is pasted at the cut at 0, so the caption
    // belongs at 0.5 s, not 5.5 s after the group's earliest clip; the audio clamps to 0 on its own.
    const before: TimelineDoc = {
      version: 1,
      tracks: [
        { id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('v0', 0, 5000), clip('v1', 5000, 5000)] },
        { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip('aud', 0, 3000)] },
      ],
      textTracks: [{ id: 'subs', hidden: false, clips: [text('cap', 5500)] }],
    }
    const items = copyClips(before, ['aud', 'v1', 'cap'])
    expect(items.map(item => [item.clip.id, item.offsetMs])).toEqual([['v1', 5000], ['aud', 0], ['cap', 5500]])
    const result = pasted(pasteClips(before, items, 0, { linkCaptions: true }))
    const [video, audio, caption] = result.ids
    expect(result.doc.tracks[0]!.clips.map(item => [item.id, item.startMs])).toEqual([[video, 0], ['v0', 5000], ['v1', 10_000]])
    // The original caption rippled with its shot; the copy sits 0.5 s into the pasted shot
    expect(result.doc.textTracks![0]!.clips.map(item => [item.id, item.startMs])).toEqual([[caption, 500], ['cap', 10_500]])
    // The original audio holds 0–3 s, so the copy takes the next free time
    expect(find(result.doc, audio!)!.clip.startMs).toBe(3000)
  })
  it('keeps each caption on its own shot when the copied shots were apart', () => {
    const before: TimelineDoc = {
      version: 1,
      tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('a', 0), clip('b', 2000), clip('c', 4000)] }],
      textTracks: [{ id: 'subs', hidden: false, clips: [text('ta', 200), text('tc', 4500)] }],
    }
    // a and c are pasted side by side at the end, 6–8 s and 8–10 s
    const result = pasted(pasteClips(before, copyClips(before, ['a', 'c', 'ta', 'tc']), 6000, { linkCaptions: true }))
    const [a, c, ta, tc] = result.ids
    expect(result.doc.tracks[0]!.clips.filter(item => [a, c].includes(item.id)).map(item => item.startMs)).toEqual([6000, 8000])
    const starts = new Map(result.doc.textTracks![0]!.clips.map(item => [item.id, item.startMs]))
    expect([starts.get(ta!), starts.get(tc!)]).toEqual([6200, 8500])
  })
  it('reaches the draft already linked, so the existing caption moves once, not twice', () => {
    vi.useFakeTimers()
    const controller = createTimelineDraft(host(linked()))
    const draft = controller.getSnapshot()
    const result = pasted(pasteClips(draft.doc, copyClips(draft.doc, ['v1', 't1']), 0, { linkCaptions: draft.captionLinkage }))
    expect(draft.edit(result.doc, { immediate: true, captionsLinked: true })).toBeUndefined()
    expect(controller.getSnapshot().doc.textTracks![0]!.clips.map(item => [item.id, item.startMs])).toEqual([[result.ids[1], 500], ['t1', 2500]])
    controller.dispose()
    vi.useRealTimers()
  })
})
