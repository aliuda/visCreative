import { describe, expect, it } from 'vitest'
import { METHODS } from './methods'

describe('RFC 0058 phase 1.3 timeline review contracts', () => {
  it('requires exactly one review image source and matching mode fields', () => {
    const parse = (value: unknown) => METHODS['timeline.reviewImages'].params.safeParse(value).success
    expect(parse({ proposalId: 'proposal', mode: 'sheet', count: 4 })).toBe(true)
    expect(parse({ slotId: 'slot', revision: 2, mode: 'frames', atMs: [0, 100] })).toBe(true)
    expect(parse({ proposalId: 'proposal', slotId: 'slot', revision: 2, mode: 'sheet' })).toBe(false)
    expect(parse({ slotId: 'slot', mode: 'sheet' })).toBe(false)
    expect(parse({ slotId: 'slot', revision: 2, mode: 'frames' })).toBe(false)
    expect(parse({ slotId: 'slot', revision: 2, mode: 'sheet', atMs: [0] })).toBe(false)
    expect(parse({ slotId: 'slot', revision: 2, mode: 'frames', atMs: [0], count: 2 })).toBe(false)
  })

  it('requires exactly one candidate form for timeline proposals', () => {
    const params = METHODS['timeline.propose'].params
    const base = { requestId: 'request', slotId: 'slot', baseRevision: 1, summary: 'candidate' }
    expect(params.safeParse({ ...base, doc: { version: 1, tracks: [] } }).success).toBe(true)
    expect(params.safeParse({ ...base, ops: [{ kind: 'output.set', output: null }] }).success).toBe(true)
    expect(params.safeParse({ ...base, doc: {}, ops: [] }).success).toBe(false)
    expect(params.safeParse(base).success).toBe(false)
  })

  it('advertises reviewRequired in timeline validation results', () => {
    expect(JSON.stringify(METHODS['timeline.validate'].result)).toContain('reviewRequired')
    expect(METHODS['timeline.validate'].result.safeParse({ valid: true, writable: false, issues: [], reviewRequired: 'author_edited' }).success).toBe(true)
    expect(METHODS['timeline.validate'].result.safeParse({ valid: true, writable: false, issues: [], reviewRequired: 'history_missing' }).success).toBe(true)
  })
})
