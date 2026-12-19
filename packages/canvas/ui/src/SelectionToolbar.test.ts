import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeView } from '@vis/protocol'

const hookState = vi.hoisted(() => ({
  index: 0,
  viewport: { x: 0, y: 0, zoom: 1 },
  slots: [] as { deps: readonly unknown[]; value: unknown }[],
}))

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useLayoutEffect: () => {},
    useRef: (current: unknown) => ({ current }),
    useState: (initial: unknown) => [initial, () => {}],
    useMemo<T>(factory: () => T, deps: readonly unknown[]): T {
      const index = hookState.index++
      const previous = hookState.slots[index]
      if (previous && previous.deps.length === deps.length && previous.deps.every((dep, i) => Object.is(dep, deps[i]))) {
        return previous.value as T
      }
      const value = factory()
      hookState.slots[index] = { deps: [...deps], value }
      return value
    },
  }
})

vi.mock('@vis/ui-kit', async importOriginal => {
  const actual = await importOriginal<typeof import('@vis/ui-kit')>()
  return {
    ...actual,
    useMessages: () => new Proxy({}, { get: (_target, key) => key }),
  }
})

vi.mock('@xyflow/react', () => ({
  Position: { Top: 'top' },
  useViewport: () => hookState.viewport,
}))

vi.mock('./FloatingNodeToolbar', () => ({ FloatingNodeToolbar: () => null }))
vi.mock('./Icon', () => ({ Icon: () => null }))

import { buildHorizontalNodeIndex, horizontalToolbarNodes, SelectionToolbar } from './SelectionToolbar'

const node = (nodeId: string, z = 0): NodeView => ({
  nodeId, kind: 'image', x: 0, y: 0, w: 320, h: 320, z, layoutRevision: 0, slots: [],
})

describe('SelectionToolbar viewport rendering', () => {
  beforeEach(() => {
    hookState.index = 0
    hookState.viewport = { x: 0, y: 0, zoom: 1 }
    hookState.slots = []
  })

  afterEach(() => vi.restoreAllMocks())

  it('does not filter the source nodes again when only the viewport changes', () => {
    const selected = [node('first', 2), node('second', 5)]
    const nodes = [...selected, node('other')]
    const filter = vi.spyOn(nodes, 'filter')
    const props = {
      selected, nodes, busy: false, tidyDisabled: null,
      onAlign: () => {}, onDistribute: () => {}, onTidy: () => {},
    }
    const render = () => {
      hookState.index = 0
      SelectionToolbar(props)
    }

    render()
    expect(filter).toHaveBeenCalledTimes(1)

    hookState.viewport = { x: 120, y: 80, zoom: 1.5 }
    render()

    expect(filter).toHaveBeenCalledTimes(1)
    expect(hookState.slots[0]?.value).toMatchObject({ nodeIds: ['first', 'second'], zIndex: 6 })
  })

  it('finds exactly the horizontally overlapping nodes at every zoom without a full scan predicate', () => {
    const nodes: NodeView[] = Array.from({ length: 200 }, (_, i) => ({
      ...node(`node-${i}`),
      x: (i - 100) * 37,
      w: 40 + (i % 7) * 53,
      ...(i % 17 === 0 ? { kind: 'frame' as const } : {}),
    }))
    const index = buildHorizontalNodeIndex(nodes)
    for (const zoom of [0.25, 1, 2]) {
      const left = 20
      const right = 420
      const expected = nodes.filter(node => node.kind !== 'frame' && node.x * zoom < right && (node.x + node.w) * zoom > left)
      const actual = horizontalToolbarNodes(index, zoom, left, right)
      expect(new Set(actual)).toEqual(new Set(expected))
      expect(actual).toHaveLength(expected.length)
    }
  })
})
