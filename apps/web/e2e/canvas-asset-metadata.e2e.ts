import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AssetVersionView, LibraryAsset } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = join(tmpdir(), 'vis-asset-metadata')

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let hero: AssetVersionView
let clip: AssetVersionView
const nodes: Record<string, string> = {}
const errors: string[] = []

const preview = () => page.getByRole('dialog', { name: '媒体预览', exact: true })
const inPreview = (name: string) => preview().getByRole('textbox', { name, exact: true })
const save = () => preview().getByRole('button', { name: '保存修改', exact: true })
const library = () => page.getByRole('complementary', { name: '资产库', exact: true })
const detail = () => page.getByRole('region', { name: '素材详情', exact: true })
const inDetail = (name: string) => detail().getByRole('textbox', { name, exact: true })
const read = async (assetId: string): Promise<LibraryAsset> => (await admin.call('asset.list', { assetId })).items[0]
/** Another writer, working from what is saved now */
const write = async (assetId: string, fields: Record<string, unknown>) => admin.call('asset.update', { assetId, expectedRevision: (await read(assetId)).revision, ...fields })
const openPreview = async (nodeId: string) => {
  await page.locator(`.react-flow__node[data-id="${nodeId}"] .vis-version-body`).dblclick()
  await preview().waitFor()
}
const closePreview = async () => {
  await preview().locator('.vis-preview-count').click()
  await page.keyboard.press('Escape')
  await expect.poll(() => preview().count()).toBe(0)
}

describe.skipIf(!ready)('One set of asset labels in the canvas preview and the Library (zh-CN)', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-asset-metadata-'))
    mkdirSync(shots, { recursive: true })
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'asset-metadata-e2e', runtimes: {},
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } }, secretStore: createMemorySecretStore(),
    })
    const { spaceId } = daemon.spaces.create('黎明')
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const make = (name: string, args: string[]) => { const path = join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args, path]); return path }
    const add = (path: string, displayName: string) => admin.call('asset.import', { requestId: displayName, path, displayName }) as Promise<AssetVersionView>
    const still = (name: string, from: string, to: string) => make(name, ['-f', 'lavfi', '-i', `gradients=s=1280x720:c0=${from}:c1=${to}:x0=0:y0=0:x1=0:y1=720:d=1`, '-frames:v', '1'])
    const video = (name: string, source: string) => make(name, ['-f', 'lavfi', '-i', `${source}=size=320x180:rate=15:duration=4`, '-c:v', 'libx264', '-g', '15', '-pix_fmt', 'yuv420p'])
    hero = await add(still('hero.png', '0x27364f', '0xd79a6b'), '屏幕截图 2026-11-05 002704.png')
    const other = await add(still('other.png', '0x1f3d3a', '0x9fc0a8'), '远山')
    clip = await add(video('clip.mp4', 'testsrc2'), '港口片段')
    const recut = await add(video('recut.mp4', 'testsrc'), '港口片段二')
    await write(other.assetId, { tags: ['黎明', '远景', '夜景'] })
    const applied = await admin.call('canvas.apply', { requestId: 'seed', ops: [
      { op: 'node.create', tempId: 'hero', kind: 'image', x: 60, y: 120, w: 320, h: 180, content: { assetVersionId: hero.assetVersionId } },
      { op: 'node.create', tempId: 'again', kind: 'image', x: 440, y: 120, w: 320, h: 180, content: { assetVersionId: hero.assetVersionId } },
      { op: 'node.create', tempId: 'clip', kind: 'video', x: 60, y: 380, w: 320, h: 180, content: { assetVersionId: recut.assetVersionId } },
    ] }) as { idMap: Record<string, string> }
    Object.assign(nodes, applied.idMap)
    await admin.call('canvas.apply', { requestId: 'recut', ops: [{ op: 'slot.setAsset', slotId: applied.idMap['clip:main'] ?? (await admin.call('canvas.get', { nodeIds: [nodes.clip] })).nodes[0].slots[0].slotId, assetVersionId: clip.assetVersionId, expectedRevision: 1 }] })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url)
    await page.locator(`.react-flow__node[data-id="${nodes.hero}"]`).waitFor()
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('opens Details by default and edits the same record from both places', async () => {
    await openPreview(nodes.hero!)
    expect(await preview().getByRole('button', { name: '详情', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => inPreview('名称').inputValue()).toBe('屏幕截图 2026-11-05 002704.png')
    expect(await save().isDisabled()).toBe(true)
    await preview().getByText('画布上有 2 张卡片使用此素材', { exact: false }).waitFor()

    await inPreview('名称').fill('黎明港口')
    await inPreview('类别').fill('场景')
    await inPreview('标签').fill('主角，港口')
    const suggestions = preview().getByRole('group', { name: '项目中已有的标签', exact: true })
    await suggestions.getByRole('button', { name: '添加标签“黎明”', exact: true }).click()
    expect(await inPreview('标签').inputValue()).toBe('主角, 港口, 黎明')
    expect(await preview().getByRole('button', { name: '保存修改', exact: true }).count()).toBe(1)
    await save().click()
    await expect.poll(async () => { const { displayName, category, tags } = await read(hero.assetId); return { displayName, category, tags: tags.toSorted() } })
      .toEqual({ displayName: '黎明港口', category: '场景', tags: ['主角', '港口', '黎明'].toSorted() })
    await expect.poll(() => save().isDisabled()).toBe(true)
    await page.screenshot({ path: join(shots, '01-lightbox-details.png'), animations: 'disabled' })
    const saved = await inPreview('标签').inputValue()
    // Asset edits are not canvas edits: the card keeps its own title and category
    const card = (await admin.call('canvas.get', { nodeIds: [nodes.hero] })).nodes[0]
    expect([card.title ?? null, card.category ?? null]).toEqual([null, null])
    await closePreview()

    await page.getByRole('button', { name: '资产库', exact: true }).click()
    await library().getByRole('button', { name: '黎明港口', exact: true }).click()
    await expect.poll(() => inDetail('名称').inputValue()).toBe('黎明港口')
    expect([await inDetail('类别').inputValue(), await inDetail('标签').inputValue()]).toEqual(['场景', saved])
    await page.screenshot({ path: join(shots, '02-library-detail.png'), animations: 'disabled' })

    await inDetail('名称').fill('黎明港口·定稿')
    await inDetail('类别').fill('')
    await detail().getByRole('button', { name: '保存修改', exact: true }).click()
    await expect.poll(async () => (await read(hero.assetId)).category).toBeNull()
    // The other card of the same asset shows the same thing
    await openPreview(nodes.again!)
    await expect.poll(() => inPreview('名称').inputValue()).toBe('黎明港口·定稿')
    expect([await inPreview('类别').inputValue(), await inPreview('标签').inputValue()]).toEqual(['', saved])
    await closePreview()
    expect(errors).toEqual([])
  }, 60_000)

  it('never overwrites silently in either direction', async () => {
    await write(hero.assetId, { displayName: '黎明港口', category: '场景', tags: ['主角', '港口'] })
    await openPreview(nodes.hero!)
    await expect.poll(() => inPreview('标签').inputValue()).toBe('主角, 港口')
    await inPreview('名称').fill('我的名称')
    await inPreview('标签').fill('主角, 我的标签')
    await write(hero.assetId, { displayName: '对方的名称', tags: ['主角', '港口', '对方的标签'] })
    await preview().getByText('名称现在是“对方的名称”', { exact: true }).waitFor()
    expect(await inPreview('名称').inputValue()).toBe('我的名称')
    expect(await save().isDisabled()).toBe(true)
    await inPreview('名称').press('Enter')
    expect((await read(hero.assetId)).displayName).toBe('对方的名称')
    await page.screenshot({ path: join(shots, '03-conflict-notice.png'), animations: 'disabled' })
    await preview().getByRole('button', { name: '用我的修改覆盖', exact: true }).click()
    // My name wins because I said so; tags from both sides are kept, and the one I removed is gone
    await expect.poll(async () => (await read(hero.assetId)).displayName).toBe('我的名称')
    expect((await read(hero.assetId)).tags.toSorted()).toEqual(['主角', '对方的标签', '我的标签'].toSorted())

    await inPreview('名称').fill('又一个名称')
    await inPreview('类别').fill('人物')
    await write(hero.assetId, { displayName: null })
    await preview().getByText('名称现在是空的', { exact: true }).waitFor()
    await preview().getByRole('button', { name: '放弃我的修改，载入最新', exact: true }).click()
    await expect.poll(() => inPreview('名称').inputValue()).toBe('')
    expect(await inPreview('类别').inputValue()).toBe('人物')
    await save().click()
    await expect.poll(async () => (await read(hero.assetId)).category).toBe('人物')
    expect((await read(hero.assetId)).displayName).toBeUndefined()

    // A decision once shown stays open when the other value goes back to where the draft started
    await write(hero.assetId, { displayName: '起点', tags: ['Hero'] })
    await expect.poll(() => inPreview('名称').inputValue()).toBe('起点')
    await inPreview('名称').fill('我的终稿')
    await write(hero.assetId, { displayName: '中途' })
    await preview().getByText('名称现在是“中途”', { exact: true }).waitFor()
    await write(hero.assetId, { displayName: '起点' })
    await preview().getByText('名称现在是“起点”', { exact: true }).waitFor()
    await inPreview('名称').press('Enter')
    // Too many tags beside a disputed spelling: the reason is shown and overwriting waits until it is fixed
    await inPreview('标签').fill('hero,一,二,三,四,五,六,七,八,九')
    await write(hero.assetId, { tags: ['HERO', '多出的'] })
    await preview().getByText('共有 11 个，最多 10 个', { exact: false }).waitFor()
    const overwrite = preview().getByRole('button', { name: '用我的修改覆盖', exact: true })
    expect(await overwrite.isDisabled()).toBe(true)
    expect((await read(hero.assetId)).displayName).toBe('起点')
    await page.screenshot({ path: join(shots, '05-conflict-over-limit.png'), animations: 'disabled' })
    await inPreview('标签').fill('hero,一,二,三,四,五,六,七,八')
    await overwrite.click()
    await expect.poll(async () => (await read(hero.assetId)).displayName).toBe('我的终稿')
    expect((await read(hero.assetId)).tags.toSorted()).toEqual(['hero', '一', '二', '三', '四', '五', '六', '七', '八', '多出的'].toSorted())

    // The next case picks from the suggestions, which hold eight
    await write(hero.assetId, { tags: ['主角'] })

    // An Agent may label only what the author has not
    expect((await read(hero.assetId)).userFields.toSorted()).toEqual(['category', 'displayName', 'tags'])
    await closePreview()
    expect(errors).toEqual([])
  }, 60_000)

  it('keeps version and player keys out of Details', async () => {
    await openPreview(nodes.clip!)
    const strip = preview().getByRole('group', { name: '历史版本', exact: true })
    await strip.waitFor()
    await expect.poll(() => inPreview('名称').inputValue()).toBe('港口片段')
    const video = preview().locator('video')
    const shown = () => video.evaluate(element => ({ src: (element as HTMLVideoElement).src, muted: (element as HTMLVideoElement).muted, paused: (element as HTMLVideoElement).paused }))
    const time = () => video.evaluate(element => (element as HTMLVideoElement).currentTime)
    // The preview starts playing by itself; pausing before that has settled would be undone
    await expect.poll(time).toBeGreaterThan(0)
    await video.evaluate(element => (element as HTMLVideoElement).pause())
    await expect.poll(async () => (await shown()).paused).toBe(true)
    await inPreview('标签').focus()
    const chip = preview().getByRole('button', { name: '添加标签“远景”', exact: true })
    await chip.focus()
    const [before, at] = [await shown(), await time()]
    for (const key of ['[', ']', 'j', 'l', 'm', ',', '.', 'ArrowLeft', '0']) await page.keyboard.press(key)
    expect([await shown(), await time()]).toEqual([before, at])
    // Space and Enter belong to the button itself
    await page.keyboard.press('Space')
    await expect.poll(() => inPreview('标签').inputValue()).toBe('远景')
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('标签')
    await save().focus()
    for (const key of ['[', 'm', '.']) await page.keyboard.press(key)
    expect([await shown(), await time()]).toEqual([before, at])
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await read(clip.assetId)).tags).toEqual(['远景'])

    // Outside Details the same keys still work, and the form follows the version on show
    await preview().locator('.vis-preview-count').click()
    await page.keyboard.press('[')
    await expect.poll(() => inPreview('名称').inputValue()).toBe('港口片段二')
    await page.keyboard.press(']')
    await expect.poll(() => inPreview('名称').inputValue()).toBe('港口片段')
    await closePreview()
    // Closing Details is remembered
    await openPreview(nodes.hero!)
    await preview().getByRole('button', { name: '详情', exact: true }).click()
    await closePreview()
    await openPreview(nodes.hero!)
    expect(await preview().getByRole('button', { name: '详情', exact: true }).getAttribute('aria-pressed')).toBe('false')
    expect(await inPreview('名称').isVisible()).toBe(false)
    await closePreview()
    expect(errors).toEqual([])
  }, 60_000)
})
