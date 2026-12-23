import type { Locale } from '@vis/ui-kit'
import { describe, expect, it, vi } from 'vitest'
import { pushNotice, type Notice } from './actions'
import { createCanvasHistory, historyKey, type CanvasHistoryOptions } from './canvas-history'
import type { SpaceConnection } from './space'

type Result = { operationId: string; description: string } | { nothing: true }
function setup(locale: Locale = 'en') {
  const pending: { method: string; resolve(result: Result): void; reject(error: unknown): void }[] = []
  const view = { space: { spaceId: 'project' } }
  const call = vi.fn((method: string) => new Promise<Result>((resolve, reject) => { pending.push({ method, resolve, reject }) }))
  let list: Notice[] = []
  let id = 0
  const options: CanvasHistoryOptions & { locale: Locale } = {
    conn: { rpc: { call }, getView: () => view } as unknown as SpaceConnection,
    enabled: true, ignores: () => false, locale, notify: notice => { list = pushNotice(list, { ...notice, id: ++id }) },
  }
  let mounted = true
  const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
  const settle = async (result: Result = { operationId: 'op', description: '移动节点' }) => { await flush(); pending.shift()!.resolve(result); await flush() }
  return { history: createCanvasHistory(() => mounted ? options : null), pending, view, call, options, flush, settle, notices: () => list, unmount: () => { mounted = false } }
}

describe('canvas history', () => {
  it('runs ten quick undos one at a time and leaves one notice without the server description', async () => {
    const { history, call, flush, settle, notices } = setup()
    for (let i = 0; i < 10; i++) history.undo()
    await flush()
    expect(call).toHaveBeenCalledTimes(1)
    for (let i = 0; i < 10; i++) {
      await settle()
      expect(call).toHaveBeenCalledTimes(Math.min(i + 2, 10))
    }
    expect(new Set(call.mock.calls.map(([method]) => method))).toEqual(new Set(['canvas.undo']))
    expect(notices()).toEqual([{ id: 10, kind: 'info', key: 'history', durationMs: 2400, text: 'Undone', action: { label: 'Redo', run: expect.any(Function) } }])
  })

  it('reverses from the notice, in the author language', async () => {
    const { history, call, settle, notices } = setup('zh-CN')
    history.undo()
    await settle()
    expect(notices()[0]).toMatchObject({ text: '已撤销', action: { label: '重做' } })
    notices()[0]!.action!.run()
    await settle()
    expect(call.mock.calls.map(([method]) => method)).toEqual(['canvas.undo', 'canvas.redo'])
    expect(notices()).toEqual([expect.objectContaining({ text: '已重做', action: { label: '撤销', run: expect.any(Function) } })])
  })

  it('says when nothing is left under the same key and without an action', async () => {
    const { history, settle, notices } = setup()
    history.redo()
    await settle()
    history.redo()
    await settle({ nothing: true })
    expect(notices()).toEqual([{ id: 2, kind: 'info', key: 'history', durationMs: 2400, text: 'Nothing to redo' }])
  })

  it('reports a failure and carries on with the next step', async () => {
    const { history, pending, flush, settle, notices } = setup()
    history.undo()
    history.undo()
    await flush()
    pending.shift()!.reject(new Error('offline'))
    await settle()
    expect(notices().map(notice => [notice.kind, notice.text])).toEqual([['error', expect.stringContaining('Undo')], ['info', 'Undone']])
  })

  it('never carries a step or its reverse into another project', async () => {
    const { history, view, call, settle, notices } = setup()
    history.undo()
    await settle()
    const reverse = notices()[0]!.action!.run
    history.undo()
    history.undo()
    await Promise.resolve()
    view.space = { spaceId: 'other' }
    await settle()
    reverse()
    await Promise.resolve()
    expect(call).toHaveBeenCalledTimes(2)
    expect(notices()).toHaveLength(1)
  })

  it('does nothing while disabled or after the host is gone', async () => {
    const { history, call, flush, options, unmount } = setup()
    options.enabled = false
    history.undo()
    options.enabled = true
    unmount()
    history.undo()
    await flush()
    expect(call).not.toHaveBeenCalled()
  })

  it('reads the usual keys and nothing else', () => {
    const key = (key: string, modifiers: Partial<KeyboardEvent> = {}) => historyKey({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...modifiers })
    expect([key('z', { metaKey: true }), key('Z', { ctrlKey: true, shiftKey: true }), key('y', { ctrlKey: true })]).toEqual(['undo', 'redo', 'redo'])
    expect([key('z'), key('y', { metaKey: true }), key('y', { ctrlKey: true, shiftKey: true }), key('z', { metaKey: true, altKey: true })]).toEqual([null, null, null, null])
  })
})
