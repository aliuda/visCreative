import { activeDay, countOutcome, HostedTelemetryRow, TELEMETRY_LIMITS as LIMITS, TELEMETRY_SCHEMA_VERSION, telemetryCutoff, utcDay, type TelemetryFlag, type TelemetryOutcome } from '@vis/protocol'

// RFC 0063 Phase 1b: flags and queue of one browser, as plain data. telemetry-db.ts loads it, runs one function from here
// and stores the result, all inside one IndexedDB transaction, so a flag and its row are kept together or not at all.

export type HostedIdentity = { app_version: string; build_channel: 'preview' | 'release' }
export type QueuedRow = {
  seq: number
  eventId: string
  createdAt: number
  flagged: boolean
  bytes: number
  payload: string
  /** Waits until the first exposure of this key is acknowledged */
  gate?: string
}
export type HostedMeta = { generation: number; acquiredDay: string; acquiredVersion: string; cohort: 'fresh' | 'reset'; lastActiveDay?: string; nextSeq: number }
export type HostedState = { meta?: HostedMeta | undefined; flags: Map<string, TelemetryFlag>; rows: QueuedRow[] }
export type HostedOperation = { event: 'startup_finished' | 'connect_finished' | 'export_finished'; key: 'startup' | 'connect' | 'export'; outcome: TelemetryOutcome; props: Record<string, unknown> }

const bytesOf = (text: string) => new TextEncoder().encode(text).length

/**
 * The database belongs to one consent. What an earlier one left, because another tab wrote during a purge or a deletion was
 * refused, is dropped before anything reads it. `fresh` is only the first yes in this browser: whether it was used before is
 * recorded nowhere, so it is not claimed. Leftovers of another consent prove that it was not the first.
 */
export function openGeneration(state: HostedState, generation: number, version: string, cohort: 'fresh' | 'reset', at: number) {
  if (state.meta?.generation === generation) return
  const first = cohort === 'fresh' && !state.meta
  state.flags.clear()
  state.rows = []
  state.meta = { generation, acquiredDay: utcDay(at), acquiredVersion: version, cohort: first ? 'fresh' : 'reset', nextSeq: 1 }
}

/** An exposure the server will never count: nothing that depends on it may be sent, now or later. */
function kill(state: HostedState, eventId: string) {
  for (const [key, flag] of state.flags) {
    if (flag.exposureEventId !== eventId || flag.exposure !== 'pending') continue
    state.flags.set(key, { ...flag, exposure: 'dead' })
    state.rows = state.rows.flatMap(row => {
      if (row.gate !== key) return [row]
      const payload = { ...JSON.parse(row.payload), first_affected: false }
      if (!payload.in_cap) return []
      const text = JSON.stringify(payload)
      const { gate: _gate, ...rest } = row
      return [{ ...rest, payload: text, bytes: bytesOf(text), flagged: false }]
    })
  }
}
function drop(state: HostedState, row: QueuedRow) {
  state.rows = state.rows.filter(other => other.seq !== row.seq)
  kill(state, row.eventId)
}

const OPERATION = { startup_finished: 'startup', connect_finished: 'connect', export_finished: 'export' } as const
const keyOf = (version: string, operation: HostedOperation['key']) => `${version}|web_hosted|${operation}`

/** What a stored row really holds, or undefined. Everything beside the payload is worked out again. */
function restoreRow(state: HostedState, stored: Partial<QueuedRow>): QueuedRow | undefined {
  try {
    const { seq, createdAt } = stored as QueuedRow
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(createdAt)) return undefined
    const row = HostedTelemetryRow.parse(JSON.parse(stored.payload as string))
    if (row.occurred_day !== utcDay(createdAt)) return undefined
    // Written out again rather than passed on: text can hold a second value for a key, which parsing hides
    const payload = JSON.stringify(row)
    const bytes = bytesOf(payload)
    if (bytes > LIMITS.rowBytes) return undefined
    let gate: string | undefined
    if (row.event_name !== 'day_active' && row.first_affected && !row.first_exposed) {
      const key = keyOf(row.app_version, OPERATION[row.event_name])
      const exposure = state.flags.get(key)?.exposure
      if (exposure === 'pending') gate = key
      else if (exposure !== 'acknowledged') return undefined
    }
    const flagged = row.event_name !== 'day_active' && (row.first_exposed || row.first_affected)
    return { seq, eventId: row.event_id, createdAt, flagged, bytes, payload, ...(gate ? { gate } : {}) }
  } catch { return undefined }
}

/**
 * The database is a file of the browser, which can be damaged or edited, so nothing read from it is sent on trust. Rows the
 * event list does not allow are dropped, and an exposure that went with one is never waited for.
 */
export function restoreRows(state: HostedState) {
  state.rows = state.rows.flatMap(stored => {
    const row = restoreRow(state, stored)
    // The same object where nothing differs, so that it is not written again
    return !row ? [] : JSON.stringify(row) === JSON.stringify(stored) ? [stored] : [row]
  })
  state.meta!.nextSeq = Math.max(state.meta!.nextSeq, ...state.rows.map(row => row.seq + 1))
  const waiting = new Set(state.rows.map(row => row.eventId))
  for (const flag of [...state.flags.values()]) if (flag.exposure === 'pending' && !waiting.has(flag.exposureEventId)) kill(state, flag.exposureEventId)
}

/** Time alone ends a row's life, also while nothing could be sent. */
export function expire(state: HostedState, at: number) {
  for (const row of state.rows) if (row.createdAt <= telemetryCutoff(at)) drop(state, row)
}

function enqueue(state: HostedState, payload: Record<string, unknown>, at: number, gate?: string) {
  // The schema is the allow-list: a value it does not list is never stored
  const text = JSON.stringify(HostedTelemetryRow.parse(payload))
  const bytes = bytesOf(text)
  if (bytes > LIMITS.rowBytes) throw new Error('Telemetry row is too large')
  state.rows.push({ seq: state.meta!.nextSeq++, eventId: payload.event_id as string, createdAt: at, flagged: payload.first_exposed === true || payload.first_affected === true, bytes, payload: text, ...(gate ? { gate } : {}) })
  while (state.rows.length > LIMITS.hostedQueueRows || state.rows.reduce((sum, row) => sum + row.bytes, 0) > LIMITS.hostedQueueBytes) {
    drop(state, state.rows.find(row => !row.flagged) ?? state.rows[0]!)
  }
}
const base = (event: string, identity: HostedIdentity, eventId: string, at: number) => ({
  event_id: eventId, event_name: event, schema_version: TELEMETRY_SCHEMA_VERSION, occurred_day: utcDay(at), ...identity, client_surface: 'web_hosted', execution_host: 'hosted_canvas',
})

/** Eligibility needs no version check here: a hosted page has no daemon that could be of another release. */
export function reportOperation(state: HostedState, operation: HostedOperation, identity: HostedIdentity, eventId: string, at: number) {
  const key = keyOf(identity.app_version, operation.key)
  const { flag, firstExposed, firstAffected, waits, age, inCap } = countOutcome(state.flags.get(key), eventId, operation.outcome, utcDay(at))
  state.flags.set(key, flag)
  if (!firstExposed && !firstAffected && !inCap) return
  enqueue(state, {
    ...base(operation.event, identity, eventId, at), ...operation.props, outcome: operation.outcome,
    first_exposed: firstExposed, first_affected: firstAffected, exposure_age: age, in_cap: inCap,
  }, at, waits ? key : undefined)
}

export function reportActiveDay(state: HostedState, identity: HostedIdentity, eventId: string, at: number) {
  const meta = state.meta!
  const day = utcDay(at)
  if (meta.lastActiveDay !== undefined && meta.lastActiveDay >= day) return
  enqueue(state, { ...base('day_active', identity, eventId, at), acquired_version: meta.acquiredVersion, cohort_kind: meta.cohort, ...activeDay(meta.acquiredDay, meta.lastActiveDay, day) }, at)
  meta.lastActiveDay = day
}

/** The next rows to send, oldest first. A failure whose exposure is not acknowledged yet stays behind. */
export function nextBatch(state: HostedState, envelopeBytes: number, at: number): QueuedRow[] {
  const batch: QueuedRow[] = []
  let bytes = envelopeBytes
  for (const row of state.rows) {
    if (row.gate !== undefined || row.createdAt <= telemetryCutoff(at)) continue
    bytes += row.bytes + 1
    if (batch.length === LIMITS.batchRows || bytes > LIMITS.hostedBatchBytes) break
    batch.push(row)
  }
  return batch
}

export function settleRows(state: HostedState, results: readonly { eventId: string; stored: boolean }[]) {
  for (const { eventId, stored } of results) {
    // Another tab can have settled it already
    const row = state.rows.find(other => other.eventId === eventId)
    if (!row) continue
    if (!stored) { drop(state, row); continue }
    state.rows = state.rows.filter(other => other !== row)
    for (const [key, flag] of state.flags) {
      if (flag.exposureEventId !== eventId || flag.exposure !== 'pending') continue
      state.flags.set(key, { ...flag, exposure: 'acknowledged' })
      state.rows = state.rows.map(other => { if (other.gate !== key) return other; const { gate: _gate, ...free } = other; return free })
    }
  }
}

/** 410: nothing queued will ever be sent. The flags stay, because rows already delivered count this browser as exposed. */
export function discardRows(state: HostedState) {
  state.rows = []
  for (const [key, flag] of state.flags) if (flag.exposure === 'pending') state.flags.set(key, { ...flag, exposure: 'dead' })
}
