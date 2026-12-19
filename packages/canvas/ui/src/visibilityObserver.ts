export type VisibilityCallback = (entry: IntersectionObserverEntry) => void

type Target = { listeners: Set<VisibilityCallback>; last?: IntersectionObserverEntry }
type ObserverPool = {
  observer: IntersectionObserver
  targets: Map<Element, Target>
}

const nullRoot = {}
const poolsByRoot = new WeakMap<object, Map<string, ObserverPool>>()

function thresholdKey(threshold: number | number[] | undefined) {
  return Array.isArray(threshold) ? threshold.join(',') : String(threshold ?? 0)
}

function fallbackEntry(element: Element) {
  return { target: element, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry
}

/** Share one native observer for each root/margin/threshold combination. */
export function observeVisibility(element: Element, callback: VisibilityCallback): () => void
export function observeVisibility(element: Element, options: IntersectionObserverInit, callback: VisibilityCallback): () => void
export function observeVisibility(
  element: Element,
  optionsOrCallback: IntersectionObserverInit | VisibilityCallback,
  maybeCallback?: VisibilityCallback,
) {
  const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
  const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
  if (typeof IntersectionObserver === 'undefined') {
    let active = true
    queueMicrotask(() => { if (active) callback(fallbackEntry(element)) })
    return () => { active = false }
  }

  const root = options.root ?? null
  const rootKey = root ?? nullRoot
  let pools = poolsByRoot.get(rootKey)
  if (!pools) {
    pools = new Map()
    poolsByRoot.set(rootKey, pools)
  }
  const key = `${options.rootMargin ?? '0px'}|${thresholdKey(options.threshold)}`
  let pool = pools.get(key)
  if (!pool) {
    let created: ObserverPool
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const target = created.targets.get(entry.target)
        if (!target) continue
        target.last = entry
        for (const listener of [...target.listeners]) {
          if (target.listeners.has(listener)) listener(entry)
        }
      }
    }, options)
    created = { observer, targets: new Map() }
    pool = created
    pools.set(key, pool)
  }

  const activePool = pool
  // A distinct wrapper lets two subscriptions pass the same callback and unsubscribe independently.
  const listener: VisibilityCallback = entry => callback(entry)
  let target = activePool.targets.get(element)
  if (target) {
    target.listeners.add(listener)
    // The native observer reports a target once when observation starts and then only on changes, so a later
    // subscriber to an element already observed gets the state the first one saw instead of waiting forever.
    const last = target.last
    if (last) queueMicrotask(() => { if (target!.listeners.has(listener)) listener(last) })
  } else {
    target = { listeners: new Set([listener]) }
    activePool.targets.set(element, target)
    activePool.observer.observe(element)
  }

  let active = true
  return () => {
    if (!active) return
    active = false
    const current = activePool.targets.get(element)
    if (!current) return
    current.listeners.delete(listener)
    if (current.listeners.size > 0) return
    activePool.targets.delete(element)
    activePool.observer.unobserve(element)
    if (activePool.targets.size > 0) return
    activePool.observer.disconnect()
    pools!.delete(key)
    if (pools!.size === 0) poolsByRoot.delete(rootKey)
  }
}
