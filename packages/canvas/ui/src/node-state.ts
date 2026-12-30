import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type Dispatch, type SetStateAction } from 'react'
import { useNodeId } from '@xyflow/react'

/**
 * The author's work in progress on canvas cards, kept above the cards: the canvas renders only cards inside the viewport, so
 * panning one away unmounts it. Entries are keyed by node id and a name unique within the card. A write lands here even
 * after its card unmounted, so a save or submission that settles off screen is waiting when the card comes back.
 */
export type NodeStateStore = {
  has(key: string): boolean
  get(key: string): unknown
  set(key: string, value: unknown): void
  delete(key: string): void
  subscribe(key: string, listener: () => void): () => void
  /** A mutable box for bookkeeping that must not re-render, such as an in-flight save or a request id. */
  ref<T>(key: string, create: () => T): { current: T }
  /** Forgets every value and box of one card whose name starts with `prefix`. */
  forget(nodeId: string, prefix: string): void
  /** Forgets everything kept for cards that are no longer on the canvas, and ends their lives. */
  prune(live: ReadonlySet<string>): void
  /**
   * The card's current life, a token that prune ends. Undo can bring a deleted card back under the same id; handles
   * from its earlier life (a save still in flight) must not write into, or forget, what the new one keeps.
   */
  life(nodeId: string): object
  alive(nodeId: string, life: object): boolean
  /** Whether the author typed something that is neither sent nor saved, on whichever card, also one that is out of view. */
  unsaved(): boolean
  readonly size: number
}

const SEPARATOR = '\n'
const keyOf = (nodeId: string, name: string) => `${nodeId}${SEPARATOR}${name}`
const nodeOf = (key: string) => key.slice(0, key.indexOf(SEPARATOR))

/** What useTextDraft keeps for a slot under `draft:<slot key>`, with what it knows of the stored text beside it. */
export type SlotDraft = { text: string; baseRevision: number }
const SLOT_DRAFT = /\ndraft:[^:]+$/

export function createNodeStateStore(): NodeStateStore {
  const values = new Map<string, unknown>()
  const refs = new Map<string, { current: unknown }>()
  const listeners = new Map<string, Set<() => void>>()
  const lives = new Map<string, object>()
  const notify = (key: string) => { for (const listener of [...listeners.get(key) ?? []]) listener() }
  const removeWhere = (drop: (key: string) => boolean) => {
    for (const key of [...refs.keys()]) if (drop(key)) refs.delete(key)
    for (const key of [...values.keys()]) {
      if (!drop(key)) continue
      values.delete(key)
      notify(key)
    }
  }
  return {
    unsaved: () => [...values].some(([key, value]) => {
      if (SLOT_DRAFT.test(key)) {
        // A save can fail and leave nothing but the draft, whose card may be out of view. Emptied on purpose is a change too.
        // It is safe once the daemon has acknowledged exactly this draft, or stores the same text
        const { current: saved } = refs.get(`${key}:saved`) ?? {}
        const { current: latest } = refs.get(`${key}:latest`) ?? {}
        return value !== null && saved !== value && (latest as { body: string } | undefined)?.body !== (value as SlotDraft).text
      }
      // Prompts and titles by the names their panels give them; a title is kept here only until it is saved
      if (/(?::(?:prompt|text)|\n(?:title|frame-title))$/.test(key)) return typeof value === 'string' && value.trim() !== ''
      return /:(?:sending|saving|conflict)$/.test(key) && Boolean(value)
    }),
    has: key => values.has(key),
    get: key => values.get(key),
    set(key, value) {
      if (values.has(key) && Object.is(values.get(key), value)) return
      values.set(key, value)
      notify(key)
    },
    delete(key) { if (values.delete(key)) notify(key) },
    subscribe(key, listener) {
      const set = listeners.get(key) ?? new Set()
      listeners.set(key, set.add(listener))
      return () => {
        set.delete(listener)
        if (!set.size && listeners.get(key) === set) listeners.delete(key)
      }
    },
    ref<T>(key: string, create: () => T) {
      let box = refs.get(key) as { current: T } | undefined
      if (!box) refs.set(key, box = { current: create() })
      return box
    },
    forget(nodeId, prefix) {
      const start = keyOf(nodeId, prefix)
      removeWhere(key => key.startsWith(start))
    },
    prune(live) {
      for (const nodeId of [...lives.keys()]) if (!live.has(nodeId)) lives.delete(nodeId)
      removeWhere(key => !live.has(nodeOf(key)))
    },
    life(nodeId) {
      let life = lives.get(nodeId)
      if (!life) lives.set(nodeId, life = {})
      return life
    },
    alive: (nodeId, life) => lives.get(nodeId) === life,
    get size() { return values.size + refs.size },
  }
}

export const NodeStateContext = createContext<NodeStateStore | null>(null)

/**
 * The canvas's store, this card's key for `name` and whether this card's life (NodeStateStore.life) is still the current
 * one; outside a canvas card, a store of the component's own, always current.
 */
function useNodeStore(name: string) {
  const shared = useContext(NodeStateContext)
  const nodeId = useNodeId()
  const [own] = useState(() => shared && nodeId ? null : createNodeStateStore())
  const life = shared && nodeId ? shared.life(nodeId) : null
  const current = useCallback(() => !shared || !nodeId || shared.alive(nodeId, life!), [shared, nodeId, life])
  return shared && nodeId ? { store: shared, key: keyOf(nodeId, name), current } : { store: own!, key: name, current }
}

/**
 * useState that lives above the card. A value other than `empty` is kept until it returns to `empty` (saved, discarded),
 * the author closes what owned it (useForgetNodeState) or the card is deleted. The setter keeps working after the card
 * unmounted, until the card is deleted: from then on it writes nothing and `read` sees an empty card. `restored` stays
 * true while the value is the one read back at mount, so a returning editor does not take focus from whatever the
 * author is doing now; `read` returns the current value, for a completion that must check it.
 */
export function useNodeState<T>(name: string, empty: T): [T, Dispatch<SetStateAction<T>>, boolean, () => T] {
  const { store, key, current } = useNodeStore(name)
  const emptyValue = useRef(empty)
  useLayoutEffect(() => { emptyValue.current = empty }, [empty])
  const subscribe = useCallback((listener: () => void) => store.subscribe(key, listener), [store, key])
  const snapshot = () => (store.has(key) ? store.get(key) : empty) as T
  const value = useSyncExternalStore(subscribe, snapshot, snapshot)
  const [initial] = useState(() => store.has(key) ? { value: store.get(key) } : null)
  const read = useCallback(() => (current() && store.has(key) ? store.get(key) : emptyValue.current) as T, [store, key, current])
  const setValue = useCallback<Dispatch<SetStateAction<T>>>(update => {
    if (!current()) return
    const next = typeof update === 'function' ? (update as (value: T) => T)(read()) : update
    if (Object.is(next, emptyValue.current)) store.delete(key)
    else store.set(key, next)
  }, [store, key, read, current])
  return [value, setValue, initial !== null && Object.is(value, initial.value), read]
}

/** useRef that lives above the card, for bookkeeping a returning card must find again. */
export function useNodeRef<T>(name: string, create: () => T): { current: T } {
  const { store, key } = useNodeStore(name)
  return store.ref(key, create)
}

/**
 * Forgets a card's kept state whose name starts with a prefix, when the author closes the editor that owned it;
 * unmounting for any other reason (leaving the viewport) keeps it.
 */
export function useForgetNodeState(): (prefix: string) => void {
  const shared = useContext(NodeStateContext)
  const nodeId = useNodeId()
  const life = shared && nodeId ? shared.life(nodeId) : null
  return useCallback((prefix: string) => { if (shared && nodeId && shared.alive(nodeId, life!)) shared.forget(nodeId, prefix) }, [shared, nodeId, life])
}
