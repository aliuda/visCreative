import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { isCollaborationMethod, PROTOCOL_VERSION, type CanvasOp, type NodeView } from '../../../packages/protocol/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { cloudServer } from '../../../services/studiod/src/testing/cloud-server'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { createMockCollaborationHost } from './mock-collaboration-host'
import { chromePath, removeTempDir } from './platform'

// RFC 0055 + RFC 0053 composed in the real App: the cloud account and Team inbox ride on the local studiod connection,
// and opening a cloud project connects a separate canvas socket that spends its one-time ticket in runtime.hello.
// The cloud HTTP side is the loopback fixture studiod already uses; the canvas socket is answered in the page by a
// mock collaboration host, so no real service is involved.

const root = fileURLToPath(new URL('../../../', import.meta.url))
const Database = createRequire(new URL('../../../packages/storage/package.json', import.meta.url))('better-sqlite3')
const chrome = chromePath()
const ready = existsSync(chrome) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const people = { alice: { name: 'Alice' }, bob: { name: 'Bob' } }
const MEDIA_KEY = 'media_key_1'

let dir: string
let browser: Browser
let cloud: Awaited<ReturnType<typeof cloudServer>>
const daemons: Studiod[] = []
const hosts: WebHost[] = []
const links: StudiodLink[] = []
const pageErrors: string[] = []

async function start(configured: boolean) {
  const dataDir = mkdtempSync(join(dir, 'data-'))
  vi.stubEnv('VIS_PROJECTS_DIR', mkdtempSync(join(dir, 'projects-')))
  let daemon: Studiod
  try {
    daemon = await startStudiod({
      dataDir, studiodVersion: 'e2e', runtimes: {}, providers: [], defaults: {}, secretStore: createMemorySecretStore(),
      ...(configured ? { cloudApiBase: cloud.base } : {}), cloudSecretStore: createMemorySecretStore(),
    })
  } finally { vi.unstubAllEnvs() }
  daemons.push(daemon)
  const spaceId = daemon.spaces.create('Local film').spaceId
  const admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
  links.push(admin)
  await admin.call('events.subscribe', { spaceId })
  const file = join(dataDir, 'still.png')
  writeFileSync(file, PNG)
  const image = (await admin.call('asset.import', { requestId: crypto.randomUUID(), path: file })).assetVersionId as string
  const ops: CanvasOp[] = [
    { op: 'node.create', tempId: 'a', kind: 'text', title: 'Local opening', x: 100, y: 160, w: 260, h: 160, content: { text: 'Dawn over the harbor' } },
    { op: 'node.create', tempId: 'b', kind: 'image', title: 'Local still', x: 500, y: 160, w: 240, h: 240, content: { assetVersionId: image } },
  ]
  await admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
  const nodes = (await admin.call('canvas.get')).nodes as NodeView[]
  const host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
  hosts.push(host)
  // The cloud project's canvas mirrors the local nodes under different ids and titles.
  const cloudNodes = nodes.map(node => ({ ...node, nodeId: `cloud-${node.kind}`, title: node.title?.replace('Local', 'Cloud') }))
  return { host, spaceId, cloudNodes, image, nodes, admin, dataDir }
}

async function openPage(url: string): Promise<Page> {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(url)
  return page
}

/** The cloud canvas socket, answered in the page. Records every connection, frame and close. */
async function routeCloudCanvas(page: Page, cloudNodes: NodeView[]) {
  const collab = createMockCollaborationHost()
  const sockets: { url: string; frames: any[]; closed: boolean; route: WebSocketRoute }[] = []
  const mediaRequests: string[] = []
  await page.route(/\/v1\/canvas\/projects\/project\/assets\//, route => {
    mediaRequests.push(route.request().url())
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
  })
  await page.routeWebSocket(/\/v1\/canvas\/ws$/, route => {
    const socket = { url: route.url(), frames: [] as any[], closed: false, route }
    sockets.push(socket)
    route.onClose(() => { socket.closed = true })
    route.onMessage(message => {
      const request = JSON.parse(String(message))
      socket.frames.push(request)
      const reply = (result: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      const refuse = (data: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Refused', data } }))
      if (socket.frames.length === 1 && request.method !== 'runtime.hello') return route.close({ code: 1008, reason: 'cloud.hello_required' })
      if (request.method === 'runtime.hello') {
        return reply({ protocolVersion: PROTOCOL_VERSION, studiodVersion: 'mock-cloud', runtimeEpoch: 'epoch', capabilities: { collaboration: true }, people, userId: 'alice', host: { projectId: 'project', connectionId: `c${sockets.length}`, mediaKey: MEDIA_KEY } })
      }
      if (request.method === 'events.subscribe') return reply({ reset: true, seq: 1, snapshot: { nodes: cloudNodes, sessions: [], activeJobs: [], workItems: [] } })
      if (request.method === 'slot.history') return reply({ versions: [], hasMore: false })
      if (request.method === 'canvas.undo' || request.method === 'canvas.redo') return reply({ nothing: true })
      if (isCollaborationMethod(request.method)) {
        try { return reply(collab.handle(request.method, request.params, 'alice')) }
        catch (error: any) { return refuse(error.data) }
      }
      return refuse({ code: 'forbidden', reason: 'cloud.method_unknown' })
    })
  })
  const latest = () => sockets.at(-1)!
  const push = (method: string, params: unknown) => latest().route.send(JSON.stringify({ jsonrpc: '2.0', method, params }))
  return { collab, sockets, latest, push, mediaRequests }
}

const switcher = (page: Page) => page.getByRole('button', { name: 'Switch project', exact: true })
const menu = (page: Page) => page.getByRole('menu', { name: 'Project', exact: true })
const teamButton = (page: Page) => page.getByRole('button', { name: /^Team inbox, / })
const teamPanel = (page: Page) => page.getByRole('region', { name: 'Team inbox', exact: true })
/** The header connection dot follows the cloud project while one is open. */
const cloudStatus = (page: Page, name: string) => page.locator('.app-header').getByRole('status', { name, exact: true })
const workInbox = (page: Page) => page.getByRole('button', { name: /^Work inbox, / })
const collaborationChrome = (page: Page) => page.locator('[class*="vis-collab"], .vis-comments-panel')

describe.skipIf(!ready)('cloud account, Team inbox and cloud canvas in the app (RFC 0055, RFC 0053)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-cloud-collab-e2e-'))
    cloud = await cloudServer()
    browser = await chromium.launch({ executablePath: chrome, headless: true })
  })
  afterEach(() => {
    expect(pageErrors).toEqual([])
    pageErrors.length = 0
  })
  afterAll(async () => {
    await browser?.close()
    for (const link of links) link.close()
    for (const host of hosts) await host.close()
    for (const daemon of daemons) await daemon.stop('user_quit')
    await cloud?.close()
    removeTempDir(dir)
  })

  it('renders no cloud or collaboration chrome and sends no cloud traffic when unconfigured', async () => {
    const before = cloud.requests.length
    const { host, cloudNodes } = await start(false)
    const page = await openPage(host.url)
    const canvas = await routeCloudCanvas(page, cloudNodes)
    await page.getByText('Local opening', { exact: true }).waitFor()
    await workInbox(page).waitFor()
    await switcher(page).click()
    await menu(page).getByRole('menuitem', { name: 'Local film', exact: true }).waitFor()
    expect(await page.getByRole('region', { name: 'Cloud account' }).count()).toBe(0)
    expect(await page.getByRole('region', { name: 'Cloud projects' }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Sign in to cloud' }).count()).toBe(0)
    await page.keyboard.press('Escape')
    expect(await teamButton(page).count()).toBe(0)
    expect(await teamPanel(page).count()).toBe(0)
    expect(await collaborationChrome(page).count()).toBe(0)
    expect(await page.getByRole('toolbar', { name: 'Collaborators' }).count()).toBe(0)
    expect(canvas.sockets).toEqual([])
    expect(cloud.requests.length).toBe(before)
    await page.close()
  })

  it('signs in, keeps Team and Work inboxes apart, collaborates on a cloud project and returns to local work cleanly', async () => {
    cloud.pollResult('authorization_pending')
    cloud.resetInbox()
    const { host, cloudNodes, image } = await start(true)
    const page = await openPage(host.url)
    const canvas = await routeCloudCanvas(page, cloudNodes)
    await page.getByText('Local opening', { exact: true }).waitFor()
    const localImage = page.locator('.react-flow__node img').first()
    await expect.poll(() => localImage.getAttribute('src')).toContain(`/assets/`)
    const workLabel = await workInbox(page).getAttribute('aria-label')
    expect(await teamButton(page).count()).toBe(0)

    // Sign in from the project switcher; it stays open through the device flow.
    await switcher(page).click()
    await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
    await menu(page).getByRole('group', { name: 'Verification code: ABCD', exact: true }).waitFor()
    cloud.advance()
    cloud.approve()
    const cloudProject = menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true })
    await cloudProject.waitFor()

    // A separate Team entry with its own unread count; the Work inbox is untouched.
    await teamButton(page).waitFor()
    expect(await teamButton(page).getAttribute('aria-label')).toBe('Team inbox, 2 unread')
    expect(await workInbox(page).getAttribute('aria-label')).toBe(workLabel)

    // Open the cloud project: its own socket, the ticket only inside runtime.hello.
    await cloudProject.click()
    await expect.poll(() => menu(page).count()).toBe(0)
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    expect(await page.getByText('Local opening', { exact: true }).count()).toBe(0)
    expect(canvas.sockets).toHaveLength(1)
    const first = canvas.latest()
    expect(first.url).toBe(`${cloud.base.replace('http:', 'ws:')}/v1/canvas/ws`)
    expect(first.url).not.toContain(cloud.ticket)
    expect(first.url).not.toContain(cloud.token)
    expect(first.frames[0]).toMatchObject({ method: 'runtime.hello', params: { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: cloud.ticket } } })
    expect(JSON.stringify(first.frames)).not.toContain(cloud.token)
    expect(first.frames.filter(frame => frame.method === 'runtime.hello')).toHaveLength(1)
    expect(await switcher(page).textContent()).toContain('Cloud Film')
    await cloudStatus(page, 'Connected to the cloud project').waitFor()

    // Cloud media comes from the cloud host with the connection's media key, never with the local token.
    await expect.poll(() => canvas.mediaRequests.length).toBeGreaterThan(0)
    expect(canvas.mediaRequests[0]).toBe(`${cloud.base}/v1/canvas/projects/project/assets/${encodeURIComponent(image)}/media?k=${MEDIA_KEY}`)

    // Presence from the handshake.
    const strip = page.getByRole('toolbar', { name: 'Collaborators' })
    await strip.getByRole('img', { name: 'You (Alice)' }).waitFor()
    await expect.poll(() => first.frames.some(frame => frame.method === 'comment.list')).toBe(true)
    canvas.push('presence.changed', { spaceId: 'project', userId: 'bob', state: { cursor: { x: 420, y: 420 }, selection: ['cloud-text'], viewport: { x: 300, y: 240, zoom: 1 } } })
    await strip.getByRole('button', { name: "Jump to Bob's view" }).waitFor()
    await page.locator('.vis-collab-cursor').filter({ hasText: 'Bob' }).waitFor()

    // A pin, the comments panel and a review answered in it.
    const { thread: note } = canvas.collab.handle('comment.create', { requestId: crypto.randomUUID(), anchor: { kind: 'node', nodeId: 'cloud-text' }, body: 'Hold this shot longer' }, 'bob') as any
    canvas.push('comment.changed', { spaceId: 'project', threadId: note.threadId, thread: note })
    const pin = page.getByRole('button', { name: 'Comment thread by Bob (1)' })
    await pin.click()
    const panel = page.getByRole('complementary', { name: 'Comments' })
    await panel.getByText('Hold this shot longer', { exact: true }).waitFor()
    const { thread: review } = canvas.collab.handle('review.request', { requestId: crypto.randomUUID(), nodeId: 'cloud-image', reviewerIds: ['alice'], message: 'Is this still right?' }, 'bob') as any
    canvas.push('comment.changed', { spaceId: 'project', threadId: review.threadId, thread: review })
    await page.getByRole('button', { name: 'Review request by Bob: Open' }).waitFor()
    await panel.getByRole('button', { name: 'Needs my review' }).click()
    const card = panel.getByRole('article', { name: 'Comments on Cloud still' })
    await card.getByText('Is this still right?', { exact: true }).waitFor()
    await card.getByRole('button', { name: 'Approve', exact: true }).click()
    await page.getByRole('button', { name: 'Review request by Bob: Complete' }).waitFor()
    expect(first.frames.find(frame => frame.method === 'review.answer')!.params).toMatchObject({ threadId: review.threadId, answer: 'approved' })

    // A partial host update adds a person without resetting threads, presence or who we are.
    canvas.push('runtime.hostChanged', { people: { ...people, carol: { name: 'Carol' } } })
    canvas.push('presence.changed', { spaceId: 'project', userId: 'carol', state: { viewport: { x: 0, y: 0, zoom: 1 } } })
    await strip.getByRole('button', { name: "Jump to Carol's view" }).waitFor()
    await strip.getByRole('img', { name: 'You (Alice)' }).waitFor()
    await strip.getByRole('button', { name: "Jump to Bob's view" }).waitFor()
    await page.getByRole('button', { name: 'Review request by Bob: Complete' }).waitFor()

    // The Team inbox stays its own panel while a cloud project is open.
    await teamButton(page).click()
    await teamPanel(page).getByRole('article', { name: 'Review the cut', exact: true }).waitFor()
    await teamPanel(page).getByRole('button', { name: 'Close team inbox', exact: true }).click()
    await expect.poll(() => teamPanel(page).count()).toBe(0)

    // Back to a local project: the cloud socket closes and every collaboration trace goes with it.
    await switcher(page).click()
    await menu(page).getByRole('menuitem', { name: 'Local film', exact: true }).click()
    await page.getByText('Local opening', { exact: true }).waitFor()
    await expect.poll(() => first.closed).toBe(true)
    await expect.poll(() => collaborationChrome(page).count()).toBe(0)
    expect(await strip.count()).toBe(0)
    expect(await page.getByRole('complementary', { name: 'Comments' }).count()).toBe(0)
    expect(await page.getByText('Cloud opening', { exact: true }).count()).toBe(0)
    expect(await switcher(page).textContent()).toContain('Local film')
    await expect.poll(() => localImage.getAttribute('src')).toContain('/assets/')
    expect(await localImage.getAttribute('src')).not.toContain(MEDIA_KEY)
    await teamButton(page).waitFor()

    // Open it again with a fresh ticket, then sign out while it is open.
    await switcher(page).click()
    await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    await strip.getByRole('img', { name: 'You (Alice)' }).waitFor()
    expect(canvas.sockets).toHaveLength(2)
    const second = canvas.latest()
    expect(second.frames[0]).toMatchObject({ method: 'runtime.hello', params: { credential: { kind: 'ui', token: cloud.ticket } } })
    await switcher(page).click()
    await page.getByRole('region', { name: 'Cloud account' }).getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect.poll(() => second.closed).toBe(true)
    await page.getByText('Local opening', { exact: true }).waitFor()
    await page.getByText('Signed out of the cloud. The cloud project "Film" was closed; your local projects are unaffected.', { exact: true }).waitFor()
    expect(await page.getByRole('alert').filter({ hasText: 'This device was signed out of your cloud account' }).count()).toBe(0)
    await expect.poll(() => teamButton(page).count()).toBe(0)
    await expect.poll(() => collaborationChrome(page).count()).toBe(0)
    expect(await page.getByText('Cloud opening', { exact: true }).count()).toBe(0)
    expect(canvas.sockets).toHaveLength(2)
    await page.close()
  })

  it('stops on access ended and only reconnects on request with a new ticket', async () => {
    cloud.pollResult('approved')
    const { host, cloudNodes } = await start(true)
    const page = await openPage(host.url)
    const canvas = await routeCloudCanvas(page, cloudNodes)
    await page.getByText('Local opening', { exact: true }).waitFor()
    await switcher(page).click()
    await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
    await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
    await page.getByText('Cloud opening', { exact: true }).waitFor()

    // A dropped socket is not reopened with the spent ticket; the author can ask for a new one.
    canvas.latest().route.close({ code: 1011, reason: '' })
    const alert = page.getByRole('alert').filter({ hasText: 'The connection to this cloud project was lost' })
    await alert.waitFor()
    await cloudStatus(page, 'The connection to this cloud project was lost').waitFor()
    expect(await page.getByText('Cloud opening', { exact: true }).count()).toBe(1)
    expect(await page.locator('.app-cloud-snapshot[inert]').count()).toBe(1)
    await page.waitForTimeout(1200)
    expect(canvas.sockets).toHaveLength(1)
    const tickets = () => cloud.requests.filter(request => request.path === '/v1/canvas/tickets').length
    const before = tickets()
    await alert.getByRole('button', { name: 'Reconnect', exact: true }).click()
    await alert.waitFor({ state: 'detached' })
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    expect(canvas.sockets).toHaveLength(2)
    expect(tickets()).toBe(before + 1)

    // Access ended: no reconnect offered, only the way back.
    canvas.latest().route.close({ code: 4003, reason: 'cloud.access_ended' })
    const ended = page.getByRole('alert').filter({ hasText: 'You no longer have access to this cloud project' })
    await ended.waitFor()
    expect(await ended.getByRole('button', { name: 'Reconnect' }).count()).toBe(0)
    expect(await collaborationChrome(page).count()).toBe(0)
    // Lost access hides the project's content, and the header never shows the local connection's green dot.
    expect(await page.getByText('Cloud opening', { exact: true }).count()).toBe(0)
    await cloudStatus(page, 'You no longer have access to this cloud project').waitFor()
    await ended.getByRole('button', { name: 'Back to local project', exact: true }).click()
    await page.getByText('Local opening', { exact: true }).waitFor()
    expect(canvas.sockets).toHaveLength(2)
    await page.getByRole('region', { name: 'Cloud account' }).count()
    await switcher(page).click()
    await page.getByRole('region', { name: 'Cloud account' }).getByRole('button', { name: 'Sign out', exact: true }).click()
    await expect.poll(() => teamButton(page).count()).toBe(0)
    await page.close()
  })

  it('keeps the ended card until the author leaves it when the account is lost in the background (W3-QA-01)', async () => {
    cloud.pollResult('approved')
    cloud.resetInbox()
    const { host, cloudNodes } = await start(true)
    const page = await openPage(host.url)
    const canvas = await routeCloudCanvas(page, cloudNodes)
    try {
      await page.getByText('Local opening', { exact: true }).waitFor()
      await switcher(page).click()
      await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
      await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
      await page.getByText('Cloud opening', { exact: true }).waitFor()
      await teamButton(page).waitFor()

      // The device is revoked on the web: the canvas closes 4003 first, then the Team stream gets a 401.
      canvas.latest().route.close({ code: 4003, reason: 'cloud.access_ended' })
      const ended = page.getByRole('alert').filter({ hasText: 'You no longer have access to this cloud project' })
      await ended.waitFor()
      cloud.rejectStream()
      cloud.dropStreams()
      // The account is gone (Team inbox hidden), yet the explanation stays instead of a silent jump to local work.
      await expect.poll(() => teamButton(page).count(), { timeout: 8000 }).toBe(0)
      await page.waitForTimeout(1500)
      await ended.waitFor()
      expect(await page.getByText('Local opening', { exact: true }).count()).toBe(0)
      expect(await ended.getByRole('button', { name: 'Reconnect' }).count()).toBe(0)
      expect(await collaborationChrome(page).count()).toBe(0)
      await ended.getByRole('button', { name: 'Back to local project', exact: true }).click()
      await page.getByText('Local opening', { exact: true }).waitFor()
      expect(canvas.sockets).toHaveLength(1)

      // Signed in again; this time the account goes away while the project is still live.
      cloud.restoreSession()
      await switcher(page).click()
      await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
      await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
      await page.getByText('Cloud opening', { exact: true }).waitFor()
      const live = canvas.latest()
      cloud.rejectStream()
      cloud.dropStreams()
      const signedOut = page.getByRole('alert').filter({ hasText: 'This device was signed out of your cloud account' })
      await signedOut.waitFor({ timeout: 8000 })
      // The socket, collaboration and Team inbox go at once; the content is hidden and the card waits for the author.
      await expect.poll(() => live.closed).toBe(true)
      expect(await teamButton(page).count()).toBe(0)
      expect(await collaborationChrome(page).count()).toBe(0)
      expect(await page.getByText('Cloud opening', { exact: true }).count()).toBe(0)
      await cloudStatus(page, 'This device was signed out of your cloud account').waitFor()
      await page.waitForTimeout(1500)
      await signedOut.waitFor()
      expect(await page.getByText('Local opening', { exact: true }).count()).toBe(0)

      // Sign in again from the card, then reconnect with a new ticket.
      cloud.restoreSession()
      await signedOut.getByRole('button', { name: 'Sign in again', exact: true }).click()
      await signedOut.getByRole('button', { name: 'Reconnect', exact: true }).click({ timeout: 8000 })
      await signedOut.waitFor({ state: 'detached' })
      await page.getByText('Cloud opening', { exact: true }).waitFor()
      expect(canvas.sockets).toHaveLength(3)
      await teamButton(page).waitFor()
      await switcher(page).click()
      await page.getByRole('region', { name: 'Cloud account' }).getByRole('button', { name: 'Sign out', exact: true }).click()
      await expect.poll(() => teamButton(page).count()).toBe(0)
    } finally {
      cloud.restoreSession()
      await page.close()
    }
  })

  it('sends undo only to the open cloud project, nothing once it ended, and leaves it for a same-project jump', async () => {
    cloud.pollResult('approved')
    const { host, cloudNodes, nodes, spaceId, admin, dataDir } = await start(true)
    // A Work inbox question that points at a node in the local project already selected underneath the cloud canvas.
    const item = (await admin.call('work.create', { requestId: crypto.randomUUID(), spaceId, title: 'Grade check' })).item as { workItemId: string }
    const localText = nodes.find(node => node.kind === 'text')!.nodeId
    const db = new Database(join(dataDir, 'spaces', spaceId, 'space.db'), { fileMustExist: true })
    try {
      db.prepare('INSERT INTO work_messages (id, work_item_id, kind, "from", "to", body, refs, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('wmsg_e2e_cloud_locate', item.workItemId, 'question', JSON.stringify({ kind: 'system' }), 'user', 'Warmer or cooler?', JSON.stringify({ nodeIds: [localText] }), Date.now())
    } finally { db.close() }
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => pageErrors.push(error.message))
    const localFrames: string[] = []
    page.on('websocket', socket => {
      if (!/\/v1\/canvas\/ws$/.test(socket.url())) socket.on('framesent', frame => { localFrames.push(String(frame.payload)) })
    })
    const canvas = await routeCloudCanvas(page, cloudNodes)
    await page.goto(host.url)
    await page.getByText('Local opening', { exact: true }).waitFor()
    await switcher(page).click()
    await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
    await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    await page.getByRole('toolbar', { name: 'Collaborators' }).getByRole('img', { name: 'You (Alice)' }).waitFor()

    // Undo while the cloud canvas is live goes to its socket only.
    const undos = () => localFrames.filter(frame => frame.includes('"canvas.undo"') || frame.includes('"canvas.redo"')).length
    const cloudUndos = () => canvas.latest().frames.filter(frame => frame.method === 'canvas.undo').length
    await page.locator('.react-flow__pane').click({ position: { x: 900, y: 700 } })
    await page.keyboard.press('Control+z')
    await expect.poll(cloudUndos).toBe(1)
    expect(canvas.latest().frames.find(frame => frame.method === 'canvas.undo')!.params).toEqual({ requestId: expect.any(String) })
    await page.getByText('Nothing to undo', { exact: true }).waitFor()
    expect(undos()).toBe(0)

    // Once access ended neither project receives an undo.
    canvas.latest().route.close({ code: 4003, reason: 'cloud.access_ended' })
    await page.getByRole('alert').filter({ hasText: 'You no longer have access to this cloud project' }).waitFor()
    const framesBefore = canvas.latest().frames.length
    await page.keyboard.press('Control+z')
    await page.keyboard.press('Control+Shift+z')
    await page.waitForTimeout(500)
    expect(canvas.latest().frames.length).toBe(framesBefore)
    expect(undos()).toBe(0)

    // Reconnect, then jump from the Work inbox to a node of the local project that is already selected.
    await page.getByRole('button', { name: 'Back to local project', exact: true }).click()
    await page.getByText('Local opening', { exact: true }).waitFor()
    await switcher(page).click()
    await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    const open = canvas.latest()
    await workInbox(page).click()
    await page.getByRole('dialog', { name: 'Inbox', exact: true }).getByRole('button', { name: /^Locate related node / }).click()
    await expect.poll(() => open.closed).toBe(true)
    await page.getByText('Local opening', { exact: true }).waitFor()
    expect(await page.getByText('Cloud opening', { exact: true }).count()).toBe(0)
    expect(await switcher(page).textContent()).toContain('Local film')
    await expect.poll(() => collaborationChrome(page).count()).toBe(0)
    await page.close()
  })
})
