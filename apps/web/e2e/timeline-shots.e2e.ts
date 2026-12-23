import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, NodeView, ShotLabel, ShotLabelOp, TimelineDoc } from '@vis/protocol'
import { spaceSchema } from '../../../packages/storage/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 2.2: shots of a source are detected only on request, labels belong to the author once the author touches them,
// and the media bin finds speech, labels and captions. Real FFmpeg on a generated clip; no model and no network. The fake
// local whisper is a script with a shebang, which Windows cannot start without a shell.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = process.platform !== 'win32' && existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-timeline-shots')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId = ''
let clip = ''
let cutId = ''
const errors: string[] = []
const LONG_TITLE = 'Harbour footage, second morning, camera B, before the fog'

const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const labels = async (): Promise<ShotLabel[]> => (await admin.call('media.shotLabels', { assetVersionId: clip })).labels
const lines = async () => (await labels()).map(label => `${label.startMs}-${label.endMs} ${label.editedBy} ${label.text}`)
/** A write from another window of the author's */
const elsewhere = (ops: ShotLabelOp[]) => admin.call('media.labelShots', { requestId: crypto.randomUUID(), assetVersionId: clip, ops })
async function saved(nodeId: string) {
  const node: NodeView = (await admin.call('canvas.get', {})).nodes.find(node => node.nodeId === nodeId)!
  const slot = node.slots.find(slot => slot.slotKey === 'main')!
  if (slot.content.type !== 'timeline') throw new Error('Expected a timeline document')
  return { doc: slot.content.doc, revision: slot.revision, slotId: slot.slotId }
}
async function createCut(title: string, y: number, shot: string, caption: { text: string; startMs: number }): Promise<string> {
  const nodeId = (await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title, x: 700, y, content: { timelineFrom: [shot] } }])).idMap.cut!
  const { doc, revision, slotId } = await saved(nodeId)
  const next: TimelineDoc = { ...doc, textTracks: [{ id: 'text', hidden: false, clips: [{ id: 'caption', startMs: caption.startMs, durationMs: 1000, text: caption.text, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 }] }] }
  await apply([{ op: 'timeline.set', slotId, expectedRevision: revision, doc: next }])
  return nodeId
}
async function openEditor(): Promise<Locator> {
  const editor = page.getByRole('dialog', { name: 'Harbour cut', exact: true })
  if (await editor.count()) return editor
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await page.getByRole('region', { name: /^Timeline Harbour cut,/ }).getByText(/clips? · /).click()
  await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
  await editor.getByRole('group', { name: 'Video lane', exact: true }).waitFor()
  return editor
}
async function openSource(editor: Locator): Promise<{ monitor: Locator; shots: Locator }> {
  await editor.getByRole('button', { name: `Open in source monitor: ${LONG_TITLE}`, exact: true }).click()
  const monitor = editor.getByRole('tabpanel', { name: /^Source monitor: / })
  await monitor.waitFor()
  return { monitor, shots: monitor.getByRole('region', { name: 'Shots', exact: true }) }
}
const position = (monitor: Locator) => monitor.getByRole('slider', { name: 'Source position', exact: true })
const at = async (monitor: Locator) => Number(await position(monitor).inputValue())
const row = (shots: Locator, range: string) => shots.getByRole('listitem').filter({ has: page.getByRole('button', { name: `Go to ${range}`, exact: true }) })
async function detect(shots: Locator) {
  const start = shots.getByRole('button', { name: 'Detect shots', exact: true })
  if (await start.count()) await start.click()
  await shots.getByRole('button', { name: 'Go to 00:00.00–00:02.00', exact: true }).waitFor({ timeout: 30_000 })
}
const shot = (name: string) => page.screenshot({ path: join(screenshots, `${name}.png`), animations: 'disabled' })
/** Elements whose text runs past their own box, which would cut a timecode or a word off */
const clipped = (area: Locator) => area.evaluate(element => [...element.querySelectorAll('*')]
  .filter(child => child.getClientRects().length && child.scrollWidth > child.clientWidth + 1 && getComputedStyle(child).display !== 'inline' && !child.matches('input'))
  .map(child => `${child.className}: ${child.textContent}`))

describe.skipIf(!ready)('Timeline shots, labels and footage search', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-timeline-shots-e2e-'))
    const cli = join(dir, 'mlx_whisper')
    writeFileSync(cli, `#!${process.execPath}
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1]
const word = (word, start, end) => ({ word, start, end })
fs.writeFileSync(path.join(at('--output-dir'), at('--output-name') + '.json'), JSON.stringify({ language: 'en', segments: [
  { start: 5.2, end: 6.4, text: ' the lighthouse keeper', words: [word(' the', 5.2, 5.4), word(' lighthouse', 5.4, 6), word(' keeper', 6, 6.4)] },
] }))
`)
    chmodSync(cli, 0o755)
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    vi.stubEnv('VIS_WHISPER_PATH', cli)
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'vis-timeline-shots-e2e', secretStore: createMemorySecretStore(), runtimes: {}, providers: [], defaults: {} })
    spaceId = daemon.spaces.create('Shots acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    // 2 s sharp, 2 s of another picture, 1 s black, 2 s blurred
    const video = join(dir, 'harbour.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2[a];smptebars=size=640x360:rate=25:duration=2[b];color=black:size=640x360:rate=25:duration=1[c];testsrc2=size=640x360:rate=25:duration=2,boxblur=12:3[d];[a][b][c][d]concat=n=4:v=1:a=0',
      '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=7', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-ac', '2', video], { shell: false, windowsHide: true })
    clip = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(video), kind: 'video', mime: 'video/webm', origin: 'import', width: 640, height: 360, durationMs: 7000, fps: 25 }).assetVersionId
    const { idMap } = await apply([{ op: 'node.create', tempId: 'shot', kind: 'video', title: LONG_TITLE, x: 40, y: 160, content: { assetVersionId: clip } }])
    cutId = await createCut('Harbour cut', 160, idMap.shot!, { text: 'Fog over the lighthouse', startMs: 3000 })
    await createCut('Second cut', 560, idMap.shot!, { text: 'Night at the lighthouse', startMs: 1000 })
    const slotId = (await admin.call('canvas.get', {})).nodes.find((node: NodeView) => node.nodeId === idMap.shot)!.slots[0]!.slotId
    await admin.call('media.transcribe', { nodeId: idMap.shot!, slotId, assetVersionId: clip, engine: 'local' })
    // Only an Agent's own connection can write an Agent label, so this one is stored the way studiod stores it
    space.db.insert(spaceSchema.mediaShotLabels).values({ id: 'agent-label', assetVersionId: clip, startMs: 2000, endMs: 4000, text: 'Colour bars beside the lighthouse', editedBy: 'agent', sessionId: null, revision: 1, createdAt: 1, updatedAt: 1 }).run()
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
  }, 60_000)
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(screenshots, `failure-${task.id}.png`), animations: 'disabled' })
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('detects shots only on request, states measurements in words and seeks the source', async () => {
    const editor = await openEditor()
    const before = await saved(cutId)
    const { monitor, shots } = await openSource(editor)
    // The Agent's label is readable before any detection, in a row of its own
    await shots.getByText('Colour bars beside the lighthouse', { exact: true }).waitFor()
    expect(await shots.getByText('Written by Agent', { exact: true }).count()).toBe(1)
    expect(await shots.getByRole('button', { name: /^Go to / }).count()).toBe(1)
    await shots.getByRole('button', { name: 'Detect shots', exact: true }).waitFor()
    await shot('shots-empty')

    await detect(shots)
    expect(await shots.getByRole('button', { name: /^Go to / }).allTextContents()).toEqual(['00:00.00–00:02.00', '00:02.00–00:04.00', '00:04.00–00:05.00', '00:05.00–00:07.00'])
    expect(await row(shots, '00:04.00–00:05.00').innerText()).toContain('Black 100%')
    expect(await row(shots, '00:05.00–00:07.00').innerText()).toMatch(/Blur \d/)
    // A locked-off shot with moving parts is not shaky
    expect(await row(shots, '00:00.00–00:02.00').innerText()).not.toMatch(/Black|Blur|Shake/)
    await shots.getByText(/^Noted from: black 50% of the shot, blur 12, shake 2% of the frame/).waitFor()
    // The label moved into the shot it starts in
    expect(await row(shots, '00:02.00–00:04.00').innerText()).toContain('Colour bars beside the lighthouse')

    await shots.getByRole('button', { name: 'Go to 00:04.00–00:05.00', exact: true }).click()
    await expect.poll(() => at(monitor)).toBe(4000)
    // Anywhere on the row works for the pointer, and Enter does for the keyboard
    await row(shots, '00:02.00–00:04.00').getByText('Colour bars beside the lighthouse', { exact: true }).click()
    await expect.poll(() => at(monitor)).toBe(2000)
    await shots.getByRole('button', { name: 'Go to 00:05.00–00:07.00', exact: true }).focus()
    await page.keyboard.press('Enter')
    await expect.poll(() => at(monitor)).toBe(5000)
    await shot('shots-ready')

    // Another source and back: the shots are still listed without asking again
    await page.keyboard.press('Escape')
    await openSource(editor)
    expect(await shots.getByRole('button', { name: /^Go to / }).count()).toBe(4)
    expect(await saved(cutId)).toEqual(before)
    expect(errors).toEqual([])
  }, 60_000)

  it('writes labels in place, keeps every typed key and never loses the author’s text', async () => {
    const editor = await openEditor()
    const before = await saved(cutId)
    const { monitor, shots } = await openSource(editor)
    await detect(shots)
    await shots.getByRole('button', { name: 'Go to 00:00.00–00:02.00', exact: true }).click()
    await expect.poll(() => at(monitor)).toBe(0)

    await shots.getByRole('button', { name: 'Add label to 00:00.00–00:02.00', exact: true }).click()
    const added = shots.getByRole('textbox', { name: 'Label for 00:00.00–00:02.00', exact: true })
    await expect.poll(() => added.evaluate(element => element === document.activeElement)).toBe(true)
    // Letters, space and punctuation the monitor or the timeline would act on
    await page.keyboard.type("wide dock, io jkl; 's vnyu m.")
    for (const key of ['Home', 'ArrowRight', 'End', 'Backspace', 'Alt+KeyX']) await page.keyboard.press(key)
    await added.fill('Wide view of the dock')
    expect(await at(monitor)).toBe(0)
    expect(await monitor.getByRole('button', { name: 'Play source', exact: true }).count()).toBe(1)
    expect(await monitor.getByRole('button', { name: /^Clear source/ }).count()).toBe(0)
    await page.keyboard.press('Enter')
    await expect.poll(lines).toEqual(['0-2000 user Wide view of the dock', '2000-4000 agent Colour bars beside the lighthouse'])
    await expect.poll(() => added.count()).toBe(0)
    // The focus stays in the monitor, so its keys keep working
    await expect.poll(() => monitor.evaluate(element => element.contains(document.activeElement))).toBe(true)

    // Escape leaves the field, not the monitor
    await shots.getByRole('button', { name: 'Edit label: Wide view of the dock', exact: true }).click()
    await added.fill('discarded')
    await page.keyboard.press('Escape')
    await expect.poll(() => added.count()).toBe(0)
    expect(await monitor.isVisible()).toBe(true)
    expect((await lines())[0]).toBe('0-2000 user Wide view of the dock')

    // An Agent label changes while the author types: the text stays, and saving is the author's decision
    await shots.getByRole('button', { name: 'Edit label: Colour bars beside the lighthouse', exact: true }).click()
    const field = shots.getByRole('textbox', { name: 'Label for 00:02.00–00:04.00', exact: true })
    await shots.getByText('Saving makes this label yours; Agents can no longer change it.', { exact: true }).waitFor()
    await field.fill('Bars, lighthouse on the left')
    await shot('label-editing')
    const agent = (await labels()).find(label => label.labelId === 'agent-label')!
    await elsewhere([{ op: 'update', labelId: agent.labelId, expectedRevision: agent.revision, text: 'Bars in the fog' }])
    await shots.getByRole('alert').filter({ hasText: 'Bars in the fog' }).waitFor()
    expect(await field.inputValue()).toBe('Bars, lighthouse on the left')
    expect((await lines())[1]).toContain('Bars in the fog')
    await shot('label-conflict')
    await shots.getByRole('button', { name: 'Save my text', exact: true }).click()
    await expect.poll(async () => (await lines())[1]).toBe('2000-4000 user Bars, lighthouse on the left')
    await expect.poll(() => shots.getByText('Written by Agent', { exact: true }).count()).toBe(0)

    await shots.getByRole('button', { name: 'Delete label: Wide view of the dock', exact: true }).click()
    await expect.poll(lines).toEqual(['2000-4000 user Bars, lighthouse on the left'])
    await shots.getByRole('status').filter({ hasText: 'Label deleted: Wide view of the dock' }).waitFor()
    await shot('label-deleted')
    await shots.getByRole('button', { name: 'Undo delete', exact: true }).click()
    await expect.poll(lines).toEqual(['0-2000 user Wide view of the dock', '2000-4000 user Bars, lighthouse on the left'])
    await expect.poll(() => shots.getByRole('button', { name: 'Undo delete', exact: true }).count()).toBe(0)
    // None of it touched the cut
    expect(await saved(cutId)).toEqual(before)
    expect(errors).toEqual([])
  }, 60_000)

  it('finds speech, labels and captions, and goes to each', async () => {
    const editor = await openEditor()
    const before = await saved(cutId)
    if (!(await lines()).some(line => line.includes('lighthouse'))) await elsewhere([{ op: 'add', startMs: 2000, endMs: 4000, text: 'Bars, lighthouse on the left' }])
    const bin = editor.getByRole('complementary', { name: 'Media bin', exact: true })
    const search = bin.getByRole('searchbox', { name: 'Search media', exact: true })
    const found = bin.getByRole('region', { name: 'Speech, labels and captions', exact: true })
    const monitor = editor.getByRole('tabpanel', { name: /^Source monitor: / })
    expect(await found.count()).toBe(0)
    await search.fill('')
    await page.keyboard.type('lighthouse')
    await found.getByRole('status').filter({ hasText: '4 results' }).waitFor()
    await shot('search-hits')

    await found.getByRole('button', { name: /^Speech/ }).click()
    await expect.poll(() => at(monitor)).toBe(5200)
    await found.getByRole('button', { name: /^Shot label/ }).click()
    await expect.poll(() => at(monitor)).toBe(2000)
    await found.getByRole('button', { name: /Fog over the lighthouse/ }).click()
    await expect.poll(() => editor.getByRole('tab', { name: 'Timeline', exact: true }).getAttribute('aria-selected')).toBe('true')
    await expect.poll(() => editor.getByLabel('Playback position', { exact: true }).inputValue()).toBe('00:03.00')

    await search.fill('submarine')
    await found.getByRole('status').filter({ hasText: 'No speech, shot labels or captions match' }).waitFor()
    await shot('search-empty')

    // The narrowest open media bin: nothing is cut off beside the shots of a long-titled source
    await page.setViewportSize({ width: 1280, height: 800 })
    try {
      await search.fill('lighthouse')
      await found.getByRole('button', { name: /^Speech/ }).click()
      const shots = monitor.getByRole('region', { name: 'Shots', exact: true })
      await detect(shots)
      const long = `Breakwater${'-and-breakwater'.repeat(12)} ${'with a very long description '.repeat(8)}`.trim()
      await elsewhere([{ op: 'add', startMs: 5000, endMs: 7000, text: long }])
      await shots.getByText(long, { exact: true }).waitFor()
      expect(await clipped(found)).toEqual([])
      expect(await clipped(shots)).toEqual([])
      await shot('narrow')
    } finally { await page.setViewportSize({ width: 1600, height: 1000 }) }
    expect(await saved(cutId)).toEqual(before)

    // A caption of another timeline closes this editor and shows that timeline
    await found.getByRole('button', { name: /Night at the lighthouse/ }).click()
    await expect.poll(() => editor.count()).toBe(0)
    await page.getByRole('region', { name: /^Timeline Second cut,/ }).waitFor()
    expect(errors).toEqual([])
  }, 60_000)
})
