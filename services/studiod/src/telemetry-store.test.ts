import { afterEach, expect, it } from 'vitest'
import { openTelemetryDb } from '@vis/storage'
import { daysBetween, isoWeek, retentionBucket, TELEMETRY_LIMITS, TelemetryRow, type TelemetryOutcome } from '@vis/protocol'
import { createTelemetryStore, type Identity, type Operation, type TelemetryStore } from './telemetry-store'

const DAY = 24 * 60 * 60_000
const START = Date.UTC(2026, 11, 28, 12)
const open: TelemetryStore[] = []
afterEach(() => { for (const store of open.splice(0)) store.close() })

function profile(generation = 1) {
  const store = createTelemetryStore(openTelemetryDb(':memory:'), { osPlatform: 'darwin', osVersionMajor: 15 })
  store.initialize(generation, () => ({ version: '0.1.0', cohort: 'fresh' }), START)
  open.push(store)
  return store
}
const identity = (version = '0.1.0', surface: string | null = 'desktop_mac'): Identity => ({ app_version: version, studiod_version: version, build_channel: 'release', ...(surface ? { client_surface: surface } : {}) })
const generation = (from = identity(), provider = 'openai'): Operation => ({
  event: 'generation_finished', key: 'generation', providerKey: `generation:${provider}`, identity: from,
  props: { kind: 'image', provider_class: 'vendor', provider, is_regenerate: false },
})
const run = (store: TelemetryStore, outcome: TelemetryOutcome, operation = generation(), at = START) => store.observe(operation, { outcome }, 1, at)
type Row = Extract<TelemetryRow, { event_name: 'generation_finished' }>
/** Sends everything that may be sent and answers each row. */
function drain(store: TelemetryStore, answer: (row: Row) => boolean = () => true): Row[] {
  const sent: Row[] = []
  for (;;) {
    const batch = store.batch(1, 100, START)
    if (!batch.length) return sent
    const rows = batch.map(entry => JSON.parse(entry.payload) as Row)
    for (const row of rows) TelemetryRow.parse(row)
    sent.push(...rows)
    store.settle(batch.map((entry, index) => ({ seq: entry.seq, stored: answer(rows[index]!) })))
  }
}

it('fixture 1: 99 profiles that succeed once and one that fails 1,000 times give 1/100 incidence and a 20/119 capped rate', () => {
  const server: Row[] = []
  for (let index = 0; index < 99; index++) {
    const store = profile()
    run(store, 'succeeded')
    server.push(...drain(store))
  }
  const looping = profile()
  for (let index = 0; index < 1000; index++) run(looping, 'failed')
  expect(looping.queued(START)).toBe(TELEMETRY_LIMITS.capAttempts)
  server.push(...drain(looping))
  const count = (test: (row: Row) => boolean) => server.filter(test).length
  expect([count(row => row.first_affected), count(row => row.first_exposed)]).toEqual([1, 100])
  expect([count(row => row.in_cap && row.outcome === 'failed'), count(row => row.in_cap)]).toEqual([20, 119])
  expect([count(row => row.provider_first_affected), count(row => row.provider_first_exposed)]).toEqual([1, 100])
})

it('fixture 2: flags count per release, a spanning job counts for the release that started it, and acquisition never moves', () => {
  const store = profile()
  run(store, 'succeeded')
  store.begin('job:spans', generation(), 1, START)
  // The app and daemon are 0.2.0 from here on
  const next = generation(identity('0.2.0'))
  run(store, 'succeeded', next, START + DAY)
  run(store, 'failed', next, START + DAY)
  store.finish('job:spans', () => ({ outcome: 'succeeded' }), START + DAY)
  store.dayActive(identity('0.2.0'), 1, START + DAY)
  const rows = drain(store) as TelemetryRow[]
  const of = (version: string) => rows.filter((row): row is Row => row.event_name === 'generation_finished' && row.app_version === version)
  const flags = (version: string) => [of(version).filter(row => row.first_exposed).length, of(version).filter(row => row.first_affected).length]
  expect(flags('0.1.0')).toEqual([1, 0])
  expect(flags('0.2.0')).toEqual([1, 1])
  expect(of('0.1.0').map(row => row.occurred_day)).toEqual(['2026-12-28', '2026-12-29'])
  expect(rows.find(row => row.event_name === 'day_active')).toMatchObject({ app_version: '0.2.0', acquired_version: '0.1.0', acquired_week: '2026-W53', cohort_kind: 'fresh', age: 'd1_6' })
})

it('holds a failure back until the server has its denominator, per flag pair', () => {
  const store = profile()
  run(store, 'succeeded')
  run(store, 'failed')
  const first = store.batch(1, 100, START)
  expect(first.map(entry => JSON.parse(entry.payload).outcome)).toEqual(['succeeded'])
  store.settle([{ seq: first[0]!.seq, stored: true }])
  expect(drain(store)).toMatchObject([{ outcome: 'failed', first_exposed: false, first_affected: true, provider_first_affected: true }])
  // Another provider: its first outcome is this failure, so its own pair needs no gate and the headline pair is spent
  run(store, 'failed', generation(identity(), 'kling'))
  expect(drain(store)).toMatchObject([{ first_affected: false, provider_first_exposed: true, provider_first_affected: true }])
})

it.each(['rejected', 'expired', 'evicted'] as const)('sends no more flags for a key whose exposure row was %s, but keeps the capped attempts', how => {
  const store = profile()
  run(store, 'succeeded')
  run(store, 'failed')
  let now = START
  const sent: Row[] = []
  if (how === 'rejected') store.settle([{ seq: store.batch(1, 100, START)[0]!.seq, stored: false }])
  if (how === 'expired') { store.sweep(now = START + TELEMETRY_LIMITS.queueDays * DAY); run(store, 'failed', generation(), now) }
  if (how === 'evicted') {
    // Only flagged rows are left in a full queue, so the oldest of them goes
    for (let index = 0; index <= TELEMETRY_LIMITS.queueRows; index++) run(store, 'cancelled', generation(identity(`1.0.${index}`)))
    expect(store.queued(START)).toBe(TELEMETRY_LIMITS.queueRows)
    sent.push(...drain(store))
  }
  run(store, 'failed', generation(), now)
  const rows = [...sent, ...drain(store)].filter(row => row.app_version === '0.1.0')
  expect(rows.length).toBeGreaterThan(0)
  expect(rows.some(row => row.first_exposed || row.first_affected || row.provider_first_exposed || row.provider_first_affected)).toBe(false)
  expect(rows.every(row => row.in_cap)).toBe(true)
})

it('keeps the queue within its limits and evicts rows without flags first', () => {
  const store = profile()
  run(store, 'succeeded')
  for (let index = 0; index < TELEMETRY_LIMITS.queueRows + 50; index++) {
    const surface = `${index % 7}.${Math.floor(index / 140)}.0`
    run(store, 'succeeded', generation(identity(surface)))
  }
  expect(store.queued(START)).toBeLessThanOrEqual(TELEMETRY_LIMITS.queueRows)
  const rows = drain(store)
  expect(rows.some(row => row.app_version === '0.1.0' && row.first_exposed)).toBe(true)
})

it('starts a new cap block every seven days and reports exposure age', () => {
  const store = profile()
  for (let index = 0; index < 25; index++) run(store, 'succeeded')
  expect(drain(store)).toHaveLength(20)
  run(store, 'failed', generation(), START + 6 * DAY)
  run(store, 'succeeded', generation(), START + 7 * DAY)
  run(store, 'succeeded', generation(), START + 40 * DAY)
  expect(drain(store).map(row => [row.exposure_age, row.in_cap, row.first_affected])).toEqual([[6, false, true], [7, true, false], [7, true, false]])
})

it('closes an operation once: unknown waits 72 hours, a missing end is not_observed after 14 days', () => {
  const store = profile()
  for (const id of ['resumes', 'stays', 'lost']) store.begin(id, generation(), 1, START)
  store.finish('never-started', () => ({ outcome: 'failed' }), START)
  store.hold('resumes', () => ({ outcome: 'unknown' }), START)
  store.hold('stays', () => ({ outcome: 'unknown' }), START)
  store.resume('resumes', START)
  store.sweep(START + TELEMETRY_LIMITS.unknownHoldMs - 1)
  expect(store.queued(START)).toBe(0)
  store.finish('resumes', () => ({ outcome: 'succeeded' }), START + DAY)
  store.finish('resumes', () => ({ outcome: 'cancelled' }), START + DAY)
  store.sweep(START + TELEMETRY_LIMITS.unknownHoldMs)
  store.sweep(START + 14 * DAY)
  expect(drain(store).map(row => row.outcome)).toEqual(['succeeded', 'unknown', 'not_observed'])
})

it('belongs to one consent: a new generation finds no row, flag, acquisition or activity of the old one', () => {
  const store = profile()
  run(store, 'succeeded')
  store.settle(store.batch(1, 100, START).map(({ seq }) => ({ seq, stored: true })))
  store.dayActive(identity(), 1, START)
  store.setupSnapshot(identity(), { vendor_provider: 'yes', ffmpeg: 'yes', agents: 'yes' }, 1, START)
  store.begin('open', generation(), 1, START)
  // The same consent again, as after a restart, keeps everything
  store.initialize(1, () => { throw new Error('acquisition is written once per consent') }, START)
  expect(store.queued(START)).toBe(2)
  const later = START + 40 * DAY
  store.initialize(2, () => ({ version: '0.4.0', cohort: 'reset' }), later)
  expect([store.queued(later), store.batch(1, 100, later)]).toEqual([0, []])
  store.finish('open', () => ({ outcome: 'succeeded' }), later)
  store.observe(generation(), { outcome: 'succeeded' }, 2, later)
  store.dayActive(identity('0.4.0'), 2, later)
  expect(store.batch(2, 100, later).map(entry => JSON.parse(entry.payload))).toMatchObject([
    { event_name: 'generation_finished', first_exposed: true, exposure_age: 0 },
    { event_name: 'day_active', acquired_version: '0.4.0', cohort_kind: 'reset', age: 'd0', first_in_week: true, first_in_month: true, first_in_bucket: true },
  ])
})

it('erases every table, for a file that then cannot be deleted', () => {
  const db = openTelemetryDb(':memory:')
  const store = createTelemetryStore(db, {})
  open.push(store)
  store.initialize(1, () => ({ version: '0.1.0', cohort: 'fresh' }), START)
  run(store, 'succeeded')
  run(store, 'failed')
  store.begin('open', generation(), 1, START)
  store.erase()
  const tables = db.$client.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'telemetry_%'").all() as { name: string }[]
  expect(tables.map(({ name }) => [name, db.$client.prepare(`SELECT count(*) AS n FROM ${name}`).get()])).toEqual(tables.map(({ name }) => [name, { n: 0 }]))
  expect(tables).toHaveLength(5)
})

it('keeps the 14-day and 72-hour deadlines whenever a row is read, without a flush in between', () => {
  const queueEnd = START + TELEMETRY_LIMITS.queueDays * DAY
  const queue = profile()
  run(queue, 'succeeded')
  expect([queue.queued(queueEnd - 1), queue.preview(queueEnd - 1).length, queue.batch(1, 100, queueEnd - 1).length]).toEqual([1, 1, 1])
  expect([queue.queued(queueEnd), queue.preview(queueEnd), queue.batch(1, 100, queueEnd)]).toEqual([0, [], []])
  const holdEnd = START + TELEMETRY_LIMITS.unknownHoldMs
  // What happens to an operation only after its deadline no longer changes the report
  for (const [name, late] of [
    ['finish', (store: TelemetryStore) => store.finish('op', () => ({ outcome: 'succeeded' }), holdEnd)],
    ['resume', (store: TelemetryStore) => { store.resume('op', holdEnd); store.finish('op', () => ({ outcome: 'succeeded' }), holdEnd) }],
    ['hold', (store: TelemetryStore) => store.hold('op', () => ({ outcome: 'unknown' }), holdEnd)],
  ] as const) {
    const store = profile()
    store.begin('op', generation(), 1, START)
    store.hold('op', () => ({ outcome: 'unknown' }), START)
    late(store)
    expect([name, store.preview(holdEnd).map(row => 'outcome' in row && row.outcome)]).toEqual([name, ['unknown']])
  }
  const lost = profile()
  lost.begin('op', generation(), 1, START)
  lost.finish('op', () => ({ outcome: 'succeeded' }), queueEnd)
  expect(lost.preview(queueEnd)).toMatchObject([{ outcome: 'not_observed' }])
  // Held late in its life: at 14 days it is still known to have ended as unknown
  const heldLate = profile()
  heldLate.begin('op', generation(), 1, START)
  heldLate.hold('op', () => ({ outcome: 'unknown' }), queueEnd - DAY)
  heldLate.sweep(queueEnd)
  expect(heldLate.preview(queueEnd)).toMatchObject([{ outcome: 'unknown' }])
})

it('reports an active day once, with retention flags of its own', () => {
  const store = profile()
  for (const at of [START, START + 1000, START + DAY, START + 4 * DAY, START + 7 * DAY]) store.dayActive(identity(), 1, at)
  store.dayActive(identity(), 1, START)
  const rows = drain(store) as unknown as Extract<TelemetryRow, { event_name: 'day_active' }>[]
  expect(rows.map(row => [row.occurred_day, row.age, row.first_in_week, row.first_in_month, row.first_in_bucket])).toEqual([
    ['2026-12-28', 'd0', true, true, true], ['2026-12-29', 'd1_6', false, false, true],
    ['2027-01-01', 'd1_6', false, true, false], ['2027-01-04', 'd7_13', true, false, true],
  ])
})

it('refuses to write a value the event list does not have', () => {
  const store = profile()
  expect(() => store.observe({ ...generation(), props: { ...generation().props, prompt: 'a secret prompt' } }, { outcome: 'failed' }, 1, START)).toThrow()
  expect(store.queued(START)).toBe(0)
})

it('computes ISO weeks, day distances and retention buckets', () => {
  expect(['2026-01-01', '2027-01-01', '2027-01-04', '2024-12-30'].map(isoWeek)).toEqual(['2026-W01', '2026-W53', '2027-W01', '2025-W01'])
  expect([daysBetween('2026-12-31', '2027-01-02'), daysBetween('2027-01-02', '2026-12-31')]).toEqual([2, 0])
  expect([0, 1, 6, 7, 13, 14, 30, 60, 90].map(retentionBucket)).toEqual(['d0', 'd1_6', 'd1_6', 'd7_13', 'd7_13', 'd14_29', 'd30_59', 'd60_89', 'gte_d90'])
})
