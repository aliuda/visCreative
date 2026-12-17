import { describe, expect, it, vi } from 'vitest'
import { trackPointers } from './pointers'

function fakeWindow() {
  const listeners = new Map<string, { listener: (event: Event) => void; options: AddEventListenerOptions | undefined }>()
  const fake = {
    listeners,
    addEventListener: (type: string, listener: (event: Event) => void, options?: AddEventListenerOptions) => { listeners.set(type, { listener, options }) },
    removeEventListener: (type: string) => { listeners.delete(type) },
    // Events come from the window itself unless `from` names a descendant element
    fire: (type: string, pointerId?: number, from?: unknown) => listeners.get(type)?.listener({ type, pointerId, target: from ?? fake } as unknown as Event),
  }
  return fake
}

describe('pointer tracking for follow playhead', () => {
  it('hears pointers in the capture phase, so a lane that stops pointerup cannot wedge it, and blur in the bubble phase', () => {
    const target = fakeWindow()
    trackPointers(target, () => {})
    for (const type of ['pointerdown', 'pointerup', 'pointercancel']) expect(target.listeners.get(type)?.options).toEqual({ capture: true })
    expect(target.listeners.get('blur')?.options).toBeUndefined()
  })
  it('keeps pointers held when a descendant element blurs, as when a scrub starts on the ruler', () => {
    const target = fakeWindow()
    const release = vi.fn()
    const tracker = trackPointers(target, release)
    target.fire('pointerdown', 1)
    target.fire('blur', undefined, { tagName: 'INPUT' })
    expect(tracker.held()).toBe(true)
    expect(release).not.toHaveBeenCalled()
  })
  it('stays held until every pointer is released and reports the last release once', () => {
    const target = fakeWindow()
    const release = vi.fn()
    const tracker = trackPointers(target, release)
    target.fire('pointerdown', 1)
    target.fire('pointerdown', 2)
    expect(tracker.held()).toBe(true)
    target.fire('pointerup', 1)
    expect(tracker.held()).toBe(true)
    expect(release).not.toHaveBeenCalled()
    target.fire('pointercancel', 2)
    expect(tracker.held()).toBe(false)
    expect(release).toHaveBeenCalledOnce()
    target.fire('pointerup', 3)
    expect(release).toHaveBeenCalledOnce()
  })
  it('clears on window blur, when a release outside the page never arrives', () => {
    const target = fakeWindow()
    const release = vi.fn()
    const tracker = trackPointers(target, release)
    target.fire('pointerdown', 1)
    target.fire('blur')
    expect(tracker.held()).toBe(false)
    expect(release).toHaveBeenCalledOnce()
    target.fire('blur')
    expect(release).toHaveBeenCalledOnce()
  })
  it('removes its listeners on dispose', () => {
    const target = fakeWindow()
    trackPointers(target, () => {}).dispose()
    expect(target.listeners.size).toBe(0)
  })
})
