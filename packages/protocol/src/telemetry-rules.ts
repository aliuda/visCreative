import { TELEMETRY_ERROR_CODES, TELEMETRY_ERROR_REASONS, TELEMETRY_LIMITS as LIMITS, type DurationBucket, type LengthBucket, type RetentionBucket, type TelemetryError, type TelemetryOutcome } from './telemetry'

// RFC 0063 rules both clients follow, the desktop daemon and the hosted page. Pure on purpose: releases can only be compared
// when a first exposure, a cap and an age mean the same everywhere.

const DAY_MS = 24 * 60 * 60_000

export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10)
const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS
export const daysBetween = (from: string, to: string) => Math.max(0, dayNumber(to) - dayNumber(from))
/** Rows created at or before this are past their 14 days. */
export const telemetryCutoff = (at: number) => at - LIMITS.queueDays * DAY_MS

/** ISO 8601 week of a UTC day, such as 2026-W53. */
export function isoWeek(day: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  // The week belongs to the year of its Thursday
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7))
  const year = date.getUTCFullYear()
  return `${year}-W${String(Math.ceil(((date.getTime() - Date.UTC(year, 0, 1)) / DAY_MS + 1) / 7)).padStart(2, '0')}`
}

export function retentionBucket(days: number): RetentionBucket {
  return days < 1 ? 'd0' : days < 7 ? 'd1_6' : days < 14 ? 'd7_13' : days < 30 ? 'd14_29' : days < 60 ? 'd30_59' : days < 90 ? 'd60_89' : 'gte_d90'
}
export function durationBucket(ms: number): DurationBucket {
  const s = ms / 1000
  return s < 1 ? 'lt_1s' : s < 3 ? '1_3s' : s < 10 ? '3_10s' : s < 30 ? '10_30s' : s < 60 ? '30_60s' : s < 180 ? '1_3m' : s < 600 ? '3_10m' : s < 1800 ? '10_30m' : 'gte_30m'
}
export function lengthBucket(ms: number): LengthBucket {
  const s = ms / 1000
  return s < 15 ? 'lt_15s' : s < 60 ? '15_60s' : s < 180 ? '1_3m' : s < 600 ? '3_10m' : 'gte_10m'
}

const codes = new Set<unknown>(TELEMETRY_ERROR_CODES)
const reasons = new Set<unknown>(TELEMETRY_ERROR_REASONS)
/** Exact matches only; message and params are never read, because they can quote anything. */
export function telemetryError(code: unknown, reason: unknown): TelemetryError {
  return {
    error_code: codes.has(code) ? code as NonNullable<TelemetryError['error_code']> : 'other',
    ...(reason === undefined || reason === null ? {} : { error_reason: reasons.has(reason) ? reason as NonNullable<TelemetryError['error_reason']> : 'other' }),
  }
}

/** What a profile remembers of one (app version, surface, operation) key. */
export type TelemetryFlag = {
  firstDay: string
  exposureEventId: string
  /** dead: the exposure row was refused, evicted or expired, so this key sends no more flags */
  exposure: 'pending' | 'acknowledged' | 'dead'
  affected: boolean
  block: number
  attempts: number
}

/** Counts one outcome against its key and says which flags its row carries. */
export function countOutcome(known: TelemetryFlag | undefined, eventId: string, outcome: TelemetryOutcome, day: string) {
  const before: TelemetryFlag = known ?? { firstDay: day, exposureEventId: eventId, exposure: 'pending', affected: false, block: 0, attempts: 0 }
  const age = daysBetween(before.firstDay, day)
  const block = Math.floor(age / LIMITS.capDays)
  const attempts = block === before.block ? before.attempts + 1 : 1
  const firstAffected = outcome === 'failed' && !before.affected && before.exposure !== 'dead'
  return {
    flag: { ...before, block, attempts, affected: before.affected || firstAffected } satisfies TelemetryFlag,
    firstExposed: !known, firstAffected,
    /** This failure may leave only once the server has its denominator */
    waits: firstAffected && known !== undefined && before.exposure === 'pending',
    age: Math.min(7, age), inCap: attempts <= LIMITS.capAttempts,
  }
}

/** The retention fields of `day_active`; `last` is the previous active day. */
export function activeDay(acquired: string, last: string | undefined, day: string) {
  const age = retentionBucket(daysBetween(acquired, day))
  return {
    acquired_week: isoWeek(acquired), age,
    first_in_week: last === undefined || isoWeek(last) !== isoWeek(day),
    first_in_month: last === undefined || last.slice(0, 7) !== day.slice(0, 7),
    first_in_bucket: last === undefined || retentionBucket(daysBetween(acquired, last)) !== age,
  }
}
