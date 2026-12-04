import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { PROTOCOL_VERSION, transferChecklistFixture, transferDialogFixtures, type CanvasOp, type NodeView } from '../../../packages/protocol/src/index'
import { formatter } from '../../../packages/ui-kit/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { cloudServer } from '../../../services/studiod/src/testing/cloud-server'
import { transferCopy } from '../src/client/transfer-messages'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// W4 §6.3: the Desktop app mounts the transfer and download dialogs for a signed-in account. Real App, studiod and the
// loopback cloud fixture; the page's own socket to studiod is passed through, except the transfer methods and the
// team list, which are answered from the typed transfer fixtures, and the cloud canvas socket, answered in the page.

const root = fileURLToPath(new URL('../../../', import.meta.url))
const chrome = chromePath()
const ready = existsSync(chrome) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const { trashAllowed, downloadReady } = transferDialogFixtures
// The project the fixtures transferred into; the fixture cloud lists its one project under this id.
const HEX = trashAllowed.op.projectId
const c = transferCopy('en')
const f = formatter('en')
const TEAMS = [
  { id: 'team', name: 'Studio', role: 'editor', writable: true, storage: { usedBytes: 1024 ** 3, reservedBytes: 1024 ** 3, limitBytes: 10 * 1024 ** 3 } },
  // A team with no projects yet still takes one.
  { id: 'team-new', name: 'New team', role: 'owner', writable: true, storage: { usedBytes: null, reservedBytes: null, limitBytes: null } },
  { id: 'team-gallery', name: 'Gallery', role: 'viewer', writable: false },
]
const EDITOR = { collaboration: true, role: 'editor', write: true, exportReady: true, assetUpload: true }

let dir: string
let browser: Browser
let cloud: Awaited<ReturnType<typeof cloudServer>>
const daemons: Studiod[] = []
const hosts: WebHost[] = []
const links: StudiodLink[] = []
const problems: string[] = []

async function start() {
  const dataDir = mkdtempSync(join(dir, 'data-'))
  vi.stubEnv('VIS_PROJECTS_DIR', mkdtempSync(join(dir, 'projects-')))
  let daemon: Studiod
  try {
    daemon = await startStudiod({ dataDir, studiodVersion: 'e2e', runtimes: {}, providers: [], defaults: {}, secretStore: createMemorySecretStore(), cloudApiBase: cloud.base, cloudSecretStore: createMemorySecretStore() })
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
  return { host, spaceId, cloudNodes: nodes.map(node => ({ ...node, nodeId: `cloud-${node.kind}`, title: node.title?.replace('Local', 'Cloud') })) }
}

type Frame = { id?: number | string; method?: string; params?: any; result?: any }
/**
 * The page's socket to studiod, passed through both ways. The transfer methods are answered from the fixtures, the
 * team list gains its teams, and the fixture cloud's project is listed and opened under the transferred project's id.
 */
async function routeLocal(page: Page, answers: Record<string, (params: any) => unknown>, options: { holdTeams?: boolean } = {}) {
  const sent: Frame[] = []
  // A held team list arrives only once released, like a slow cloud.
  let release = () => {}
  const held = options.holdTeams ? new Promise<void>(resolve => { release = resolve }) : Promise.resolve()
  let teamsDelivered = false
  await page.routeWebSocket(/\/ws\?t=/, ws => {
    const server = ws.connectToServer()
    const rewrite = new Map<number | string, (result: any) => unknown>()
    ws.onMessage(message => {
      const request = JSON.parse(String(message)) as Frame
      sent.push(request)
      const answer = request.method ? answers[request.method] : undefined
      if (answer) return ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer(request.params) }))
      if (request.method === 'cloud.listProjects') {
        rewrite.set(request.id!, result => ({ projects: result.projects.map((project: object) => ({ ...project, id: HEX })), ...(request.params?.includeTeams ? { teams: TEAMS } : {}) }))
      }
      if (request.method === 'cloud.canvasTicket' && request.params?.projectId === HEX) return server.send(JSON.stringify({ ...request, params: { projectId: 'project' } }))
      server.send(message)
    })
    server.onMessage(message => {
      const reply = JSON.parse(String(message)) as Frame
      const change = reply.id !== undefined && reply.result ? rewrite.get(reply.id) : undefined
      if (!change) return ws.send(message)
      rewrite.delete(reply.id!)
      const result = change(reply.result) as { teams?: unknown }
      if (!result.teams) return ws.send(JSON.stringify({ ...reply, result }))
      void held.then(() => {
        ws.send(JSON.stringify({ ...reply, result }))
        teamsDelivered = true
      })
    })
  })
  return { sent, releaseTeams: () => release(), teamsDelivered: () => teamsDelivered }
}

async function routeCloudCanvas(page: Page, cloudNodes: NodeView[]) {
  const sockets: { frames: Frame[]; closed: boolean; route: WebSocketRoute }[] = []
  await page.route(/\/v1\/canvas\/projects\/[^/]+\/(assets|previews)\//, route => route.fulfill({ status: 200, contentType: 'image/png', body: PNG }))
  await page.routeWebSocket(/\/v1\/canvas\/ws$/, route => {
    const socket = { frames: [] as Frame[], closed: false, route }
    sockets.push(socket)
    route.onClose(() => { socket.closed = true })
    route.onMessage(message => {
      const request = JSON.parse(String(message))
      socket.frames.push(request)
      const reply = (result: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
      if (request.method === 'runtime.hello') return reply({ protocolVersion: PROTOCOL_VERSION, studiodVersion: 'mock-cloud', runtimeEpoch: 'epoch', capabilities: EDITOR, people: { alice: { name: 'Alice' } }, userId: 'alice', host: { projectId: HEX, connectionId: 'c1', mediaKey: 'media_key_1' } })
      if (request.method === 'events.subscribe') return reply({ reset: true, seq: 1, snapshot: { nodes: cloudNodes, sessions: [], activeJobs: [], workItems: [] } })
      if (request.method === 'comment.list') return reply({ threads: [] })
      if (request.method === 'presence.update' || request.method === 'slot.history') return reply(request.method === 'slot.history' ? { versions: [], hasMore: false } : {})
      return route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Refused', data: { code: 'forbidden', reason: 'cloud.method_unknown' } } }))
    })
  })
  const latest = () => sockets.at(-1)!
  return { sockets, latest, push: (method: string, params: unknown) => latest().route.send(JSON.stringify({ jsonrpc: '2.0', method, params })) }
}

const switcher = (page: Page) => page.getByRole('button', { name: 'Switch project', exact: true })
const menu = (page: Page) => page.getByRole('menu', { name: 'Project', exact: true })
const transferButton = (page: Page) => page.locator('.app-header').getByRole('button', { name: 'Transfer “Local film” to a cloud team', exact: true })
const downloadButton = (page: Page) => page.locator('.app-header').getByRole('button', { name: 'Download the cloud project “Film” as a local project', exact: true })

describe.skipIf(!ready)('W4 Desktop: cloud transfer and download dialogs in the app', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-desktop-cloud-e2e-'))
    cloud = await cloudServer()
    browser = await chromium.launch({ executablePath: chrome, headless: true })
  })
  afterEach(() => {
    const seen = [...problems]
    problems.length = 0
    expect(seen).toEqual([])
  })
  afterAll(async () => {
    await browser?.close()
    for (const link of links) link.close()
    for (const host of hosts) await host.close()
    for (const daemon of daemons) await daemon.stop('user_quit')
    await cloud?.close()
    removeTempDir(dir)
  })

  it('offers both only to a signed-in account, lists every writable team and wires the dialogs into the app', async () => {
    cloud.pollResult('authorization_pending')
    const { host, spaceId, cloudNodes } = await start()
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => problems.push(`pageerror: ${error.message}`))
    // The fixtures share one action id; the download's status takes over once that dialog is open.
    let openedDownload = false
    const local = await routeLocal(page, {
      'cloud.transferPreview': () => transferChecklistFixture,
      'cloud.transferStart': () => ({ id: trashAllowed.id, op: trashAllowed.op }),
      'cloud.transferStatus': params => params.id === trashAllowed.id && openedDownload ? downloadReady : trashAllowed,
      'cloud.transferTrashSource': () => ({ ok: true }),
      'cloud.downloadStart': () => ({ id: downloadReady.id, op: downloadReady.op }),
      // The imported copy opens as a local project: here, the one this test already has.
      'cloud.downloadImport': () => ({ spaceId }),
    })
    const canvas = await routeCloudCanvas(page, cloudNodes)
    await page.goto(host.url)
    await page.getByText('Local opening', { exact: true }).waitFor()
    // Signed out: neither entry exists.
    expect(await transferButton(page).count()).toBe(0)

    await switcher(page).click()
    await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
    await menu(page).getByRole('group', { name: 'Verification code: ABCD', exact: true }).waitFor()
    cloud.advance()
    cloud.approve()
    await menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).waitFor()
    await page.keyboard.press('Escape')

    // The dialog mounts once the teams are known: every writable team, the empty one included, and none other.
    await transferButton(page).click()
    const dialog = page.getByRole('dialog', { name: c.uploadTitle('Local film'), exact: true })
    await dialog.waitFor()
    const team = dialog.getByRole('combobox', { name: c.team, exact: true })
    expect(await team.locator('option').allTextContents()).toEqual(['Studio', 'New team'])
    expect(local.sent.find(frame => frame.method === 'cloud.listProjects' && frame.params?.includeTeams)?.params).toEqual({ includeTeams: true })
    // Reserved space counts as used; a team without both figures shows none.
    await dialog.getByText(c.teamStorage(f.bytes(2 * 1024 ** 3), f.bytes(10 * 1024 ** 3)), { exact: true }).waitFor()

    // Transfer, move the source to Recently deleted (the app rereads its projects), then open the cloud copy.
    await dialog.getByRole('button', { name: c.start, exact: true }).click()
    await dialog.getByText(c.succeeded, { exact: true }).waitFor()
    const trash = dialog.getByRole('region', { name: c.trashTitle, exact: true })
    await trash.getByRole('button', { name: c.trashOffer, exact: true }).click()
    const lists = local.sent.filter(frame => frame.method === 'space.list').length
    await trash.getByRole('group', { name: c.trashConfirmButton, exact: true }).getByRole('button', { name: c.trashConfirmButton, exact: true }).click()
    await trash.getByText(c.trashed, { exact: true }).waitFor()
    await expect.poll(() => local.sent.filter(frame => frame.method === 'space.list').length).toBeGreaterThan(lists)
    await dialog.getByRole('button', { name: c.openCloud, exact: true }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    expect(local.sent.find(frame => frame.method === 'cloud.canvasTicket')?.params).toEqual({ projectId: HEX })
    expect(await transferButton(page).count()).toBe(0)

    // Download follows the role: an editor may, a viewer may not, live.
    await downloadButton(page).waitFor()
    canvas.push('runtime.hostChanged', { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    await expect.poll(() => downloadButton(page).count()).toBe(0)
    canvas.push('runtime.hostChanged', { capabilities: { role: 'editor', write: true, exportReady: true, assetUpload: true } })
    await downloadButton(page).click()
    const download = page.getByRole('dialog', { name: c.downloadTitle('Film'), exact: true })
    await download.waitFor()
    // An open dialog goes with the permission too, and comes back with it.
    canvas.push('runtime.hostChanged', { capabilities: { role: 'viewer', write: false, exportReady: false, assetUpload: false } })
    await expect.poll(() => download.count()).toBe(0)
    canvas.push('runtime.hostChanged', { capabilities: { role: 'editor', write: true, exportReady: true, assetUpload: true } })
    await downloadButton(page).click()
    await download.waitFor()
    openedDownload = true
    await download.getByRole('button', { name: c.download, exact: true }).click()
    await download.getByText(c.ready, { exact: true }).waitFor()
    await download.getByRole('button', { name: c.importLocal, exact: true }).click()
    await download.getByRole('button', { name: c.openLocal, exact: true }).click()
    // Opening the imported project leaves the cloud project for the local one.
    await page.getByText('Local opening', { exact: true }).waitFor()
    await expect.poll(() => canvas.latest().closed).toBe(true)
    expect(await download.count()).toBe(0)
    expect(local.sent.filter(frame => frame.method === 'cloud.downloadStart').map(frame => frame.params)).toEqual([{ projectId: HEX, includeHistory: true, clientActionId: expect.any(String) }])
    await page.close()
  })

  it('opens no transfer dialog for a project the author left while its teams were loading', async () => {
    cloud.pollResult('authorization_pending')
    const { host, cloudNodes } = await start()
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => problems.push(`pageerror: ${error.message}`))
    const local = await routeLocal(page, {}, { holdTeams: true })
    await routeCloudCanvas(page, cloudNodes)
    await page.goto(host.url)
    await page.getByText('Local opening', { exact: true }).waitFor()
    await switcher(page).click()
    await menu(page).getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
    await menu(page).getByRole('group', { name: 'Verification code: ABCD', exact: true }).waitFor()
    cloud.advance()
    cloud.approve()
    const film = menu(page).getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true })
    await film.waitFor()
    await page.keyboard.press('Escape')

    // The author asks to transfer, then opens the cloud project before the teams arrive.
    await transferButton(page).click()
    await expect.poll(() => local.sent.some(frame => frame.method === 'cloud.listProjects' && frame.params?.includeTeams)).toBe(true)
    await switcher(page).click()
    await film.click()
    await page.getByText('Cloud opening', { exact: true }).waitFor()
    local.releaseTeams()
    await expect.poll(() => local.teamsDelivered()).toBe(true)
    // Two frames for the late reply to land; the dialog for the project no longer on screen never opens.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await page.getByRole('dialog', { name: c.uploadTitle('Local film'), exact: true }).count()).toBe(0)
    await page.close()
  })
})
