import { describe, expect, it } from 'vitest'
import { TIMELINE_LIMITS } from '@vis/protocol'
import { isMonitorRate, mediaPlaybackRate, MEDIA_RATE_MAX, MEDIA_RATE_MIN, MONITOR_RATES, nextShuttleRate, rateLabel } from './monitor-rate'

describe('issue #35 monitoring rate', () => {
  it('offers exactly 0.5x, 1x, 1.5x, 2x and 4x', () => {
    expect(MONITOR_RATES).toEqual([0.5, 1, 1.5, 2, 4])
    expect(isMonitorRate(1.5)).toBe(true)
    expect(isMonitorRate(3)).toBe(false)
    expect(isMonitorRate('2')).toBe(false)
    expect(rateLabel(1.5, String)).toBe('1.5×')
  })
  it('shuttles from pause to 1x and while playing to the next of 1x, 2x, 4x', () => {
    for (const rate of MONITOR_RATES) expect(nextShuttleRate(rate, false)).toBe(1)
    expect(MONITOR_RATES.map(rate => nextShuttleRate(rate, true))).toEqual([1, 2, 2, 4, 4])
  })
  it('I2: composes clip speed with the monitoring rate inside the browser playbackRate range', () => {
    expect(mediaPlaybackRate(undefined)).toBe(1)
    expect(mediaPlaybackRate(1.5, 2)).toBe(3)
    expect(mediaPlaybackRate(0.5, 0.5)).toBe(0.25)
    // Every allowed clip speed at every monitoring rate is representable without clamping
    for (const speed of [TIMELINE_LIMITS.minSpeed, TIMELINE_LIMITS.maxSpeed]) for (const rate of MONITOR_RATES) {
      const value = mediaPlaybackRate(speed, rate)
      expect(value).toBe(speed * rate)
      expect(value).toBeGreaterThanOrEqual(MEDIA_RATE_MIN)
      expect(value).toBeLessThanOrEqual(MEDIA_RATE_MAX)
    }
    expect(mediaPlaybackRate(4, 8)).toBe(MEDIA_RATE_MAX)
    expect(mediaPlaybackRate(0.25, 0.1)).toBe(MEDIA_RATE_MIN)
    expect(mediaPlaybackRate(2, Number.NaN)).toBe(2)
    expect(mediaPlaybackRate(2, 0)).toBe(2)
  })
})
