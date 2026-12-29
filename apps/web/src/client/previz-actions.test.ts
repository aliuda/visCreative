import { panelDestination } from '@vis/canvas-ui'
import { EMPTY_PREVIZ, emptyPrevizPanel, type NodeView } from '@vis/protocol'
import { expect, it, vi } from 'vitest'
import { previzCanvasActions } from './previz-actions'
import { RpcError } from './rpc'

const node = (revision: number) => ({ nodeId: 'board', slots: [{ slotId: 'main', slotKey: 'main', revision, content: { type: 'previz', doc: EMPTY_PREVIZ } }] }) as NodeView

it('stops after the second extraction conflict and never retries other errors', async () => {
  for (const code of ['revision_conflict', 'invalid_params']) {
    let reads = 0
    const call = vi.fn(async <T = any>(method: string): Promise<T> => {
      if (method === 'canvas.get') return { nodes: [node(++reads)] } as T
      throw new RpcError(code, 'Extraction failed')
    })
    const action = previzCanvasActions(async <T = any>(method: string) => call(method) as Promise<T>, vi.fn(), () => null)
    await expect(action.onPrevizExtract!('board', 'video')).rejects.toMatchObject({ code })
    expect(reads).toBe(code === 'revision_conflict' ? 2 : 1)
    expect(call.mock.calls.filter(([method]) => method === 'previz.extractBlockout')).toHaveLength(reads)
  }
})

it('reports a job as failed only when it is known to have failed', async () => {
  const board = { nodeId: 'board', slots: [{ slotId: 'main', slotKey: 'main', revision: 1, content: { type: 'previz', doc: { ...EMPTY_PREVIZ, panels: [{ ...emptyPrevizPanel('p1'), image: 'picture' }] } } }] } as unknown as NodeView
  const generate = async (outcome: { status: string } | Error) => {
    const action = previzCanvasActions(async <T = any>(method: string): Promise<T> => {
      if (method === 'canvas.get') return { nodes: [board] } as T
      if (method === 'generation.submit') return { jobId: 'job' } as T
      if (outcome instanceof Error) throw outcome
      return { jobId: 'job', outputs: [], ...outcome } as T
    }, vi.fn(), () => null)
    return action.onPrevizPanel!({ nodeId: 'board', panelId: 'p1', action: 'generate', destination: panelDestination(emptyPrevizPanel('p1'), null), prompt: 'Pier', requestId: 'request' }).then(() => null, error => Boolean(error.jobFailed))
  }
  expect(await generate({ status: 'failed' })).toBe(true)
  expect(await generate({ status: 'unknown' })).toBe(false)
  expect(await generate({ status: 'cancelled' })).toBe(false)
  expect(await generate(new RpcError('unavailable', 'Connection lost'))).toBe(false)
  expect(await generate({ status: 'succeeded' })).toBe(null)
})
