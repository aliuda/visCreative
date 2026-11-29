import type { ReactElement } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ScriptCell } from './ScriptCell'
import { DurationCell } from './ScriptShotsTab'

const hooks = vi.hoisted(() => ({ values: [] as any[], index: 0 }))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState(initial: unknown) {
    const index = hooks.index++
    if (!(index in hooks.values)) hooks.values[index] = initial
    return [hooks.values[index], (value: any) => { hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value }]
  },
  useRef(initial: unknown) {
    const index = hooks.index++
    return hooks.values[index] ??= { current: initial }
  },
  useLayoutEffect() {},
  useEffect() {},
}))
beforeEach(() => { hooks.values = []; hooks.index = 0 })

function cell(onSave: (text: string, rev: number) => Promise<void>, writer?: string) {
  // Tells the host the author resolved this cell's conflict, so its toast can go (RFC 0053).
  const onResolved = vi.fn()
  let value = 'Original'
  let rev = 2
  const children = () => {
    hooks.index = 0
    return (ScriptCell({ value, rev, assets: [], label: 'Description', disabled: false, writer, onSave, onResolved }) as ReactElement<any>).props.children as (ReactElement<any> | null)[]
  }
  // The conflict notice (RFC 0053) renders before the editor or value button.
  const render = () => children()[1]!
  const notice = () => children()[0]
  render().props.onClick()
  render().props.onChange('My draft')
  return { render, notice, onResolved, current(text: string, revision: number) { value = text; rev = revision } }
}

it('keeps a failed draft and its starting revision available for retry', async () => {
  const onSave = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue(undefined)
  const editor = cell(onSave)
  editor.current('Agent edit', 3)
  editor.render().props.onCommit()
  await vi.waitFor(() => {
    expect(editor.render().props.value).toBe('My draft')
    expect(editor.render().props.disabled).toBe(false)
  })
  expect(onSave).toHaveBeenCalledWith('My draft', 2)
  editor.render().props.onCommit()
  await vi.waitFor(() => expect(editor.render().props.className).toBe('vis-script-cell-value'))
  expect(onSave).toHaveBeenCalledTimes(2)
})

it('keeps the draft after a row conflict, shows the current value and overwrites only when the author asks (RFC 0053)', async () => {
  const onSave = vi.fn().mockRejectedValueOnce({ code: 'revision_conflict' }).mockResolvedValue(undefined)
  const editor = cell(onSave)
  editor.current('Agent edit', 3)
  editor.render().props.onCommit()
  await vi.waitFor(() => expect(editor.notice()).not.toBeNull())
  expect(editor.render().props.value).toBe('My draft')
  expect(editor.notice()!.props.latest).toBe('Agent edit')
  // Enter or blur must not silently retry; only the notice decides.
  editor.render().props.onCommit()
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(editor.onResolved).not.toHaveBeenCalled()
  editor.notice()!.props.onKeepMine()
  expect(editor.onResolved).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(editor.render().props.className).toBe('vis-script-cell-value'))
  expect(onSave).toHaveBeenLastCalledWith('My draft', 3)
  expect(editor.notice()).toBeNull()
})

it('discards the draft after a conflict only through the notice and starts the next edit at the new revision', async () => {
  const onSave = vi.fn().mockRejectedValueOnce({ code: 'revision_conflict' }).mockResolvedValue(undefined)
  const editor = cell(onSave)
  editor.current('Agent edit', 3)
  editor.render().props.onCommit()
  await vi.waitFor(() => expect(editor.notice()).not.toBeNull())
  expect(editor.render().props.value).toBe('My draft')
  expect(editor.onResolved).not.toHaveBeenCalled()
  editor.notice()!.props.onDiscard()
  expect(editor.onResolved).toHaveBeenCalledTimes(1)
  expect(editor.render().props.className).toBe('vis-script-cell-value')
  expect(editor.render().props.children.props.children.props.text).toBe('Agent edit')
  editor.render().props.onClick()
  editor.render().props.onCommit()
  await vi.waitFor(() => expect(onSave).toHaveBeenLastCalledWith('Agent edit', 3))
})

it('names the other writer, ignores Escape and waits for the newer row before overwriting during a conflict (RFC 0053)', async () => {
  const onSave = vi.fn().mockRejectedValueOnce({ code: 'revision_conflict' }).mockResolvedValue(undefined)
  const editor = cell(onSave, 'Bob')
  editor.render().props.onCommit()
  await vi.waitFor(() => expect(editor.notice()).not.toBeNull())
  expect(editor.notice()!.props.writer).toBe('Bob')
  editor.render().props.onCancel()
  expect(editor.render().props.value).toBe('My draft')
  expect(editor.notice()).not.toBeNull()
  // The newer row has not arrived yet: overwriting would repeat the same stale revision.
  editor.notice()!.props.onKeepMine()
  expect(onSave).toHaveBeenCalledTimes(1)
  // Neither Escape nor the overwrite that had to wait resolved anything, so the toast stays.
  expect(editor.onResolved).not.toHaveBeenCalled()
  editor.current('Bob edit', 3)
  editor.notice()!.props.onKeepMine()
  await vi.waitFor(() => expect(onSave).toHaveBeenLastCalledWith('My draft', 3))
  expect(editor.onResolved).toHaveBeenCalledTimes(1)
})

function duration(onSave: (value: number | null, rev: number) => Promise<void>) {
  const onResolved = vi.fn()
  let value: number | null = 4
  let rev = 2
  const parts = () => {
    hooks.index = 0
    return (DurationCell({ value, rev, label: 'Duration', disabled: false, writer: 'Bob', onSave, onResolved }) as ReactElement<any>).props.children as (ReactElement<any> | null)[]
  }
  const input = () => parts()[1]!
  input().props.ref.current = { checkValidity: () => true }
  input().props.onFocus()
  input().props.onChange({ target: { value: '7' } })
  return { input, notice: () => parts()[0], onResolved, current(next: number, revision: number) { value = next; rev = revision } }
}

it('keeps a typed duration after a row conflict instead of resetting it (RFC 0053)', async () => {
  const onSave = vi.fn().mockRejectedValueOnce({ code: 'revision_conflict' }).mockResolvedValue(undefined)
  const cell = duration(onSave)
  cell.current(5, 3)
  cell.input().props.onBlur()
  await vi.waitFor(() => expect(cell.notice()).not.toBeNull())
  expect(onSave).toHaveBeenCalledWith(7, 2)
  expect(cell.input().props.value).toBe('7')
  expect(cell.notice()!.props).toMatchObject({ writer: 'Bob', latest: '5' })
  const blur = vi.fn()
  cell.input().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {}, currentTarget: { blur } })
  expect(cell.input().props.value).toBe('7')
  cell.input().props.onBlur()
  expect(onSave).toHaveBeenCalledTimes(1)
  expect(cell.onResolved).not.toHaveBeenCalled()
  cell.notice()!.props.onKeepMine()
  expect(cell.onResolved).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(onSave).toHaveBeenLastCalledWith(7, 3))
  await vi.waitFor(() => expect(cell.notice()).toBeNull())
})

it('discards a conflicted duration only through the notice', async () => {
  const onSave = vi.fn().mockRejectedValueOnce({ code: 'revision_conflict' })
  const cell = duration(onSave)
  cell.current(5, 3)
  cell.input().props.onBlur()
  await vi.waitFor(() => expect(cell.notice()).not.toBeNull())
  cell.notice()!.props.onDiscard()
  expect(cell.onResolved).toHaveBeenCalledTimes(1)
  expect(cell.notice()).toBeNull()
  expect(cell.input().props.value).toBe('5')
  expect(onSave).toHaveBeenCalledTimes(1)
})
