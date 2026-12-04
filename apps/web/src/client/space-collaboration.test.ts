import type { CommentThreadView, NodeView } from '@vis/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCollaborationStore } from './collab-store'
import { connectRpc } from './rpc'
import { openSpace } from './space'

vi.mock('./rpc', () => ({ connectRpc: vi.fn() }))

const node: NodeView = { nodeId: 'node', kind: 'text', x: 0, y: 0, w: 320, h: 160, z: 1, layoutRevision: 1, slots: [] }
const thread = (threadId: string, revision = 1, patch: Partial<CommentThreadView> = {}): CommentThreadView => ({
  threadId, anchor: { kind: 'node', nodeId: 'node' }, revision,
  comments: [{ commentId: `${threadId}-c`, authorId: 'alice', body: 'Hi', createdAt: 1, revision: 1 }], ...patch,
})
const host = { capabilities: { collaboration: true }, people: { alice: { name: 'Alice' }, bob: { name: 'Bob' } }, userId: 'alice' }

async function setup(threads: () => Promise<{ threads: CommentThreadView[] }> = async () => ({ threads: [] })) {
  vi.stubGlobal('location', { search: '', protocol: 'http:', host: 'localhost' })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
  let opts!: Parameters<typeof connectRpc>[0]
  const call = vi.fn(async (method: string): Promise<unknown> => {
    if (method === 'space.list') return { spaces: [{ spaceId: 'space', name: 'test', rootPath: '/projects/test' }, { spaceId: 'other', name: 'other', rootPath: '/projects/other' }], projectsDir: '/projects' }
    if (method === 'events.subscribe') return { reset: true, snapshot: { nodes: [node], sessions: [], activeJobs: [], workItems: [] }, seq: 1 }
    if (method === 'providers.list') return { providers: [], defaults: {}, limits: {} }
    if (method === 'agents.list') return { agents: [] }
    if (method === 'work.inbox') return { groups: [], counts: { unread: 0, unresolved: 0, bySpace: [] } }
    if (method === 'work.slots') return { used: 0, limit: 6, bySpace: [], queue: [] }
    if (method === 'comment.list') return threads()
    if (method === 'presence.update') return {}
    throw new Error(`unexpected method ${method}`)
  })
  vi.mocked(connectRpc).mockImplementation(options => {
    opts = options
    return { call, close: vi.fn() } as ReturnType<typeof connectRpc>
  })
  const conn = openSpace('token')
  opts.onOpen()
  await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
  const methods = () => call.mock.calls.map(([method]) => method)
  return { conn, call, opts, methods }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('local mode (no collaboration host)', () => {
  it('never calls a collaboration method and ignores stray collaboration notifications', async () => {
    const { conn, opts, methods } = await setup()
    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: { cursor: { x: 1, y: 1 } } })
    opts.onNotification('comment.changed', { spaceId: 'space', threadId: 't', thread: thread('t') })
    conn.collaboration.updatePresence({ cursor: { x: 1, y: 2 } })
    opts.onOpen()
    await vi.waitFor(() => expect(methods().filter(method => method === 'events.subscribe')).toHaveLength(2))
    expect(methods().some(method => /^(presence|comment|review)\./.test(method))).toBe(false)
    expect(conn.getView().collaboration).toBeUndefined()
    expect(conn.getView().people).toBeUndefined()
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
    expect(conn.collaboration.getSnapshot().threads.size).toBe(0)
  })

  it('ignores an invalid runtime.hostChanged payload and a host that says collaboration: false', async () => {
    const { conn, opts, methods } = await setup()
    opts.onNotification('runtime.hostChanged', { ...host, extra: true })
    opts.onNotification('runtime.hostChanged', { capabilities: { collaboration: false } })
    expect(conn.getView().collaboration).toBe(false)
    expect(conn.getView().people).toBeUndefined()
    expect(methods()).not.toContain('comment.list')
  })
})

describe('collaboration host', () => {
  it('reads threads once the host announces collaboration and applies live presence and comment changes', async () => {
    let listed = [thread('t1')]
    const { conn, opts, methods } = await setup(async () => ({ threads: listed }))
    opts.onNotification('runtime.hostChanged', host)
    expect(conn.getView()).toMatchObject({ collaboration: true, userId: 'alice', people: host.people })
    await vi.waitFor(() => expect(conn.collaboration.getSnapshot().threadsLoaded).toBe(true))
    expect(methods().filter(method => method === 'comment.list')).toHaveLength(1)
    expect([...conn.collaboration.getSnapshot().threads.keys()]).toEqual(['t1'])

    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: { selection: ['node'] } })
    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'alice', state: { selection: ['node'] } })
    expect([...conn.collaboration.getSnapshot().presence.states.keys()]).toEqual(['bob'])
    opts.onNotification('comment.changed', { spaceId: 'space', threadId: 't1', thread: thread('t1', 2, { resolvedAt: 3 }) })
    expect(conn.collaboration.getSnapshot().threads.get('t1')!.resolvedAt).toBe(3)
    // An ID-only notification is not a deletion by itself (RFC C019 §7.5): the thread stays until the reread drops it.
    listed = []
    opts.onNotification('comment.changed', { spaceId: 'space', threadId: 't1' })
    expect(conn.collaboration.getSnapshot().threads.size).toBe(1)
    await vi.waitFor(() => expect(conn.collaboration.getSnapshot().threads.size).toBe(0))
    expect(methods().filter(method => method === 'comment.list')).toHaveLength(2)

    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: null })
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
  })

  it('rebuilds presence and rereads threads after reconnecting, and resets both on a project switch', async () => {
    const { conn, opts, methods } = await setup(async () => ({ threads: [thread('t1')] }))
    opts.onNotification('runtime.hostChanged', host)
    await vi.waitFor(() => expect(conn.collaboration.getSnapshot().threadsLoaded).toBe(true))
    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: {} })
    opts.onOpen()
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
    await vi.waitFor(() => expect(methods().filter(method => method === 'comment.list')).toHaveLength(2))

    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: {} })
    await conn.selectProject('other')
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
    // A notification for the project we left no longer applies.
    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: {} })
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
    await vi.waitFor(() => expect(methods().filter(method => method === 'comment.list')).toHaveLength(3))
  })

  it('takes the people map away when the host stops announcing collaboration', async () => {
    const { conn, opts } = await setup()
    opts.onNotification('runtime.hostChanged', host)
    opts.onNotification('runtime.hostChanged', { capabilities: { collaboration: false } })
    expect(conn.getView()).toMatchObject({ collaboration: false })
    expect(conn.getView().people).toBeUndefined()
    expect(conn.getView().userId).toBeUndefined()
  })

  it('keeps collaboration, identity and threads when a host sends only the people map', async () => {
    const { conn, opts, methods } = await setup(async () => ({ threads: [thread('t1')] }))
    opts.onNotification('runtime.hostChanged', host)
    await vi.waitFor(() => expect(conn.collaboration.getSnapshot().threadsLoaded).toBe(true))
    opts.onNotification('presence.changed', { spaceId: 'space', userId: 'bob', state: {} })
    const people = { ...host.people, carol: { name: 'Carol' } }
    opts.onNotification('runtime.hostChanged', { people })
    expect(conn.getView()).toMatchObject({ collaboration: true, userId: 'alice', people })
    // Nothing was reset: no second list, presence and threads intact.
    expect(methods().filter(method => method === 'comment.list')).toHaveLength(1)
    expect(conn.collaboration.getSnapshot().threads.size).toBe(1)
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(1)
  })

  it('keeps the user id when a host sends capabilities and people without it', async () => {
    const { conn, opts, methods } = await setup()
    opts.onNotification('runtime.hostChanged', host)
    await vi.waitFor(() => expect(methods()).toContain('comment.list'))
    const people = { alice: { name: 'Alice' } }
    opts.onNotification('runtime.hostChanged', { capabilities: { collaboration: true }, people })
    expect(conn.getView()).toMatchObject({ collaboration: true, userId: 'alice', people })
    expect(methods().filter(method => method === 'comment.list')).toHaveLength(1)
  })

  it('sends our presence again after reconnecting, with the cursor cleared', async () => {
    const { conn, opts, call } = await setup()
    opts.onNotification('runtime.hostChanged', host)
    conn.collaboration.updatePresence({ viewport: { x: 10, y: 20, zoom: 1 }, selection: ['node'], editing: { nodeId: 'node' }, cursor: { x: 1, y: 1 } })
    const presence = () => call.mock.calls.filter(([method]) => method === 'presence.update').map(args => (args as unknown[])[1])
    await vi.waitFor(() => expect(presence()).toHaveLength(1))
    opts.onOpen()
    await vi.waitFor(() => expect(presence()).toHaveLength(2))
    expect(presence().at(-1)).toEqual({ viewport: { x: 10, y: 20, zoom: 1 }, selection: ['node'], editing: { nodeId: 'node' }, cursor: null })
  })
})

describe('collaboration store', () => {
  it('does not send presence before a collaborative project is set', async () => {
    const call = vi.fn(async (_method: string, _params?: unknown): Promise<any> => ({}))
    const store = createCollaborationStore({ call }, { intervalMs: 0 })
    store.updatePresence({ cursor: { x: 1, y: 1 } })
    expect(call).not.toHaveBeenCalled()
    store.reset('space')
    store.updatePresence({ cursor: { x: 2, y: 2 } })
    expect(call).toHaveBeenCalledWith('presence.update', { cursor: { x: 2, y: 2 } })
  })

  it('lets live changes during an in-flight list win, and drops threads deleted while disconnected', async () => {
    let answer!: (value: { threads: CommentThreadView[] }) => void
    const call = vi.fn(async (method: string, params?: unknown): Promise<any> => {
      if (method === 'comment.list') return new Promise(resolve => { answer = resolve })
      if (method === 'comment.reply') return { thread: thread((params as { threadId: string }).threadId, 5) }
      return {}
    })
    const store = createCollaborationStore({ call })
    store.reset('space')
    store.onCommentChanged({ spaceId: 'space', threadId: 'stale', thread: thread('stale') })
    const loading = store.loadThreads()
    store.onCommentChanged({ spaceId: 'space', threadId: 't1', thread: thread('t1', 3) })
    await store.reply('r1', 't2', 'Hello', [])
    answer({ threads: [thread('t1', 2), thread('t2', 1), thread('t3', 1)] })
    await loading
    const threads = store.getSnapshot().threads
    expect([...threads.keys()].sort()).toEqual(['t1', 't2', 't3'])
    expect(threads.get('t1')!.revision).toBe(3)
    expect(threads.get('t2')!.revision).toBe(5)
  })

  it('passes request ids, expected revisions and mentions as the contract requires', async () => {
    const call = vi.fn(async (_method: string, _params?: unknown): Promise<any> => ({ thread: thread('t1', 2) }))
    const store = createCollaborationStore({ call })
    store.reset('space')
    await store.createThread('r1', { kind: 'canvas', x: 1, y: 2 }, 'Look @Bob', ['bob'])
    await store.edit('r2', 'c1', 'Edited', [], 4)
    await store.requestReview('r3', 'node', ['bob'], '  ')
    await store.answerReview('r4', 't1', 'changes_requested', 'Tighten the cut')
    await store.withdrawReview('r5', 't1', 2)
    expect(call.mock.calls).toEqual([
      ['comment.create', { requestId: 'r1', anchor: { kind: 'canvas', x: 1, y: 2 }, body: 'Look @Bob', mentions: ['bob'] }],
      // An edit replaces the mention list, so an empty one is sent to clear the old mentions.
      ['comment.edit', { requestId: 'r2', commentId: 'c1', body: 'Edited', mentions: [], expectedRevision: 4 }],
      ['review.request', { requestId: 'r3', nodeId: 'node', reviewerIds: ['bob'] }],
      ['review.answer', { requestId: 'r4', threadId: 't1', answer: 'changes_requested', message: 'Tighten the cut' }],
      ['review.withdraw', { requestId: 'r5', threadId: 't1', expectedRevision: 2 }],
    ])
  })

  it('lets only the newest thread list land and keeps a reload error visible over loaded threads', async () => {
    const answers: ((value: unknown) => void)[] = []
    const failures: ((error: unknown) => void)[] = []
    const call = vi.fn(async (method: string): Promise<any> => {
      if (method === 'comment.list') return new Promise((resolve, reject) => { answers.push(resolve); failures.push(reject) })
      return {}
    })
    const store = createCollaborationStore({ call })
    store.reset('space')
    const first = store.loadThreads()
    const second = store.loadThreads()
    answers[1]!({ threads: [thread('new')] })
    await second
    answers[0]!({ threads: [thread('old')] })
    await first
    expect([...store.getSnapshot().threads.keys()]).toEqual(['new'])
    const retry = store.loadThreads()
    failures[2]!(new Error('offline'))
    await retry
    expect(store.getSnapshot()).toMatchObject({ threadsLoaded: true, threadsError: expect.any(Error) })
    expect(store.getSnapshot().threads.size).toBe(1)
  })

  it('keeps a thread an agent replied to on an ID-only comment.changed and rereads its replies', async () => {
    const reply = { commentId: 't1-agent', authorId: 'agent', body: 'Done', createdAt: 2, revision: 1 }
    let lists = 0
    const call = vi.fn(async (method: string): Promise<any> => {
      if (method !== 'comment.list') return {}
      lists++
      return { threads: lists === 1 ? [thread('t1')] : [thread('t1', 2, { comments: [...thread('t1').comments, reply] })] }
    })
    const store = createCollaborationStore({ call })
    store.reset('space')
    await store.loadThreads()
    store.onCommentChanged({ spaceId: 'space', threadId: 't1' })
    expect(store.getSnapshot().threads.get('t1')!.revision).toBe(1)
    await vi.waitFor(() => expect(store.getSnapshot().threads.get('t1')!.revision).toBe(2))
    expect(store.getSnapshot().threads.get('t1')!.comments.map(comment => comment.commentId)).toEqual(['t1-c', 't1-agent'])
    expect(lists).toBe(2)
  })

  it('shows a thread an agent created from an ID-only comment.changed, and drops one the reread no longer lists', async () => {
    let listed = [thread('t1'), thread('gone')]
    const call = vi.fn(async (method: string): Promise<any> => method === 'comment.list' ? { threads: listed } : {})
    const store = createCollaborationStore({ call })
    store.reset('space')
    await store.loadThreads()
    listed = [thread('t1'), thread('agent-new')]
    store.onCommentChanged({ spaceId: 'space', threadId: 'agent-new' })
    // Another project's notification never rereads this one.
    store.onCommentChanged({ spaceId: 'other', threadId: 'x' })
    await vi.waitFor(() => expect([...store.getSnapshot().threads.keys()].sort()).toEqual(['agent-new', 't1']))
    expect(call.mock.calls.filter(([method]) => method === 'comment.list')).toHaveLength(2)
    // A deletion announced ID-only keeps the thread until the reread confirms it is gone.
    listed = [thread('agent-new')]
    store.onCommentChanged({ spaceId: 'space', threadId: 't1' })
    expect(store.getSnapshot().threads.has('t1')).toBe(true)
    await vi.waitFor(() => expect([...store.getSnapshot().threads.keys()]).toEqual(['agent-new']))
  })

  it('coalesces a burst of ID-only notifications into one follow-up reread', async () => {
    const answers: ((value: unknown) => void)[] = []
    const call = vi.fn(async (method: string): Promise<any> => method === 'comment.list' ? new Promise(resolve => { answers.push(resolve) }) : {})
    const store = createCollaborationStore({ call })
    store.reset('space')
    store.onCommentChanged({ spaceId: 'space', threadId: 'a' })
    store.onCommentChanged({ spaceId: 'space', threadId: 'b' })
    store.onCommentChanged({ spaceId: 'space', threadId: 'c' })
    expect(answers).toHaveLength(1)
    answers[0]!({ threads: [thread('a')] })
    await vi.waitFor(() => expect(answers).toHaveLength(2))
    answers[1]!({ threads: [thread('a'), thread('b'), thread('c')] })
    await vi.waitFor(() => expect([...store.getSnapshot().threads.keys()].sort()).toEqual(['a', 'b', 'c']))
    expect(answers).toHaveLength(2)
  })

  it('keeps the thread state object across presence ticks', () => {
    const store = createCollaborationStore({ call: vi.fn(async (): Promise<any> => ({})) })
    store.reset('space')
    const before = store.getThreadState()
    const order = store.getSnapshot().presence.joinOrder
    store.onPresenceChanged({ spaceId: 'space', userId: 'bob', state: { cursor: { x: 1, y: 1 } } }, 'alice')
    const joined = store.getSnapshot().presence.joinOrder
    expect(joined).not.toBe(order)
    store.onPresenceChanged({ spaceId: 'space', userId: 'bob', state: { cursor: { x: 2, y: 2 } } }, 'alice')
    expect(store.getThreadState()).toBe(before)
    expect(store.getSnapshot().presence.joinOrder).toBe(joined)
    expect(store.presence.getStates().get('bob')).toEqual({ cursor: { x: 2, y: 2 } })
    store.onCommentChanged({ spaceId: 'space', threadId: 't1', thread: thread('t1') })
    expect(store.getThreadState()).not.toBe(before)
  })
})
