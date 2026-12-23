import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, NodeView, TimelineClip, TimelineDoc } from '@vis/protocol'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 2.1: marks in the source monitor and on the timeline drive insert, overwrite, lift and extract. Every command
// is one revision and one undo, and keys pressed in the source monitor never edit the timeline.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-three-point')
// The editor opens at 60 px per second, so 6 px are 100 ms
const px = (ms: number) => ms * 60 / 1000
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let timelineId = ''
const nodeIds: Record<string, string> = {}
const versions: Record<string, string> = {}
const errors: string[] = []
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
async function saved() {
  const node: NodeView = (await admin.call('canvas.get', {})).nodes.find(node => node.nodeId === timelineId)!
  const slot = node.slots.find(slot => slot.slotKey === 'main')!
  if (slot.content.type !== 'timeline') throw new Error('Expected a timeline document')
  return { doc: slot.content.doc, revision: slot.revision, slotId: slot.slotId }
}
const revision = async () => (await saved()).revision
const trackOf = (doc: TimelineDoc, id: string) => doc.tracks.find(track => track.id === id)!
/** Clips as start in-out, then ~transition */
const lines = async (id = 'main') => trackOf((await saved()).doc, id).clips.map(clip => `${clip.startMs} ${clip.inMs}-${clip.outMs}${clip.transitionIn ? ` ~${clip.transitionIn.durationMs}` : ''}`)
const captions = async () => (await saved()).doc.textTracks?.[0]?.clips.map(clip => clip.startMs)
const clip = (id: string, source: string, startMs: number, inMs: number, outMs: number, over: Partial<TimelineClip> = {}): TimelineClip =>
  ({ id, source: { nodeId: nodeIds[source]!, assetVersionId: versions[source]! }, startMs, inMs, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...over })
const text = (id: string, startMs: number) => ({ id, startMs, durationMs: 500, text: id, style: { preset: 'subtitle' as const }, fadeInMs: 0, fadeOutMs: 0 })

async function openEditor(): Promise<Locator> {
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await page.getByRole('region', { name: /^Timeline Three-point cut,/ }).getByText(/clips · /).click()
  await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Three-point cut', exact: true })
  await editor.getByRole('group', { name: 'Video lane', exact: true }).waitFor()
  return editor
}
/** A new timeline per test, so its editor starts with a clean draft and default browser state */
async function openCut(doc: TimelineDoc): Promise<Locator> {
  const open = page.getByRole('button', { name: 'Close editor', exact: true })
  if (await open.count()) await open.click()
  if (timelineId) await apply([{ op: 'node.delete', nodeId: timelineId }])
  timelineId = (await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Three-point cut', x: 700, y: 160, content: { timelineFrom: [nodeIds.shot1!] } }])).idMap.cut!
  const { slotId, revision } = await saved()
  await apply([{ op: 'timeline.set', slotId, expectedRevision: revision, doc }])
  return openEditor()
}
/** One edit is one revision: the next one is exactly +1, and one undo brings the document back */
async function undoesInOneStep(editor: Locator, before: { doc: TimelineDoc; revision: number }) {
  await expect.poll(revision).toBe(before.revision + 1)
  await editor.getByText('Saved', { exact: true }).waitFor()
  expect(await revision()).toBe(before.revision + 1)
  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await saved()).doc).toEqual(before.doc)
  expect(await revision()).toBe(before.revision + 2)
}
const notice = (editor: Locator, message: string) => editor.getByRole('status').filter({ hasText: message }).waitFor()

/** Shots of 4, 5 and 3 s from the middle of 10 s sources, 9 s of music and a caption in each shot */
const cut = (): TimelineDoc => ({
  version: 1,
  tracks: [
    { id: 'main', kind: 'video', muted: false, volume: 1, clips: [clip('A', 'shot1', 0, 2000, 6000), clip('B', 'shot2', 4000, 2000, 7000), clip('C', 'shot3', 9000, 2000, 5000)] },
    { id: 'music', kind: 'audio', muted: false, volume: 1, clips: [clip('M', 'tone', 0, 0, 9000)] },
    { id: 'effects', kind: 'audio', muted: false, volume: 1, clips: [] },
  ],
  textTracks: [{ id: 'text', hidden: false, clips: [text('tA', 1000), text('tB', 5000), text('tC', 10_000)] }],
})
const sourceMonitor = (editor: Locator) => editor.getByRole('tabpanel', { name: /^Source monitor: / })
const tab = (editor: Locator, name: 'Source' | 'Timeline') => editor.getByRole('tab', { name, exact: true })
const playhead = (editor: Locator) => editor.getByLabel('Playback position', { exact: true }).inputValue()
async function openSource(editor: Locator, title: string) {
  await editor.getByRole('button', { name: `Open in source monitor: ${title}`, exact: true }).click()
  const monitor = sourceMonitor(editor)
  await monitor.waitFor()
  return monitor
}
async function markSource(monitor: Locator, inMs: number, outMs: number) {
  const position = monitor.getByRole('slider', { name: 'Source position', exact: true })
  await expect.poll(() => position.isEnabled()).toBe(true)
  await position.fill(String(inMs))
  await page.keyboard.press('i')
  await position.fill(String(outMs))
  await page.keyboard.press('o')
}
/** Moves the playhead with the ruler, which stays usable while the source covers the preview */
async function seek(editor: Locator, ms: number) {
  const lane = (await editor.getByRole('group', { name: 'Video lane', exact: true }).boundingBox())!
  const ruler = (await editor.locator('.vis-tl-ruler').boundingBox())!
  await page.mouse.click(lane.x + px(ms), ruler.y + 20)
}
async function markSequence(editor: Locator, inMs: number, outMs: number) {
  await seek(editor, inMs)
  await page.keyboard.press('i')
  await seek(editor, outMs)
  await page.keyboard.press('o')
}

describe.skipIf(!ready)('Timeline three-point edits', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-three-point-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'vis-three-point-e2e', secretStore: createMemorySecretStore(), runtimes: {}, providers: [], defaults: {} })
    const spaceId = daemon.spaces.create('Three-point acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const video = join(dir, 'shot.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=10', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-g', '30', '-pix_fmt', 'yuv420p', video], { shell: false, windowsHide: true })
    const shot = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(video), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 10_000, fps: 30 }).assetVersionId
    const tone = join(dir, 'tone.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=10', tone], { shell: false, windowsHide: true })
    versions.tone = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(tone), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 10_000 }).assetVersionId
    const { idMap } = await apply([
      ...[1, 2, 3].map(index => ({ op: 'node.create' as const, tempId: `shot${index}`, kind: 'video' as const, title: `Point shot ${index}`, x: 40, y: 40 + index * 180, content: { assetVersionId: shot } })),
      { op: 'node.create', tempId: 'tone', kind: 'audio', title: 'Point tone', x: 40, y: 800, content: { assetVersionId: versions.tone } },
    ])
    for (const key of ['shot1', 'shot2', 'shot3']) { nodeIds[key] = idMap[key]!; versions[key] = shot }
    nodeIds.tone = idMap.tone!
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    // Reduced motion: the opening scale would shift every pointer position by a pixel or two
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

  it('marks a source, inserts it at the playhead as one revision and keeps source keys off the timeline', async () => {
    const editor = await openCut(cut())
    const preview = editor.getByRole('group', { name: 'Preview', exact: true })
    expect(await editor.getByRole('tab').count()).toBe(0)
    await editor.getByRole('button', { name: /^Point shot 2,/ }).click()
    await seek(editor, 2000)
    const monitor = await openSource(editor, 'Point shot 3')
    expect(await tab(editor, 'Source').getAttribute('aria-selected')).toBe('true')
    // The preview stays mounted behind the source, out of reach
    expect(await preview.evaluate(element => !!element.closest('[inert]'))).toBe(true)
    await expect.poll(() => monitor.evaluate(element => element === document.activeElement)).toBe(true)
    await markSource(monitor, 1000, 3000)
    await expect.poll(() => monitor.getByRole('status').textContent()).toContain('In 00:01.00')
    expect(await monitor.getByRole('status').textContent()).toContain('Out 00:03.00')
    // The timeline's own marks did not move
    expect(await editor.locator('.vis-tl-range-mark').count()).toBe(0)

    const before = await saved()
    for (const key of ['s', 'm', 'Delete', 'Backspace', ';', "'", 'n', 'Control+d', 'Alt+ArrowRight']) await page.keyboard.press(key)
    await page.keyboard.press('Home')
    await page.keyboard.press('Period')
    await expect.poll(async () => Number(await monitor.getByRole('slider', { name: 'Source position', exact: true }).inputValue())).toBe(33)
    // A real edit below comes one revision after this one, so nothing was queued by those keys either
    expect(await saved()).toEqual(before)
    expect(await playhead(editor)).toBe('00:02.00')
    expect(await editor.getByRole('button', { name: 'Select tool', exact: true }).getAttribute('aria-pressed')).toBe('true')
    expect(await editor.getByRole('button', { name: /^Point shot 2,/ }).getAttribute('aria-selected')).toBe('true')
    await page.screenshot({ path: join(screenshots, 'source-monitor.png'), animations: 'disabled' })

    await page.keyboard.press('w')
    await expect.poll(() => lines()).toEqual(['0 2000-4000', '2000 1000-3000', '4000 4000-6000', '6000 2000-7000', '11000 2000-5000'])
    expect(await captions()).toEqual([1000, 7000, 12_000])
    expect(await lines('music')).toEqual(['0 0-9000'])
    await expect.poll(() => playhead(editor)).toBe('00:04.00')
    const placed = trackOf((await saved()).doc, 'main').clips[1]!
    expect(await editor.locator(`[data-clip-id="${placed.id}"]`).getAttribute('aria-selected')).toBe('true')
    // The focus is still in the monitor, and undo and redo reach the edit from there
    expect(await monitor.evaluate(element => element.contains(document.activeElement))).toBe(true)
    const inserted = (await saved()).doc
    await undoesInOneStep(editor, before)
    await page.keyboard.press('Control+Shift+z')
    await expect.poll(async () => (await saved()).doc).toEqual(inserted)
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await saved()).doc).toEqual(before.doc)
    expect(await tab(editor, 'Source').getAttribute('aria-selected')).toBe('true')

    // Marks belong to the version: another source starts without them, and coming back finds them
    const tone = await openSource(editor, 'Point tone')
    await tone.getByRole('button', { name: 'Mark source In', exact: true }).waitFor()
    expect(await tone.getByRole('status').count()).toBe(0)
    const again = await openSource(editor, 'Point shot 3')
    await expect.poll(() => again.getByRole('status').textContent()).toContain('In 00:01.00')
    await page.keyboard.press('Alt+KeyX')
    await expect.poll(() => again.getByRole('status').count()).toBe(0)
    // Escape in the monitor goes back to the timeline and leaves the editor open
    await page.keyboard.press('Escape')
    await expect.poll(() => tab(editor, 'Timeline').getAttribute('aria-selected')).toBe('true')
    expect(await editor.count()).toBe(1)
    expect(errors).toEqual([])
  }, 60_000)

  it('returns to the timeline with Escape from outside the source monitor and keeps the marks', async () => {
    const editor = await openCut(cut())
    const selected = (name: 'Source' | 'Timeline') => tab(editor, name).getAttribute('aria-selected')
    const monitor = await openSource(editor, 'Point shot 3')
    await markSource(monitor, 1000, 3000)
    // Placing the playhead is the usual next step, and it takes the focus out of the monitor
    await seek(editor, 2000)
    expect(await monitor.evaluate(element => element.contains(document.activeElement))).toBe(false)
    expect(await selected('Source')).toBe('true')
    await page.keyboard.press('Escape')
    await expect.poll(() => selected('Timeline')).toBe('true')
    expect(await editor.count()).toBe(1)

    // The arrow keys leave the focus on the tab. A tool and a selection take Escape before the monitor does
    await editor.getByRole('button', { name: /^Point shot 2,/ }).click()
    await page.keyboard.press('y')
    await tab(editor, 'Timeline').focus()
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => selected('Source')).toBe('true')
    await page.keyboard.press('Escape')
    await expect.poll(() => editor.getByRole('button', { name: 'Select tool', exact: true }).getAttribute('aria-pressed')).toBe('true')
    expect(await selected('Source')).toBe('true')
    await page.keyboard.press('Escape')
    await expect.poll(() => editor.getByRole('button', { name: /^Point shot 2,/ }).getAttribute('aria-selected')).toBe('false')
    expect(await selected('Source')).toBe('true')
    await page.keyboard.press('Escape')
    await expect.poll(() => selected('Timeline')).toBe('true')
    expect(await editor.count()).toBe(1)

    const again = await openSource(editor, 'Point shot 3')
    await expect.poll(() => again.getByRole('status').textContent()).toContain('In 00:01.00')
    expect(await again.getByRole('status').textContent()).toContain('Out 00:03.00')
    // With nothing left to leave, Escape still closes the editor
    await page.keyboard.press('Escape')
    await expect.poll(() => selected('Timeline')).toBe('true')
    await page.keyboard.press('Escape')
    await expect.poll(() => editor.count()).toBe(0)
    expect(errors).toEqual([])
  }, 60_000)

  it('plays the source on its own and gives the monitor back when the sequence plays', async () => {
    const editor = await openCut(cut())
    const monitor = await openSource(editor, 'Point shot 1')
    await expect.poll(() => monitor.getByRole('button', { name: 'Play source', exact: true }).isEnabled()).toBe(true)
    await page.keyboard.press('Space')
    await monitor.getByRole('button', { name: 'Pause source', exact: true }).waitFor()
    await expect.poll(async () => Number(await monitor.getByRole('slider', { name: 'Source position', exact: true }).inputValue())).toBeGreaterThan(100)
    expect(await playhead(editor)).toBe('00:00.00')
    await page.keyboard.press('k')
    await monitor.getByRole('button', { name: 'Play source', exact: true }).waitFor()
    // Outside the monitor the same key plays the sequence, which must not run behind the source
    await editor.getByRole('button', { name: /^Point shot 1, 00/ }).first().click()
    await page.keyboard.press('Space')
    await expect.poll(() => tab(editor, 'Timeline').getAttribute('aria-selected')).toBe('true')
    await page.keyboard.press('k')
    // The arrow keys move between the tabs
    await tab(editor, 'Timeline').focus()
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => tab(editor, 'Source').getAttribute('aria-selected')).toBe('true')
    expect(errors).toEqual([])
  }, 60_000)

  it('overwrites, extracts and lifts a marked range, each as one revision and one undo', async () => {
    const editor = await openCut(cut())
    const before = await saved()
    // Four marks that disagree: 7 s of timeline against 2 s of source
    const monitor = await openSource(editor, 'Point shot 3')
    await markSource(monitor, 1000, 3000)
    await tab(editor, 'Timeline').click()
    await markSequence(editor, 3000, 10_000)
    await page.keyboard.press('d')
    await expect.poll(() => lines()).toEqual(['0 2000-5000', '3000 1000-8000', '10000 3000-5000'])
    expect(await captions()).toEqual([1000, 10_000])
    await notice(editor, 'the source Out was ignored')
    expect(await editor.locator('.vis-tl-range-mark').count()).toBe(0)
    await expect.poll(() => playhead(editor)).toBe('00:10.00')
    await undoesInOneStep(editor, before)

    await markSequence(editor, 3000, 5000)
    const extracting = await saved()
    await page.keyboard.press("'")
    await expect.poll(() => lines()).toEqual(['0 2000-5000', '3000 3000-7000', '7000 2000-5000'])
    expect(await captions()).toEqual([1000, 3000, 8000])
    await expect.poll(() => playhead(editor)).toBe('00:03.00')
    expect(await editor.locator('.vis-tl-range-mark').count()).toBe(0)
    await undoesInOneStep(editor, extracting)

    // The main track is the picture target, so only the targeted music lifts; the marks and the playhead stay
    await markSequence(editor, 5000, 7000)
    const lifting = await saved()
    await page.keyboard.press(';')
    await expect.poll(() => lines('music')).toEqual(['0 0-5000', '7000 7000-9000'])
    expect(await lines()).toEqual(['0 2000-6000', '4000 2000-7000', '9000 2000-5000'])
    expect(await editor.locator('.vis-tl-range-mark').count()).toBe(2)
    expect(await playhead(editor)).toBe('00:07.00')
    await undoesInOneStep(editor, lifting)
    expect(errors).toEqual([])
  }, 60_000)

  it('explains refusals in words and changes nothing', async () => {
    const editor = await openCut(cut())
    const before = await saved()
    const command = (name: string) => editor.getByRole('group', { name: 'Three-point edits', exact: true }).getByRole('button', { name, exact: true })
    await command('Insert').click()
    await notice(editor, 'Open a source from the media bin first')
    await command('Extract').click()
    await notice(editor, 'Mark In and Out on the timeline first')
    await markSequence(editor, 1000, 2000)
    const track = (name: string) => editor.getByRole('group', { name, exact: true })
    await track('Music').getByRole('button', { name: 'Target track', exact: true }).click()
    await command('Lift').click()
    await notice(editor, 'The main video track cannot have a gap')
    await openSource(editor, 'Point tone')
    await command('Overwrite').click()
    await notice(editor, 'No target track')
    // A locked target refuses through the guard every edit passes
    await track('Video').getByRole('button', { name: 'Lock track', exact: true }).click()
    const monitor = await openSource(editor, 'Point shot 1')
    await expect.poll(() => monitor.getByRole('button', { name: 'Play source', exact: true }).isEnabled()).toBe(true)
    await page.keyboard.press('d')
    await notice(editor, 'locked')
    await command('Extract').click()
    await notice(editor, 'locked')
    expect(await saved()).toEqual(before)
    // Letters typed into a field stay text
    await editor.getByRole('textbox', { name: 'Timeline title', exact: true }).focus()
    await page.keyboard.press('d')
    await track('Video').getByRole('button', { name: 'Lock track', exact: true }).click()
    expect(await saved()).toEqual(before)
    expect(errors).toEqual([])
  }, 60_000)

  it('keeps targets across a reload, but neither marks nor the tool', async () => {
    let editor = await openCut(cut())
    const target = (name: string) => editor.getByRole('group', { name, exact: true }).getByRole('button', { name: 'Target track', exact: true })
    const pressed = async () => Promise.all(['Video', 'Music', 'Sound effects'].map(name => target(name).getAttribute('aria-pressed')))
    expect(await pressed()).toEqual(['true', 'true', 'false'])
    // One target per kind: choosing the second audio track releases the first
    await target('Sound effects').click()
    expect(await pressed()).toEqual(['true', 'false', 'true'])
    await target('Video').click()
    expect(await pressed()).toEqual(['false', 'false', 'true'])
    await markSource(await openSource(editor, 'Point tone'), 1000, 2000)
    await tab(editor, 'Timeline').click()
    await page.keyboard.press('y')
    expect(await editor.getByRole('button', { name: 'Slip tool', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await seek(editor, 2000)
    await page.keyboard.press('w')
    await expect.poll(() => lines('effects')).toEqual(['2000 1000-2000'])
    await editor.getByText('Saved', { exact: true }).waitFor()

    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
    editor = await openEditor()
    expect(await pressed()).toEqual(['false', 'false', 'true'])
    expect(await editor.getByRole('button', { name: 'Select tool', exact: true }).getAttribute('aria-pressed')).toBe('true')
    expect(await editor.getByRole('tab').count()).toBe(0)
    const monitor = await openSource(editor, 'Point tone')
    await expect.poll(() => monitor.getByRole('button', { name: 'Mark source In', exact: true }).isEnabled()).toBe(true)
    expect(await monitor.getByRole('status').count()).toBe(0)

    // At 1280 px every control still has its own place
    await page.setViewportSize({ width: 1280, height: 800 })
    try {
      const toolbar = editor.locator('.vis-tl-toolbar')
      expect(await toolbar.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)
      const overlaps = await toolbar.evaluate(element => {
        const boxes = [...element.querySelectorAll('button, input')].map(control => control.getBoundingClientRect())
        return boxes.flatMap((a, i) => boxes.slice(i + 1).filter(b => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)).length
      })
      expect(overlaps).toBe(0)
      await page.screenshot({ path: join(screenshots, 'narrow.png'), animations: 'disabled' })
    } finally { await page.setViewportSize({ width: 1600, height: 1000 }) }
    expect(errors).toEqual([])
  }, 60_000)
})
