import { describe, expect, it } from 'vitest'
import { TimelineDoc, type TimelineClip, type TimelinePatchOp } from '@vis/protocol'
import { DEFAULT_OVERLAY_PLACEMENT, patchTimelineDoc, type PatchContext, type PatchSource } from './timeline-patch'

// Pure reducer tests: no database, sources come from this table
const SOURCES: Record<string, PatchSource> = {
  v1: { assetVersionId: 'v1', kind: 'video', durationMs: 5000 },
  v1b: { assetVersionId: 'v1b', kind: 'video', durationMs: 1500 },
  v2: { assetVersionId: 'v2', kind: 'video', durationMs: 4000 },
  img: { assetVersionId: 'img', kind: 'image', durationMs: null },
  aud: { assetVersionId: 'aud', kind: 'audio', durationMs: 8000 },
}
const NODES: Record<string, string[]> = { shot1: ['v1', 'v1b'], shot2: ['v2'], still: ['img'], music: ['aud'] }

function context(): PatchContext {
  let serial = 0
  return {
    resolveSource({ nodeId, assetVersionId }, fail) {
      const versions = NODES[nodeId]
      if (!versions) return fail('source_node_missing', 'missing', { nodeId })
      const id = assetVersionId ?? versions[0]!
      if (!versions.includes(id)) return fail('source_version_mismatch', 'mismatch', { nodeId })
      return SOURCES[id]!
    },
    sourceOf: id => SOURCES[id],
    newId: () => `gen${++serial}`,
  }
}

const clip = (id: string, nodeId: string, assetVersionId: string, startMs: number, outMs: number, extra: Partial<TimelineClip> = {}): TimelineClip =>
  ({ id, source: { nodeId, assetVersionId }, startMs, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...extra })

function base(): TimelineDoc {
  return {
    version: 1,
    tracks: [
      { id: 'main', kind: 'video', muted: false, volume: 1, clips: [clip('a', 'shot1', 'v1', 0, 2000), clip('b', 'shot2', 'v2', 2000, 3000)] },
      { id: 'pip', kind: 'overlay', muted: false, volume: 1, hidden: false, clips: [] },
      { id: 'sound', kind: 'audio', muted: false, volume: 1, clips: [clip('m', 'music', 'aud', 1000, 4000)] },
    ],
    textTracks: [{ id: 'subs', hidden: false, clips: [{ id: 't1', startMs: 2100, durationMs: 500, text: 'Hello', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }],
  }
}

const patch = (ops: TimelinePatchOp[], doc = base(), linkCaptions = false) => patchTimelineDoc(doc, ops, context(), { linkCaptions })
const valid = (ops: TimelinePatchOp[], doc = base(), linkCaptions = false) => {
  const result = patch(ops, doc, linkCaptions)
  const parsed = TimelineDoc.safeParse(result.doc)
  expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true)
  return result.doc
}
const fails = (ops: TimelinePatchOp[], reason: string, params: Record<string, unknown> = {}, doc = base()) =>
  expect(() => patch(ops, doc)).toThrow(expect.objectContaining({ code: 'invalid_params', details: expect.objectContaining({ reason: `timeline.${reason}`, params: expect.objectContaining(params) }) }))
const main = (doc: TimelineDoc) => doc.tracks[0]!.clips.map(c => [c.id, c.startMs, c.inMs, c.outMs])

describe('clip.insert', () => {
  it('appends to the main track with the current version and full source range, rippling start times', () => {
    const doc = valid([{ kind: 'clip.insert', source: { nodeId: 'shot1' } }])
    expect(main(doc)).toEqual([['a', 0, 0, 2000], ['b', 2000, 0, 3000], ['gen1', 5000, 0, 5000]])
    expect(doc.tracks[0]!.clips[2]).toEqual(clip('gen1', 'shot1', 'v1', 5000, 5000))
  })

  it('inserts at an index with a chosen id and pins a named older version', () => {
    const doc = valid([{ kind: 'clip.insert', id: 'new', index: 1, source: { nodeId: 'shot1', assetVersionId: 'v1b' }, inMs: 500, outMs: 1500 }])
    expect(main(doc)).toEqual([['a', 0, 0, 2000], ['new', 2000, 500, 1500], ['b', 3000, 0, 3000]])
    expect(doc.tracks[0]!.clips[1]!.source.assetVersionId).toBe('v1b')
  })

  it('places images for 3000 ms by default, audio on the first audio track and overlays with the default placement', () => {
    const doc = valid([
      { kind: 'clip.insert', source: { nodeId: 'still' } },
      { kind: 'clip.insert', source: { nodeId: 'music' } },
      { kind: 'clip.insert', trackId: 'pip', source: { nodeId: 'still' }, startMs: 500, outMs: 1200 },
    ])
    expect(doc.tracks[0]!.clips.at(-1)).toMatchObject({ startMs: 5000, inMs: 0, outMs: 3000 })
    expect(doc.tracks[2]!.clips.map(c => [c.startMs, c.outMs])).toEqual([[1000, 4000], [5000, 8000]])
    expect(doc.tracks[1]!.clips[0]).toMatchObject({ startMs: 500, outMs: 1200, overlay: DEFAULT_OVERLAY_PLACEMENT })
  })

  it('keeps free tracks sorted when inserting before existing clips', () => {
    const doc = valid([{ kind: 'clip.insert', source: { nodeId: 'music' }, startMs: 0, outMs: 900 }])
    expect(doc.tracks[2]!.clips.map(c => c.startMs)).toEqual([0, 1000])
  })

  it('refuses wrong kinds, positions, ranges, versions and taken ids with the op index', () => {
    fails([{ kind: 'output.set', loudnessTargetLufs: -14 }, { kind: 'clip.insert', trackId: 'sound', source: { nodeId: 'still' } }], 'source_kind', { opIndex: 1, opKind: 'clip.insert' })
    fails([{ kind: 'clip.insert', source: { nodeId: 'shot1' }, startMs: 10 }], 'patch_position')
    fails([{ kind: 'clip.insert', trackId: 'sound', source: { nodeId: 'music' }, index: 0 }], 'patch_position')
    fails([{ kind: 'clip.insert', source: { nodeId: 'shot1' }, index: 3 }], 'patch_position')
    fails([{ kind: 'clip.insert', source: { nodeId: 'shot1' }, outMs: 9000 }], 'source_range', { opIndex: 0 })
    fails([{ kind: 'clip.insert', source: { nodeId: 'shot1' }, inMs: 3000, outMs: 2000 }], 'patch_trim_range')
    fails([{ kind: 'clip.insert', source: { nodeId: 'shot1', assetVersionId: 'v2' } }], 'source_version_mismatch')
    fails([{ kind: 'clip.insert', source: { nodeId: 'gone' } }], 'source_node_missing', { nodeId: 'gone' })
    fails([{ kind: 'clip.insert', id: 'b', source: { nodeId: 'shot1' } }], 'patch_id_taken', { id: 'b' })
    fails([{ kind: 'clip.insert', trackId: 'subs', source: { nodeId: 'shot1' } }], 'patch_track_kind')
    fails([{ kind: 'clip.insert', trackId: 'nope', source: { nodeId: 'shot1' } }], 'patch_track_missing')
    fails([{ kind: 'clip.insert', index: 0, source: { nodeId: 'shot1' }, transitionIn: { kind: 'crossfade', durationMs: 500 } }], 'patch_transition_first')
  })

  it('needs a target track', () => {
    const doc = base()
    doc.tracks = doc.tracks.filter(track => track.kind !== 'audio')
    fails([{ kind: 'clip.insert', source: { nodeId: 'music' } }], 'patch_track_missing', {}, doc)
  })
})

describe('clip.split', () => {
  it('splits a main clip at a timeline time, moving the fade out to the second half', () => {
    const doc = base()
    doc.tracks[0]!.clips[0] = clip('a', 'shot1', 'v1', 0, 2000, { fadeInMs: 300, fadeOutMs: 400 })
    const result = valid([{ kind: 'clip.split', clipId: 'a', atMs: 800, newClipId: 'a2' }], doc)
    expect(main(result)).toEqual([['a', 0, 0, 800], ['a2', 800, 800, 2000], ['b', 2000, 0, 3000]])
    expect(result.tracks[0]!.clips.slice(0, 2).map(c => [c.fadeInMs, c.fadeOutMs])).toEqual([[300, 0], [0, 400]])
  })

  it('splits by offset at speed, keeps the second half free of the transition and fits fades', () => {
    const doc = base()
    doc.tracks[0]!.clips = [clip('a', 'shot1', 'v1', 0, 2000), clip('b', 'shot2', 'v2', 1500, 3000, { speed: 2, transitionIn: { kind: 'dip', durationMs: 500 }, fadeInMs: 1000 })]
    const result = valid([{ kind: 'clip.split', clipId: 'b', offsetMs: 600 }], doc)
    expect(main(result)).toEqual([['a', 0, 0, 2000], ['b', 1500, 0, 1200], ['gen1', 2100, 1200, 3000]])
    expect(result.tracks[0]!.clips[1]).toMatchObject({ transitionIn: { kind: 'dip', durationMs: 500 }, fadeInMs: 600 })
    expect(result.tracks[0]!.clips[2]!.transitionIn).toBeUndefined()
  })

  it('splits image clips into two display lengths and free clips without overlap at fractional speed', () => {
    const doc = base()
    doc.tracks[0]!.clips.push(clip('i', 'still', 'img', 5000, 3000))
    doc.tracks[2]!.clips = [clip('m', 'music', 'aud', 1000, 1000, { speed: 1.5 })]
    const result = valid([{ kind: 'clip.split', clipId: 'i', atMs: 6000 }, { kind: 'clip.split', clipId: 'm', atMs: 1333 }], doc)
    expect(result.tracks[0]!.clips.slice(2).map(c => [c.startMs, c.inMs, c.outMs])).toEqual([[5000, 0, 1000], [6000, 0, 2000]])
    const [left, right] = result.tracks[2]!.clips
    expect(left!.startMs + Math.round((left!.outMs - left!.inMs) / 1.5)).toBeLessThanOrEqual(right!.startMs)
  })

  it('refuses split points outside the clip or ambiguous ones', () => {
    fails([{ kind: 'clip.split', clipId: 'a', atMs: 2000 }], 'patch_split_point')
    fails([{ kind: 'clip.split', clipId: 'a', atMs: 0 }], 'patch_split_point')
    fails([{ kind: 'clip.split', clipId: 'a' }], 'patch_split_point')
    fails([{ kind: 'clip.split', clipId: 'a', atMs: 10, offsetMs: 10 }], 'patch_split_point')
    fails([{ kind: 'clip.split', clipId: 't1', atMs: 10 }], 'patch_clip_kind')
    fails([{ kind: 'clip.split', clipId: 'zz', atMs: 10 }], 'patch_clip_missing')
  })
})

describe('clip.trim, clip.delete, clip.update, clip.move', () => {
  it('trims main clips by source range or timeline length and ripples later clips', () => {
    const doc = valid([{ kind: 'clip.trim', clipId: 'a', inMs: 500, outMs: 1500 }, { kind: 'clip.update', clipId: 'b', fields: { speed: 2 } }, { kind: 'clip.trim', clipId: 'b', durationMs: 1000 }])
    expect(main(doc)).toEqual([['a', 0, 500, 1500], ['b', 1000, 0, 2000]])
  })

  it('trims free clips in place and moves them only with startMs', () => {
    const doc = valid([{ kind: 'clip.trim', clipId: 'm', inMs: 1000 }, { kind: 'clip.trim', clipId: 'm', startMs: 200 }])
    expect(doc.tracks[2]!.clips[0]).toMatchObject({ startMs: 200, inMs: 1000, outMs: 4000 })
  })

  it('refuses trims past the source, empty ranges, and startMs on the main track', () => {
    fails([{ kind: 'clip.trim', clipId: 'a', outMs: 5100 }], 'source_range', { clipId: 'a' })
    fails([{ kind: 'clip.trim', clipId: 'a', inMs: 5000, outMs: 5040 }], 'source_range')
    fails([{ kind: 'clip.trim', clipId: 'a', inMs: 2000 }], 'patch_trim_range')
    fails([{ kind: 'clip.trim', clipId: 'a', startMs: 10 }], 'patch_position')
    fails([{ kind: 'clip.trim', clipId: 'a' }], 'patch_trim_args')
    fails([{ kind: 'clip.trim', clipId: 'a', outMs: 1000, durationMs: 1000 }], 'patch_trim_args')
  })

  it('deletes with ripple, and the clip that becomes first loses its transition', () => {
    const doc = base()
    doc.tracks[0]!.clips[1] = clip('b', 'shot2', 'v2', 1500, 3000, { transitionIn: { kind: 'crossfade', durationMs: 500 } })
    const result = valid([{ kind: 'clip.delete', clipId: 'a' }, { kind: 'clip.delete', clipId: 'm' }], doc)
    expect(main(result)).toEqual([['b', 0, 0, 3000]])
    expect(result.tracks[0]!.clips[0]!.transitionIn).toBeUndefined()
    expect(result.tracks[2]!.clips).toEqual([])
  })

  it('updates fields, clears speed and crop with null and swaps to another version of the same node', () => {
    const doc = valid([
      { kind: 'clip.trim', clipId: 'a', outMs: 1500 },
      { kind: 'clip.update', clipId: 'a', fields: { volume: 0.5, fadeInMs: 100, speed: 2, crop: { x: 0, y: 0, width: 0.5, height: 0.5 }, assetVersionId: 'v1b' } },
      { kind: 'clip.update', clipId: 'a', fields: { crop: null } },
    ])
    expect(doc.tracks[0]!.clips[0]).toEqual(clip('a', 'shot1', 'v1b', 0, 1500, { volume: 0.5, fadeInMs: 100, speed: 2 }))
    expect(main(doc)[1]).toEqual(['b', 750, 0, 3000])
    expect(valid([{ kind: 'clip.update', clipId: 'a', fields: { speed: 2 } }, { kind: 'clip.update', clipId: 'a', fields: { speed: null } }]).tracks[0]!.clips[0]!.speed).toBeUndefined()
    fails([{ kind: 'clip.update', clipId: 'a', fields: { assetVersionId: 'v2' } }], 'source_version_mismatch')
    // The shorter version no longer holds the clip's range: the op that swaps it is named
    fails([{ kind: 'clip.update', clipId: 'a', fields: { volume: 0 } }, { kind: 'clip.update', clipId: 'a', fields: { assetVersionId: 'v1b' } }], 'source_range', { opIndex: 1, clipId: 'a' })
  })

  it('reorders main clips by index and moves free clips between tracks of the same kind', () => {
    const doc = base()
    doc.tracks.splice(3, 0, { id: 'fx', kind: 'audio', muted: false, volume: 1, clips: [] })
    const result = valid([{ kind: 'clip.move', clipId: 'b', index: 0 }, { kind: 'clip.move', clipId: 'm', trackId: 'fx', startMs: 0 }], doc)
    expect(main(result)).toEqual([['b', 0, 0, 3000], ['a', 3000, 0, 2000]])
    expect(result.tracks.map(track => track.clips.map(c => c.id))).toEqual([['b', 'a'], [], [], ['m']])
    fails([{ kind: 'clip.move', clipId: 'a', trackId: 'sound' }], 'patch_track_kind')
    fails([{ kind: 'clip.move', clipId: 'a' }], 'patch_position')
    fails([{ kind: 'clip.move', clipId: 'a', index: 2 }], 'patch_position')
    fails([{ kind: 'clip.move', clipId: 'm', trackId: 'pip' }], 'patch_track_kind')
    fails([{ kind: 'clip.move', clipId: 'm', index: 0 }], 'patch_position')
  })
})

describe('transitions, tracks, text and output', () => {
  it('sets and removes transitions with ripple, never on the first or a free clip', () => {
    const doc = valid([{ kind: 'transition.set', clipId: 'b', transition: { kind: 'crossfade', durationMs: 500 } }])
    expect(main(doc)).toEqual([['a', 0, 0, 2000], ['b', 1500, 0, 3000]])
    expect(main(valid([{ kind: 'transition.set', clipId: 'b', transition: null }], doc))[1]).toEqual(['b', 2000, 0, 3000])
    fails([{ kind: 'transition.set', clipId: 'a', transition: { kind: 'dip', durationMs: 500 } }], 'patch_transition_first')
    fails([{ kind: 'transition.set', clipId: 'm', transition: { kind: 'dip', durationMs: 500 } }], 'patch_track_kind')
  })

  it('keeps a transition that no longer fits so validation refuses it rather than shortening it', () => {
    const { doc } = patch([{ kind: 'transition.set', clipId: 'b', transition: { kind: 'crossfade', durationMs: 1500 } }, { kind: 'clip.trim', clipId: 'a', outMs: 1000 }])
    expect(doc.tracks[0]!.clips[1]!.transitionIn?.durationMs).toBe(1500)
    expect(TimelineDoc.safeParse(doc).success).toBe(false)
  })

  it('adds tracks into their group and updates or deletes them', () => {
    const doc = valid([
      { kind: 'track.add', trackKind: 'audio', id: 'vo', name: 'Voice', ducking: { enabled: false } },
      { kind: 'track.add', trackKind: 'overlay', id: 'logo', index: 0 },
      { kind: 'track.add', trackKind: 'text', id: 'titles', index: 0, hidden: true },
      { kind: 'track.update', trackId: 'sound', fields: { name: 'Music', volume: 0.5, ducking: { enabled: true, amountDb: 9 } } },
      { kind: 'track.update', trackId: 'titles', fields: { name: 'Titles', hidden: false } },
      { kind: 'track.update', trackId: 'vo', fields: { ducking: null, name: null, muted: true } },
      { kind: 'track.delete', trackId: 'pip' },
    ])
    expect(doc.tracks.map(track => [track.id, track.kind])).toEqual([['main', 'video'], ['logo', 'overlay'], ['sound', 'audio'], ['vo', 'audio']])
    expect(doc.tracks[1]).toEqual({ id: 'logo', kind: 'overlay', muted: false, volume: 1, hidden: false, clips: [] })
    expect(doc.tracks[2]).toMatchObject({ name: 'Music', volume: 0.5, ducking: { enabled: true, amountDb: 9 } })
    expect(doc.tracks[3]).toEqual({ id: 'vo', kind: 'audio', muted: true, volume: 1, clips: [] })
    expect(doc.textTracks!.map(track => [track.id, track.name, track.hidden])).toEqual([['titles', 'Titles', false], ['subs', undefined, false]])
    fails([{ kind: 'track.add', trackKind: 'text', volume: 1 }], 'patch_track_field')
    fails([{ kind: 'track.update', trackId: 'subs', fields: { muted: true } }], 'patch_track_field')
    fails([{ kind: 'track.add', trackKind: 'audio', index: 2 }], 'patch_position')
    fails([{ kind: 'track.delete', trackId: 'nope' }], 'patch_track_missing')
  })

  it('leaves track limits to document validation', () => {
    const { doc } = patch([1, 2, 3, 4].map(() => ({ kind: 'track.add', trackKind: 'audio' }) as const))
    expect(TimelineDoc.safeParse(doc).success).toBe(false)
  })

  it('adds, updates, moves and deletes text, creating a first text track when needed', () => {
    const doc = valid([
      { kind: 'text.add', id: 't0', startMs: 0, durationMs: 800, text: 'Open' },
      { kind: 'track.add', trackKind: 'text', id: 'titles' },
      { kind: 'text.update', clipId: 't1', fields: { text: 'Hi', style: { preset: 'title' }, trackId: 'titles', startMs: 3000 } },
      { kind: 'text.delete', clipId: 't0' },
    ])
    expect(doc.textTracks).toEqual([{ id: 'subs', hidden: false, clips: [] }, { id: 'titles', hidden: false, clips: [{ id: 't1', startMs: 3000, durationMs: 500, text: 'Hi', style: { preset: 'title' }, fadeInMs: 0, fadeOutMs: 0 }] }])
    const empty = base()
    delete empty.textTracks
    const created = valid([{ kind: 'text.add', startMs: 0, durationMs: 300, text: 'A', fadeInMs: 50 }], empty)
    expect(created.textTracks).toEqual([{ id: 'gen1', hidden: false, clips: [{ id: 'gen2', startMs: 0, durationMs: 300, text: 'A', style: { preset: 'subtitle' }, fadeInMs: 50, fadeOutMs: 0 }] }])
    fails([{ kind: 'text.update', clipId: 'a', fields: { text: 'x' } }], 'patch_clip_kind')
    fails([{ kind: 'text.add', trackId: 'main', startMs: 0, durationMs: 300, text: 'A' }], 'patch_track_kind')
  })

  it('sets and clears output and loudness', () => {
    const doc = valid([{ kind: 'output.set', output: { width: 720, height: 1280, fps: 30 }, loudnessTargetLufs: -14 }])
    expect(doc).toMatchObject({ output: { width: 720, height: 1280, fps: 30 }, loudnessTargetLufs: -14 })
    const cleared = valid([{ kind: 'output.set', output: null, loudnessTargetLufs: null }], doc)
    expect('output' in cleared || 'loudnessTargetLufs' in cleared).toBe(false)
    fails([{ kind: 'output.set' }], 'patch_output_args')
  })
})

describe('caption linkage and invariants', () => {
  it('moves linked text with its shot and deletes it with the shot only when asked', () => {
    const moved = valid([{ kind: 'clip.move', clipId: 'b', index: 0 }], base(), true)
    expect(moved.textTracks![0]!.clips[0]!.startMs).toBe(100)
    expect(valid([{ kind: 'clip.move', clipId: 'b', index: 0 }]).textTracks![0]!.clips[0]!.startMs).toBe(2100)
    expect(valid([{ kind: 'clip.delete', clipId: 'b' }], base(), true).textTracks![0]!.clips).toEqual([])
  })

  it('refuses linkage that would overlap other text', () => {
    const doc = base()
    // Text past the last shot belongs to no shot and stays; lengthening a pushes t1 onto it
    doc.textTracks![0]!.clips.push({ id: 't9', startMs: 5000, durationMs: 600, text: 'End', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
    expect(() => patch([{ kind: 'clip.trim', clipId: 'a', outMs: 5000 }], doc, true)).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'timeline.captions_overlap' }) }))
  })

  it('never mutates its input and records the last op behind each clip', () => {
    const doc = base()
    const before = structuredClone(doc)
    const { touched } = patch([{ kind: 'clip.trim', clipId: 'a', outMs: 1000 }, { kind: 'clip.insert', id: 'n', source: { nodeId: 'shot2' } }, { kind: 'clip.update', clipId: 'a', fields: { volume: 0 } }, { kind: 'clip.delete', clipId: 'b' }], doc)
    expect(doc).toEqual(before)
    expect([...touched]).toEqual([['a', 2], ['n', 1], ['main', 3]])
  })

  it('is deterministic for the same input and ids', () => {
    const ops: TimelinePatchOp[] = [{ kind: 'clip.insert', source: { nodeId: 'shot1' } }, { kind: 'clip.split', clipId: 'a', atMs: 1000 }, { kind: 'text.add', startMs: 0, durationMs: 500, text: 'x' }]
    expect(patch(ops).doc).toEqual(patch(ops).doc)
  })
})
