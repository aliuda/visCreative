// Issue #35: the monitoring rate is how fast the author watches, never how fast a clip plays. It lives in the
// playback clock only; clip speed in the document is untouched (I2).

export const MONITOR_RATES = [0.5, 1, 1.5, 2, 4] as const
export type MonitorRate = (typeof MONITOR_RATES)[number]

/** L steps forward through these while playing, like the shuttle of a deck */
const SHUTTLE_RATES = [1, 2, 4] as const

// HTMLMediaElement.playbackRate throws outside the range browsers implement (Chromium 1/16..16). Clip speed times
// monitoring rate stays inside it for every allowed speed, so the clamp only guards against future limits.
export const MEDIA_RATE_MIN = 0.0625
export const MEDIA_RATE_MAX = 16

export function isMonitorRate(value: unknown): value is MonitorRate {
  return MONITOR_RATES.includes(value as MonitorRate)
}

/** Rate after pressing L: paused starts at 1x; playing steps 1x -> 2x -> 4x and stays at 4x */
export function nextShuttleRate(rate: number, playing: boolean): MonitorRate {
  if (!playing) return 1
  return SHUTTLE_RATES.find(step => step > rate) ?? 4
}

/** The element rate that keeps a clip in step with the clock: its own speed composed with the monitoring rate */
export function mediaPlaybackRate(clipSpeed: number | undefined, monitorRate = 1): number {
  const rate = (clipSpeed ?? 1) * monitorRate
  if (!Number.isFinite(rate) || rate <= 0) return clipSpeed ?? 1
  return Math.min(MEDIA_RATE_MAX, Math.max(MEDIA_RATE_MIN, rate))
}

/** Label of a rate in the transport bar, such as 1.5× */
export function rateLabel(rate: number, format: (value: number) => string): string {
  return `${format(rate)}×`
}
