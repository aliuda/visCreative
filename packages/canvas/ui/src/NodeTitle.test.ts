import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider } from '@vis/ui-kit'
import type { NodeView } from '@vis/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearNodeTitleMetadataCache,
  NodeTitle,
  readNodeTitleMetadata,
  requestNodeTitleMetadata,
} from './NodeTitle'

type Listener = () => void
class FakeImage {
  static instances: FakeImage[] = []
  naturalWidth = 1600
  naturalHeight = 900
  src = ''
  listeners = new Map<string, Set<Listener>>()
  removedSrc = false
  removeAttribute = vi.fn((name: string) => { if (name === 'src') this.removedSrc = true })

  constructor() { FakeImage.instances.push(this) }
  addEventListener(name: string, listener: Listener) {
    const values = this.listeners.get(name) ?? new Set()
    values.add(listener)
    this.listeners.set(name, values)
  }
  removeEventListener(name: string, listener: Listener) { this.listeners.get(name)?.delete(listener) }
  emit(name: string) { for (const listener of [...(this.listeners.get(name) ?? [])]) listener() }
}

const view: NodeView = { nodeId: 'image', kind: 'image', x: 0, y: 0, w: 320, h: 180, z: 0, layoutRevision: 0, slots: [] }

beforeEach(() => {
  clearNodeTitleMetadataCache()
  FakeImage.instances = []
  vi.stubGlobal('Image', FakeImage)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('NodeTitle media metadata cache', () => {
  it('deduplicates in-flight probes, shares the result, and creates no element on remount', () => {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = requestNodeTitleMetadata('image', '/same.png', first)
    const stopSecond = requestNodeTitleMetadata('image', '/same.png', second)
    expect(FakeImage.instances).toHaveLength(1)

    FakeImage.instances[0]!.emit('load')
    expect(first).toHaveBeenCalledWith({ w: 1600, h: 900, duration: 0 })
    expect(second).toHaveBeenCalledWith({ w: 1600, h: 900, duration: 0 })
    expect(readNodeTitleMetadata('image', '/same.png')).toEqual({ w: 1600, h: 900, duration: 0 })
    expect(FakeImage.instances[0]!.removedSrc).toBe(true)

    const remount = vi.fn()
    const stopRemount = requestNodeTitleMetadata('image', '/same.png', remount)
    expect(FakeImage.instances).toHaveLength(1)
    expect(remount).toHaveBeenCalledWith({ w: 1600, h: 900, duration: 0 })
    stopFirst()
    stopSecond()
    stopRemount()
  })

  it('cancels a pending probe only after its last subscriber unmounts', () => {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = requestNodeTitleMetadata('image', '/pending.png', first)
    const stopSecond = requestNodeTitleMetadata('image', '/pending.png', second)
    const image = FakeImage.instances[0]!
    stopFirst()
    expect(image.removedSrc).toBe(false)
    stopSecond()
    expect(image.removedSrc).toBe(true)
    image.emit('load')
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
  })

  it('renders cached dimensions synchronously and retains the existing localized formatting', () => {
    const load = vi.fn()
    requestNodeTitleMetadata('image', '/cached.png', load)
    FakeImage.instances[0]!.emit('load')
    const html = renderToStaticMarkup(createElement(LocaleProvider, {
      locale: 'en', setLocale() {},
      children: createElement(NodeTitle, { view, src: '/cached.png' }),
    }))
    expect(html).toContain('1,600 × 900')
    expect(FakeImage.instances).toHaveLength(1)
  })

  it('bounds the LRU cache at 500 entries', () => {
    for (let index = 0; index < 501; index++) {
      requestNodeTitleMetadata('image', `/${index}.png`, () => {})
      FakeImage.instances[index]!.emit('load')
    }
    expect(readNodeTitleMetadata('image', '/0.png')).toBeUndefined()
    expect(readNodeTitleMetadata('image', '/500.png')).toBeDefined()
    expect(readNodeTitleMetadata('image', '/1.png')).toBeDefined()
  })
})
