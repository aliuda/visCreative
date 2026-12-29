import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONSENT_KEY, DISABLED_KEY, PACE_KEY } from './telemetry-consent'
import type { HostedStore } from './telemetry-db'
import type { HostedState } from './telemetry-queue'
import { browserTelemetry, createHostedTelemetry, type HostedTelemetryDeps } from './telemetry'

// RFC 0063 Phase 1b: several tabs of one browser share its storage, its database and one fake server.

const VERSION = '0.3.0'
const ENDPOINT = '/v1/app-events'
type Row = Record<string, any>
type Reply = { status: number; headers?: Record<string, string>; body?: string } | 'hang' | undefined

let map: Map<string, string>
let database: HostedState | undefined
let created: number
let refuseDeletion: boolean
/** Which changes of localStorage throw, as when it is full */
let refuseStorage: { set: boolean; remove: boolean }
/** Runs when a change is made but not committed yet; a throw keeps it from being committed */
let beforeCommit: (() => void) | undefined
let tabs: { listeners: Map<string, Set<(event: any) => void>>; storage: Storage }[]
let requests: { url: string; init: RequestInit; sender: Row; rows: Row[] }[]
let reply: (request: { rows: Row[] }) => Reply
let sendBeacon: ReturnType<typeof vi.fn>
const opened: { dispose(): void }[] = []

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 12) })
  map = new Map()
  database = undefined
  created = 0
  refuseDeletion = false
  beforeCommit = undefined
  refuseStorage = { set: false, remove: false }
  tabs = []
  requests = []
  reply = () => undefined
  sendBeacon = vi.fn()
  vi.stubGlobal('navigator', { sendBeacon })
})
afterEach(() => {
  for (const tab of opened.splice(0)) tab.dispose()
  // The one API that would carry the site's session cookie
  expect(sendBeacon).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** Commits a change whole or not at all, a moment later, like IndexedDB. */
function sharedStore(): HostedStore {
  return {
    async update(change) {
      await Promise.resolve()
      const draft: HostedState = database ? structuredClone(database) : { flags: new Map(), rows: [] }
      const value = change(draft)
      beforeCommit?.()
      if (!database) created++
      database = draft
      return value
    },
    async destroy() { await Promise.resolve(); if (!refuseDeletion) database = undefined },
  }
}
const settle = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve() }

function tab(over: Partial<HostedTelemetryDeps> & { site?: object } = {}) {
  const listeners = new Map<string, Set<(event: any) => void>>()
  const self = { listeners, storage: undefined as unknown as Storage }
  const tell = (key: string) => { for (const other of tabs) if (other !== self) for (const listener of other.listeners.get('storage') ?? []) listener({ key, storageArea: other.storage }) }
  self.storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem(key: string, value: string) {
      if (refuseStorage.set) throw new DOMException('full', 'QuotaExceededError')
      map.set(key, value)
      tell(key)
    },
    removeItem(key: string) {
      if (refuseStorage.remove) throw new DOMException('refused', 'SecurityError')
      if (map.delete(key)) tell(key)
    },
  } as Storage
  tabs.push(self)
  const target = {
    addEventListener: (name: string, listener: any) => { listeners.set(name, (listeners.get(name) ?? new Set()).add(listener)) },
    removeEventListener: (name: string, listener: any) => { listeners.get(name)?.delete(listener) },
  }
  const document = { visibilityState: 'visible', ...target }
  const top: any = { location: { origin: 'https://site.example' }, ...over.site }
  top.parent = top
  const { site: _site, ...deps } = over
  const telemetry = createHostedTelemetry({
    endpoint: ENDPOINT, version: VERSION, channel: 'release', storage: self.storage, store: sharedStore(), random: () => 0,
    win: { ...target, document, parent: top, location: { origin: 'https://site.example' } } as never,
    nav: { userAgent: 'Mozilla/5.0 Chrome/152.0.0.0' },
    fetch: (async (url: string, init: RequestInit) => {
      const { sender, rows } = JSON.parse(String(init.body))
      requests.push({ url, init, sender, rows })
      const answer = reply({ rows })
      if (answer === 'hang') return await new Promise((_resolve, reject) => { init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))) })
      if (answer) return new Response(answer.body ?? null, answer)
      return Response.json({ results: rows.map((_: Row, index: number) => ({ index, status: 'stored' })) })
    }) as never,
    ...deps,
  })
  opened.push(telemetry)
  const fire = (name: string, event: object = {}) => { for (const listener of listeners.get(name) ?? []) listener({ isTrusted: true, ...event }) }
  return { telemetry, storage: self.storage, fire, document, hide() { document.visibilityState = 'hidden'; fire('visibilitychange') } }
}
const film = { format: 'mp4', lengthMs: 20_000 } as const
const exportOk = { ...film, outcome: 'succeeded', durationMs: 0 } as const
const queued = () => database?.rows.map(row => JSON.parse(row.payload) as Row) ?? []
const agree = async (page: ReturnType<typeof tab>) => { await page.telemetry.choose(true); await settle() }

describe('nothing without a yes', () => {
  it('asks once, stores nothing while undecided, and stays off after a no', async () => {
    const page = tab()
    expect(page.telemetry.getView()).toMatchObject({ available: true, ask: true, state: 'off' })
    page.telemetry.exported(exportOk)
    page.fire('pointerdown')
    page.hide()
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([map.size, created, requests.length]).toEqual([0, 0, 0])
    await page.telemetry.choose(false)
    page.telemetry.exported(exportOk)
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([page.telemetry.getView().ask, [...map.keys()], created, requests.length]).toEqual([false, [CONSENT_KEY], 0, 0])
    expect(tab().telemetry.getView().ask).toBe(false)
  })

  it.each([
    ['Do Not Track', { nav: { userAgent: 'Chrome', doNotTrack: '1' } }], ['Global Privacy Control', { nav: { userAgent: 'Chrome', globalPrivacyControl: true } }],
  ])('%s: no question, no row and no request, also after an earlier yes, and an old queue goes', async (_name, over) => {
    const before = tab()
    await agree(before)
    before.telemetry.exported(exportOk)
    await settle()
    expect(queued()).toHaveLength(1)
    before.telemetry.dispose()
    const page = tab(over)
    await settle()
    expect(database).toBeUndefined()
    expect(page.telemetry.getView()).toMatchObject({ ask: false, state: 'privacy_signal', consent: { choice: true } })
    page.telemetry.exported(exportOk)
    page.fire('keydown')
    page.hide()
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([database, requests.length]).toEqual([undefined, 0])
    // Undecided and asked not to track: not even the question
    map.clear()
    expect(tab(over).telemetry.getView()).toMatchObject({ ask: false, state: 'privacy_signal' })
  })

  it.each<[string, (page: ReturnType<typeof tab>) => unknown]>([
    ['a write', page => page.telemetry.exported(exportOk)], ['a send', page => page.telemetry.flush()], ['the page being hidden', page => page.hide()],
    ['a click', page => page.fire('pointerdown')], ['the regular send', () => vi.advanceTimersByTimeAsync(15 * 60_000)],
  ])('a signal that is switched on while the page is open ends everything at %s', async (_name, next) => {
    const nav = { userAgent: 'Chrome', globalPrivacyControl: false }
    const page = tab({ nav })
    await agree(page)
    page.telemetry.exported(exportOk)
    page.fire('pointerdown')
    await settle()
    expect(queued()).toHaveLength(2)
    nav.globalPrivacyControl = true
    await next(page)
    await settle()
    expect([database, requests.length, page.telemetry.getView().state]).toEqual([undefined, 0, 'privacy_signal'])
    // Switched off again, it stays quiet until the page is loaded again
    nav.globalPrivacyControl = false
    page.telemetry.exported(exportOk)
    page.hide()
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([database, requests.length, page.telemetry.getView().state]).toEqual([undefined, 0, 'privacy_signal'])
  })

  it('a signal that is switched on during a request aborts it', async () => {
    const nav = { userAgent: 'Chrome', doNotTrack: '0' }
    const page = tab({ nav })
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => 'hang'
    const sending = page.telemetry.flush()
    await settle()
    nav.doNotTrack = '1'
    page.fire('keydown')
    await sending
    await settle()
    expect([requests.length, requests[0]!.init.signal!.aborted, database, [...map.keys()]]).toEqual([1, true, undefined, [CONSENT_KEY]])
  })

  it('a signal only the server saw empties the queue and ends collection, without a retry', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => ({ status: 403, body: JSON.stringify({ error: { code: 'privacy_signal' } }) })
    await page.telemetry.flush()
    await settle()
    page.telemetry.exported(exportOk)
    page.hide()
    await vi.advanceTimersByTimeAsync(7 * 60 * 60_000)
    expect([requests.length, database, page.telemetry.getView().state, [...map.keys()]]).toEqual([1, undefined, 'privacy_signal', [CONSENT_KEY]])
  })

  it.each([JSON.stringify({ error: { code: 'origin_forbidden' } }), '<html>', 'null'])('any other 403 is a refusal to try again later: %s', async body => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => ({ status: 403, body })
    await page.telemetry.flush()
    await page.telemetry.flush()
    expect([requests.length, queued().length, page.telemetry.getView().state]).toEqual([1, 1, 'on'])
  })

  it.each([
    ['inside the desktop app', { site: { visDesktop: {} } }], ['in an Electron window', { nav: { userAgent: 'Chrome/152 Electron/40.0.0' } }],
    ['a dev build', { channel: 'dev' }], ['a build without telemetry', { endpoint: '' }], ['a version outside the release grammar', { version: '0.3.0-nightly.1' }],
    ['blocked storage', { storage: undefined }], ['no database', { store: undefined }],
  ] as [string, Parameters<typeof tab>[0]][])('%s: neither asks nor collects, whatever this browser agreed to', async (_name, over) => {
    map.set(CONSENT_KEY, JSON.stringify({ choice: true, generation: 0, notice_version: 1 }))
    const page = tab(over)
    expect(page.telemetry.getView()).toMatchObject({ available: false, ask: false, state: 'off' })
    page.telemetry.startup('succeeded', 0)
    page.telemetry.exported(exportOk)
    page.fire('pointerdown')
    page.hide()
    await page.telemetry.choose(false)
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([created, requests.length, JSON.parse(map.get(CONSENT_KEY)!).choice]).toEqual([0, 0, true])
  })
})

describe('the four events', () => {
  it('reports what began after the yes, with listed values only', async () => {
    const page = tab()
    page.telemetry.startup('succeeded', 400)
    await vi.advanceTimersByTimeAsync(1000)
    await agree(page)
    page.telemetry.connected({ outcome: 'succeeded', stage: 'snapshot', durationMs: 900 })
    await settle()
    expect(queued()).toEqual([])
    // The next page load finds the yes
    const next = tab()
    await settle()
    next.telemetry.startup('succeeded', 400)
    next.telemetry.connected({ outcome: 'failed', stage: 'ticket', durationMs: 2000, errorCode: 'unavailable' })
    next.telemetry.exported({ ...film, outcome: 'failed', durationMs: 12_000, errorCode: 'media.timeout' })
    next.telemetry.exported({ ...film, format: 'm4a', outcome: 'failed', durationMs: 1000, errorCode: 'https://private.example/a', errorReason: 'My film' })
    next.telemetry.exported({ ...film, outcome: 'cancelled', durationMs: 1000, errorCode: 'media.cancelled' })
    next.fire('pointerdown', { isTrusted: false })
    next.fire('pointerdown')
    next.fire('keydown')
    await settle()
    expect(queued()).toMatchObject([
      { event_name: 'startup_finished', outcome: 'succeeded', duration: 'lt_1s', client_surface: 'web_hosted', execution_host: 'hosted_canvas', app_version: VERSION },
      { event_name: 'connect_finished', outcome: 'failed', stage: 'ticket', duration: '1_3s', error_code: 'unavailable', first_exposed: true, first_affected: true },
      { event_name: 'export_finished', outcome: 'failed', format: 'mp4', duration: '10_30s', length: '15_60s', error_code: 'media.timeout' },
      { event_name: 'export_finished', error_code: 'other', error_reason: 'other' },
      { event_name: 'export_finished', outcome: 'cancelled' },
      { event_name: 'day_active', cohort_kind: 'fresh', acquired_version: VERSION, age: 'd0' },
    ])
    expect(queued()[0]).not.toHaveProperty('studiod_version')
    expect(queued()[4]).not.toHaveProperty('error_code')
    expect(JSON.stringify(database!.rows)).not.toMatch(/private|film/)
  })
})

describe('sending', () => {
  it('uses fetch with keepalive and without cookies: 30 to 60 s after the first row, then every 15 minutes', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await vi.advanceTimersByTimeAsync(29_000)
    expect(requests).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2000)
    expect(requests).toHaveLength(1)
    const { url, init, sender, rows } = requests[0]!
    expect(url).toBe(ENDPOINT)
    expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', headers: { 'Content-Type': 'application/json' } })
    expect(sender).toEqual({ app_version: VERSION, build_channel: 'release', client_surface: 'web_hosted' })
    expect([rows.length, queued().length]).toEqual([1, 0])
    page.telemetry.exported(exportOk)
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests).toHaveLength(2)
  })

  it('sends one batch at once when the page is hidden, and not a second one on pagehide', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    page.hide()
    page.fire('pagehide')
    // Already on its way in the same turn: a closing page gets no other
    expect(requests).toHaveLength(1)
    expect(requests[0]!.init).toMatchObject({ keepalive: true, credentials: 'omit' })
    expect(String(requests[0]!.init.body).length).toBeLessThanOrEqual(32 * 1024)
    await settle()
    expect(queued()).toHaveLength(0)
  })

  it('keeps rows without an answer and sends the same IDs again after the backoff', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => ({ status: 503 })
    await page.telemetry.flush()
    await page.telemetry.flush()
    page.hide()
    expect([requests.length, queued().length]).toEqual([1, 1])
    const waits: number[] = []
    for (let attempt = 0; attempt < 10; attempt++) {
      const before = requests.length
      let minutes = 0
      while (requests.length === before) { vi.setSystemTime(Date.now() + 60_000); minutes++; await page.telemetry.flush() }
      waits.push(minutes)
    }
    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 360])
    reply = () => undefined
    vi.setSystemTime(Date.now() + 6 * 60 * 60_000)
    await page.telemetry.flush()
    expect(new Set(requests.map(request => request.rows[0]!.event_id)).size).toBe(1)
    expect(queued()).toHaveLength(0)
  })

  it('obeys Retry-After, and a hanging request ends after five seconds', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => ({ status: 429, headers: { 'retry-after': '600' } })
    await page.telemetry.flush()
    vi.setSystemTime(Date.now() + 599_000)
    await page.telemetry.flush()
    expect(requests).toHaveLength(1)
    vi.setSystemTime(Date.now() + 1000)
    reply = () => 'hang'
    const waiting = page.telemetry.flush()
    await vi.advanceTimersByTimeAsync(5000)
    await waiting
    expect([requests.length, queued().length]).toEqual([2, 1])
  })

  it.each([400, 413])('splits a batch refused with %i and gives up only the row that fails alone', async status => {
    const page = tab()
    await agree(page)
    for (let index = 0; index < 8; index++) { page.telemetry.exported(exportOk); await settle() }
    const bad = queued()[5]!.event_id
    const stored: string[] = []
    reply = ({ rows }) => { if (rows.some(row => row.event_id === bad)) return { status }; stored.push(...rows.map(row => row.event_id)); return undefined }
    await page.telemetry.flush()
    expect([stored.length, queued().length, stored.includes(bad)]).toEqual([7, 0, false])
  })

  it('sends a row that was still being written when the page was hidden', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.startup('succeeded', 0)
    await settle()
    // The export ends and the person closes the tab: the first batch cannot hold the row yet
    page.telemetry.exported(exportOk)
    page.hide()
    await settle()
    expect(requests.map(request => request.rows.map(row => row.event_name))).toEqual([['startup_finished'], ['export_finished']])
    expect(queued()).toEqual([])
    // Nothing under way, nothing more to say
    page.hide()
    await settle()
    expect(requests).toHaveLength(2)
  })

  it('does not send that row when the consent ends in between', async () => {
    const page = tab()
    const other = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    page.hide()
    const withdrawn = other.telemetry.choose(false)
    await settle()
    await withdrawn
    expect(requests).toEqual([])
    expect(database).toBeUndefined()
  })

  it('deletes stored, duplicate and rejected rows alike, and holds a failure until its exposure is acknowledged', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    page.telemetry.exported({ ...film, outcome: 'failed', durationMs: 0, errorCode: 'media.timeout' })
    await settle()
    const seen: Row[][] = []
    reply = ({ rows }) => { seen.push(rows); return { status: 200, body: JSON.stringify({ results: rows.map((_, index) => ({ index, status: 'duplicate' })) }) } }
    await page.telemetry.flush()
    expect(seen.map(rows => rows.map(row => [row.first_exposed, row.first_affected]))).toEqual([[[true, false]], [[false, true]]])
    expect(queued()).toHaveLength(0)
  })

  it('a 410 empties the queue and keeps this version off in every tab, through off and on, until the version changes', async () => {
    const page = tab()
    await agree(page)
    const other = tab()
    await settle()
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => ({ status: 410 })
    await page.telemetry.flush()
    expect([queued(), map.get(DISABLED_KEY)]).toEqual([[], VERSION])
    for (const each of [page, other]) expect(each.telemetry.getView().state).toBe('version_disabled')
    await page.telemetry.choose(false)
    await agree(page)
    reply = () => undefined
    for (const each of [page, other, tab()]) { each.telemetry.exported(exportOk); each.fire('pointerdown'); each.hide(); await settle(); await each.telemetry.flush() }
    expect([requests.length, queued(), page.telemetry.getView().state]).toEqual([1, [], 'version_disabled'])
    const updated = tab({ version: '0.3.1' })
    await settle()
    updated.telemetry.exported(exportOk)
    await settle()
    await updated.telemetry.flush()
    expect(requests.at(-1)!.sender.app_version).toBe('0.3.1')
  })

  it('lets one tab send at a time where the browser has locks', async () => {
    const request = vi.fn(async (_name: string, _options: unknown, run: (lock: unknown) => Promise<void>) => run(null))
    const page = tab({ nav: { userAgent: 'Chrome', locks: { request } as never } })
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    await page.telemetry.flush()
    expect([requests.length, request.mock.calls[0]!.slice(0, 2)]).toEqual([0, ['vis-telemetry-send', { ifAvailable: true }]])
    request.mockImplementation(async (_name, _options, run) => run({}))
    await page.telemetry.flush()
    expect(requests).toHaveLength(1)
  })
})

describe('several tabs, one pace', () => {
  const withRow = async (count: number) => {
    const pages = Array.from({ length: count }, () => tab())
    await agree(pages[0]!)
    pages[0]!.telemetry.exported(exportOk)
    await settle()
    // Every tab has the row in its copy
    for (const page of pages) await page.telemetry.queued()
    return pages as [ReturnType<typeof tab>, ReturnType<typeof tab>, ReturnType<typeof tab>]
  }

  it('sends a row once when all tabs are closed together', async () => {
    const pages = await withRow(3)
    for (const page of pages) { page.hide(); page.fire('pagehide') }
    expect(requests).toHaveLength(1)
    await settle()
    expect([requests.length, queued(), map.has(PACE_KEY)]).toEqual([1, [], false])
  })

  it('does not send again from an old copy what another tab delivered', async () => {
    const [a, b, c] = await withRow(3)
    a.hide()
    await settle()
    b.hide()
    await c.telemetry.flush()
    await settle()
    expect(requests).toHaveLength(1)
    b.telemetry.exported(exportOk)
    await settle()
    b.hide()
    expect(requests).toHaveLength(2)
  })

  it('all of them wait as long as the server asked one of them, also a tab opened later', async () => {
    const [a, b] = await withRow(2)
    reply = () => ({ status: 429, headers: { 'retry-after': '600' } })
    await a.telemetry.flush()
    const everyone = async () => { for (const page of [a, b, late]) { page.hide(); await page.telemetry.flush() }; await settle() }
    const late = tab()
    await settle()
    vi.setSystemTime(Date.now() + 599_000)
    await everyone()
    expect([requests.length, queued().length]).toEqual([1, 1])
    // The next refusal doubles the wait of the last, whichever tab hears it
    reply = () => ({ status: 503 })
    vi.setSystemTime(Date.now() + 1000)
    await b.telemetry.flush()
    expect([requests.length, JSON.parse(map.get(PACE_KEY)!)]).toEqual([2, { busyUntil: 0, notBefore: Date.now() + 120_000, backoff: 120_000 }])
    vi.setSystemTime(Date.now() + 119_000)
    await everyone()
    expect(requests).toHaveLength(2)
    vi.setSystemTime(Date.now() + 1000)
    reply = () => undefined
    await everyone()
    expect([requests.length, queued(), map.has(PACE_KEY)]).toEqual([3, [], false])
  })

  it('leaves the rows of a closing tab in the queue while another one sends, and does not wait for a tab that is gone', async () => {
    const [a, b] = await withRow(2)
    reply = () => 'hang'
    const sending = a.telemetry.flush()
    await settle()
    b.telemetry.exported(exportOk)
    await settle()
    b.hide()
    expect([requests.length, queued().length]).toEqual([1, 2])
    a.telemetry.dispose()
    await sending
    // As when the browser ends the sending tab without a word
    map.set(PACE_KEY, JSON.stringify({ busyUntil: Date.now() + 5000, notBefore: 0, backoff: 0 }))
    reply = () => undefined
    await b.telemetry.flush()
    expect(requests).toHaveLength(1)
    vi.setSystemTime(Date.now() + 5000)
    await b.telemetry.flush()
    expect([requests.length, requests[1]!.rows.length, queued()]).toEqual([2, 2, []])
  })

  it('keeps its own backoff when the browser has no room for it, and through off and on', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => ({ status: 503 })
    refuseStorage.set = true
    await page.telemetry.flush()
    await page.telemetry.flush()
    page.hide()
    expect([requests.length, map.has(PACE_KEY)]).toEqual([1, false])
    refuseStorage.set = false
    await page.telemetry.choose(false)
    expect([...map.keys()]).toEqual([CONSENT_KEY])
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    await page.telemetry.flush()
    expect(requests).toHaveLength(1)
    vi.setSystemTime(Date.now() + 60_000)
    await page.telemetry.flush()
    expect(requests).toHaveLength(2)
  })

  it('is not held up by a time no backoff could have set', async () => {
    const [page] = await withRow(1)
    map.set(PACE_KEY, JSON.stringify({ busyUntil: Date.now() + 10 ** 9, notBefore: Date.now() + 10 ** 11, backoff: 10 ** 11 }))
    await page.telemetry.flush()
    expect([requests.length, queued()]).toEqual([1, []])
  })
})

describe('what comes back from the database', () => {
  it('never sends or shows a row that was damaged or edited there', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    page.telemetry.startup('succeeded', 0)
    page.fire('pointerdown')
    await settle()
    page.telemetry.dispose()
    const [first, second] = database!.rows as [HostedState['rows'][number], HostedState['rows'][number]]
    first.payload = first.payload.replace('"mp4"', '"My film"')
    second.payload = `{"outcome":"My film",${second.payload.slice(1)}`
    second.bytes = 1
    const next = tab()
    await settle()
    expect((await next.telemetry.queued()).rows.map(row => row.event_name)).toEqual(['startup_finished', 'day_active'])
    next.hide()
    await settle()
    expect(requests.map(request => request.rows.map(row => row.event_name))).toEqual([['startup_finished', 'day_active']])
    expect(String(requests[0]!.init.body)).not.toContain('My film')
    expect(queued()).toEqual([])
  })

  it('sends only what was committed', async () => {
    const page = tab()
    await agree(page)
    beforeCommit = () => { page.hide(); throw new DOMException('full', 'QuotaExceededError') }
    page.telemetry.exported(exportOk)
    await settle()
    expect([requests.length, queued(), page.telemetry.getView().state]).toEqual([0, [], 'failed'])
  })
})

describe('turning it off, in every tab', () => {
  it.each([
    ['there is no room for the no', { set: true, remove: false }, 'off', null], ['the yes cannot be removed either', { set: true, remove: true }, 'not_saved', true],
  ] as const)('ends at once although %s', async (_name, refused, state, left) => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    reply = () => 'hang'
    const sending = page.telemetry.flush()
    await settle()
    refuseStorage = refused
    await page.telemetry.choose(false)
    await sending
    expect([requests.length, requests[0]!.init.signal!.aborted, database]).toEqual([1, true, undefined])
    expect(page.telemetry.getView()).toMatchObject({ ask: false, state, consent: { choice: left === null ? null : false } })
    expect(map.has(CONSENT_KEY) ? JSON.parse(map.get(CONSENT_KEY)!).choice : null).toBe(left)
    page.telemetry.exported(exportOk)
    page.fire('pointerdown')
    page.hide()
    await page.telemetry.flush()
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([requests.length, database]).toEqual([1, undefined])
    // A new yes that can be stored starts from nothing
    refuseStorage = { set: false, remove: false }
    reply = () => undefined
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    expect([page.telemetry.getView().state, queued().length]).toEqual(['on', 1])
  })

  it('a no without room for it stops the other tabs too', async () => {
    const [a, b] = [tab(), tab()]
    await agree(a)
    b.telemetry.exported(exportOk)
    await settle()
    refuseStorage.set = true
    await a.telemetry.choose(false)
    b.telemetry.exported(exportOk)
    b.hide()
    await settle()
    expect([requests.length, database, b.telemetry.getView().state]).toEqual([0, undefined, 'off'])
  })

  it('a yes that cannot be stored collects nothing', async () => {
    const page = tab()
    refuseStorage.set = true
    await expect(page.telemetry.choose(true)).rejects.toThrow('full')
    page.telemetry.exported(exportOk)
    await settle()
    expect([created, page.telemetry.getView()]).toMatchObject([0, { ask: true, state: 'off' }])
  })

  it('a queue whose consent record is gone and whose deletion failed never passes to the next yes', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    await settle()
    page.telemetry.dispose()
    const { generation } = database!.meta!
    map.clear()
    refuseDeletion = true
    const next = tab()
    await settle()
    expect([next.telemetry.getView().ask, queued().length]).toEqual([true, 1])
    await agree(next)
    expect([queued(), database!.meta!.generation === generation, database!.meta!.cohort]).toEqual([[], false, 'reset'])
    next.hide()
    await settle()
    expect(requests).toEqual([])
  })

  it('the storage event stops another tab at once: request aborted, rows gone, nothing new', async () => {
    const [a, b] = [tab(), tab()]
    await agree(a)
    expect(b.telemetry.getView()).toMatchObject({ ask: false, state: 'on' })
    b.telemetry.exported(exportOk)
    await settle()
    reply = () => 'hang'
    const sending = b.telemetry.flush()
    await settle()
    expect(requests).toHaveLength(1)
    await a.telemetry.choose(false)
    expect(requests[0]!.init.signal!.aborted).toBe(true)
    await sending
    expect([b.telemetry.getView().state, database]).toEqual(['off', undefined])
    b.telemetry.exported(exportOk)
    b.fire('pointerdown')
    b.hide()
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect([requests.length, database]).toEqual([1, undefined])
  })

  it('a tab that has not heard of it yet still neither writes nor sends', async () => {
    const [a, b] = [tab(), tab()]
    await agree(a)
    b.telemetry.exported(exportOk)
    await settle()
    // The event is late: only the stored choice has changed
    map.set(CONSENT_KEY, JSON.stringify({ choice: false, generation: 1, notice_version: 1 }))
    b.telemetry.exported(exportOk)
    b.hide()
    await b.telemetry.flush()
    await settle()
    expect([requests.length, queued().length]).toEqual([0, 1])
  })

  it('a write that was already under way when the consent ended is rolled back', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    map.set(CONSENT_KEY, JSON.stringify({ choice: false, generation: 1, notice_version: 1 }))
    await settle()
    expect([queued(), page.telemetry.getView().state]).toEqual([[], 'on'])
  })

  it('a queue whose deletion failed is never sent, and a later yes starts from nothing', async () => {
    const page = tab()
    await agree(page)
    page.telemetry.exported(exportOk)
    page.fire('pointerdown')
    await settle()
    refuseDeletion = true
    await page.telemetry.choose(false)
    expect(queued()).toHaveLength(2)
    page.telemetry.dispose()
    // As after a reload in the middle of the withdrawal
    const next = tab()
    next.hide()
    await next.telemetry.flush()
    expect(requests).toHaveLength(0)
    await agree(next)
    expect(queued()).toEqual([])
    next.fire('keydown')
    await settle()
    await next.telemetry.flush()
    expect(requests.map(request => request.rows)).toMatchObject([[{ event_name: 'day_active', cohort_kind: 'reset', age: 'd0', first_in_week: true }]])
  })
})

it('a database that fails turns usage data off for this page and nothing else', async () => {
  let broken = false
  const working = sharedStore()
  const page = tab({ store: { update: change => broken ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : working.update(change), destroy: working.destroy } })
  await agree(page)
  broken = true
  page.telemetry.exported(exportOk)
  await settle()
  expect(page.telemetry.getView()).toMatchObject({ state: 'failed', ask: false })
  page.telemetry.exported(exportOk)
  await vi.advanceTimersByTimeAsync(16 * 60_000)
  expect([requests.length, await page.telemetry.queued()]).toEqual([0, { queued: 0, rows: [] }])
})

describe('with the browser itself', () => {
  const build = { endpoint: ENDPOINT, version: VERSION, channel: 'release' } as const
  function browser(indexed: () => unknown, stored: () => unknown = () => ({ getItem: () => null, setItem() {}, removeItem() {} })) {
    const target = { addEventListener() {}, removeEventListener() {}, location: { origin: 'https://site.example' } }
    const parent: any = { ...target }
    parent.parent = parent
    const win = { ...target, parent, document: { ...target, visibilityState: 'visible' } }
    Object.defineProperty(win, 'indexedDB', { get: indexed })
    Object.defineProperty(win, 'localStorage', { get: stored })
    vi.stubGlobal('window', win)
    vi.stubGlobal('navigator', { userAgent: 'Chrome', sendBeacon })
  }
  const refuse = () => { throw new DOMException('denied', 'SecurityError') }

  it.each<[string, () => unknown, (() => unknown)?]>([
    ['reading indexedDB throws', refuse], ['there is no indexedDB', () => undefined], ['reading localStorage throws', () => ({}), refuse],
  ])('starts without usage data when %s', (_name, indexed, stored) => {
    browser(indexed, stored)
    const telemetry = browserTelemetry(build)
    opened.push(telemetry)
    expect(telemetry.getView()).toMatchObject({ available: false, ask: false, state: 'off' })
    expect(() => { telemetry.startup('succeeded', 1); telemetry.exported(exportOk) }).not.toThrow()
  })

  it('reads indexedDB once: a second look could throw outside the guard', () => {
    let reads = 0
    browser(() => { if (reads++) refuse(); return { deleteDatabase: refuse } })
    const telemetry = browserTelemetry(build)
    opened.push(telemetry)
    expect([telemetry.getView().available, reads]).toEqual([true, 1])
  })
})
