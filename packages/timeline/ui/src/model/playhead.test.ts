import { describe, expect, it } from 'vitest'
import type { TimelineClip, TimelineDoc } from '@vis/protocol'
import { clipsUnderPlayhead, followSelection, followStep, planSplit, playheadMismatch, playheadMoved } from './playhead'

const clip = (id: string, startMs = 0, inMs = 0, outMs = 2000): TimelineClip => ({
  id, startMs, inMs, outMs, source: { nodeId: `node_${id}`, assetVersionId: `asset_${id}` }, volume: 1, fadeInMs: 0, fadeOutMs: 0,
})
const caption = (id: string, startMs: number, durationMs: number) => ({ id, startMs, durationMs, text: 'Title', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
// Main video A 0–2 s and B 2–4 s; music 0.5–2.5 s; two overlays 1–3 s, the upper one hidden;
// caption T 3–4 s over B, caption T2 4.5–5 s with nothing else under it; a gap from 5 s on
const doc = (): TimelineDoc => ({
  version: 1,
  tracks: [
    { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip('m1', 500)] },
    { id: 'video', kind: 'video', muted: false, volume: 1, clips: [clip('A'), clip('B', 2000)] },
    { id: 'o1', kind: 'overlay', muted: false, volume: 1, clips: [{ ...clip('lower', 1000), overlay: { x: 0.5, y: 0.5, width: 0.2 } }] },
    { id: 'o2', kind: 'overlay', muted: false, volume: 1, hidden: true, clips: [{ ...clip('upperHidden', 1000), overlay: { x: 0.5, y: 0.5, width: 0.2 } }] },
  ],
  textTracks: [{ id: 'text', hidden: false, clips: [caption('T', 3000, 1000), caption('T2', 4500, 500)] }],
} as TimelineDoc)

describe('clips under the playhead', () => {
  it('orders main video, visible overlays, captions, audio, then hidden overlays', () => {
    expect(clipsUnderPlayhead(doc(), 1500)).toEqual(['A', 'lower', 'm1', 'upperHidden'])
    expect(clipsUnderPlayhead(doc(), 3500)).toEqual(['B', 'T'])
  })
  it('covers [startMs, endMs): a clip from its first frame, not at its end', () => {
    expect(clipsUnderPlayhead(doc(), 2000)[0]).toBe('B')
    expect(clipsUnderPlayhead(doc(), 2000)).not.toContain('A')
    expect(clipsUnderPlayhead(doc(), 0)).toEqual(['A'])
  })
  it('includes caption-only spans and limits to media on request', () => {
    expect(clipsUnderPlayhead(doc(), 4700)).toEqual(['T2'])
    expect(clipsUnderPlayhead(doc(), 4700, { media: true })).toEqual([])
    expect(clipsUnderPlayhead(doc(), 3500, { media: true })).toEqual(['B'])
  })
})

describe('playhead mismatch', () => {
  it('is none without a selection or when a selected clip covers the playhead', () => {
    expect(playheadMismatch(doc(), [], 500).mismatch).toBe('none')
    expect(playheadMismatch(doc(), ['B', 'A'], 500).mismatch).toBe('none')
    expect(playheadMismatch(doc(), ['T'], 3500).mismatch).toBe('none')
  })
  it('treats a clip first frame as under the playhead, where Jump to selected lands', () => {
    expect(playheadMismatch(doc(), ['A'], 0).mismatch).toBe('none')
    expect(playheadMismatch(doc(), ['B'], 2000).mismatch).toBe('none')
    expect(playheadMismatch(doc(), ['T'], 3000).mismatch).toBe('none')
  })
  it('offers the clip under the playhead, a caption included', () => {
    expect(playheadMismatch(doc(), ['B'], 500)).toEqual({ mismatch: 'other', clipId: 'A' })
    expect(playheadMismatch(doc(), ['A'], 4700)).toEqual({ mismatch: 'other', clipId: 'T2' })
  })
  it('reports a gap as outside with nothing to select, so only Jump to selected is offered', () => {
    expect(playheadMismatch(doc(), ['A'], 5500)).toEqual({ mismatch: 'outside', clipId: undefined })
  })
})

describe('split plan', () => {
  it('splits every media clip the playhead is inside when nothing is selected', () => {
    expect(planSplit(doc(), [], 1500)).toEqual({ kind: 'split', targets: ['A', 'lower', 'm1', 'upperHidden'] })
    expect(planSplit(doc(), [], 3500)).toEqual({ kind: 'split', targets: ['B'] })
  })
  it('splits only selected clips the playhead is inside', () => {
    expect(planSplit(doc(), ['A', 'B'], 1500)).toEqual({ kind: 'split', targets: ['A'] })
  })
  it('never falls through to an unselected clip when the selection is away from the playhead', () => {
    expect(planSplit(doc(), ['B'], 500)).toEqual({ kind: 'other', clipId: 'A', splitId: 'A' })
  })
  it('keeps the selected clip first frame a quiet no-op, not a mismatch', () => {
    expect(planSplit(doc(), ['B'], 2000)).toEqual({ kind: 'split', targets: [] })
    expect(planSplit(doc(), ['T'], 3500)).toEqual({ kind: 'split', targets: [] })
  })
  it('splits only the strict interior of a media clip', () => {
    // B starts here so it cannot split; the visible overlay runs through and ranks next
    expect(planSplit(doc(), ['A'], 2000)).toEqual({ kind: 'other', clipId: 'B', splitId: 'lower' })
  })
  it('offers a caption for selection but never for splitting', () => {
    expect(planSplit(doc(), ['A'], 4700)).toEqual({ kind: 'other', clipId: 'T2', splitId: undefined })
  })
  it('reports outside over a gap', () => {
    expect(planSplit(doc(), ['A'], 5500)).toEqual({ kind: 'outside' })
  })
})

describe('follow playhead', () => {
  const base = { enabled: true, interacting: false, selection: [] as readonly string[], previous: 'A', current: 'B', covered: false }
  it('does nothing while disabled, which is the default', () => {
    expect(followSelection({ ...base, enabled: false })).toBeNull()
  })
  it('selects the clip the playhead enters for an empty or single selection', () => {
    expect(followSelection(base)).toEqual(['B'])
    expect(followStep(doc(), 2500, { enabled: true, interacting: false, hold: false, selection: ['A'], previous: 'A' })).toEqual({ select: ['B'], previous: 'B' })
  })
  it('never replaces a multi-selection', () => {
    expect(followSelection({ ...base, selection: ['A', 'm1'] })).toBeNull()
  })
  it('leaves a hand-picked clip alone until the playhead enters another clip', () => {
    expect(followSelection({ ...base, previous: 'B', selection: ['m1'] })).toBeNull()
    expect(followSelection({ ...base, current: undefined })).toBeNull()
  })
  it('never switches away from a selected clip that still covers the playhead, such as a caption over B', () => {
    expect(followStep(doc(), 3000, { enabled: true, interacting: false, hold: false, selection: ['T'], previous: 'A' })).toEqual({ select: null, previous: 'B' })
  })
  it('waits during a pointer gesture or text entry and looks again afterwards', () => {
    const during = followStep(doc(), 2500, { enabled: true, interacting: true, hold: false, selection: ['A'], previous: 'A' })
    expect(during).toEqual({ select: null, previous: 'A' })
    expect(followStep(doc(), 2500, { enabled: true, interacting: false, hold: false, selection: ['A'], previous: during.previous }).select).toEqual(['B'])
  })
  it('consumes an explicit Jump to selected seek without selecting', () => {
    const jump = followStep(doc(), 3000, { enabled: true, interacting: false, hold: true, selection: ['m1'], previous: 'A' })
    expect(jump).toEqual({ select: null, previous: 'B' })
    // The next frame inside the same clip still selects nothing
    expect(followStep(doc(), 3100, { enabled: true, interacting: false, hold: false, selection: ['m1'], previous: jump.previous }).select).toBeNull()
  })
})

describe('split notice expiry', () => {
  it('stays while the playhead rests where S was pressed and expires on any move, playback frames included', () => {
    expect(playheadMoved(500, 500)).toBe(false)
    expect(playheadMoved(500, 516.7)).toBe(true)
    expect(playheadMoved(500, 2100)).toBe(true)
  })
})
