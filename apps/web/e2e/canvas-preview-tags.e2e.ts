import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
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

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let imageNodeId: string
let videoNodeId: string
let imageAssetId: string
let videoAssetId: string
const errors: string[] = []

const preview = () => page.getByRole('dialog', { name: 'Media preview', exact: true })
const details = () => preview().locator('aside.vis-preview-details')
const previewTags = () => details().getByRole('textbox', { name: 'Tags', exact: true })
const library = () => page.getByRole('complementary', { name: 'Library', exact: true })
const libraryDetail = () => library().getByRole('region', { name: 'Media details', exact: true })
const readAsset = async (assetId: string): Promise<LibraryAsset | undefined> => (await admin.call('asset.list', { assetId })).items[0]

async function openNodePreview(nodeId: string) {
  await page.evaluate(id => window.dispatchEvent(new CustomEvent('vis:preview', { detail: id })), nodeId)
  await preview().waitFor()
  const toggle = preview().getByRole('button', { name: 'Details', exact: true })
  if (await toggle.getAttribute('aria-pressed') !== 'true') await toggle.click()
  await details().waitFor()
}

describe.skipIf(!ready)('Canvas node preview direct asset tagging', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-preview-tags-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'preview-tags-e2e', runtimes: {},
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } }, secretStore: createMemorySecretStore(),
    })
    const { spaceId } = daemon.spaces.create('Dawn · Preview tags')
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })

    const imagePath = join(dir, 'still.png')
    const videoPath = join(dir, 'clip.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=c=0x596b8e:s=320x180', '-frames:v', '1', imagePath])
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15:duration=2', '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', videoPath])

    const imageAsset = await admin.call('asset.import', { requestId: 'imp-img', path: imagePath, displayName: 'Dawn still' }) as AssetVersionView
    const videoAsset = await admin.call('asset.import', { requestId: 'imp-vid', path: videoPath, displayName: 'Dawn clip' }) as AssetVersionView
    imageAssetId = imageAsset.assetId
    videoAssetId = videoAsset.assetId

    const applied = await admin.call('canvas.apply', {
      requestId: 'seed-nodes',
      ops: [
        { op: 'node.create', tempId: 'img', kind: 'image', title: 'Dawn still', x: 80, y: 120, w: 320, h: 180, content: { assetVersionId: imageAsset.assetVersionId } },
        { op: 'node.create', tempId: 'vid', kind: 'video', title: 'Dawn clip', x: 460, y: 120, w: 320, h: 180, content: { assetVersionId: videoAsset.assetVersionId } },
      ],
    }) as { idMap: Record<string, string> }
    imageNodeId = applied.idMap.img!
    videoNodeId = applied.idMap.vid!

    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url)
    await page.locator(`.react-flow__node[data-id="${imageNodeId}"]`).waitFor()
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('adds and removes tags in Lightbox details and stays live-synced with Asset Library', async () => {
    await openNodePreview(imageNodeId)
    // Existing metadata stays intact alongside the new Tags section.
    await details().getByText('Type', { exact: true }).waitFor()
    await details().getByText('Dimensions / duration', { exact: true }).waitFor()
    await details().getByText('Asset', { exact: true }).waitFor()
    await details().getByText('Current content source', { exact: true }).waitFor()
    await expect.poll(() => previewTags().isEnabled(), { timeout: 10_000 }).toBe(true)

    // Add tags with both English and Chinese commas plus duplicate casing.
    await previewTags().fill('hero, dawn，主角, HERO')
    await details().getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(async () => (await readAsset(imageAssetId))?.tags, { timeout: 10_000 }).toEqual(['dawn', 'hero', '主角'])
    expect(await readAsset(imageAssetId)).toMatchObject({ labeledBy: 'user', userFields: ['tags'] })
    await expect.poll(() => previewTags().inputValue()).toBe('dawn, hero, 主角')

    // Close preview and confirm Asset Library reflects the exact tags in both filter chips and Media details.
    await page.keyboard.press('Escape')
    await expect.poll(() => preview().count()).toBe(0)
    await page.getByRole('button', { name: 'Library', exact: true }).click()
    await library().waitFor()
    const tagGroup = library().getByRole('group', { name: 'Tags', exact: true })
    for (const tag of ['hero', 'dawn', '主角']) {
      await tagGroup.getByRole('button', { name: tag, exact: true }).waitFor()
    }
    await tagGroup.getByRole('button', { name: 'hero', exact: true }).click()
    await expect.poll(() => library().getByRole('listitem').count(), { timeout: 10_000 }).toBe(1)
    await tagGroup.getByRole('button', { name: 'hero', exact: true }).click()

    // Edit tags in Asset Library and confirm preview reflects the update.
    await library().getByRole('button', { name: 'Dawn still', exact: true }).click()
    const libTags = libraryDetail().getByRole('textbox', { name: 'Tags', exact: true })
    await expect.poll(() => libTags.inputValue()).toBe('dawn, hero, 主角')
    await libTags.fill('hero, sunset')
    await libraryDetail().getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect.poll(async () => (await readAsset(imageAssetId))?.tags, { timeout: 10_000 }).toEqual(['hero', 'sunset'])

    // Open preview and verify live update from Asset Library and from an external asset.update event.
    await openNodePreview(imageNodeId)
    await expect.poll(() => previewTags().inputValue(), { timeout: 10_000 }).toBe('hero, sunset')
    const current = (await readAsset(imageAssetId))!
    await admin.call('asset.update', { assetId: imageAssetId, expectedRevision: current.revision, tags: ['hero', 'moonlit'] })
    await expect.poll(() => previewTags().inputValue(), { timeout: 10_000 }).toBe('hero, moonlit')

    // Remove one tag via Enter, then remove all tags via Enter; verify Asset Library updates immediately.
    await previewTags().fill('moonlit')
    await previewTags().press('Enter')
    await expect.poll(async () => (await readAsset(imageAssetId))?.tags, { timeout: 10_000 }).toEqual(['moonlit'])
    await previewTags().fill('')
    // The admin read can see the first write before the preview receives its save reply.
    await expect.poll(() => details().getByRole('button', { name: 'Save changes', exact: true }).isEnabled(), { timeout: 10_000 }).toBe(true)
    await previewTags().press('Enter')
    await expect.poll(async () => (await readAsset(imageAssetId))?.tags, { timeout: 10_000 }).toEqual([])

    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect.poll(() => preview().count()).toBe(0)
    await expect.poll(() => libTags.inputValue(), { timeout: 10_000 }).toBe('')
    await libraryDetail().getByRole('button', { name: 'Back to media', exact: true }).click()
    await expect.poll(() => library().getByRole('group', { name: 'Tags', exact: true }).count(), { timeout: 10_000 }).toBe(0)
    expect(errors).toEqual([])
  }, 60_000)

  it('guards keyboard shortcuts in image and video previews and edits tags on archived assets', async () => {
    await openNodePreview(imageNodeId)
    await expect.poll(() => previewTags().isEnabled(), { timeout: 10_000 }).toBe(true)
    const zoomBefore = await preview().locator('output').textContent()

    // Typing Space, arrows, zoom keys in Tags input must not trigger Lightbox shortcuts.
    await previewTags().focus()
    await page.keyboard.type('shot 01+-')
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowRight')
    expect(await previewTags().inputValue()).toBe('shot 01+-')
    expect(await preview().locator('output').textContent()).toBe(zoomBefore)
    expect(await preview().locator('.vis-preview-count').textContent()).toBe('1 / 2')

    // First Escape blurs the input without closing Lightbox.
    await page.keyboard.press('Escape')
    expect(await preview().count()).toBe(1)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).not.toBe('Tags')

    // Backdrop click does NOT close Lightbox while the tag draft is dirty, and toggling Details preserves the draft.
    await preview().locator('.vis-preview-stage').click({ position: { x: 20, y: 20 } })
    expect(await preview().count()).toBe(1)
    await preview().getByRole('button', { name: 'Details', exact: true }).click()
    await preview().getByRole('button', { name: 'Details', exact: true }).click()
    await expect.poll(() => previewTags().inputValue(), { timeout: 10_000 }).toBe('shot 01+-')

    // Now ArrowRight switches to the video node, and returning restores the image's dirty draft.
    await page.keyboard.press('ArrowRight')
    const video = preview().locator('video')
    await video.waitFor()
    await expect.poll(() => preview().locator('.vis-preview-count').textContent()).toBe('2 / 2')
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => preview().locator('.vis-preview-count').textContent()).toBe('1 / 2')
    await expect.poll(() => previewTags().inputValue(), { timeout: 10_000 }).toBe('shot 01+-')
    await previewTags().fill('')
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowRight')
    await video.waitFor()
    await expect.poll(() => preview().locator('.vis-preview-count').textContent()).toBe('2 / 2')
    await expect.poll(() => previewTags().isEnabled(), { timeout: 10_000 }).toBe(true)

    // Typing video shortcuts (Space, j, l, m, ,, .) inside Tags input must not mute or seek the video.
    const mutedBefore = await video.evaluate(v => (v as HTMLVideoElement).muted)
    await previewTags().focus()
    await page.keyboard.type('clip jlm,.[]')
    await page.keyboard.press('Space')
    await page.keyboard.type('end')
    expect(await previewTags().inputValue()).toBe('clip jlm,.[] end')
    expect(await video.evaluate(v => (v as HTMLVideoElement).muted)).toBe(mutedBefore)
    await previewTags().press('Enter')
    await expect.poll(async () => (await readAsset(videoAssetId))?.tags, { timeout: 10_000 }).toEqual(['.[] end', 'clip jlm'])

    // First Escape blurs input, second Escape closes preview.
    await page.keyboard.press('Escape')
    expect(await preview().count()).toBe(1)
    await page.keyboard.press('Escape')
    await expect.poll(() => preview().count()).toBe(0)

    // Archive the image asset while still used on canvas, then verify Lightbox still loads and saves its tags.
    const beforeArchive = (await readAsset(imageAssetId))!
    await admin.call('asset.update', { assetId: imageAssetId, expectedRevision: beforeArchive.revision, archived: true })
    await openNodePreview(imageNodeId)
    await expect.poll(() => previewTags().isEnabled(), { timeout: 10_000 }).toBe(true)
    await previewTags().fill('archived-still')
    await previewTags().press('Enter')
    await expect.poll(async () => (await readAsset(imageAssetId))?.tags, { timeout: 10_000 }).toEqual(['archived-still'])
    expect((await readAsset(imageAssetId))?.archived).toBe(true)

    // The record changes before the reply reaches the page, and only then is the draft clean.
    await expect.poll(() => preview().locator('[data-unsaved-draft]').count(), { timeout: 10_000 }).toBe(0)
    // Once clean (saved), clicking the dark stage backdrop closes the Lightbox.
    await preview().locator('.vis-preview-stage').click({ position: { x: 20, y: 20 } })
    await expect.poll(() => preview().count()).toBe(0)
    expect(errors).toEqual([])
  }, 60_000)
})
