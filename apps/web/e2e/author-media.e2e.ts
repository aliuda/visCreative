import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import type { CanvasOp, NodeView } from '../../../packages/protocol/src/index'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const shots = '/tmp/vis-author-media'
const copy = {
  'en-US': { changed: 'Agent changed · 2/2', kept: '1/2', history: 'Version history', setCurrent: 'Set as current', composer: 'Message the Agent', send: 'Send',
    card: 'Approval pending: Delete node', allow: 'Delete node', locate: 'Locate on canvas', untitled: 'Untitled node', expired: (title: string) => `Expired · Delete node · ${title}` },
  'zh-CN': { changed: 'Agent 已更换 · 2/2', kept: '1/2', history: '版本历史', setCurrent: '设为当前', composer: '给 Agent 发消息', send: '发送',
    card: '待审批：删除节点', allow: '删除节点', locate: '在画布中定位', untitled: '未命名节点', expired: (title: string) => `已过期 · 删除节点 · ${title}` },
} as const
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let mine: string
let theirs: string
const errors: string[] = []

const rid = () => crypto.randomUUID()
const apply = (...ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: rid(), ops })
const node = async (nodeId: string): Promise<NodeView | undefined> => (await admin.call('canvas.get', { nodeIds: [nodeId] })).nodes[0]
const main = async (nodeId: string) => (await node(nodeId))!.slots.find(slot => slot.slotKey === 'main')!
const card = (nodeId: string) => page.locator(`.react-flow__node[data-id="${nodeId}"]`)

async function picture(prompt: string, size: { width: number; height: number }) {
  const { jobId } = await admin.call('generation.submit', { requestId: rid(), kind: 'image', prompt, params: size })
  await vi.waitFor(async () => { expect((await admin.call('generation.get', { jobId })).status).toBe('succeeded') }, { timeout: 10_000 })
  return (await admin.call('generation.get', { jobId })).outputs[0]!.assetVersionId
}

beforeAll(async () => {
  expect(existsSync(join(root, 'apps/web/dist/client/index.html'))).toBe(true)
  mkdirSync(shots, { recursive: true })
  dir = mkdtempSync(join(tmpdir(), 'vis-author-media-'))
  vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
  daemon = await startStudiod({ dataDir: dir, studiodVersion: 'author-media-e2e', secretStore: createMemorySecretStore(),
    providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } },
    runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'),
      visMcp: { command: process.execPath, args: [join(root, 'apps/cli/dist/vis.mjs'), 'mcp'] } }) } })
  const spaceId = daemon.spaces.create('Harbour film').spaceId
  admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
  await admin.call('events.subscribe', { spaceId })
  mine = await picture('A harbour at dawn', { width: 768, height: 512 })
  theirs = await picture('A harbour at night', { width: 768, height: 512 })
  host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
  browser = await chromium.launch({ executablePath: chromePath(), headless: true })
})
afterEach(async ({ task }) => {
  if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(shots, 'failure.png'), animations: 'disabled' })
})
afterAll(async () => {
  await browser?.close()
  admin?.close()
  await host?.close()
  await daemon?.stop('user_quit')
  vi.unstubAllEnvs()
  if (dir) removeTempDir(dir)
})

describe.each(['en-US', 'zh-CN'] as const)('author media in %s', locale => {
  const m = copy[locale]
  let nodeId: string
  let narrowId: string
  const shot = (name: string) => page.screenshot({ path: join(shots, `${name}-${locale}.png`), animations: 'disabled' })
  // A reload shows the session list again
  async function openSession() {
    if (await page.getByRole('textbox', { name: m.composer, exact: true }).count()) return
    await page.getByRole('listitem', { name: new RegExp(`^Set partner ${locale}`) }).click()
  }
  async function ask(payload: object, reply: string) {
    await openSession()
    const replies = page.locator('.vis-item.is-assistant').filter({ hasText: reply })
    const before = await replies.count()
    await page.getByRole('textbox', { name: m.composer, exact: true }).fill(`author-media ${JSON.stringify(payload)}`)
    await page.getByRole('button', { name: m.send, exact: true }).click()
    await expect.poll(() => replies.count(), { timeout: 15_000 }).toBe(before + 1)
  }

  beforeAll(async () => {
    const old = (await admin.call('canvas.get', {})).nodes
    if (old.length) await apply(...old.map(entry => ({ op: 'node.delete' as const, nodeId: entry.nodeId })))
    const { idMap } = await apply(
      { op: 'node.create', tempId: 'normal', kind: 'image', title: 'Harbour at dawn', x: 0, y: 0, w: 420, content: { assetVersionId: mine } },
      { op: 'node.create', tempId: 'narrow', kind: 'image', title: 'Harbour at dawn, wide view', x: 520, y: 0, w: 150, content: { assetVersionId: mine } })
    nodeId = idMap.normal!
    narrowId = idMap.narrow!
    const title = `Set partner ${locale}`
    await admin.call('session.create', { requestId: rid(), title, agentKind: 'codex' })
    const context = await browser.newContext({ locale, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page = await context.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await openSession()
    await card(nodeId).waitFor()
  })
  afterAll(() => page.context().close())
  beforeEach(() => { errors.length = 0 })

  it('says on the card that an Agent changed the picture, keeps saying so after a reload, and goes back in two clicks', async () => {
    const label = (id: string) => card(id).getByRole('button', { name: m.changed, exact: true })
    expect(await card(nodeId).locator('.vis-version-count').count()).toBe(0)
    await ask({ nodeId, assetVersionId: theirs }, 'Added a version')
    await label(nodeId).waitFor()
    await ask({ nodeId: narrowId, assetVersionId: theirs }, 'Added a version')
    await label(narrowId).waitFor()
    expect((await main(nodeId)).content).toMatchObject({ assetVersionId: theirs })
    await page.reload()
    await label(nodeId).waitFor()
    await label(narrowId).waitFor()
    // On the narrow card the words are still whole and the label stays within the card
    const fits = await label(narrowId).evaluate(button => {
      const card = button.closest('.react-flow__node')!.getBoundingClientRect(), box = button.getBoundingClientRect()
      const words = button.querySelector('.vis-version-changed')!
      const text = document.createRange()
      text.selectNodeContents(words)
      return text.getBoundingClientRect().width <= words.getBoundingClientRect().width + 0.01 && box.left >= card.left - 1 && box.right <= card.right + 1
    })
    await shot('label')
    expect(fits).toBe(true)

    // One: the label opens the version the author chose. Two: Set as current
    await label(nodeId).click()
    await card(nodeId).locator('.vis-version-actions').getByText('v1 / 2', { exact: true }).waitFor()
    expect(await card(nodeId).locator('.vis-version-media > img').last().getAttribute('src')).toContain(mine)
    await page.locator('.vis-version-strip').waitFor()
    // The card is grey for a moment while the other version decodes
    await expect.poll(() => card(nodeId).locator('.vis-version-media.is-changing').count()).toBe(0)
    await card(nodeId).locator('.vis-version-media > img').last().evaluate(async image => {
      await (image as HTMLImageElement).decode()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await shot('strip')
    await card(nodeId).getByRole('button', { name: m.setCurrent, exact: true }).click()
    await expect.poll(async () => (await main(nodeId)).content).toMatchObject({ assetVersionId: mine })
    await expect.poll(() => label(nodeId).count()).toBe(0)
    expect(await card(nodeId).getByRole('button', { name: m.history, exact: true }).textContent()).toBe(m.kept)
    expect(await label(narrowId).count()).toBe(1)
    expect(errors).toEqual([])
  })

  it('asks before an Agent deletes the picture, finds it on the canvas, and lets an outdated card delete nothing', async () => {
    const approval = page.getByRole('region', { name: m.card, exact: true })
    await ask({ nodeId }, 'Asked before deleting')
    await approval.waitFor()
    expect(await approval.innerText()).toContain('Harbour at dawn')
    expect(await approval.innerText()).not.toContain(nodeId)
    await approval.getByRole('button', { name: m.locate, exact: true }).click()
    await expect.poll(() => page.locator('.react-flow__node.selected').getAttribute('data-id')).toBe(nodeId)
    await shot('delete-card')

    // Renamed while the card waits: the card no longer describes it and withdraws by itself
    await apply({ op: 'node.setMeta', nodeId, title: 'Harbour, final' })
    await page.getByText(m.expired('Harbour at dawn'), { exact: true }).waitFor()
    expect(await approval.count()).toBe(0)

    // A new version generated by the author does not withdraw the card, so allowing it has to check again
    await ask({ nodeId }, 'Asked before deleting')
    await approval.waitFor()
    const { slotId, revision } = await main(nodeId)
    await admin.call('generation.submit', { requestId: rid(), kind: 'image', prompt: 'A harbour in fog', targets: [{ outputIndex: 0, kind: 'slot', slotId }] })
    await expect.poll(async () => (await main(nodeId)).revision, { timeout: 10_000 }).toBe(revision + 1)
    await approval.getByRole('button', { name: m.allow, exact: true }).click()
    await page.getByText(m.expired('Harbour, final'), { exact: true }).waitFor()
    const kept = (await main(nodeId)).content

    await apply({ op: 'node.setMeta', nodeId, title: null })
    await ask({ nodeId }, 'Asked before deleting')
    await approval.waitFor()
    expect(await approval.innerText()).toContain(m.untitled)
    expect(await approval.innerText()).not.toContain(nodeId)
    await approval.getByRole('button', { name: m.allow, exact: true }).click()
    await expect.poll(() => node(nodeId)).toBeUndefined()
    await admin.call('canvas.undo', { requestId: rid() })
    expect((await main(nodeId)).content).toEqual(kept)
    expect(errors).toEqual([])
  })
})
