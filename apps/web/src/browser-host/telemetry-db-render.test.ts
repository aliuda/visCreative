import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// The queue on the browser's own IndexedDB, with two tabs of one site.
describe.skipIf(!existsSync(chromePath()))('Hosted usage data queue in IndexedDB', () => {
  let browser: Browser
  let context: BrowserContext
  let tabs: [Page, Page]
  let bundle: string
  const requests: { rows: Record<string, unknown>[] }[] = []
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createHostedStore } from './telemetry-db'
        import { openGeneration, reportOperation } from './telemetry-queue'
        import { createHostedTelemetry } from './telemetry'
        const store = createHostedStore(indexedDB)
        const at = Date.UTC(2026, 11, 28)
        window.report = (generation, count = 1, fail = false) => store.update(state => {
          openGeneration(state, generation, '0.3.0', 'fresh', at)
          for (let index = 0; index < count; index++) reportOperation(state, { event: 'export_finished', key: 'export', outcome: 'succeeded', props: { format: 'mp4' } }, { app_version: '0.3.' + index, build_channel: 'release' }, crypto.randomUUID(), at)
          if (fail) throw new Error('changed my mind')
          return state.rows.length
        }).catch(error => error.message)
        window.read = () => store.update(state => ({ generation: state.meta?.generation, rows: state.rows.map(row => row.seq), flags: state.flags.size }))
        window.destroy = () => store.destroy()
        // Without a yes, the client deletes the database as it starts, and nobody in the product waits for that
        const purges = []
        window.purged = () => Promise.all(purges).then(() => purges.length)
        // The whole client on this page's own storage, as if the website framed it
        const top = { location }; top.parent = top
        window.client = createHostedTelemetry({
          endpoint: '/v1/app-events', version: '0.3.0', channel: 'release', storage: localStorage, nav: { userAgent: 'Chrome' }, fetch: (...args) => fetch(...args),
          store: { ...store, destroy: () => { const purge = store.destroy(); purges.push(purge); return purge } },
          win: { addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window), document, location, parent: top },
        })
        window.choose = choice => client.choose(choice)
        window.view = () => client.getView()
        window.exported = () => client.exported({ outcome: 'succeeded', format: 'mp4', durationMs: 0, lengthMs: 20_000 })
        window.hide = () => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')) }
        window.edit = (from, to) => new Promise(resolve => {
          const open = indexedDB.open('vis-telemetry')
          open.onsuccess = () => {
            const tx = open.result.transaction('rows', 'readwrite'); const rows = tx.objectStore('rows')
            rows.getAll().onsuccess = event => { for (const row of event.target.result) rows.put({ ...row, payload: row.payload.replace(from, to) }) }
            tx.oncomplete = () => { open.result.close(); resolve() }
          }
        })
        window.full = () => { Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError') } }
        window.databases = async () => (await indexedDB.databases()).map(db => db.name)
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser',
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  afterAll(async () => { await browser?.close() })
  beforeEach(async () => {
    context = await browser.newContext()
    requests.length = 0
    await context.route('https://site.example/**', route => {
      if (!route.request().url().endsWith('/v1/app-events')) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
      const request = route.request().postDataJSON() as typeof requests[number]
      requests.push(request)
      return route.fulfill({ json: { results: request.rows.map((_, index) => ({ index, status: 'stored' })) } })
    })
    const open = async () => { const page = await context.newPage(); await page.goto('https://site.example/'); await page.addScriptTag({ content: bundle }); return page }
    tabs = [await open(), await open()]
    // A deletion still on its way would take the rows that a test writes from the other tab
    for (const page of tabs) expect(await page.evaluate(() => (window as any).purged())).toBe(1)
  })
  afterEach(async () => { await context.close() })
  const call = (page: Page, name: string, ...args: unknown[]) => page.evaluate(([name, args]) => (window as any)[name as string](...args as unknown[]), [name, args] as const)

  it('creates nothing until it is used, keeps changes whole, and deletes itself', async () => {
    const [page] = tabs
    expect(await call(page, 'databases')).toEqual([])
    expect(await call(page, 'report', 0)).toBe(1)
    expect(await call(page, 'report', 0, 3, true)).toBe('changed my mind')
    expect(await call(page, 'read')).toEqual({ generation: 0, rows: [1], flags: 1 })
    await call(page, 'destroy')
    expect(await call(page, 'databases')).toEqual([])
  })

  it('does not lose or repeat a row when two tabs write at once', async () => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => call(tabs[index % 2]!, 'report', 0)))
    const { rows } = await call(tabs[0], 'read')
    expect(rows).toEqual(Array.from({ length: 20 }, (_, index) => index + 1))
  })

  it('keeps 500 rows, and drops everything of an earlier consent when another one opens it', async () => {
    const [a, b] = tabs
    expect(await call(a, 'report', 0, 600)).toBe(500)
    expect((await call(b, 'read')).rows).toHaveLength(500)
    expect(await call(b, 'report', 1)).toBe(1)
    expect(await call(a, 'read')).toEqual({ generation: 1, rows: [1], flags: 1 })
  })

  it('is deleted while another tab uses it', async () => {
    const [a, b] = tabs
    await call(a, 'report', 0)
    await Promise.all([call(b, 'report', 0), call(b, 'report', 0), call(a, 'destroy')])
    await call(a, 'destroy')
    expect(await call(b, 'databases')).toEqual([])
  })

  it('sends an export that ends in the moment the page is hidden, once, and leaves nothing for the other tab', async () => {
    const [a, b] = tabs
    await call(a, 'choose', true)
    await a.evaluate(() => { const page = window as any; page.exported(); page.hide() })
    await expect.poll(() => requests.map(request => request.rows.map(row => row.event_name))).toEqual([['export_finished']])
    await expect.poll(async () => (await call(b, 'read')).rows).toEqual([])
    await call(b, 'hide')
    // Neither a claim nor a backoff is left behind
    await expect.poll(() => b.evaluate(() => Object.keys(localStorage))).toEqual(['vis.telemetry.consent'])
    expect(requests).toHaveLength(1)
  })

  it('does not send a row that was edited in the database', async () => {
    const [a, b] = tabs
    await call(a, 'choose', true)
    await call(a, 'exported')
    await expect.poll(async () => (await call(a, 'read')).rows).toEqual([1])
    // The next visit has nothing but the database: neither tab sends the intact copy it holds
    for (const page of tabs) await page.evaluate(() => (window as any).client.dispose())
    await call(a, 'edit', '"mp4"', '"My film"')
    await b.reload()
    await b.addScriptTag({ content: bundle })
    await b.evaluate(() => { const page = window as any; page.exported(); page.hide() })
    await expect.poll(() => requests.flatMap(request => request.rows).map(row => row.format)).toEqual(['mp4'])
    expect((await call(b, 'read')).rows).toEqual([])
  })

  it('stops both tabs when there is no room to store the no', async () => {
    const [a, b] = tabs
    await call(a, 'choose', true)
    // The yes reaches the other tab as an event, a moment later
    await expect.poll(async () => (await call(b, 'view')).state).toBe('on')
    await call(b, 'exported')
    await expect.poll(async () => (await call(a, 'read')).rows).toEqual([1])
    await call(a, 'full')
    await call(a, 'choose', false)
    await expect.poll(async () => [(await call(a, 'view')).state, (await call(b, 'view')).state, await call(b, 'databases')]).toEqual(['off', 'off', []])
    await call(b, 'exported')
    await call(b, 'hide')
    expect([await call(b, 'databases'), await a.evaluate(() => Object.keys(localStorage)), requests.length]).toEqual([[], [], 0])
  })
})
