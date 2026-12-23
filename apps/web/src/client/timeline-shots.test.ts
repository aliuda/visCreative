import { describe, expect, it, vi } from 'vitest'
import { METHODS, type NodeView, type SpaceEvent } from '@vis/protocol'
import type { SpaceConnection } from './space'
import { emptyState } from './store'
import { timelineShotsHost } from './timeline-shots'

const video: NodeView = { nodeId: 'shot', kind: 'video', x: 0, y: 0, w: 1, h: 1, z: 1, layoutRevision: 1, slots: [
  { slotId: 'shot-main', slotKey: 'main', contentType: 'video', revision: 2, content: { type: 'asset', assetVersionId: 'v2', mime: 'video/webm' } },
] }

function fixture() {
  const state = emptyState()
  state.nodes.set(video.nodeId, video)
  const view = { space: { spaceId: 'project' }, ready: true, state }
  const listeners = new Set<(event: SpaceEvent) => void>()
  const call = vi.fn(async (_method: string, _params: Record<string, unknown>): Promise<unknown> => ({}))
  const conn = { getView: () => view, token: 'token', rpc: { call }, onEvent: (listener: (event: SpaceEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) } } as unknown as SpaceConnection
  const assertProject = () => { if (view.space.spaceId !== 'project') throw new Error('The project changed') }
  const emit = (type: string, payload: unknown) => { for (const listener of listeners) listener({ seq: 1, type, payload } as unknown as SpaceEvent) }
  return { conn, view, call, listeners, emit, assertProject, host: timelineShotsHost(conn, 'project', assertProject, 'en') }
}
/** Every request must be one the frozen contract accepts */
const accepted = (method: keyof typeof METHODS, params: unknown) => METHODS[method].params.safeParse(params).success

describe('timeline shots host', () => {
  it('analyzes the pinned version through its node’s main slot, page by page', async () => {
    const { host, call } = fixture()
    const ready = { status: 'ready', operation: 'video.shots', shots: [], labels: [] }
    call.mockResolvedValueOnce({ status: 'pending', operation: 'video.shots', assetVersionId: 'v1', retryAfterMs: 5000, progress: 0.4 }).mockResolvedValue(ready)
    expect(await host.analyze({ nodeId: 'shot', assetVersionId: 'v1' })).toEqual({ status: 'pending', retryAfterMs: 5000 })
    expect(await host.analyze({ nodeId: 'shot', assetVersionId: 'v1' }, 'v1.60')).toBe(ready)
    expect(call.mock.calls).toEqual([
      ['media.analyze', { operation: 'video.shots', nodeId: 'shot', slotId: 'shot-main', assetVersionId: 'v1' }],
      ['media.analyze', { operation: 'video.shots', nodeId: 'shot', slotId: 'shot-main', assetVersionId: 'v1', params: { cursor: 'v1.60' } }],
    ])
    expect(call.mock.calls.every(([, params]) => accepted('media.analyze', params))).toBe(true)
    await expect(host.analyze({ nodeId: 'gone', assetVersionId: 'v1' })).rejects.toThrow()
    expect(call).toHaveBeenCalledTimes(2)
  })
  it('reads and writes labels, each write as its own request', async () => {
    const { host, call } = fixture()
    call.mockImplementation(async method => method === 'media.shotLabels' ? { labels: ['label'] } : { labels: [], deletedLabelIds: ['l'] })
    expect(await host.labels('v1')).toEqual(['label'])
    const ops = [{ op: 'delete' as const, labelId: 'l', expectedRevision: 3 }]
    expect(await host.write('v1', ops)).toEqual({ labels: [], deletedLabelIds: ['l'] })
    await host.write('v1', ops)
    const [read, first, second] = call.mock.calls
    expect(read).toEqual(['media.shotLabels', { assetVersionId: 'v1' }])
    expect(first).toEqual(['media.labelShots', { requestId: expect.any(String), assetVersionId: 'v1', ops }])
    expect(first![1].requestId).not.toBe(second![1].requestId)
    expect(accepted('media.shotLabels', read![1]) && accepted('media.labelShots', first![1])).toBe(true)
  })
  it('searches with the largest page and passes on only hits and truncation', async () => {
    const { host, call } = fixture()
    call.mockResolvedValue({ status: 'ready', hits: [], truncated: true })
    expect(await host.search('gulls')).toEqual({ hits: [], truncated: true })
    await host.search('gulls', ['label'])
    expect(call.mock.calls).toEqual([['media.search', { query: 'gulls', limit: 50 }], ['media.search', { query: 'gulls', kinds: ['label'], limit: 50 }]])
    expect(call.mock.calls.every(([, params]) => accepted('media.search', params))).toBe(true)
  })
  it('follows media.labelsChanged of this project only', () => {
    const { host, emit, view, listeners } = fixture()
    const changed = vi.fn()
    const stop = host.subscribe(changed)
    emit('timeline.snapshotChanged', { assetVersionId: 'v1' })
    emit('media.labelsChanged', { assetVersionId: 'v1' })
    view.space.spaceId = 'other'
    emit('media.labelsChanged', { assetVersionId: 'v2' })
    expect(changed.mock.calls).toEqual([['v1']])
    stop()
    expect(listeners.size).toBe(0)
  })
  it('keeps one object per project and locale, and rejects after the project changes', async () => {
    const { host, conn, view, assertProject, call } = fixture()
    expect(timelineShotsHost(conn, 'project', assertProject, 'en')).toBe(host)
    expect(timelineShotsHost(conn, 'project', assertProject, 'zh-CN')).not.toBe(host)
    expect(timelineShotsHost(conn, 'second', assertProject, 'en')).not.toBe(host)
    view.space.spaceId = 'other'
    await expect(host.labels('v1')).rejects.toThrow('project')
    await expect(host.analyze({ nodeId: 'shot', assetVersionId: 'v1' })).rejects.toThrow('project')
    await expect(host.write('v1', [])).rejects.toThrow('project')
    await expect(host.search('x')).rejects.toThrow('project')
    expect(call).not.toHaveBeenCalled()
  })
})
