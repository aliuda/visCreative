import { MEMORY_LIMITS, memoryLinkKey, type MemoryEntryView, type MemoryLinkView, type MemoryProposalView, type MemoryRunView, type MemoryStateView, type SeriesMemoryView } from '@vis/protocol'
import { useSyncExternalStore } from 'react'
import type { MemoryLibraryHost } from './host'

export type MemorySnapshot = {
  entries: MemoryEntryView[]
  proposals: MemoryProposalView[]
  /** Phase 2: links between entries, each once */
  links: MemoryLinkView[]
  /** Phase 2: every run with open proposals, whatever its age, plus the loaded pages of history, newest first */
  runs: MemoryRunView[]
  /** Older runs exist beyond the loaded history pages */
  moreRuns: boolean
  state: MemoryStateView | null
  /** Phase 3: the project's series (null for a standalone project) and its published memory */
  series: { seriesId: string; name: string } | null
  seriesItems: SeriesMemoryView[]
  loading: boolean
  error: unknown
}

/** One page of run history; Load older runs adds another. */
const RUN_HISTORY = 10

const initial: MemorySnapshot = { entries: [], proposals: [], links: [], runs: [], moreRuns: false, state: null, series: null, seriesItems: [], loading: true, error: null }

/** Pages of open runs read before giving up: 1,000 bundles waiting for review is far past any real project. */
const OPEN_RUN_PAGES = 20

/** Every run with open proposals, page after page, so no bundle is left out of To review on the first load. */
async function readOpenRuns(host: Pick<MemoryLibraryHost, 'call'>): Promise<MemoryRunView[]> {
  const open: MemoryRunView[] = []
  for (let page = 0; page < OPEN_RUN_PAGES; page++) {
    const before = open.at(-1)?.runId
    const { runs } = await host.call('memory.runList', { open: true, limit: MEMORY_LIMITS.runList, ...(before ? { before } : {}) })
    open.push(...runs)
    if (runs.length < MEMORY_LIMITS.runList) break
  }
  return open
}

/**
 * Runs for the tab. Runs with open proposals come from their own query so an older bundle never drops out of review;
 * history comes in pages, each one older than the last run of the page before.
 */
export async function readRuns(host: Pick<MemoryLibraryHost, 'call'>, pages: number): Promise<{ runs: MemoryRunView[]; more: boolean }> {
  const open = readOpenRuns(host)
  const history: MemoryRunView[] = []
  let more = false
  for (let page = 0; page < pages; page++) {
    const before = history.at(-1)?.runId
    const { runs } = await host.call('memory.runList', { limit: RUN_HISTORY, ...(before ? { before } : {}) })
    history.push(...runs)
    more = runs.length === RUN_HISTORY
    if (!more) break
  }
  const byId = new Map([...(await open), ...history].map(run => [run.runId, run]))
  return { runs: [...byId.values()].sort((a, b) => b.startedAt - a.startedAt || (a.runId < b.runId ? 1 : -1)), more }
}

/**
 * One store per host, shared by the tab label and the tab. A project holds tens to low hundreds of entries, so every
 * memory event rereads the whole set: simpler than patching, and the answer always matches SQLite.
 */
function createMemoryStore(first: MemoryLibraryHost) {
  let host = first
  let snapshot = initial
  const listeners = new Set<() => void>()
  let off: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  let pages = 1
  const publish = (next: MemorySnapshot) => { snapshot = next; for (const listener of listeners) listener() }
  const read = async () => {
    const attempt = ++generation
    try {
      const entries: MemoryEntryView[] = []
      const links = new Map<string, MemoryLinkView>()
      let cursor: string | undefined
      let state: MemoryStateView | null = null
      do {
        const page = await host.call('memory.list', { limit: 200, ...(cursor ? { cursor } : {}) })
        entries.push(...page.items)
        // A link between two pages arrives with both; the key keeps one
        for (const link of page.links ?? []) links.set(memoryLinkKey(link), link)
        state = page.state
        cursor = page.nextCursor
      } while (cursor)
      // A series read that fails (its library is busy or gone) leaves the project's own memory usable without series extras
      const [{ items: proposals }, { runs, more }, series] = await Promise.all([host.call('memory.proposalList', { status: 'open' }), readRuns(host, pages),
        host.call('memory.seriesList', {}).catch(() => ({ series: null, items: [] }))])
      if (attempt === generation) publish({ entries, proposals, links: [...links.values()], runs, moreRuns: more, state, series: series.series, seriesItems: series.items, loading: false, error: null })
    } catch (error) {
      if (attempt === generation) publish({ ...snapshot, loading: false, error })
    }
  }
  const schedule = () => { clearTimeout(timer); timer = setTimeout(() => { void read() }, 80) }
  const listen = () => {
    const offs = [host.onEvent(event => { if (event.type.startsWith('memory.')) schedule() }), host.onSeriesChanged?.(schedule), host.onHabitsChanged?.(schedule)]
    return () => { for (const off of offs) off?.() }
  }
  return {
    /** Calls and events follow the newest host object for the same project. */
    use(next: MemoryLibraryHost) {
      if (next === host) return
      host = next
      if (off) { off(); off = listen() }
    },
    snapshot: () => snapshot,
    refresh: read,
    loadOlderRuns: () => { pages += 1; return read() },
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (!off) {
        off = listen()
        void read()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) { off?.(); off = undefined; clearTimeout(timer) }
      }
    },
  }
}

type MemoryStore = ReturnType<typeof createMemoryStore>
const byHost = new WeakMap<MemoryLibraryHost, MemoryStore>()
const byScope = new Map<string, MemoryStore>()
function storeOf(host: MemoryLibraryHost) {
  let store = host.memoryScope ? byScope.get(host.memoryScope) : byHost.get(host)
  if (!store) {
    store = createMemoryStore(host)
    if (host.memoryScope) byScope.set(host.memoryScope, store)
    else byHost.set(host, store)
  }
  store.use(host)
  return store
}

/** Per-project UI memory (a dismissed notice, the last handled focus) that must outlive a rebuilt host object. */
export function memoryScopeValue<T>() {
  const byHost = new WeakMap<MemoryLibraryHost, T>()
  const byScope = new Map<string, T>()
  return {
    get: (host: MemoryLibraryHost) => host.memoryScope ? byScope.get(host.memoryScope) : byHost.get(host),
    set: (host: MemoryLibraryHost, value: T) => { if (host.memoryScope) byScope.set(host.memoryScope, value); else byHost.set(host, value) },
  }
}

export function useMemory(host: MemoryLibraryHost): MemorySnapshot & { refresh(): Promise<void>; loadOlderRuns(): Promise<void> } {
  const store = storeOf(host)
  const snapshot = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot)
  return { ...snapshot, refresh: store.refresh, loadOlderRuns: store.loadOlderRuns }
}

/** Reread after an author action without waiting for its event, so a refused write never leaves a stale card. */
export function refreshMemory(host: MemoryLibraryHost) {
  return storeOf(host).refresh()
}

