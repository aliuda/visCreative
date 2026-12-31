import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { PLUGIN_SURFACES, type PluginCatalog, type PluginSurface } from '@vis/protocol'
import { SlotErrorBoundary, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { MonitorChip, MonitorRows } from '@vis/workbench-ui'
import { pluginViewMessages } from './messages'
import { placedViews, type PlacedView } from './plugin-catalog'
import { missingReasons, readMetric, useSessionSpeed, useSpeedStore, type SpeedMetric, type SpeedStore } from './plugin-speed-store'
import type { SpaceConnection } from './space'

const SURFACES = Object.keys(PLUGIN_SURFACES) as PluginSurface[]

/** Displays that broke, by plugin and surface. A note belongs to one catalog revision: the next change in Settings tries the display again. */
export function createSlotFailures() {
  let failures: readonly { plugin: string; surface: PluginSurface; revision: number }[] = []
  const listeners = new Set<() => void>()
  return {
    report(plugin: string, surface: PluginSurface, revision: number) {
      failures = [...failures.filter(failure => failure.revision === revision && !(failure.plugin === plugin && failure.surface === surface)), { plugin, surface, revision }]
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot: () => failures,
  }
}

export type PluginRuntime = { speed: SpeedStore; failures: ReturnType<typeof createSlotFailures> }

/** One per connection. It measures only while a view that shows speed is placed somewhere. */
export function usePluginRuntime(conn: SpaceConnection, catalog: PluginCatalog | undefined): PluginRuntime {
  const measured = SURFACES.some(surface => placedViews(catalog, surface).length > 0)
  const speed = useSpeedStore(conn, measured)
  return useMemo(() => ({ speed, failures: createSlotFailures() }), [speed])
}

export function useSlotFailures(runtime: PluginRuntime, plugin: string, revision: number): PluginSurface[] {
  const failures = useSyncExternalStore(runtime.failures.subscribe, runtime.failures.getSnapshot)
  return failures.filter(failure => failure.plugin === plugin && failure.revision === revision).map(failure => failure.surface)
}

export function PluginSlot({ runtime, placed, surface, revision, children }: { runtime: PluginRuntime; placed: PlacedView; surface: PluginSurface; revision: number; children: ReactNode }) {
  return <SlotErrorBoundary resetKey={revision} onError={() => runtime.failures.report(placed.plugin, surface, revision)}>{children}</SlotErrorBoundary>
}

function useMetricText() {
  const m = useMessages(pluginViewMessages)
  const format = useFormat()
  const short = (value: number) => format.number(value < 10 ? Math.round(value * 10) / 10 : Math.round(value))
  return (metric: SpeedMetric, value: number): { amount: string; unit: string } => {
    switch (metric) {
      case 'speed.live': return { amount: m.approximate(short(value)), unit: m.perSecond }
      case 'speed.average': return { amount: short(value), unit: m.perSecond }
      case 'usage.outputTokens': return { amount: format.number(value), unit: m.tokens }
      case 'latency.firstOutput':
      case 'time.active': {
        if (value < 1000) return { amount: m.milliseconds(format.number(value)), unit: '' }
        // Rounded first, so 59.96 seconds is a minute and never "60 s"
        const seconds = Math.round(value / 100) / 10
        return { amount: seconds < 60 ? m.seconds(short(seconds)) : m.minutes(format.number(Math.floor(seconds / 60)), format.number(Math.floor(seconds % 60))), unit: '' }
      }
    }
  }
}

/** The figures a view asks for, less what the author turned off, and why any of them is missing */
export function SpeedRows({ store, sessionId, metrics, hidden }: { store: SpeedStore; sessionId: string | null; metrics: readonly SpeedMetric[]; hidden: ReadonlySet<SpeedMetric> }) {
  const m = useMessages(pluginViewMessages)
  const text = useMetricText()
  const speed = useSessionSpeed(store, sessionId)
  const shown = metrics.filter(metric => !hidden.has(metric))
  if (!shown.length) return <MonitorRows rows={[]} notes={[m.noRows]} />
  const labels: Record<SpeedMetric, string> = { 'speed.live': m.live, 'speed.average': m.average, 'latency.firstOutput': m.firstOutput, 'usage.outputTokens': m.outputTokens, 'time.active': speed?.last?.usage?.source === 'sdk' ? m.sdkTime : m.activeTime }
  return <MonitorRows notes={sessionId === null ? [m.noSession] : missingReasons(speed, shown).map(reason => m[reason])}
    rows={shown.map(metric => {
      const value = readMetric(speed, metric)
      const { amount, unit } = value === null ? { amount: '', unit: '' } : text(metric, value)
      return { key: metric, label: labels[metric], value: value === null ? null : `${amount} ${unit}`.trim() }
    })} />
}

function SpeedChip({ store, placed, surface, sessionId, suspended }: { store: SpeedStore; placed: PlacedView; surface: 'chat.statusChip' | 'canvas.hudChip'; sessionId: string | null; suspended: boolean }) {
  const { locale } = useLocale()
  const text = useMetricText()
  const speed = useSessionSpeed(store, sessionId)
  const { view, hidden } = placed
  const { live, idle } = view.surfaces[surface]!
  // Live speed and an average are never mixed: while a turn runs without a live number, the chip is away
  const metric = speed?.active ? live : idle
  const value = hidden.has(metric) ? null : readMetric(speed, metric)
  const rows = view.surfaces[PLUGIN_SURFACES[surface].popover]?.rows
  return <MonitorChip label={view.name[locale] ?? view.name.en} value={value === null ? null : text(metric, value)}
    placement={surface === 'chat.statusChip' ? 'below-end' : 'above-start'} suspended={suspended}>
    {rows ? <SpeedRows store={store} sessionId={sessionId} metrics={rows} hidden={hidden} /> : null}
  </MonitorChip>
}

/** One section for each view in the sidebar, or null when the author put none there */
export function usePluginPanels(runtime: PluginRuntime, catalog: PluginCatalog | undefined, sessionId: string | null): ReactNode {
  const { locale } = useLocale()
  return useMemo(() => {
    const views = placedViews(catalog, 'sidebar.panel')
    return catalog && views.length ? views.map(placed => <PluginSlot key={`${placed.plugin}/${placed.view.id}`} runtime={runtime} placed={placed} surface="sidebar.panel" revision={catalog.revision}>
      <section className="plugin-panel" aria-label={placed.view.name[locale] ?? placed.view.name.en}>
        <h3>{placed.view.name[locale] ?? placed.view.name.en}</h3>
        <SpeedRows store={runtime.speed} sessionId={sessionId} metrics={placed.view.surfaces['sidebar.panel']!.rows} hidden={placed.hidden} />
      </section>
    </PluginSlot>) : null
  }, [runtime, catalog, sessionId, locale])
}

/** One stable element per surface, so the host around it renders only when the author's choices or the open session change. */
export function usePluginChip(runtime: PluginRuntime, catalog: PluginCatalog | undefined, surface: 'chat.statusChip' | 'canvas.hudChip', sessionId: string | null, suspended: boolean): ReactNode {
  return useMemo(() => {
    const placed = placedViews(catalog, surface)[0]
    return catalog && placed ? <PluginSlot runtime={runtime} placed={placed} surface={surface} revision={catalog.revision}>
      <SpeedChip store={runtime.speed} placed={placed} surface={surface} sessionId={sessionId} suspended={suspended} />
    </PluginSlot> : null
  }, [runtime, catalog, surface, sessionId, suspended])
}
