import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, MediaTaskView, TimelineDoc } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { builtinFontPath } from '../../../services/studiod/src/fonts'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 2.3 acceptance: an exported timeline carries measurements, and the editor shows them as facts.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
// Captions need the bundled fonts, which a checkout may not have fetched; the rest of the report does not
const withCaptions = existsSync(builtinFontPath('noto-sans-sc'))
const screenshots = join(tmpdir(), 'vis-timeline-export-qc')
const shotDir = process.env.VIS_QC_SHOT_DIR
const shot = async (name: string) => { if (shotDir) await page.screenshot({ path: join(shotDir, name), type: 'jpeg', quality: 85, animations: 'disabled' }) }
const LONG = 'A caption line that runs on for many more words than one row of this picture can hold, past both of its edges'
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let cut: { nodeId: string; slotId: string }
let doc: TimelineDoc
const errors: string[] = []
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const revision = async () => (await admin.call('canvas.get', {})).nodes.find(node => node.nodeId === cut.nodeId)!.slots[0]!.revision
const exportWith = async (params: Record<string, unknown>): Promise<MediaTaskView> => {
  const task = await admin.call('media.process', { requestId: crypto.randomUUID(), operation: 'timeline.export', ...cut, expectedRevision: await revision(), params } as never) as MediaTaskView
  await expect.poll(async () => (await admin.call('media.get', { taskId: task.taskId })).status, { timeout: 30_000 }).toBe('succeeded')
  return admin.call('media.get', { taskId: task.taskId })
}

describe.skipIf(!ready)('Measured export report (RFC 0058 2.3)', () => {
  let editor: Locator
  let dialog: Locator
  const section = (name: string) => dialog.getByRole('region', { name, exact: true })
  const openLatest = async () => {
    await editor.getByRole('button', { name: 'More actions', exact: true }).click()
    await editor.getByRole('menuitem', { name: 'Latest QC report', exact: true }).click()
    await dialog.waitFor()
  }
  const focused = (locator: Locator) => locator.evaluate(element => element === document.activeElement)

  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    if (shotDir) mkdirSync(shotDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-qc-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'qc-e2e', runtimes: {}, secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { video: { provider: 'mock' } },
    })
    const { spaceId } = daemon.spaces.create('Export measurements')
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const add = async (name: string, args: string[], kind: 'image' | 'video' | 'audio', mime: string, extra: object) => {
      const path = join(dir, name)
      execFileSync('ffmpeg', ['-v', 'error', ...args, path], { shell: false, windowsHide: true })
      return space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(path), kind, mime, origin: 'import', displayName: name, ...extra }).assetVersionId
    }
    const [black, moving, still, tone] = [
      await add('black.webm', ['-f', 'lavfi', '-i', 'color=black:size=320x180:rate=30:duration=1', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p'], 'video', 'video/webm', { width: 320, height: 180, durationMs: 1000, fps: 30 }),
      await add('moving.webm', ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=3', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p'], 'video', 'video/webm', { width: 320, height: 180, durationMs: 3000, fps: 30 }),
      await add('still.png', ['-f', 'lavfi', '-i', 'color=red:size=320x180', '-frames:v', '1'], 'image', 'image/png', { width: 320, height: 180 }),
      await add('tone.wav', ['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=6'], 'audio', 'audio/wav', { durationMs: 6000 }),
    ]
    const media = await apply([
      { op: 'node.create', tempId: 'black', kind: 'video', title: 'Black', x: 0, y: 0, content: { assetVersionId: black } },
      { op: 'node.create', tempId: 'moving', kind: 'video', title: 'Moving', x: 0, y: 300, content: { assetVersionId: moving } },
      { op: 'node.create', tempId: 'still', kind: 'image', title: 'Still', x: 0, y: 600, content: { assetVersionId: still } },
      { op: 'node.create', tempId: 'tone', kind: 'audio', title: 'Tone', x: 0, y: 900, content: { assetVersionId: tone } },
    ])
    const clip = (id: string, node: string, assetVersionId: string, startMs: number, outMs: number) =>
      ({ id, source: { nodeId: media.idMap[node]!, assetVersionId }, startMs, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0 })
    doc = {
      version: 1, output: { width: 640, height: 360, fps: 30 },
      tracks: [
        { id: 'picture', kind: 'video', muted: false, volume: 1, clips: [clip('c1', 'black', black, 0, 1000), clip('c2', 'moving', moving, 1000, 3000), clip('c3', 'still', still, 4000, 2000)] },
        { id: 'music', name: 'Score', kind: 'audio', muted: false, volume: 1, clips: [clip('a1', 'tone', tone, 0, 3000), clip('a2', 'tone', tone, 3400, 2600)] },
      ],
      ...(withCaptions ? { textTracks: [{ id: 'words', hidden: false, clips: [{ id: 't1', startMs: 1500, durationMs: 1000, text: `Short line\n${LONG}`, style: { preset: 'subtitle' as const }, fadeInMs: 0, fadeOutMs: 0 }] }] } : {}),
    }
    const created = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Harbour cut', x: 700, y: 160, content: { timelineFrom: [media.idMap.moving!] } }])
    const nodeId = created.idMap.cut!
    cut = { nodeId, slotId: (await admin.call('canvas.get', {})).nodes.find(node => node.nodeId === nodeId)!.slots[0]!.slotId }
    await apply([{ op: 'timeline.set', slotId: cut.slotId, expectedRevision: 1, doc }])
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    // Never the real clipboard, which belongs to whoever is using this machine
    await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { Object.assign(window, { copiedText: text }) } } }))
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Harbour cut,/ }).getByText(/clips · 00:06/).click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    editor = page.getByRole('dialog', { name: 'Harbour cut', exact: true })
    await editor.waitFor()
    dialog = editor.getByRole('dialog', { name: 'QC report', exact: true })
  }, 60_000)
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(screenshots, `failure-${task.name.slice(0, 40).replace(/\W+/g, '-')}.png`), animations: 'disabled' })
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('opens from the done toast and states what the file measures, without a verdict', async () => {
    await editor.getByRole('button', { name: 'More actions', exact: true }).click()
    expect(await editor.getByRole('menuitem', { name: 'Latest QC report', exact: true }).count()).toBe(0)
    await editor.getByRole('button', { name: 'More actions', exact: true }).click()
    await editor.getByRole('button', { name: 'Export', exact: true }).click()
    const toast = editor.getByRole('status').filter({ has: page.getByRole('button', { name: 'QC report', exact: true }) })
    await toast.waitFor({ timeout: 40_000 })
    await shot('01-done-toast.jpg')
    await toast.getByRole('button', { name: 'QC report', exact: true }).click()
    await dialog.waitFor()
    expect(await dialog.getAttribute('aria-modal')).toBe('true')

    await section('Loudness').getByText(/^-\d+(\.\d)? LUFS$/).first().waitFor()
    await section('Loudness').getByText(/^-\d+(\.\d)? dBTP$/).waitFor()
    // Nothing is cut off at the side, even with a caption far wider than the dialog
    expect(await dialog.evaluate(element => [element, ...element.querySelectorAll('.vis-tl-qc-body, section')].filter(part => part.scrollWidth > part.clientWidth).length)).toBe(0)
    const picture = section('Black and frozen picture')
    expect(await picture.getByRole('list', { name: 'Black', exact: true }).getByRole('listitem').count()).toBe(1)
    const frozen = picture.getByRole('list', { name: 'Frozen', exact: true }).getByRole('listitem')
    expect(await frozen.filter({ hasText: 'overlaps black' }).count()).toBe(1)
    expect(await frozen.filter({ hasText: 'overlaps a still image' }).count()).toBe(1)
    if (withCaptions) {
      const captions = section('Caption size').getByRole('listitem')
      expect(await captions.count()).toBe(1)
      expect(await captions.textContent()).toMatch(/Line 2 is [\d,]+ px wide, reference 576 px.*past the picture edge/)
      expect(await captions.locator('q').textContent()).toBe(LONG)
    }
    expect(await section('Track gaps').getByRole('listitem').textContent()).toMatch(/00:03\.00 – 00:03\.12.*0\.4 s.*Score/)
    expect(await dialog.textContent()).not.toMatch(/\b(pass(ed)?|fail(ed)?|warning|error|score:|too (loud|quiet|long)|should|recommended|youtube|tiktok)\b/i)
    await shot('02-full-report.jpg')

    await dialog.getByRole('button', { name: 'Copy JSON', exact: true }).click()
    await dialog.getByText('Copied', { exact: true }).waitFor()
    const copied = JSON.parse(await page.evaluate(() => (window as unknown as { copiedText: string }).copiedText))
    expect(copied).toMatchObject({ version: 1, timelineRevision: 2, unavailable: [], gaps: { total: 1, items: [{ startMs: 3000, endMs: 3400, trackId: 'music' }] } })
    expect(errors).toEqual([])
  }, 60_000)

  it('keeps the keyboard inside, and Escape returns to the editor', async () => {
    const close = dialog.getByRole('button', { name: 'Close', exact: true })
    if (!await dialog.count()) await openLatest()
    await close.focus()
    await page.keyboard.press('Tab')
    // The scrollable report is the first stop, so the arrow keys can scroll it
    expect(await focused(dialog.getByRole('group', { name: 'QC report', exact: true }))).toBe(true)
    await page.keyboard.press('Shift+Tab')
    expect(await focused(close)).toBe(true)
    await dialog.locator('..').click({ position: { x: 6, y: 6 } })
    expect(await focused(dialog)).toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    expect(await focused(editor.getByRole('button', { name: 'More actions', exact: true }))).toBe(true)
    expect(await editor.count()).toBe(1)
    expect(errors).toEqual([])
  })

  it('keeps an In/Out report on the file\'s clock and seeks on the timeline', async () => {
    const task = await exportWith({ range: { startMs: 2000, endMs: 5000 }, quality: 'draft' })
    expect(task).toMatchObject({ range: { startMs: 2000, endMs: 5000 }, exportOptions: { quality: 'draft' }, qcReport: { gaps: { items: [{ startMs: 1000, endMs: 1400 }] } } })
    await openLatest()
    await dialog.getByText("Times are on the exported file's clock, which starts at 00:02.00 on the timeline.", { exact: true }).waitFor()
    await section('Track gaps').getByRole('button', { name: 'Go to 00:01.00', exact: true }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    await expect.poll(() => editor.getByRole('textbox', { name: 'Playback position', exact: true }).inputValue()).toBe('00:03.00')
    expect(errors).toEqual([])
  }, 60_000)

  it('says when another revision is open, and what an audio-only file does not have', async () => {
    const renamed = { ...doc, tracks: doc.tracks.map(track => track.id === 'music' ? { ...track, volume: 0.5 } : track) }
    await apply([{ op: 'timeline.set', slotId: cut.slotId, expectedRevision: await revision(), doc: renamed }])
    const open = await revision()
    // The menu keeps offering the last report while the editor moves to the new revision
    await openLatest()
    await dialog.getByRole('note').getByText(`This report measured revision r2 and r${open} is open, so positions may not line up.`, { exact: true }).waitFor()
    await shot('03-other-revision.jpg')
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)

    const task = await exportWith({ audioOnly: true })
    expect(task).toMatchObject({ exportOptions: { audioOnly: true }, qcReport: { video: null, captions: null, timelineRevision: open } })
    await openLatest()
    expect(await dialog.getByRole('note').count()).toBe(0)
    await section('Black and frozen picture').getByText('Audio-only file, no picture', { exact: true }).waitFor()
    await section('Caption size').getByText('Audio-only export, no captions drawn', { exact: true }).waitFor()
    expect(await section('Track gaps').getByRole('listitem').count()).toBe(1)
    await shot('04-audio-only.jpg')
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    expect(errors).toEqual([])
  }, 60_000)

  it('reads the same in Chinese', async () => {
    await admin.call('preferences.set', { locale: 'zh-CN' })
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: '适应画布', exact: true }).click()
    await page.getByRole('region', { name: /Harbour cut/ }).first().getByText(/00:06/).first().click()
    await page.getByRole('button', { name: '打开剪辑', exact: true }).click()
    await editor.waitFor()
    await exportWith({})
    await editor.getByRole('button', { name: '更多操作', exact: true }).click()
    await editor.getByRole('menuitem', { name: '最近的质检报告', exact: true }).click()
    const report = editor.getByRole('dialog', { name: '质检报告', exact: true })
    for (const name of ['响度', '黑场与静帧', '字幕尺寸', '轨道空隙']) await report.getByRole('region', { name, exact: true }).waitFor()
    await shot('05-chinese.jpg')
    expect(errors).toEqual([])
  }, 60_000)
})
