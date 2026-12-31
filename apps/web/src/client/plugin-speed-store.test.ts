import type { SpaceEvent } from '@vis/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { placedViews } from './plugin-catalog'
import { createSpeedStore, hiddenMetrics, LIVE_EXPIRY_MS, missingReasons, parseTurnSpeed, parseTurnTiming, readMetric, type SpeedMetric } from './plugin-speed-store'

const ALL: SpeedMetric[] = ['speed.live', 'speed.average', 'latency.firstOutput', 'usage.outputTokens', 'time.active']
const usage = { source: 'sdk', inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 300, totalTokens: 310 }

/** A connection that sends what the test tells it to, in the order the daemon does */
function host(sessions: Record<string, string | null> = { one: null }) {
  const views = new Set<() => void>(), events = new Set<(event: SpaceEvent) => void>(), speeds = new Set<(params: unknown) => void>()
  let seq = 0
  let view = { status: 'open', ready: true, space: { spaceId: 'a' }, state: { sessions: new Map(Object.entries(sessions).map(([sessionId, activeTurnId]) => [sessionId, { sessionId, activeTurnId }])) } }
  const set = (patch: object) => { view = { ...view, ...patch }; for (const listener of views) listener() }
  const listen = <T>(set: Set<T>) => (listener: T) => { set.add(listener); return () => { set.delete(listener) } }
  const conn = { getView: () => view, subscribe: listen(views), onEvent: listen(events), onTurnSpeed: listen(speeds) } as unknown as Parameters<typeof createSpeedStore>[0]
  const store = createSpeedStore(conn)
  const session = (sessionId: string, activeTurnId: string | null) => set({ state: { sessions: new Map(view.state.sessions).set(sessionId, { sessionId, activeTurnId }) } })
  const event = (payload: object, at = ++seq) => { for (const listener of events) listener({ seq: at, type: 'turn.stateChanged', entityType: 'turn', entityId: 'turn', payload }) }
  return {
    store, set, session, event, listeners: () => views.size + events.size + speeds.size,
    speed: (params: unknown) => { for (const listener of speeds) listener(params) },
    end: (turnId: string, payload: object = {}, sessionId = 'one') => { event({ turnId, status: 'completed', ...payload }); session(sessionId, null) },
    read: (metric: SpeedMetric, sessionId = 'one') => readMetric(store.getSession(sessionId), metric),
    why: (metrics = ALL, sessionId = 'one') => missingReasons(store.getSession(sessionId), metrics),
  }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('messages from the daemon', () => {
  it('accepts the shape of RFC 0067 §6.5 and drops everything else', () => {
    const message = { sessionId: 'one', turnId: 't', live: 42.5, firstOutputMs: 0 }
    expect(parseTurnSpeed(message)).toEqual(message)
    expect(parseTurnSpeed({ sessionId: 'one', turnId: 't', live: null })).toEqual({ sessionId: 'one', turnId: 't', live: null })
    for (const patch of [{ live: 0 }, { live: -1 }, { live: Infinity }, { live: '42' }, { live: undefined }, { turnId: '' }, { turnId: 't'.repeat(65) }, { sessionId: 's'.repeat(65) }, { text: 'extra' }, { sessionId: 1 }, { firstOutputMs: -1 }, { firstOutputMs: 1.5 }]) {
      expect(parseTurnSpeed({ ...message, ...patch }), JSON.stringify(patch)).toBeUndefined()
    }
    for (const value of [undefined, null, 'speed', []]) expect(parseTurnSpeed(value)).toBeUndefined()
  })

  it('accepts only complete protocol timing shapes, independently of usage', () => {
    expect(parseTurnTiming({ activeMs: 1200, firstOutputMs: 0 })).toEqual({ activeMs: 1200, firstOutputMs: 0 })
    expect(parseTurnTiming({ firstOutputMs: 80 })).toEqual({ firstOutputMs: 80 })
    expect(parseTurnTiming({ activeMs: 0, firstOutputMs: 80 })).toEqual({})
    expect(parseTurnTiming({ activeMs: 1200, extra: true })).toEqual({})
    expect(parseTurnTiming({ activeMs: '9' })).toEqual({})
    expect(parseTurnTiming(undefined)).toEqual({})
  })
})

describe('speed store', () => {
  it('shows a live number for the running turn only, and drops it on null or after 2.5 silent seconds', () => {
    const { store, session, speed, read } = host()
    store.start()
    session('one', 't1')
    speed({ sessionId: 'one', turnId: 't0', live: 9 })
    expect(read('speed.live')).toBeNull()
    speed({ sessionId: 'one', turnId: 't1', live: 42, firstOutputMs: 700 })
    expect([read('speed.live'), read('latency.firstOutput')]).toEqual([42, 700])
    vi.advanceTimersByTime(LIVE_EXPIRY_MS - 1)
    speed({ sessionId: 'one', turnId: 't1', live: 44 })
    vi.advanceTimersByTime(LIVE_EXPIRY_MS - 1)
    expect(read('speed.live')).toBe(44)
    vi.advanceTimersByTime(1)
    expect([read('speed.live'), read('latency.firstOutput')]).toEqual([null, 700])
    speed({ sessionId: 'one', turnId: 't1', live: 45 })
    speed({ sessionId: 'one', turnId: 't1', live: null })
    expect(read('speed.live')).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('computes the average of a finished turn and keeps it while the next one runs', () => {
    const { store, session, end, speed, read, why } = host()
    store.start()
    expect(why()).toEqual(['waiting'])
    session('one', 't1')
    speed({ sessionId: 'one', turnId: 't1', live: 40, firstOutputMs: 650 })
    end('t1', { usage, timing: { activeMs: 10_000 } })
    expect(ALL.map(metric => read(metric))).toEqual([null, 30, 650, 300, 10_000])
    expect(why()).toEqual([])
    session('one', 't2')
    speed({ sessionId: 'one', turnId: 't2', live: 50 })
    // The last turn's figures stay; first output is about the turn that runs, and it has none yet
    expect(ALL.map(metric => read(metric))).toEqual([50, 30, null, 300, 10_000])
  })

  it('ignores an event it has seen and never reopens a turn whose session has not gone idle yet', () => {
    const { store, session, event, read, set } = host({ one: null, two: null })
    store.start()
    session('one', 't1')
    event({ turnId: 't1', status: 'completed', usage, timing: { activeMs: 10_000 } }, 7)
    session('two', 't9')
    expect(store.getSession('one')!.active).toBeUndefined()
    event({ turnId: 't1', status: 'completed', usage, timing: { activeMs: 1000 }, sessionId: 'one' }, 7)
    event({ turnId: 't1', status: 'completed', usage, timing: { activeMs: 1000 }, sessionId: 'one' }, 6)
    expect(read('speed.average')).toBe(30)
    const before = store.getSession('one')
    set({})
    expect(store.getSession('one')).toBe(before)
  })

  it.each([
    ['unfinished', { status: 'interrupted', usage, timing: { activeMs: 9000 } }],
    ['noUsage', { timing: { activeMs: 9000 } }],
    ['noUsage', { usage: { ...usage, outputTokens: 0 }, timing: { activeMs: 9000 } }],
    ['noUsage', { usage: { ...usage, outputTokens: -1 }, timing: { activeMs: 9000 } }],
    ['partialUsage', { usage: { ...usage, partial: true }, timing: { activeMs: 9000 } }],
    ['uncertainTiming', { usage }],
    ['uncertainTiming', { usage, timing: { firstOutputMs: 80 } }],
    ['shortTurn', { usage, timing: { activeMs: 499 } }],
  ] as const)('says %s instead of guessing an average', (reason, payload) => {
    const { store, session, speed, end, read, why } = host()
    store.start()
    session('one', 't1')
    speed({ sessionId: 'one', turnId: 't1', live: 12 })
    end('t1', payload)
    expect(read('speed.average')).toBeNull()
    expect(why()).toEqual([reason])
    // A display without the average does not explain it
    expect(why(['speed.live', 'latency.firstOutput'])).toEqual([])
  })

  it('says that a turn had no live number only when it watched that turn from the start', () => {
    const complete = { usage, timing: { activeMs: 9000 } }
    const { store, session, end, why } = host({ one: 't0' })
    store.start()
    end('t0', complete)
    expect(why()).toEqual([])
    session('one', 't1')
    end('t1', complete)
    expect(why()).toEqual(['noLive'])
    expect(why(['speed.average'])).toEqual([])
  })

  it.each([
    ['another project opens', { space: { spaceId: 'b' }, ready: false }],
    ['the connection drops', { status: 'closed' }],
  ])('forgets everything when %s', (_, patch) => {
    const { store, session, speed, end, set } = host({ one: null, two: 't5' })
    store.start()
    session('one', 't1')
    end('t1', { usage, timing: { activeMs: 9000 } })
    speed({ sessionId: 'two', turnId: 't5', live: 20 })
    set(patch)
    expect([store.getSession('one'), store.getSession('two')]).toEqual([undefined, undefined])
    expect(vi.getTimerCount()).toBe(0)
    // A late number of the old turn changes nothing
    speed({ sessionId: 'two', turnId: 't5', live: 21 })
    expect(store.getSession('two')).toBeUndefined()
  })

  it('prunes finished and live sessions on a same-project snapshot and rejects late delivery', () => {
    const { store, set, speed, event } = host({ one: 't1', two: 't2' })
    store.start()
    const redraw = vi.fn()
    store.subscribe(redraw, 'two')
    event({ sessionId: 'one', turnId: 't1', status: 'completed', usage, timing: { activeMs: 500 } })
    speed({ sessionId: 'two', turnId: 't2', live: 33 })
    expect(store.getSession('one')?.last?.completed).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
    set({ state: { sessions: new Map() } })
    expect(vi.getTimerCount()).toBe(0)
    redraw.mockClear()
    speed({ sessionId: 'two', turnId: 't2', live: 44 })
    event({ sessionId: 'two', turnId: 't2', status: 'completed', usage, timing: { activeMs: 500 } })
    expect([store.getSession('one'), store.getSession('two')]).toEqual([undefined, undefined])
    expect(redraw).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps 32 recent completed sessions, protecting visible figures and running turns through churn', () => {
    const { store, session, event, speed } = host({ one: null, running: 'current' })
    store.start()
    const hide = store.subscribe(() => {}, 'one')
    speed({ sessionId: 'running', turnId: 'current', live: 42 })
    const finish = (sessionId: string) => {
      session(sessionId, null)
      event({ sessionId, turnId: 't-' + sessionId, status: 'completed', usage, timing: { activeMs: 500 } })
    }
    finish('one')
    const churn = Array.from({ length: 80 }, (_, i) => 'session-' + i)
    churn.forEach(finish)
    const retained = () => churn.filter(id => store.getSession(id)?.last)
    expect(retained()).toEqual(churn.slice(-31))
    expect(store.getSession('one')?.last?.turnId).toBe('t-one')
    expect(store.getSession('running')?.active?.live).toBe(42)
    hide()
    finish('next')
    expect(store.getSession('one')).toBeUndefined()
    expect(store.getSession('next')?.last?.completed).toBe(true)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('drops stale completions and invalid timing without losing independently valid token counts', () => {
    const { store, event, speed, read } = host({ one: 't2' })
    store.start()
    speed({ sessionId: 'one', turnId: 't2', live: 50 })
    event({ sessionId: 'one', turnId: 't1', status: 'completed', usage })
    expect(read('speed.live')).toBe(50)
    event({ sessionId: 'one', turnId: 't2', status: 'completed', usage, timing: { activeMs: 500, extra: 1 } })
    expect([read('speed.average'), read('usage.outputTokens')]).toEqual([null, 300])
  })

  it('explains only missing figures in the requested rows', () => {
    const { store, session, speed, end, why } = host()
    store.start()
    session('one', 't1')
    speed({ sessionId: 'one', turnId: 't1', live: 12, firstOutputMs: 0 })
    expect(why(['speed.live', 'latency.firstOutput'])).toEqual([])
    end('t1')
    expect(why(['usage.outputTokens'])).toEqual(['noTokens'])
    expect(why(['speed.average', 'usage.outputTokens'])).toEqual(['noUsage'])
  })

  it('listens only while a display is placed, and forgets when the last one is turned off', () => {
    const { store, session, speed, listeners } = host({ one: 't1' })
    expect(listeners()).toBe(0)
    const stop = store.start()
    speed({ sessionId: 'one', turnId: 't1', live: 20 })
    const redraw = vi.fn()
    store.subscribe(redraw)
    stop()
    expect(redraw).toHaveBeenCalledTimes(1)
    expect([listeners(), vi.getTimerCount(), store.getSession('one')]).toEqual([0, 0, undefined])
    session('one', 't2')
    expect(store.getSession('one')).toBeUndefined()
    store.start()()
  })
})

describe('declared switches', () => {
  const settings = ['show-live', 'show-average', 'show-first-output', 'show-tokens-time'].map(key => ({ key, type: 'boolean' as const, label: { en: key }, default: true }))

  it('hides what the author turned off and nothing a plugin did not declare', () => {
    const id = 'vis.output-speed'
    expect([...hiddenMetrics({ id, settings }, {})]).toEqual([])
    expect([...hiddenMetrics({ id, settings }, { [id]: { 'show-live': false, 'show-tokens-time': false } })]).toEqual(['speed.live', 'usage.outputTokens', 'time.active'])
    expect([...hiddenMetrics({ id, settings: [{ ...settings[1]!, default: false }] }, {})]).toEqual(['speed.average'])
    expect([...hiddenMetrics({ id }, { [id]: { 'show-live': false } })]).toEqual([])
    // Another plugin's saved values say nothing about this one
    expect([...hiddenMetrics({ id, settings }, { 'me.other': { 'show-live': false } })]).toEqual([])
  })

  it('places only views of allowed plugins that still declare the surface', () => {
    const plugin = (id: string, granted: boolean) => ({ granted, source: 'local', digest: `sha256:${'a'.repeat(64)}`, manifest: { id, settings, contributes: { views: [{ id: 'speed', name: { en: id }, surfaces: { 'sidebar.panel': { rows: ['speed.live'] } } }] } } })
    const target = (plugin: string, view = 'speed') => ({ plugin, view })
    const catalog = {
      config: { 'me.one': { 'show-live': false } }, plugins: [plugin('me.one', true), plugin('me.two', false)],
      placement: { surfaces: { 'chat.statusChip': [target('me.one')], 'canvas.hudChip': [], 'sidebar.panel': [target('me.one'), target('me.two'), target('me.gone'), target('me.one', 'gone')] } },
    } as unknown as Parameters<typeof placedViews>[0]
    expect(placedViews(catalog, 'sidebar.panel').map(({ plugin, hidden }) => [plugin, [...hidden]])).toEqual([['me.one', ['speed.live']]])
    expect(placedViews(catalog, 'chat.statusChip')).toEqual([])
    expect(placedViews(undefined, 'sidebar.panel')).toEqual([])
  })
})
