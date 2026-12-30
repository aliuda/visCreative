import { act, createElement, useState, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createNodeStateStore, NodeStateContext, useForgetNodeState, useNodeState, type NodeStateStore } from './node-state'

// The hook reads the card id React Flow provides to node components; tests choose it directly.
const card = vi.hoisted(() => ({ id: 'a' as string | null }))
vi.mock('@xyflow/react', () => ({ useNodeId: () => card.id }))

// react-dom/client in Node: the probes render no host elements, so a bare container is enough.
const saved: Record<string, PropertyDescriptor | undefined> = {}
const roots: Root[] = []
beforeAll(() => {
  const noop = () => {}
  const document = { addEventListener: noop, removeEventListener: noop, activeElement: null } as Record<string, unknown>
  const window = { addEventListener: noop, removeEventListener: noop, document, HTMLIFrameElement: class {} }
  document.defaultView = window
  for (const [key, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
})
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount())
  card.id = 'a'
})
afterAll(() => {
  for (const [key, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})
async function mount(element: ReactNode) {
  const noop = () => {}
  const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: globalThis.document,
    addEventListener: noop, removeEventListener: noop, appendChild: noop, insertBefore: noop, removeChild: noop, textContent: '' }
  const root = createRoot(container as unknown as Element)
  roots.push(root)
  await act(async () => root.render(element))
  return root
}
async function unmount(root: Root) {
  await act(async () => root.unmount())
  roots.splice(roots.indexOf(root), 1)
}

type Probe = { value: string | null; set(value: string | null): void; restored: boolean; forget(prefix: string): void }
function probe(store: NodeStateStore | null) {
  const seen = {} as Probe
  function Draft() {
    const [value, set, restored] = useNodeState<string | null>('draft', null)
    Object.assign(seen, { value, set, restored, forget: useForgetNodeState() })
    return null
  }
  return { seen, element: store ? createElement(NodeStateContext.Provider, { value: store }, createElement(Draft)) : createElement(Draft) }
}

// A card editor with a save in flight, shaped like useTextDraft: the save's outcome is written by the setters it closed over.
type Saving = { draft: string | null; conflicted: boolean; save(): Promise<void> }
function saver(store: NodeStateStore | null, outcome: () => Promise<'ok' | 'conflict'>, plain = false) {
  const seen = {} as Saving
  function Editor() {
    const nodeDraft = useNodeState<string | null>('draft:main', 'typed')
    const nodeConflict = useNodeState('draft:main:conflict', false)
    const plainDraft = useState<string | null>('typed')
    const plainConflict = useState(false)
    const [draft, setDraft] = plain ? plainDraft : nodeDraft
    const [conflicted, setConflicted] = plain ? plainConflict : nodeConflict
    Object.assign(seen, {
      draft, conflicted,
      save: async () => { if (await outcome() === 'conflict') setConflicted(true); else setDraft(null) },
    })
    return null
  }
  return { seen, element: store ? createElement(NodeStateContext.Provider, { value: store }, createElement(Editor)) : createElement(Editor) }
}

describe('What an update would lose (RFC 0065)', () => {
  const draft = { text: 'typed', baseRevision: 1 }
  /** A slot's draft as useTextDraft keeps it, on a card that may be out of view */
  function slot(change: { draft?: object | null; body?: string; saved?: object | null; saving?: boolean; conflict?: boolean }) {
    const store = createNodeStateStore()
    store.ref('a\ndraft:main:latest', () => ({ revision: 1, body: change.body ?? 'stored' }))
    store.ref('a\ndraft:main:saved', () => change.saved ?? null)
    if (change.draft !== null) store.set('a\ndraft:main', change.draft ?? draft)
    if (change.saving) store.set('a\ndraft:main:saving', true)
    if (change.conflict) store.set('a\ndraft:main:conflict', true)
    return store.unsaved()
  }
  it.each<[string, Parameters<typeof slot>[0], boolean]>([
    ['a draft whose save failed', {}, true], ['text emptied on purpose', { draft: { text: '', baseRevision: 1 } }, true], ['a save on its way', { saving: true }, true], ['a conflict', { conflict: true }, true],
    ['typing that went on after a save', { saved: { ...draft } }, true],
    ['an editor that was only opened', { draft: { text: 'stored', baseRevision: 1 } }, false], ['a draft the daemon acknowledged', { saved: draft }, false], ['no draft', { draft: null }, false], ['a draft that is stored by now', { body: 'typed' }, false],
  ])('%s: %s', (_name, change, expected) => { expect(slot(change)).toBe(expected) })

  it('covers the prompt slot, prompts of panels and titles, and nothing else', () => {
    for (const [key, value, expected] of [['a\ndraft:prompt', draft, true], ['a\npanel:prompt', 'typed', true], ['a\npanel:prompt', ' ', false], ['a\ntitle', 'Name', true], ['a\npanel:choice', { model: 'x' }, false]] as const) {
      const store = createNodeStateStore()
      store.set(key, value)
      expect([key, store.unsaved()]).toEqual([key, expected])
    }
  })
})

describe('Card state across viewport culling', () => {
  it('brings a draft back, unfocused, when its card mounts again', async () => {
    const store = createNodeStateStore()
    const first = probe(store)
    const root = await mount(first.element)
    expect(first.seen).toMatchObject({ value: null, restored: false })
    await act(async () => first.seen.set('typed'))
    await unmount(root)

    const again = probe(store)
    await mount(again.element)
    expect(again.seen).toMatchObject({ value: 'typed', restored: true })
    // Typing on makes it the author's current edit again.
    await act(async () => again.seen.set('typed more'))
    expect(again.seen).toMatchObject({ value: 'typed more', restored: false })
  })

  it('keeps the outcome of a save that settles while its card is off screen', async () => {
    const store = createNodeStateStore()
    let answer!: (result: 'ok' | 'conflict') => void
    const first = saver(store, () => new Promise(resolve => { answer = resolve }))
    const root = await mount(first.element)
    const saving = first.seen.save()
    await unmount(root)
    await act(async () => { answer('conflict'); await saving })

    const again = saver(store, async () => 'ok')
    await mount(again.element)
    expect(again.seen).toMatchObject({ draft: 'typed', conflicted: true })
  })

  it('loses a conflict that settles off screen with plain card state (counterexample)', async () => {
    let answer!: (result: 'ok' | 'conflict') => void
    const first = saver(null, () => new Promise(resolve => { answer = resolve }), true)
    const root = await mount(first.element)
    const saving = first.seen.save()
    await unmount(root)
    await act(async () => { answer('conflict'); await saving })
    const again = saver(null, async () => 'ok', true)
    await mount(again.element)
    expect(again.seen.conflicted).toBe(false)
  })

  it('forgets a draft that was saved or discarded, or whose editor the author closed', async () => {
    const store = createNodeStateStore()
    const first = probe(store)
    await mount(first.element)
    await act(async () => first.seen.set('typed'))
    await act(async () => first.seen.set(null))
    expect(store.size).toBe(0)

    await act(async () => first.seen.set('again'))
    expect(store.size).toBe(1)
    // Forgetting by prefix also reaches a mounted editor.
    await act(async () => first.seen.forget('dr'))
    expect(store.size).toBe(0)
    expect(first.seen.value).toBeNull()
  })

  it('keeps cards apart and forgets the cards that were deleted', async () => {
    const store = createNodeStateStore()
    const a = probe(store)
    const root = await mount(a.element)
    await act(async () => a.seen.set('for a'))
    await unmount(root)
    card.id = 'b'
    const b = probe(store)
    await mount(b.element)
    expect(b.seen).toMatchObject({ value: null, restored: false })
    await act(async () => b.seen.set('for b'))
    store.ref('a\nrequest', () => 'request-a')

    store.prune(new Set(['b']))
    expect(store.size).toBe(1)
    expect(store.ref('a\nrequest', () => 'fresh').current).toBe('fresh')
    expect(b.seen.value).toBe('for b')
  })

  it('drops what a deleted card’s save writes when it settles, so the card is clean if undo brings it back', async () => {
    const store = createNodeStateStore()
    let answer!: (result: 'ok' | 'conflict') => void
    const first = saver(store, () => new Promise(resolve => { answer = resolve }))
    const root = await mount(first.element)
    const saving = first.seen.save()
    await unmount(root)
    store.prune(new Set())
    await act(async () => { answer('conflict'); await saving })
    expect(store.size).toBe(0)

    const again = saver(store, async () => 'ok')
    await mount(again.element)
    expect(again.seen).toMatchObject({ draft: 'typed', conflicted: false })
  })

  it('keeps an edit made after undo when handles of the card’s deleted life write or forget late', async () => {
    const store = createNodeStateStore()
    const deleted = probe(store)
    const root = await mount(deleted.element)
    await act(async () => deleted.seen.set('before delete'))
    await unmount(root)
    store.prune(new Set())

    // Undo brings the card back under the same id, and the author edits it.
    const back = probe(store)
    await mount(back.element)
    expect(back.seen.value).toBeNull()
    await act(async () => back.seen.set('after undo'))
    await act(async () => {
      deleted.seen.set('late')
      deleted.seen.forget('draft')
    })
    expect(back.seen.value).toBe('after undo')
    await act(async () => back.seen.set('edited again'))
    expect(back.seen.value).toBe('edited again')
  })

  it('loses the draft without a canvas store (counterexample: plain state on an unmounted card)', async () => {
    const first = probe(null)
    const root = await mount(first.element)
    await act(async () => first.seen.set('typed'))
    await unmount(root)
    const again = probe(null)
    await mount(again.element)
    expect(again.seen).toMatchObject({ value: null, restored: false })
  })
})
