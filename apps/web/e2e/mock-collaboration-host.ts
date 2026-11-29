import type { CommentAnchor, CommentThreadView, CommentView, ReviewAnswer } from '../../../packages/protocol/src/index'

// A minimal in-memory collaboration host for RFC 0053 UI tests. It answers comment and review methods the way the
// contract describes (whole thread back, revisions, author-only edits) so tests exercise the client, not a server.

export class MockHostError extends Error {
  constructor(readonly code: string, message: string, readonly reason?: string) {
    super(message)
  }
  /** The JSON-RPC error data the web client reads. */
  get data() { return { code: this.code, ...(this.reason ? { reason: this.reason } : {}) } }
}

type Params = Record<string, any>

export function createMockCollaborationHost(opts: { now?: () => number } = {}) {
  const now = opts.now ?? (() => Date.now())
  const threads = new Map<string, CommentThreadView>()
  const seen = new Map<string, CommentThreadView>()
  let counter = 0
  /** Methods that should refuse once with this error, for conflict and refusal tests. */
  const refusals = new Map<string, MockHostError>()
  const next = (prefix: string) => `${prefix}-${++counter}`

  const findComment = (commentId: string) => {
    for (const thread of threads.values()) {
      const comment = thread.comments.find(item => item.commentId === commentId)
      if (comment) return { thread, comment }
    }
    throw new MockHostError('not_found', 'Comment not found')
  }
  const getThread = (threadId: string) => {
    const thread = threads.get(threadId)
    if (!thread) throw new MockHostError('not_found', 'Thread not found')
    return thread
  }
  const save = (thread: CommentThreadView) => {
    threads.set(thread.threadId, thread)
    return thread
  }
  const bump = (thread: CommentThreadView, patch: Partial<CommentThreadView>) => save({ ...thread, ...patch, revision: thread.revision + 1 })
  const comment = (authorId: string, body: string, mentions?: string[]): CommentView => ({
    commentId: next('comment'), authorId, body, createdAt: now(), revision: 1, ...(mentions?.length ? { mentions } : {}),
  })
  const expect = (actual: number, expected: number) => {
    if (actual !== expected) throw new MockHostError('revision_conflict', 'Revision conflict')
  }

  function apply(method: string, params: Params, userId: string): CommentThreadView | { threads: CommentThreadView[] } | Record<string, never> {
    switch (method) {
      case 'presence.update': return {}
      case 'comment.list': return { threads: [...threads.values()].filter(thread => (params.includeResolved || thread.resolvedAt === undefined) && (!params.nodeId || (thread.anchor.kind === 'node' && thread.anchor.nodeId === params.nodeId))) }
      case 'comment.create': return save({ threadId: next('thread'), anchor: params.anchor as CommentAnchor, comments: [comment(userId, params.body, params.mentions)], revision: 1 })
      case 'comment.reply': {
        const thread = getThread(params.threadId)
        return bump(thread, { comments: [...thread.comments, comment(userId, params.body, params.mentions)] })
      }
      case 'comment.edit':
      case 'comment.delete': {
        const { thread, comment: target } = findComment(params.commentId)
        if (target.authorId !== userId) throw new MockHostError('forbidden', 'Only the author can change this comment', 'cloud.comment_forbidden')
        expect(target.revision, params.expectedRevision)
        // An edit replaces the mention list; mentions the old body had do not survive it.
        const { mentions: _old, ...kept } = target
        const changed: CommentView = method === 'comment.edit'
          ? { ...kept, body: params.body, editedAt: now(), revision: target.revision + 1, ...(params.mentions?.length ? { mentions: params.mentions } : {}) }
          : { commentId: target.commentId, authorId: target.authorId, body: '', createdAt: target.createdAt, deletedAt: now(), revision: target.revision + 1 }
        return bump(thread, { comments: thread.comments.map(item => item.commentId === target.commentId ? changed : item) })
      }
      case 'comment.resolve':
      case 'comment.reopen': {
        const thread = getThread(params.threadId)
        expect(thread.revision, params.expectedRevision)
        if (method === 'comment.resolve') return bump(thread, { resolvedAt: now(), resolvedBy: userId })
        const { resolvedAt: _at, resolvedBy: _by, ...open } = thread
        return save({ ...open, revision: thread.revision + 1 })
      }
      case 'review.request': return save({
        threadId: next('thread'), anchor: { kind: 'node', nodeId: params.nodeId }, revision: 1,
        comments: params.message ? [comment(userId, params.message)] : [],
        review: { requestedBy: userId, status: 'open', reviewers: (params.reviewerIds as string[]).map(reviewer => ({ userId: reviewer })) },
      })
      case 'review.answer': {
        const thread = getThread(params.threadId)
        const review = thread.review
        if (!review || review.status !== 'open') throw new MockHostError('invalid_transition', 'Review is not open')
        if (!review.reviewers.some(reviewer => reviewer.userId === userId)) throw new MockHostError('forbidden', 'Not a reviewer', 'cloud.role_forbidden')
        const reviewers = review.reviewers.map(reviewer => reviewer.userId === userId ? { userId, answer: params.answer as ReviewAnswer, answeredAt: now() } : reviewer)
        return bump(thread, {
          review: { ...review, reviewers, status: reviewers.every(reviewer => reviewer.answer) ? 'complete' : 'open' },
          ...(params.message ? { comments: [...thread.comments, comment(userId, params.message)] } : {}),
        })
      }
      case 'review.withdraw': {
        const thread = getThread(params.threadId)
        if (!thread.review || thread.review.requestedBy !== userId) throw new MockHostError('forbidden', 'Only the requester can withdraw', 'cloud.role_forbidden')
        expect(thread.revision, params.expectedRevision)
        return bump(thread, { review: { ...thread.review, status: 'withdrawn' } })
      }
      default: throw new MockHostError('method_not_found', `Unknown method ${method}`, 'cloud.method_unknown')
    }
  }

  return {
    threads,
    /** Make the next call of a method fail once. */
    refuseOnce(method: string, error: MockHostError) { refusals.set(method, error) },
    /** Answers a call as the given person. Writes are idempotent by requestId, as the contract requires. */
    handle(method: string, params: Params, userId: string): unknown {
      const refusal = refusals.get(method)
      if (refusal) { refusals.delete(method); throw refusal }
      if (typeof params.requestId === 'string' && seen.has(params.requestId)) return { thread: seen.get(params.requestId) }
      const result = apply(method, params, userId)
      if ('threadId' in result) {
        if (typeof params.requestId === 'string') seen.set(params.requestId, result as CommentThreadView)
        return { thread: result }
      }
      return result
    },
  }
}
