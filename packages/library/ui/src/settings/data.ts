import type { LibraryAsset, MethodParams } from '@vis/protocol'
import { useSyncExternalStore } from 'react'
import type { SettingsLibraryHost } from './host'

export async function readMedia(host: SettingsLibraryHost, entityId?: string): Promise<LibraryAsset[]> {
  const items: LibraryAsset[] = []
  let cursor: string | undefined
  do {
    const page = await host.call('asset.list', { limit: 200, archived: false, usage: 'all', ...(entityId ? { entityId } : {}), ...(cursor ? { cursor } : {}) })
    items.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  return items
}

type MediaSnapshot = { media: LibraryAsset[]; error: unknown; loading: boolean }
type MediaPage = { cursor?: string; items: LibraryAsset[] }
const mediaParams = (cursor?: string): MethodParams<'asset.list'> => ({
  limit: 200, archived: false, usage: 'all', ...(cursor ? { cursor } : {}),
})

function invalidCursor(error: unknown) {
  const value = error as { details?: { reason?: string }; data?: { reason?: string; details?: { reason?: string } } } | null
  return (value?.details ?? value?.data?.details ?? value?.data)?.reason === 'library.invalid_cursor'
}

function createMediaCache(host: SettingsLibraryHost) {
  let snapshot: MediaSnapshot = { media: [], error: null, loading: true }
  let pages: MediaPage[] = []
  let cleanup: (() => void) | undefined
  // Bumped when the last listener leaves, so a read still in flight cannot write into a later subscription.
  let generation = 0
  let refreshing = false
  let fullRefresh = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const changed = new Set<string>()
  const listeners = new Set<() => void>()
  const set = (next: MediaSnapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const publish = (error: unknown = null) => {
    const media = new Map<string, LibraryAsset>()
    for (const page of pages) for (const item of page.items) if (!media.has(item.assetId)) media.set(item.assetId, item)
    set({ media: [...media.values()], error, loading: false })
  }
  const readPages = async (read: number) => {
    const result: MediaPage[] = []
    let cursor: string | undefined
    do {
      const page = await host.call('asset.list', mediaParams(cursor))
      if (read !== generation) return
      result.push({ ...(cursor ? { cursor } : {}), items: page.items })
      cursor = page.nextCursor
    } while (cursor)
    pages = result
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { void refresh() }, 300)
  }
  const refresh = async () => {
    if (refreshing) { schedule(); return }
    const read = generation
    const ids = [...changed]
    changed.clear()
    const affected = new Set(ids.map(id => pages.findIndex(page => page.items.some(item => item.assetId === id))))
    // After a failed read the pages may be outdated, so rereading only some of them must not clear the error.
    const all = fullRefresh || !!snapshot.error || affected.has(-1)
    fullRefresh = false
    refreshing = true
    try {
      if (all) await readPages(read)
      else {
        // The contract has no read-by-asset method, so retain the opaque page cursors.
        const results = await Promise.all([...affected].map(async index => ({
          index, page: await host.call('asset.list', mediaParams(pages[index]!.cursor)),
        })))
        if (read !== generation) return
        for (const { index, page } of results) pages[index] = { ...pages[index]!, items: page.items }
      }
      if (read === generation) publish()
    } catch (error) {
      if (read !== generation) return
      if (!all && invalidCursor(error)) { fullRefresh = true; schedule() }
      else publish(error)
    } finally {
      if (read === generation) {
        refreshing = false
        if (changed.size || fullRefresh) schedule()
      }
    }
  }
  const reload = () => {
    clearTimeout(timer)
    fullRefresh = true
    void refresh()
  }
  return {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      if (!cleanup) {
        const off = host.onEvent(event => {
          if (event.type !== 'asset.updated') return
          changed.add(event.entityId)
          schedule()
        })
        cleanup = () => {
          off()
          clearTimeout(timer)
          generation++
          changed.clear()
          fullRefresh = refreshing = false
          // Changes go unseen from here on, so nothing read so far may be merged into what the next consumer gets.
          pages = []
          snapshot = { media: [], error: null, loading: true }
        }
        reload()
      } else if (snapshot.error && !refreshing) {
        set({ ...snapshot, error: null, loading: true })
        reload()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) { cleanup?.(); cleanup = undefined }
      }
    },
  }
}

const mediaCaches = new WeakMap<SettingsLibraryHost, ReturnType<typeof createMediaCache>>()

export function useSettingMedia(host: SettingsLibraryHost) {
  let cache = mediaCaches.get(host)
  if (!cache) { cache = createMediaCache(host); mediaCaches.set(host, cache) }
  return useSyncExternalStore(cache.subscribe, cache.snapshot, cache.snapshot)
}

export function settingAssetUrl(host: SettingsLibraryHost, id: string) {
  return host.settingsAssetUrl?.(id) ?? ''
}
