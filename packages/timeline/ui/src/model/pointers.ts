type PointerTarget = {
  addEventListener(type: string, listener: (event: Event) => void, options?: AddEventListenerOptions): void
  removeEventListener(type: string, listener: (event: Event) => void, options?: EventListenerOptions): void
}

/**
 * Which pointers are down, for pausing follow during a drag, trim, marquee or scrub. Listens on the window in the
 * capture phase because lanes stop pointerup from bubbling; a window blur clears everything, since a release outside
 * the page never arrives. Blur is heard in the bubble phase and only from the window itself: element blurs do not bubble,
 * but in the capture phase every focused element losing focus (clicking the ruler) would reach the window too. `onRelease` runs when the last pointer goes up.
 */
export function trackPointers(target: PointerTarget, onRelease: () => void) {
  const down = new Set<number>()
  const id = (event: Event) => (event as Event & { pointerId?: number }).pointerId ?? 0
  const press = (event: Event) => { down.add(id(event)) }
  const release = (event: Event) => {
    if (!down.delete(id(event))) return
    if (!down.size) onRelease()
  }
  const reset = (event: Event) => {
    if (event.target !== target || !down.size) return
    down.clear()
    onRelease()
  }
  const capture = { capture: true }
  target.addEventListener('pointerdown', press, capture)
  target.addEventListener('pointerup', release, capture)
  target.addEventListener('pointercancel', release, capture)
  target.addEventListener('blur', reset)
  return {
    held: () => down.size > 0,
    dispose() {
      target.removeEventListener('pointerdown', press, capture)
      target.removeEventListener('pointerup', release, capture)
      target.removeEventListener('pointercancel', release, capture)
      target.removeEventListener('blur', reset)
    },
  }
}
