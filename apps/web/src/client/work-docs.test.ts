import type { ChapterMeta, NodeView, SpaceEvent, WorkDocView } from '@vis/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectRpc } from './rpc'
import { openSpace } from './space'
import { applyEvent, BODY_CACHE, cacheBody, fromSnapshot, workGap } from './store'
import { docsRefIndex, workChapters, workDocuments } from './work-docs'

vi.mock('./rpc', () => ({ connectRpc: vi.fn() }))

const chapter = (position: number): ChapterMeta => ({ position, status: 'draft', targetWords: null, revision: 1, published: null })
const doc = (nodeId: string, patch: Partial<WorkDocView> = {}): WorkDocView => ({
  nodeId, title: nodeId, purpose: 'artifact', format: 'markdown', slotId: `slot_${nodeId}`, revision: 1, words: 0, units: 0, chapter: null, ...patch,
})
const textNode = (nodeId: string, body: string, revision = 1, purpose: 'artifact' | 'working' = 'artifact'): NodeView => ({
  nodeId, kind: 'text', x: 0, y: 0, w: 100, h: 100, z: 1, layoutRevision: 1, title: nodeId, purpose, format: 'markdown',
  slots: [{ slotId: `slot_${nodeId}`, slotKey: 'main', contentType: 'text', revision, content: { type: 'text', body } }],
})
const ev = (seq: number, type: SpaceEvent['type'], payload: unknown): SpaceEvent => ({ seq, type, entityType: 'node', entityId: 'x', payload })
const work = () => fromSnapshot({ nodes: [], work: { docs: [doc('c1', { chapter: chapter(0) }), doc('c2', { chapter: chapter(1) })] }, sessions: [], activeJobs: [], workItems: [] }, 10)

describe('Work docs reducer (RFC 0059 §1.5)', () => {
  it('a cold reset fills docs with no bodies; a project keeps nodes and has no docs', () => {
    const state = work()
    expect([...state.docs!.keys()]).toEqual(['c1', 'c2'])
    expect(state.nodes.size).toBe(0)
    expect(state.bodies.size).toBe(0)
    expect(fromSnapshot({ nodes: [textNode('n', 'a')], sessions: [], activeJobs: [], workItems: [] }, 1).docs).toBeUndefined()
  })

  it('slot.revised after a reset updates revision and counts, and the cached body', () => {
    let state = work()
    state = { ...state, bodies: cacheBody(state.bodies, textNode('c1', 'old')) }
    const slot = { ...textNode('c1', '第一章 清晨', 2).slots[0]!, writer: { actor: 'user' as const } }
    state = applyEvent(state, ev(11, 'slot.revised', { nodeId: 'c1', slotId: slot.slotId, slot }))
    expect(state.docs!.get('c1')).toMatchObject({ revision: 2, words: 5, writer: { actor: 'user' }, chapter: chapter(0) })
    expect(state.bodies.get('c1')!.slots[0]!.content).toEqual({ type: 'text', body: '第一章 清晨' })
    expect(state.nodes.size).toBe(0)
  })

  it('node.created adds a working document; node.deleted removes it and its body', () => {
    let state = applyEvent(work(), ev(11, 'node.created', textNode('w1', 'notes', 1, 'working')))
    expect(state.docs!.get('w1')).toMatchObject({ purpose: 'working', chapter: null, words: 1 })
    expect(state.bodies.has('w1')).toBe(true)
    expect(workDocuments(state.docs!).map(d => d.nodeId)).toEqual(['w1'])
    state = applyEvent(state, ev(12, 'node.deleted', { nodeId: 'w1' }))
    expect(state.docs!.has('w1')).toBe(false)
    expect(state.bodies.has('w1')).toBe(false)
  })

  it('node.updated keeps the chapter meta, which only chapter.updated replaces', () => {
    let state = applyEvent(work(), ev(11, 'node.updated', { ...textNode('c1', 'a'), title: 'Renamed' }))
    expect(state.docs!.get('c1')).toMatchObject({ title: 'Renamed', chapter: chapter(0) })
    state = applyEvent(state, ev(12, 'chapter.updated', { nodeId: 'c1', chapter: chapter(1) }))
    state = applyEvent(state, ev(13, 'chapter.updated', { nodeId: 'c2', chapter: chapter(0) }))
    expect(workChapters(state.docs!).map(d => d.nodeId)).toEqual(['c2', 'c1'])
    // A duplicate replays nothing
    expect(applyEvent(state, ev(13, 'chapter.updated', { nodeId: 'c2', chapter: chapter(5) }))).toBe(state)
  })

  it('an unknown node in slot.revised or a live chapter.updated is a gap; a closing chapter.updated is not', () => {
    const state = work()
    expect(workGap(state, ev(11, 'slot.revised', { nodeId: 'ghost', slot: textNode('ghost', 'x').slots[0] }))).toBe(true)
    expect(workGap(state, ev(11, 'chapter.updated', { nodeId: 'ghost', chapter: chapter(0) }))).toBe(true)
    expect(workGap(state, ev(11, 'chapter.updated', { nodeId: 'ghost', chapter: null }))).toBe(false)
    expect(workGap(state, ev(9, 'slot.revised', { nodeId: 'ghost' }))).toBe(false)
    expect(workGap(fromSnapshot({ nodes: [], sessions: [], activeJobs: [], workItems: [] }, 1), ev(2, 'slot.revised', { nodeId: 'ghost' }))).toBe(false)
  })

  it('the body cache keeps the newest entries, and a reset drops bodies whose revision moved on', () => {
    let bodies = new Map<string, NodeView>()
    for (let index = 0; index <= BODY_CACHE; index++) bodies = cacheBody(bodies, textNode(`n${index}`, 'x'))
    expect(bodies.size).toBe(BODY_CACHE)
    expect(bodies.has('n0')).toBe(false)
    const previous = { ...work(), bodies: new Map([['c1', textNode('c1', 'a', 1)], ['c2', textNode('c2', 'b', 1)]]) }
    const reset = fromSnapshot({ nodes: [], work: { docs: [doc('c1', { chapter: chapter(0) }), doc('c2', { revision: 3, chapter: chapter(1) })] }, sessions: [], activeJobs: [], workItems: [] }, 20, previous)
    expect([...reset.bodies.keys()]).toEqual(['c1'])
  })

  it('a chapter @-mention resolves from the docs and survives the send filter', () => {
    let state = applyEvent(work(), ev(11, 'node.created', textNode('w1', 'notes', 1, 'working')))
    state = { ...state, bodies: cacheBody(state.bodies, textNode('c2', 'Second body')) }
    const refs = docsRefIndex(state.docs!, state.bodies, { emptyText: 'Empty', chapter: 'Chapter', document: 'Document' }, (words: number) => `${words} words`)
    expect(refs.mentions.map(item => item.nodeId)).toEqual(['c1', 'c2', 'w1'])
    expect(['c2', 'gone'].filter(refs.has)).toEqual(['c2'])
    expect(refs.resolve('c2')).toEqual({ kind: 'text', text: 'Second body', label: 'c2' })
    expect(refs.resolve('c1')).toEqual({ kind: 'text', text: '0 words', label: 'c1' })
    expect(refs.resolve('gone').kind).toBe('missing')
  })
})

describe('Work connection', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

  it('resubscribes without a cursor after a gap and loads a body by ID', async () => {
    vi.stubGlobal('location', { search: '', protocol: 'http:', host: 'localhost' })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} })
    let opts!: Parameters<typeof connectRpc>[0]
    const call = vi.fn(async (method: string, params?: any): Promise<unknown> => {
      if (method === 'space.list') return { spaces: [{ spaceId: 'book', name: 'Book', rootPath: '/b', kind: 'work' }], projectsDir: '/p' }
      if (method === 'events.subscribe') return { reset: true, seq: params?.afterSeq ? 30 : 10, snapshot: { nodes: [], work: { docs: [doc('c1', { chapter: chapter(0) })] }, sessions: [], activeJobs: [], workItems: [] } }
      if (method === 'canvas.get') return { nodes: [textNode('c1', 'Body')] }
      if (method === 'work.inbox') return { groups: [], counts: { unread: 0, unresolved: 0, bySpace: [] } }
      if (method === 'work.slots') return { used: 0, limit: 6, bySpace: [], queue: [] }
      if (method === 'agents.list') return { agents: [] }
      if (method === 'providers.list') return { providers: [], defaults: {}, limits: { maxConcurrent: 3, dailyImage: 50, dailyVideo: 10 } }
      throw new Error(`unexpected ${method}`)
    })
    vi.mocked(connectRpc).mockImplementation(options => { opts = options; return { call, close: vi.fn() } as ReturnType<typeof connectRpc> })
    const conn = openSpace('token')
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    expect(conn.getView().space?.kind).toBe('work')
    await conn.loadBody('c1')
    expect(conn.getView().state.bodies.get('c1')?.slots[0]?.content).toEqual({ type: 'text', body: 'Body' })
    await conn.loadBody('c1')
    expect(call.mock.calls.filter(([method]) => method === 'canvas.get')).toHaveLength(1)
    opts.onNotification('events.event', ev(11, 'slot.revised', { nodeId: 'ghost', slot: textNode('ghost', 'x').slots[0] }))
    await vi.waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'events.subscribe')).toHaveLength(2))
    expect(call.mock.calls.filter(([method]) => method === 'events.subscribe')[1]![1]).toEqual({ spaceId: 'book' })
    // The cached body still matches the reset's revision, so the open editor keeps it
    await vi.waitFor(() => expect(conn.getView().state.seq).toBe(10))
    expect(conn.getView().state.bodies.has('c1')).toBe(true)
  })
})
