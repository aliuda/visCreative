import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { MentionNode } from '@vis/workbench-ui'

/*
 * The canvas selection, kept outside App's state. Selecting a card used to set state in App and render the whole
 * workspace (canvas, library, session panel) on every click; now only what reads the selection renders: the @ list
 * and, in collaborative projects, the comments panel.
 */
export type SelectionStore = {
  get(): readonly string[]
  set(ids: readonly string[]): void
  subscribe(listener: () => void): () => void
}

const NONE: readonly string[] = []

export function createSelectionStore(): SelectionStore {
  let current = NONE
  const listeners = new Set<() => void>()
  return {
    get: () => current,
    set(ids) {
      if (ids.length === current.length && ids.every((id, index) => id === current[index])) return
      current = ids.length ? ids : NONE
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

const idle = () => () => {}
const none = () => NONE

/** The selection, or nothing (and no subscription) while `enabled` is false. */
export function useSelection(store: SelectionStore, enabled = true): readonly string[] {
  return useSyncExternalStore(enabled ? store.subscribe : idle, enabled ? store.get : none, enabled ? store.get : none)
}

/** Marks the selected nodes of an @ list and moves them to the front, keeping canvas order within each group. */
export function withSelection(nodes: readonly MentionNode[], selected: readonly string[]): MentionNode[] {
  if (!selected.length) return nodes as MentionNode[]
  const ids = new Set(selected)
  return nodes.map(node => ids.has(node.nodeId) ? { ...node, selected: true } : node).sort((a, b) => Number(b.selected) - Number(a.selected))
}

/** Renders `children` with the @ list for the current selection; a selection change renders only this. */
export function SelectedMentions({ store, nodes, children }: { store: SelectionStore; nodes: readonly MentionNode[]; children(nodes: MentionNode[]): ReactNode }) {
  const selected = useSelection(store)
  const mentions = useMemo(() => withSelection(nodes, selected), [nodes, selected])
  return children(mentions)
}
