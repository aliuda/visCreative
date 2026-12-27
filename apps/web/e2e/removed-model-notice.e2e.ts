import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EMPTY_PREVIZ, emptyPrevizPanel, type CanvasOp, type NodeView } from '@vis/protocol'
import { createMockProvider, type ProviderType } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = process.env.VIS_E2E_ARTIFACTS ?? join(tmpdir(), 'vis-removed-model-notice')
const LONG_MODEL = 'Panorama Studio Ultra High Resolution 2026 Preview'
const copy = {
  'en-US': { notice: 'The model was removed. Switched to the default model.', dismiss: 'Got it', picker: 'Model and parameters', summary: 'Parameter summary', expand: 'Expand prompt', expanded: 'Edit prompt', panel: 'Panel controls', collapse: 'Collapse dock', fit: 'Fit canvas', tile: /^Panel 1(,|$)/ },
  'zh-CN': { notice: '模型已移除，已切换默认模型', dismiss: '知道了', picker: '模型与参数', summary: '参数摘要', expand: '展开提示词', expanded: '编辑提示词', panel: '画格设置', collapse: '收起 Dock', fit: '适应画布', tile: /^画格 1(\D|$)/ },
}
type Locale = keyof typeof copy
const locales = Object.keys(copy) as Locale[]

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page | undefined
let ids: Record<string, string>
const errors: string[] = []
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })

async function open(locale: Locale) {
  page = await browser.newPage({ locale, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
  page.setDefaultTimeout(10_000)
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(host.url)
  await page.locator(`.react-flow__node[data-id="${ids.narrow}"]`).waitFor()
  await page.evaluate(() => document.fonts.ready)
  return page
}

/** Reads every box at once, measured from the composer's content edges, so a composer that moves cannot mix two layouts. */
function layout(composer: Locator, locale: Locale) {
  const { notice, dismiss, picker, summary } = copy[locale]
  return composer.evaluate((shell, names) => {
    const panel = shell.querySelector('.vis-prompt-panel')!
    const style = getComputedStyle(panel)
    const left = panel.getBoundingClientRect().left + panel.clientLeft + parseFloat(style.paddingLeft)
    const right = panel.getBoundingClientRect().left + panel.clientLeft + panel.clientWidth - parseFloat(style.paddingRight)
    const box = (target: Element | Range) => {
      const rect = target.getBoundingClientRect()
      return { left: rect.left - left, right: right - rect.right, top: rect.top, bottom: rect.bottom, height: rect.height }
    }
    const footer = panel.querySelector('.vis-prompt-footer')!
    const button = (label: string) => footer.querySelector(`[aria-label="${label}"]`)!
    const send = [...footer.querySelectorAll('button')].at(-1)!
    const status = [...panel.querySelectorAll('[role=status]')].find(item => item.textContent!.includes(names.notice))
    const walker = document.createTreeWalker(status ?? document.createElement('i'), NodeFilter.SHOW_TEXT)
    const words = document.createRange()
    while (walker.nextNode()) if (walker.currentNode.textContent === names.notice) words.selectNodeContents(walker.currentNode)
    const dismiss = status?.querySelector('button')
    return {
      notice: status && dismiss ? { words: box(words), dismiss: box(dismiss), name: dismiss.textContent } : null,
      picker: box(button(names.picker)), summary: box(button(names.summary)), send: box(send),
      sideways: panel.scrollWidth - panel.clientWidth,
    }
  }, { notice, dismiss, picker, summary })
}
type Layout = Awaited<ReturnType<typeof layout>>

/** The controls' places in their row, without the row's own height on the page. */
const row = ({ picker, summary, send }: Layout) => [picker, summary, send].map(box => [box.left, box.right, box.top - send.top, box.height].map(Math.round))

async function checkNotice(composer: Locator, locale: Locale, name: string) {
  const { notice, dismiss } = copy[locale]
  const status = composer.getByRole('status').filter({ hasText: notice })
  await status.waitFor()
  await page!.screenshot({ path: join(screenshots, `${name}-${locale}.png`), animations: 'disabled' })
  await composer.locator('.vis-prompt-panel').screenshot({ path: join(screenshots, `${name}-${locale}-composer.png`), animations: 'disabled' })
  const shown = await layout(composer, locale)
  const { words, dismiss: button } = shown.notice!
  // The words start where the picker starts and the button ends where the send button ends, on a line of their own above both.
  expect(Math.abs(words.left - shown.picker.left)).toBeLessThan(1)
  expect(Math.abs(button.right - shown.send.right)).toBeLessThan(1)
  expect(Math.abs(shown.send.right)).toBeLessThan(1)
  expect(words.right).toBeGreaterThan(button.right)
  expect(Math.abs((words.top + words.bottom) / 2 - (button.top + button.bottom) / 2)).toBeLessThan(2)
  expect(Math.max(words.bottom, button.bottom)).toBeLessThanOrEqual(Math.min(shown.picker.top, shown.summary.top, shown.send.top))
  expect(shown.sideways).toBe(0)
  await status.getByRole('button', { name: dismiss, exact: true }).click()
  await status.waitFor({ state: 'detached' })
  // Dismissing takes away the notice's line and nothing else.
  const dismissed = await layout(composer, locale)
  expect(row(shown)).toEqual(row(dismissed))
  await composer.locator('.vis-prompt-panel').screenshot({ path: join(screenshots, `${name}-${locale}-dismissed.png`), animations: 'disabled' })
}

describe.skipIf(!ready)('Removed model notice', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-removed-model-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    const mock = createMockProvider({ latencyMs: 0 })
    const longName: ProviderType = {
      type: 'long-name', label: { zh: 'Long name', en: 'Long name' }, needsKey: false, kinds: ['image'], regions: [], allowCustomBaseUrl: true,
      knownModels: [{ id: 'long-image', kind: 'image', label: LONG_MODEL }], verified: false,
      help: { consoleUrl: 'https://example.invalid', key: { zh: 'Local test only', en: 'Local test only' } },
      create: config => ({ ...mock, id: config.id, type: config.type, models: ['long-image'], defaultModels: { image: 'long-image' }, configuration: config,
        async submit() { throw new Error('This fixture must never submit') } }),
    }
    writeFileSync(join(dir, 'providers.json'), JSON.stringify({
      providers: [{ id: 'long-name', type: 'long-name', label: 'Example service', baseUrl: 'https://example.invalid', imageModels: [{ id: 'long-image', label: LONG_MODEL }], videoModels: [], audioModels: [] }],
      defaults: {}, limits: { maxConcurrent: 3, dailyImage: 5, dailyVideo: 5, dailyAudio: 5 },
    }))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'e2e', runtimes: {}, secretStore: createMemorySecretStore(), providerTypes: [longName], providers: [{ ...mock, kinds: ['image', 'video'], models: ['mock-image-1', 'mock-video-1'], defaultModels: { image: 'mock-image-1', video: 'mock-video-1' } }],
      defaults: { image: { provider: 'long-name', model: 'long-image' }, video: { provider: 'mock' } } })
    const { spaceId } = daemon.spaces.create('Removed model')
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const generation = { provider: 'mock', model: 'removed-model', params: {} }
    ids = (await apply([
      { op: 'node.create', tempId: 'narrow', kind: 'video', title: 'Harbour', x: 0, y: 0, w: 280, h: 200, prompt: 'The harbour at night, lanterns on the water', generation },
      { op: 'node.create', tempId: 'wide', kind: 'image', title: 'Lighthouse', x: 700, y: 0, w: 480, h: 200, prompt: 'A lighthouse in the morning fog', generation },
      // No service offers audio here, so there is no default model to name and no settings to sum up.
      { op: 'node.create', tempId: 'unavailable', kind: 'audio', title: 'Waves', x: 700, y: 500, w: 280, h: 160, prompt: 'Waves against the pier', generation },
      { op: 'node.create', tempId: 'previz', kind: 'previz', title: 'Board', x: 0, y: -450, w: 600, h: 250 },
      { op: 'node.setGeneration', nodeId: 'previz', generation },
    ])).idMap
    const board = ((await admin.call('canvas.get', {})).nodes as NodeView[]).find(node => node.nodeId === ids.previz)!.slots[0]!
    await apply([{ op: 'previz.set', slotId: board.slotId, expectedRevision: board.revision, doc: { ...EMPTY_PREVIZ, panels: [{ ...emptyPrevizPanel('p1'), note: 'Wide shot of the pier' }] } }])
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  afterEach(async () => {
    await page?.close()
    page = undefined
    expect(errors.splice(0)).toEqual([])
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it.each(locales.flatMap(locale => (['narrow', 'wide', 'unavailable'] as const).map(node => ({ locale, node }))))('keeps its own line above the controls of a $node composer in $locale', async ({ locale, node }) => {
    const page = await open(locale)
    await page.locator(`.react-flow__node[data-id="${ids[node]}"] .vis-node-label`).click()
    await checkNotice(page.locator('.vis-prompt-shell'), locale, node)
  })

  it.each(locales)('keeps its own line in the expanded composer in %s', async locale => {
    const page = await open(locale)
    await page.locator(`.react-flow__node[data-id="${ids.wide}"] .vis-node-label`).click()
    await page.getByRole('button', { name: copy[locale].expand, exact: true }).click()
    await checkNotice(page.getByRole('dialog', { name: copy[locale].expanded, exact: true }), locale, 'expanded')
  })

  it.each(locales)('keeps its own line in the shot panel controls in %s', async locale => {
    const page = await open(locale)
    await page.locator(`.react-flow__node[data-id="${ids.previz}"]`).getByRole('button', { name: copy[locale].tile }).click()
    await checkNotice(page.getByRole('region', { name: copy[locale].panel, exact: true }), locale, 'shot-panel')
  })

  it.each(locales)('keeps its own line in a small window in %s', async locale => {
    const page = await open(locale)
    // The dock would lie over the canvas in the small window, and its own button can be out of reach there.
    await page.getByRole('button', { name: copy[locale].collapse, exact: true }).click()
    await page.setViewportSize({ width: 330, height: 800 })
    await page.getByRole('button', { name: copy[locale].fit, exact: true }).click()
    await page.locator(`.react-flow__node[data-id="${ids.narrow}"] .vis-node-label`).click()
    await checkNotice(page.locator('.vis-prompt-shell'), locale, 'small-window')
  })

  it('returns to the model picker on Escape and keeps the shot panel with its typed prompt', async () => {
    const page = await open('en-US')
    await page.locator(`.react-flow__node[data-id="${ids.previz}"]`).getByRole('button', { name: copy['en-US'].tile }).click()
    const panel = page.getByRole('region', { name: 'Panel controls', exact: true })
    const prompt = panel.getByRole('textbox', { name: 'Prompt', exact: true })
    await prompt.fill('Words the author just typed')
    await panel.getByRole('button', { name: 'Got it', exact: true }).focus()
    await page.keyboard.press('Escape')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Model and parameters')
    expect(await prompt.textContent()).toBe('Words the author just typed')
    expect(await panel.getByRole('button', { name: 'Got it', exact: true }).isVisible()).toBe(true)
  })

  it.each([
    { trigger: 'Model and parameters', popup: 'Choose model and parameters', stepsBack: 1 },
    { trigger: 'Parameter summary', popup: 'Generation parameters', stepsBack: 2 },
  ])('closes the $popup popup when focus moves to the notice, not when it moves into the popup', async ({ trigger, popup, stepsBack }) => {
    const page = await open('en-US')
    await page.locator(`.react-flow__node[data-id="${ids.narrow}"] .vis-node-label`).click()
    const dismiss = page.getByRole('button', { name: 'Got it', exact: true })
    const dialog = page.getByRole('dialog', { name: popup, exact: true })
    await page.getByRole('button', { name: trigger, exact: true }).focus()
    await page.keyboard.press('Enter')
    await dialog.waitFor()
    await page.keyboard.press('Tab')
    expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true)
    await page.keyboard.press('Shift+Tab')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(trigger)
    expect(await dialog.isVisible()).toBe(true)
    for (let step = 0; step < stepsBack; step++) await page.keyboard.press('Shift+Tab')
    expect(await dismiss.evaluate(button => button === document.activeElement)).toBe(true)
    await dialog.waitFor({ state: 'detached', timeout: 2000 })
    // Nothing lies over the focused button.
    expect(await dismiss.evaluate(button => {
      const box = button.getBoundingClientRect()
      return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === button
    })).toBe(true)
  })
})
