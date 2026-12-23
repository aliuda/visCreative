import { describe, expect, it } from 'vitest'
import {
  admits, commentSpan, describeCapability, isCollaborationMethod, listCapabilities, METHODS, PACKAGE_COLUMNS, TIMELINE_COMMENT_LIMITS, TIMELINE_LIMITS, TimelineCommentThread, type MethodName,
} from './index'

const WRITES = ['timeline.comment.create', 'timeline.comment.edit', 'timeline.comment.setResolved', 'timeline.comment.delete'] as const satisfies readonly MethodName[]

describe('timeline comment contract (RFC 0058 2.6)', () => {
  it('lets Agents read notes and only the author write them, in projects only', () => {
    const agent = listCapabilities('agent').map(capability => capability.method)
    expect(METHODS['timeline.comment.list'].callers).toEqual(['ui', 'agent'])
    for (const method of WRITES) {
      expect(METHODS[method].callers).toEqual(['ui'])
      expect(agent).not.toContain(method)
    }
    // Local notes are not the collaboration methods, which stay unavailable in a local project
    for (const method of ['timeline.comment.list', ...WRITES] as const) expect([isCollaborationMethod(method), admits(method, 'project'), admits(method, 'work')]).toEqual([false, true, false])
  })

  it('takes exactly one moment or span inside the timeline limit', () => {
    const accepts = (extra: object) => METHODS['timeline.comment.create'].params.safeParse({ requestId: 'r', slotId: 's', body: 'x', ...extra }).success
    const max = TIMELINE_LIMITS.maxDurationMs
    expect([accepts({ timeMs: 0 }), accepts({ timeMs: max }), accepts({ range: { startMs: 0, endMs: max } })]).toEqual([true, true, true])
    expect([accepts({}), accepts({ timeMs: max + 1 }), accepts({ range: { startMs: 0, endMs: max + 1 } }), accepts({ range: { startMs: 3, endMs: 3 } }), accepts({ timeMs: 1, range: { startMs: 0, endMs: 2 } })]).toEqual([false, false, false, false, false])
    expect([accepts({ timeMs: 0, body: '  ' }), accepts({ timeMs: 0, body: 'x'.repeat(4001) }), accepts({ timeMs: 0, sessionId: 's' })]).toEqual([false, false, false])
    expect([commentSpan({ timeMs: 0 }), commentSpan({ range: { startMs: 1, endMs: 2 } })]).toEqual([{ startMs: 0 }, { startMs: 1, endMs: 2 }])
  })

  it('names no person or session, in the view or in a package', () => {
    const names = [...Object.keys(TimelineCommentThread.shape), ...Object.keys(PACKAGE_COLUMNS.timeline_comments)]
    expect(names.filter(name => /user|author|session|person|actor/i.test(name))).toEqual([])
  })

  it('lets a proposal cite notes, with the field in the Agent tool', () => {
    const accepts = (commentThreadIds: unknown) => METHODS['timeline.propose'].params.safeParse({ requestId: 'r', slotId: 's', baseRevision: 1, summary: 'x', ops: [{}], commentThreadIds }).success
    expect([accepts(undefined), accepts(['a']), accepts([]), accepts(Array(TIMELINE_COMMENT_LIMITS.cited + 1).fill('a'))]).toEqual([true, true, false, false])
    const tool = describeCapability('timeline.propose', 'agent')!.params as { properties: Record<string, unknown> }
    expect(tool.properties.commentThreadIds).toMatchObject({ type: 'array', maxItems: TIMELINE_COMMENT_LIMITS.cited })
    expect(JSON.stringify(describeCapability('timeline.comment.list', 'agent')!.params).length).toBeLessThan(500)
  })
})
