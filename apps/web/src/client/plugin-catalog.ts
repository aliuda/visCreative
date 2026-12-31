import { useMemo, useSyncExternalStore } from 'react'
import { PluginCatalog, type PluginSurface, type PluginView } from '@vis/protocol'
import { hiddenMetrics, type SpeedMetric } from './plugin-speed-store'
import type { PluginRuntime } from './plugin-views'
import type { SpaceConnection } from './space'

type Connection = Pick<SpaceConnection, 'rpc' | 'onNotification' | 'mediaUrl'>
type Snapshot = { catalog?: PluginCatalog; failed?: boolean }
const empty: Snapshot = {}
const idle = () => () => {}
const initial = () => empty

/** One catalog per local connection. A reconnect must earn availability again before the first read. */
export function pluginCatalog(conn: Connection, available: boolean) {
  if (!available || conn.mediaUrl) return
  let snapshot = empty
  let revision = -1
  let generation = 0
  let read = 0
  let failedAt = 0
  const listeners = new Set<() => void>()
  let unsubscribe: (() => void) | undefined
  const publish = (next: Snapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const refresh = async () => {
    if (!listeners.size) return
    const session = generation
    const attempt = ++read
    try {
      const result = PluginCatalog.parse(await conn.rpc.call('plugins.list', {}))
      if (session !== generation || attempt < failedAt || result.revision < revision) return
      revision = result.revision
      if (revision !== snapshot.catalog?.revision) publish({ catalog: result })
    } catch {
      // Stop displaying data we can no longer validate, without letting an older failure erase a later read.
      if (session === generation && attempt === read) {
        failedAt = attempt
        publish({ failed: true })
      }
    }
  }
  return {
    refresh,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) {
        unsubscribe = conn.onNotification?.(method => { if (method === 'events.pluginsChanged') void refresh() })
        void refresh()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        generation++
        unsubscribe?.()
      }
    },
  }
}

export function usePlugins(conn: Connection, available: boolean) {
  const client = useMemo(() => pluginCatalog(conn, available), [conn, available])
  const snapshot = useSyncExternalStore(client?.subscribe ?? idle, client?.getSnapshot ?? initial)
  return client ? { ...snapshot, refresh: client.refresh } : undefined
}
/** `monitor` lets a plugin's page say what its displays show right now, for the session that is open */
export type PluginSettingsState = NonNullable<ReturnType<typeof usePlugins>> & { monitor?: { runtime: PluginRuntime; sessionId: string | null } | undefined }

export function activePluginTheme(catalog: PluginCatalog | undefined) {
  const target = catalog?.placement.theme
  if (!target) return
  return catalog?.plugins.find(p => p.granted && p.manifest.id === target.plugin)
    ?.manifest.contributes.themes?.find(t => t.id === target.theme)
}

export type PlacedView = { plugin: string; view: PluginView; hidden: ReadonlySet<SpeedMetric> }

/** What the author put on a surface, in their order. A placement whose plugin is gone or not allowed shows nothing. */
export function placedViews(catalog: PluginCatalog | undefined, surface: PluginSurface): PlacedView[] {
  return catalog?.placement.surfaces[surface].flatMap(target => {
    const entry = catalog.plugins.find(plugin => plugin.granted && plugin.manifest.id === target.plugin)
    const view = entry?.manifest.contributes.views?.find(view => view.id === target.view)
    return entry && view?.surfaces[surface] ? [{ plugin: target.plugin, view, hidden: hiddenMetrics(entry.manifest, catalog.config) }] : []
  }) ?? []
}
