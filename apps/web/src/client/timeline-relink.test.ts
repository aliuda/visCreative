import { afterEach, describe, expect, it, vi } from 'vitest'
import { METHODS, type NodeView, type SpaceEvent, type TimelineDoc } from '@vis/protocol'
import { RELINK_DOC } from '../../../../packages/protocol/src/relink-vectors'
import { createTimelineDraft } from '../../../../packages/timeline/ui/src/draft'
import { applyRelink, newRelinkSession } from '../../../../packages/timeline/ui/src/model/relink'
import type { TimelineEditorHost } from '../../../../packages/timeline/ui/src/types'
import { RpcError } from './rpc'
import type { SpaceConnection } from './space'
import { emptyState } from './store'
import { timelineRelinkHost } from './timeline-relink'

const timeline: NodeView = { nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 360, h: 300, z: 1, layoutRevision: 1, slots: [
  { slotId: 'main', slotKey: 'main', contentType: 'timeline', revision: 1, content: { type: 'timeline', doc: RELINK_DOC } },
] }

function fixture() {
  const state = emptyState()
  state.nodes.set(timeline.nodeId, timeline)
  const view = { space: { spaceId: 'project' }, ready: true, state }
  const listeners = new Set<(event: SpaceEvent) => void>()
  const call = vi.fn(async (_method: string, _params: Record<string, unknown>): Promise<unknown> => ({}))
  const refreshNodes = vi.fn(async (_ids: string[]) => {})
  const conn = { getView: () => view, token: 'token', rpc: { call }, refreshNodes, onEvent: (listener: (event: SpaceEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) } } as unknown as SpaceConnection
  const assertProject = () => { if (view.space.spaceId !== 'project') throw new Error('The project changed') }
  const emit = (type: string, payload: unknown) => { for (const listener of listeners) listener({ seq: 1, type, payload } as unknown as SpaceEvent) }
  return { conn, view, call, refreshNodes, listeners, emit, assertProject, host: timelineRelinkHost(conn, 'project', timeline, assertProject, 'en') }
}
type Call = [method: keyof typeof METHODS, params: Record<string, unknown>]
/** Every request must be one the frozen contract accepts */
const accepted = (calls: readonly unknown[]) => (calls as Call[]).every(([method, params]) => METHODS[method].params.safeParse(params).success)
const created = (params: Record<string, unknown>) => ({ idMap: Object.fromEntries((params.ops as { tempId: string }[]).map(op => [op.tempId, `node-${op.tempId}`])) })
afterEach(() => { vi.unstubAllGlobals() })

describe('timeline relink host', () => {
  it('reads status, scans, proxies and clears through the frozen contract', async () => {
    const { host, call } = fixture()
    call.mockImplementation(async method => method === 'media.sourceStatus' ? { sources: ['s'] } : method === 'media.proxyStatus' ? { proxies: ['p'] } : method === 'media.proxyClear' ? { freedBytes: 7 } : { status: 'pending', retryAfterMs: 5 })
    expect(await host.status(['a'])).toEqual(['s'])
    expect(await host.scan(['a'], ['/media'])).toEqual({ status: 'pending', retryAfterMs: 5 })
    expect(await host.proxies(['a'])).toEqual(['p'])
    expect(await host.clearProxies(['a'])).toEqual({ freedBytes: 7 })
    expect(await host.clearProxies()).toEqual({ freedBytes: 7 })
    expect(call.mock.calls).toEqual([
      ['media.sourceStatus', { assetVersionIds: ['a'] }], ['media.relinkScan', { assetVersionIds: ['a'], paths: ['/media'] }],
      ['media.proxyStatus', { assetVersionIds: ['a'] }], ['media.proxyClear', { assetVersionIds: ['a'] }], ['media.proxyClear', {}],
    ])
    expect(accepted(call.mock.calls)).toBe(true)
  })
  it('splits a long list of media cards into calls the contract accepts', async () => {
    const { host, call } = fixture()
    call.mockImplementation(async (_method, params) => ({ proxies: params.assetVersionIds }))
    const ids = Array.from({ length: 501 }, (_, index) => `v${index}`)
    expect(await host.proxies(ids)).toEqual(ids)
    expect(call).toHaveBeenCalledTimes(2)
    expect(accepted(call.mock.calls)).toBe(true)
  })
  it('places every version in one canvas step beside the timeline, without overlaps', async () => {
    const { host, call, refreshNodes } = fixture()
    call.mockImplementation(async (_method, params) => created(params))
    // The nodes exist once canvas.apply answered; a lost reread is no reason to add them again
    refreshNodes.mockRejectedValue(new Error('offline'))
    expect(await host.place([{ assetVersionId: 'v1', kind: 'video', title: `${'long '.repeat(20)}.mov` }, { assetVersionId: 'v2', kind: 'audio', title: ' ' }, { assetVersionId: 'v3', kind: 'image', title: 'still.png' }])).toEqual(['node-relink-0', 'node-relink-1', 'node-relink-2'])
    expect(call).toHaveBeenCalledTimes(1)
    expect(accepted(call.mock.calls)).toBe(true)
    const ops = call.mock.calls[0]![1].ops as { x: number; y: number; w: number; h: number; title?: string; content: unknown }[]
    expect(ops.map(op => op.content)).toEqual([{ assetVersionId: 'v1' }, { assetVersionId: 'v2' }, { assetVersionId: 'v3' }])
    expect(ops[1]).not.toHaveProperty('title')
    for (const [index, a] of ops.entries()) for (const b of [timeline, ...ops.slice(0, index)]) {
      expect(a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).toBe(false)
    }
  })
  it('repeats a write whose answer was lost under its first request id, and a refused one under a new id', async () => {
    const { host, call } = fixture()
    const asset = { assetVersionId: 'v1', kind: 'video', durationMs: 10, mime: 'video/mp4' }
    call.mockRejectedValueOnce(new RpcError('unavailable', 'gone')).mockResolvedValue(asset)
    await expect(host.importFile('/a.mov')).rejects.toThrow('gone')
    expect(await host.importFile('/a.mov')).toEqual({ assetVersionId: 'v1', kind: 'video', durationMs: 10 })
    await host.importFile('/a.mov')
    call.mockRejectedValueOnce(new RpcError('invalid_params', 'broken'))
    await expect(host.importFile('/a.mov')).rejects.toThrow('broken')
    await host.importFile('/a.mov')
    const ids = call.mock.calls.map(([, params]) => params.requestId)
    expect(ids[1]).toBe(ids[0])
    expect(new Set(ids).size).toBe(4)
    call.mockResolvedValue({ assetVersionIds: ['a', 'twin'] })
    expect(await host.restore('a', '/a.mov')).toEqual(['a', 'twin'])
    expect(accepted(call.mock.calls)).toBe(true)
  })
  it('does not place the first batch again when a later one fails', async () => {
    const { host, call } = fixture()
    const items = Array.from({ length: 201 }, (_, index) => ({ assetVersionId: `v${index}`, kind: 'video' as const, title: 'x' }))
    call.mockImplementationOnce(async (_method, params) => created(params)).mockRejectedValueOnce(new RpcError('busy', 'later')).mockImplementation(async (_method, params) => created(params))
    await expect(host.place(items)).rejects.toThrow('later')
    expect(await host.place(items)).toHaveLength(201)
    expect(call.mock.calls.map(([, params]) => (params.ops as unknown[]).length)).toEqual([200, 1, 1])
  })
  it('opens the system folder dialog, and says when there is none', async () => {
    const { host, call } = fixture()
    vi.stubGlobal('window', {})
    call.mockResolvedValueOnce({ cancelled: false, unsupported: false, path: '/media' }).mockResolvedValueOnce({ cancelled: true, unsupported: false }).mockResolvedValueOnce({ cancelled: false, unsupported: true })
    expect([await host.pickFolder(), await host.pickFolder(), await host.pickFolder()]).toEqual(['/media', undefined, { unsupported: true }])
  })
  it('follows media.sourceRestored of this project only and keeps one object per timeline', async () => {
    const { host, conn, emit, view, listeners, assertProject } = fixture()
    const restored = vi.fn()
    const stop = host.subscribe(restored)
    emit('media.labelsChanged', { assetVersionIds: ['a'] })
    emit('media.sourceRestored', { assetVersionIds: ['a'] })
    view.space.spaceId = 'other'
    emit('media.sourceRestored', { assetVersionIds: ['b'] })
    expect(restored.mock.calls).toEqual([[['a']]])
    stop()
    expect(listeners.size).toBe(0)
    expect(timelineRelinkHost(conn, 'project', timeline, assertProject, 'en')).toBe(host)
    expect(timelineRelinkHost(conn, 'project', { ...timeline, nodeId: 'second' }, assertProject, 'en')).not.toBe(host)
    await expect(host.status(['a'])).rejects.toThrow('project')
  })
  it('relinks two sources through the draft with one commit and one undo step', async () => {
    const { host, call } = fixture()
    call.mockImplementation(async (method, params) => method === 'asset.import' ? { assetVersionId: `v:${params.path}`, kind: 'video', durationMs: 10_000 } : created(params))
    const commit = vi.fn(async (_doc: TimelineDoc, _revision: number) => 'ok' as const)
    const draft = createTimelineDraft({ node: timeline, nodes: [], commit } as unknown as TimelineEditorHost)
    const choice = (id: string, path: string) => ({ source: { assetVersionId: id, state: 'missing' as const, kind: 'video' as const },
      candidate: { candidateId: path, kind: 'video' as const, durationMs: 10_000, from: { type: 'file' as const, path }, matched: ['name' as const, 'duration' as const], conflicts: [] } })
    const outcome = await applyRelink([choice('gone', '/a.mov'), choice('kept', '/b.mov')], {
      relink: host, session: newRelinkSession(), draft: draft.getSnapshot, locked: () => new Set(), nodes: () => [], cancelled: () => false,
    })
    expect(outcome).toMatchObject({ status: 'done', clips: 4, placed: 2 })
    expect(call.mock.calls.map(([method]) => method)).toEqual(['asset.import', 'asset.import', 'canvas.apply'])
    expect(accepted(call.mock.calls)).toBe(true)
    await draft.getSnapshot().flush()
    expect(commit).toHaveBeenCalledTimes(1)
    expect(draft.getSnapshot().undoDepth).toBe(1)
    draft.getSnapshot().undo()
    expect(draft.getSnapshot().doc).toEqual(RELINK_DOC)
  })
})
