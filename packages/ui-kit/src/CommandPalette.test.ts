import { isValidElement, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { commandMessages } from './command-messages'
import { paletteGroups, paletteKey, PaletteList, RETURN_FOCUS_LIMIT_MS, returnFocus } from './CommandPalette'
import { formatShortcut, type Command } from './commands'
import { messagesFor } from './i18n'

const press = (key: string, init: Partial<KeyboardEvent> = {}) => paletteKey({ key, isComposing: false, keyCode: 0, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...init })
const copy = messagesFor(commandMessages, 'en')
const commands: Command[] = [
  { id: 'split', scope: 'timeline', label: 'Split', keywords: '分割', shortcut: 'Mod S', run() {} },
  { id: 'delete', scope: 'timeline', label: 'Delete', keywords: '删除', run() {} },
  { id: 'settings', scope: 'global', label: 'Settings', keywords: '设置', run() {} },
  { id: 'library', scope: 'global', label: 'Library', keywords: '资产库', run() {} },
]
const available = new Set(['split', 'settings', 'library'])
const groupsFor = (query: string, recent: string[] = []) => paletteGroups(commands, { query, recent, available, scope: 'timeline', copy })
const shape = (groups: ReturnType<typeof groupsFor>) => groups.map(group => [group.label, group.commands.map(command => command.id)])

type Props = Record<string, unknown> & { children?: ReactNode }
/** Every element of a hook-free view, flattened */
function elements(node: ReactNode): Props[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<Props>(node)) return []
  return [node.props, ...elements(node.props.children)]
}

describe('command palette', () => {
  it('moves, runs and closes, and leaves other keys to the field', () => {
    expect(press('ArrowDown')).toEqual({ move: 1 })
    expect(press('ArrowUp')).toEqual({ move: -1 })
    expect(press('Enter')).toBe('run')
    expect(press('Escape')).toBe('close')
    expect(press('Tab', { shiftKey: true })).toBe('trap')
    expect(press('a')).toBeNull()
    expect(press('ArrowUp', { shiftKey: true })).toBeNull()
  })
  it('does nothing with the keys of an input method', () => {
    for (const key of ['Enter', 'Escape', 'ArrowDown', 'Tab']) {
      expect(press(key, { isComposing: true })).toBeNull()
      expect(press(key, { keyCode: 229 })).toBeNull()
    }
  })
  it('groups the full list and leaves out what cannot run, but a search still finds it', () => {
    expect(shape(groupsFor(''))).toEqual([['Timeline', ['split']], ['Global', ['settings', 'library']]])
    expect(shape(groupsFor('', ['library']))).toEqual([['Timeline', ['split']], ['Recent', ['library']], ['Global', ['settings']]])
    expect(shape(groupsFor('删除'))).toEqual([[null, ['delete']]])
    expect(groupsFor('nothing here')).toEqual([])
  })
  it('marks one active option and the ones that cannot run', () => {
    const onChoose = vi.fn()
    const view = elements(PaletteList({ id: 'p', groups: groupsFor('t'), active: commands[0], available, copy, onPoint() {}, onChoose }))
    expect(view.find(props => props.role === 'listbox')!.id).toBe('p-list')
    const options = view.filter(props => props.role === 'option')
    expect(options.filter(props => props['aria-selected']).map(props => props.id)).toEqual(['p-split'])
    expect(options.filter(props => props['aria-disabled']).map(props => [props.id, props.title])).toEqual([['p-delete', 'Not available now']])
    expect(view.some(props => props.children === formatShortcut('Mod S'))).toBe(true)
    ;(options[0]!.onClick as () => void)()
    expect(onChoose).toHaveBeenCalledWith(commands[0])
  })
  it('says in both languages that nothing matches', () => {
    for (const [locale, text] of [['en', 'No matching commands'], ['zh-CN', '没有匹配的命令']] as const) {
      const view = elements(PaletteList({ id: 'p', groups: [], active: undefined, available, copy: messagesFor(commandMessages, locale), onPoint() {}, onChoose() {} }))
      expect(view.find(props => props.role === 'status')!.children).toBe(text)
    }
  })
})

describe('giving the focus back to a field that is still saving', () => {
  const body = {}
  let observers: { notify(): void; connected: boolean }[]
  let listeners: Map<string, (event: unknown) => void>
  let page: { body: object; activeElement: object; createRange(): object; createTreeWalker(): object }
  beforeEach(() => {
    vi.useFakeTimers()
    observers = []
    listeners = new Map()
    const range = { selectNodeContents() {}, collapse() {}, setStart() {}, setEnd() {} }
    page = { body, activeElement: body, createRange: () => range, createTreeWalker: () => ({ nextNode: () => null }) }
    vi.stubGlobal('document', page)
    vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 })
    vi.stubGlobal('getSelection', () => null)
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      removeEventListener: (type: string, listener: (event: unknown) => void) => { if (listeners.get(type) === listener) listeners.delete(type) },
    })
    vi.stubGlobal('MutationObserver', class {
      connected = false
      constructor(private readonly callback: () => void) { observers.push(this) }
      observe() { this.connected = true }
      disconnect() { this.connected = false }
      notify() { if (this.connected) this.callback() }
    })
  })
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  /** A read-only field the palette has just tried to focus, and what its save and the author can do next */
  const wait = () => {
    const inside = {}
    const field = { isContentEditable: false, isConnected: true, focus: vi.fn(), contains: (node: unknown) => node === field || node === inside }
    const onStop = vi.fn()
    const stop = returnFocus(field as unknown as HTMLElement, { start: 1, end: 1 }, onStop)!
    field.focus.mockClear()
    const saved = () => { field.isContentEditable = true; observers[0]!.notify() }
    const expectStopped = () => {
      expect(onStop).toHaveBeenCalledTimes(1)
      expect(observers[0]!.connected).toBe(false)
      expect([...listeners.keys()]).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    }
    return { field, inside, onStop, stop, saved, expectStopped }
  }

  it('focuses the field once its save returns, then stops waiting', () => {
    const { field, inside, onStop, saved, expectStopped } = wait()
    listeners.get('focusin')!({ target: inside })
    expect(onStop).not.toHaveBeenCalled()
    saved()
    expect(field.focus).toHaveBeenCalledTimes(1)
    expectStopped()
  })
  it('gives up when the focus goes elsewhere, even if it is back on the page before the save returns', () => {
    const { field, saved, expectStopped } = wait()
    listeners.get('focusin')!({ target: {} })
    expectStopped()
    expect(page.activeElement).toBe(body)
    saved()
    expect(field.focus).not.toHaveBeenCalled()
  })
  it('gives up on a press, and when its host stops it', () => {
    const pressed = wait()
    listeners.get('pointerdown')!({})
    pressed.expectStopped()
    observers = []
    const stopped = wait()
    stopped.stop()
    stopped.expectStopped()
  })
  it('lets go of a field that was removed during its save', () => {
    const { field, onStop, saved, expectStopped } = wait()
    field.isConnected = false
    vi.advanceTimersByTime(RETURN_FOCUS_LIMIT_MS - 1)
    expect(onStop).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expectStopped()
    saved()
    expect(field.focus).not.toHaveBeenCalled()
  })
  it('does not focus a removed field that becomes editable', () => {
    const { field, saved, expectStopped } = wait()
    field.isConnected = false
    saved()
    expectStopped()
    expect(field.focus).not.toHaveBeenCalled()
  })
})
