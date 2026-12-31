import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { deepseekRuntime } from '../../../services/studiod/src/deepseek'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const rows = ['speed.live', 'speed.average', 'latency.firstOutput', 'usage.outputTokens', 'time.active']
const manifest = {
  apiVersion: 'vis.plugin/1', id: 'test.speed', version: '1.0.0', name: { en: 'Test speed' }, capabilities: ['metrics.outputSpeed'],
  settings: [{ key: 'show-first-output', type: 'boolean', label: { en: 'Show first output' }, default: true }],
  contributes: { views: [{ id: 'speed', name: { en: 'Test speed' }, surfaces: {
    'chat.statusChip': { live: 'speed.live', idle: 'speed.average' }, 'chat.popover': { rows: ['speed.average', 'latency.firstOutput'] },
    'canvas.hudChip': { live: 'speed.live', idle: 'speed.average' }, 'overlay.popover': { rows: ['speed.average'] },
    'sidebar.panel': { rows },
  } }] },
}

// Inject a fixed value only for the layout and lost-connection checks. The streaming cases below use native Agent messages.
describe.skipIf(!ready)('Plugin displays', () => {
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let admin: StudiodLink
  let browser: Browser
  let page: Page
  let socket: WebSocketRoute
  let spaceId: string
  let sessionId: string
  let workDir: string
  const errors: string[] = []

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-plugin-displays-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    const dataDir = join(dir, 'data')
    mkdirSync(join(dataDir, 'plugins', manifest.id), { recursive: true })
    writeFileSync(join(dataDir, 'plugins', manifest.id, 'plugin.json'), JSON.stringify(manifest))
    daemon = await startStudiod({ dataDir, studiodVersion: 'plugin-displays-e2e', secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } },
      runtimes: { codex: codexRuntime({ dataDir, socketPath: studiodEndpoint(dataDir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) } })
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    spaceId = daemon.spaces.create('Harbor').spaceId
    await admin.call('events.subscribe', { spaceId })
    await admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops: [
      { op: 'node.create', tempId: 'book', kind: 'text', title: 'The crossing', format: 'markdown', x: 100, y: 200, content: { text: '# The letter\n\nFog lay on the river.' } },
      { op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Harbor cut', x: 700, y: 200 },
    ] })
    const { item } = await admin.call('work.create', { requestId: crypto.randomUUID(), title: 'Harbor shots', chat: { agentKind: 'codex' } })
    sessionId = item.sessions[0].sessionId
    workDir = item.workDir
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, reducedMotion: 'reduce' })
    page = await context.newPage()
    page.setDefaultTimeout(10_000)
    errors.length = 0
    page.on('pageerror', error => errors.push(error.message))
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => { socket = route; route.connectToServer() })
    const url = new URL(host.url)
    url.searchParams.set('space', spaceId)
    await page.goto(url.href)
    await page.locator('.react-flow__node').first().waitFor()
  }, 60_000)
  afterEach(async () => {
    await browser?.close(); admin?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const sidebar = () => page.locator('.plugin-sidebar')
  const panel = () => page.getByRole('region', { name: 'Test speed', exact: true })
  const header = () => page.locator('.app-header').getByRole('button', { name: 'Plugin sidebar', exact: true })
  const chat = () => page.locator('.vis-session-heading .vis-monitor-chip')
  const canvas = () => page.locator('.vis-canvas-hud .vis-monitor-chip')
  const editor = () => page.locator('.vis-writing-editor')
  const width = async () => Math.round((await sidebar().boundingBox())?.width ?? -1)
  const settings = async (action: (dialog: ReturnType<typeof page.getByRole>) => Promise<void>) => {
    await button('Settings').click()
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
    await dialog.getByRole('button', { name: 'Plugins', exact: true }).click()
    await dialog.getByRole('button', { name: 'Test speed', exact: true }).click()
    await action(dialog)
    await dialog.getByRole('button', { name: 'Close settings', exact: true }).click()
  }
  const placeView = async () => {
    await settings(async dialog => {
      for (const place of ['Chat', 'Canvas', 'Sidebar']) {
        await dialog.getByRole('checkbox', { name: place, exact: true }).click()
        await expect.poll(() => dialog.getByRole('checkbox', { name: place, exact: true }).isChecked()).toBe(true)
      }
      await dialog.getByText('Open a session to see its output speed.', { exact: true }).waitFor()
    })
  }
  const activeTurn = async () => (await admin.call('session.list') as { sessions: { sessionId: string; activeTurnId: string | null }[] }).sessions.find(session => session.sessionId === sessionId)!.activeTurnId
  const measure = (turnId: string, live: number | null) => socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'events.turnSpeed', params: { sessionId, turnId, live, firstOutputMs: 900 } }))

  it('places a view from Settings and shows one session’s speed in chat, on the canvas and in the sidebar', async () => {
    expect([await sidebar().count(), await header().count(), await page.locator('.vis-canvas-hud').count()]).toEqual([0, 0, 0])
    // Between the sidebar and the dock the canvas needs 951px for its own display
    await page.setViewportSize({ width: 1800, height: 1000 })
    await placeView()
    await expect.poll(width).toBe(280)
    await panel().getByText('Open a session to see its output speed.', { exact: true }).waitFor()
    await page.getByRole('complementary', { name: 'Sessions', exact: true }).getByText('Harbor shots', { exact: true }).click()
    await panel().getByText('Figures appear after the Agent finishes a turn.', { exact: true }).waitFor()
    expect([await chat().count(), await canvas().count()]).toEqual([0, 0])

    writeFileSync(join(workDir, '.vis-e2e-script.json'), JSON.stringify({ scenario: 'hold' }))
    await page.getByRole('textbox', { name: 'Message the Agent', exact: true }).fill('Hold on')
    await button('Send').click()
    await expect.poll(activeTurn).not.toBeNull()
    const turnId = (await activeTurn())!
    // The page learns of the turn on its own time, so repeat the number as the daemon would
    await expect.poll(async () => { measure(turnId, 42); return chat().count() }).toBe(1)
    expect(await chat().innerText()).toMatch(/≈ 42\s*tok\/s/)
    expect(await canvas().innerText()).toMatch(/≈ 42\s*tok\/s/)
    await panel().getByText('≈ 42 tok/s', { exact: true }).waitFor()
    await panel().getByText('900 ms', { exact: true }).waitFor()
    // In a narrower window the canvas display makes way for the tools, and the other two stay
    await page.setViewportSize({ width: 1600, height: 1000 })
    await expect.poll(async () => { measure(turnId, 43); return [await canvas().isVisible(), await chat().isVisible()] }).toEqual([false, true])
    await page.setViewportSize({ width: 1800, height: 1000 })
    await expect.poll(async () => { measure(turnId, 42); return canvas().isVisible() }).toBe(true)
    await canvas().click()
    const popover = page.getByRole('dialog', { name: 'Test speed', exact: true })
    await popover.waitFor()
    const [island, box] = [(await page.locator('.vis-canvas-hud').boundingBox())!, (await popover.boundingBox())!]
    expect([Math.round(box.x), Math.round(island.y - box.y - box.height)]).toEqual([Math.round(island.x), 6])
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
    // Nothing more arrives, so the number does not outlive its 2.5 seconds
    await Promise.all([chat(), canvas()].map(chip => chip.waitFor({ state: 'detached', timeout: 5000 })))

    await button('Stop').click()
    await expect.poll(activeTurn).toBeNull()
    await panel().getByText('No average: the last turn did not finish.', { exact: true }).waitFor()
    expect(errors).toEqual([])
  })

  it('keeps the sidebar through a reload, beside the writing page, under the timeline and as a popover without room', async () => {
    await placeView()
    await expect.poll(width).toBe(280)
    const edge = (await page.getByRole('separator', { name: 'Resize plugin sidebar', exact: true }).boundingBox())!
    await page.mouse.move(edge.x + 4, 500)
    await page.mouse.down()
    await page.mouse.move(edge.x + 44, 500, { steps: 4 })
    await page.mouse.up()
    expect(await width()).toBe(320)
    await page.reload()
    await expect.poll(width).toBe(320)
    expect(await page.evaluate(() => localStorage.getItem('vis.pluginSidebar'))).toBe('{"open":true,"width":320}')

    await button('Fit canvas').click()
    const canvasWidth = () => page.locator('.app-canvas').boundingBox().then(box => box!.width)
    const before = await canvasWidth()
    await button('Open writing page').first().click()
    await editor().waitFor()
    expect(Math.round((await editor().boundingBox())!.x)).toBe(320)
    expect(await canvasWidth()).toBe(before)
    await button('Collapse plugin sidebar').click()
    const toggle = editor().getByRole('button', { name: 'Plugin sidebar', exact: true })
    expect(await toggle.evaluate(element => element === document.activeElement)).toBe(true)
    expect(Math.round((await editor().boundingBox())!.x)).toBe(0)
    await toggle.click()
    await expect.poll(width).toBe(320)
    await button('Close writing page').click()
    await editor().waitFor({ state: 'detached' })

    await button('Fit canvas').click()
    await page.locator('.react-flow__node').filter({ hasText: 'Harbor cut' }).click()
    await button('Open timeline').click()
    const timeline = page.locator('.vis-tl-editor')
    await timeline.waitFor()
    expect(await page.evaluate(() => !!document.elementFromPoint(100, 500)?.closest('.vis-tl-editor'))).toBe(true)
    await page.reload()
    await expect.poll(width).toBe(320)

    await page.setViewportSize({ width: 1280, height: 800 })
    await expect.poll(() => sidebar().count()).toBe(0)
    await header().click()
    const compact = page.getByRole('dialog', { name: 'Plugins', exact: true })
    await compact.getByRole('region', { name: 'Test speed', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await compact.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 1600, height: 1000 })
    await expect.poll(width).toBe(320)

    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    await page.getByRole('combobox').fill('plugin sidebar')
    await page.keyboard.press('Enter')
    await expect.poll(width).toBe(0)
    await settings(async dialog => {
      await dialog.getByRole('button', { name: 'Disable', exact: true }).click()
      await dialog.getByRole('button', { name: 'Enable', exact: true }).waitFor()
    })
    expect([await sidebar().count(), await header().count(), await page.locator('.vis-canvas-hud').count()]).toEqual([0, 0, 0])
    expect(errors).toEqual([])
  })
})

// This path only observes the browser socket. Both the live notifications and the terminal timing come from studiod.
describe.skipIf(!ready).each(['codex', 'deepseek'] as const)('Bundled Output speed via %s', agentKind => {
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let admin: StudiodLink
  let browser: Browser

  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    removeTempDir(dir)
  })

  it('streams through the gateway, clears on tools and completion, and applies display settings without reloading', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-speed-'))
    const dataDir = join(dir, 'data')
    const options = { dataDir, socketPath: studiodEndpoint(dataDir), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }
    const fake = join(root, 'apps/web/e2e/fake-speed-agent.mjs')
    daemon = await startStudiod({ dataDir, studiodVersion: 'speed-e2e', secretStore: createMemorySecretStore(), providers: [], defaults: {},
      runtimes: { codex: codexRuntime({ ...options, codexPath: fake }), deepseek: deepseekRuntime({ ...options, dshPath: fake }) } })
    const { spaceId } = daemon.spaces.create({ requestId: crypto.randomUUID(), name: 'Harbor', rootPath: join(dir, 'project') })
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const { item } = await admin.call('work.create', { requestId: crypto.randomUUID(), title: 'River crossing', chat: { agentKind } })
    const release = (phase: string) => writeFileSync(join(item.workDir, phase), '')
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1800, height: 1000 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const sessionId = item.sessions[0].sessionId
    const rates: (number | null)[] = []
    let activeMs = 0
    page.on('websocket', ws => ws.on('framereceived', ({ payload }) => {
      const { method, params } = JSON.parse(String(payload))
      if (method === 'events.turnSpeed' && params.sessionId === sessionId) rates.push(params.live)
      if (method === 'events.event' && params.type === 'turn.stateChanged' && params.payload.sessionId === sessionId && params.payload.status === 'completed') {
        activeMs = params.payload.timing?.activeMs
      }
    }))
    const url = new URL(host.url)
    url.searchParams.set('space', spaceId)
    await page.goto(url.href)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    async function detail() {
      await button('Settings').click()
      await settings.getByRole('button', { name: 'Plugins', exact: true }).click()
      await settings.getByRole('button', { name: 'Output speed', exact: true }).click()
    }
    await detail()
    for (const name of ['Chat', 'Canvas', 'Sidebar']) {
      const place = settings.getByRole('checkbox', { name, exact: true })
      await place.click()
      await expect.poll(() => place.isChecked()).toBe(true)
    }
    await button('Close settings').click()
    await page.getByRole('complementary', { name: 'Sessions', exact: true }).getByText('River crossing', { exact: true }).click()
    const panel = page.getByRole('region', { name: 'Output speed', exact: true })
    const chat = page.locator('.vis-session-heading .vis-monitor-chip')
    const hud = page.locator('.vis-canvas-hud .vis-monitor-chip')
    const live = /^≈ [\d.]+\s*tok\/s$/
    await page.getByRole('textbox', { name: 'Message the Agent', exact: true }).fill('Describe the crossing.')
    await button('Send').click()
    await panel.getByText(live).waitFor()
    expect(await chat.innerText()).toMatch(live)
    expect(await hud.innerText()).toMatch(live)
    expect(rates[0]).toBeGreaterThan(0)
    await button('Collapse plugin sidebar').click()
    await expect.poll(() => page.locator('.plugin-sidebar').evaluate(el => el.clientWidth)).toBe(0)
    expect((await page.locator('.app-canvas').boundingBox())!.width).toBeGreaterThanOrEqual(951)
    expect(await hud.innerText()).toMatch(live)
    release('start-tool')
    await expect.poll(() => rates.at(-1)).toBeNull()
    await expect.poll(async () => [await chat.count(), await hud.count()]).toEqual([0, 0])
    await page.locator('.app-header').getByRole('button', { name: 'Plugin sidebar', exact: true }).click()
    await panel.waitFor()
    expect(await panel.getByText(live).count()).toBe(0)
    release('end-tool')
    await panel.getByText(live).waitFor()
    expect(rates.at(-1)).toBeGreaterThan(0)
    release('finish-turn')
    await panel.getByText('80 tok', { exact: true }).waitFor()
    expect(rates.filter(value => value === null)).toHaveLength(2)
    expect(rates.at(-1)).toBeNull()
    expect(activeMs).toBeGreaterThanOrEqual(500)
    const rate = 80_000 / activeMs
    const average = String(rate < 10 ? Math.round(rate * 10) / 10 : Math.round(rate))
    await panel.getByText(average + ' tok/s', { exact: true }).waitFor()
    expect(await panel.getByText(live).count()).toBe(0)
    for (const chip of [chat, hud]) expect(await chip.getAttribute('aria-label')).toBe('Output speed: ' + average + ' tok/s')

    const popover = page.getByRole('dialog', { name: 'Output speed', exact: true })
    const labels = ['Last turn average', 'First output', 'Last turn output', 'Last turn active time']
    await chat.click()
    await popover.waitFor()
    expect(await popover.locator('dt').allTextContents()).toEqual(labels)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
    await detail()
    for (const name of ['Show time to first output', 'Show output tokens and active time']) {
      const field = settings.getByRole('switch', { name, exact: true })
      await field.click()
      await expect.poll(() => field.isChecked()).toBe(false)
    }
    await button('Close settings').click()
    await expect.poll(() => panel.locator('dt').allTextContents()).toEqual(['Live speed', 'Last turn average'])
    await chat.click()
    await popover.waitFor()
    expect(await popover.locator('dt').allTextContents()).toEqual(['Last turn average'])
    expect(errors).toEqual([])
  }, 45_000)
})
