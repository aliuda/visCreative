import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core'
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

// The real daemon, plugin loader and app. Only the measured numbers are sent by the test, because a fake Agent writes no steady text.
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

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-plugin-displays-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    mkdirSync(join(dir, 'plugins', manifest.id), { recursive: true })
    writeFileSync(join(dir, 'plugins', manifest.id, 'plugin.json'), JSON.stringify(manifest))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'plugin-displays-e2e', secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } },
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) } })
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
  }, 60_000)
  beforeEach(async () => {
    await page?.context().close()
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
  })
  afterAll(async () => {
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
  const activeTurn = async () => (await admin.call('session.list') as { sessions: { sessionId: string; activeTurnId: string | null }[] }).sessions.find(session => session.sessionId === sessionId)!.activeTurnId
  const measure = (turnId: string, live: number | null) => socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'events.turnSpeed', params: { sessionId, turnId, live, firstOutputMs: 900 } }))

  it('places a view from Settings and shows one session’s speed in chat, on the canvas and in the sidebar', async () => {
    expect([await sidebar().count(), await header().count(), await page.locator('.vis-canvas-hud').count()]).toEqual([0, 0, 0])
    // Between the sidebar and the dock the canvas needs 951px for its own display
    await page.setViewportSize({ width: 1800, height: 1000 })
    await settings(async dialog => {
      for (const place of ['Chat', 'Canvas', 'Sidebar']) {
        await dialog.getByRole('checkbox', { name: place, exact: true }).click()
        await expect.poll(() => dialog.getByRole('checkbox', { name: place, exact: true }).isChecked()).toBe(true)
      }
      await dialog.getByText('Open a session to see its output speed.', { exact: true }).waitFor()
    })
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
    await expect.poll(() => chat().count(), { timeout: 5000 }).toBe(0)
    expect(await canvas().count()).toBe(0)

    await button('Stop').click()
    await expect.poll(activeTurn).toBeNull()
    await panel().getByText('No average: the last turn did not finish.', { exact: true }).waitFor()
    expect(errors).toEqual([])
  })

  it('keeps the sidebar through a reload, beside the writing page, under the timeline and as a popover without room', async () => {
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
    await page.getByRole('dialog', { name: 'Plugins', exact: true }).getByRole('region', { name: 'Test speed', exact: true }).waitFor()
    await page.keyboard.press('Escape')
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
