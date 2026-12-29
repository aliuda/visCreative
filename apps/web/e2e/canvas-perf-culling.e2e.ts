import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import type { CanvasOp, NodeView } from '../../../packages/protocol/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const chrome = chromePath()
const ready = existsSync(chrome) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-culling-e2e')
let dir: string
let studiod: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
const pageErrors: string[] = []
const consoleErrors: string[] = []

const nodes = async () => (await admin.call('canvas.get')).nodes as NodeView[]
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const byTitle = async (title: string) => (await nodes()).find(node => node.title === title || node.frame?.title === title)!
const geometry = (items: NodeView[]) => items.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId })).sort((a, b) => a.nodeId.localeCompare(b.nodeId))
const toolbar = () => page.getByRole('toolbar', { name: '所选节点布局', exact: true })

async function fitCanvas() {
  await page.getByRole('button', { name: '适应画布', exact: true }).click()
  let previous = ''
  await expect.poll(async () => {
    const current = await page.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform)
    const settled = previous === current
    previous = current
    return settled
  }, { intervals: [100] }).toBe(true)
}

async function viewport() {
  return page.locator('.react-flow__viewport').evaluate(el => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(el).transform)
    return { x: matrix.e, y: matrix.f, zoom: matrix.a }
  })
}

async function canvasBox() {
  const box = await page.locator('.react-flow').boundingBox()
  if (!box) throw new Error('Canvas has no bounding box')
  return box
}

async function panBy(dx: number, dy: number, escapeBeforeRelease = false) {
  const box = await canvasBox()
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(start.x, start.y)
  // The middle button pans even when the gesture starts over a frame or node.
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(start.x + dx, start.y + dy, { steps: 12 })
  if (escapeBeforeRelease) await page.keyboard.press('Escape')
  await page.mouse.up({ button: 'middle' })
}

async function centerFlowPoint(x: number, y: number) {
  const box = await canvasBox()
  for (let iteration = 0; iteration < 16; iteration++) {
    const camera = await viewport()
    const dx = box.width / 2 - x * camera.zoom - camera.x
    const dy = box.height / 2 - y * camera.zoom - camera.y
    if (Math.hypot(dx, dy) < 2) return
    const length = Math.hypot(dx, dy)
    const scale = Math.min(1, 420 / length)
    await panBy(dx * scale, dy * scale)
  }
  const camera = await viewport()
  expect(Math.hypot(box.width / 2 - x * camera.zoom - camera.x, box.height / 2 - y * camera.zoom - camera.y)).toBeLessThan(4)
}

async function nodeBox(nodeId: string) {
  return page.locator(`.react-flow__node[data-id="${nodeId}"]`).boundingBox()
}

async function expectIntersectsCanvas(nodeId: string) {
  const box = await nodeBox(nodeId)
  const canvas = await canvasBox()
  expect(box).not.toBeNull()
  const visible = box!.x < canvas.x + canvas.width && box!.x + box!.width > canvas.x
    && box!.y < canvas.y + canvas.height && box!.y + box!.height > canvas.y
  expect(visible).toBe(true)
}

async function expectOutsideCanvas(nodeId: string) {
  const count = await page.locator(`.react-flow__node[data-id="${nodeId}"]`).count()
  if (!count) return
  const box = await nodeBox(nodeId)
  const canvas = await canvasBox()
  expect(box === null || box.x + box.width <= canvas.x || box.x >= canvas.x + canvas.width
    || box.y + box.height <= canvas.y || box.y >= canvas.y + canvas.height).toBe(true)
}

async function dragTitle(title: string, dx: number, dy: number, escapeBeforeRelease = false, beforeRelease?: () => Promise<void>) {
  const box = (await page.getByTitle(title, { exact: true }).first().boundingBox())!
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x, start.y + 3)
  await page.locator('.react-flow__node.dragging').first().waitFor()
  await page.mouse.move(start.x + dx, start.y + dy + 3, { steps: 15 })
  if (beforeRelease) await beforeRelease()
  if (escapeBeforeRelease) await page.keyboard.press('Escape')
  await page.mouse.up()
}

async function undo() {
  await page.locator('.vis-canvas-wrap').focus()
  await page.keyboard.press('ControlOrMeta+Z')
}

async function redo() {
  await page.locator('.vis-canvas-wrap').focus()
  await page.keyboard.press('ControlOrMeta+Shift+Z')
}

async function edgeEndpointDistance(nodeId: string, handleType: 'source' | 'target', end: 'start' | 'end') {
  return page.evaluate(({ nodeId, handleType, end }) => {
    const path = document.querySelector('.react-flow__edge-path') as SVGPathElement
    const point = end === 'start' ? path.getPointAtLength(0) : path.getPointAtLength(path.getTotalLength())
    const screenMatrix = path.getScreenCTM()!
    const edgePoint = new DOMPoint(point.x, point.y).matrixTransform(screenMatrix)
    const position = handleType === 'source' ? 'right' : 'left'
    const handle = document.querySelector(`.react-flow__node[data-id="${nodeId}"] .react-flow__handle-${position}.${handleType}`) as HTMLElement
    const handleRect = handle.getBoundingClientRect()
    return Math.hypot(edgePoint.x - (handleRect.x + handleRect.width / 2), edgePoint.y - (handleRect.y + handleRect.height / 2))
  }, { nodeId, handleType, end })
}

type RpcProbe = { sent: string[]; held: (() => void)[] }

// Records the method of every request the page sends; requests whose frame contains `hold` wait until releaseRpc().
async function watchRpc(hold?: string) {
  await page.evaluate(hold => {
    const probe: RpcProbe = { sent: [], held: [] }
    ;(window as unknown as { rpcProbe: RpcProbe }).rpcProbe = probe
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (data) {
      if (typeof data === 'string') {
        probe.sent.push((JSON.parse(data) as { method?: string }).method ?? '')
        if (hold && data.includes(hold)) {
          probe.held.push(() => send.call(this, data))
          return
        }
      }
      send.call(this, data)
    }
  }, hold)
}

const sentRpc = () => page.evaluate(() => (window as unknown as { rpcProbe: RpcProbe }).rpcProbe.sent)
const heldRpc = () => page.evaluate(() => (window as unknown as { rpcProbe: RpcProbe }).rpcProbe.held.length)
const releaseRpc = () => page.evaluate(() => (window as unknown as { rpcProbe: RpcProbe }).rpcProbe.held.splice(0).forEach(release => release()))

async function renderedPosition(nodeId: string) {
  return page.locator(`.react-flow__node[data-id="${nodeId}"]`).evaluate(node => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(node).transform)
    return { x: matrix.e, y: matrix.f }
  })
}

async function shadowSignature(nodeId: string) {
  return page.locator(`.react-flow__node[data-id="${nodeId}"]`).evaluate(node => {
    const signatures: string[] = []
    for (const element of [node, ...node.querySelectorAll('*')]) {
      const shadow = getComputedStyle(element).boxShadow
      if (shadow !== 'none') signatures.push(shadow)
    }
    return signatures.sort().join(' | ')
  })
}

describe.skipIf(!ready)('Viewport culling and canvas gesture invariants', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-culling-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    studiod = await startStudiod({
      dataDir: dir, studiodVersion: 'e2e', runtimes: {}, secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })],
      defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
    })
    const { spaceId } = studiod.spaces.create('Viewport culling regressions')
    admin = await openStudiodLink({ socketPath: studiod.socketPath, tokenPath: studiod.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    host = await createWebHost({ socketPath: studiod.socketPath, tokenPath: studiod.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chrome, headless: true })
    mkdirSync(screenshots, { recursive: true })
  })

  beforeEach(async () => {
    const existing = await nodes()
    if (existing.length) await apply(existing.map(node => ({ op: 'node.delete', nodeId: node.nodeId })))
    pageErrors.length = 0
    consoleErrors.length = 0
    page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1, reducedMotion: 'reduce' })
    page.setDefaultTimeout(7000)
    page.on('pageerror', error => pageErrors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
    await page.goto(host.url)
    await page.waitForSelector('.react-flow__pane')
    await page.evaluate(() => document.fonts.ready)
  })

  afterEach(async ({ task }) => {
    try {
      if (task.result?.state === 'fail') await page?.screenshot({ path: join(screenshots, 'failure.png'), animations: 'disabled' })
      expect(pageErrors, 'Uncaught page errors').toEqual([])
      expect(consoleErrors, 'Browser console errors').toEqual([])
    } finally { await page?.close() }
  })

  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await studiod?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('keeps a cross-viewport frame and its visible child mounted, draggable and inside the frame', async () => {
    await apply([
      { op: 'frame.create', tempId: 'large-frame', title: 'Oversize frame', x: 0, y: 0, w: 3600, h: 2400 },
      { op: 'node.create', tempId: 'child', kind: 'text', title: 'Far frame child', x: 3000, y: 1900, w: 320, h: 200, content: { text: 'Visible near the bottom-right corner' } },
    ])
    const frame = await byTitle('Oversize frame')
    const child = await byTitle('Far frame child')
    await fitCanvas()
    await centerFlowPoint(child.x + child.w / 2, child.y + child.h / 2)

    const frameBox = (await nodeBox(frame.nodeId))!
    const canvas = await canvasBox()
    expect(frameBox.x).toBeLessThan(canvas.x)
    expect(frameBox.y).toBeLessThan(canvas.y)
    expect(frameBox.x + frameBox.width).toBeGreaterThan(canvas.x)
    expect(frameBox.y + frameBox.height).toBeGreaterThan(canvas.y)
    await expectIntersectsCanvas(frame.nodeId)
    await expectIntersectsCanvas(child.nodeId)

    const before = await byTitle(child.title!)
    await dragTitle(child.title!, 55, 35)
    await expect.poll(async () => (await byTitle(child.title!)).x).toBeGreaterThan(before.x)
    const moved = await byTitle(child.title!)
    expect(moved.y).toBeGreaterThan(before.y)
    expect(moved.frameId).toBe(frame.nodeId)
    const containingFrame = await byTitle(frame.title!)
    expect(moved.x).toBeGreaterThanOrEqual(containingFrame.x)
    expect(moved.y).toBeGreaterThanOrEqual(containingFrame.y)
    expect(moved.x + moved.w).toBeLessThanOrEqual(containingFrame.x + containingFrame.w)
    expect(moved.y + moved.h).toBeLessThanOrEqual(containingFrame.y + containingFrame.h)
    await expectIntersectsCanvas(frame.nodeId)
    await expectIntersectsCanvas(child.nodeId)
  }, 45_000)

  it('keeps an edge aligned when either endpoint is far outside the viewport', async () => {
    await apply([
      { op: 'node.create', tempId: 'origin', kind: 'image', title: 'Edge origin', x: 100, y: 100, w: 320, h: 240 },
      { op: 'node.create', tempId: 'distant', kind: 'image', title: 'Edge distant', x: 5200, y: 180, w: 320, h: 240, inputNodeIds: ['origin'] },
    ])
    const origin = await byTitle('Edge origin')
    const distant = await byTitle('Edge distant')
    await expect.poll(async () => (await nodes()).length).toBe(2)
    await fitCanvas()

    await centerFlowPoint(origin.x + origin.w / 2, origin.y + origin.h / 2)
    await expectIntersectsCanvas(origin.nodeId)
    await expectOutsideCanvas(distant.nodeId)
    await expect.poll(() => page.locator('.react-flow__edge-path').count()).toBe(1)
    await expect.poll(() => edgeEndpointDistance(origin.nodeId, 'source', 'start')).toBeLessThan(3)

    await centerFlowPoint(distant.x + distant.w / 2, distant.y + distant.h / 2)
    await expectIntersectsCanvas(distant.nodeId)
    await expectOutsideCanvas(origin.nodeId)
    await expect.poll(() => page.locator('.react-flow__edge-path').count()).toBe(1)
    await expect.poll(() => edgeEndpointDistance(distant.nodeId, 'target', 'end')).toBeLessThan(3)
  }, 45_000)

  it('remounts a far-away node cleanly after Fit View and leaves it selectable', async () => {
    await apply([
      { op: 'node.create', tempId: 'near', kind: 'text', title: 'Nearby node', x: 100, y: 100, w: 280, h: 160 },
      { op: 'node.create', tempId: 'far', kind: 'text', title: 'Far navigation target', x: 6200, y: 4300, w: 320, h: 200 },
    ])
    const near = await byTitle('Nearby node')
    const far = await byTitle('Far navigation target')
    await fitCanvas()
    await centerFlowPoint(near.x + near.w / 2, near.y + near.h / 2)
    await expectOutsideCanvas(far.nodeId)

    await fitCanvas()
    await expectIntersectsCanvas(far.nodeId)
    await page.getByText(far.title!, { exact: true }).click()
    await expect.poll(() => page.locator(`.react-flow__node[data-id="${far.nodeId}"].selected`).count()).toBe(1)
  }, 45_000)

  it('brings back an unsaved, conflicted text draft when its card returns to the viewport', async () => {
    await apply([
      { op: 'node.create', tempId: 'draft', kind: 'text', title: 'Draft card', x: 100, y: 100, w: 320, h: 200, content: { text: 'Original body' } },
      { op: 'node.create', tempId: 'far', kind: 'text', title: 'Far draft anchor', x: 6200, y: 4300, w: 320, h: 200 },
    ])
    const draft = await byTitle('Draft card')
    const far = await byTitle('Far draft anchor')
    const slot = () => byTitle('Draft card').then(node => node.slots.find(candidate => candidate.slotKey === 'main')!)
    const card = page.locator(`.react-flow__node[data-id="${draft.nodeId}"]`)
    const editor = card.locator('textarea')
    await fitCanvas()
    await centerFlowPoint(draft.x + draft.w / 2, draft.y + draft.h / 2)
    await card.locator('.vis-node-text-body').dblclick()
    await expect.poll(() => editor.evaluate(element => element === document.activeElement)).toBe(true)
    await editor.press('End')
    await editor.pressSequentially(' plus mine')
    // Someone else writes first, so leaving the editor keeps the draft unsaved behind a conflict notice.
    const current = await slot()
    await apply([{ op: 'slot.setText', slotId: current.slotId, expectedRevision: current.revision, body: 'Their body' }])
    await page.locator('.react-flow__pane').click({ position: { x: 20, y: 80 } })
    await card.getByRole('alert').waitFor()

    // Panning away unmounts the card with that draft still unsaved; a pane drag also blurs whatever had focus.
    await centerFlowPoint(far.x + far.w / 2, far.y + far.h / 2)
    await expect.poll(() => card.count()).toBe(0)
    await centerFlowPoint(draft.x + draft.w / 2, draft.y + draft.h / 2)
    await expect.poll(() => editor.inputValue()).toBe('Original body plus mine')
    await card.getByRole('alert').waitFor()
    // The returning card does not take focus from whatever the author does next.
    expect(await editor.evaluate(element => element === document.activeElement)).toBe(false)
    const body = await slot()
    expect(body.content.type === 'text' ? body.content.body : null).toBe('Their body')
  }, 45_000)

  it('keeps the conflict of a save that settles while its card is off screen', async () => {
    await apply([
      { op: 'node.create', tempId: 'draft', kind: 'text', title: 'Pending card', x: 100, y: 100, w: 320, h: 200, content: { text: 'Original body' } },
      { op: 'node.create', tempId: 'far', kind: 'text', title: 'Far pending anchor', x: 6200, y: 4300, w: 320, h: 200 },
    ])
    const draft = await byTitle('Pending card')
    const far = await byTitle('Far pending anchor')
    const slot = () => byTitle('Pending card').then(node => node.slots.find(candidate => candidate.slotKey === 'main')!)
    const card = page.locator(`.react-flow__node[data-id="${draft.nodeId}"]`)
    const editor = card.locator('textarea')
    await fitCanvas()
    await centerFlowPoint(draft.x + draft.w / 2, draft.y + draft.h / 2)
    await card.locator('.vis-node-text-body').dblclick()
    await expect.poll(() => editor.evaluate(element => element === document.activeElement)).toBe(true)
    await editor.press('End')
    await editor.pressSequentially(' plus mine')
    const current = await slot()
    await apply([{ op: 'slot.setText', slotId: current.slotId, expectedRevision: current.revision, body: 'Their body' }])

    // Leaving the editor sends the save; the test holds it until the card has left the viewport.
    await watchRpc('"slot.setText"')
    await page.locator('.react-flow__pane').click({ position: { x: 20, y: 80 } })
    await expect.poll(heldRpc).toBe(1)
    await centerFlowPoint(far.x + far.w / 2, far.y + far.h / 2)
    await expect.poll(() => card.count()).toBe(0)
    await releaseRpc()
    await page.locator('.app-notice.is-error').filter({ hasText: '刚被其他人修改' }).waitFor()

    await centerFlowPoint(draft.x + draft.w / 2, draft.y + draft.h / 2)
    await expect.poll(() => editor.inputValue()).toBe('Original body plus mine')
    await card.getByRole('alert').waitFor()
    const body = await slot()
    expect(body.content.type === 'text' ? body.content.body : null).toBe('Their body')
  }, 45_000)

  it('submits a Shift-marquee selection drag once, so a single undo restores the layout', async () => {
    await apply([
      { op: 'node.create', tempId: 'neighbor', kind: 'text', title: 'Marquee neighbor', x: 100, y: 80, w: 200, h: 100 },
      { op: 'node.create', tempId: 'first', kind: 'text', title: 'Marquee first', x: 620, y: 400, w: 200, h: 120 },
      { op: 'node.create', tempId: 'last', kind: 'text', title: 'Marquee last', x: 920, y: 600, w: 200, h: 120 },
    ])
    await fitCanvas()
    const before = geometry(await nodes())
    const first = (await nodeBox((await byTitle('Marquee first')).nodeId))!
    const last = (await nodeBox((await byTitle('Marquee last')).nodeId))!
    await page.keyboard.down('Shift')
    await page.mouse.move(first.x - 20, first.y - 20)
    await page.mouse.down()
    await page.mouse.move(last.x + last.width + 20, last.y + last.height + 20, { steps: 8 })
    await page.mouse.up()
    await page.keyboard.up('Shift')
    await expect.poll(() => page.locator('.react-flow__node.selected').count()).toBe(2)

    // Dragging the selection rectangle, not a card, is the drag React Flow reports through both handler sets.
    const rect = page.locator('.react-flow__nodesselection-rect')
    await rect.waitFor()
    await watchRpc()
    const box = (await rect.boundingBox())!
    const camera = await viewport()
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    const firstId = (await byTitle('Marquee first')).nodeId
    const resting = await renderedPosition(firstId)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    // React Flow flags no card as dragging while it drags the selection rectangle, so wait for the cards to move.
    await page.mouse.move(start.x, start.y + 3)
    await page.mouse.move(start.x, start.y + 8)
    await expect.poll(async () => (await renderedPosition(firstId)).y).toBeGreaterThan(resting.y)
    await page.mouse.move(start.x - 520 * camera.zoom + 4, start.y + 3, { steps: 15 })
    await page.locator('.vis-snap-guides i').waitFor()
    await page.mouse.up()
    await expect.poll(async () => (await nodes()).filter(node => node.title?.startsWith('Marquee ') && node.title !== 'Marquee neighbor').sort((a, b) => a.x - b.x).map(node => node.x)).toEqual([100, 400])
    const after = geometry(await nodes())

    await undo()
    await expect.poll(async () => geometry(await nodes())).toEqual(before)
    await redo()
    await expect.poll(async () => geometry(await nodes())).toEqual(after)
    expect((await sentRpc()).filter(method => method === 'canvas.apply')).toHaveLength(1)
  }, 45_000)

  it('ends a drag whose grabbed card is deleted before release and keeps the canvas draggable', async () => {
    await apply([
      { op: 'node.create', tempId: 'doomed', kind: 'text', title: 'Doomed card', x: 100, y: 100, w: 240, h: 140 },
      { op: 'node.create', tempId: 'survivor', kind: 'text', title: 'Survivor card', x: 600, y: 100, w: 240, h: 140 },
    ])
    const doomed = await byTitle('Doomed card')
    const survivor = await byTitle('Survivor card')
    await fitCanvas()
    for (const title of [doomed.title!, survivor.title!]) await page.getByText(title, { exact: true }).click({ modifiers: ['ControlOrMeta'] })
    await toolbar().waitFor()

    await dragTitle(doomed.title!, 80, 60, false, async () => {
      await apply([{ op: 'node.delete', nodeId: doomed.nodeId }])
      await expect.poll(() => page.locator(`.react-flow__node[data-id="${doomed.nodeId}"]`).count()).toBe(0)
    })
    await expect.poll(() => page.locator('.react-flow__node.dragging').count()).toBe(0)
    await expect.poll(() => page.locator('.vis-snap-guides i').count()).toBe(0)
    // Whatever the survivor ends at, the card shows exactly where the canvas has it.
    await expect.poll(async () => {
      const stored = await byTitle(survivor.title!)
      const shown = await renderedPosition(survivor.nodeId)
      return Math.abs(shown.x - stored.x) < 0.5 && Math.abs(shown.y - stored.y) < 0.5
    }).toBe(true)

    const settled = await byTitle(survivor.title!)
    await dragTitle(survivor.title!, 70, 40)
    await expect.poll(async () => (await byTitle(survivor.title!)).x).toBeGreaterThan(settled.x)
    await expect.poll(() => page.locator('.react-flow__node.dragging').count()).toBe(0)
  }, 45_000)

  it('rolls a drag back to the stored layout when its grabbed card is deleted and the pointer moves on', async () => {
    await apply([
      { op: 'node.create', tempId: 'doomed', kind: 'text', title: 'Abandoned grip', x: 100, y: 100, w: 240, h: 140 },
      { op: 'node.create', tempId: 'survivor', kind: 'text', title: 'Abandoned survivor', x: 600, y: 100, w: 240, h: 140 },
    ])
    const doomed = await byTitle('Abandoned grip')
    const survivor = await byTitle('Abandoned survivor')
    await fitCanvas()
    for (const title of [doomed.title!, survivor.title!]) await page.getByText(title, { exact: true }).click({ modifiers: ['ControlOrMeta'] })
    await toolbar().waitFor()

    const grip = (await page.getByTitle(doomed.title!, { exact: true }).first().boundingBox())!
    const start = { x: grip.x + grip.width / 2, y: grip.y + grip.height / 2 }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x, start.y + 3)
    await page.locator('.react-flow__node.dragging').first().waitFor()
    await page.mouse.move(start.x + 80, start.y + 60, { steps: 10 })
    await expect.poll(async () => (await renderedPosition(survivor.nodeId)).x).toBeGreaterThan(600)
    await apply([{ op: 'node.delete', nodeId: doomed.nodeId }])
    await expect.poll(() => page.locator(`.react-flow__node[data-id="${doomed.nodeId}"]`).count()).toBe(0)
    // React Flow stops following a drag whose grabbed card is gone, and on release reports the raw positions without a stop.
    await page.mouse.move(start.x + 140, start.y + 90, { steps: 5 })
    await page.mouse.up()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await renderedPosition(survivor.nodeId)).toEqual({ x: 600, y: 100 })
    expect(await byTitle(survivor.title!)).toMatchObject({ x: 600, y: 100 })
    expect(await page.locator('.react-flow__node.dragging').count()).toBe(0)

    await dragTitle(survivor.title!, 70, 40)
    await expect.poll(async () => (await byTitle(survivor.title!)).x).toBeGreaterThan(600)
  }, 45_000)

  it('commits a snapped multi-selection drag and restores exact geometry with undo and redo', async () => {
    await apply([
      { op: 'node.create', tempId: 'neighbor', kind: 'text', title: 'Snap neighbor', x: 100, y: 80, w: 200, h: 100 },
      { op: 'node.create', tempId: 'first', kind: 'text', title: 'Group first', x: 620, y: 400, w: 200, h: 120 },
      { op: 'node.create', tempId: 'last', kind: 'text', title: 'Group last', x: 920, y: 600, w: 200, h: 120 },
    ])
    await fitCanvas()
    const before = geometry(await nodes())
    for (const title of ['Group first', 'Group last']) await page.getByText(title, { exact: true }).click({ modifiers: ['ControlOrMeta'] })
    await toolbar().waitFor()

    const camera = await viewport()
    await dragTitle('Group last', -520 * camera.zoom + 4, 0, false, async () => {
      await page.locator('.vis-snap-guides i').waitFor()
    })
    await expect.poll(async () => (await nodes()).filter(node => node.title?.startsWith('Group')).sort((a, b) => a.x - b.x).map(node => node.x)).toEqual([100, 400])
    const after = geometry(await nodes())
    expect(after).not.toEqual(before)
    await expect.poll(async () => page.locator('.vis-snap-guides i').count()).toBe(0)

    await undo()
    await expect.poll(async () => geometry(await nodes())).toEqual(before)
    await redo()
    await expect.poll(async () => geometry(await nodes())).toEqual(after)
  }, 45_000)

  it('keeps resting shadows, minimap and toolbar through pan, zoom, release and Escape', async () => {
    await apply([
      { op: 'node.create', tempId: 'card', kind: 'text', title: 'Gesture card', x: 240, y: 220, w: 320, h: 200 },
      { op: 'node.create', tempId: 'other', kind: 'text', title: 'Other card', x: 850, y: 420, w: 320, h: 200 },
    ])
    const card = await byTitle('Gesture card')
    await fitCanvas()
    const selectPair = async () => {
      await page.getByTitle(card.title!, { exact: true }).first().click()
      await page.getByTitle('Other card', { exact: true }).first().click({ modifiers: ['ControlOrMeta'] })
    }
    const unselectedShadow = await shadowSignature(card.nodeId)
    await selectPair()
    await toolbar().waitFor()
    await expect.poll(() => shadowSignature(card.nodeId)).not.toBe('')
    const selectedShadow = await shadowSignature(card.nodeId)
    expect(unselectedShadow).not.toBe(selectedShadow)

    await panBy(110, 70)
    await expect.poll(() => shadowSignature(card.nodeId)).toBe(selectedShadow)

    const beforeZoom = await viewport()
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -120)
    await page.keyboard.up('Control')
    await expect.poll(async () => (await viewport()).zoom).not.toBe(beforeZoom.zoom)
    await expect.poll(() => shadowSignature(card.nodeId)).toBe(selectedShadow)

    await panBy(-80, -45, true)
    // The title keeps its size at this zoom, so centering the card would leave it small, in the corner and under Undo
    await centerFlowPoint(card.x + 40, card.y)
    await dragTitle(card.title!, 45, 25)
    await expect.poll(() => page.locator('.react-flow__node.dragging').count()).toBe(0)
    await toolbar().waitFor({ state: 'visible' })
    await dragTitle(card.title!, 30, 20, true)
    await expect.poll(() => page.locator('.react-flow__node.dragging').count()).toBe(0)
    await expect.poll(async () => {
      const shadow = await shadowSignature(card.nodeId)
      return shadow === selectedShadow || shadow === unselectedShadow
    }).toBe(true)

    await fitCanvas()
    await page.locator('.react-flow__pane').click({ position: { x: 20, y: 80 } })
    await expect.poll(() => page.locator('.react-flow__node.selected').count()).toBe(0)
    await selectPair()
    await toolbar().waitFor({ state: 'visible' })
    await expect.poll(() => shadowSignature(card.nodeId)).toBe(selectedShadow)
    await page.locator('.react-flow__minimap').waitFor({ state: 'visible' })
  }, 45_000)
})
