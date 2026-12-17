import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, MethodResult, NodeView, TimelineDoc } from '@vis/protocol'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0024 named snapshots (#45) against a real studiod: save a snapshot, edit, compare A/B without touching the
// committed timeline, restore it as one timeline.set, and undo that restore in one step.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-0024-snapshots')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
let videoAsset: string
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')!
function document(node: NodeView): TimelineDoc {
  const content = main(node).content
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  return content.doc
}

describe.skipIf(!ready)('Timeline named snapshots', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-timeline-snapshots-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'timeline-snapshots-e2e', secretStore: createMemorySecretStore(), runtimes: {}, providers: [], defaults: {} })
    spaceId = daemon.spaces.create('Snapshots acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const video = join(dir, 'shot.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=2', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', video], { shell: false, windowsHide: true })
    const space = daemon.spaces.get(spaceId)!
    videoAsset = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(video), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 2000, fps: 30 }).assetVersionId
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    // The acceptance viewport for the header: the Snapshots button must fit beside everything else at 1440×900
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
  })
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(screenshots, 'failure.png'), animations: 'disabled' })
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('saves a snapshot, compares A/B without touching the draft, restores it in one step and undoes the restore', async () => {
    const media = await apply([1, 2, 3].map(index => ({
      op: 'node.create', tempId: `shot${index}`, kind: 'video', title: `Snap shot ${index}`, x: 40, y: 40 + index * 180, content: { assetVersionId: videoAsset },
    })))
    const created = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Snapshot cut', x: 700, y: 160, content: { timelineFrom: [media.idMap.shot1!, media.idMap.shot2!, media.idMap.shot3!] } }])
    const liveNode = async () => (await nodes()).find(node => node.nodeId === created.idMap.cut)!
    const liveClips = async () => document(await liveNode()).tracks[0]!.clips.map(clip => clip.source.nodeId)
    const slotId = main(await liveNode()).slotId
    const all = [media.idMap.shot1!, media.idMap.shot2!, media.idMap.shot3!]
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Snapshot cut,/ }).getByText('3 clips · 00:06', { exact: true }).click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Snapshot cut', exact: true })
    const header = editor.locator('header')
    const lane = editor.getByRole('group', { name: 'Video', exact: true })
    const toggle = header.getByRole('button', { name: /^Snapshots/ })
    const panel = editor.getByRole('dialog', { name: 'Snapshots', exact: true })
    const banner = editor.getByRole('region', { name: 'A/B compare', exact: true })
    await expect.poll(() => toggle.textContent()).toBe('Snapshots')
    // The header keeps everything on one row at 1440×900
    expect(await header.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)

    // Save
    await toggle.click()
    await panel.getByLabel('Snapshot name', { exact: true }).fill('Three shots')
    await panel.getByLabel('Note (optional)', { exact: true }).fill('Before trimming')
    await panel.getByRole('button', { name: 'Save snapshot', exact: true }).click()
    await expect.poll(() => toggle.textContent()).toBe('Snapshots1')
    const listed: MethodResult<'timeline.snapshotList'> = await admin.call('timeline.snapshotList', { slotId })
    expect(listed.snapshots).toMatchObject([{ name: 'Three shots', note: 'Before trimming', clipCount: 3, actorKind: 'user' }])
    await page.keyboard.press('Escape')
    await expect.poll(() => panel.count()).toBe(0)

    // Edit: remove the middle shot
    await lane.getByRole('button', { name: /^Snap shot 2,/ }).click()
    await page.keyboard.press('Delete')
    await expect.poll(liveClips).toEqual([all[0], all[2]])
    const editedRevision = main(await liveNode()).revision

    // Compare: B is on screen, A stays committed as it was
    await toggle.click()
    const row = panel.getByRole('listitem', { name: 'Three shots', exact: true })
    // Restoring adds the removed shot back and moves the rippled third one
    await expect.poll(() => row.textContent()).toContain('vs current +1 clips · 1 changed · 00:02.00 longer')
    await page.screenshot({ path: join(screenshots, 'panel.png'), animations: 'disabled' })
    await row.getByRole('button', { name: 'Compare', exact: true }).click()
    await expect.poll(() => banner.getByRole('status').textContent()).toBe('Viewing snapshot “Three shots” (B)')
    await expect.poll(() => lane.getByRole('button', { name: /^Snap shot \d,/ }).count()).toBe(3)
    expect(await editor.locator('.vis-tl-bottom').evaluate(element => (element as HTMLElement).inert)).toBe(true)
    await page.keyboard.press('Control+z')
    expect(await lane.getByRole('button', { name: /^Snap shot \d,/ }).count()).toBe(3)
    expect(await header.getByRole('button', { name: 'Export', exact: true }).isDisabled()).toBe(true)
    await page.screenshot({ path: join(screenshots, 'compare-b.png'), animations: 'disabled' })
    await banner.getByRole('button', { name: 'Current timeline (A)', exact: true }).click()
    await expect.poll(() => lane.getByRole('button', { name: /^Snap shot \d,/ }).count()).toBe(2)
    await banner.getByRole('button', { name: 'Snapshot (B)', exact: true }).click()
    await expect.poll(() => lane.getByRole('button', { name: /^Snap shot \d,/ }).count()).toBe(3)
    expect(await liveClips()).toEqual([all[0], all[2]])
    expect(main(await liveNode()).revision).toBe(editedRevision)

    // Restore: one timeline.set on top of the edit
    await banner.getByRole('button', { name: 'Restore as current', exact: true }).click()
    await expect.poll(() => banner.count()).toBe(0)
    await expect.poll(liveClips).toEqual(all)
    expect(main(await liveNode()).revision).toBe(editedRevision + 1)
    await expect.poll(() => editor.getByRole('status').filter({ hasText: 'Restored snapshot “Three shots”' }).count()).toBe(1)
    await page.screenshot({ path: join(screenshots, 'restored.png'), animations: 'disabled' })

    // Undo: one step returns the edited draft
    await page.keyboard.press('Control+z')
    await expect.poll(liveClips).toEqual([all[0], all[2]])
    expect(main(await liveNode()).revision).toBe(editedRevision + 2)
    // The snapshot itself is untouched by all of this
    const view: MethodResult<'timeline.snapshotGet'> = await admin.call('timeline.snapshotGet', { snapshotId: listed.snapshots[0]!.snapshotId })
    expect(view).toMatchObject({ clipCount: 3, restorable: true, issues: [] })
    await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
    await expect.poll(() => editor.count()).toBe(0)
    expect(errors).toEqual([])
  }, 60_000)
})
