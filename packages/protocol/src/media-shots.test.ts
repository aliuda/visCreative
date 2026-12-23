import { describe, expect, it } from 'vitest'
import { EVENT_TYPES, METHODS, SHOT_LIMITS, SHOT_REFERENCE, admits, applyShotLabelOps, describeCapability, listCapabilities, shotFlags, type MethodName, type ShotLabel, type ShotLabelOp, type ShotMeasure } from './index'

const label = (labelId: string, startMs: number, endMs: number, editedBy: 'user' | 'agent' = 'agent', revision = 1): ShotLabel =>
  ({ labelId, assetVersionId: 'v', startMs, endMs, text: labelId, editedBy, revision, updatedAt: 1 })
const run = (actor: 'user' | 'agent', current: ShotLabel[], ops: ShotLabelOp[], durationMs = 10_000) => {
  let serial = 0
  return applyShotLabelOps(current, ops, { assetVersionId: 'v', actor, now: 9, newId: () => `new${++serial}`, durationMs })
}
const show = (result: ReturnType<typeof run>) => result.ok
  ? { labels: result.labels.map(l => `${l.labelId} ${l.startMs}-${l.endMs} ${l.editedBy} r${l.revision} ${l.text}`), written: result.written, deleted: result.deleted }
  : { reason: result.reason, opIndex: result.opIndex, ...(result.labelId ? { labelId: result.labelId } : {}) }

describe('shot labels (RFC 0058 2.2)', () => {
  const owned = [label('a', 0, 1000), label('u', 2000, 3000, 'user', 4)]
  it.each<[string, 'user' | 'agent', ShotLabelOp[], unknown]>([
    ['an Agent describes a free range', 'agent', [{ op: 'add', startMs: 1000, endMs: 2000, text: 'pier' }],
      { labels: ['a 0-1000 agent r1 a', 'new1 1000-2000 agent r1 pier', 'u 2000-3000 user r4 u'], written: ['new1'], deleted: [] }],
    ['an Agent may revise its own label', 'agent', [{ op: 'update', labelId: 'a', expectedRevision: 1, text: 'gulls' }],
      { labels: ['a 0-1000 agent r2 gulls', 'u 2000-3000 user r4 u'], written: ['a'], deleted: [] }],
    ['an Agent cannot change an author label', 'agent', [{ op: 'update', labelId: 'u', expectedRevision: 4, text: 'x' }], { reason: 'media.label_author_owned', opIndex: 0, labelId: 'u' }],
    ['ownership is told before a stale revision', 'agent', [{ op: 'delete', labelId: 'u', expectedRevision: 1 }], { reason: 'media.label_author_owned', opIndex: 0, labelId: 'u' }],
    ['an Agent cannot cover an author label', 'agent', [{ op: 'add', startMs: 2999, endMs: 4000, text: 'x' }], { reason: 'media.label_author_owned', opIndex: 0, labelId: 'u' }],
    ['nor stretch its own over one', 'agent', [{ op: 'update', labelId: 'a', expectedRevision: 1, endMs: 2001 }], { reason: 'media.label_author_owned', opIndex: 0, labelId: 'u' }],
    ['a repeated run cannot pile up copies', 'agent', [{ op: 'add', startMs: 0, endMs: 1000, text: 'again' }], { reason: 'media.label_overlap', opIndex: 0, labelId: 'a' }],
    ['delete then add replaces in one call', 'agent', [{ op: 'delete', labelId: 'a', expectedRevision: 1 }, { op: 'add', startMs: 0, endMs: 500, text: 'b' }],
      { labels: ['new1 0-500 agent r1 b', 'u 2000-3000 user r4 u'], written: ['new1'], deleted: ['a'] }],
    ['an author edit takes ownership', 'user', [{ op: 'update', labelId: 'a', expectedRevision: 1, text: 'mine' }],
      { labels: ['a 0-1000 user r2 mine', 'u 2000-3000 user r4 u'], written: ['a'], deleted: [] }],
    ['the author may overlap', 'user', [{ op: 'add', startMs: 500, endMs: 2500, text: 'walk' }],
      { labels: ['a 0-1000 agent r1 a', 'new1 500-2500 user r1 walk', 'u 2000-3000 user r4 u'], written: ['new1'], deleted: [] }],
    ['a stale revision is refused', 'user', [{ op: 'update', labelId: 'u', expectedRevision: 3, text: 'x' }], { reason: 'media.label_revision_conflict', opIndex: 0, labelId: 'u' }],
    ['a removed label is missing', 'user', [{ op: 'delete', labelId: 'gone', expectedRevision: 1 }], { reason: 'media.label_not_found', opIndex: 0, labelId: 'gone' }],
    ['a range past the end', 'user', [{ op: 'add', startMs: 9000, endMs: 10_001, text: 'x' }], { reason: 'media.time_out_of_bounds', opIndex: 0 }],
    ['a range turned around by an update', 'user', [{ op: 'update', labelId: 'u', expectedRevision: 4, endMs: 2000 }], { reason: 'media.time_out_of_bounds', opIndex: 0, labelId: 'u' }],
    ['the failing op is named', 'agent', [{ op: 'add', startMs: 1000, endMs: 1500, text: 'x' }, { op: 'add', startMs: 1400, endMs: 1600, text: 'y' }], { reason: 'media.label_overlap', opIndex: 1, labelId: 'new1' }],
  ])('%s', (_name, actor, ops, expected) => {
    const before = structuredClone(owned)
    expect(show(run(actor, owned, ops))).toEqual(expected)
    expect(owned).toEqual(before)
  })

  it('caps the labels of one version', () => {
    const full = Array.from({ length: SHOT_LIMITS.labelsPerVersion }, (_, i) => label(`l${i}`, i, i + 1, 'user'))
    expect(show(run('user', full, [{ op: 'add', startMs: 0, endMs: 1, text: 'x' }]))).toEqual({ reason: 'media.label_limit', opIndex: 0 })
  })
})

it('derives flags from measures and says nothing about what was not measured', () => {
  const shot = (over: Partial<ShotMeasure>): ShotMeasure => ({ startMs: 0, endMs: 1000, keyframeMs: 500, blackMs: 0, blur: 5, shakePercent: 0, ...over })
  expect(shotFlags(shot({}))).toEqual([])
  expect(shotFlags(shot({ blackMs: 499 }))).toEqual([])
  expect(shotFlags(shot({ blackMs: 500 }))).toEqual(['black'])
  expect(shotFlags(shot({ blur: SHOT_REFERENCE.blur, shakePercent: SHOT_REFERENCE.shakePercent }))).toEqual(['blurry', 'shaky'])
  expect(shotFlags(shot({ blackMs: null, blur: null, shakePercent: null }))).toEqual([])
})

it('keeps shot tools small, project-only and split between callers', () => {
  const size = (method: MethodName) => JSON.stringify(describeCapability(method, 'agent')!.params).length
  expect(size('media.analyze')).toBeLessThanOrEqual(1500)
  expect(size('media.search')).toBeLessThanOrEqual(600)
  expect(size('media.labelShots')).toBeLessThanOrEqual(1500)
  expect(METHODS['media.shotLabels'].callers).toEqual(['ui'])
  for (const method of ['media.shotLabels', 'media.labelShots', 'media.search'] as const) {
    expect(admits(method, 'project')).toBe(true)
    expect(admits(method, 'work')).toBe(false)
  }
  expect(listCapabilities('agent', 'work').map(capability => capability.method)).not.toContain('media.search')
  expect(EVENT_TYPES).toContain('media.labelsChanged')
})

it('parses shot analysis requests and results strictly', () => {
  const { params, result } = METHODS['media.analyze']
  const source = { nodeId: 'n', slotId: 's', operation: 'video.shots' }
  expect(params.safeParse(source).success).toBe(true)
  expect(params.safeParse({ ...source, params: { range: { startMs: 0, endMs: 10 }, keyframes: true, cursor: 'v.60' } }).success).toBe(true)
  expect(params.safeParse({ ...source, params: { range: { startMs: 10, endMs: 10 } } }).success).toBe(false)
  expect(params.safeParse({ ...source, params: { language: 'en' } }).success).toBe(false)
  expect(result.safeParse({ status: 'pending', operation: 'video.shots', assetVersionId: 'v', retryAfterMs: 5000 }).success).toBe(true)
  const ready = { status: 'ready', operation: 'video.shots', assetVersionId: 'v', durationMs: 1000, truncated: false, reference: SHOT_REFERENCE, unavailable: ['shake'],
    shots: [{ startMs: 0, endMs: 1000, keyframeMs: 500, blackMs: 0, blur: 5, shakePercent: null, flags: [] }], labels: [label('a', 0, 1000)] }
  expect(result.parse(ready)).toEqual(ready)
  // The gateway shows the first-use notice only for ready evidence
  expect(METHODS['media.search'].result.safeParse({ hits: [], truncated: false }).success).toBe(false)
  expect(METHODS['media.search'].params.parse({ query: ' harbour ' })).toEqual({ query: 'harbour', limit: 20 })
})
