import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { isCollaborationMethod, PROTOCOL_VERSION, type CanvasOp, type NodeView, type TimelineDoc } from '../../../packages/protocol/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { cloudServer } from '../../../services/studiod/src/testing/cloud-server'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { createMockCollaborationHost } from './mock-collaboration-host'
import { chromePath, removeTempDir } from './platform'

// Undo and redo buttons on the canvas and in the timeline editor, against a real studiod. The canvas history lives on the
// server and the timeline draft has a stack of its own; both report through one short notice with the way back.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
const ready = hasFfmpeg && existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-undo-redo')
const NAMES = {
  'en-US': { undo: 'Undo', redo: 'Redo', undone: 'Undone', redone: 'Redone', canvas: 'Canvas history', timeline: 'Timeline history', fit: 'Fit canvas', open: 'Open timeline', close: 'Close editor', split: 'Split' },
  'zh-CN': { undo: '撤销', redo: '重做', undone: '已撤销', redone: '已重做', canvas: '画布历史', timeline: '剪辑历史', fit: '适应画布', open: '打开剪辑', close: '关闭编辑器', split: '分割' },
} as const
type PageLocale = keyof typeof NAMES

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

async function openPage(locale: PageLocale, width = 1600) {
  const page = await browser.newPage({ locale, viewport: { width, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10_000)
  page.on('pageerror', error => errors.push(error.message))
  const sent: string[] = []
  page.on('websocket', socket => socket.on('framesent', frame => {
    try { sent.push(JSON.parse(String(frame.payload)).method) } catch { /* Not JSON */ }
  }))
  // How long the page takes from receiving an undo result to showing the notice, both read on the page's own clock
  await page.addInitScript(() => {
    const times = { results: [] as number[], notices: [] as number[] }
    ;(window as any).historyTimes = times
    const asked = new Set<unknown>()
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      const request = typeof data === 'string' ? JSON.parse(data) : {}
      if (request.method === 'canvas.undo' || request.method === 'canvas.redo') {
        asked.add(request.id)
        if (!(this as any).historyWatched) {
          (this as any).historyWatched = true
          this.addEventListener('message', event => { if (asked.has(JSON.parse(String(event.data)).id)) times.results.push(performance.now()) }, true)
        }
      }
      return send.call(this, data)
    }
    addEventListener('DOMContentLoaded', () => new MutationObserver(() => {
      if (document.querySelector('.app-notice .is-action') && times.notices.length < 1) times.notices.push(performance.now())
    }).observe(document.body, { subtree: true, childList: true }))
  })
  await page.goto(host.url, { waitUntil: 'domcontentloaded' })
  await page.locator('.react-flow__node').first().waitFor()
  const canvasSteps = () => sent.filter(method => method === 'canvas.undo' || method === 'canvas.redo').length
  return { page, canvasSteps }
}
const canvasButtons = (page: Page, locale: PageLocale = 'en-US') => page.getByRole('group', { name: NAMES[locale].canvas, exact: true })
const timelineButtons = (editor: Locator, locale: PageLocale = 'en-US') => editor.getByRole('group', { name: NAMES[locale].timeline, exact: true })
const notices = (page: Page) => page.locator('.app-notice')
const focusedName = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent)
async function openCut(page: Page, locale: PageLocale = 'en-US') {
  await page.getByRole('button', { name: NAMES[locale].fit, exact: true }).click()
  const card = page.locator(`.react-flow__node[data-id="${(await nodeOf('Cut')).nodeId}"]`)
  await card.locator('.vis-node-label').click()
  await page.getByRole('button', { name: NAMES[locale].open, exact: true }).first().click()
  const editor = page.getByRole('dialog', { name: 'Cut', exact: true })
  await editor.waitFor()
  return editor
}

describe.skipIf(!ready)('undo and redo controls', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-undo-redo-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'undo-redo-e2e', runtimes: {}, providers: [], defaults: {}, secretStore: createMemorySecretStore() })
    const spaceId = daemon.spaces.create('Undo and redo').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const file = join(dir, 'blue.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=160x90:rate=30:duration=4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', file], { shell: false, windowsHide: true })
    const assetVersionId = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(file), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 4000, fps: 30 }).assetVersionId
    await apply([
      { op: 'node.create', tempId: 'note', kind: 'text', title: 'Note', x: 100, y: 200, w: 260, h: 160, content: { text: 'Dawn over the harbor' } },
      { op: 'node.create', tempId: 'shot', kind: 'video', title: 'Shot', x: 460, y: 200, content: { assetVersionId } },
    ])
    await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Cut', x: 860, y: 200, content: { timelineFrom: [(await nodeOf('Shot')).nodeId] } }])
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

  it('undoes the canvas from the button within 100ms of the result, goes back from the notice, and clears it soon', async () => {
    const { page } = await openPage('en-US')
    const { nodeId } = await nodeOf('Note')
    await apply([{ op: 'node.layout', nodeId, x: 140 }])
    await canvasButtons(page).getByRole('button', { name: 'Undo', exact: true }).click()
    await notices(page).getByText('Undone', { exact: true }).waitFor()
    const times = await page.evaluate(() => (window as any).historyTimes as { results: number[]; notices: number[] })
    expect(times.notices[0]! - times.results[0]!).toBeGreaterThanOrEqual(0)
    expect(times.notices[0]! - times.results[0]!).toBeLessThan(100)
    await expect.poll(async () => (await nodeOf('Note')).x).toBe(100)
    await page.screenshot({ path: join(screenshots, 'canvas-notice.png') })

    await notices(page).getByRole('button', { name: 'Redo', exact: true }).click()
    await notices(page).getByText('Redone', { exact: true }).waitFor()
    const shown = Date.now()
    expect((await nodeOf('Note')).x).toBe(140)
    expect(await notices(page).count()).toBe(1)
    await notices(page).waitFor({ state: 'detached', timeout: 5000 })
    // Shorter than the six seconds of other notices
    expect(Date.now() - shown).toBeLessThan(5000)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const card = page.locator(`.react-flow__node[data-id="${nodeId}"]`)
    await card.waitFor()
    expect(await card.evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).e)).toBe(140)
    await page.close()
  })

  it('leaves one notice after ten quick undos and offers no way back when nothing is left', async () => {
    const { page, canvasSteps } = await openPage('en-US')
    const { nodeId } = await nodeOf('Note')
    for (let i = 1; i <= 10; i++) await apply([{ op: 'node.layout', nodeId, x: 140 + i * 10 }])
    let most = 0
    await page.exposeFunction('reportNotices', (count: number) => { most = Math.max(most, count) })
    await page.evaluate(() => new MutationObserver(() => (window as any).reportNotices(document.querySelectorAll('.app-notice').length)).observe(document.body, { subtree: true, childList: true }))
    await page.locator('.react-flow__pane').click({ position: { x: 700, y: 750 } })
    for (let i = 0; i < 10; i++) await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(canvasSteps).toBe(10)
    await expect.poll(async () => (await nodeOf('Note')).x).toBe(140)
    await notices(page).getByText('Undone', { exact: true }).waitFor()
    expect(await notices(page).count()).toBe(1)
    expect(most).toBe(1)

    // A new edit leaves nothing to redo
    await apply([{ op: 'node.layout', nodeId, x: 100 }])
    await canvasButtons(page).getByRole('button', { name: 'Redo', exact: true }).click()
    await notices(page).getByText('Nothing to redo', { exact: true }).waitFor()
    expect(await notices(page).count()).toBe(1)
    expect(await notices(page).getByRole('button', { name: 'Undo', exact: true }).count()).toBe(0)
    await page.close()
  })

  it('undoes the timeline from its own stack, keeps the focus, and never touches the canvas history', async () => {
    const { page, canvasSteps } = await openPage('en-US')
    const editor = await openCut(page)
    const history = timelineButtons(editor)
    const undo = history.getByRole('button', { name: 'Undo', exact: true })
    const redo = history.getByRole('button', { name: 'Redo', exact: true })
    expect([await undo.getAttribute('aria-disabled'), await redo.getAttribute('aria-disabled')]).toEqual(['true', 'true'])
    await editor.evaluate(element => (element as HTMLElement).focus())
    await page.keyboard.press('Shift+ArrowRight')
    await editor.getByRole('button', { name: 'Split', exact: true }).click()
    await expect.poll(clipCount).toBe(2)

    await undo.focus()
    await page.keyboard.press('Enter')
    await notices(page).getByText('Undone', { exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'timeline-notice.png') })
    await expect.poll(clipCount).toBe(1)
    expect(await undo.getAttribute('aria-disabled')).toBe('true')
    expect(await undo.evaluate(element => element === document.activeElement)).toBe(true)
    // The button stays in place and does nothing more
    await page.keyboard.press('Enter')
    expect(await redo.getAttribute('aria-disabled')).toBe('false')

    const back = notices(page).getByRole('button', { name: 'Redo', exact: true })
    await back.focus()
    await page.keyboard.press('Enter')
    await notices(page).getByText('Redone', { exact: true }).waitFor()
    expect(await focusedName(page)).toBe('Undo')
    await expect.poll(clipCount).toBe(2)
    await editor.evaluate(element => (element as HTMLElement).focus())
    await page.keyboard.press('ControlOrMeta+z')
    await notices(page).getByText('Undone', { exact: true }).waitFor()
    await expect.poll(clipCount).toBe(1)
    expect(canvasSteps()).toBe(0)

    // What was undone here is what a new opening shows
    await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
    await editor.waitFor({ state: 'detached' })
    const again = await openCut(page)
    expect(await again.locator('[data-clip-id]').count()).toBe(1)
    await page.close()
  })

  it.each(['en-US', 'zh-CN'] as const)('keeps the timeline toolbar on one row at 1280px and the canvas buttons clear of the rest: %s', async locale => {
    const { page } = await openPage(locale, 1280)
    const names = NAMES[locale]
    await canvasButtons(page, locale).waitFor()
    for (const width of [1280, 1600]) {
      await page.setViewportSize({ width, height: 1000 })
      const canvas = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
        return { buttons: box('.vis-canvas-history').right, tabs: box('.app-view-switch').left }
      })
      expect(canvas.buttons).toBeLessThanOrEqual(canvas.tabs)
      await page.screenshot({ path: join(screenshots, `canvas-${locale}-${width}.png`) })
    }
    await page.setViewportSize({ width: 1280, height: 1000 })
    const editor = await openCut(page, locale)
    await timelineButtons(editor, locale).getByRole('button', { name: names.undo, exact: true }).waitFor()
    const measure = () => editor.locator('.vis-tl-toolbar').evaluate(toolbar => {
      const bar = toolbar.getBoundingClientRect()
      const style = getComputedStyle(toolbar)
      const items = [...toolbar.children].filter(child => child.getClientRects().length).map(child => child.getBoundingClientRect())
      const zoom = toolbar.querySelector('.vis-tl-zoom')!
      const texts = [...toolbar.querySelectorAll('button')].filter(button => button.scrollWidth > button.clientWidth + 1).map(button => button.textContent)
      return {
        width: bar.width, height: bar.height, scrollWidth: toolbar.scrollWidth, clientWidth: toolbar.clientWidth,
        rows: new Set(items.map(item => Math.round((item.top + item.bottom) / 2))).size,
        end: Math.max(...items.map(item => item.right)), limit: bar.right - parseFloat(style.paddingRight),
        // The zoom slider takes the free space in front of it
        spare: zoom.getBoundingClientRect().left - zoom.previousElementSibling!.getBoundingClientRect().right - parseFloat(style.columnGap),
        clipped: texts, buttons: [...toolbar.querySelectorAll('.vis-tl-history button')].map(button => [button.clientWidth + 2, button.clientHeight + 2]),
      }
    })
    for (const width of [1280, 1240]) {
      await page.setViewportSize({ width, height: 1000 })
      const size = await measure()
      writeFileSync(join(screenshots, `toolbar-${locale}-${width}.json`), JSON.stringify(size))
      expect(size.rows).toBe(1)
      expect(size.height).toBe(36)
      expect(size.scrollWidth).toBeLessThanOrEqual(size.clientWidth)
      expect(size.end).toBeLessThanOrEqual(size.limit + 0.5)
      expect(size.spare).toBeGreaterThanOrEqual(0)
      expect(size.clipped).toEqual([])
      expect(size.buttons).toEqual([[28, 28], [28, 28]])
      await page.screenshot({ path: join(screenshots, `timeline-${locale}-${width}.png`) })
    }
    await page.close()
  })

  it.each([['editor', true], ['viewer', false]] as const)('offers the buttons of a cloud project only to a role that edits: %s', async (role, write) => {
    const cloudDir = mkdtempSync(join(tmpdir(), 'vis-undo-redo-cloud-e2e-'))
    const closing: (() => unknown)[] = [() => removeTempDir(cloudDir)]
    try {
      const cloud = await cloudServer()
      closing.unshift(() => cloud.close())
      vi.stubEnv('VIS_PROJECTS_DIR', join(cloudDir, 'projects'))
      const local = await startStudiod({ dataDir: cloudDir, studiodVersion: 'undo-redo-cloud-e2e', runtimes: {}, providers: [], defaults: {}, secretStore: createMemorySecretStore(), cloudApiBase: cloud.base, cloudSecretStore: createMemorySecretStore() })
      closing.unshift(() => local.stop('user_quit'))
      local.spaces.create('Local film')
      const web = await createWebHost({ socketPath: local.socketPath, tokenPath: local.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
      closing.unshift(() => web.close())
      const shared = await nodeOf('Note')
      const collab = createMockCollaborationHost()
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, reducedMotion: 'reduce' })
      closing.unshift(() => page.close())
      page.setDefaultTimeout(10_000)
      page.on('pageerror', error => errors.push(error.message))
      const steps: string[] = []
      await page.routeWebSocket(/\/v1\/canvas\/ws$/, route => route.onMessage(message => {
        const request = JSON.parse(String(message))
        const reply = (result: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
        if (request.method === 'runtime.hello') return reply({ protocolVersion: PROTOCOL_VERSION, studiodVersion: 'mock-cloud', runtimeEpoch: 'epoch', people: { alice: { name: 'Alice' } }, userId: 'alice',
          capabilities: { collaboration: true, role, write, exportReady: false, assetUpload: false }, host: { projectId: 'project', connectionId: 'c1', mediaKey: 'media_key' } })
        if (request.method === 'events.subscribe') return reply({ reset: true, seq: 1, snapshot: { nodes: [shared], sessions: [], activeJobs: [], workItems: [] } })
        if (request.method === 'canvas.undo' || request.method === 'canvas.redo') { steps.push(request.method); return reply({ operationId: 'op', description: '移动节点' }) }
        if (isCollaborationMethod(request.method)) return reply(collab.handle(request.method, request.params, 'alice'))
        route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Refused', data: { code: 'forbidden', reason: 'cloud.method_unknown' } } }))
      }))
      cloud.pollResult('approved')
      await page.goto(web.url)
      const menu = page.getByRole('menu', { name: 'Project', exact: true })
      await page.getByRole('button', { name: 'Switch project', exact: true }).click()
      await menu.getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
      await menu.getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
      await page.getByText('Note', { exact: true }).waitFor()
      if (write) {
        await canvasButtons(page).getByRole('button', { name: 'Undo', exact: true }).click()
        await notices(page).getByText('Undone', { exact: true }).waitFor()
        expect(await notices(page).textContent()).not.toContain('移动节点')
        await notices(page).getByRole('button', { name: 'Redo', exact: true }).click()
        await notices(page).getByText('Redone', { exact: true }).waitFor()
        expect(steps).toEqual(['canvas.undo', 'canvas.redo'])
      } else {
        await page.getByRole('toolbar', { name: 'Collaborators' }).waitFor()
        expect(await canvasButtons(page).count()).toBe(0)
        await page.keyboard.press('ControlOrMeta+z')
        await page.waitForTimeout(300)
        expect(steps).toEqual([])
      }
    } finally {
      vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
      for (const close of closing) await close()
    }
  }, 40_000)
})
