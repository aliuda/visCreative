import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { observeVisibility } from './visibilityObserver'

type ObserverCallback = (entries: IntersectionObserverEntry[], observer: IntersectionObserver) => void

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  callback: ObserverCallback
  options?: IntersectionObserverInit | undefined
  observed = new Set<Element>()
  observe = vi.fn((element: Element) => { this.observed.add(element) })
  unobserve = vi.fn((element: Element) => { this.observed.delete(element) })
  disconnect = vi.fn(() => { this.observed.clear() })

  constructor(callback: ObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback
    this.options = options
    FakeIntersectionObserver.instances.push(this)
  }

  emit(entries: { target: Element; isIntersecting: boolean }[]) {
    this.callback(entries as IntersectionObserverEntry[], this as unknown as IntersectionObserver)
  }
}

beforeEach(() => {
  FakeIntersectionObserver.instances = []
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('observeVisibility', () => {
  it('shares one observer across 100 targets and routes each entry to its subscribers', () => {
    const elements = Array.from({ length: 100 }, () => ({}) as Element)
    const callbacks = elements.map(() => vi.fn())
    const stops = elements.map((element, index) => observeVisibility(element, { rootMargin: '200px' }, callbacks[index]!))
    expect(FakeIntersectionObserver.instances).toHaveLength(1)
    const observer = FakeIntersectionObserver.instances[0]!
    expect(observer.observe).toHaveBeenCalledTimes(100)
    expect(observer.options?.rootMargin).toBe('200px')

    observer.emit([
      { target: elements[0]!, isIntersecting: true },
      { target: elements[99]!, isIntersecting: false },
    ])
    expect(callbacks[0]).toHaveBeenCalledOnce()
    expect(callbacks[0]!.mock.calls[0]![0].isIntersecting).toBe(true)
    expect(callbacks[99]).toHaveBeenCalledOnce()
    expect(callbacks[99]!.mock.calls[0]![0].isIntersecting).toBe(false)
    expect(callbacks[1]).not.toHaveBeenCalled()

    for (const stop of stops) stop()
    expect(observer.unobserve).toHaveBeenCalledTimes(100)
    expect(observer.disconnect).toHaveBeenCalledOnce()
    for (const stop of stops) stop()
    expect(observer.unobserve).toHaveBeenCalledTimes(100)
    expect(observer.disconnect).toHaveBeenCalledOnce()
  })

  it('keeps observing until the last subscriber for a target leaves and separates option keys', () => {
    const element = {} as Element
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = observeVisibility(element, first)
    const stopSecond = observeVisibility(element, second)
    const other = observeVisibility(element, { threshold: [0, 0.5] }, vi.fn())
    expect(FakeIntersectionObserver.instances).toHaveLength(2)
    const shared = FakeIntersectionObserver.instances[0]!

    stopFirst()
    expect(shared.unobserve).not.toHaveBeenCalled()
    shared.emit([{ target: element, isIntersecting: true }])
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
    stopSecond()
    expect(shared.disconnect).toHaveBeenCalledOnce()
    other()
  })

  it('hands a late subscriber the state already reported for its target', async () => {
    const element = {} as Element
    const first = vi.fn()
    const stopFirst = observeVisibility(element, first)
    const shared = FakeIntersectionObserver.instances[0]!
    shared.emit([{ target: element, isIntersecting: true }])
    // The native observer does not report an already observed target again until it changes.
    const late = vi.fn()
    const stopLate = observeVisibility(element, late)
    expect(shared.observe).toHaveBeenCalledOnce()
    await Promise.resolve()
    expect(late).toHaveBeenCalledOnce()
    expect(late.mock.calls[0]![0].isIntersecting).toBe(true)

    // Leaving before the replay runs gets nothing.
    const gone = vi.fn()
    observeVisibility(element, gone)()
    await Promise.resolve()
    expect(gone).not.toHaveBeenCalled()
    stopFirst()
    stopLate()
    expect(shared.disconnect).toHaveBeenCalledOnce()
  })

  it('falls back to visible and cancellable callbacks without IntersectionObserver', async () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    const callback = vi.fn()
    const stop = observeVisibility({} as Element, callback)
    await Promise.resolve()
    expect(callback).toHaveBeenCalledOnce()
    expect(callback.mock.calls[0]![0].isIntersecting).toBe(true)

    const cancelled = vi.fn()
    const stopCancelled = observeVisibility({} as Element, cancelled)
    stopCancelled()
    await Promise.resolve()
    expect(cancelled).not.toHaveBeenCalled()
    stop()
  })
})
