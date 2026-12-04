import { useMemo, useRef } from 'react'

/**
 * Whether a cloud project's connection can take an author's write now. Saves made while it reconnects wait for the next
 * live connection instead of failing; lost access, signing out or a role without edit refuses them, and so does a
 * reconnect that takes too long, so the editor shows its save error and Retry instead of saving forever.
 */
export type LiveGate = {
  set(live: boolean): void
  refuse(error: () => Error): void
  wait(timeout?: { ms: number; error(): Error }): Promise<void>
}

type Waiter = { resolve(): void; reject(error: unknown): void }

export function createLiveGate(): LiveGate {
  let live = false
  let waiting = new Set<Waiter>()
  const settle = (each: (waiter: Waiter) => void) => {
    const settled = waiting
    waiting = new Set()
    settled.forEach(each)
  }
  return {
    set(next) {
      live = next
      if (live) settle(waiter => waiter.resolve())
    },
    refuse(error) {
      live = false
      settle(waiter => waiter.reject(error()))
    },
    wait(timeout) {
      if (live) return Promise.resolve()
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const waiter: Waiter = {
          resolve() { clearTimeout(timer); resolve() },
          reject(error) { clearTimeout(timer); reject(error) },
        }
        waiting.add(waiter)
        if (timeout) timer = setTimeout(() => { waiting.delete(waiter); reject(timeout.error()) }, timeout.ms)
      })
    },
  }
}

type Committing = { node: { nodeId: string }; commit(...args: never[]): Promise<unknown> }

/**
 * An editor's host that outlives a reconnect (W4 §6.4). While `keep` holds (the editor is open, the author may still
 * edit, and the new connection has no project yet) the last host stays, so the editor and its draft stay mounted. Its
 * saves wait for a live connection and then go through the newest host for the same card, which is bound to that
 * connection. A save whose editor closed or moved to another card meanwhile is refused, never written elsewhere.
 */
export function useLiveHost<H extends Committing>(host: H | null, keep: boolean, gate: LiveGate, wait: { ms: number; error(): Error }, closed: () => Error): H | null {
  const newest = useRef<H | null>(null)
  const live = useMemo(() => {
    if (!host) return null
    const commit = async (...args: never[]) => {
      await gate.wait(wait)
      const target = newest.current
      if (!target || target.node.nodeId !== host.node.nodeId) throw closed()
      return target.commit(...args)
    }
    return { ...host, commit } as H
  }, [host, gate, wait, closed])
  const shown = useRef<H | null>(null)
  if (live || !keep) shown.current = live
  // The host saves go to: the newest one while the editor is open, none once it closed.
  newest.current = host ?? (shown.current ? newest.current : null)
  return shown.current
}
