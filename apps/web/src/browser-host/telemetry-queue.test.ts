import { HostedTelemetryRow, TELEMETRY_LIMITS as LIMITS, type TelemetryOutcome } from '@vis/protocol'
import { describe, expect, it } from 'vitest'
import { discardRows, expire, nextBatch, openGeneration, reportActiveDay, reportOperation, restoreRows, settleRows, type HostedState } from './telemetry-queue'

const DAY = 24 * 60 * 60_000
const START = Date.UTC(2026, 11, 28, 12)
const release = { app_version: '0.3.0', build_channel: 'release' } as const
const fresh = (generation = 0): HostedState => { const state: HostedState = { flags: new Map(), rows: [] }; openGeneration(state, generation, '0.3.0', 'fresh', START); return state }
const report = (state: HostedState, outcome: TelemetryOutcome, at = START, version = '0.3.0', key: 'connect' | 'export' = 'export') => reportOperation(state, {
  event: key === 'export' ? 'export_finished' : 'connect_finished', key, outcome, props: key === 'export' ? { format: 'mp4' } : { stage: 'socket', duration: '1_3s' },
}, { ...release, app_version: version }, crypto.randomUUID(), at)
const rows = (state: HostedState) => state.rows.map(row => HostedTelemetryRow.parse(JSON.parse(row.payload)) as any)
const send = (state: HostedState, stored = true, at = START) => {
  const batch = nextBatch(state, 100, at)
  settleRows(state, batch.map(({ eventId }) => ({ eventId, stored })))
  return batch.map(row => JSON.parse(row.payload))
}

it('writes rows the server takes, without a daemon version or a system', () => {
  const state = fresh()
  report(state, 'succeeded')
  expect(rows(state)[0]).toEqual({
    event_id: expect.any(String), event_name: 'export_finished', schema_version: 1, occurred_day: '2026-12-28', app_version: '0.3.0', build_channel: 'release',
    client_surface: 'web_hosted', execution_host: 'hosted_canvas', format: 'mp4', outcome: 'succeeded', first_exposed: true, first_affected: false, exposure_age: 0, in_cap: true,
  })
})

it('holds a first failure back until its first exposure is acknowledged', () => {
  const state = fresh()
  report(state, 'succeeded')
  report(state, 'failed')
  expect(send(state).map(row => row.outcome)).toEqual(['succeeded'])
  expect(send(state)).toMatchObject([{ outcome: 'failed', first_exposed: false, first_affected: true }])
  // One row can carry both and needs no gate
  const alone = fresh()
  report(alone, 'failed')
  expect(send(alone)).toMatchObject([{ first_exposed: true, first_affected: true }])
})

it.each(['rejected', 'expired', 'discarded'])('sends no more flags for a key whose exposure was %s', how => {
  const state = fresh()
  report(state, 'succeeded')
  report(state, 'failed')
  const at = how === 'expired' ? START + LIMITS.queueDays * DAY : START
  if (how === 'rejected') settleRows(state, [{ eventId: state.rows[0]!.eventId, stored: false }])
  if (how === 'expired') expire(state, at)
  if (how === 'discarded') discardRows(state)
  report(state, 'failed', at)
  const left = send(state, true, at)
  expect(left.length).toBeGreaterThan(0)
  expect(left.some(row => row.first_exposed || row.first_affected)).toBe(false)
})

it('caps attempts at 20 in a seven-day block, per key and release', () => {
  const state = fresh()
  for (let index = 0; index < 1000; index++) report(state, 'failed')
  expect(state.rows).toHaveLength(LIMITS.capAttempts)
  report(state, 'succeeded', START, '0.4.0')
  report(state, 'succeeded', START, '0.3.0', 'connect')
  report(state, 'succeeded', START + 7 * DAY)
  expect(rows(state).slice(LIMITS.capAttempts).map(row => [row.app_version, row.event_name, row.first_exposed, row.in_cap, row.exposure_age])).toEqual([
    ['0.4.0', 'export_finished', true, true, 0], ['0.3.0', 'connect_finished', true, true, 0], ['0.3.0', 'export_finished', false, true, 7],
  ])
})

it('stays within 500 rows and 512 KB, and gives up rows without a flag first', () => {
  const state = fresh()
  // One flagged row, then fifteen plain ones, for each of forty releases
  for (let version = 0; version < 40; version++) for (let index = 0; index < 16; index++) report(state, 'succeeded', START, `1.0.${version}`)
  expect(state.rows).toHaveLength(LIMITS.hostedQueueRows)
  expect(state.rows.filter(row => row.flagged)).toHaveLength(40)
  // Only flagged rows left: the oldest goes, and its key with it
  const flagged = fresh()
  for (let version = 0; version <= LIMITS.hostedQueueRows; version++) report(flagged, 'succeeded', START, `1.${Math.floor(version / 1000)}.${version % 1000}`)
  expect([flagged.rows.length, flagged.flags.get('1.0.0|web_hosted|export')!.exposure, flagged.flags.get('1.0.1|web_hosted|export')!.exposure]).toEqual([500, 'dead', 'pending'])
  // The size counts on its own
  const heavy = fresh()
  report(heavy, 'succeeded')
  heavy.rows = Array.from({ length: 100 }, (_, index) => ({ ...heavy.rows[0]!, seq: index + 1, eventId: String(index), flagged: index === 0, bytes: 6 * 1024 }))
  heavy.meta!.nextSeq = 101
  report(heavy, 'succeeded')
  expect(heavy.rows.reduce((sum, row) => sum + row.bytes, 0)).toBeLessThanOrEqual(LIMITS.hostedQueueBytes)
  expect(heavy.rows[0]!.eventId).toBe('0')
})

it('sends at most 50 rows and 32 KB at once, and nothing of 14 days', () => {
  const state = fresh()
  for (let version = 0; version < 120; version++) report(state, 'succeeded', START, `1.0.${version}`)
  const batch = nextBatch(state, 100, START)
  expect(batch.length).toBeLessThanOrEqual(50)
  state.rows = state.rows.map(row => ({ ...row, bytes: 1000 }))
  expect(nextBatch(state, 100, START)).toHaveLength(32)
  expect(nextBatch(state, 100, START + LIMITS.queueDays * DAY)).toEqual([])
})

it('belongs to one consent: another generation finds nothing of it', () => {
  const state = fresh(1)
  report(state, 'succeeded')
  reportActiveDay(state, release, crypto.randomUUID(), START)
  openGeneration(state, 1, '0.9.0', 'reset', START + 40 * DAY)
  expect([state.rows.length, state.meta!.acquiredVersion]).toEqual([2, '0.3.0'])
  openGeneration(state, 2, '0.4.0', 'reset', START + 40 * DAY)
  expect([state.rows, [...state.flags]]).toEqual([[], []])
  reportActiveDay(state, release, crypto.randomUUID(), START + 40 * DAY)
  expect(rows(state)).toMatchObject([{ acquired_version: '0.4.0', cohort_kind: 'reset', age: 'd0', first_in_week: true }])
})

it('counts an active day once', () => {
  const state = fresh()
  for (const at of [START, START + 1000, START + DAY, START]) reportActiveDay(state, release, crypto.randomUUID(), at)
  expect(rows(state).map(row => [row.occurred_day, row.age, row.first_in_bucket])).toEqual([['2026-12-28', 'd0', true], ['2026-12-29', 'd1_6', true]])
})

it('stores nothing the event list does not have', () => {
  const state = fresh()
  expect(() => reportOperation(state, { event: 'export_finished', key: 'export', outcome: 'failed', props: { format: 'mp4', title: 'My film' } }, release, crypto.randomUUID(), START)).toThrow()
  expect(state.rows).toEqual([])
})

describe('rows read back from the browser', () => {
  /** Three rows as the browser stores them: an exposure, a failure that waits for it, and an active day */
  const stored = () => {
    const state = fresh()
    report(state, 'succeeded')
    report(state, 'failed')
    reportActiveDay(state, release, crypto.randomUUID(), START)
    return state
  }
  const edit = (state: HostedState, index: number, change: object) => { state.rows[index] = { ...state.rows[index]!, ...change } }
  const payload = (state: HostedState, index: number, change: object) => JSON.stringify({ ...JSON.parse(state.rows[index]!.payload), ...change })

  it('leaves intact rows untouched, so nothing is written again', () => {
    const state = stored()
    const before = [...state.rows]
    restoreRows(state)
    expect(state.rows).toHaveLength(3)
    state.rows.forEach((row, index) => expect(row).toBe(before[index]))
    expect(state.flags.get('0.3.0|web_hosted|export')!.exposure).toBe('pending')
  })

  it.each<[string, (state: HostedState) => object]>([
    ['text that is not JSON', () => ({ payload: 'My film' })],
    ['no text at all', () => ({ payload: undefined })],
    ['an unknown field', state => ({ payload: payload(state, 2, { title: 'My film' }) })],
    ['a value outside the list', state => ({ payload: payload(state, 2, { acquired_version: 'My film' }) })],
    ['a row of the desktop app', state => ({ payload: payload(state, 2, { client_surface: 'desktop_mac' }) })],
    ['another day than it was made', () => ({ createdAt: START - 3 * DAY })],
    ['a time that is none', () => ({ createdAt: Infinity })],
    ['a place that is none', () => ({ seq: 1.5 })],
  ])('drops a row with %s and keeps the others', (_name, change) => {
    const state = stored()
    edit(state, 2, change(state))
    restoreRows(state)
    expect(rows(state).map(row => row.event_name)).toEqual(['export_finished', 'export_finished'])
    expect(JSON.stringify(state.rows)).not.toContain('My film')
  })

  it('writes the text out again, because a key given twice hides its first value from the check', () => {
    const state = stored()
    const { payload: text } = state.rows[0]!
    edit(state, 0, { payload: `{"format":"My film",${text.slice(1)}` })
    expect(HostedTelemetryRow.safeParse(JSON.parse(state.rows[0]!.payload)).success).toBe(true)
    restoreRows(state)
    expect(state.rows[0]!.payload).toBe(text)
  })

  it('counts the bytes itself and works out what else is stored beside the text', () => {
    const state = stored()
    const before = structuredClone(state.rows)
    for (const index of [0, 1, 2]) edit(state, index, { bytes: 1, flagged: index === 2, eventId: 'My film', gate: index === 1 ? undefined : 'My film' })
    restoreRows(state)
    expect(state.rows).toEqual(before)
    // A failure whose exposure is still waiting cannot be let out by taking its gate away
    expect(nextBatch(state, 100, START).map(row => row.seq)).toEqual([1, 3])
  })

  it('does not wait for an exposure that was dropped, nor send a failure nobody was exposed to', () => {
    const state = stored()
    edit(state, 0, { payload: '{}' })
    restoreRows(state)
    expect(state.flags.get('0.3.0|web_hosted|export')!.exposure).toBe('dead')
    expect(rows(state).map(row => [row.event_name, row.first_affected])).toEqual([['export_finished', false], ['day_active', undefined]])
    const lost = stored()
    lost.flags.clear()
    restoreRows(lost)
    expect(rows(lost).map(row => row.first_affected)).toEqual([false, undefined])
  })

  it('never gives a place in the queue twice', () => {
    const state = stored()
    state.meta!.nextSeq = 1
    restoreRows(state)
    report(state, 'succeeded')
    expect(state.rows.map(row => row.seq)).toEqual([1, 2, 3, 4])
  })
})

it('does not call a browser fresh that still holds the queue of another consent', () => {
  const state = fresh(1)
  openGeneration(state, 2, '0.3.0', 'fresh', START)
  expect(state.meta!.cohort).toBe('reset')
})
