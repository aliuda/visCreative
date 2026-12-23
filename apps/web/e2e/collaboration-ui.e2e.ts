import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { isCollaborationMethod, type CanvasOp, type NodeView } from '../../../packages/protocol/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { createMockCollaborationHost, MockHostError } from './mock-collaboration-host'
import { chromePath, removeTempDir } from './platform'

// RFC 0053 collaboration UI in the built web app against a real studiod. Local studiod announces no collaboration,
// so the first case checks that nothing new appears and no collaboration method is sent. The second puts a mock
// collaboration host between the page and the web host: it forwards everything else to studiod, announces itself
// with runtime.hostChanged, answers presence/comment/review calls, and pushes other people's activity.

const root = fileURLToPath(new URL('../../../', import.meta.url))
const chrome = chromePath()
const ready = existsSync(chrome) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = process.env.VIS_COLLAB_SCREENSHOTS ?? join(tmpdir(), 'vis-collaboration-ui')
const people = { alice: { name: 'Alice' }, bob: { name: 'Bob' }, carol: { name: 'Carol' } }
let dir: string
let studiod: Studiod
let spaceId: string
let host: WebHost
let admin: StudiodLink
let browser: Browser
const pageErrors: string[] = []
const nodes = async () => (await admin.call('canvas.get')).nodes as NodeView[]
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })

async function openPage(): Promise<Page> {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => pageErrors.push(error.message))
  return page
}

describe.skipIf(!ready)('collaboration UI (RFC 0053)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-collab-e2e-'))
    mkdirSync(screenshots, { recursive: true })
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    studiod = await startStudiod({
      dataDir: dir, studiodVersion: 'e2e', runtimes: {}, secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })],
      defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
    })
    spaceId = studiod.spaces.create('Shared storyboard').spaceId
    admin = await openStudiodLink({ socketPath: studiod.socketPath, tokenPath: studiod.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    await apply([
      { op: 'node.create', tempId: 'a', kind: 'text', title: 'Opening shot', x: 100, y: 160, w: 260, h: 160, content: { text: 'Dawn over the harbor' } },
      { op: 'node.create', tempId: 'b', kind: 'text', title: 'Closing shot', x: 560, y: 160, w: 260, h: 160, content: { text: 'Lights go out' } },
    ])
    host = await createWebHost({ socketPath: studiod.socketPath, tokenPath: studiod.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chrome, headless: true })
  })
  afterEach(() => {
    expect(pageErrors).toEqual([])
    pageErrors.length = 0
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await studiod?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('adds nothing to a local project and sends no collaboration call', async () => {
    const page = await openPage()
    const sent: string[] = []
    page.on('websocket', socket => socket.on('framesent', frame => {
      try { sent.push(JSON.parse(String(frame.payload)).method) } catch { /* Not JSON */ }
    }))
    await page.goto(host.url)
    await page.getByText('Opening shot', { exact: true }).waitFor()
    for (let index = 0; index < 10; index++) await page.mouse.move(400 + index * 20, 400)
    await page.getByText('Opening shot', { exact: true }).click()
    await page.waitForTimeout(300)
    expect(await page.getByRole('toolbar', { name: 'Collaborators' }).count()).toBe(0)
    expect(await page.locator('[class*="vis-collab"], .vis-comments-panel').count()).toBe(0)
    expect(sent.filter(method => typeof method === 'string' && isCollaborationMethod(method))).toEqual([])
    expect(sent).toContain('events.subscribe')
    await page.close()
  })

  it('shows presence, places and answers comments and reviews through a collaboration host', async () => {
    const page = await openPage()
    const mock = createMockCollaborationHost()
    const calls: { method: string; params: any }[] = []
    let socket: WebSocketRoute | undefined
    const push = (method: string, params: unknown) => socket!.send(JSON.stringify({ jsonrpc: '2.0', method, params }))
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
      socket = route
      const server = route.connectToServer()
      route.onMessage(message => {
        const request = JSON.parse(String(message))
        if (typeof request.method !== 'string' || !isCollaborationMethod(request.method)) return server.send(message)
        calls.push({ method: request.method, params: request.params })
        try { route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: mock.handle(request.method, request.params, 'alice') })) }
        catch (error: any) { route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error.message, data: error.data } })) }
      })
      route.send(JSON.stringify({ jsonrpc: '2.0', method: 'runtime.hostChanged', params: { capabilities: { collaboration: true }, people, userId: 'alice' } }))
    })
    await page.goto(host.url)
    await page.getByText('Opening shot', { exact: true }).waitFor()
    const strip = page.getByRole('toolbar', { name: 'Collaborators' })
    await strip.getByRole('img', { name: 'You (Alice)' }).waitFor()
    await expect.poll(() => calls.filter(call => call.method === 'comment.list').length).toBeGreaterThan(0)
    const [opening, closing] = (await nodes()).sort((a, b) => a.x - b.x)

    // Others' presence: avatar, selection outline with name, editing indicator, live cursor; gone on leave.
    push('presence.changed', { spaceId, userId: 'bob', state: { cursor: { x: 420, y: 420 }, selection: [closing!.nodeId], viewport: { x: 690, y: 240, zoom: 1.25 } } })
    push('presence.changed', { spaceId, userId: 'carol', state: { editing: { nodeId: opening!.nodeId } } })
    await strip.getByRole('button', { name: "Jump to Bob's view" }).waitFor()
    await page.getByText('Carol is editing', { exact: true }).waitFor()
    await page.locator('.vis-collab-cursor').filter({ hasText: 'Bob' }).waitFor()
    await page.screenshot({ path: join(screenshots, 'presence.png') })
    await strip.getByRole('button', { name: "Jump to Bob's view" }).click()
    await expect.poll(() => page.locator('.react-flow__viewport').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).a)).toBeCloseTo(1.25, 2)

    // Our own presence is throttled and carries canvas coordinates.
    for (let index = 0; index < 30; index++) await page.mouse.move(300 + index * 4, 500)
    await expect.poll(() => calls.filter(call => call.method === 'presence.update').at(-1)?.params.cursor).toEqual({ x: expect.any(Number), y: expect.any(Number) })

    // Comment on a node with an @mention.
    await page.getByRole('button', { name: 'Fit canvas' }).click()
    await page.getByRole('button', { name: 'Add comment', exact: true }).click()
    const target = (await page.locator(`.react-flow__node[data-id="${closing!.nodeId}"]`).boundingBox())!
    await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2)
    const panel = page.getByRole('complementary', { name: 'Comments' })
    const composer = panel.getByRole('combobox', { name: 'Comment' })
    await composer.pressSequentially('Hold longer @Bo')
    await panel.getByRole('option', { name: 'Bob' }).click()
    await composer.pressSequentially('please')
    expect(await composer.inputValue()).toBe('Hold longer @Bob please')
    await panel.getByRole('button', { name: 'Send', exact: true }).click()
    const threadCard = panel.getByRole('article', { name: 'Comments on Closing shot', exact: true })
    await threadCard.getByText('Hold longer @Bob please', { exact: true }).waitFor()
    await composer.waitFor({ state: 'detached' })
    expect(calls.find(call => call.method === 'comment.create')!.params).toEqual({
      requestId: expect.any(String), anchor: { kind: 'node', nodeId: closing!.nodeId }, body: 'Hold longer @Bob please', mentions: ['bob'],
    })
    const pin = page.getByRole('button', { name: 'Comment thread by Alice (1)' })
    await pin.waitFor()

    // The pin follows the node when someone moves it.
    const before = (await pin.boundingBox())!
    await apply([{ op: 'node.layout', nodeId: closing!.nodeId, x: closing!.x + 240 }])
    await expect.poll(async () => (await pin.boundingBox())!.x - before.x).toBeGreaterThan(40)

    // Deleting the node keeps the thread in the panel; undo brings the pin back.
    await apply([{ op: 'node.delete', nodeId: closing!.nodeId }])
    await pin.waitFor({ state: 'detached' })
    await panel.getByRole('button', { name: 'Jump to Deleted node' }).waitFor()
    await admin.call('canvas.undo', { requestId: crypto.randomUUID() })
    await pin.waitFor()
    await panel.getByRole('button', { name: 'Jump to Closing shot' }).waitFor()

    // Bob asks Alice for a review; she approves it from the panel.
    const { thread } = mock.handle('review.request', { requestId: crypto.randomUUID(), nodeId: opening!.nodeId, reviewerIds: ['alice'], message: 'Is the dawn color right?' }, 'bob') as any
    push('comment.changed', { spaceId, threadId: thread.threadId, thread })
    await page.getByRole('button', { name: 'Review request by Bob: Open' }).waitFor()
    await panel.getByRole('button', { name: 'Needs my review' }).click()
    const review = panel.getByRole('article', { name: 'Comments on Opening shot' })
    await review.getByText('Is the dawn color right?', { exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'review.png') })
    await review.getByRole('button', { name: 'Approve', exact: true }).click()
    await page.getByRole('button', { name: 'Review request by Bob: Complete' }).waitFor()
    expect(calls.find(call => call.method === 'review.answer')!.params).toMatchObject({ threadId: thread.threadId, answer: 'approved' })

    // A comment body is plain text, even when it looks like HTML.
    const xss = '<img src=x onerror=alert(1)><script>alert(1)</script>'
    const { thread: hostile } = mock.handle('comment.create', { requestId: crypto.randomUUID(), anchor: { kind: 'canvas', x: 900, y: 600 }, body: xss }, 'carol') as any
    push('comment.changed', { spaceId, threadId: hostile.threadId, thread: hostile })
    await panel.getByRole('button', { name: 'Needs my review' }).click()
    await panel.getByText(xss, { exact: true }).waitFor()
    expect(await page.locator('img[src="x"], .vis-comments-panel script').count()).toBe(0)

    // A host refusal reads in the user's language and keeps the draft.
    mock.refuseOnce('comment.reply', new MockHostError('forbidden', 'Refused', 'cloud.access_ended'))
    const hostileCard = panel.getByRole('article', { name: 'Comments on Canvas location' })
    await hostileCard.getByRole('button', { name: 'Reply', exact: true }).click()
    await hostileCard.getByRole('combobox', { name: 'Reply' }).fill('Please keep it plain')
    await hostileCard.getByRole('button', { name: 'Reply', exact: true }).click()
    await page.getByText('Action failed: You no longer have access to this cloud project').waitFor()
    expect(await hostileCard.getByRole('combobox', { name: 'Reply' }).inputValue()).toBe('Please keep it plain')

    // RFC 0058 2.6: a timed comment shows its time, and jumping opens the timeline there, again after a detour.
    await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Rough cut', x: 100, y: 480 }])
    const cut = (await nodes()).find(node => node.title === 'Rough cut')!
    const { slotId, revision: expectedRevision } = cut.slots.find(slot => slot.slotKey === 'main')!
    // Six seconds of text, so there is a clock to seek without any media
    await apply([{ op: 'timeline.set', slotId, expectedRevision, doc: {
      version: 1, tracks: [{ id: 'video', kind: 'video', muted: false, volume: 1, clips: [] }],
      textTracks: [{ id: 'titles', hidden: false, clips: [{ id: 'title', startMs: 0, durationMs: 6000, text: 'Harbor', style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }],
    } }])
    const { thread: timed } = mock.handle('comment.create', { requestId: crypto.randomUUID(), anchor: { kind: 'node', nodeId: cut.nodeId, slotId, range: { startMs: 2000, endMs: 3500 } }, body: 'Title stays too long' }, 'bob') as any
    push('comment.changed', { spaceId, threadId: timed.threadId, thread: timed })
    const jump = panel.getByRole('button', { name: 'Jump to Rough cut · 00:02.000 – 00:03.500', exact: true })
    await jump.waitFor()
    await page.screenshot({ path: join(screenshots, 'timed-thread.png') })
    const editor = page.getByRole('dialog', { name: 'Rough cut', exact: true })
    for (let round = 0; round < 2; round++) {
      await jump.click()
      await expect.poll(() => editor.locator('.vis-tl-timecode input').inputValue()).toBe('00:02.00')
      await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
      await editor.waitFor({ state: 'detached' })
    }
    expect(calls.filter(call => call.method === 'comment.create').every(call => !('timeMs' in call.params.anchor) && !('range' in call.params.anchor))).toBe(true)

    // Leaving clears that person's visuals.
    push('presence.changed', { spaceId, userId: 'bob', state: null })
    await page.locator('.vis-collab-cursor').waitFor({ state: 'detached' })
    expect(await strip.getByRole('button', { name: /Bob/ }).count()).toBe(0)
    await page.close()
  })
})
