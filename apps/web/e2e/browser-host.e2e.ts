import { createReadStream, existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type BrowserContext, type Frame, type FrameLocator, type Page, type WebSocketRoute } from 'playwright-core'
import { build } from 'vite'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EMPTY_SCENE, emptyPrevizPanel, isCollaborationMethod, PROTOCOL_VERSION, type NodeView, type PrevizDoc, type TimelineDoc } from '../../../packages/protocol/src/index'
import { createMockCollaborationHost } from './mock-collaboration-host'
import { chromePath, removeTempDir } from './platform'

// W4 §6.4–§6.6: the standalone browser-host bundle embedded the way a website embeds it. The real production build is
// served under /canvas-app/<commit>/ with a strict CSP, inside a same-origin parent page; the ticket, media and upload
// routes come from a loopback fixture and the canvas socket is answered in the page. Nothing real is contacted.

const web = fileURLToPath(new URL('../', import.meta.url))
const chrome = chromePath()
const ready = existsSync(chrome)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const COMMIT = '0123456789abcdef0123456789abcdef01234567'
const PROJECT = 'c'.repeat(64)
const TICKET = 'ticket-secret-1'
const MEDIA_KEY = 'media-secret-1'
// The directive set the site serves the canvas document with.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'self'; base-uri 'none'; object-src 'none'; form-action 'none'"
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml' }
const people = { alice: { name: 'Alice' }, bob: { name: 'Bob' } }

const slot = (slotId: string, contentType: string, content: unknown, revision = 1) => ({ slotId, slotKey: 'main', contentType, revision, content })
const cut: TimelineDoc = { version: 1, tracks: [{ id: 'main', kind: 'video', muted: false, volume: 1, clips: [
  { id: 'clip-1', source: { nodeId: 'cloud-image', assetVersionId: 'av_still' }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
] }] }
const board: PrevizDoc = { version: 1, rev: 1, aspectRatio: '16:9', panels: [{ ...emptyPrevizPanel('p1'), image: 'av_still' }] }
const NODES = [
  { nodeId: 'cloud-image', kind: 'image', title: 'Cloud still', x: 80, y: 120, w: 240, h: 240, z: 1, layoutRevision: 1, slots: [slot('s-image', 'image', { type: 'asset', assetVersionId: 'av_still', mime: 'image/png' })] },
  { nodeId: 'cloud-cut', kind: 'timeline', title: 'Cloud cut', x: 400, y: 120, w: 360, h: 220, z: 2, layoutRevision: 1, slots: [slot('s-cut', 'timeline', { type: 'timeline', doc: cut }, 3)] },
  { nodeId: 'cloud-export', kind: 'video', title: 'Cloud cut export', x: 400, y: 400, w: 320, h: 180, z: 3, layoutRevision: 1, exportOf: { timelineNodeId: 'cloud-cut', timelineRevision: 2 },
    slots: [slot('s-export', 'video', { type: 'asset', assetVersionId: 'av_export', mime: 'video/mp4' })] },
  { nodeId: 'cloud-board', kind: 'previz', title: 'Cloud board', x: 820, y: 120, w: 480, h: 320, z: 4, layoutRevision: 1, slots: [slot('s-board', 'previz', { type: 'previz', doc: board })] },
  { nodeId: 'cloud-draft', kind: 'text', title: 'Cloud manuscript', format: 'markdown', x: 80, y: 480, w: 280, h: 200, z: 5, layoutRevision: 1, slots: [slot('s-draft', 'text', { type: 'text', body: '# Chapter one\n\nThe fog lifts.' }, 2)] },
  { nodeId: 'cloud-scene', kind: 'scene', title: 'Cloud stage', x: 820, y: 520, w: 360, h: 240, z: 6, layoutRevision: 1, slots: [slot('s-scene', 'scene', { type: 'scene', doc: EMPTY_SCENE })] },
] as unknown as NodeView[]
const EDITOR = { collaboration: true, role: 'editor', write: true, exportReady: true, assetUpload: true }
const STILL = { assetVersionId: 'av_still', assetId: 'asset_still', version: 1, kind: 'image', mime: 'image/png', width: 1, height: 1 }
const ASSET = { assetId: 'asset_still', kind: 'image', origin: 'import', displayName: 'Harbor still', category: null as string | null, effectiveCategory: null as string | null, tags: [] as string[], archived: false, revision: 1, createdAt: 1,
  labeledBy: null, userFields: [], latest: STILL, versionCount: 1, usage: { count: 1, nodeIds: ['cloud-image'] }, entityIds: [] }

let dir: string
let bundle: string
let server: Server
let base: string
let browser: Browser
const requests: string[] = []
let ticketsRefused = false
const missing: string[] = []

/** The website, reduced to what the canvas document reaches: its parent page, its files, tickets and media. */
function startSite(): Promise<void> {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', base)
    requests.push(`${req.method} ${url.pathname}${url.search}`)
    if (url.pathname === `/projects/${PROJECT}`) {
      const fragment = url.searchParams.get('fragment') ?? `project=${PROJECT}&locale=en`
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      return res.end(`<!doctype html><title>Parent</title><script src="/parent.js"></script><iframe id="canvas" style="width:1500px;height:900px;border:0" src="/canvas-app/${COMMIT}/index.html#${fragment}"></iframe>`)
    }
    if (url.pathname === '/parent.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' })
      return res.end(`window.received = []; addEventListener('message', event => { if (event.origin === location.origin) window.received.push(event.data) })
        window.sendToChild = message => document.getElementById('canvas').contentWindow.postMessage(message, location.origin)`)
    }
    const app = `/canvas-app/${COMMIT}/`
    if (url.pathname.startsWith(app)) {
      const file = normalize(join(bundle, url.pathname.slice(app.length) || 'index.html'))
      if (!file.startsWith(bundle + sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' })
      return void createReadStream(file).pipe(res)
    }
    if (url.pathname === '/v1/canvas/tickets' && req.method === 'POST') {
      if (ticketsRefused) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 'forbidden', message: 'No access', reason: 'cloud.access_ended' } })) }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify({ ticket: TICKET, expiresAt: Date.now() + 60_000 }))
    }
    // R11 media and R12 previews, keyed by the connection's media key.
    if (url.pathname.startsWith(`/v1/canvas/projects/${PROJECT}/`) && url.searchParams.get('k') === MEDIA_KEY) {
      res.writeHead(200, { 'Content-Type': 'image/png', ...(url.searchParams.get('download') === '1' ? { 'Content-Disposition': 'attachment; filename="export.mp4"' } : {}) })
      return res.end(PNG)
    }
    // Anything else is a request this document should not make; the test fails on it.
    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end() }
    missing.push(url.pathname)
    res.writeHead(404)
    res.end()
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    resolve()
  }))
}

type Socket = { frames: any[]; closed: boolean; route: WebSocketRoute }
/** The canvas socket, answered like the collaboration host answers an editor of this project. */
async function routeCanvas(context: BrowserContext, asset: typeof ASSET) {
  const collab = createMockCollaborationHost()
  const sockets: Socket[] = []
  const tasks = new Map<string, number>()
  await context.routeWebSocket(/\/v1\/canvas\/ws$/, route => {
    const socket: Socket = { frames: [], closed: false, route }
    sockets.push(socket)
    route.onClose(() => { socket.closed = true })
    route.onMessage(message => {
      const request = JSON.parse(String(message))
      socket.frames.push(request)
      const reply = (result: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      const refuse = (data: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Refused', data } }))
      if (request.method === 'runtime.hello') {
        return reply({ protocolVersion: PROTOCOL_VERSION, studiodVersion: 'mock-cloud', runtimeEpoch: 'epoch', capabilities: EDITOR, people, userId: 'alice',
          host: { projectId: PROJECT, connectionId: `c${sockets.length}`, mediaKey: MEDIA_KEY, productCommit: COMMIT } })
      }
      if (request.method === 'events.subscribe') return reply({ reset: true, seq: 1, snapshot: { nodes: NODES, sessions: [], activeJobs: [], workItems: [] } })
      if (request.method === 'slot.history') return reply({ versions: [], hasMore: false })
      if (request.method === 'font.list') return reply({ fonts: [] })
      if (request.method === 'model.list') return reply({ models: [] })
      if (request.method === 'asset.list') return reply({ items: (!request.params.kind || request.params.kind === 'image') && !request.params.archived ? [asset] : [], facets: { categories: [], tags: [] } })
      if (request.method === 'asset.versions') return reply({ versions: [STILL] })
      if (request.method === 'asset.update') return reply({ ...asset, ...request.params, revision: asset.revision + 1, labeledBy: 'user' })
      // Writes are accepted and recorded per socket; the tests read them from the socket's frames.
      if (request.method === 'canvas.apply') return reply({ operationId: `op-${socket.frames.length}`, idMap: {} })
      if (request.method === 'asset.get') {
        const video = request.params.assetVersionId === 'av_export'
        return reply({ assetId: video ? 'asset_export' : STILL.assetId, assetVersionId: request.params.assetVersionId, version: 1, kind: video ? 'video' : 'image', mime: video ? 'video/mp4' : 'image/png', width: 1, height: 1, ...(video ? { durationMs: 2000 } : {}) })
      }
      if (request.method === 'media.process') {
        const task = { taskId: `task-${tasks.size + 1}`, status: 'running', operation: request.params.operation, nodeId: request.params.nodeId, slotId: request.params.slotId, createdAt: Date.now(), progress: 0.5 }
        tasks.set(task.taskId, task.createdAt)
        return reply(task)
      }
      if (request.method === 'media.get') {
        return reply({ taskId: request.params.taskId, status: 'succeeded', operation: 'timeline.export', nodeId: 'cloud-cut', slotId: 's-cut', createdAt: tasks.get(request.params.taskId) ?? 0, nodeIds: ['cloud-export'], assetVersionIds: ['av_export'] })
      }
      if (isCollaborationMethod(request.method)) {
        try { return reply(collab.handle(request.method, request.params, 'alice')) }
        catch (error: any) { return refuse(error.data) }
      }
      return refuse({ code: 'forbidden', reason: 'cloud.method_unknown' })
    })
  })
  const latest = () => sockets.at(-1)!
  return { collab, sockets, latest, push: (method: string, params: unknown) => latest().route.send(JSON.stringify({ jsonrpc: '2.0', method, params })) }
}

const problems: string[] = []
async function open(fragment?: string, asset = ASSET) {
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce', acceptDownloads: true })
  // Runs in every frame before its own scripts, outside the page's CSP: it only records what the CSP refuses.
  await context.addInitScript(() => {
    const seen: string[] = []
    ;(window as any).cspViolations = seen
    document.addEventListener('securitypolicyviolation', event => seen.push(`${event.violatedDirective} ${event.blockedURI}`))
  })
  const canvas = await routeCanvas(context, asset)
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => problems.push(`pageerror: ${error.message}`))
  page.on('console', message => { if (message.type() === 'error' || /Content.Security.Policy/i.test(message.text())) problems.push(`console: ${message.text()}`) })
  await page.goto(`${base}/projects/${PROJECT}${fragment ? `?fragment=${encodeURIComponent(fragment)}` : ''}`)
  const frame = await waitForFrame(page)
  return { context, page, frame, canvas, child: page.frameLocator('#canvas') }
}
async function waitForFrame(page: Page): Promise<Frame> {
  await page.locator('#canvas').waitFor()
  await expect.poll(() => page.frames().some(frame => frame.url().includes('/canvas-app/'))).toBe(true)
  return page.frames().find(frame => frame.url().includes('/canvas-app/'))!
}
/** Selects a card by its title bar, then presses its open action (on the card or in its floating toolbar). */
async function openCard(child: FrameLocator, nodeId: string, name: string) {
  await child.locator(`.react-flow__node[data-id="${nodeId}"] .vis-node-label`).click()
  await child.getByRole('button', { name, exact: true }).first().click()
}
const received = (page: Page): Promise<any[]> => page.evaluate(() => (window as any).received)
const ofType = async (page: Page, type: string) => (await received(page)).filter(message => message.type === type)
const send = (page: Page, message: object) => page.evaluate(m => (window as any).sendToChild(m), message)

describe.skipIf(!ready)('W4 browser host: the hosted editor embedded by a website', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-browser-host-e2e-'))
    bundle = join(dir, 'browser-host')
    // The production build itself, with the configuration that ships; only its output directory moves.
    vi.stubEnv('VIS_BROWSER_HOST_OUT_DIR', bundle)
    // Vitest runs with NODE_ENV=test, which would give a development React; ship-equivalent output needs production.
    vi.stubEnv('NODE_ENV', 'production')
    try { await build({ configFile: join(web, 'vite.browser-host.config.ts'), root: join(web, 'src/browser-host'), logLevel: 'error' }) }
    finally { vi.unstubAllEnvs() }
    await startSite()
    browser = await chromium.launch({ executablePath: chrome, headless: true })
  }, 120_000)
  afterEach(() => {
    const seen = [...problems, ...missing.map(path => `404: ${path}`)]
    problems.length = 0
    missing.length = 0
    ticketsRefused = false
    expect(seen).toEqual([])
  })
  afterAll(async () => {
    await browser?.close()
    await new Promise(resolve => server?.close(resolve))
    removeTempDir(dir)
  })

  it('edits, exports, downloads, follows review links and downgrades live under the site CSP', async () => {
    const { context, page, frame, canvas, child } = await open()
    // A review thread already exists; the parent's deep link opens it after the child says it is ready.
    const { thread } = canvas.collab.handle('comment.create', { requestId: 'r1', anchor: { kind: 'node', nodeId: 'cloud-image' }, body: 'Hold this shot longer' }, 'bob') as any
    await child.getByText('Cloud cut', { exact: true }).first().waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })
    expect((await received(page))[0]).toEqual({ v: 1, type: 'ready' })
    expect(canvas.latest().frames[0]).toMatchObject({ method: 'runtime.hello', params: { credential: { kind: 'ui', token: TICKET } } })
    await send(page, { v: 1, type: 'target', threadId: thread.threadId, review: false })
    const comments = child.getByRole('complementary', { name: 'Comments' })
    await comments.getByText('Hold this shot longer', { exact: true }).waitFor()
    await comments.getByRole('button', { name: 'Close comments', exact: true }).click()

    // Local-only and disabled actions are not on the page at all.
    for (const name of ['Render previz', 'Use blockout frames', 'Batch generate']) expect(await child.getByRole('button', { name, exact: true }).count(), name).toBe(0)

    // Timeline editor: export through media.process, then the finished export downloads through R11.
    await openCard(child, 'cloud-cut', 'Open timeline')
    const editor = child.getByRole('dialog', { name: 'Cloud cut', exact: true })
    await editor.waitFor()
    // Fonts only come through the local host; the hosted editor offers no font upload.
    expect(await editor.getByRole('option', { name: 'Upload font…' }).count()).toBe(0)
    await editor.getByRole('button', { name: 'Export', exact: true }).click()
    await expect.poll(() => ofType(page, 'usage-changed')).toHaveLength(1)
    const process = canvas.latest().frames.find(frame => frame.method === 'media.process')
    expect(process.params).toMatchObject({ operation: 'timeline.export', nodeId: 'cloud-cut', slotId: 's-cut', expectedRevision: 3 })
    await editor.getByRole('button', { name: 'More actions', exact: true }).click()
    const download = page.waitForEvent('download')
    await editor.getByRole('menuitem', { name: 'Download latest export', exact: true }).click()
    await download
    expect(requests).toContain(`GET /v1/canvas/projects/${PROJECT}/assets/av_export/media?k=${MEDIA_KEY}&download=1`)
    await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
    await expect.poll(() => editor.count()).toBe(0)

    // Previz editor with the project's own media.
    await openCard(child, 'cloud-board', 'Open shot previz')
    const previz = child.getByRole('dialog', { name: 'Cloud board', exact: true })
    await previz.waitFor()

    // A live downgrade to viewer closes the editor and keeps it closed.
    canvas.push('runtime.hostChanged', { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    await expect.poll(() => previz.count()).toBe(0)
    await openCard(child, 'cloud-cut', 'Open timeline')
    await child.getByText('Your role in this cloud project does not allow this', { exact: true }).waitFor()
    expect(await child.getByRole('dialog', { name: 'Cloud cut', exact: true }).count()).toBe(0)

    // The parent's locale reaches the child.
    await send(page, { v: 1, type: 'locale', locale: 'zh' })
    await expect.poll(() => frame.evaluate(() => document.documentElement.lang)).toBe('zh-CN')

    // Lost access: the parent hears why, the content goes, and the card leads to the author's teams.
    ticketsRefused = true
    canvas.latest().route.close({ code: 4003, reason: 'cloud.access_ended' })
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'ended', reason: 'cloud.access_ended' })
    await expect.poll(() => child.getByText('Cloud cut', { exact: true }).count()).toBe(0)
    await child.getByRole('button', { name: '查看我的团队', exact: true }).click()
    await expect.poll(() => ofType(page, 'navigate')).toEqual([{ v: 1, type: 'navigate', path: '/account/teams' }])

    // No secret crossed the frame, sat in storage or rode in a URL.
    const messages = JSON.stringify(await received(page))
    const storage = await frame.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))
    for (const secret of [TICKET, MEDIA_KEY]) {
      expect(messages).not.toContain(secret)
      expect(storage).not.toContain(secret)
      expect(frame.url()).not.toContain(secret)
    }
    expect(requests.filter(line => line.includes(TICKET))).toEqual([])
    expect(await frame.evaluate(() => (window as any).cspViolations)).toEqual([])
    await context.close()
  })

  it('keeps an open previz draft across a reconnect and saves it on the new connection', async () => {
    const { context, page, frame, canvas, child } = await open()
    await child.getByText('Cloud board', { exact: true }).first().waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })
    await openCard(child, 'cloud-board', 'Open shot previz')
    const previz = child.getByRole('dialog', { name: 'Cloud board', exact: true })
    await previz.waitFor()

    // The editor's own stylesheet is in the bundle: a full-frame overlay, with the drawing surface on top of its picture.
    const geometry = await frame.evaluate(() => {
      const editor = document.querySelector('.vis-pv-editor')!
      const box = editor.getBoundingClientRect()
      const surface = document.querySelector<HTMLCanvasElement>('.vis-pv-paper canvas')!
      const area = surface.getBoundingClientRect()
      const picture = document.querySelector('.vis-pv-paper > img')
      return {
        position: getComputedStyle(editor).position, box: [box.x, box.y, box.width, box.height], frame: [innerWidth, innerHeight],
        surface: getComputedStyle(surface).position, picture: picture ? getComputedStyle(picture).position : 'absolute',
        onTop: document.elementFromPoint(area.x + area.width / 2, area.y + area.height / 2) === surface, drawn: area.width > 100 && area.height > 50,
      }
    })
    expect(geometry).toEqual({ position: 'fixed', box: [0, 0, 1500, 900], frame: [1500, 900], surface: 'relative', picture: 'absolute', onTop: true, drawn: true })

    // The note is typed and the socket drops before the autosave runs.
    const first = canvas.latest()
    await previz.getByRole('textbox', { name: 'Panel note', exact: true }).fill('Hold on the door')
    first.route.close({ code: 1011, reason: 'gone' })
    await expect.poll(() => canvas.sockets.length, { timeout: 10_000 }).toBe(2)
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1), { timeout: 10_000 }).toEqual({ v: 1, type: 'connection', state: 'live' })
    // The editor and its draft stayed, and the save went to the new connection.
    const saves = () => canvas.sockets[1]!.frames.filter(frame => frame.method === 'canvas.apply')
    await expect.poll(() => saves().length, { timeout: 10_000 }).toBe(1)
    expect(saves()[0].params.ops).toMatchObject([{ op: 'previz.set', slotId: 's-board', expectedRevision: 1, doc: { panels: [{ id: 'p1', note: 'Hold on the door' }] } }])
    expect(first.frames.filter(frame => frame.method === 'canvas.apply')).toEqual([])
    expect(await previz.getByRole('textbox', { name: 'Panel note', exact: true }).inputValue()).toBe('Hold on the door')

    // Lost access still closes it and drops the project.
    ticketsRefused = true
    canvas.latest().route.close({ code: 4003, reason: 'cloud.access_ended' })
    await expect.poll(() => previz.count()).toBe(0)
    await context.close()
  })

  it('follows live upload and export capabilities in the open editors', async () => {
    const { context, page, canvas, child } = await open()
    await child.getByText('Cloud cut', { exact: true }).first().waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })
    const upload = () => child.getByRole('button', { name: 'Upload', exact: true }).count()
    expect(await upload()).toBe(1)
    // The selected timeline card offers Export as well as the full-screen editor.
    const card = child.getByRole('toolbar', { name: 'Timeline', exact: true })
    const selectCut = () => child.locator('.react-flow__node[data-id="cloud-cut"] .vis-node-label').click()
    await selectCut()
    await card.getByRole('button', { name: 'Export', exact: true }).waitFor()
    await openCard(child, 'cloud-cut', 'Open timeline')
    const timeline = child.getByRole('dialog', { name: 'Cloud cut', exact: true })
    await timeline.getByRole('button', { name: 'Export', exact: true }).waitFor()

    // The export runner and uploads go away while the role still edits: their controls go with them, live.
    canvas.push('runtime.hostChanged', { capabilities: { ...EDITOR, exportReady: false, assetUpload: false } })
    await expect.poll(() => timeline.getByRole('button', { name: 'Export', exact: true }).count()).toBe(0)
    expect(await upload()).toBe(0)
    await timeline.getByRole('button', { name: 'Close editor', exact: true }).click()
    await selectCut()
    await card.waitFor()
    expect(await card.getByRole('button', { name: 'Export', exact: true }).count()).toBe(0)
    await openCard(child, 'cloud-board', 'Open shot previz')
    const previz = child.getByRole('dialog', { name: 'Cloud board', exact: true })
    await previz.waitFor()
    expect(await previz.getByRole('button', { name: 'Import images', exact: true }).count()).toBe(0)
    expect(await previz.getByRole('button', { name: 'Render previz', exact: true }).count()).toBe(0)
    expect(await previz.getByRole('button', { name: 'Pen', exact: true }).isDisabled()).toBe(true)

    // And they come back when the host offers them again.
    canvas.push('runtime.hostChanged', { capabilities: EDITOR })
    await previz.getByRole('button', { name: 'Import images', exact: true }).waitFor()
    expect(await previz.getByRole('button', { name: 'Pen', exact: true }).isDisabled()).toBe(false)
    expect(await upload()).toBe(1)
    await previz.getByRole('button', { name: 'Close editor', exact: true }).click()
    await expect.poll(() => previz.count()).toBe(0)
    await selectCut()
    await card.getByRole('button', { name: 'Export', exact: true }).waitFor()
    await context.close()
  })

  it('saves manuscript and scene edits in the hosted editors', async () => {
    const { context, page, canvas, child } = await open()
    await child.getByText('Cloud manuscript', { exact: true }).first().waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })
    const saves = (op: string) => canvas.latest().frames.filter(frame => frame.method === 'canvas.apply' && frame.params.ops[0].op === op)

    // Manuscript: the author's edit saves as text; imports, splits and Agent actions are local only.
    await child.locator('.react-flow__node[data-id="cloud-draft"]').getByRole('button', { name: 'Open writing page', exact: true }).click()
    const writing = child.getByRole('dialog', { name: 'Writing page', exact: true })
    const manuscript = writing.getByRole('textbox', { name: 'Manuscript', exact: true })
    await manuscript.click()
    await manuscript.press('Control+End')
    await manuscript.pressSequentially(' Then the bell.')
    await expect.poll(() => saves('slot.setText').length, { timeout: 10_000 }).toBeGreaterThan(0)
    expect(saves('slot.setText').at(-1).params.ops[0]).toMatchObject({ slotId: 's-draft', expectedRevision: 2, body: '# Chapter one\n\nThe fog lifts. Then the bell.' })
    for (const name of ['Import manuscript', 'Split into episodes']) expect(await writing.getByRole('button', { name, exact: true }).count(), name).toBe(0)
    await writing.getByRole('button', { name: 'Close writing page', exact: true }).click()
    await expect.poll(() => writing.count()).toBe(0)

    // Scene: adding an object saves the scene; stills and models go through uploads, renders stay local.
    await child.getByRole('region', { name: /^Cloud stage · / }).getByRole('button', { name: 'Open scene', exact: true }).click()
    const scene = child.getByRole('dialog', { name: 'Cloud stage', exact: true })
    await scene.waitFor()
    expect(await scene.getByRole('button', { name: 'Render video', exact: true }).count()).toBe(0)
    expect(await scene.getByRole('button', { name: 'Save as image', exact: true }).count()).toBe(1)
    await scene.getByRole('button', { name: 'Add', exact: true }).click()
    const add = scene.getByRole('group', { name: 'Add objects', exact: true })
    await add.getByRole('button', { name: 'Import GLB', exact: true }).waitFor()
    await add.getByRole('button', { name: 'Box', exact: true }).click()
    await expect.poll(() => saves('scene.set').length, { timeout: 10_000 }).toBeGreaterThan(0)
    expect(saves('scene.set').at(-1).params.ops[0]).toMatchObject({ slotId: 's-scene', expectedRevision: 1, doc: { objects: [{ source: { type: 'primitive', shape: 'box' } }] } })

    // Without uploads the scene offers no still or model import.
    canvas.push('runtime.hostChanged', { capabilities: { ...EDITOR, assetUpload: false } })
    await expect.poll(() => scene.getByRole('button', { name: 'Save as image', exact: true }).count()).toBe(0)
    expect(await scene.getByRole('button', { name: 'Send to…', exact: true }).count()).toBe(0)
    await context.close()
  })

  it('browses the asset library for every role and changes labels through asset.update only for an editor', async () => {
    const { context, page, frame, canvas, child } = await open()
    await child.getByText('Cloud still', { exact: true }).first().waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })
    await child.getByRole('button', { name: 'Library', exact: true }).click()
    const library = child.getByRole('complementary', { name: 'Library', exact: true })
    await library.waitFor()
    // Media only: settings, library runs and Agent sessions belong to local projects.
    expect(await library.getByRole('tab').allTextContents()).toEqual(['Media'])
    expect(await library.getByRole('button', { name: 'Import media', exact: true }).count()).toBe(1)
    expect(await frame.evaluate(() => getComputedStyle(document.querySelector('.library-panel')!).display)).toBe('flex')

    // An editor renames the picture; the change goes to the host as asset.update.
    await library.getByRole('button', { name: 'Harbor still', exact: true }).click()
    const detail = library.getByRole('region', { name: 'Media details', exact: true })
    await detail.getByRole('textbox', { name: 'Name', exact: true }).fill('Harbor at dawn')
    await detail.getByRole('button', { name: 'Save changes', exact: true }).click()
    const updates = () => canvas.latest().frames.filter(frame => frame.method === 'asset.update')
    await expect.poll(() => updates().length).toBe(1)
    expect(updates()[0].params).toEqual({ assetId: 'asset_still', expectedRevision: 1, displayName: 'Harbor at dawn' })

    // The editor opens the archive confirmation; the role drops to viewer while it is open, and it goes away unsent.
    await detail.getByRole('button', { name: 'Archive media', exact: true }).click()
    const archive = child.getByRole('dialog', { name: 'Archive this media?', exact: true })
    await archive.waitFor()
    canvas.push('runtime.hostChanged', { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    await expect.poll(() => archive.count()).toBe(0)
    expect(await detail.getByRole('textbox', { name: 'Name', exact: true }).getAttribute('readonly')).not.toBeNull()
    for (const name of ['Save changes', 'Archive media']) expect(await detail.getByRole('button', { name, exact: true }).count(), name).toBe(0)
    await detail.getByRole('button', { name: 'Back to media', exact: true }).click()

    // A viewer browses the same media read-only, and the library sends no write.
    await expect.poll(() => library.getByRole('button', { name: 'Import media', exact: true }).count()).toBe(0)
    await library.getByRole('button', { name: 'Harbor still', exact: true }).click()
    await detail.waitFor()
    expect(await detail.getByRole('textbox', { name: 'Name', exact: true }).getAttribute('readonly')).not.toBeNull()
    for (const name of ['Save changes', 'Archive media', 'Unarchive media', 'Looks right']) expect(await detail.getByRole('button', { name, exact: true }).count(), name).toBe(0)
    expect(updates()).toHaveLength(1)
    expect(canvas.latest().frames.filter(frame => /^(entity|series|library|session)\./.test(frame.method))).toEqual([])
    expect(await frame.evaluate(() => (window as any).cspViolations)).toEqual([])
    await context.close()
  })

  it('shows a viewer the saved name, category and tags in Chinese, with nothing to edit, save or suggest', async () => {
    const { context, page, canvas, child } = await open(`project=${PROJECT}&locale=zh`, { ...ASSET, displayName: '黎明港口', category: '场景', effectiveCategory: '场景', tags: ['港口', '黎明'] })
    await child.locator('.react-flow__node[data-id="cloud-image"]').waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })
    await child.locator('.react-flow__node[data-id="cloud-image"] img').dblclick()
    const preview = child.getByRole('dialog', { name: '媒体预览', exact: true })
    const field = (name: string) => preview.getByRole('textbox', { name, exact: true })
    await expect.poll(() => field('名称').inputValue()).toBe('黎明港口')
    // An unsaved draft disappears with the role, together with everything worked out from it
    await field('名称').fill('未保存的名称')
    canvas.push('runtime.hostChanged', { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    await expect.poll(() => field('名称').inputValue()).toBe('黎明港口')
    expect([await field('类别').inputValue(), await field('标签').inputValue()]).toEqual(['场景', '港口, 黎明'])
    const facetReads = () => canvas.latest().frames.filter(frame => frame.method === 'asset.list' && frame.params.limit === 1).length
    const before = facetReads()
    for (const name of ['名称', '类别', '标签']) {
      expect(await field(name).getAttribute('readonly'), name).not.toBeNull()
      await field(name).focus()
      await page.keyboard.press('Enter')
    }
    expect(await preview.getByRole('button', { name: '保存修改', exact: true }).count()).toBe(0)
    expect(await preview.getByText('用逗号分隔', { exact: false }).count()).toBe(0)
    expect(facetReads()).toBe(before)
    expect(canvas.latest().frames.filter(frame => frame.method === 'asset.update')).toEqual([])
    // A viewer has nothing unsaved, so the backdrop closes the preview
    mkdirSync(join(tmpdir(), 'vis-asset-metadata'), { recursive: true })
    await page.screenshot({ path: join(tmpdir(), 'vis-asset-metadata/04-readonly-viewer.png'), animations: 'disabled' })
    await preview.locator('.vis-preview-stage').click({ position: { x: 20, y: 20 } })
    await expect.poll(() => preview.count()).toBe(0)
    await context.close()
  })

  it('edits tags in canvas preview for an editor and turns read-only on viewer downgrade', async () => {
    const { context, page, frame, canvas, child } = await open()
    await child.getByText('Cloud still', { exact: true }).first().waitFor()
    await expect.poll(async () => (await ofType(page, 'connection')).at(-1)).toEqual({ v: 1, type: 'connection', state: 'live' })

    // Open Lightbox on the cloud image and expand Details.
    await child.locator('.react-flow__node[data-id="cloud-image"] img').dblclick()
    const preview = child.getByRole('dialog', { name: 'Media preview', exact: true })
    await preview.waitFor()
    expect(await preview.getByRole('button', { name: 'Details', exact: true }).getAttribute('aria-pressed')).toBe('true')
    const tags = preview.getByRole('textbox', { name: 'Tags', exact: true })
    await expect.poll(() => tags.isEnabled(), { timeout: 10_000 }).toBe(true)

    // Editor adds tags directly from preview via Enter.
    await tags.fill('harbor, dawn')
    await tags.press('Enter')
    const updates = () => canvas.latest().frames.filter(f => f.method === 'asset.update')
    await expect.poll(() => updates().length).toBe(1)
    expect(updates()[0].params).toEqual({ assetId: 'asset_still', expectedRevision: 1, tags: ['harbor', 'dawn'] })

    // Role downgrades live to viewer: tags stay visible read-only, Save/hint vanish, Enter sends no write.
    canvas.push('runtime.hostChanged', { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    await expect.poll(() => tags.getAttribute('readonly')).not.toBeNull()
    expect(await tags.inputValue()).toBe('harbor, dawn')
    expect(await preview.getByRole('button', { name: 'Save changes', exact: true }).count()).toBe(0)
    await tags.focus()
    await page.keyboard.press('Enter')
    expect(updates()).toHaveLength(1)
    expect(await frame.evaluate(() => (window as any).cspViolations)).toEqual([])
    await context.close()
  })

  it('opens a review deep link from the fragment and reports the author’s own navigation back', async () => {
    const { context, page, canvas, child } = await open(`project=${PROJECT}&locale=en&review=1`)
    await child.getByText('Cloud cut', { exact: true }).first().waitFor()
    const { thread } = canvas.collab.handle('review.request', { requestId: 'r2', nodeId: 'cloud-image', reviewerIds: ['alice'], message: 'Is this still right?' }, 'bob') as any
    canvas.push('comment.changed', { spaceId: PROJECT, threadId: thread.threadId, thread })
    const panel = child.getByRole('complementary', { name: 'Comments' })
    await panel.getByText('Is this still right?', { exact: true }).waitFor()
    // Closing the panel is the author's own choice; the parent learns the new target once.
    await panel.getByRole('button', { name: /^Close/ }).first().click()
    await expect.poll(() => ofType(page, 'target')).toEqual([{ v: 1, type: 'target', threadId: null, review: false }])
    expect(problems).toEqual([])
    await context.close()
  })
})
