import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkItemView } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shotDir = process.env.VIS_HOME_SHOT_DIR
const AURORA = 'Aurora Short Film'
const NEON = 'Midnight Neon Commercial'
const RIDGE = '山脊线 / Ridgeline'
const LETTERS = '雾中来信 / Letters in the Fog'
const SERIES = '南港三部曲 / South Harbor Trilogy'
const FILLERS = ['Tidal Notes', 'Paper Lanterns', 'Glass Orchard', 'Winter Ferry', 'Copper Sky', 'Velvet Static', 'Quiet Engines', 'Bamboo Radio', 'Desert Choir', 'Falling Maps', 'Jade Elevator', 'Kite Season']

/** Simple painted stills, so covers are recognizable media rather than flat test colors. */
const STILLS: Record<string, string> = {
  aurora: '<rect width="1280" height="720" fill="url(#g)"/><path d="M0 330C260 120 420 420 700 210S1100 260 1280 90V330C1040 450 900 330 700 420S260 480 0 560Z" fill="#54f0b4" opacity=".55"/><path d="M0 610 220 500 430 600 690 470 930 610 1280 500V720H0Z" fill="#071426"/>|#0a1b3d|#2f5f7f',
  neon: `<rect width="1280" height="720" fill="url(#g)"/>${Array.from({ length: 13 }, (_, i) => `<rect x="${i * 100}" y="${150 + (i * 97) % 230}" width="92" height="600" fill="#140c33"/><rect x="${i * 100 + 22}" y="${230 + (i * 83) % 250}" width="46" height="7" fill="${i % 2 ? '#ff4fa0' : '#46e0ff'}"/>`).join('')}<rect y="610" width="1280" height="110" fill="#5b1c56"/>|#1b0f45|#a62d78`,
  ridge: '<rect width="1280" height="720" fill="url(#g)"/><circle cx="860" cy="330" r="62" fill="#fff0cf"/><path d="M0 480 260 280 470 430 760 250 1010 440 1280 320V720H0Z" fill="#6b5187"/><path d="M0 610 330 450 640 600 940 470 1280 610V720H0Z" fill="#2c2a4f"/>|#4a4f86|#f3a177',
  arrival: '<rect width="1280" height="720" fill="url(#g)"/><circle cx="640" cy="230" r="58" fill="#ffd993"/><path d="M450 430H830L770 540H510ZM610 270H640V430H610Z" fill="#0d2430"/><rect y="540" width="1280" height="180" fill="#123844"/>|#16495a|#e0a064',
  storm: '<rect width="1280" height="720" fill="url(#g)"/><path d="M600 170H680L710 600H570Z" fill="#231a35"/><circle cx="640" cy="150" r="34" fill="#ffe9b0"/><path d="M640 150 1280 20V270Z" fill="#ffe9b0" opacity=".25"/><rect y="590" width="1280" height="130" fill="#171226"/>|#33264f|#c45a72',
}

describe.skipIf(!ready)('Home overlay', () => {
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let link: StudiodLink
  let browser: Browser
  let page: Page
  const ids: Record<string, string> = {}
  const errors: string[] = []

  const home = () => page.getByRole('dialog', { name: 'Home', exact: true })
  const search = () => home().getByRole('combobox', { name: 'Search projects, works and series', exact: true })
  const selected = () => home().getByRole('option', { selected: true })
  const switcher = () => page.getByRole('button', { name: 'Switch project', exact: true })
  // The header renders before the socket opens and the project list arrives. A cold load on a busy runner outlasts expect.poll's
  // one-second default, which page.setDefaultTimeout does not extend.
  const openTitle = (name: string) => expect.poll(() => switcher().textContent(), { timeout: 10_000 }).toContain(name)
  const toggle = () => page.keyboard.press('ControlOrMeta+Shift+O')
  const columns = () => home().getByRole('group').first().getByRole('option').evaluateAll(cards => cards.filter(card => Math.abs(card.getBoundingClientRect().top - cards[0]!.getBoundingClientRect().top) < 1).length)
  /** A browser profile that has never opened visCreative. */
  const launch = async () => {
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
  }
  const visit = async (name: string) => {
    await toggle()
    await search().fill(name)
    await page.keyboard.press('Enter')
    await home().waitFor({ state: 'detached' })
    await openTitle(name)
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-home-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    // Slow enough that the submitted job is still running in every case; only a paid provider's jobs are listed across projects
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'home-e2e', runtimes: {}, secretStore: createMemorySecretStore(), providers: [{ ...createMockProvider({ latencyMs: 600_000 }), type: 'home-paid' }], defaults: { image: { provider: 'mock' } } })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    link = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    const painter = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    const create = async (name: string, still?: string, series?: { episode: number }) => {
      const { spaceId } = daemon.spaces.create({ name, kind: 'project', ...(series ? { series: { name: SERIES }, episode: series.episode } : {}) })
      ids[name] = spaceId
      if (!still) return
      const [shapes, from, to] = STILLS[still]!.split('|')
      await painter.setContent(`<body style="margin:0"><svg width="1280" height="720"><defs><linearGradient id="g" x2="0" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>${shapes}</svg>`)
      const path = join(dir, `${still}.png`)
      writeFileSync(path, await painter.screenshot())
      const space = daemon.spaces.get(spaceId)!
      const { assetVersionId } = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(path), kind: 'image', mime: 'image/png', origin: 'import', width: 1280, height: 720 })
      await link.call('events.subscribe', { spaceId })
      await link.call('canvas.apply', { requestId: crypto.randomUUID(), ops: [{ op: 'node.create', tempId: 'still', title: 'Key frame', kind: 'image', x: 200, y: 160, w: 480, h: 270, content: { assetVersionId } }] })
    }
    // 20 spaces: 19 projects, two of them episodes, and one long-form work
    await create(AURORA, 'aurora')
    for (const name of FILLERS) await create(name)
    for (const name of ['Harbor Bells', 'Slow Comet']) await create(name)
    await create('Arrival at Dusk', 'arrival', { episode: 1 })
    const seriesId = daemon.spaces.list().find(space => space.series)!.series!.seriesId
    const second = daemon.spaces.create({ name: 'The Storm Light', kind: 'project', series: { seriesId }, episode: 2 })
    ids['The Storm Light'] = second.spaceId
    ids[LETTERS] = daemon.spaces.create({ name: LETTERS, kind: 'work' }).spaceId
    await create(RIDGE, 'ridge')
    await create(NEON, 'neon')
    await painter.close()

    const review = async (name: string, title: string) => {
      const { item } = await link.call('work.create', { requestId: crypto.randomUUID(), spaceId: ids[name], title }) as { item: WorkItemView }
      await link.call('work.move', { requestId: crypto.randomUUID(), spaceId: ids[name], workItemId: item.workItemId, status: 'in_review' })
    }
    await review(RIDGE, 'Opening shots')
    await review(RIDGE, 'Colour pass')
    await review('Arrival at Dusk', 'Harbour storyboard')
    await link.call('events.subscribe', { spaceId: ids[NEON] })
    await link.call('generation.submit', { requestId: crypto.randomUUID(), kind: 'image', prompt: 'Rain on neon' })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
  }, 60_000)
  beforeEach(async () => {
    await launch()
    const url = new URL(host.url)
    url.searchParams.set('space', ids[AURORA]!)
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    await openTitle(AURORA)
    await page.locator('.react-flow__node').first().waitFor()
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => {
    await browser?.close(); link?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); removeTempDir(dir)
  })

  it.each(['en-US', 'zh-CN'] as const)('centres the shelf names and lets the current row reach the menu edge: %s', async locale => {
    const local = await browser.newPage({ locale, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    local.setDefaultTimeout(10_000)
    try {
      const url = new URL(host.url)
      url.searchParams.set('space', ids[AURORA]!)
      await local.goto(url.href, { waitUntil: 'domcontentloaded' })
      await local.locator('.react-flow__node').first().waitFor()
      await local.locator('.app-header .vis-project-switcher').click()
      const menu = local.locator('.vis-project-menu')
      const offsets = await menu.locator('.vis-project-shelf [role=tab]').evaluateAll(tabs => tabs.map(tab => {
        const range = document.createRange()
        range.selectNodeContents(tab)
        const text = range.getBoundingClientRect(), box = tab.getBoundingClientRect()
        return [(text.left + text.right - box.left - box.right) / 2, (text.top + text.bottom - box.top - box.bottom) / 2]
      }))
      expect(offsets).toHaveLength(2)
      for (const offset of offsets.flat()) expect(Math.abs(offset)).toBeLessThanOrEqual(0.5)
      const current = menu.locator('[aria-current=true]')
      const edges = (target: typeof current) => target.evaluate(element => { const { left, right } = element.getBoundingClientRect(); return [left, right] })
      expect(await edges(current)).toEqual(await edges(menu.locator('.vis-project-shelf')))
      // The more button now lies over the row's end and still opens its own menu instead of the project
      const row = menu.locator('.vis-project-menu-row').filter({ has: local.locator('[aria-current=true]') })
      await row.locator('.vis-project-more').click()
      await row.locator('.vis-project-actions').waitFor()
    } finally { await local.close() }
  })

  it('starts in a project, and in the last one when returning, without showing Home', async () => {
    await page.close()
    await launch()
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await openTitle(daemon.spaces.list()[0]!.name)
    await page.locator('.react-flow__pane').waitFor()
    expect(await home().count()).toBe(0)
    await visit(RIDGE)
    // The project is remembered once its canvas has loaded
    await page.locator('.react-flow__node').first().waitFor()
    // A new launch has no project in its address, only the remembered one
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await openTitle(RIDGE)
    await page.locator('.react-flow__node').first().waitFor()
    expect(await home().count()).toBe(0)
  })

  it('opens from the shortcut and the title menu, returns focus, and yields to an open dialog', async () => {
    await toggle()
    await home().waitFor()
    expect(await search().evaluate(element => element === document.activeElement)).toBe(true)
    await toggle()
    await home().waitFor({ state: 'detached' })

    await switcher().click()
    await page.getByRole('menuitem', { name: 'All projects / Home', exact: true }).click()
    await home().waitFor()
    await page.keyboard.press('Escape')
    await home().waitFor({ state: 'detached' })
    expect(await switcher().evaluate(element => element === document.activeElement)).toBe(true)

    await page.keyboard.press('ControlOrMeta+Shift+B')
    await page.getByRole('tab', { name: 'Board', exact: true, selected: true }).waitFor()
    await toggle()
    await home().waitFor()
    // Keys pressed in Home never reach the board and canvas behind it
    await page.keyboard.press('ControlOrMeta+Shift+B')
    await toggle()
    await home().waitFor({ state: 'detached' })
    await page.getByRole('tab', { name: 'Board', exact: true, selected: true }).waitFor()

    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.locator('dialog[open]').waitFor()
    await toggle()
    expect(await home().count()).toBe(0)
  })

  it('opens from a long-form work while its text has focus', async () => {
    await visit(LETTERS)
    await page.getByRole('button', { name: /chapter/i }).first().click()
    const manuscript = page.getByRole('textbox', { name: 'Manuscript', exact: true })
    await manuscript.click()
    await toggle()
    await home().waitFor()
    await page.keyboard.press('Escape')
    await home().waitFor({ state: 'detached' })
    expect(await manuscript.evaluate(element => element.contains(document.activeElement))).toBe(true)
  })

  it('finds and opens one of 20 spaces in three keystrokes and Enter', async () => {
    expect(daemon.spaces.list()).toHaveLength(20)
    for (const [keys, name] of [['jad', 'Jade Elevator'], ['mnc', NEON], ['雾中', LETTERS]] as const) {
      await toggle()
      await page.keyboard.type(keys)
      await expect.poll(() => selected().textContent()).toContain(name)
      await page.keyboard.press('Enter')
      await home().waitFor({ state: 'detached' })
      await openTitle(name)
    }
  })

  it('filters real projects, works and series, and dismisses in steps', async () => {
    await toggle()
    const names = () => home().getByRole('option').locator('strong').allTextContents()
    await home().getByRole('tab', { name: 'Works', exact: true }).click()
    await expect.poll(names).toEqual([LETTERS])
    await home().getByRole('tab', { name: 'Series', exact: true }).click()
    await expect.poll(names).toEqual([SERIES])
    expect(await home().getByRole('option').textContent()).toContain('1 to review')
    await home().getByRole('tab', { name: 'Projects', exact: true }).click()
    await expect.poll(async () => (await names()).length).toBe(19)
    // A click on a tab hands the keyboard back to the search field
    await page.keyboard.type('zzz')
    await home().getByText('Nothing matches “zzz”', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => search().inputValue()).toBe('')
    expect(await home().count()).toBe(1)
    await page.keyboard.press('Escape')
    await home().waitFor({ state: 'detached' })

    await toggle()
    await home().waitFor()
    await page.mouse.click(8, 450)
    await home().waitFor({ state: 'detached' })
  })

  it('walks the cards with arrows, and hands New project and New work to their dialogs', async () => {
    await toggle()
    await home().waitFor()
    const at = () => selected().evaluate(element => { const box = element.getBoundingClientRect(); return { left: box.left, top: box.top } })
    // The open project comes first; the selection starts on the one after it
    const start = await at()
    await page.keyboard.press('ArrowRight')
    expect((await at()).left).toBeGreaterThan(start.left)
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowDown')
    const below = await at()
    expect(below.top).toBeGreaterThan(start.top)
    expect(below.left).toBe(start.left)

    await home().getByRole('button', { name: '＋ New project', exact: true }).click()
    await page.getByRole('dialog', { name: 'New project', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    expect(await home().count()).toBe(1)
    await home().getByRole('button', { name: '＋ New work', exact: true }).click()
    await page.getByRole('dialog', { name: 'New work', exact: true }).waitFor()
    expect(await home().count()).toBe(0)
  })

  it('lays out four columns at 1440 and three at 1280, with real covers', async () => {
    for (const name of ['The Storm Light', 'Arrival at Dusk', LETTERS, RIDGE, NEON, 'Tidal Notes', AURORA]) await visit(name)
    await toggle()
    await home().waitFor()
    const images = home().locator('img')
    await expect.poll(async () => { const loaded = await images.evaluateAll(list => list.map(image => (image as HTMLImageElement).naturalWidth > 0)); return loaded.length >= 4 && loaded.every(Boolean) }).toBe(true)
    const recent = home().getByRole('group').first()
    await recent.getByRole('option').filter({ hasText: NEON }).getByText('1 running', { exact: true }).waitFor()
    await recent.getByRole('option').filter({ hasText: RIDGE }).getByText('2 to review', { exact: true }).waitFor()
    await recent.getByRole('option').filter({ hasText: AURORA }).getByText('Open now', { exact: true }).waitFor()
    for (const [width, height, count] of [[1440, 900, 4], [1280, 720, 3]] as const) {
      await page.setViewportSize({ width, height })
      await expect.poll(columns).toBe(count)
      if (shotDir) {
        mkdirSync(shotDir, { recursive: true })
        await page.screenshot({ path: join(shotDir, `after-w2c-home-${width}.jpg`), type: 'jpeg', quality: 90, animations: 'disabled' })
      }
    }
    expect(errors).toEqual([])
  })
})
