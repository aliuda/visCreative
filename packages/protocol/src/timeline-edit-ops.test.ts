import { describe, expect, it } from 'vitest'
import { clipEndMs, isMainVideoTrack, TimelineDoc, type TimelineClip, type TimelineTrack } from './timeline'
import { resolveThreePoint, type EditSourceBounds, type TimelineEdit } from './timeline-edit'
import { DEFAULT_OVERLAY_PLACEMENT, editTimeline, fitClipFades, layoutMainTrack, linkMainCaptions } from './timeline-edit-ops'
import { describeTimeline, threePointVectors, timelineEditDocs, timelineEditVectors, vectorBounds, vectorIds } from './timeline-edit-vectors'

describe('RFC 0058 2.1 edit vectors', () => {
  it.each(timelineEditVectors)('$name', ({ doc: docKey, edit, linkCaptions = true, expected }) => {
    const input = timelineEditDocs[docKey]
    const snapshot = structuredClone(input)
    const result = editTimeline(input, edit, { boundsOf: vectorBounds, newId: vectorIds(), linkCaptions })
    expect(input).toEqual(snapshot)
    if (!expected.ok) {
      expect(result).toEqual({ ok: false, reason: expected.reason })
      return
    }
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(TimelineDoc.safeParse(result.doc).success).toBe(true)
    expect(result.boundHit).toBe(expected.boundHit ?? false)
    if (expected.valueMs !== undefined) expect(result.valueMs).toBe(expected.valueMs)
    expect(describeTimeline(result.doc)).toEqual({ ...describeTimeline(input), ...expected.tracks })
  })

  it.each(threePointVectors)('placement: $name', ({ input, expected }) => {
    expect(resolveThreePoint(input)).toEqual(expected)
  })
})

describe('shared timeline helpers', () => {
  it('layouts main track clips end to end and drops first transition', () => {
    const track: Pick<TimelineTrack, 'clips'> = {
      clips: [
        { id: 'c1', source: { nodeId: 'n1', assetVersionId: 'v1' }, startMs: 500, inMs: 0, outMs: 3000, volume: 1, fadeInMs: 0, fadeOutMs: 0, transitionIn: { kind: 'crossfade', durationMs: 500 } },
        { id: 'c2', source: { nodeId: 'n2', assetVersionId: 'v2' }, startMs: 0, inMs: 0, outMs: 4000, volume: 1, fadeInMs: 0, fadeOutMs: 0, transitionIn: { kind: 'crossfade', durationMs: 600 } },
      ],
    }
    layoutMainTrack(track)
    expect(track.clips[0]!.transitionIn).toBeUndefined()
    expect(track.clips[0]!.startMs).toBe(0)
    expect(track.clips[1]!.startMs).toBe(2400)
  })

  it('fits clip fades with fadeIn priority', () => {
    const clip: TimelineClip = { id: 'c1', source: { nodeId: 'n1', assetVersionId: 'v1' }, startMs: 0, inMs: 0, outMs: 1000, volume: 1, fadeInMs: 800, fadeOutMs: 600 }
    fitClipFades(clip)
    expect(clip.fadeInMs).toBe(800)
    expect(clip.fadeOutMs).toBe(200)
    expect(DEFAULT_OVERLAY_PLACEMENT).toEqual({ x: 0.5, y: 0.5, width: 0.25, opacity: 1 })
  })

  it('links captions to moved and deleted main-track clips and rejects overlaps', () => {
    const before = timelineEditDocs.plain
    const afterMoved = structuredClone(before)
    afterMoved.tracks[0]!.clips.splice(0, 1)
    layoutMainTrack(afterMoved.tracks[0]!)
    const linked = linkMainCaptions(before, afterMoved)
    expect(linked).toBeDefined()
    expect(linked!.textTracks![0]!.clips.map(c => `${c.id}@${c.startMs}`)).toEqual(['tB@1000', 'tC@6000'])

    const overlapBefore: TimelineDoc = {
      ...before,
      textTracks: [{ id: 'text', hidden: false, clips: [
        { id: 't1', startMs: 3800, durationMs: 500, text: 'a', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
        { id: 't2', startMs: 4100, durationMs: 500, text: 'b', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 },
      ] }],
    }
    const overlapAfter = structuredClone(overlapBefore)
    overlapAfter.tracks[0]!.clips[0]!.outMs = 5900
    layoutMainTrack(overlapAfter.tracks[0]!)
    expect(linkMainCaptions(overlapBefore, overlapAfter)).toBeUndefined()
  })
})

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function assertGaplessMain(doc: TimelineDoc): number {
  const main = doc.tracks.find(isMainVideoTrack)
  if (!main || main.clips.length === 0) return 0
  expect(main.clips[0]!.startMs).toBe(0)
  expect(main.clips[0]!.transitionIn).toBeUndefined()
  for (let i = 1; i < main.clips.length; i++) {
    const prev = main.clips[i - 1]!
    const cur = main.clips[i]!
    const expectedStart = clipEndMs(prev) - (cur.transitionIn?.durationMs ?? 0)
    expect(cur.startMs).toBe(expectedStart)
  }
  return clipEndMs(main.clips.at(-1)!)
}

describe('seeded deterministic property tests', () => {
  const randInt = (rng: () => number, min: number, max: number) => min + Math.floor(rng() * (max - min + 1))

  function makeRandomDoc(rng: () => number, mixedSpeed: boolean): { doc: TimelineDoc; bounds: Map<string, EditSourceBounds> } {
    const speeds = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4]
    const bounds = new Map<string, EditSourceBounds>()
    const count = randInt(rng, 2, 5)
    const clips: TimelineClip[] = []
    for (let i = 0; i < count; i++) {
      const id = `c${i}`
      const av = `v_${id}`
      const isImg = !mixedSpeed && rng() < 0.2
      if (isImg) {
        bounds.set(av, { kind: 'image' })
        clips.push({ id, source: { nodeId: `n_${id}`, assetVersionId: av }, startMs: 0, inMs: 0, outMs: randInt(rng, 800, 4000), volume: 1, fadeInMs: 0, fadeOutMs: 0 })
      } else {
        const dur = randInt(rng, 8000, 20_000)
        bounds.set(av, { kind: 'video', durationMs: dur })
        const inMs = randInt(rng, 0, 2500)
        const outMs = randInt(rng, inMs + 1500, Math.min(dur, inMs + 6000))
        const speed = mixedSpeed ? speeds[randInt(rng, 0, speeds.length - 1)]! : 1
        clips.push({
          id, source: { nodeId: `n_${id}`, assetVersionId: av }, startMs: 0, inMs, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0,
          ...(speed !== 1 ? { speed } : {}),
        })
      }
    }
    const main: TimelineTrack = { id: 'main', kind: 'video', muted: false, volume: 1, clips }
    if (clips.length >= 2 && rng() < 0.5) {
      const idx = randInt(rng, 1, clips.length - 1)
      const maxTr = Math.min(400, Math.floor(Math.min(clipEndMs(clips[idx - 1]!), clipEndMs(clips[idx]!)) / 3))
      if (maxTr >= 100) clips[idx]!.transitionIn = { kind: 'crossfade', durationMs: maxTr }
    }
    layoutMainTrack(main)
    const musicDur = 15_000
    bounds.set('v_m1', { kind: 'audio', durationMs: musicDur })
    const music: TimelineTrack = {
      id: 'music', kind: 'audio', muted: false, volume: 1,
      clips: [{ id: 'm1', source: { nodeId: 'n_m1', assetVersionId: 'v_m1' }, startMs: 0, inMs: 0, outMs: 6000, volume: 1, fadeInMs: 0, fadeOutMs: 0 }],
    }
    bounds.set('v_new', { kind: 'video', durationMs: 10_000 })
    const total = clipEndMs(main.clips.at(-1)!)
    const textClips = total >= 2000
      ? [
          { id: 't1', startMs: 100, durationMs: 300, text: 'one', style: { preset: 'subtitle' as const }, fadeInMs: 0, fadeOutMs: 0 },
          { id: 't2', startMs: Math.floor(total / 2), durationMs: 300, text: 'two', style: { preset: 'subtitle' as const }, fadeInMs: 0, fadeOutMs: 0 },
        ]
      : []
    const doc: TimelineDoc = { version: 1, tracks: [main, music], textTracks: [{ id: 'text', hidden: false, clips: textClips }] }
    return { doc, bounds }
  }

  function randomEdit(rng: () => number, doc: TimelineDoc, total: number): TimelineEdit {
    const main = doc.tracks[0]!
    const pick = randInt(rng, 0, 5)
    if (pick === 0) {
      const mode = rng() < 0.5 ? 'insert' as const : 'overwrite' as const
      const trackId = rng() < 0.8 ? 'main' : 'music'
      const len = randInt(rng, 500, 3000)
      return { kind: 'place', mode, trackId, startMs: randInt(rng, 0, total + 1000), clip: { source: { nodeId: 'n_new', assetVersionId: 'v_new' }, media: 'video', inMs: 0, outMs: len } }
    }
    if (pick === 1) {
      const startMs = randInt(rng, 0, Math.max(0, total - 1))
      const endMs = startMs + randInt(rng, 100, 3000)
      return { kind: 'extract', range: { startMs, endMs } }
    }
    if (pick === 2) {
      const startMs = randInt(rng, 0, 5000)
      return { kind: 'lift', trackIds: ['music'], range: { startMs, endMs: startMs + randInt(rng, 100, 2000) } }
    }
    const clip = main.clips[randInt(rng, 0, main.clips.length - 1)]!
    const kind = pick === 3 ? 'roll' as const : pick === 4 ? 'slip' as const : 'slide' as const
    return { kind, clipId: clip.id, deltaMs: randInt(rng, -4000, 4000) }
  }

  it('preserves valid TimelineDoc, gapless main track, and exact duration deltas at speed 1', () => {
    const rng = mulberry32(0x58002101)
    let succeeded = 0
    for (let i = 0; i < 600; i++) {
      const { doc, bounds } = makeRandomDoc(rng, false)
      const beforeTotal = assertGaplessMain(doc)
      const edit = randomEdit(rng, doc, beforeTotal)
      const res = editTimeline(doc, edit, { boundsOf: s => bounds.get(s.assetVersionId), newId: vectorIds(), linkCaptions: rng() < 0.7 })
      if (!res.ok) continue
      succeeded++
      expect(TimelineDoc.safeParse(res.doc).success).toBe(true)
      const afterTotal = assertGaplessMain(res.doc)
      if (edit.kind === 'place' && edit.trackId === 'main') {
        const len = edit.clip.outMs - edit.clip.inMs
        const at = Math.min(Math.max(0, Math.round(edit.startMs)), beforeTotal)
        expect(afterTotal).toBe(edit.mode === 'insert' ? beforeTotal + len : Math.max(beforeTotal, at + len))
      } else if (edit.kind === 'extract') {
        const removed = Math.min(edit.range.endMs, beforeTotal) - edit.range.startMs
        expect(afterTotal).toBe(beforeTotal - removed)
      } else {
        expect(afterTotal).toBe(beforeTotal)
      }
    }
    expect(succeeded).toBeGreaterThan(250)
  })

  it('preserves valid TimelineDoc, gapless main track, and bounded drift at mixed speeds (0.25x-4x)', () => {
    const rng = mulberry32(0x58002102)
    let succeeded = 0
    let maxDrift = 0
    for (let i = 0; i < 600; i++) {
      const { doc, bounds } = makeRandomDoc(rng, true)
      const beforeTotal = assertGaplessMain(doc)
      const edit = randomEdit(rng, doc, beforeTotal)
      const res = editTimeline(doc, edit, { boundsOf: s => bounds.get(s.assetVersionId), newId: vectorIds(), linkCaptions: rng() < 0.7 })
      if (!res.ok) continue
      succeeded++
      expect(TimelineDoc.safeParse(res.doc).success).toBe(true)
      const afterTotal = assertGaplessMain(res.doc)
      let expectedTotal = beforeTotal
      if (edit.kind === 'place' && edit.trackId === 'main') {
        const len = edit.clip.outMs - edit.clip.inMs
        const at = Math.min(Math.max(0, Math.round(edit.startMs)), beforeTotal)
        expectedTotal = edit.mode === 'insert' ? beforeTotal + len : Math.max(beforeTotal, at + len)
      } else if (edit.kind === 'extract') {
        expectedTotal = beforeTotal - (Math.min(edit.range.endMs, beforeTotal) - edit.range.startMs)
      }
      const drift = Math.abs(afterTotal - expectedTotal)
      if (drift > maxDrift) maxDrift = drift
      expect(drift).toBeLessThanOrEqual(8)
    }
    expect(succeeded).toBeGreaterThan(250)
    expect(maxDrift).toBeLessThanOrEqual(8)
  })
})
