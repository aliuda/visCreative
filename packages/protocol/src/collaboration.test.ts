import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import {
  anchorStartMs, BatchView, COLLABORATION_METHOD_NAMES, CommentAnchor, CommentThreadView, isCollaborationMethod, listCapabilities, METHODS, NOTIFICATIONS, People, runtime, SlotVersionView, SlotView,
} from './index'

// RFC 0053: the host-agnostic collaboration contract.
describe('collaboration contract', () => {
  it('keeps userId optional on writers, slot versions and batches so local views parse unchanged', () => {
    const slot = { slotId: 's', slotKey: 'main', contentType: 'text', revision: 1, content: { type: 'text', body: 'x' } }
    expect(SlotView.parse({ ...slot, writer: { actor: 'user' } }).writer).toEqual({ actor: 'user' })
    expect(SlotView.parse({ ...slot, writer: { actor: 'user', userId: 'user_a' } }).writer).toEqual({ actor: 'user', userId: 'user_a' })
    expect(SlotView.safeParse({ ...slot, writer: { actor: 'user', userId: '' } }).success).toBe(false)
    const version = { revision: 1, content: { type: 'empty' }, createdAt: 1, actor: 'user', isCurrent: true }
    expect(SlotVersionView.parse(version)).not.toHaveProperty('userId')
    expect(SlotVersionView.parse({ ...version, userId: 'user_a' }).userId).toBe('user_a')
    expect(BatchView.shape.userId.safeParse(undefined).success).toBe(true)
    expect(BatchView.shape.userId.safeParse('user_a').success).toBe(true)
  })

  it('treats an older handshake without capabilities as collaboration: false and accepts a host people map', () => {
    const base = { protocolVersion: 1, studiodVersion: '1', runtimeEpoch: 'epoch' }
    expect(runtime.hello.result.parse(base).capabilities?.collaboration ?? false).toBe(false)
    const host = runtime.hello.result.parse({ ...base, capabilities: { collaboration: true }, userId: 'user_a', people: { user_a: { name: 'A', color: '#f80' }, user_b: { name: 'B', avatar: 'https://example.com/b.png' } } })
    expect(host.people?.user_b).toEqual({ name: 'B', avatar: 'https://example.com/b.png' })
    expect(People.safeParse({ user_a: { name: '' } }).success).toBe(false)
  })

  it('registers every collaboration method as UI-only so Agents never see them', () => {
    const agentMethods = listCapabilities('agent').map(capability => capability.method)
    for (const method of COLLABORATION_METHOD_NAMES) {
      expect(METHODS[method].callers).toEqual(['ui'])
      expect(agentMethods).not.toContain(method)
      expect(isCollaborationMethod(method)).toBe(true)
    }
    expect(isCollaborationMethod('canvas.apply')).toBe(false)
  })

  it('validates comment and review parameters, requiring requestId and expectedRevision on edits', () => {
    expect(METHODS['comment.create'].params.safeParse({ requestId: 'r', anchor: { kind: 'node', nodeId: 'n', slotId: 's', revision: 3 }, body: ' Note ' }).success).toBe(true)
    expect(METHODS['comment.create'].params.safeParse({ requestId: 'r', anchor: { kind: 'node', nodeId: 'n' }, body: '   ' }).success).toBe(false)
    expect(METHODS['comment.create'].params.safeParse({ anchor: { kind: 'canvas', x: 1, y: 2 }, body: 'x' }).success).toBe(false)
    expect(METHODS['comment.edit'].params.safeParse({ requestId: 'r', commentId: 'c', body: 'x' }).success).toBe(false)
    expect(METHODS['comment.resolve'].params.safeParse({ requestId: 'r', threadId: 't', expectedRevision: 2 }).success).toBe(true)
    expect(METHODS['review.request'].params.safeParse({ requestId: 'r', nodeId: 'n', reviewerIds: [] }).success).toBe(false)
    expect(METHODS['review.answer'].params.safeParse({ requestId: 'r', threadId: 't', answer: 'maybe' }).success).toBe(false)
    const thread = { threadId: 't', anchor: { kind: 'canvas', x: 0, y: 0 }, revision: 1, comments: [{ commentId: 'c', authorId: 'user_gone', body: '', createdAt: 1, deletedAt: 2, revision: 2 }],
      review: { requestedBy: 'user_a', status: 'open', reviewers: [{ userId: 'user_b' }] } }
    expect(CommentThreadView.parse(thread).review?.reviewers).toEqual([{ userId: 'user_b' }])
  })

  it('anchors comments to slot items, carries mentions and caps plain-text bodies at 4000 characters', () => {
    const create = METHODS['comment.create'].params
    const anchor = { kind: 'node', nodeId: 'n', slotId: 's', slotItemId: 'shot_7' }
    expect(create.safeParse({ requestId: 'r', anchor, body: 'x', mentions: ['user_b'] }).success).toBe(true)
    expect(create.safeParse({ requestId: 'r', anchor: { ...anchor, slotItemId: '' }, body: 'x' }).success).toBe(false)
    expect(create.safeParse({ requestId: 'r', anchor, body: 'x', mentions: [''] }).success).toBe(false)
    expect(create.safeParse({ requestId: 'r', anchor, body: 'x'.repeat(4000) }).success).toBe(true)
    expect(create.safeParse({ requestId: 'r', anchor, body: 'x'.repeat(4001) }).success).toBe(false)
    expect(METHODS['comment.reply'].params.safeParse({ requestId: 'r', threadId: 't', body: 'x', mentions: ['user_b'] }).success).toBe(true)
    expect(METHODS['comment.edit'].params.safeParse({ requestId: 'r', commentId: 'c', body: 'x', mentions: [], expectedRevision: 1 }).success).toBe(true)
    const thread = (status: string) => ({ threadId: 't', anchor, revision: 1, comments: [{ commentId: 'c', authorId: 'user_a', body: 'x', mentions: ['user_b'], createdAt: 1, revision: 1 }],
      review: { requestedBy: 'user_a', status, reviewers: [{ userId: 'user_b', answer: 'approved' }] } })
    expect(CommentThreadView.parse(thread('complete')).comments[0]?.mentions).toEqual(['user_b'])
    expect(CommentThreadView.safeParse(thread('withdrawn')).success).toBe(true)
    expect(CommentThreadView.safeParse(thread('closed')).success).toBe(false)
  })

  it('anchors comments to a moment or a span of a slot (RFC 0058 2.6)', () => {
    const accepts = (extra: object) => CommentAnchor.safeParse({ kind: 'node', nodeId: 'n', slotId: 's', ...extra }).success
    expect([accepts({}), accepts({ timeMs: 0 }), accepts({ timeMs: 1200, revision: 3 }), accepts({ range: { startMs: 0, endMs: 1 } })]).toEqual([true, true, true, true])
    expect([accepts({ timeMs: -1 }), accepts({ timeMs: 1.5 }), accepts({ range: { startMs: 5, endMs: 5 } }), accepts({ range: { startMs: 5, endMs: 4 } }), accepts({ timeMs: 1, range: { startMs: 0, endMs: 1 } })]).toEqual([false, false, false, false, false])
    expect(CommentAnchor.safeParse({ kind: 'node', nodeId: 'n', timeMs: 1 }).error?.issues[0]).toMatchObject({ path: ['slotId'] })
    expect(CommentAnchor.safeParse({ kind: 'canvas', x: 0, y: 0, timeMs: 1 }).success).toBe(false)
    // Anchors from before stay exactly as they were
    const old = { kind: 'node', nodeId: 'n', slotId: 's', slotItemId: 'clip', revision: 2 }
    expect(CommentAnchor.parse(old)).toEqual(old)
    expect([anchorStartMs({ kind: 'node', nodeId: 'n', slotId: 's', timeMs: 0 }), anchorStartMs({ kind: 'node', nodeId: 'n', slotId: 's', range: { startMs: 7, endMs: 9 } }), anchorStartMs({ kind: 'node', nodeId: 'n' }), anchorStartMs({ kind: 'canvas', x: 0, y: 0 })]).toEqual([0, 7, undefined, undefined])
  })

  it('still describes anchors as JSON Schema for hosted MCP clients', () => {
    const schema = z.toJSONSchema(CommentAnchor, { io: 'input' }) as unknown as { oneOf: { properties: Record<string, unknown> }[] }
    expect(schema.oneOf.map(option => Object.keys(option.properties))).toEqual([['kind', 'nodeId', 'slotId', 'slotItemId', 'revision', 'timeMs', 'range'], ['kind', 'x', 'y']])
  })

  it('defines presence and comment notifications without seq', () => {
    expect(NOTIFICATIONS['presence.changed'].parse({ spaceId: 'p', userId: 'user_a', state: { cursor: { x: 1, y: 2 }, selection: ['n'] } })).toMatchObject({ userId: 'user_a' })
    expect(NOTIFICATIONS['presence.changed'].parse({ spaceId: 'p', userId: 'user_a', state: null }).state).toBeNull()
    expect(NOTIFICATIONS['presence.changed'].safeParse({ spaceId: 'p', userId: 'user_a', state: null, seq: 1 }).success).toBe(false)
    expect(NOTIFICATIONS['comment.changed'].safeParse({ spaceId: 'p', threadId: 't', seq: 1 }).success).toBe(false)
    expect(NOTIFICATIONS['comment.changed'].parse({ spaceId: 'p', threadId: 't' })).toEqual({ spaceId: 'p', threadId: 't' })
    expect(METHODS['presence.update'].params.safeParse({ cursor: null, editing: { nodeId: 'n' } }).success).toBe(true)
    expect(METHODS['presence.update'].params.safeParse({ unknown: true }).success).toBe(false)
  })
})
