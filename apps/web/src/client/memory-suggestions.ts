import type { MemoryProposalView, MethodResult } from '@vis/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SpaceConnection } from './space'

const EVENTS = new Set(['memory.proposalChanged', 'memory.stateChanged', 'memory.runChanged', 'memory.entryChanged'])

/**
 * The project's memory suggestions, for the chat cards and the Library button. Read apart from the Memory tab's store,
 * which loads every entry, run and series item and only while the tab is mounted.
 */
export function useMemorySuggestions(conn: SpaceConnection, spaceId: string | undefined, ready: boolean) {
  const [items, setItems] = useState<MemoryProposalView[]>([])
  const reread = useRef<() => Promise<void>>(undefined)
  useEffect(() => {
    setItems([])
    if (!ready || !spaceId) return
    let active = true
    let latest = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      const attempt = ++latest
      try {
        const result = await conn.rpc.call<MethodResult<'memory.proposalList'>>('memory.proposalList', { status: 'all' })
        if (!active || attempt !== latest || conn.getView().space?.spaceId !== spaceId) return
        setItems(previous => JSON.stringify(previous) === JSON.stringify(result.items) ? previous : result.items)
      } catch { /* The next memory event reads again; the Memory tab reports its own errors */ }
    }
    reread.current = read
    const unsubscribe = conn.onEvent?.(event => { if (EVENTS.has(event.type)) { clearTimeout(timer); timer = setTimeout(() => void read(), 120) } })
    void read()
    return () => { active = false; reread.current = undefined; clearTimeout(timer); unsubscribe?.() }
  }, [conn, spaceId, ready])
  const byId = useMemo(() => new Map(items.map(item => [item.proposalId, item])), [items])
  const waiting = useMemo(() => items.filter(item => item.status === 'pending' || item.status === 'conflict').length, [items])
  const resolve = useCallback(async (proposalId: string, accept: boolean) => {
    // Only new entries are decided here, so there is no existing content whose digest the author would have to review
    try { await conn.rpc.call('memory.proposalResolve', { requestId: `memory-chat-${crypto.randomUUID()}`, proposalId, accept }) }
    finally { await reread.current?.() }
  }, [conn])
  return { byId, waiting, resolve }
}
