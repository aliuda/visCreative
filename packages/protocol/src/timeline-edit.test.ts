import { describe, expect, it } from 'vitest'
import { TimelineDoc } from './timeline'
import { resolveThreePoint, resolveTrackTargets, TrackTargets } from './timeline-edit'
import { describeTimeline, threePointVectors, timelineEditDocs, timelineEditVectors } from './timeline-edit-vectors'
import { TimelinePatchOps } from './timeline-patch'

describe('RFC 0058 2.1 three-point placement', () => {
  it.each(threePointVectors)('$name', ({ input, expected }) => { expect(resolveThreePoint(input)).toEqual(expected) })

  it('refuses marks that are not a range', () => {
    const source = { kind: 'video' as const, durationMs: 10_000, inMs: 3000, outMs: 3000 }
    const none = { inMs: null, outMs: null }
    expect(resolveThreePoint({ source, sequence: none, playheadMs: 0 })).toEqual({ ok: false, reason: 'invalid' })
    expect(resolveThreePoint({ source: { ...source, inMs: 0 }, sequence: { inMs: 5, outMs: 5 }, playheadMs: 0 })).toEqual({ ok: false, reason: 'invalid' })
    expect(resolveThreePoint({ source: { ...source, inMs: 0.5 }, sequence: none, playheadMs: 0 })).toEqual({ ok: false, reason: 'invalid' })
    expect(resolveThreePoint({ source: { ...source, inMs: 0 }, sequence: none, playheadMs: Number.NaN })).toEqual({ ok: false, reason: 'invalid' })
  })
})

describe('track targets', () => {
  const track = (id: string, kind: 'video' | 'overlay' | 'audio') => ({ id, kind, muted: false, volume: 1, clips: [] })
  const doc = { tracks: [track('main', 'video'), track('logo', 'overlay'), track('music', 'audio'), track('voice', 'audio')] }

  it('starts on the main and first audio track and keeps the author choice, off included', () => {
    expect(resolveTrackTargets(doc)).toEqual({ picture: 'main', sound: 'music' })
    expect(resolveTrackTargets(doc, { picture: 'logo', sound: 'voice' })).toEqual({ picture: 'logo', sound: 'voice' })
    expect(resolveTrackTargets(doc, { picture: null, sound: null })).toEqual({ picture: null, sound: null })
    expect(resolveTrackTargets({ tracks: [] })).toEqual({ picture: null, sound: null })
  })

  it('falls back from a removed track or one of the wrong kind', () => {
    expect(resolveTrackTargets(doc, { picture: 'gone', sound: 'gone' })).toEqual({ picture: 'main', sound: 'music' })
    expect(resolveTrackTargets(doc, { picture: 'voice', sound: 'logo' })).toEqual({ picture: 'main', sound: 'music' })
    expect(TrackTargets.safeParse({ picture: 'main' }).success).toBe(false)
  })
})

describe('edit vectors', () => {
  it('start from valid documents and compose valid patches', () => {
    for (const [name, doc] of Object.entries(timelineEditDocs)) expect(TimelineDoc.safeParse(doc).success, name).toBe(true)
    for (const vector of timelineEditVectors) if (vector.patch) expect(TimelinePatchOps.safeParse(vector.patch.ops).success, vector.name).toBe(true)
  })

  it('have one name each and list only tracks that change', () => {
    expect(new Set(timelineEditVectors.map(vector => vector.name)).size).toBe(timelineEditVectors.length)
    for (const { name, doc, expected } of timelineEditVectors) if (expected.ok) {
      const before = describeTimeline(timelineEditDocs[doc])
      for (const [id, clips] of Object.entries(expected.tracks)) expect(clips, `${name}: ${id}`).not.toEqual(before[id])
    }
  })
})
