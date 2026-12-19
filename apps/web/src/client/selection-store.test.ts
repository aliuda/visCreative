import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MentionNode } from '@vis/workbench-ui'
import { createSelectionStore, SelectedMentions, useSelection, withSelection, type SelectionStore } from './selection-store'

const mention = (nodeId: string): MentionNode => ({ nodeId, label: nodeId, detail: '', selected: false })

describe('Selection store', () => {
  it('notifies only when the selection really changes and forgets unsubscribed listeners', () => {
    const store = createSelectionStore()
    const listener = vi.fn()
    const stop = store.subscribe(listener)
    store.set([])
    store.set(['a', 'b'])
    const first = store.get()
    store.set(['a', 'b'])
    expect(store.get()).toBe(first)
    expect(listener).toHaveBeenCalledTimes(1)
    store.set(['b', 'a'])
    expect(listener).toHaveBeenCalledTimes(2)
    stop()
    store.set([])
    expect(listener).toHaveBeenCalledTimes(2)
    expect(store.get()).toEqual([])
  })

  it('marks selected mentions and moves them first while keeping canvas order in each group', () => {
    const nodes = ['a', 'b', 'c', 'd'].map(mention)
    expect(withSelection(nodes, [])).toBe(nodes)
    const result = withSelection(nodes, ['d', 'b'])
    expect(result.map(node => [node.nodeId, node.selected])).toEqual([['b', true], ['d', true], ['a', false], ['c', false]])
    expect(nodes.every(node => !node.selected)).toBe(true)
    expect(result[2]).toBe(nodes[0])
  })
})

// react-dom/client in Node: nothing here renders host elements, so a container with event hooks is enough.
const saved: Record<string, PropertyDescriptor | undefined> = {}
const roots: Root[] = []
const hooks = () => ({ addEventListener() {}, removeEventListener() {} })
describe('Selection renders', () => {
  beforeAll(() => {
    const document = { ...hooks(), createElement: () => ({}), createTextNode: () => ({ nodeType: 3 }) } as Record<string, unknown>
    const window = { ...hooks(), document, HTMLIFrameElement: class {} } as Record<string, unknown>
    document.defaultView = window
    for (const [key, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
      saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    }
  })
  afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()) })
  afterAll(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  })
  async function mount(element: ReactNode) {
    const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: globalThis.document, ...hooks(), appendChild() {}, insertBefore() {}, removeChild() {}, textContent: '' }
    const root = createRoot(container as unknown as Element)
    roots.push(root)
    await act(async () => root.render(element))
  }

  it('renders only the @ list on a canvas click, not the workspace around it', async () => {
    const store = createSelectionStore()
    const nodes = ['a', 'b', 'c'].map(mention)
    const renders = { app: 0, panel: 0 }
    const lists: string[][] = []
    function Panel({ mentions }: { mentions: MentionNode[] }) { renders.panel++; lists.push(mentions.filter(node => node.selected).map(node => node.nodeId)); return null }
    function App({ store: selection }: { store: SelectionStore }) {
      renders.app++
      return createElement(SelectedMentions, { store: selection, nodes, children: mentions => createElement(Panel, { mentions }) })
    }
    await mount(createElement(App, { store }))
    for (const ids of [['b'], ['b'], ['c', 'a'], []]) await act(async () => store.set(ids))
    expect(renders.app).toBe(1)
    expect(lists).toEqual([[], ['b'], ['a', 'c'], []])
  })

  it('reads the selection only while enabled, so local projects never render for comments', async () => {
    const store = createSelectionStore()
    const seen: (readonly string[])[] = []
    function Comments({ enabled }: { enabled: boolean }) { seen.push(useSelection(store, enabled)); return null }
    await mount(createElement(Comments, { enabled: false }))
    await act(async () => store.set(['a']))
    expect(seen).toEqual([[]])
    await act(async () => roots[0]!.render(createElement(Comments, { enabled: true })))
    await act(async () => store.set(['b']))
    expect(seen.slice(1)).toEqual([['a'], ['b']])
  })
})
