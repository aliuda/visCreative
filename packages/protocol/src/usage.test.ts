import { expect, it } from 'vitest'
import { NOTIFICATIONS, TransientEvent, TurnSpeed, TurnTiming, TurnUsage } from './index'

it('keeps speed numbers separate from streamed transcript text', () => {
  const event = { sessionId: 'session', turnId: 'turn', live: 1.25, firstOutputMs: 0 }
  expect(NOTIFICATIONS['events.turnSpeed']).toBe(TurnSpeed)
  expect(TurnSpeed.parse(event)).toEqual(event)
  expect(TurnSpeed.parse({ ...event, live: null }).live).toBeNull()
  expect(TransientEvent.safeParse(event).success).toBe(false)
  for (const patch of [{ live: 0 }, { live: -1 }, { live: Infinity }, { firstOutputMs: 0.5 }, { firstOutputMs: -1 },
    { delta: 'text' }, { sessionId: '' }, { turnId: '' }, { live: '3' }]) {
    expect(TurnSpeed.safeParse({ ...event, ...patch }).success).toBe(false)
  }
})

it('validates non-empty intervals separately from immutable reported usage', () => {
  for (const timing of [{ firstOutputMs: 0 }, { activeMs: 500 }, { activeMs: 1, firstOutputMs: 12 }]) {
    expect(TurnTiming.parse(timing)).toEqual(timing)
  }
  for (const bad of [{}, { activeMs: 0 }, { firstOutputMs: -1 }, { activeMs: 1.1 }, { activeMs: 1, live: 3 }]) {
    expect(TurnTiming.safeParse(bad).success).toBe(false)
  }
  const usage = { source: 'sdk', inputTokens: 20, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1, totalTokens: 21 }
  expect(TurnUsage.parse(usage)).toEqual(usage)
  expect(TurnUsage.safeParse({ ...usage, timing: { activeMs: 100 } }).success).toBe(false)
})
