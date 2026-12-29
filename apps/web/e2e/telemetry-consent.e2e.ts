// RFC 0063 consent in the real page: the first-run question and the Settings switch, with a local server in place of ours.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ClientDeclaration } from '@vis/protocol'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { telemetryServer, type TelemetryServer } from '../../../services/studiod/src/testing/telemetry-server'
import { createWebHost, type WebHost } from '../src/host/server'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const staticDir = join(root, 'apps/web/dist/client')
const ready = existsSync(chromePath()) && existsSync(join(staticDir, 'index.html'))
const artifacts = join(tmpdir(), 'vis-0063-telemetry')
const client: ClientDeclaration = { surface: 'desktop_mac', appVersion: '0.2.0', telemetry: 'allowed' }
const COPY = {
  en: { question: 'Send usage data to help improve new versions?', decline: 'Don’t send', accept: 'Send usage data', settings: 'Settings', nav: 'Usage data', view: /^View queued events/, events: 'Queued events' },
  // english-exempt: the Chinese interface is what this case checks
  'zh-CN': { question: '要发送使用数据，帮助改进新版本吗？', decline: '不发送', accept: '发送使用数据', settings: '设置', nav: '使用数据', view: /^查看待发送的事件/, events: '待发送的事件' },
} as const

describe.skipIf(!ready)('RFC 0063 telemetry consent', () => {
  let browser: Browser
  let server: TelemetryServer
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let page: Page
  const errors: string[] = []

  beforeAll(async () => { mkdirSync(artifacts, { recursive: true }); browser = await chromium.launch({ executablePath: chromePath(), headless: true }) })
  afterAll(async () => { await browser?.close() })
  beforeEach(async () => {
    errors.length = 0
    dir = mkdtempSync(join(tmpdir(), 'vis-telemetry-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    vi.stubEnv('DO_NOT_TRACK', '')
    vi.stubEnv('VIS_TELEMETRY_DISABLED', '')
    server = await telemetryServer()
  })
  afterEach(async () => {
    await page?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    await server.close()
    removeTempDir(dir)
    vi.unstubAllEnvs()
    expect(errors).toEqual([])
  })

  async function open(options: { locale?: string; width?: number; height?: number; endpoint?: string; client?: ClientDeclaration } = {}) {
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: '0.2.0', runtimes: {}, providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
      telemetry: { endpoint: options.endpoint ?? server.endpoint, buildChannel: 'release', firstFlushMs: 60_000, slowWriteMs: Infinity },
      secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(), proxySecretStore: createMemorySecretStore(), cloudSecretStore: createMemorySecretStore(),
    })
    daemon.spaces.create('Harbour at dawn')
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir, client: options.client ?? client })
    page = await browser.newPage({ locale: options.locale ?? 'en-US', viewport: { width: options.width ?? 1440, height: options.height ?? 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url)
    await page.getByRole('button', { name: options.locale === 'zh-CN' ? COPY['zh-CN'].settings : 'Settings', exact: true }).waitFor()
  }
  const inside = async (locator: ReturnType<Page['locator']>) => {
    const box = (await locator.boundingBox())!
    const { width, height } = page.viewportSize()!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    expect(box.y + box.height).toBeLessThanOrEqual(height)
    // Nothing is cut off or scrolled away inside it either
    expect(await locator.evaluate(element => [element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight])).toEqual([0, 0])
    return box
  }

  it.each((['zh-CN', 'en'] as const).flatMap(locale => ([['wide', 1440, 900], ['narrow', 960, 720]] as const).map(([name, width, height]) => [locale, name, width, height] as const)))('asks once and can be changed in Settings: %s, %s', async (locale, name, width, height) => {
    const copy = COPY[locale]
    await open({ locale: locale === 'en' ? 'en-US' : locale, width, height })
    const prompt = page.getByRole('dialog', { name: copy.question, exact: true })
    await prompt.waitFor()
    await inside(prompt)
    const [decline, accept] = [prompt.getByRole('button', { name: copy.decline, exact: true }), prompt.getByRole('button', { name: copy.accept, exact: true })]
    // Equal weight: the same size, place and style, and neither has the focus
    const looks = await Promise.all([decline, accept].map(button => button.evaluate(element => { const { color, backgroundColor, borderColor, fontWeight, fontSize } = getComputedStyle(element); return { color, backgroundColor, borderColor, fontWeight, fontSize, class: element.className, focused: element === document.activeElement, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, y: element.getBoundingClientRect().y } })))
    expect(looks[1]).toEqual(looks[0])
    expect(looks[0]!.focused).toBe(false)
    await page.screenshot({ path: join(artifacts, `prompt-${name}-${locale}.png`) })
    // No answer is no consent, closes for now, and is asked again at the next start
    await page.keyboard.press('Enter')
    expect(await prompt.count()).toBe(1)
    await page.keyboard.press('Escape')
    await prompt.waitFor({ state: 'detached' })
    await page.reload()
    await prompt.waitFor()
    expect(existsSync(join(dir, 'telemetry.db'))).toBe(false)
    await decline.click()
    await prompt.waitFor({ state: 'detached' })
    await page.reload()
    await page.getByRole('button', { name: copy.settings, exact: true }).click()
    const dialog = page.locator('dialog.provider-settings')
    await dialog.getByRole('button', { name: copy.nav, exact: true }).click()
    const toggle = dialog.getByRole('switch', { name: copy.accept, exact: true })
    await toggle.waitFor()
    expect([await toggle.isChecked(), await prompt.count()]).toEqual([false, 0])
    await page.screenshot({ path: join(artifacts, `settings-off-${name}-${locale}.png`) })
    await toggle.check()
    await dialog.getByRole('button', { name: copy.view }).waitFor()
    // The next click is the author's first action of the day
    await dialog.getByRole('button', { name: copy.view }).click()
    await expect.poll(async () => {
      const events = dialog.getByLabel(copy.events, { exact: true })
      if (await events.count()) return events.textContent()
      // Opened before that action was recorded: open the list again
      await dialog.locator('[aria-controls$="-events"]').click()
      await dialog.getByRole('button', { name: copy.view }).click()
      return ''
    }).toContain('"event_name": "day_active"')
    await page.screenshot({ path: join(artifacts, `settings-on-${name}-${locale}.png`) })
    const layout = await dialog.locator('.provider-settings-content').evaluate(element => element.scrollWidth - element.clientWidth)
    expect(layout).toBe(0)
    await toggle.uncheck()
    await dialog.locator('[aria-controls$="-events"]').waitFor({ state: 'detached' })
    expect(existsSync(join(dir, 'telemetry.db'))).toBe(false)
    expect(server.requests).toEqual([])
  })

  it('accepting from the question starts collection, and a language change keeps it', async () => {
    await open()
    const prompt = page.getByRole('dialog', { name: COPY.en.question, exact: true })
    await prompt.getByRole('button', { name: COPY.en.accept, exact: true }).click()
    await prompt.waitFor({ state: 'detached' })
    expect(existsSync(join(dir, 'telemetry.db'))).toBe(true)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.locator('dialog.provider-settings')
    await dialog.getByRole('button', { name: 'General', exact: true }).click()
    await dialog.getByRole('combobox').selectOption('zh-CN')
    await dialog.getByRole('button', { name: COPY['zh-CN'].nav, exact: true }).click()
    await dialog.getByRole('button', { name: COPY['zh-CN'].view }).waitFor()
    expect(await dialog.getByRole('switch', { name: COPY['zh-CN'].accept, exact: true }).isChecked()).toBe(true)
  })

  it('does not ask after DO_NOT_TRACK, and Settings says why nothing is collected', async () => {
    await open({ client: { ...client, telemetry: 'opted_out' } })
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const dialog = page.locator('dialog.provider-settings')
    await dialog.getByRole('button', { name: COPY.en.nav, exact: true }).click()
    await dialog.getByText(/VIS_TELEMETRY_DISABLED or DO_NOT_TRACK/).waitFor()
    expect(await page.getByRole('dialog', { name: COPY.en.question, exact: true }).count()).toBe(0)
  })

  it('shows neither the question nor the section in a build that cannot send', async () => {
    await open({ endpoint: '' })
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.locator('dialog.provider-settings').getByRole('button', { name: 'Working habits', exact: true }).waitFor()
    expect(await page.locator('dialog.provider-settings').getByRole('button', { name: COPY.en.nav, exact: true }).count()).toBe(0)
    expect(await page.getByRole('dialog', { name: COPY.en.question, exact: true }).count()).toBe(0)
  })
})
