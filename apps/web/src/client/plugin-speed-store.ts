import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { Id, TurnSpeed, TurnTiming, TurnUsage, type PluginManifest, type PluginCatalog, type SpaceEvent } from '@vis/protocol'
import type { SpaceConnection } from './space'

// RFC 0067 §6: what the daemon measured, kept outside the app's view so that a new number redraws only the displays that show it.

export type SpeedMetric = 'speed.live' | 'speed.average' | 'latency.firstOutput' | 'usage.outputTokens' | 'time.active'
/** Why a figure is missing, said only when it is known */
export type SpeedReason = 'waiting' | 'unfinished' | 'noUsage' | 'partialUsage' | 'uncertainTiming' | 'shortTurn' | 'noLive' | 'noTokens'

type RunningTurn = {
  turnId: string
  live: number | null
  firstOutputMs?: number
  sawLive: boolean
  /** The store saw it begin, so a turn without a live number is known to have had none */
  whole: boolean
}
type FinishedTurn = TurnTiming & { turnId: string; completed: boolean; usage?: TurnUsage; live: 'seen' | 'none' | 'unknown' }
export type SessionSpeed = { active?: RunningTurn; last?: FinishedTurn }

/** The daemon sends one value a second and ends it itself; this covers a message that never came */
export const LIVE_EXPIRY_MS = 2500
const SHORT_TURN_MS = 500
const FINISHED_LIMIT = 32

const record = (value: unknown) => typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
export const parseTurnSpeed = (value: unknown) => TurnSpeed.safeParse(value).data
export const parseTurnTiming = (value: unknown) => TurnTiming.safeParse(value).data ?? {}

type Connection = Pick<SpaceConnection, 'getView' | 'subscribe' | 'onEvent' | 'onTurnSpeed'>

export function createSpeedStore(conn: Connection) {
  let project: string | undefined
  let sessions: ReturnType<Connection['getView']>['state']['sessions'] | undefined
  let lastSeq = 0
  let running = false
  let speeds = new Map<string, SessionSpeed>()
  const expiry = new Map<string, ReturnType<typeof setTimeout>>()
  const listeners = new Map<() => void, string | null>()
  const publish = () => { for (const listener of [...listeners.keys()]) listener() }

  // Completed entries are ordered by the most recent result. Keep any session a display still reads.
  function trimFinished() {
    if (speeds.size <= FINISHED_LIMIT) return
    const idle = [...speeds].filter(([, speed]) => !speed.active)
    let excess = idle.length - FINISHED_LIMIT
    if (excess <= 0) return
    const displayed = new Set(listeners.values())
    for (const [sessionId] of idle) {
      if (displayed.has(sessionId)) continue
      speeds.delete(sessionId)
      if (--excess === 0) break
    }
  }

  function hold(sessionId: string) {
    clearTimeout(expiry.get(sessionId))
    expiry.delete(sessionId)
  }
  function clear() {
    project = undefined
    sessions = undefined
    lastSeq = 0
    for (const sessionId of [...expiry.keys()]) hold(sessionId)
    if (!speeds.size) return
    speeds = new Map()
    publish()
  }
  function setLive(sessionId: string, active: RunningTurn, live: number | null) {
    hold(sessionId)
    speeds.set(sessionId, { ...speeds.get(sessionId), active: { ...active, live, sawLive: active.sawLive || live !== null } })
    if (live !== null) expiry.set(sessionId, setTimeout(() => {
      const current = speeds.get(sessionId)?.active
      if (current) { setLive(sessionId, current, null); publish() }
    }, LIVE_EXPIRY_MS))
  }

  /** Follows the open project and which turn each session runs. The view changes often, so it stops at the first equal reference. */
  function follow() {
    const view = conn.getView()
    if (view.status !== 'open' || !view.ready || view.space?.spaceId !== project) clear()
    if (view.status !== 'open' || !view.ready || !view.space || view.state.sessions === sessions) return
    const first = sessions === undefined
    project = view.space.spaceId
    sessions = view.state.sessions
    let changed = false
    for (const sessionId of speeds.keys()) {
      if (sessions.has(sessionId)) continue
      hold(sessionId)
      speeds.delete(sessionId)
      changed = true
    }
    for (const { sessionId, activeTurnId } of sessions.values()) {
      const { active, last } = speeds.get(sessionId) ?? {}
      if (activeTurnId === (active?.turnId ?? null)) continue
      // The event that ends a turn comes before the session says that it is idle again
      if (activeTurnId && activeTurnId === last?.turnId) continue
      hold(sessionId)
      if (activeTurnId) speeds.set(sessionId, { ...(last ? { last } : {}), active: { turnId: activeTurnId, live: null, sawLive: false, whole: !first } })
      else if (last) speeds.set(sessionId, { last })
      else speeds.delete(sessionId)
      changed = true
    }
    if (changed) { trimFinished(); publish() }
  }

  function onSpeed(params: unknown) {
    const message = parseTurnSpeed(params)
    if (!message || !sessions?.has(message.sessionId)) return
    const active = speeds.get(message.sessionId)?.active
    if (!active || active.turnId !== message.turnId) return
    const { sessionId, live, firstOutputMs } = message
    setLive(sessionId, firstOutputMs === undefined ? active : { ...active, firstOutputMs }, live)
    publish()
  }

  function onEvent(event: SpaceEvent) {
    if (event.type !== 'turn.stateChanged' || event.seq <= lastSeq) return
    lastSeq = event.seq
    const payload = record(event.payload)
    const turnId = Id.safeParse(payload?.turnId).data, status = payload?.status
    if (!turnId || (status !== 'completed' && status !== 'failed' && status !== 'interrupted')) return
    const sessionId = payload?.sessionId === undefined
      ? [...speeds].find(([, speed]) => speed.active?.turnId === turnId)?.[0]
      : Id.safeParse(payload.sessionId).data
    if (!sessionId || !sessions?.has(sessionId)) return
    const active = speeds.get(sessionId)?.active
    if (active && active.turnId !== turnId) return
    const usage = TurnUsage.safeParse(payload?.usage)
    hold(sessionId)
    speeds.delete(sessionId)
    speeds.set(sessionId, { last: {
      turnId, completed: status === 'completed',
      ...(usage.success ? { usage: usage.data } : {}),
      ...(active?.firstOutputMs === undefined ? {} : { firstOutputMs: active.firstOutputMs }),
      ...parseTurnTiming(payload?.timing),
      live: active?.sawLive ? 'seen' : active?.whole ? 'none' : 'unknown',
    } })
    trimFinished()
    publish()
  }

  return {
    /** Measures until the returned function is called. Turning the displays off forgets everything. */
    start() {
      if (running) throw new Error('The speed store is already running')
      running = true
      const stops = [conn.subscribe(follow), conn.onEvent?.(onEvent), conn.onTurnSpeed?.(onSpeed)]
      follow()
      return () => {
        for (const stop of stops) stop?.()
        running = false
        clear()
      }
    },
    subscribe(listener: () => void, sessionId: string | null = null) {
      listeners.set(listener, sessionId)
      return () => { listeners.delete(listener); trimFinished() }
    },
    getSession: (sessionId: string | null) => sessionId === null ? undefined : speeds.get(sessionId),
  }
}
export type SpeedStore = ReturnType<typeof createSpeedStore>

export function useSpeedStore(conn: Connection, enabled: boolean): SpeedStore {
  const store = useMemo(() => createSpeedStore(conn), [conn])
  useEffect(() => enabled ? store.start() : undefined, [store, enabled])
  return store
}

export function useSessionSpeed(store: SpeedStore, sessionId: string | null) {
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener, sessionId), [store, sessionId])
  return useSyncExternalStore(subscribe, () => store.getSession(sessionId))
}

const outputTokens = (last: FinishedTurn | undefined) => last?.usage && !last.usage.partial && last.usage.outputTokens > 0 ? last.usage.outputTokens : null

function averageProblem(last: FinishedTurn): SpeedReason | null {
  if (!last.completed) return 'unfinished'
  if (!last.usage) return 'noUsage'
  if (last.usage.partial) return 'partialUsage'
  if (last.usage.outputTokens === 0) return 'noUsage'
  if (last.activeMs === undefined) return 'uncertainTiming'
  return last.activeMs < SHORT_TURN_MS ? 'shortTurn' : null
}

/** Live speed and first output follow the running turn. The other figures exist only once a turn has ended, so they keep describing the last one. */
export function readMetric(speed: SessionSpeed | undefined, metric: SpeedMetric): number | null {
  const { active, last } = speed ?? {}
  switch (metric) {
    case 'speed.live': return active?.live ?? null
    case 'speed.average': return last && !averageProblem(last) ? 1000 * last.usage!.outputTokens / last.activeMs! : null
    case 'latency.firstOutput': return (active ?? last)?.firstOutputMs ?? null
    case 'usage.outputTokens': return outputTokens(last)
    case 'time.active': return last?.activeMs ?? null
  }
}

/** Reasons for the figures among these that are missing, in the order an author would ask */
export function missingReasons(speed: SessionSpeed | undefined, metrics: readonly SpeedMetric[]): SpeedReason[] {
  const { active, last } = speed ?? {}
  if (!last) return metrics.some(metric => readMetric(speed, metric) === null) ? ['waiting'] : []
  const reasons: SpeedReason[] = []
  const problem = averageProblem(last)
  if (metrics.includes('speed.live') && last.completed && last.live === 'none' && !active?.sawLive) reasons.push('noLive')
  if (problem && metrics.includes('speed.average')) reasons.push(problem)
  else if (metrics.includes('usage.outputTokens') && outputTokens(last) === null) reasons.push('noTokens')
  return reasons
}

const SWITCHES: Record<string, readonly SpeedMetric[]> = {
  'show-live': ['speed.live'],
  'show-average': ['speed.average'],
  'show-first-output': ['latency.firstOutput'],
  'show-tokens-time': ['usage.outputTokens', 'time.active'],
}

/** A plugin only declares these switches; what each one hides is decided here (RFC 0067 §2.1). Without a declaration nothing is hidden. */
export function hiddenMetrics(manifest: Pick<PluginManifest, 'id' | 'settings'>, config: PluginCatalog['config']): ReadonlySet<SpeedMetric> {
  const saved = Object.hasOwn(config, manifest.id) ? config[manifest.id]! : {}
  return new Set((manifest.settings ?? []).flatMap(field => {
    if (field.type !== 'boolean' || !Object.hasOwn(SWITCHES, field.key)) return []
    const value = Object.hasOwn(saved, field.key) ? saved[field.key] : field.default
    return value === false ? SWITCHES[field.key]! : []
  }))
}
