import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveTrackTargets, timelineEditDocs, vectorBounds, type editTimeline, type TimelineDoc, type TimelineEditOptions, type TimelineEditResult } from '@vis/protocol'
import { beginTrim, endTrim, isTarget, marksOf, moveTrim, NO_MARKS, placeTarget, previewClips, readTrackTargets, refusalKey, toggleTrackTarget, trimEdit, withMarks, writeTrackTargets, type SourceMarks } from './edit-session'

const { plain, fast, empty } = timelineEditDocs
const track = (doc: TimelineDoc, id: string) => doc.tracks.find(track => track.id === id)!
const options: TimelineEditOptions = { boundsOf: vectorBounds, newId: () => 'new', linkCaptions: true }
const moved = (doc: TimelineDoc): TimelineDoc => {
  const next = structuredClone(doc)
  next.tracks[0]!.clips[1]!.volume = 0.5
  return next
}

describe('source marks', () => {
  it('are kept per asset version and never shared', () => {
    let marks: SourceMarks = new Map()
    expect(marksOf(marks, 'v1')).toBe(NO_MARKS)
    marks = withMarks(marks, 'v1', { inMs: 100, outMs: 900 })
    const second = withMarks(marks, 'v2', { inMs: 5, outMs: null })
    expect(marksOf(second, 'v1')).toEqual({ inMs: 100, outMs: 900 })
    expect(marksOf(second, 'v2')).toEqual({ inMs: 5, outMs: null })
    // State updates need a new map
    expect(marksOf(marks, 'v2')).toBe(NO_MARKS)
    expect(marksOf(second, undefined)).toBe(NO_MARKS)
  })
})

describe('track targets', () => {
  let stored: Map<string, string>
  beforeEach(() => {
    stored = new Map()
    vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value) } })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('round-trips per timeline node', () => {
    writeTrackTargets('node1', { picture: 'main', sound: null })
    expect([...stored.keys()]).toEqual(['vis.timeline.trackTargets.node1'])
    expect(readTrackTargets('node1')).toEqual({ picture: 'main', sound: null })
    expect(readTrackTargets('node2')).toBeUndefined()
  })
  it.each(['{', 'null', '[]', '"main"', '{"picture":"main"}', '{"picture":1,"sound":null}', '{"picture":null,"sound":null,"extra":1}'])('falls back to the defaults on malformed storage %s', value => {
    stored.set('vis.timeline.trackTargets.node1', value)
    expect(readTrackTargets('node1')).toBeUndefined()
    expect(resolveTrackTargets(plain, readTrackTargets('node1'))).toEqual({ picture: 'main', sound: 'music' })
  })
  it('works without storage', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } })
    expect(readTrackTargets('node1')).toBeUndefined()
    expect(() => writeTrackTargets('node1', { picture: null, sound: null })).not.toThrow()
  })
  it('turns a target off and on again, and holds one per kind', () => {
    const off = toggleTrackTarget(plain, undefined, track(plain, 'main'))
    expect(resolveTrackTargets(plain, off)).toEqual({ picture: null, sound: 'music' })
    expect(resolveTrackTargets(plain, toggleTrackTarget(plain, off, track(plain, 'main')))).toEqual({ picture: 'main', sound: 'music' })
    const doc: TimelineDoc = { ...plain, tracks: [...plain.tracks, { ...track(plain, 'music'), id: 'voice', clips: [] }] }
    const voice = resolveTrackTargets(doc, toggleTrackTarget(doc, undefined, track(doc, 'voice')))
    expect(doc.tracks.filter(candidate => isTarget(voice, candidate)).map(candidate => candidate.id)).toEqual(['main', 'voice'])
  })
  it('saving one choice does not record a missing audio track as turned off', () => {
    const silent: TimelineDoc = { ...plain, tracks: [track(plain, 'main')] }
    const saved = toggleTrackTarget(silent, undefined, track(silent, 'main'))
    expect(resolveTrackTargets(plain, saved).sound).toBe('music')
    expect(placeTarget(silent, saved, 'audio')).toEqual({ trackId: null })
  })
  it('asks for a new track only when the author has not turned the target off', () => {
    expect(placeTarget(empty, undefined, 'image')).toEqual({ trackId: null })
    expect(placeTarget(empty, { picture: null, sound: 'default' }, 'video')).toBe('off')
    expect(placeTarget(plain, undefined, 'image')).toEqual({ trackId: 'main' })
    expect(placeTarget(plain, undefined, 'audio')).toEqual({ trackId: 'music' })
    expect(placeTarget(plain, { picture: 'gone', sound: null }, 'video')).toEqual({ trackId: 'main' })
  })
})

describe('trim gestures', () => {
  const ok = (doc: TimelineDoc, boundHit = false): TimelineEditResult => ({ ok: true, doc, boundHit })
  const recorder = (result: TimelineEditResult) => vi.fn<typeof editTimeline>(() => result)

  it('rolls the cut before a clip from its In edge and the next cut from its Out edge', () => {
    expect(beginTrim(plain, 'roll', 'B', 'in', 0)).toMatchObject({ clipId: 'B', trackId: 'main', anchorMs: 4000 })
    expect(beginTrim(plain, 'roll', 'B', 'out', 0)).toMatchObject({ clipId: 'C', anchorMs: 9000 })
    expect(beginTrim(plain, 'roll', 'C', 'out', 0)).toBeNull()
    expect(beginTrim(plain, 'slide', 'B', 'out', 0)).toMatchObject({ clipId: 'B' })
    expect(beginTrim(plain, 'slip', 'gone', 'in', 0)).toBeNull()
  })
  it('converts a slip from timeline to source time, with the picture following the pointer', () => {
    expect(trimEdit('slip', 'B', 100, 2)).toEqual({ kind: 'slip', clipId: 'B', deltaMs: -200 })
    expect(trimEdit('slip', 'B', -100, 0.5)).toEqual({ kind: 'slip', clipId: 'B', deltaMs: 50 })
    expect(trimEdit('slip', 'B', 0)).toEqual({ kind: 'slip', clipId: 'B', deltaMs: 0 })
    expect(trimEdit('slide', 'B', 33.4, 2)).toEqual({ kind: 'slide', clipId: 'B', deltaMs: 33 })
    expect(beginTrim(fast, 'slip', 'B', 'in', 0)!.speed).toBe(2)
  })
  it('previews every move from the pointer-down document with the whole distance', () => {
    const edit = recorder(ok(moved(plain)))
    let gesture = beginTrim(plain, 'roll', 'B', 'in', 4000)!
    for (const delta of [100, 250, 400]) gesture = moveTrim(gesture, delta, options, null, edit)
    expect(edit.mock.calls.map(([doc, request]) => [doc === plain, request])).toEqual([100, 250, 400].map(deltaMs => [true, { kind: 'roll', clipId: 'B', deltaMs }]))
    expect(gesture.doc).toBe(plain)
  })
  it('a press without movement changes nothing', () => {
    expect(endTrim(beginTrim(plain, 'slip', 'B', 'in', 0)!, plain)).toEqual({ kind: 'none' })
  })
  it('commits the last preview once, and passes on that a bound was hit', () => {
    const next = moved(plain)
    const gesture = moveTrim(beginTrim(plain, 'slide', 'B', 'in', 0)!, 900, options, null, recorder(ok(next, true)))
    expect(endTrim(gesture, plain)).toEqual({ kind: 'commit', doc: next, boundHit: true })
    // An acknowledged save can hand back an equal copy; that is not a change
    expect(endTrim(gesture, structuredClone(plain))).toMatchObject({ kind: 'commit' })
  })
  it('cancels when another revision arrived mid-drag, even if the preview itself was refused', () => {
    const start = beginTrim(plain, 'roll', 'B', 'in', 0)!
    expect(endTrim(moveTrim(start, 100, options, null, recorder(ok(plain))), moved(plain))).toEqual({ kind: 'changed' })
    expect(endTrim(moveTrim(start, 100, options, null, recorder({ ok: false, reason: 'missing' })), moved(plain))).toEqual({ kind: 'changed' })
    expect(endTrim(moveTrim(start, 100, options, null, recorder({ ok: false, reason: 'missing' })), plain)).toEqual({ kind: 'refused', reason: 'missing' })
  })
  it('keeps the identity of clips a preview leaves alone', () => {
    const main = track(plain, 'main')
    const clips = previewClips(main, moved(plain))
    expect(clips.map((clip, index) => clip === main.clips[index])).toEqual([true, false, true])
    expect(previewClips(main, null)).toBe(main.clips)
    expect(previewClips({ ...main, id: 'other' }, moved(plain))).toBe(main.clips)
  })
})

it('explains the same reason by the edit it came from', () => {
  expect([refusalKey('place', 'missing'), refusalKey('roll', 'missing'), refusalKey('slip', 'missing')]).toEqual(['targetOff', 'noNeighbour', 'clipGone'])
  expect([refusalKey('place', 'kind'), refusalKey('lift', 'kind'), refusalKey('slip', 'kind')]).toEqual(['placeKind', 'liftMain', 'slipStill'])
  expect([refusalKey('place', 'duration'), refusalKey('extract', 'duration')]).toEqual(['placeDuration', 'pieceTooShort'])
})
