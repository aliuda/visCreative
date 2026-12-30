// RFC 0063 Phase 1b in the real page: the production bundle with telemetry compiled in, framed by a site that sets a session
// cookie, in real tabs of one browser.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type FrameLocator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { HostedTelemetryRow, HostedTelemetrySender } from '../../../packages/protocol/src/index'
import { buildHostedBundle, hostedSite, PROJECT, routeHostedCanvas, type HostedSite } from './hosted-site'
import { chromePath, removeTempDir } from './platform'

const artifacts = join(tmpdir(), 'vis-0063-hosted')
const COPY = {
  en: { question: 'Send usage data to help improve new versions?', decline: 'Don’t send', accept: 'Send usage data', title: 'Usage data', view: /^View queued events/, events: 'Queued events' },
  // english-exempt: the Chinese interface is what this case checks
  zh: { question: '要发送使用数据，帮助改进新版本吗？', decline: '不发送', accept: '发送使用数据', title: '使用数据', view: /^查看待发送的事件/, events: '待发送的事件' },
} as const

describe.skipIf(!existsSync(chromePath()))('RFC 0063 usage data on the hosted canvas', () => {
  let dir: string
  let browser: Browser
  let site: HostedSite
  let bundle: string
  const contexts: BrowserContext[] = []
  const errors: string[] = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-hosted-telemetry-'))
    mkdirSync(artifacts, { recursive: true })
    await buildHostedBundle(join(dir, 'on'), { VIS_PACKAGE_BUILD: '1', VIS_BUILD_VERSION: '0.3.0-preview.3', VIS_HOSTED_TELEMETRY: '1' })
    // What anybody gets who builds the source, whatever version is exported in the shell
    await buildHostedBundle(join(dir, 'off'), { VIS_PACKAGE_BUILD: '', VIS_BUILD_VERSION: '0.3.0-preview.3', VIS_HOSTED_TELEMETRY: '1' })
    bundle = join(dir, 'on')
    site = await hostedSite(() => bundle)
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 120_000)
  afterEach(async () => {
    for (const context of contexts.splice(0)) await context.close()
    bundle = join(dir, 'on')
    site.appRequests.length = 0
    site.state.answer = undefined
    site.state.ticketStatus = 200
    expect([errors.splice(0), site.missing.splice(0)]).toEqual([[], []])
  })
  afterAll(async () => { await browser?.close(); await site?.close(); removeTempDir(dir) })

  async function browserContext(options: BrowserContextOptions = {}, canvas: Parameters<typeof routeHostedCanvas>[1] = {}, init?: () => void) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce', ...options })
    contexts.push(context)
    await context.addInitScript(() => {
      // Any use would send the session cookie along
      navigator.sendBeacon = () => { throw new Error('sendBeacon was called') }
      document.addEventListener('securitypolicyviolation', event => { throw new Error(`CSP ${event.violatedDirective}`) })
    })
    if (init) await context.addInitScript(init)
    await routeHostedCanvas(context, canvas)
    return context
  }
  async function open(context: BrowserContext, path = '/project'): Promise<{ page: Page; child: FrameLocator }> {
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(site.url + path)
    return { page, child: page.frameLocator('#canvas') }
  }
  const canvasReady = (child: FrameLocator) => child.locator('.react-flow__node').first().waitFor()
  const bar = (child: FrameLocator, copy: { question: string } = COPY.en) => child.getByRole('region', { name: copy.question, exact: true })
  /** What this browser keeps for the site */
  const kept = (page: Page) => page.evaluate(async () => ({ keys: Object.keys(localStorage).filter(key => key.includes('telemetry')), databases: (await indexedDB.databases()).map(db => db.name).filter(name => name?.includes('telemetry')) }))
  /** Closing the frame's page is what most visits end with */
  const hide = (child: FrameLocator) => child.locator('body').evaluate(() => { Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')) })
  async function agree(child: FrameLocator) {
    await bar(child).getByRole('button', { name: COPY.en.accept, exact: true }).click()
    await bar(child).waitFor({ state: 'detached' })
  }

  it.each((['zh', 'en'] as const).flatMap(locale => ([['wide', 1440, 900], ['narrow', 960, 720]] as const).map(([name, width, height]) => [locale, name, width, height] as const)))('asks above the canvas and can be changed later: %s, %s', async (locale, name, width, height) => {
    const copy = COPY[locale]
    const context = await browserContext({ viewport: { width, height } })
    const { page, child } = await open(context, `/project?locale=${locale}`)
    await canvasReady(child)
    const question = bar(child, copy)
    await question.waitFor()
    // It takes its own space: the canvas starts below it, and nothing in it is cut off
    const box = (await question.boundingBox())!
    const canvas = (await child.locator('.app-main').boundingBox())!
    expect([box.x, box.width, Math.round(canvas.y - box.y - box.height)]).toEqual([0, width, 0])
    expect(canvas.height).toBeGreaterThan(height * 0.7)
    expect(await question.evaluate(element => [element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight])).toEqual([0, 0])
    const looks = await Promise.all([copy.decline, copy.accept].map(label => question.getByRole('button', { name: label, exact: true }).evaluate(element => {
      const { color, backgroundColor, borderColor, fontWeight, fontSize } = getComputedStyle(element)
      return { color, backgroundColor, borderColor, fontWeight, fontSize, class: element.className, focused: element === document.activeElement, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height }
    })))
    expect(looks[1]).toEqual(looks[0])
    expect(looks[0]!.focused).toBe(false)
    // The canvas works while the question waits, and nothing is kept for it
    await child.locator('.react-flow__node[data-id="note"]').click()
    expect(await kept(page)).toEqual({ keys: [], databases: [] })
    await page.screenshot({ path: join(artifacts, `bar-${name}-${locale}.png`) })
    await question.getByRole('button', { name: copy.decline, exact: true }).click()
    await question.waitFor({ state: 'detached' })
    expect(await kept(page)).toEqual({ keys: ['vis.telemetry.consent'], databases: [] })

    const button = child.getByRole('button', { name: copy.title, exact: true })
    // The free corner of the canvas controls
    const [spot, tools] = [(await button.boundingBox())!, (await child.locator('.vis-canvas-toolbar').first().boundingBox())!]
    expect(spot.x + spot.width).toBeLessThan(tools.x)
    await button.click()
    const dialog = child.getByRole('dialog', { name: copy.title, exact: true })
    const toggle = dialog.getByRole('switch', { name: copy.accept, exact: true })
    expect(await toggle.isChecked()).toBe(false)
    await toggle.check()
    await dialog.getByRole('button', { name: copy.view }).click()
    await dialog.getByRole('button', { expanded: true }).click()
    await dialog.getByRole('button', { name: copy.view }).click()
    await expect.poll(() => dialog.getByLabel(copy.events, { exact: true }).textContent()).toContain('"event_name": "day_active"')
    expect(await dialog.evaluate(element => [element.scrollWidth - element.clientWidth, element.getBoundingClientRect().top >= 0, element.getBoundingClientRect().bottom <= innerHeight])).toEqual([0, true, true])
    await page.screenshot({ path: join(artifacts, `dialog-${name}-${locale}.png`) })
    await toggle.uncheck()
    await expect.poll(() => kept(page)).toEqual({ keys: ['vis.telemetry.consent'], databases: [] })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    expect(site.appRequests).toEqual([])
  })

  it('sends the four events when the page is hidden, with the site as origin and without the session cookie', async () => {
    const context = await browserContext()
    const first = await open(context)
    await canvasReady(first.child)
    await agree(first.child)
    await first.page.close()
    const { child } = await open(context)
    await canvasReady(child)
    await child.locator('.react-flow__node[data-id="cut"] .vis-node-label').click()
    await child.getByRole('button', { name: 'Export', exact: true }).first().click()
    await child.getByRole('button', { name: COPY.en.title, exact: true }).click()
    const dialog = child.getByRole('dialog', { name: COPY.en.title, exact: true })
    await expect.poll(async () => { await dialog.locator('[aria-controls$="-events"]').click(); return (await dialog.getByLabel(COPY.en.events, { exact: true }).textContent({ timeout: 500 }).catch(() => ''))?.match(/"event_name": "\w+"/g)?.length }).toBe(4)
    await hide(child)
    await expect.poll(() => site.rows().length).toBe(4)
    for (const row of site.rows()) HostedTelemetryRow.parse(row)
    expect(site.rows().map(row => row.event_name).sort()).toEqual(['connect_finished', 'day_active', 'export_finished', 'startup_finished'])
    expect(site.rows('connect_finished')[0]).toMatchObject({ outcome: 'succeeded', stage: 'snapshot', first_exposed: true, app_version: '0.3.0-preview.3', build_channel: 'preview' })
    expect(site.rows('export_finished')[0]).toMatchObject({ outcome: 'succeeded', format: 'mp4', length: '15_60s' })
    const [{ headers, sender }] = site.appRequests as [HostedSite['appRequests'][number]]
    HostedTelemetrySender.parse(sender)
    // The server accepts the hosted page only from the site's own origin
    expect(headers.origin).toBe(site.url)
    expect([headers.cookie, headers.referer, headers.authorization]).toEqual([undefined, undefined, undefined])
    expect((await context.cookies()).map(cookie => cookie.name)).toContain('session')
  })

  it('reports a first connection that fails, with the stage it reached, and a failed export with its listed code', async () => {
    const context = await browserContext({}, { exportError: { code: 'media.timeout', message: 'Harbour at dawn took too long' } })
    const first = await open(context)
    await canvasReady(first.child)
    await agree(first.child)
    await first.child.locator('.react-flow__node[data-id="cut"] .vis-node-label').click()
    await first.child.getByRole('button', { name: 'Export', exact: true }).first().click()
    await first.child.getByText(/took too long/).first().waitFor()
    await hide(first.child)
    await expect.poll(() => site.rows('export_finished')).toMatchObject([{ outcome: 'failed', error_code: 'media.timeout' }])
    site.state.ticketStatus = 403
    const { child } = await open(context)
    await child.getByRole('alert').first().waitFor()
    await hide(child)
    await expect.poll(() => site.rows('connect_finished')).toMatchObject([{ outcome: 'failed', stage: 'ticket', error_code: 'other' }])
    const payload = JSON.stringify(site.appRequests.map(({ sender, rows }) => ({ sender, rows })))
    expect(payload).not.toMatch(/Harbour|too long/)
    expect(payload).not.toContain(PROJECT.slice(0, 4))
    // The refused ticket is the browser's own network message, not an error of the page
  })

  it('withdrawing in one tab stops the other at once', async () => {
    const context = await browserContext()
    const a = await open(context)
    const b = await open(context)
    await Promise.all([canvasReady(a.child), canvasReady(b.child)])
    await agree(a.child)
    // The answer counts for both, so the other tab stops asking
    await bar(b.child).waitFor({ state: 'detached' })
    await b.child.locator('.react-flow__node[data-id="note"]').click()
    site.state.answer = () => 'hang'
    await hide(b.child)
    await expect.poll(() => site.appRequests.length).toBe(1)
    await a.child.getByRole('button', { name: COPY.en.title, exact: true }).click()
    await a.child.getByRole('dialog').getByRole('switch').uncheck()
    await expect.poll(() => kept(b.page)).toEqual({ keys: ['vis.telemetry.consent'], databases: [] })
    site.state.answer = undefined
    await b.child.locator('.react-flow__node[data-id="cut"]').click()
    await hide(b.child)
    await b.child.getByRole('button', { name: COPY.en.title, exact: true }).click()
    expect(await b.child.getByRole('dialog').getByRole('switch').isChecked()).toBe(false)
    expect([site.appRequests.length, (await kept(b.page)).databases]).toEqual([1, []])
  })

  it.each([
    ['Do Not Track', () => { Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1' }) }],
    ['Global Privacy Control', () => { Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true }) }],
  ])('%s: neither asks nor collects, and says why', async (_name, init) => {
    const { page, child } = await open(await browserContext({}, {}, init))
    await canvasReady(child)
    await child.locator('.react-flow__node[data-id="note"]').click()
    expect(await bar(child).count()).toBe(0)
    await child.getByRole('button', { name: COPY.en.title, exact: true }).click()
    await child.getByRole('dialog').getByText(/Do Not Track or Global Privacy Control/).waitFor()
    await hide(child)
    expect([await kept(page), site.appRequests.length]).toEqual([{ keys: [], databases: [] }, 0])
  })

  it.each(['inside the desktop app', 'in a build from source'])('%s there is neither a question nor a button', async where => {
    if (where !== 'inside the desktop app') bundle = join(dir, 'off')
    const { page, child } = await open(await browserContext(), where === 'inside the desktop app' ? '/desktop' : '/project')
    await canvasReady(child)
    await child.locator('.react-flow__node[data-id="note"]').click()
    await hide(child)
    expect([await bar(child).count(), await child.getByRole('button', { name: COPY.en.title, exact: true }).count()]).toEqual([0, 0])
    expect([await kept(page), site.appRequests.length]).toEqual([{ keys: [], databases: [] }, 0])
  })
})
