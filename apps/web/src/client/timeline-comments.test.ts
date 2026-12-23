import { afterEach, describe, expect, it, vi } from 'vitest'
import { METHODS, type SpaceEvent } from '@vis/protocol'
import type { SpaceConnection } from './space'
import { RpcError } from './rpc'
import { timelineCommentsHost } from './timeline-comments'

function fixture() {
  const view = { space: { spaceId: 'project' }, ready: true }
  const listeners = new Set<(event: SpaceEvent) => void>()
  const call = vi.fn(async (_method: string, _params: Record<string, unknown>): Promise<unknown> => ({ thread: { threadId: 'a' } }))
  const conn = { getView: () => view, rpc: { call }, onEvent: (listener: (event: SpaceEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener) } } as unknown as SpaceConnection
  const assertProject = () => { if (view.space.spaceId !== 'project') throw new Error('The project changed') }
  const emit = (type: string, payload: unknown) => { for (const listener of listeners) listener({ seq: 1, type, payload } as unknown as SpaceEvent) }
  return { conn, view, call, listeners, emit, assertProject, host: timelineCommentsHost(conn, 'project', 'slot', assertProject)! }
}
/** Every request must be one the frozen contract accepts */
const accepted = (method: string, params: unknown) => METHODS[method as keyof typeof METHODS].params.safeParse(params).success

describe('timeline comments host', () => {
  afterEach(() => { vi.useRealTimers() })

  it('reads every page, resolved notes included, and reports the newest revision', async () => {
    const { host, call } = fixture()
    call.mockResolvedValueOnce({ status: 'ready', revision: 4, threads: [{ threadId: 'a' }, { threadId: 'b' }], nextCursor: '10:b' })
      .mockResolvedValueOnce({ status: 'ready', revision: 5, threads: [{ threadId: 'b', revision: 2 }, { threadId: 'c' }] })
    expect(await host.list()).toEqual({ revision: 5, threads: [{ threadId: 'a' }, { threadId: 'b', revision: 2 }, { threadId: 'c' }] })
    expect(call.mock.calls).toEqual([
      ['timeline.comment.list', { slotId: 'slot', includeResolved: true }],
      ['timeline.comment.list', { slotId: 'slot', includeResolved: true, cursor: '10:b' }],
    ])
    expect(call.mock.calls.every(([method, params]) => accepted(method, params))).toBe(true)
  })
  it('stops on a cursor that does not move', async () => {
    const { host, call } = fixture()
    call.mockResolvedValue({ status: 'ready', revision: 1, threads: [], nextCursor: '10:b' })
    await host.list()
    expect(call).toHaveBeenCalledTimes(2)
  })
  it('writes with the revision the author saw', async () => {
    const { host, call } = fixture()
    await host.create({ timeMs: 1200, body: 'Hold' })
    await host.create({ range: { startMs: 0, endMs: 10 }, body: 'Cut' })
    await host.edit('a', 1, 'Hold longer')
    await host.setResolved('a', 2, true)
    expect(await host.delete('a', 3)).toBeUndefined()
    const requestId = expect.any(String)
    expect(call.mock.calls).toEqual([
      ['timeline.comment.create', { requestId, slotId: 'slot', timeMs: 1200, body: 'Hold' }],
      ['timeline.comment.create', { requestId, slotId: 'slot', range: { startMs: 0, endMs: 10 }, body: 'Cut' }],
      ['timeline.comment.edit', { requestId, threadId: 'a', expectedRevision: 1, body: 'Hold longer' }],
      ['timeline.comment.setResolved', { requestId, threadId: 'a', expectedRevision: 2, resolved: true }],
      ['timeline.comment.delete', { requestId, threadId: 'a', expectedRevision: 3 }],
    ])
    expect(call.mock.calls.every(([method, params]) => accepted(method, params))).toBe(true)
    expect(new Set(call.mock.calls.map(([, params]) => params.requestId)).size).toBe(5)
  })
  it('sends a note whose answer was lost under the same request id, and a new one after it arrived', async () => {
    const { host, call } = fixture()
    call.mockRejectedValueOnce(new RpcError('unavailable', 'Disconnected'))
    const input = { timeMs: 1, body: 'Once' }
    await expect(host.create(input)).rejects.toThrow('Disconnected')
    await host.create(input)
    await host.create(input)
    const [lost, again, another] = call.mock.calls.map(([, params]) => params.requestId)
    expect(again).toBe(lost)
    expect(another).not.toBe(lost)
  })
  it('passes a refusal on unchanged', async () => {
    const { host, call } = fixture()
    const refusal = new RpcError('revision_conflict', 'Changed', { reason: 'timeline.comment_changed' })
    call.mockRejectedValue(refusal)
    await expect(host.edit('a', 1, 'x')).rejects.toBe(refusal)
  })
  it('keeps one object per project and slot, and rejects after a project switch', async () => {
    const { conn, view, host, call, assertProject } = fixture()
    expect(timelineCommentsHost(conn, 'project', 'slot', assertProject)).toBe(host)
    expect(timelineCommentsHost(conn, 'project', 'other', assertProject)).not.toBe(host)
    view.space.spaceId = 'elsewhere'
    await expect(host.list()).rejects.toThrow('The project changed')
    expect(call).not.toHaveBeenCalled()
  })
  it('follows this timeline’s notes and revisions, one notice for a burst', () => {
    vi.useFakeTimers()
    const { host, emit, view, listeners } = fixture()
    const changed = vi.fn()
    const stop = host.subscribe(changed)
    emit('timeline.commentsChanged', { slotId: 'other' })
    emit('timeline.proposalChanged', { slotId: 'slot' })
    vi.runAllTimers()
    expect(changed).not.toHaveBeenCalled()
    emit('timeline.commentsChanged', { slotId: 'slot' })
    emit('slot.revised', { slotId: 'slot' })
    vi.runAllTimers()
    expect(changed).toHaveBeenCalledTimes(1)
    view.space.spaceId = 'elsewhere'
    emit('timeline.commentsChanged', { slotId: 'slot' })
    vi.runAllTimers()
    expect(changed).toHaveBeenCalledTimes(1)
    view.space.spaceId = 'project'
    emit('timeline.commentsChanged', { slotId: 'slot' })
    stop()
    vi.runAllTimers()
    expect(changed).toHaveBeenCalledTimes(1)
    expect(listeners.size).toBe(0)
  })
})
