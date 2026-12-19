import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

export function shallowEqual<T>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false
  const keys = Object.keys(a) as (keyof T)[]
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && Object.is(a[key], b[key]))
}

export function useShallowValue<T>(value: T): T {
  const previous = useRef(value)
  const stable = shallowEqual(previous.current, value) ? previous.current : value
  useLayoutEffect(() => { previous.current = stable }, [stable])
  return stable
}

export function useStableCallback<A extends unknown[], R>(callback: (...args: A) => R): (...args: A) => R {
  const latest = useRef(callback)
  // Canvas callers run in event handlers or passive effects, after these committed bindings are installed.
  useLayoutEffect(() => { latest.current = callback }, [callback])
  return useCallback((...args: A) => latest.current(...args), [])
}

/**
 * Holds the latest committed snapshot of render-derived state. Renders publish in a layout effect, so a discarded
 * render never reaches subscribers, and subscribers re-render only when the slice they select changes.
 */
export type SnapshotStore<T> = {
  get(): T
  subscribe(listener: () => void): () => void
  set(next: T): void
  /** Current subscriber count, for leak checks */
  size(): number
}

export function createSnapshotStore<T>(initial: T): SnapshotStore<T> {
  let state = initial
  const listeners = new Set<() => void>()
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next) {
      if (Object.is(next, state)) return
      state = next
      for (const listener of [...listeners]) listener()
    },
    size: () => listeners.size,
  }
}

/** Publishes `value` after each commit that changes it; the store itself never changes identity. */
export function usePublishedStore<T>(value: T): SnapshotStore<T> {
  const [store] = useState(() => createSnapshotStore(value))
  useLayoutEffect(() => store.set(value), [store, value])
  return store
}

/**
 * A getSnapshot for useSyncExternalStore that returns the previous selection while it stays equal, so an
 * unaffected subscriber sees the same value and React skips it.
 */
export function selectionSnapshot<T, S>(store: SnapshotStore<T>, select: (state: T) => S, isEqual: (a: S, b: S) => boolean = shallowEqual): () => S {
  let cached: { state: T; value: S } | undefined
  return () => {
    const state = store.get()
    if (cached && Object.is(cached.state, state)) return cached.value
    const value = select(state)
    cached = { state, value: cached && isEqual(cached.value, value) ? cached.value : value }
    return cached.value
  }
}

export function useStoreSelector<T, S>(store: SnapshotStore<T>, select: (state: T) => S, isEqual: (a: S, b: S) => boolean = shallowEqual): S {
  const getSnapshot = useMemo(() => selectionSnapshot(store, select, isEqual), [store, select, isEqual])
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot)
}
