// Real studiod + web host + Chrome: what stays readable and clickable on the canvas at each zoom level (RFC 0025).
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { frameHeaderScale, nodeLabelScale } from '../../../packages/canvas/ui/src/canvas-detail'
import { createMockProvider } from '../../../packages/generation/src/index'
import type { CanvasOp, NodeView } from '../../../packages/protocol/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = join(tmpdir(), 'vis-zoom-text')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let ids: Record<string, string>
const errors: string[] = []

const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`)
const wrap = () => page.locator('.vis-canvas-wrap')
const readZoom = () => page.locator('.react-flow__viewport').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).a)

/** One pinch step to an exact zoom. The wheel-to-zoom rate differs per platform, so it is measured by the first step. */
let rate = 0
async function pinch(target: number) {
  const step = async (delta: number) => {
    const before = await readZoom()
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, delta)
    await page.keyboard.up('Control')
    await expect.poll(readZoom).not.toBe(before)
    return Math.log2(await readZoom() / before) / delta
  }
  if (!rate) rate = await step(5)
  const now = await readZoom()
  if (Math.abs(now - target) > 1e-4) await step(Math.log2(target / now) / rate)
  expect(await readZoom()).toBeCloseTo(target, 2)
}

/** Font size on screen: the computed size times every transform above the text */
const screenFont = (locator: Locator) => locator.evaluate(element => {
  let scale = 1
  for (let at: Element | null = element; at; at = at.parentElement) {
    const { transform } = getComputedStyle(at)
    if (transform !== 'none') scale *= new DOMMatrixReadOnly(transform).a
  }
  return parseFloat(getComputedStyle(element).fontSize) * scale
})
const box = async (locator: Locator) => (await locator.boundingBox())!
/** Keep the frame in view: pinching holds the canvas point under the pointer, so the pointer rests just inside its corner. */
const aim = async () => { const frame = await box(node(ids.frame!)); await page.mouse.move(frame.x + 6, frame.y + 60) }

describe.skipIf(!ready)('Readable text at every zoom', () => {
  beforeAll(async () => {
    mkdirSync(shots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-zoom-text-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'zoom-text-e2e', runtimes: {}, secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } } })
    const { spaceId } = daemon.spaces.create('Readable zoom')
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    // Cards 40 canvas px apart: the smallest gap automatic placement leaves.
    ids = (await apply([
      { op: 'node.create', tempId: 'above', kind: 'text', title: 'Card above the frame', x: 0, y: -280, w: 320, h: 240, content: { text: 'Above the frame.' } },
      { op: 'frame.create', tempId: 'frame', title: 'Opening scene at the harbour, before the first ferry leaves', x: 0, y: 0, w: 380, h: 640 },
      { op: 'node.create', tempId: 'upper', kind: 'text', title: 'Upper card', x: 30, y: 60, w: 320, h: 240, content: { text: '# Upper\n\n**Bold** text of the upper card.' } },
      { op: 'node.create', tempId: 'lower', kind: 'text', title: 'Lower card with a title much longer than the card is wide', x: 30, y: 340, w: 320, h: 240, content: { text: '# Lower\n\n**Bold** text of the lower card.' } },
    ])).idMap
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })

  beforeEach(async () => {
    await page?.close()
    errors.length = 0
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url)
    await node(ids.lower!).waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.getByRole('button', { name: 'Reset zoom', exact: true }).click()
    await expect.poll(readZoom).toBe(1)
    await expect.poll(async () => { const first = await box(node(ids.frame!)); await page.waitForTimeout(100); return (await box(node(ids.frame!))).x - first.x }).toBe(0)
    await aim()
  })

  afterAll(async () => {
    await browser?.close()
    await host?.close()
    admin?.close()
    await daemon?.stop()
    vi.unstubAllEnvs()
    if (dir) await removeTempDir(dir)
  })

  it('holds frame, card and summary titles at 11 px or more on screen, inside their own width', async () => {
    const before = await nodes()
    const size = () => node(ids.lower!).evaluate(element => [(element as HTMLElement).offsetWidth, (element as HTMLElement).offsetHeight])
    const cardSize = await size()
    for (const zoom of [1, 0.85, 0.72, 0.69, 0.43, 0.2]) {
      await pinch(zoom)
      const at = `zoom ${zoom}`
      const title = node(ids.frame!).locator('.vis-frame-header strong')
      expect(await screenFont(title), at).toBeGreaterThanOrEqual(12 - 0.05)
      expect(await screenFont(title), at).toBeCloseTo(14 * zoom * frameHeaderScale(zoom), 1)
      const frame = await box(node(ids.frame!))
      const heading = await box(title)
      expect(heading.x + heading.width, at).toBeLessThanOrEqual(frame.x + frame.width + 0.5)

      // Card titles show on hover only.
      const kind = node(ids.lower!).locator('.vis-node-kind')
      expect(await kind.evaluate(element => getComputedStyle(element).opacity), at).toBe('0')
      const card = await box(node(ids.lower!))
      await page.mouse.move(card.x + card.width / 2, card.y + card.height - 6)
      await expect.poll(() => kind.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
      expect(await screenFont(kind.locator('span').first()), at).toBeGreaterThanOrEqual(11 - 0.05)
      expect(await screenFont(kind.locator('span').first()), at).toBeCloseTo(11 * zoom * nodeLabelScale(zoom), 1)
      const label = await box(node(ids.lower!).locator('.vis-node-label'))
      expect(label.x + label.width, at).toBeLessThanOrEqual(card.x + card.width + 0.5)
      expect(label.y + label.height, at).toBeLessThanOrEqual(card.y)
      // 11 px of text cannot fit a 40 px gap below zoom 0.42, where the gap itself is under 17 px on screen.
      if (zoom >= 0.42) {
        const upper = await box(node(ids.upper!))
        expect(label.y, at).toBeGreaterThanOrEqual(upper.y + upper.height - 0.5)
        const above = await box(node(ids.above!))
        expect((await box(node(ids.frame!).locator('.vis-frame-header'))).y, at).toBeGreaterThanOrEqual(above.y + above.height - 0.5)
      }
      if (zoom < 0.7) expect(await screenFont(node(ids.lower!).locator('.vis-node-text-overview-title')), at).toBeGreaterThanOrEqual(11)
      await page.screenshot({ path: join(shots, `zoom-${zoom}.png`), animations: 'disabled' })
      await aim()
    }
    expect(await size()).toEqual(cardSize)
    const layout = (views: NodeView[]) => views.map(({ nodeId, x, y, w, h, layoutRevision }) => ({ nodeId, x, y, w, h, layoutRevision }))
    expect(layout(await nodes())).toEqual(layout(before))
    expect(errors).toEqual([])
  })

  it('switches between text and summary once per crossing, with no flicker between 0.70 and 0.73', async () => {
    const summaries = () => page.locator('.vis-node-text-summary').count()
    const switches = () => page.evaluate(() => (window as unknown as { switches: number }).switches)
    await wrap().evaluate(element => {
      const state = window as unknown as { switches: number }
      state.switches = 0
      let summary = element.classList.contains('is-text-summary')
      new MutationObserver(() => {
        const next = element.classList.contains('is-text-summary')
        if (next !== summary) state.switches++
        summary = next
      }).observe(element, { attributes: true, attributeFilter: ['class'] })
    })
    for (const zoom of [0.85, 0.72, 0.705, 0.725]) await pinch(zoom)
    expect([await switches(), await summaries()]).toEqual([0, 0])
    await pinch(0.69)
    await expect.poll(summaries).toBe(3)
    for (const zoom of [0.705, 0.725, 0.71, 0.72]) {
      await pinch(zoom)
      expect(await summaries()).toBe(3)
    }
    expect(await switches()).toBe(1)
    await pinch(0.74)
    await expect.poll(summaries).toBe(0)
    await pinch(0.71)
    expect([await switches(), await summaries()]).toEqual([2, 0])
  })

  it('keeps Open writing page clickable in the summary, until 0.40', async () => {
    await pinch(0.5)
    await node(ids.lower!).locator('.vis-node-text-summary').waitFor()
    await node(ids.lower!).getByRole('button', { name: 'Open writing page', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Writing page', exact: true })
    await editor.waitFor()
    await editor.getByRole('button', { name: 'Close writing page', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    await aim()
    await pinch(0.38)
    await expect.poll(() => node(ids.lower!).getByRole('button', { name: 'Open writing page', exact: true }).isVisible()).toBe(false)
  })

  it('scales frame headers without rendering them, and never writes the zoom on the canvas', async () => {
    const header = node(ids.frame!).locator('.vis-frame-header')
    // React stores a host element's latest props on it, a new object on every render of the component that owns it.
    await header.evaluate(element => {
      const key = Object.keys(element).find(name => name.startsWith('__reactProps$'))!
      const state = window as unknown as { headerProps: () => unknown; firstProps: unknown }
      state.headerProps = () => (element as unknown as Record<string, unknown>)[key]
      state.firstProps = state.headerProps()
    })
    const rendered = () => page.evaluate(() => {
      const state = window as unknown as { headerProps: () => unknown; firstProps: unknown }
      return state.headerProps() !== state.firstProps
    })
    for (const zoom of [0.9, 0.8, 0.6, 0.45, 0.38, 0.3, 0.25]) {
      await pinch(zoom)
      expect(await rendered(), `zoom ${zoom}`).toBe(false)
      expect(await wrap().evaluate(element => (element as HTMLElement).style.getPropertyValue('--vis-zoom'))).toBe('')
    }
    expect(Number(await header.evaluate(element => (element as HTMLElement).style.getPropertyValue('--vis-zoom')))).toBeCloseTo(0.25, 2)
    // Counterexample: a rename does render the header, so the check above can fail.
    await apply([{ op: 'frame.update', nodeId: ids.frame!, title: 'Renamed scene' }])
    await expect.poll(rendered).toBe(true)
  })

  it('hides card dimensions once the card is under 140 px wide on screen', async () => {
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 320; canvas.height = 200
      canvas.getContext('2d')!.fillRect(0, 0, 320, 200)
      return canvas.toDataURL('image/png').split(',')[1]!
    })
    await page.getByLabel('Upload images, videos or audio').setInputFiles([{ name: 'harbour.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') }])
    await expect.poll(async () => (await nodes()).filter(view => view.kind === 'image').length, { timeout: 10_000 }).toBe(1)
    const image = (await nodes()).find(view => view.kind === 'image')!
    await apply([{ op: 'node.layout', nodeId: image.nodeId, x: 440, y: 60, w: 320, h: 200 }])
    const metadata = node(image.nodeId).locator('.vis-node-metadata')
    await pinch(0.5)
    await expect.poll(() => metadata.isVisible()).toBe(true)
    await pinch(0.43)
    await expect.poll(() => metadata.isVisible()).toBe(false)
    await pinch(0.45)
    await expect.poll(() => metadata.isVisible()).toBe(true)
  })
})
