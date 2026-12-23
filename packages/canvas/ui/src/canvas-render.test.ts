import { act, createElement, Fragment, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ReactFlowProvider, useReactFlow, useStore, useStoreApi, type NodeChange } from '@xyflow/react'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { NodeView } from '@vis/protocol'
import { createSnapshotStore, shallowEqual, usePublishedStore, useStoreSelector, type SnapshotStore } from './render-state'
import { CanvasDetailProvider, useCanvasDetail, useTextSummary, useZoomTrackers, zoomSelector } from './canvas-detail'
import { keptNodeChanges, pointerAt, sameCanvasNode, selectCanvasNode } from './CanvasView'
import { createFrameScheduler } from './gesture'
import type { VisNode } from './flow-nodes'

// react-dom/client in Node: components here render no host elements, so a container with event hooks is enough.
type Registry = Map<string, Set<EventListener>>
function listeners(registry: Registry) {
  return {
    addEventListener: (type: string, listener: EventListener) => { registry.set(type, (registry.get(type) ?? new Set()).add(listener)) },
    removeEventListener: (type: string, listener: EventListener) => { registry.get(type)?.delete(listener) },
    dispatch: (type: string) => { for (const listener of [...registry.get(type) ?? []]) listener({ type } as Event) },
    count: () => [...registry.values()].reduce((total, set) => total + set.size, 0),
  }
}
const saved: Record<string, PropertyDescriptor | undefined> = {}
const roots: Root[] = []
beforeAll(() => {
  const document = { ...listeners(new Map()), hidden: false, activeElement: null, createElement: () => ({}), createTextNode: () => ({ nodeType: 3 }) } as Record<string, unknown>
  const window = { ...listeners(new Map()), document, HTMLIFrameElement: class {} } as Record<string, unknown>
  document.defaultView = window
  for (const [key, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
})
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount())
})
afterAll(() => {
  for (const [key, descriptor] of Object.entries(saved)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete (globalThis as Record<string, unknown>)[key]
  }
})
async function mount(element: ReactNode) {
  const document = globalThis.document as unknown as Record<string, unknown>
  const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: document,
    ...listeners(new Map()), appendChild() {}, insertBefore() {}, removeChild() {}, textContent: '' }
  const root = createRoot(container as unknown as Element)
  roots.push(root)
  await act(async () => root.render(element))
  return root
}

describe('Canvas store subscriptions', () => {
  type State = { selectedId: string | null; pickingId: string | null; tick: number }
  function Node({ store, id, renders, select }: { store: SnapshotStore<State>; id: string; renders: Map<string, number>; select?: (state: State) => unknown }) {
    renders.set(id, (renders.get(id) ?? 0) + 1)
    useStoreSelector(store, select ?? ((state: State) => ({ selected: state.selectedId === id, picking: state.pickingId === id })))
    return null
  }
  const ids = Array.from({ length: 60 }, (_, index) => `node-${index}`)
  const delta = (before: Map<string, number>, after: Map<string, number>) => ids.filter(id => after.get(id) !== before.get(id))

  it('re-renders only nodes whose selected slice changed on selection, picking and unrelated updates', async () => {
    const store = createSnapshotStore<State>({ selectedId: null, pickingId: null, tick: 0 })
    const renders = new Map<string, number>()
    await mount(createElement(Fragment, null, ids.map(id => createElement(Node, { key: id, store, id, renders }))))
    let before = new Map(renders)
    await act(async () => store.set({ ...store.get(), selectedId: 'node-3' }))
    expect(delta(before, renders)).toEqual(['node-3'])
    before = new Map(renders)
    await act(async () => store.set({ ...store.get(), selectedId: 'node-7' }))
    expect(delta(before, renders)).toEqual(['node-3', 'node-7'])
    before = new Map(renders)
    await act(async () => store.set({ ...store.get(), pickingId: 'node-11' }))
    expect(delta(before, renders)).toEqual(['node-11'])
    before = new Map(renders)
    // A new snapshot that changes no node's slice (a drag frame, a decoration elsewhere) renders nothing.
    await act(async () => store.set({ ...store.get(), tick: 1 }))
    expect(delta(before, renders)).toEqual([])
  })

  it('counterexample: without slice equality every subscriber re-renders on any snapshot', async () => {
    const store = createSnapshotStore<State>({ selectedId: null, pickingId: null, tick: 0 })
    const renders = new Map<string, number>()
    const fresh = (state: State) => ({ tick: state.tick > -1 ? {} : null })
    await mount(createElement(Fragment, null, ids.map(id => createElement(Node, { key: id, store, id, renders, select: fresh }))))
    const before = new Map(renders)
    await act(async () => store.set({ ...store.get(), selectedId: 'node-3' }))
    expect(delta(before, renders)).toHaveLength(ids.length)
  })

  it('selects the same per-node snapshot as the node gate, so only touched nodes change', () => {
    const view = (nodeId: string, kind: NodeView['kind'] = 'text'): NodeView => ({ nodeId, kind, x: 0, y: 0, w: 100, h: 100, z: 0, layoutRevision: 0, slots: [] })
    const nodes = [view('a'), view('b', 'image'), view('c', 'frame')]
    const base = {
      suspended: false, nodeViews: new Map(nodes.map(node => [node.nodeId, node])), titleNumbers: new Map([['a', 1], ['b', 1]]),
      decorations: new Map(), frameRunning: new Map(), editingFrameId: null, selectedPanel: null, selectedId: null, pickingId: null,
      extendingId: null, nodes, allNodes: nodes, actions: {}, scriptSessions: undefined, currentScriptSessionId: undefined, generationOperations: undefined,
    } as unknown as Parameters<typeof selectCanvasNode>[0]
    const slice = (state: typeof base, id: string) => selectCanvasNode(state, undefined, id)
    const select = { ...base, selectedId: 'b' }
    expect(shallowEqual(slice(base, 'a'), slice(select, 'a'))).toBe(true)
    expect(shallowEqual(slice(base, 'c'), slice(select, 'c'))).toBe(true)
    expect(shallowEqual(slice(base, 'b'), slice(select, 'b'))).toBe(false)
    const decorated = { ...base, decorations: new Map([['a', { running: 1, problems: [] }]]) }
    expect(shallowEqual(slice(base, 'a'), slice(decorated, 'a'))).toBe(false)
    expect(shallowEqual(slice(base, 'b'), slice(decorated, 'b'))).toBe(true)
  })

  it('publishes after commit and leaves no subscribers behind on unmount', async () => {
    let published: SnapshotStore<number> | undefined
    const seen: number[] = []
    function Reader({ store }: { store: SnapshotStore<number> }) {
      seen.push(useStoreSelector(store, value => value, Object.is))
      return null
    }
    function Publisher({ value }: { value: number }) {
      published = usePublishedStore(value)
      return createElement(Reader, { store: published })
    }
    const root = await mount(createElement(Publisher, { value: 1 }))
    expect(published!.size()).toBe(1)
    await act(async () => root.render(createElement(Publisher, { value: 2 })))
    expect(published!.get()).toBe(2)
    expect(seen.at(-1)).toBe(2)
    await act(async () => root.unmount())
    roots.splice(roots.indexOf(root), 1)
    expect(published!.size()).toBe(0)
  })
})

describe('Zoom subscriptions', () => {
  async function zoomProbes() {
    const renders = { root: 0, frame: 0, card: 0, hud: 0 }
    let api: ReturnType<typeof useStoreApi> | undefined
    // The hooks CanvasView, FrameHeader and TextDisplay read; their children stay the same elements, as memoized cards do.
    function Root({ children }: { children?: ReactNode }) { renders.root++; api = useStoreApi(); return createElement(CanvasDetailProvider, { detail: useCanvasDetail() }, children) }
    function Frame() { renders.frame++; useZoomTrackers(); return null }
    function Card() { renders.card++; useTextSummary(); return null }
    function Hud() { renders.hud++; useStore(zoomSelector); return null }
    await mount(createElement(ReactFlowProvider, null, createElement(Root, null, createElement(Frame), createElement(Card)), createElement(Hud)))
    const zoom = (value: number) => act(async () => api!.setState({ transform: [0, 0, value] }))
    return { renders, zoom }
  }

  it('zoom ticks re-render the HUD only; the canvas root re-renders once per detail crossing', async () => {
    const { renders, zoom } = await zoomProbes()
    const start = { ...renders }
    for (const value of [1.1, 1.05, 0.9, 0.8, 0.7, 0.6, 0.5, 0.45]) await zoom(value)
    // Crossing 0.70 switches the text cards to their summary.
    expect(renders.root - start.root).toBe(1)
    expect(renders.card - start.card).toBe(1)
    expect(renders.frame - start.frame).toBe(0)
    expect(renders.hud - start.hud).toBe(8)
    // Crossing 0.40 hides the word bar through a class on the canvas, which no card reads.
    await zoom(0.39)
    expect(renders.root - start.root).toBe(2)
    for (const value of [0.38, 0.37, 0.36, 0.3, 0.25]) await zoom(value)
    expect(renders.root - start.root).toBe(2)
    expect(renders.card - start.card).toBe(1)
    // Frame headers scale through --vis-zoom, so no zoom level renders them.
    expect(renders.frame - start.frame).toBe(0)
  })

  it('renders nothing while the zoom moves between 0.70 and 0.73', async () => {
    const { renders, zoom } = await zoomProbes()
    await zoom(0.69)
    const start = { ...renders }
    for (const value of [0.7, 0.72, 0.701, 0.729, 0.71]) await zoom(value)
    expect([renders.root - start.root, renders.card - start.card]).toEqual([0, 0])
    await zoom(0.73)
    expect([renders.root - start.root, renders.card - start.card]).toEqual([1, 1])
  })

  it('counterexample: subscribing to the raw zoom re-renders on every tick', async () => {
    const { renders, zoom } = await zoomProbes()
    const start = renders.hud
    for (const value of [1.1, 1.05, 0.9, 0.8]) await zoom(value)
    expect(renders.hud - start).toBe(4)
  })
})

describe('Lazy pointer position', () => {
  it('converts the stored pointer exactly as screenToFlowPosition did at the pointer move, even after a later pan', async () => {
    let flow: ReturnType<typeof useReactFlow> | undefined
    let api: ReturnType<typeof useStoreApi> | undefined
    function Probe() { flow = useReactFlow(); api = useStoreApi(); return null }
    await mount(createElement(ReactFlowProvider, null, createElement(Probe)))
    const pane = { getBoundingClientRect: () => ({ x: 37, y: 52, left: 37, top: 52, width: 1200, height: 800 }) } as unknown as HTMLDivElement
    for (const [transform, client] of [[[120, -40, 0.75], { x: 640, y: 410 }], [[-900.5, 333.25, 2.4], { x: 12, y: 990 }], [[0, 0, 1], { x: 37, y: 52 }]] as const) {
      api!.setState({ domNode: pane, transform: [...transform] })
      const eager = flow!.screenToFlowPosition(client)
      const pointer = { clientX: client.x, clientY: client.y, transform: api!.getState().transform }
      api!.setState({ transform: [transform[0] + 300, transform[1] - 120, transform[2] * 1.5] })
      expect(pointerAt(pointer, pane)).toEqual(eager)
      // Counterexample: converting with the viewport at paste time would paste somewhere else after a pan.
      expect(flow!.screenToFlowPosition(client)).not.toEqual(eager)
    }
    expect(pointerAt({ at: { x: 5, y: 6 } }, pane)).toEqual({ x: 5, y: 6 })
    expect(pointerAt({ clientX: 9, clientY: 8, transform: [1, 2, 3] }, null)).toEqual({ x: 9, y: 8 })
  })
})

describe('Drag frames', () => {
  it('coalesces pointer moves into one preview per animation frame and lets the stop drop a pending one', () => {
    const frames = new Map<number, () => void>()
    let next = 0
    let latest = 0
    const previews: number[] = []
    const scheduler = createFrameScheduler(() => previews.push(latest), callback => { frames.set(++next, callback); return next }, handle => frames.delete(handle))
    for (latest = 1; latest <= 5; latest++) scheduler.schedule()
    latest = 5
    expect(frames.size).toBe(1)
    for (const [handle, run] of [...frames]) { frames.delete(handle); run() }
    expect(previews).toEqual([5])
    latest = 6
    scheduler.schedule()
    expect(scheduler.pending).toBe(true)
    scheduler.cancel()
    expect(frames.size).toBe(0)
    expect(scheduler.pending).toBe(false)
    expect(previews).toEqual([5])
  })

  it('keeps selections and measurements but skips every position React Flow reports during a drag, its release included', () => {
    const position = (dragging: boolean): NodeChange<VisNode> => ({ type: 'position', id: 'a', position: { x: 1, y: 2 }, dragging })
    const select: NodeChange<VisNode> = { type: 'select', id: 'a', selected: true }
    const dimensions: NodeChange<VisNode> = { type: 'dimensions', id: 'a', dimensions: { width: 1, height: 1 } }
    expect(keptNodeChanges([position(true), select, dimensions], { picking: false, dragging: true })).toEqual([select, dimensions])
    // The stop lays the cards out itself; when the grabbed card was deleted, React Flow reports the raw release position
    // with no stop, and the abandoned drag goes back to the stored layout instead.
    expect(keptNodeChanges([position(false)], { picking: false, dragging: true })).toEqual([])
    // Counterexamples: outside a drag every position applies, and picking still swallows selection.
    expect(keptNodeChanges([position(true)], { picking: false, dragging: false })).toEqual([position(true)])
    expect(keptNodeChanges([select, dimensions], { picking: true, dragging: false })).toEqual([dimensions])
  })

  it('keeps a moving card rendered while only its absolute position changes', () => {
    const props = { id: 'a', type: 'text', data: {}, selected: false, dragging: true, zIndex: 0, selectable: true, deletable: true, draggable: true,
      isConnectable: false, positionAbsoluteX: 10, positionAbsoluteY: 20, snapshot: { view: 1 } } as never as Parameters<typeof sameCanvasNode>[0]
    expect(sameCanvasNode(props, { ...props, positionAbsoluteX: 400, positionAbsoluteY: -30 })).toBe(true)
    expect(sameCanvasNode(props, { ...props, selected: true })).toBe(false)
    expect(sameCanvasNode(props, { ...props, dragging: false })).toBe(false)
    expect(sameCanvasNode(props, { ...props, snapshot: { view: 2 } })).toBe(false)
  })
})
