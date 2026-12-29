import { afterEach, beforeEach, expect, it } from 'vitest'
import { openTelemetryDb } from '@vis/storage'
import { TELEMETRY_LIMITS } from '@vis/protocol'
import { createTelemetrySender, type TelemetrySender } from './telemetry-sender'
import { createTelemetryStore, type TelemetryStore } from './telemetry-store'
import { telemetryServer, type TelemetryServer } from './testing/telemetry-server'

const START = Date.UTC(2026, 11, 28, 12)
const DAY = 24 * 60 * 60_000
let server: TelemetryServer
let store: TelemetryStore
let sender: TelemetrySender
let now: number
let disabled: string[]

beforeEach(async () => {
  now = START
  disabled = []
  server = await telemetryServer()
  store = createTelemetryStore(openTelemetryDb(':memory:'), {})
  store.initialize(0, () => ({ version: '0.1.0', cohort: 'fresh' }), now)
  sender = createTelemetrySender({
    endpoint: server.endpoint, fetch: (...args) => fetch(...args), now: () => now,
    sender: () => ({ app_version: '0.2.0', build_channel: 'release', client_surface: 'desktop_mac' }),
    batch: envelope => store.batch(0, envelope, now), settle: results => store.settle(results), disabled: version => { disabled.push(version) },
  })
})
afterEach(async () => { sender.abort(); store.close(); await server.close() })

/** One row per version, each a first exposure, so none waits for another */
function queue(count: number, from = 0) {
  for (let index = from; index < from + count; index++) store.observe({ event: 'project_operation_finished', key: 'open', identity: { app_version: `1.0.${index}`, studiod_version: `1.0.${index}`, build_channel: 'release', client_surface: 'desktop_mac' }, props: { op: 'open' } }, { outcome: 'succeeded' }, 0, now)
}

it('names the sending app, sends at most 50 rows at a time and nothing that identifies the request', async () => {
  queue(120)
  await sender.flush()
  expect(server.requests.map(request => request.rows.length)).toEqual([50, 50, 20])
  expect(JSON.parse(server.requests[0]!.body).sender).toEqual({ app_version: '0.2.0', build_channel: 'release', client_surface: 'desktop_mac' })
  for (const { headers } of server.requests) for (const name of ['origin', 'cookie', 'authorization', 'referer']) expect(headers[name]).toBeUndefined()
  expect([server.rows().length, store.queued(now)]).toEqual([120, 0])
})

it('fixture 5: rows survive 14 days without a server and arrive once, on their original day', async () => {
  queue(3)
  server.state.reply = () => ({ status: 503 })
  for (let day = 0; day < 14; day++) { await sender.flush(); now += DAY - 1 }
  expect(store.queued(now)).toBe(3)
  server.state.reply = undefined
  await sender.flush()
  expect(server.rows().map(row => row.occurred_day)).toEqual(['2026-12-28', '2026-12-28', '2026-12-28'])
  store.sweep(START + TELEMETRY_LIMITS.queueDays * DAY)
  expect(store.queued(now)).toBe(0)
})

it('fixture 5: a lost answer keeps the rows, and the retry stores nothing twice', async () => {
  queue(5)
  server.state.reply = () => 'lose_answer'
  await sender.flush()
  expect([server.rows().length, store.queued(now)]).toEqual([5, 5])
  server.state.reply = undefined
  now += 60_000
  await sender.flush()
  expect([server.rows().length, store.queued(now), server.requests.length]).toEqual([5, 0, 2])
})

it('fixture 5: one refused row in 50 costs only itself', async () => {
  queue(50)
  server.state.reject = row => row.app_version === '1.0.7'
  await sender.flush()
  expect([server.rows().length, store.queued(now), server.requests.length]).toEqual([49, 0, 1])
})

it.each([400, 413])('splits a batch refused with %i and drops only the row that fails alone', async status => {
  queue(50)
  server.state.reply = ({ rows }) => rows.some(row => row.app_version === '1.0.7') ? { status } : undefined
  await sender.flush()
  expect([server.rows().length, store.queued(now)]).toEqual([49, 0])
  expect(server.requests.at(-1)!.rows.length).toBeLessThan(50)
})

it.each([429, 500, 503, 403, 404, 302])('keeps every row after %i and backs off from one minute to six hours', async status => {
  queue(1)
  server.state.reply = () => ({ status, ...(status === 302 ? { headers: { location: '/elsewhere' } } : {}) })
  const waits: number[] = []
  for (let attempt = 0; attempt < 11; attempt++) {
    const before = server.requests.length
    let waited = 0
    while (server.requests.length === before) { await sender.flush(); if (server.requests.length === before) { now += 60_000; waited++ } }
    waits.push(waited)
  }
  expect(waits).toEqual([0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 360])
  expect(store.queued(now)).toBe(1)
  expect(server.requests.every(request => request.url === '/v1/app-events')).toBe(true)
})

it('obeys Retry-After when it is longer than the backoff', async () => {
  queue(1)
  server.state.reply = () => ({ status: 429, headers: { 'retry-after': '600' } })
  await sender.flush()
  server.state.reply = undefined
  now += 599_000
  await sender.flush()
  expect(server.requests).toHaveLength(1)
  now += 1000
  await sender.flush()
  expect(store.queued(now)).toBe(0)
})

it('reports a 410 for the version that sent, and stops', async () => {
  queue(60)
  server.state.reply = () => ({ status: 410 })
  await sender.flush()
  expect([disabled, server.requests.length]).toEqual([['0.2.0'], 1])
})

it.each(['not json', '{}', '{"results":[]}', '{"results":[{"index":99,"status":"stored"}]}', 'x'.repeat(70 * 1024)])('treats an answer that acknowledges nothing as no answer (%#)', async body => {
  queue(1)
  server.state.reply = () => ({ status: 200, body })
  await sender.flush()
  expect([store.queued(now), server.requests.length]).toEqual([1, 1])
})

it('runs one request at a time, and an aborted one changes nothing', async () => {
  queue(2)
  server.state.reply = () => 'hang'
  const first = sender.flush()
  await expect.poll(() => server.requests.length).toBe(1)
  await sender.flush()
  expect(server.requests).toHaveLength(1)
  sender.abort()
  await first
  expect(store.queued(now)).toBe(2)
})
