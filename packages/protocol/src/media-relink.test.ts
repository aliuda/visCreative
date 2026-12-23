import { describe, expect, it } from 'vitest'
import {
  admits, listCapabilities, matchRelinkSources, MediaProxyView, METHODS, PACKAGE_COLUMNS, RELINK_LIMITS, relinkTimeline, SourceFilename, sourceFilenameOf,
  SourceTimecode, TimelineDoc, type MethodName, type RelinkFound,
} from './index'
import { RELINK_DOC, RELINK_MATCH_VECTORS, RELINK_TIMELINE_VECTORS } from './relink-vectors'

const METHOD_NAMES = ['media.sourceStatus', 'media.relinkScan', 'media.restoreSource', 'media.proxyStatus', 'media.proxyClear'] as const satisfies readonly MethodName[]

describe('relink matching', () => {
  it.each(RELINK_MATCH_VECTORS)('$name', vector => {
    const result = matchRelinkSources(vector.targets, vector.candidates)
    expect(result.map(match => match.assetVersionId)).toEqual(vector.targets.map(target => target.assetVersionId))
    expect(result.map(({ state, candidates }) => ({ state, candidates: candidates.map(({ candidateId, matched, conflicts }) => ({ id: candidateId, matched, conflicts })) })))
      .toEqual(vector.expect.map(({ state, candidates }) => ({ state, candidates: candidates.map(candidate => ({ conflicts: [], ...candidate })) })))
  })

  it('caps the list, keeps the content hash to itself and answers in the shape of the method', () => {
    const many = Array.from({ length: 30 }, (_, i): RelinkFound => ({ candidateId: `c${i}`, kind: 'video', name: 'a.mov', contentHash: 'other', from: { type: 'file', path: `/m/${i}/a.mov` } }))
    const matches = matchRelinkSources([{ assetVersionId: 'v', kind: 'video', contentHash: 'h', name: 'a.mov' }], many)
    expect(matches[0]!.candidates).toHaveLength(RELINK_LIMITS.candidates)
    expect(METHODS['media.relinkScan'].result.parse({ status: 'ready', matches, files: 30, truncated: false })).toMatchObject({ matches })
  })
})

describe('relinkTimeline', () => {
  it.each(RELINK_TIMELINE_VECTORS)('$name', vector => {
    const before = structuredClone(RELINK_DOC)
    const result = relinkTimeline(RELINK_DOC, vector.replacements)
    expect(RELINK_DOC).toEqual(before)
    if ('issues' in vector.expect) { expect(result).toEqual({ ok: false, issues: vector.expect.issues }); return }
    const { clips } = vector.expect
    if (!result.ok) throw new Error(JSON.stringify(result.issues))
    expect(TimelineDoc.safeParse(result.doc).success).toBe(true)
    expect([...result.clipIds].sort()).toEqual(Object.keys(clips).sort())
    // Only the sources differ: in and out points, positions, speed, volume and fades are the author's
    const expected = structuredClone(RELINK_DOC)
    for (const track of expected.tracks) for (const clip of track.clips) if (clips[clip.id]) clip.source = { nodeId: `n-${clips[clip.id]}`, assetVersionId: clips[clip.id]! }
    expect(result.doc).toEqual(expected)
    if (!result.clipIds.length) expect(result.doc).toBe(RELINK_DOC)
  })
})

describe('relink contract', () => {
  it('is the author\'s alone and only in projects', () => {
    const agent = listCapabilities('agent').map(capability => capability.method)
    for (const method of METHOD_NAMES) {
      expect(METHODS[method].callers).toEqual(['ui'])
      expect(agent).not.toContain(method)
      expect([admits(method, 'project'), admits(method, 'work')]).toEqual([true, false])
    }
  })

  it('never gives a proxy an identity a clip could pin', () => {
    expect(Object.keys(MediaProxyView.shape)).toEqual(['assetVersionId', 'state', 'ranges', 'bytes'])
    expect(MediaProxyView.safeParse({ assetVersionId: 'v', state: 'ready', ranges: [], bytes: 1, proxyVersionId: 'p' }).success).toBe(false)
  })

  it.each([
    ['/footage/day one/A001.mov', 'A001.mov'], ['D:\\Footage\\A001.mov', 'A001.mov'], ['A001.mov', 'A001.mov'], ['/media/', undefined], ['a\u0000b.mov', 'ab.mov'], ['x'.repeat(300), 'x'.repeat(255)],
  ])('keeps only the file name of %j', (path, name) => {
    expect(sourceFilenameOf(path)).toBe(name)
  })

  it('accepts timecode as files state it and nothing else in a package', () => {
    for (const good of ['01:00:00:00', '01:00:00;02', '00:00:00.119']) expect(SourceTimecode.safeParse(good).success, good).toBe(true)
    for (const bad of ['', '-01:00:00:00', '1:00:00:00', '01:00:00', 'me@example.com']) expect(SourceTimecode.safeParse(bad).success, bad).toBe(false)
    const { source_filename: file, start_timecode: timecode } = PACKAGE_COLUMNS.asset_versions
    expect([null, 'a.mov', '', '/footage/a.mov', 'a\\b.mov', 'x'.repeat(256)].map(value => file!.safeParse(value).success)).toEqual([true, true, false, false, false, false])
    expect([null, '', '01:00:00:00', 'soon'].map(value => timecode!.safeParse(value).success)).toEqual([true, true, true, false])
    expect(SourceFilename.safeParse('../a').success).toBe(false)
  })

  it('bounds a scan and requires a request id to restore', () => {
    const scan = METHODS['media.relinkScan'].params
    expect(scan.safeParse({ assetVersionIds: ['v'], paths: [] }).success).toBe(true)
    expect(scan.safeParse({ assetVersionIds: [], paths: [] }).success).toBe(false)
    expect(scan.safeParse({ assetVersionIds: ['v'], paths: Array(RELINK_LIMITS.paths + 1).fill('/m') }).success).toBe(false)
    expect(METHODS['media.restoreSource'].params.safeParse({ assetVersionId: 'v', path: '/m/a.mov' }).success).toBe(false)
  })
})
