import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync } from 'node:zlib'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const errors: string[] = []
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let first: string
let second: string

/** A solid PNG; different sizes keep the library from merging the files as one asset. */
const png = (size: number) => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4), sum = Buffer.alloc(4)
    length.writeUInt32BE(data.length); sum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header.set([8, 2, 0, 0, 0], 8)
  const pixels = deflateSync(Buffer.alloc(size * (size * 3 + 1), 0x60))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))])
}

const dock = () => page.locator('.right-dock')
const canvas = () => page.locator('.app-canvas')
const library = () => page.getByRole('complementary', { name: 'Library', exact: true })
const sessions = () => page.getByRole('complementary', { name: 'Sessions', exact: true })
const tab = (name: string) => dock().getByRole('tab', { name, exact: true })
const button = (name: string) => page.getByRole('button', { name, exact: true })
const search = () => library().getByRole('searchbox', { name: 'Search media', exact: true })
const composer = () => sessions().getByRole('textbox', { name: 'Message the Agent', exact: true })
const divider = () => page.getByRole('separator', { name: 'Resize dock', exact: true })
const width = async (target: ReturnType<typeof dock>) => (await target.boundingBox())!.width
const focused = (target: ReturnType<typeof dock>) => target.evaluate(element => element === document.activeElement)
const open = async (spaceId: string, size: { width: number; height: number }) => {
  await page.setViewportSize(size)
  const url = new URL(host.url)
  url.searchParams.set('space', spaceId)
  await page.goto(url.href)
  await page.reload()
  await page.locator('.react-flow__pane').waitFor()
}
const drag = async (delta: number) => {
  const box = (await divider().boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + 200)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 - delta, box.y + 200, { steps: 6 })
  await page.mouse.up()
}

describe.skipIf(!ready)('Right dock', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-right-dock-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'right-dock-e2e',
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) },
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } }, secretStore: createMemorySecretStore(),
    })
    first = daemon.spaces.create('Dock one').spaceId
    second = daemon.spaces.create('Dock two').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId: first })
    await admin.call('work.create', { requestId: crypto.randomUUID(), title: 'Harbor shots', chat: { agentKind: 'codex' } })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async () => {
    await page?.context().close()
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    page = await context.newPage()
    page.setDefaultTimeout(10_000)
    errors.length = 0
    page.on('pageerror', error => errors.push(error.message))
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('leaves the canvas 1040px at 1440 and 920px at 1280, on either tab', async () => {
    for (const [size, wide] of [[{ width: 1440, height: 900 }, 1040], [{ width: 1280, height: 720 }, 920]] as const) {
      await open(first, size)
      for (const name of ['Library', 'Sessions']) {
        await tab(name).click()
        await expect.poll(() => width(canvas())).toBe(wide)
      }
    }
    // The window shrinks under an open dock
    await page.setViewportSize({ width: 1100, height: 720 })
    await expect.poll(() => width(canvas())).toBe(740)
    await page.setViewportSize({ width: 1050, height: 720 })
    await expect.poll(() => width(canvas())).toBe(720)
    // Below that the dock floats, and the canvas keeps all but the rail
    await page.setViewportSize({ width: 1000, height: 720 })
    await expect.poll(() => width(canvas())).toBe(956)
    expect(await sessions().isVisible()).toBe(true)
    expect(errors).toEqual([])
  })

  it('shows both panels side by side from 1520px and remembers that through a narrower window', async () => {
    await open(first, { width: 1440, height: 900 })
    const unavailable = button('Side by side needs a window 1520px or wider')
    expect(await unavailable.getAttribute('aria-disabled')).toBe('true')
    await unavailable.click({ force: true })
    expect(await library().isVisible()).toBe(false)

    await page.setViewportSize({ width: 1600, height: 900 })
    await button('Show side by side').click()
    await library().waitFor()
    expect(await sessions().isVisible()).toBe(true)
    expect(await button('Show side by side').getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => width(canvas())).toBe(800)
    await page.setViewportSize({ width: 1520, height: 900 })
    await expect.poll(() => width(canvas())).toBe(720)

    await page.setViewportSize({ width: 1519, height: 900 })
    await expect.poll(() => width(dock())).toBe(400)
    expect(await library().isVisible()).toBe(false)
    await page.setViewportSize({ width: 1600, height: 900 })
    await library().waitFor()
    expect(await sessions().isVisible()).toBe(true)
    await page.reload()
    await library().waitFor()
    await expect.poll(() => width(dock())).toBe(800)

    // The top bar closes only the Library here
    await button('Library').click()
    await expect.poll(() => library().isVisible()).toBe(false)
    expect(await sessions().isVisible()).toBe(true)
    expect(errors).toEqual([])
  })

  it('keeps every canvas control clear of a floating dock', async () => {
    const covered = () => page.evaluate(() => {
      const edge = document.querySelector('.right-dock-surface')!.getBoundingClientRect().left
      const controls = [...document.querySelectorAll('.app-view-switch [role=tab], .vis-canvas-history button, .vis-canvas-toolbar > button, .vis-canvas-toolbar .vis-toolbar-more > button, .vis-canvas-navigation button')]
        .filter(control => control.getClientRects().length)
      const reached = (control: Element) => {
        const { left, right, top, height, width } = control.getBoundingClientRect()
        return right <= edge && control.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      }
      return { shown: controls.length, covered: controls.filter(control => !reached(control)).map(control => control.getAttribute('aria-label') ?? control.textContent) }
    })
    for (const width of [1020, 860, 800]) {
      await open(first, { width, height: 800 })
      await expect.poll(async () => (await covered()).covered, { message: `${width}px` }).toEqual([])
      expect((await covered()).shown).toBeGreaterThanOrEqual(11)
    }
    // What the bar leaves out is still in its menu, and closing the dock brings the full bar back
    await page.setViewportSize({ width: 1020, height: 800 })
    await button('More tools').click()
    await page.getByRole('menuitem', { name: 'Generate audio', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await button('Collapse dock').click()
    await expect.poll(() => button('Generate audio').isVisible()).toBe(true)
    expect(await page.locator('.app-main').evaluate(element => element.style.getPropertyValue('--vis-dock-inset'))).toBe('')
    expect(errors).toEqual([])
  })

  it('drags between 320 and 560px, resets on double-click, and keeps each project its own layout', async () => {
    await open(first, { width: 1440, height: 900 })
    await expect.poll(() => width(dock())).toBe(400)
    await drag(90)
    await expect.poll(() => width(dock())).toBe(490)
    await drag(400)
    await expect.poll(() => width(dock())).toBe(560)
    await tab('Library').click()
    await page.reload()
    await library().waitFor()
    await expect.poll(() => width(dock())).toBe(560)
    // A small window clamps the custom width without forgetting it
    await page.setViewportSize({ width: 1200, height: 900 })
    await expect.poll(() => width(canvas())).toBe(720)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(() => width(dock())).toBe(560)

    await open(second, { width: 1440, height: 900 })
    await sessions().waitFor()
    expect(await library().isVisible()).toBe(false)
    expect(await width(dock())).toBe(400)
    await button('Collapse dock').click()
    await expect.poll(() => width(dock())).toBe(44)

    await open(first, { width: 1440, height: 900 })
    await library().waitFor()
    await expect.poll(() => width(dock())).toBe(560)
    await drag(-500)
    await expect.poll(() => width(dock())).toBe(320)
    await divider().dblclick()
    await expect.poll(() => width(dock())).toBe(400)
    await divider().press('ArrowLeft')
    await expect.poll(() => width(dock())).toBe(420)
    await divider().press('Enter')
    await expect.poll(() => width(dock())).toBe(400)
    await page.setViewportSize({ width: 1280, height: 720 })
    await expect.poll(() => width(dock())).toBe(360)
    await open(second, { width: 1440, height: 900 })
    await button('Expand dock').waitFor()
    expect(errors).toEqual([])
  })

  it('toggles with the keyboard, opens the Library search, and stays out of open dialogs', async () => {
    await open(first, { width: 1440, height: 900 })
    await sessions().waitFor()
    await page.keyboard.press('ControlOrMeta+Backslash')
    await expect.poll(() => width(dock())).toBe(44)
    await expect.poll(() => focused(button('Expand dock'))).toBe(true)
    await page.keyboard.press('ControlOrMeta+Alt+KeyL')
    await library().waitFor()
    await expect.poll(() => focused(search())).toBe(true)
    // Already in front: back to the search field, never closed by accident
    await tab('Library').focus()
    await page.keyboard.press('ControlOrMeta+Alt+KeyL')
    await expect.poll(() => focused(search())).toBe(true)
    await page.keyboard.press('ControlOrMeta+Backslash')
    await expect.poll(() => width(dock())).toBe(44)
    await page.keyboard.press('ControlOrMeta+Backslash')
    await expect.poll(() => focused(button('Collapse dock'))).toBe(true)

    await tab('Sessions').click()
    await button('Start creating').click()
    const dialog = page.getByRole('dialog', { name: 'New workspace', exact: true })
    await dialog.getByRole('textbox').first().focus()
    await page.keyboard.press('ControlOrMeta+Alt+KeyL')
    await page.keyboard.press('ControlOrMeta+Backslash')
    expect(await dialog.isVisible()).toBe(true)
    expect(await width(dock())).toBe(400)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    expect(await tab('Sessions').getAttribute('aria-selected')).toBe('true')
    // Arrow keys move between the tabs like in every other tab list
    await tab('Sessions').press('ArrowLeft')
    await expect.poll(() => focused(tab('Library'))).toBe(true)
    expect(errors).toEqual([])
  })

  it('keeps the search, scroll positions and an unsent message through tab switches and collapsing', async () => {
    await open(first, { width: 1440, height: 640 })
    await tab('Library').click()
    await library().locator('input[type=file]').setInputFiles(['skyline', ...Array.from({ length: 24 }, (_, index) => `harbor-${index}`)].map((name, index) => ({ name: `${name}.png`, mimeType: 'image/png', buffer: png(24 + index) })))
    await expect.poll(async () => (await admin.call('asset.list', {}) as { items: unknown[] }).items.length, { timeout: 15_000 }).toBe(25)
    const count = () => library().locator('.library-kind-heading').filter({ hasText: 'Images' }).textContent()
    // The unfiltered list passes through 24 while it catches up with the import, so let it reach 25 before a 24 can mean the search
    await expect.poll(count, { timeout: 15_000 }).toMatch(/25$/)
    await search().fill('harbor')
    // The filtered list replaces the grid, so scroll only once it is there
    await expect.poll(count, { timeout: 15_000 }).toMatch(/24$/)
    const grid = library().locator('.library-virtual-media').first()
    await expect.poll(() => grid.evaluate(element => element.scrollHeight > element.clientHeight + 200), { timeout: 15_000 }).toBe(true)
    await grid.evaluate(element => { element.scrollTop = 180 })
    const scroll = () => grid.evaluate(element => element.scrollTop)
    await expect.poll(scroll).toBe(180)

    await tab('Sessions').click()
    await sessions().getByRole('listitem').filter({ hasText: 'Harbor shots' }).click()
    await composer().fill('Warmer lanterns, please')
    // Hidden controls are out of the tab order and out of the accessibility tree
    expect(await library().count()).toBe(0)
    await tab('Library').click()
    expect(await search().inputValue()).toBe('harbor')
    expect(await scroll()).toBe(180)
    expect(await sessions().count()).toBe(0)
    await button('Collapse dock').click()
    await expect.poll(() => width(dock())).toBe(44)
    await expect.poll(() => focused(button('Expand dock'))).toBe(true)
    await button('Expand dock').click()
    expect(await search().inputValue()).toBe('harbor')
    expect(await scroll()).toBe(180)
    await tab('Sessions').click()
    expect(await composer().textContent()).toBe('Warmer lanterns, please')
    expect(errors).toEqual([])
  })

  it('draws Library photos from cached thumbnails while the dock is resized', async () => {
    await open(second, { width: 1440, height: 900 })
    if (await button('Expand dock').isVisible()) await button('Expand dock').click()
    await tab('Library').click()
    const originals: string[] = []
    page.on('request', request => { if (request.resourceType() === 'image' && new URL(request.url()).pathname.startsWith('/assets/')) originals.push(request.url()) })
    await library().locator('input[type=file]').setInputFiles([1600, 1700, 1800].map(size => ({ name: `photo-${size}.png`, mimeType: 'image/png', buffer: png(size) })))
    const photos = library().locator('.library-media-card img')
    const sources = () => photos.evaluateAll(images => images.map(image => {
      const { currentSrc, naturalWidth } = image as HTMLImageElement
      return { route: currentSrc && new URL(currentSrc).pathname.replace(/^\/(\w+)\/.*\/(\w+)$/, '$1 $2'), small: naturalWidth > 0 && naturalWidth <= 960 }
    }))
    // Decoding an original again at every width is what made this drag stutter, so none may be drawn before, during or after it
    const thumbnails = Array(3).fill({ route: 'previews thumbnail', small: true })
    await expect.poll(sources, { timeout: 15_000 }).toEqual(thumbnails)
    const before = await width(dock())
    const box = (await divider().boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + 200)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 - 120, box.y + 200, { steps: 12 })
    await expect.poll(() => width(dock())).toBe(before + 120)
    expect(await sources()).toEqual(thumbnails)
    await page.mouse.up()
    await expect.poll(() => width(dock())).toBe(before + 120)
    expect(await sources()).toEqual(thumbnails)
    expect(originals).toEqual([])

    // A thumbnail that cannot be made gives way to the original
    await page.route('**/thumbnail?*', route => route.fulfill({ status: 404 }))
    await page.reload()
    await library().waitFor()
    await expect.poll(() => photos.evaluateAll(images => images.map(image => new URL((image as HTMLImageElement).currentSrc || location.href).pathname.startsWith('/assets/') && (image as HTMLImageElement).naturalWidth >= 1600)), { timeout: 15_000 }).toEqual([true, true, true])
    expect(errors).toEqual([])
  })

  it('lines up the top bar at 30px and every dock row at 16px', async () => {
    await open(first, { width: 1440, height: 900 })
    await tab('Sessions').click()
    await sessions().getByRole('listitem').first().waitFor()
    const boxes = await page.locator('.app-header-actions').evaluate(element => [...element.children].map(child => {
      const { left, right, height } = (child.matches('button') ? child : child.querySelector('button')!).getBoundingClientRect()
      return { left, right, height }
    }))
    expect(boxes.length).toBeGreaterThanOrEqual(5)
    expect(boxes.map(box => box.height)).toEqual(boxes.map(() => 30))
    expect(boxes.slice(1).map((box, index) => box.left - boxes[index]!.right)).toEqual(boxes.slice(1).map(() => 8))
    const toggle = button('Library')
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')

    const inset = (selectors: string[]) => dock().evaluate((element, selectors) => {
      const edge = element.getBoundingClientRect().left + 1
      return selectors.map(selector => Math.round([...element.querySelectorAll(selector)].find(match => match.checkVisibility({ visibilityProperty: true }))!.getBoundingClientRect().left - edge))
    }, selectors)
    expect(await inset(['.right-dock-tabs', '.vis-work-tree-toolbar input', '.vis-work-card'])).toEqual([16, 16, 16])
    await toggle.click()
    await library().waitFor()
    expect(await toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await inset(['.right-dock-tabs', '.library-panel-header [role=tab]', '.library-search-row input', '.library-filter-toggles button', '.library-kind-heading'])).toEqual([16, 16, 16, 16, 16])
    // Close and collapse controls draw the shared 16px icons, not oversized characters
    for (const icon of await dock().locator('.right-dock-header .right-dock-icon svg').all()) expect(await icon.boundingBox()).toMatchObject({ width: 16, height: 16 })
    expect(await dock().getByText('×', { exact: true }).count()).toBe(0)
    await toggle.click()
    await expect.poll(() => width(dock())).toBe(44)
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    expect(errors).toEqual([])
  })

  it('stays usable on the board and beside a written work, which has sessions but no Library', async () => {
    await open(first, { width: 1440, height: 900 })
    await tab('Library').click()
    await page.getByRole('tab', { name: 'Board', exact: true }).click()
    await expect.poll(() => width(page.locator('.vis-work-board'))).toBe(1040)
    expect(await library().isVisible()).toBe(true)
    // The board reflows, so in a small window the dock stays beside it instead of covering its right side
    await page.setViewportSize({ width: 1024, height: 900 })
    await expect.poll(() => width(page.locator('.vis-work-board'))).toBe(704)
    await expect.poll(() => width(dock())).toBe(320)
    await page.getByRole('tab', { name: 'Canvas', exact: true }).click()
    await expect.poll(() => width(canvas())).toBe(980)
    await page.setViewportSize({ width: 1440, height: 900 })

    const work = await admin.call('writing.createWork', { requestId: crypto.randomUUID(), name: 'Tidal notes', source: { kind: 'empty' } }) as { workId: string }
    const url = new URL(host.url)
    url.searchParams.set('space', work.workId)
    await page.goto(url.href)
    await page.reload()
    await page.locator('.app-work-page').waitFor()
    await sessions().waitFor()
    expect(await dock().getByRole('tab', { name: 'Library', exact: true }).count()).toBe(0)
    expect(await button('Library').count()).toBe(0)
    await expect.poll(() => width(page.locator('.app-work-page'))).toBe(1040)
    await page.setViewportSize({ width: 1024, height: 900 })
    await expect.poll(() => width(page.locator('.app-work-page'))).toBe(704)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.keyboard.press('ControlOrMeta+Alt+KeyL')
    expect(await sessions().isVisible()).toBe(true)
    await page.keyboard.press('ControlOrMeta+Backslash')
    await expect.poll(() => width(page.locator('.app-work-page'))).toBe(1396)
    expect(errors).toEqual([])
  })
})
