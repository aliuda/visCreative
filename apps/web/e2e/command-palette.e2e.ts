import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, NodeView, TimelineDoc } from '../../../packages/protocol/src/index'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0060: the command palette over the canvas, the timeline and the writing page, against a real studiod.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
const ready = hasFfmpeg && existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-command-palette')
type PageLocale = 'en-US' | 'zh-CN'
const NAMES = {
  'en-US': { palette: 'Command palette', open: 'Open timeline', writing: 'Open writing page', page: 'Writing page', manuscript: 'Manuscript', fit: 'Fit canvas' },
  'zh-CN': { palette: '命令面板', open: '打开剪辑', writing: '打开写作页', page: '写作页', manuscript: '正文', fit: '适应画布' },
} as const

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const nodeOf = async (title: string) => (await nodes()).find(node => node.title === title)!
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const clipCount = async () => {
  const content = (await nodeOf('Cut')).slots.find(slot => slot.slotKey === 'main')!.content
  return content.type === 'timeline' ? (content.doc as TimelineDoc).tracks[0]!.clips.length : -1
}

async function openPage(locale: PageLocale = 'en-US', { width = 1600, platform }: { width?: number; platform?: string } = {}) {
  const page = await browser.newPage({ locale, viewport: { width, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10_000)
  page.on('pageerror', error => errors.push(error.message))
  // The app and CodeMirror both choose their Mac keys by this value
  if (platform) await page.addInitScript(value => Object.defineProperty(Navigator.prototype, 'platform', { get: () => value }), platform)
  await page.goto(host.url, { waitUntil: 'domcontentloaded' })
  await page.locator('.react-flow__node').first().waitFor()
  return page
}
const palette = (page: Page, locale: PageLocale = 'en-US') => page.getByRole('dialog', { name: NAMES[locale].palette, exact: true })
const field = (page: Page) => page.locator('.vis-command-palette input')
const options = (page: Page) => page.locator('.vis-command-palette [role="option"]')
const active = (page: Page) => page.locator('.vis-command-palette [role="option"][aria-selected="true"] > span')
const zoomOf = (page: Page) => page.locator('.react-flow__viewport').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).a)
const focusIn = (page: Page, selector: string) => page.evaluate(value => !!document.activeElement?.closest(value), selector)
async function openPalette(page: Page, locale: PageLocale = 'en-US') {
  await page.keyboard.press('ControlOrMeta+k')
  await palette(page, locale).waitFor()
}
async function run(page: Page, query: string) {
  await openPalette(page)
  await field(page).fill(query)
  await page.keyboard.press('Enter')
  await palette(page).waitFor({ state: 'detached' })
}
const card = async (page: Page, title: string) => page.locator(`.react-flow__node[data-id="${(await nodeOf(title)).nodeId}"]`)
async function openCut(page: Page, locale: PageLocale = 'en-US') {
  await page.getByRole('button', { name: NAMES[locale].fit, exact: true }).click()
  await (await card(page, 'Cut')).locator('.vis-node-label').click()
  await page.getByRole('button', { name: NAMES[locale].open, exact: true }).first().click()
  const editor = page.getByRole('dialog', { name: 'Cut', exact: true })
  await editor.locator('[data-clip-id]').first().waitFor()
  return editor
}
async function openWriting(page: Page, locale: PageLocale = 'en-US') {
  await page.getByRole('button', { name: NAMES[locale].fit, exact: true }).click()
  await (await card(page, 'Draft')).getByRole('button', { name: NAMES[locale].writing, exact: true }).click()
  const editor = page.getByRole('dialog', { name: NAMES[locale].page, exact: true })
  await editor.getByRole('textbox', { name: NAMES[locale].manuscript, exact: true }).waitFor()
  return editor
}

describe.skipIf(!ready)('command palette', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-command-palette-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'command-palette-e2e', runtimes: {}, providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } }, secretStore: createMemorySecretStore() })
    const spaceId = daemon.spaces.create('Commands').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const file = join(dir, 'blue.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=160x90:rate=30:duration=4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', file], { shell: false, windowsHide: true })
    const assetVersionId = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(file), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 4000, fps: 30 }).assetVersionId
    await apply([
      { op: 'node.create', tempId: 'draft', kind: 'text', title: 'Draft', x: 100, y: 200, w: 320, h: 240, format: 'markdown', content: { text: 'First line here\nSecond line' } },
      { op: 'node.create', tempId: 'shot', kind: 'video', title: 'Shot', x: 500, y: 200, content: { assetVersionId } },
      { op: 'node.create', tempId: 'empty', kind: 'image', title: 'Empty', x: 500, y: 520, prompt: 'A quiet ' },
    ])
    await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Cut', x: 900, y: 200, content: { timelineFrom: [(await nodeOf('Shot')).nodeId] } }])
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 60_000)
  afterEach(() => { expect(errors.splice(0)).toEqual([]) })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it('finds every visible main action by its name in either language, on the canvas, the timeline and the writing page', async () => {
    const pages = { 'en-US': await openPage('en-US'), 'zh-CN': await openPage('zh-CN') }
    const both = Object.keys(pages) as PageLocale[]
    // The names come from the buttons on screen, in the same order in both languages, so a new button without a command fails
    const names = async (selector: string) => {
      const read = (page: Page) => page.locator(selector).evaluateAll(elements => elements.filter(element => element.getClientRects().length).map(element => (element.getAttribute('aria-label') ?? element.textContent ?? '').replace(/^\+ /, '')
        // Comments adds how many are open
        .replace(/[,，].*/, '').trim()))
      const [en, zh] = [await read(pages['en-US']), await read(pages['zh-CN'])]
      expect(zh).toHaveLength(en.length)
      expect(en.length).toBeGreaterThan(0)
      return en.map((name, index) => [name, zh[index]!] as const)
    }
    const missing: string[] = []
    const search = async (view: string, actions: (readonly [string, string])[]) => {
      for (const locale of both) {
        const page = pages[locale]
        await openPalette(page, locale)
        for (const query of actions.flat()) {
          await field(page).fill(query)
          await page.waitForFunction(value => document.querySelector<HTMLInputElement>('.vis-command-palette input')?.value === value, query)
          if (!await options(page).count()) missing.push(`${view} ${locale}: ${query}`)
        }
        await page.keyboard.press('Escape')
        await palette(page, locale).waitFor({ state: 'detached' })
      }
    }
    await search('canvas', await names('.vis-canvas-toolbar > button, .vis-canvas-navigation button, .vis-canvas-history button'))
    await search('header', [['Settings', '设置'], ['Library', '资产库'], ['Work inbox', '工作收件箱'], ['Running', '运行中'], ['usage', '今日用量'], ['Board', '看板'], ['Home', '主页'], ['Sessions', '会话'], ['New work', '新建作品'], ['Import project', '导入项目']])
    for (const locale of both) await openCut(pages[locale], locale)
    await search('timeline', await names('.vis-tl-toolbar button'))
    // More is only a menu; what it holds has commands of its own
    await search('timeline header', await names('.vis-tl-header button:not(.vis-tl-more button)'))
    await search('timeline menu', [['Download', '下载'], ['Show on canvas', '在画布上显示']])
    for (const locale of both) {
      await pages[locale].keyboard.press('Escape')
      await pages[locale].locator('.vis-tl-editor').waitFor({ state: 'detached' })
      await openWriting(pages[locale], locale)
    }
    await search('writing', await names('.vis-writing-header button'))
    expect(missing).toEqual([])
    for (const locale of both) await pages[locale].close()
  }, 90_000)

  it('opens over the canvas prompt, keeps its text, and gives the focus back', async () => {
    const page = await openPage()
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await (await card(page, 'Empty')).locator('.vis-node-label').click()
    const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true })
    await prompt.click()
    await page.keyboard.type('harbor')
    // The caret in the middle: the prompt saves and draws its text again while the palette is open
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
    await openPalette(page)
    await page.keyboard.type('settings')
    await expect.poll(() => active(page).innerText()).toBe('Settings')
    await page.keyboard.press('Escape')
    await palette(page).waitFor({ state: 'detached' })
    // The prompt takes no focus until its save returns
    await expect.poll(() => focusIn(page, '.vis-prompt-ref-input')).toBe(true)
    await page.keyboard.type(' dawn')
    expect(await prompt.innerText()).toContain('har dawnbor')
    await page.close()
  })

  it('gives the prompt its focus and caret back when the palette closes before the prompt has saved', async () => {
    const page = await openPage()
    let held: (() => void) | undefined
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
      const server = route.connectToServer()
      route.onMessage(message => {
        if (!held && String(message).includes('lantern')) held = () => server.send(message)
        else server.send(message)
      })
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.react-flow__node').first().waitFor()
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await (await card(page, 'Empty')).locator('.vis-node-label').click()
    const prompt = page.getByRole('textbox', { name: 'Prompt', exact: true })
    await prompt.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('lantern')
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')
    await openPalette(page)
    await expect.poll(() => !!held).toBe(true)
    await page.keyboard.press('Escape')
    await palette(page).waitFor({ state: 'detached' })
    // Read only while it saves, so nothing can have the focus yet
    expect(await prompt.getAttribute('contenteditable')).toBe('false')
    held!()
    await expect.poll(() => focusIn(page, '.vis-prompt-ref-input')).toBe(true)
    await page.keyboard.type(' dawn')
    expect(await prompt.innerText()).toContain('lant dawnern')
    await page.close()
  })

  it('moves with wrapping arrows, keeps the focus in the field, remembers recent commands and gives way to dialogs', async () => {
    const page = await openPage()
    await openPalette(page)
    const box = (await palette(page).boundingBox())!
    expect([box.width, box.y]).toEqual([640, 96])
    expect(box.height).toBeLessThanOrEqual(480)
    expect((await options(page).first().boundingBox())!.height).toBe(36)
    const first = await active(page).innerText()
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => active(page).innerText()).toBe(await options(page).last().locator('span').innerText())
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => active(page).innerText()).toBe(first)
    await page.keyboard.press('Tab')
    await page.locator('.vis-command-group').first().click()
    expect(await field(page).evaluate(element => element === document.activeElement)).toBe(true)
    await page.keyboard.press('Escape')
    await palette(page).waitFor({ state: 'detached' })

    await run(page, 'settings')
    const settings = page.locator('dialog[open]')
    await settings.waitFor()
    await page.keyboard.press('ControlOrMeta+k')
    await page.waitForTimeout(200)
    expect(await palette(page).count()).toBe(0)
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached' })
    await openPalette(page)
    expect(await page.getByRole('group', { name: 'Recent', exact: true }).getByRole('option').allInnerTexts()).toEqual([expect.stringContaining('Settings')])
    await page.close()
  })

  it('does nothing over an editor that has no commands', async () => {
    const page = await openPage()
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await run(page, 'shot previz')
    await expect.poll(async () => (await nodes()).filter(node => node.kind === 'previz').length).toBe(1)
    await page.getByRole('button', { name: 'Open shot previz', exact: true }).first().click()
    const editor = page.locator('.vis-pv-editor')
    await editor.waitFor()
    await page.keyboard.press('ControlOrMeta+k')
    await page.waitForTimeout(200)
    expect(await palette(page).count()).toBe(0)
    expect(await editor.count()).toBe(1)
    await page.close()
    // Leave the shared canvas as the other cases expect it
    await apply([{ op: 'node.delete', nodeId: (await nodes()).find(node => node.kind === 'previz')!.nodeId }])
  })

  it('splits and undoes in the timeline, and its Escape never clears the selection', async () => {
    const page = await openPage()
    const editor = await openCut(page)
    const clip = editor.locator('[data-clip-id]').first()
    await clip.click()
    await expect.poll(() => clip.getAttribute('aria-selected')).toBe('true')
    await page.keyboard.press('Shift+ArrowRight')
    await openPalette(page)
    expect(await page.locator('.vis-command-palette [role="group"]').first().getAttribute('aria-label')).toBe('Timeline')
    // S, Delete and Escape are timeline shortcuts; here they belong to the field
    await page.keyboard.type('s')
    await page.keyboard.press('Backspace')
    await page.keyboard.press('Escape')
    await palette(page).waitFor({ state: 'detached' })
    expect(await clip.getAttribute('aria-selected')).toBe('true')
    expect(await clipCount()).toBe(1)

    await run(page, 'split')
    await expect.poll(clipCount).toBe(2)
    expect(await focusIn(page, '.vis-tl-editor')).toBe(true)
    await run(page, '撤销')
    await expect.poll(clipCount).toBe(1)
    await run(page, 'snapshots')
    await editor.locator('.vis-tl-snapshots-toggle[aria-expanded="true"]').waitFor()
    await run(page, 'snapshots')
    await run(page, 'srt/vtt')
    await editor.getByRole('menu', { name: 'SRT/VTT', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await clip.click()
    await editor.locator('.vis-tl-history [aria-disabled="true"]').first().waitFor()
    // The key still works after the palette, and Mod+0 still means fit
    await page.keyboard.press('ControlOrMeta+Shift+z')
    await expect.poll(clipCount).toBe(2)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(clipCount).toBe(1)
    const width = async () => (await clip.boundingBox())!.width
    const before = await width()
    await page.keyboard.press('ControlOrMeta+0')
    await expect.poll(width).toBeGreaterThan(before)
    await page.close()
  })

  it('keeps Ctrl+K for deleting to the line end on macOS, where Cmd+K opens the palette from the manuscript', async () => {
    const page = await openPage('en-US', { platform: 'MacIntel' })
    const editor = await openWriting(page)
    const input = editor.getByRole('textbox', { name: 'Manuscript', exact: true })
    await input.locator('.cm-line').first().click()
    await page.keyboard.press('Home')
    await page.keyboard.press('Control+k')
    await expect.poll(() => input.locator('.cm-line').allInnerTexts()).toEqual(['\n', 'Second line'])
    expect(await palette(page).count()).toBe(0)
    await page.keyboard.press('Meta+k')
    await palette(page).waitFor()
    expect(await page.locator('.vis-command-palette [role="group"]').first().getAttribute('aria-label')).toBe('Writing')
    await page.keyboard.type('undo')
    await page.keyboard.press('Enter')
    await expect.poll(() => input.locator('.cm-line').allInnerTexts()).toEqual(['First line here', 'Second line'])
    expect(await focusIn(page, '.cm-content')).toBe(true)
    await page.close()
  })

  it('opens with Ctrl+K elsewhere, from the manuscript too', async () => {
    const page = await openPage('en-US', { platform: 'Win32' })
    await openWriting(page)
    await page.keyboard.press('Control+k')
    await palette(page).waitFor()
    await page.keyboard.press('Escape')
    await palette(page).waitFor({ state: 'detached' })
    // Its Escape did not close the writing page behind it
    expect(await page.getByRole('dialog', { name: 'Writing page', exact: true }).count()).toBe(1)
    await page.close()
  })

  it('leaves Enter and Escape to an input method', async () => {
    const page = await openPage()
    const cdp = await page.context().newCDPSession(page)
    const press = async (key: string, code: number) => {
      for (const type of ['rawKeyDown', 'keyUp'] as const) await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code })
    }
    await openPalette(page)
    for (const text of ['s', 'she', '设置']) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await expect.poll(() => active(page).innerText()).toBe('Settings')
    await press('Enter', 13)
    await page.waitForTimeout(200)
    expect(await palette(page).count()).toBe(1)
    expect(await page.locator('dialog[open]').count()).toBe(1)
    await cdp.send('Input.insertText', { text: '设置' })
    await page.keyboard.press('Enter')
    await palette(page).waitFor({ state: 'detached' })
    await page.locator('dialog[open]').waitFor()
    await page.close()
  })

  it('zooms the canvas with its keys only while it is on screen', async () => {
    const page = await openPage()
    await page.locator('.react-flow__pane').click({ position: { x: 700, y: 750 } })
    await page.keyboard.press('ControlOrMeta+0')
    await expect.poll(() => zoomOf(page)).toBeCloseTo(1, 5)
    await page.keyboard.press('ControlOrMeta+=')
    await expect.poll(() => zoomOf(page)).toBeCloseTo(1.2, 5)
    await page.keyboard.press('ControlOrMeta+-')
    await expect.poll(() => zoomOf(page)).toBeCloseTo(1, 5)
    await page.keyboard.press('Shift+Digit1')
    await expect.poll(() => zoomOf(page)).not.toBeCloseTo(1, 5)
    const fitted = await zoomOf(page)
    await (await card(page, 'Draft')).locator('.vis-node-label').click()
    await page.keyboard.press('ControlOrMeta+=')
    await expect.poll(() => zoomOf(page)).not.toBeCloseTo(fitted, 5)
    await page.keyboard.press('Shift+Digit2')
    const centred = async () => {
      const [node, canvas] = [(await (await card(page, 'Draft')).boundingBox())!, (await page.locator('.vis-canvas-wrap').boundingBox())!]
      return Math.abs(node.x + node.width / 2 - canvas.x - canvas.width / 2)
    }
    await expect.poll(centred).toBeLessThan(2)
    const zoom = await zoomOf(page)
    await run(page, 'switch to board')
    await page.keyboard.press('ControlOrMeta+0')
    await run(page, 'switch to canvas')
    expect(await zoomOf(page)).toBeCloseTo(zoom, 5)
    await page.close()
  })

  it.each(['en-US', 'zh-CN'] as const)('fits narrow and wide windows: %s', async locale => {
    const page = await openPage(locale)
    for (const width of [1600, 1280, 400]) {
      await page.setViewportSize({ width, height: 1000 })
      await openPalette(page, locale)
      const box = (await palette(page, locale).boundingBox())!
      expect(box.width).toBe(Math.min(640, width - 32))
      expect(box.x).toBeCloseTo((width - box.width) / 2, 0)
      await page.screenshot({ path: join(screenshots, `full-${locale}-${width}.png`) })
      if (width >= 1280) {
        await field(page).fill('canvas')
        await page.screenshot({ path: join(screenshots, `results-${locale}-${width}.png`) })
        await field(page).fill('qqqq')
        await page.locator('.vis-command-empty').waitFor()
        await page.screenshot({ path: join(screenshots, `empty-${locale}-${width}.png`) })
      }
      await page.keyboard.press('Escape')
      await palette(page, locale).waitFor({ state: 'detached' })
    }
    await page.close()
  })
})
