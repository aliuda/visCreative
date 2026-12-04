import { PROTOCOL_VERSION, type NodeView } from '@vis/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { connectRpc, RpcError } from './rpc'
import { cloudCanvasEndpoint, openSpace } from './space'
import { timelineEditorHost } from './timeline-editor'
// The timeline editor's own media cache, the consumer MediaBin and TimelineArea read previews and URLs through.
import { createResources } from '../../../../packages/timeline/ui/src/model/resources'

vi.mock('./rpc', async original => ({ ...await original<typeof import('./rpc')>(), connectRpc: vi.fn() }))

// RFC 0055: a cloud project's canvas connection. The one-time ticket goes only into runtime.hello, the socket never
// reconnects with it, and nothing local (projects, providers, agents, work) is asked of the cloud host.

const node: NodeView = { nodeId: 'node', kind: 'text', x: 0, y: 0, w: 320, h: 160, z: 1, layoutRevision: 1, slots: [] }
const project = { spaceId: 'project', name: 'Film', rootPath: '' }
const hello = { protocolVersion: PROTOCOL_VERSION, studiodVersion: 'cloud', runtimeEpoch: 'epoch', capabilities: { collaboration: true }, people: { alice: { name: 'Alice' } }, userId: 'alice', host: { projectId: 'project', connectionId: 'c', mediaKey: 'key_1' } }

function setup(options: { webSocketUrl?: string; expiresAt?: number; hello?: () => Promise<unknown>; subscribe?: () => Promise<unknown>; methods?: Record<string, (params: unknown) => unknown> } = {}) {
  const setItem = vi.fn()
  vi.stubGlobal('location', { search: '', protocol: 'http:', host: 'localhost', href: 'http://localhost/' })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem })
  let opts!: Parameters<typeof connectRpc>[0]
  const close = vi.fn()
  const call = vi.fn(async (method: string, params?: unknown): Promise<unknown> => {
    if (options.methods?.[method]) return options.methods[method](params)
    if (method === 'runtime.hello') return options.hello ? options.hello() : hello
    if (method === 'events.subscribe' && options.subscribe) return options.subscribe()
    if (method === 'events.subscribe') return { reset: true, snapshot: { nodes: [node], sessions: [], activeJobs: [], workItems: [] }, seq: 3 }
    if (method === 'comment.list') return { threads: [] }
    throw new RpcError('forbidden', 'Refused', { code: 'forbidden', reason: 'cloud.method_unknown' })
  })
  vi.mocked(connectRpc).mockImplementation(o => {
    opts = o
    return { call, close } as ReturnType<typeof connectRpc>
  })
  const conn = openSpace('', () => 'en', {
    webSocketUrl: options.webSocketUrl ?? 'wss://cloud.example.com/base/v1/canvas/ws', ticket: 'one-time-ticket',
    expiresAt: options.expiresAt ?? Date.now() + 60_000, project,
  })
  const methods = () => call.mock.calls.map(([method]) => method)
  return { conn, call, close, opts, methods, setItem }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('cloud canvas connection (RFC 0055)', () => {
  it('connects to the endpoint as given, spends the ticket in runtime.hello and applies the handshake', async () => {
    const { conn, call, opts, methods, setItem } = setup()
    expect(opts.url).toBe('wss://cloud.example.com/base/v1/canvas/ws')
    expect(opts.url).not.toContain('one-time-ticket')
    expect(opts.reconnect).toBe(false)
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    expect(call.mock.calls[0]).toEqual(['runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: 'one-time-ticket' } }])
    expect(conn.getView()).toMatchObject({ collaboration: true, userId: 'alice', people: { alice: { name: 'Alice' } }, space: project, projects: [project] })
    expect(conn.getView().state.nodes.get('node')).toEqual(node)
    await vi.waitFor(() => expect(methods()).toContain('comment.list'))
    expect(methods().filter(method => !['runtime.hello', 'events.subscribe', 'comment.list'].includes(method))).toEqual([])
    expect(setItem).not.toHaveBeenCalledWith('vis.project', expect.anything())
    expect(conn.mediaUrl?.('asset_1')).toBe('https://cloud.example.com/base/v1/canvas/projects/project/assets/asset_1/media?k=key_1')
    for (const bad of ['asset/1', '..', '.', 'a\b']) expect(conn.mediaUrl?.(bad)).toBe('')
    // A partial host update keeps the rest of the handshake.
    opts.onNotification('runtime.hostChanged', { people: { alice: { name: 'Alice' }, bob: { name: 'Bob' } } })
    expect(conn.getView()).toMatchObject({ collaboration: true, userId: 'alice', people: { bob: { name: 'Bob' } } })
  })

  it('never says hello twice, and a drop ends the connection instead of reusing the ticket', async () => {
    const { conn, opts, methods } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    opts.onOpen()
    expect(methods().filter(method => method === 'runtime.hello')).toHaveLength(1)
    opts.onClose!({ code: 1006, reason: '' })
    expect(conn.getView()).toMatchObject({ status: 'closed', cloudEnded: 'disconnected' })
  })

  it.each([
    [{ code: 4003, reason: 'cloud.access_ended' }, 'access_ended'],
    [{ code: 1008, reason: 'cloud.role_forbidden' }, 'access_ended'],
    [{ code: 1013, reason: 'cloud.capacity' }, 'disconnected'],
  ] as const)('classifies close %o as %s', async (event, ended) => {
    const { conn, opts } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    opts.onClose!(event)
    expect(conn.getView().cloudEnded).toBe(ended)
  })

  it('stops on a refused handshake and does not send an expired ticket', async () => {
    const refused = setup({ hello: async () => { throw new RpcError('forbidden', 'Refused', { code: 'forbidden', reason: 'cloud.access_ended' }) } })
    refused.opts.onOpen()
    await vi.waitFor(() => expect(refused.conn.getView().cloudEnded).toBe('access_ended'))
    expect(refused.close).toHaveBeenCalled()
    expect(refused.methods()).toEqual(['runtime.hello'])

    const unsubscribed = setup({ subscribe: async () => { throw new RpcError('unavailable', 'Down', { code: 'unavailable', reason: 'cloud.service_unavailable' }) } })
    unsubscribed.opts.onOpen()
    await vi.waitFor(() => expect(unsubscribed.conn.getView().cloudEnded).toBe('disconnected'))
    expect(unsubscribed.methods()).toEqual(['runtime.hello', 'events.subscribe'])

    const expired = setup({ expiresAt: Date.now() - 1 })
    expired.opts.onOpen()
    expect(expired.conn.getView().cloudEnded).toBe('expired')
    expect(expired.methods()).toEqual([])
  })

  it('closing resets collaboration and ignores anything that arrives afterwards', async () => {
    const { conn, opts, close } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    conn.close!()
    expect(close).toHaveBeenCalled()
    expect(conn.getView()).toMatchObject({ status: 'closed', collaboration: false, people: undefined, userId: undefined })
    opts.onNotification('runtime.hostChanged', { capabilities: { collaboration: true } })
    opts.onNotification('presence.changed', { spaceId: 'project', userId: 'bob', state: { cursor: { x: 1, y: 1 } } })
    expect(conn.getView().collaboration).toBe(false)
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
  })

  it('ends as signed out on request, dropping the socket, media key and collaboration but keeping the snapshot', async () => {
    const { conn, opts, close } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    conn.end!('signed_out')
    expect(close).toHaveBeenCalled()
    expect(conn.getView()).toMatchObject({ status: 'closed', cloudEnded: 'signed_out', collaboration: false, people: undefined, userId: undefined })
    expect(conn.mediaUrl?.('asset_1')).toBe('')
    expect(conn.getView().state.nodes.get('node')).toEqual(node)
    opts.onNotification('presence.changed', { spaceId: 'project', userId: 'bob', state: { cursor: { x: 1, y: 1 } } })
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
  })

  it('keeps access_ended when the account goes away afterwards (W3-QA-01)', async () => {
    const { conn, opts } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    opts.onClose!({ code: 4003, reason: 'cloud.access_ended' })
    conn.end!('signed_out')
    expect(conn.getView().cloudEnded).toBe('access_ended')
  })

  it('accepts only wss or exact loopback ws canvas endpoints', () => {
    expect(cloudCanvasEndpoint('ws://127.0.0.1:9/v1/canvas/ws')).toEqual({ socket: 'ws://127.0.0.1:9/v1/canvas/ws', media: 'http://127.0.0.1:9/v1/canvas/projects' })
    expect(cloudCanvasEndpoint('wss://cloud.example.com/base/v1/canvas/ws')).toEqual({ socket: 'wss://cloud.example.com/base/v1/canvas/ws', media: 'https://cloud.example.com/base/v1/canvas/projects' })
    for (const bad of [
      'https://cloud.example.com/v1/canvas/ws', 'ws://cloud.example.com/v1/canvas/ws', 'ws://127.1/v1/canvas/ws', 'wss://@cloud.example.com/v1/canvas/ws',
      'wss://cloud.example.com/v1/canvas/ws?t=x', 'wss://cloud.example.com/v1/canvas/ws#t', 'wss://user:pw@cloud.example.com/v1/canvas/ws',
      'wss://cloud.example.com\v1/canvas/ws', 'wss://cloud.example.com/v1/canvas/ws%0a', 'wss://cloud.example.com/other', 'not a url',
    ]) {
      expect(cloudCanvasEndpoint(bad)).toBeUndefined()
    }
  })

  it('never opens a socket for an invalid endpoint and starts closed', async () => {
    const { conn } = setup({ webSocketUrl: 'ws://cloud.example.com/v1/canvas/ws' })
    expect(connectRpc).not.toHaveBeenCalled()
    expect(conn.getView()).toMatchObject({ status: 'closed', cloudEnded: 'disconnected' })
    await expect(conn.rpc.call('canvas.undo', { requestId: 'r' })).rejects.toBeInstanceOf(RpcError)
    expect(conn.mediaUrl?.('asset_1')).toBe('')
  })

  it('ends the session when the host speaks another protocol version', async () => {
    const { conn, opts, close, methods } = setup({ hello: async () => ({ ...hello, protocolVersion: PROTOCOL_VERSION + 1 }) })
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().cloudEnded).toBe('disconnected'))
    expect(close).toHaveBeenCalled()
    expect(methods()).toEqual(['runtime.hello'])
  })

  it('an ended session drops collaboration and the media key', async () => {
    const { conn, opts } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    expect(conn.mediaUrl?.('asset_1')).not.toBe('')
    opts.onNotification('presence.changed', { spaceId: 'project', userId: 'bob', state: { cursor: { x: 1, y: 1 } } })
    opts.onClose!({ code: 4003, reason: 'cloud.access_ended' })
    expect(conn.getView()).toMatchObject({ status: 'closed', cloudEnded: 'access_ended', collaboration: false, people: undefined, userId: undefined })
    expect(conn.collaboration.getSnapshot().presence.states.size).toBe(0)
    expect(conn.mediaUrl?.('asset_1')).toBe('')
  })

  it('serves no media without a valid media key', async () => {
    for (const mediaKey of [undefined, '', '../k', 'a/b']) {
      const { conn, opts } = setup({ hello: async () => ({ ...hello, host: { ...hello.host, mediaKey } }) })
      opts.onOpen()
      await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
      expect(conn.mediaUrl?.('asset_1')).toBe('')
      conn.close!()
    }
  })
})

// W4 §5.9 and §6.4: the hosted role and flags, live downgrades, the product commit, R11/R12 URLs and access end.
describe('hosted cloud canvas (W4)', () => {
  const effective = { collaboration: true, role: 'editor', write: true, exportReady: false, assetUpload: true }
  const commit = 'c'.repeat(40)

  it('reads the effective capabilities and product commit from the handshake and follows a live downgrade', async () => {
    const { conn, opts } = setup({ hello: async () => ({ ...hello, capabilities: effective, host: { ...hello.host, productCommit: commit } }) })
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    expect(conn.getView()).toMatchObject({ collaboration: true, productCommit: commit, cloudCapabilities: { role: 'editor', write: true, exportReady: false, assetUpload: true } })
    opts.onNotification('runtime.hostChanged', { capabilities: { role: 'reviewer', write: false, exportReady: false, assetUpload: false } })
    expect(conn.getView()).toMatchObject({ collaboration: true, cloudCapabilities: { role: 'reviewer', write: false, exportReady: false, assetUpload: false } })
    // A partial set is refused whole and changes nothing.
    opts.onNotification('runtime.hostChanged', { capabilities: { role: 'owner' } })
    expect(conn.getView().cloudCapabilities?.role).toBe('reviewer')
  })

  it('leaves an older host without effective capabilities', async () => {
    const { conn, opts } = setup()
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    expect(conn.getView().cloudCapabilities).toBeUndefined()
    expect(conn.getView().productCommit).toBeUndefined()
  })

  it('builds R11 download and R12 preview URLs with the connection key and safe ids only', async () => {
    const { conn, opts } = setup()
    expect(conn.previewUrl?.('asset_1', 'poster')).toBe('')
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    const base = 'https://cloud.example.com/base/v1/canvas/projects/project'
    expect(conn.mediaUrl?.('asset_1', true)).toBe(`${base}/assets/asset_1/media?k=key_1&download=1`)
    for (const variant of ['poster', 'thumbnail', 'filmstrip'] as const) expect(conn.previewUrl?.('asset_1', variant)).toBe(`${base}/previews/asset_1/${variant}?k=key_1`)
    for (const bad of ['asset/1', '..']) expect(conn.previewUrl?.(bad, 'poster')).toBe('')
  })

  it('purges a dropped connection’s dimmed snapshot once a refused ticket shows access ended', async () => {
    const { conn, opts } = setup({ hello: async () => ({ ...hello, capabilities: effective }) })
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    opts.onClose!({ code: 1006, reason: '' })
    expect(conn.getView()).toMatchObject({ cloudEnded: 'disconnected', ready: true })
    expect(conn.getView().state.nodes.size).toBe(1)
    conn.end!('access_ended')
    expect(conn.getView()).toMatchObject({ cloudEnded: 'access_ended', ready: false, cloudCapabilities: undefined })
    expect(conn.getView().state.nodes.size).toBe(0)
  })

  it('feeds the timeline editor keyed R11 media, R12 filmstrips and socket peaks', async () => {
    const peaks = { kind: 'peaks', durationMs: 1000, binsPerSecond: 50, peaks: [0.5] }
    const { conn, opts, call } = setup({ methods: { 'media.preview': () => peaks } })
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    const host = timelineEditorHost({ conn, node, nodes: [node], actions: {} as never, locale: 'en', close() {}, focus() {}, upload() {} })
    const resources = createResources(host)
    await resources.preview('version_1', 'peaks')
    expect(resources.previews.get('peaks:version_1')).toEqual(peaks)
    expect(call).toHaveBeenCalledWith('media.preview', { assetVersionId: 'version_1', kind: 'peaks' })
    const base = 'https://cloud.example.com/base/v1/canvas/projects/project'
    expect(resources.host.assetUrl('version_1')).toBe(`${base}/assets/version_1/media?k=key_1`)
    expect(resources.host.filmstripUrl('version_1')).toBe(`${base}/previews/version_1/filmstrip?k=key_1`)
    expect(host.fontUrl!({ assetVersionId: 'font_1' })).toBe(`${base}/assets/font_1/media?k=key_1`)
    // Nothing reaches the local host's routes or import endpoint.
    expect([host.assetUrl('v'), host.filmstripUrl('v')].every(url => !url.includes('?t='))).toBe(true)
    await expect(host.uploadFont!()).rejects.toThrow('Fonts cannot be uploaded to a cloud project yet')
  })

  it('drops the snapshot, capabilities and media key from memory when access ends', async () => {
    const { conn, opts } = setup({ hello: async () => ({ ...hello, capabilities: effective }) })
    opts.onOpen()
    await vi.waitFor(() => expect(conn.getView().ready).toBe(true))
    opts.onClose!({ code: 4003, reason: 'cloud.access_ended' })
    expect(conn.getView()).toMatchObject({ cloudEnded: 'access_ended', ready: false, cloudCapabilities: undefined })
    expect(conn.getView().state.nodes.size).toBe(0)
    expect(conn.mediaUrl?.('asset_1')).toBe('')
    expect(conn.previewUrl?.('asset_1', 'poster')).toBe('')
  })
})
