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

// RFC 0058 2.1: roll, slip and slide with a crossfade and linked captions. A drag of any length is one revision and one
// undo, stops at the material it has, and gives way to a revision that arrives while the pointer is down.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-coordinated-trims')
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
  await page.getByRole('region', { name: /^Timeline Trim cut,/ }).getByText(/clips · /).click()
  await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Trim cut', exact: true })
  await editor.getByRole('group', { name: 'Video lane', exact: true }).waitFor()
  return editor
}
/** A new timeline per test, so its editor starts with a clean draft and default browser state */
async function openCut(doc: TimelineDoc): Promise<Locator> {
  const open = page.getByRole('button', { name: 'Close editor', exact: true })
  if (await open.count()) await open.click()
  if (timelineId) await apply([{ op: 'node.delete', nodeId: timelineId }])
  timelineId = (await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Trim cut', x: 700, y: 160, content: { timelineFrom: [nodeIds.shot1!] } }])).idMap.cut!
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

/** B enters over the last second of A; each shot comes from the middle of a 10 s source and holds a caption */
const cut = (): TimelineDoc => ({
  version: 1,
  tracks: [{ id: 'main', kind: 'video', muted: false, volume: 1, clips: [
    clip('A', 'shot1', 0, 2000, 6000), clip('B', 'shot2', 3000, 2000, 7000, { transitionIn: { kind: 'crossfade', durationMs: 1000 } }), clip('C', 'shot3', 8000, 2000, 5000),
  ] }],
  textTracks: [{ id: 'text', hidden: false, clips: [text('tA', 1000), text('tB', 5000), text('tC', 9500)] }],
})
const original = ['0 2000-6000', '3000 2000-7000 ~1000', '8000 2000-5000']
const tool = (editor: Locator, name: string) => editor.getByRole('group', { name: 'Trim tools', exact: true }).getByRole('button', { name, exact: true })
async function press(editor: Locator, atMs: number, y = 32) {
  const lane = (await editor.getByRole('group', { name: 'Video lane', exact: true }).boundingBox())!
  await page.mouse.move(lane.x + px(atMs), lane.y + y)
  await page.mouse.down()
  return { move: (ms: number) => page.mouse.move(lane.x + px(atMs + ms), lane.y + y, { steps: 6 }) }
}
/** Goes past the goal and back in many moves; Alt keeps snapping out of the distance */
async function drag(editor: Locator, atMs: number, deltaMs: number) {
  await page.keyboard.down('Alt')
  const pointer = await press(editor, atMs)
  await pointer.move(deltaMs / 2)
  await pointer.move(deltaMs * 1.2)
  await pointer.move(deltaMs)
  return async () => { await page.mouse.up(); await page.keyboard.up('Alt') }
}

describe.skipIf(!ready)('Timeline coordinated trims', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-coordinated-trims-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'vis-coordinated-trims-e2e', secretStore: createMemorySecretStore(), runtimes: {}, providers: [], defaults: {} })
    const spaceId = daemon.spaces.create('Coordinated trims acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const video = join(dir, 'shot.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=10', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-g', '30', '-pix_fmt', 'yuv420p', video], { shell: false, windowsHide: true })
    const shot = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(video), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 10_000, fps: 30 }).assetVersionId
    const { idMap } = await apply([
      ...[1, 2, 3].map(index => ({ op: 'node.create' as const, tempId: `shot${index}`, kind: 'video' as const, title: `Trim shot ${index}`, x: 40, y: 40 + index * 180, content: { assetVersionId: shot } })),
    ])
    for (const key of ['shot1', 'shot2', 'shot3']) { nodeIds[key] = idMap[key]!; versions[key] = shot }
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

  it('rolls, slips and slides beside a crossfade, each drag as one revision and one undo', async () => {
    const editor = await openCut(cut())
    const before = await saved()
    await page.keyboard.press('n')
    expect(await tool(editor, 'Roll tool').getAttribute('aria-pressed')).toBe('true')
    // Just inside C: its In edge is the cut
    let release = await drag(editor, 8050, 1000)
    await editor.getByText(/^Roll tool \+00:01\.00/).waitFor()
    // Previews never reach the server
    expect(await saved()).toEqual(before)
    await page.screenshot({ path: join(screenshots, 'roll.png'), animations: 'disabled' })
    await release()
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 2000-8000 ~1000', '9000 3000-5000'])
    // C now starts later, but nothing on screen moved, so its caption stays
    expect(await captions()).toEqual([1000, 5000, 9500])
    await undoesInOneStep(editor, before)

    // The Out edge of B is the same cut
    const again = await saved()
    release = await drag(editor, 7950, -1000)
    await release()
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 2000-6000 ~1000', '7000 1000-5000'])
    await undoesInOneStep(editor, again)

    await page.keyboard.press('u')
    const sliding = await saved()
    release = await drag(editor, 6000, 500)
    await page.screenshot({ path: join(screenshots, 'slide.png'), animations: 'disabled' })
    await release()
    await expect.poll(() => lines()).toEqual(['0 2000-6500', '3500 2000-7000 ~1000', '8500 2500-5000'])
    expect(await captions()).toEqual([1000, 5500, 9500])
    await undoesInOneStep(editor, sliding)

    // Dragging left pulls later source into view in the same place
    await page.keyboard.press('y')
    const slipping = await saved()
    release = await drag(editor, 6000, -1000)
    await release()
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 3000-8000 ~1000', '8000 2000-5000'])
    expect(await captions()).toEqual([1000, 5000, 9500])
    await undoesInOneStep(editor, slipping)
    expect(errors).toEqual([])
  }, 60_000)

  it('stops at the last source frame and says so', async () => {
    const editor = await openCut(cut())
    const before = await saved()
    await tool(editor, 'Slip tool').click()
    const release = await drag(editor, 6000, -5000)
    await editor.getByText(/^Slip tool \+00:03\.00 · Stopped at the last available frame/).waitFor()
    await release()
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 5000-10000 ~1000', '8000 2000-5000'])
    await notice(editor, 'Stopped at the last available frame')
    await undoesInOneStep(editor, before)
    expect(errors).toEqual([])
  }, 60_000)

  it('nudges one frame with the active tool and returns to Select with Escape', async () => {
    const editor = await openCut(cut())
    await editor.getByRole('button', { name: /^Trim shot 3,/ }).click()
    const before = await saved()
    // Select leaves the gapless main track alone, as before
    await page.keyboard.press('Alt+ArrowRight')
    await page.keyboard.press('n')
    await page.keyboard.press('Alt+ArrowRight')
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 2000-7033 ~1000', '8033 2033-5000'])
    await undoesInOneStep(editor, before)
    await page.keyboard.press('y')
    await page.keyboard.press('Alt+ArrowLeft')
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 2000-7000 ~1000', '8000 2033-5033'])
    // The first Escape leaves the tool, and only then does Escape drop the selection
    await page.keyboard.press('Escape')
    expect(await tool(editor, 'Select tool').getAttribute('aria-pressed')).toBe('true')
    expect(await editor.getByRole('button', { name: /^Trim shot 3,/ }).getAttribute('aria-selected')).toBe('true')
    expect(await editor.count()).toBe(1)
    expect(errors).toEqual([])
  }, 60_000)

  it('cancels a drag with Escape, and with a notice when another revision arrives', async () => {
    const editor = await openCut(cut())
    const before = await saved()
    await page.keyboard.press('u')
    let release = await drag(editor, 6000, 500)
    await page.keyboard.press('Escape')
    await release()
    expect(await saved()).toEqual(before)
    // Escape ended the drag, not the tool
    expect(await tool(editor, 'Slide tool').getAttribute('aria-pressed')).toBe('true')

    // An unedited draft adopts a newer revision without a conflict, so only the gesture can notice it
    release = await drag(editor, 6000, 500)
    const theirs = structuredClone(before.doc)
    theirs.tracks[0]!.clips[2]!.outMs = 4000
    await apply([{ op: 'timeline.set', slotId: before.slotId, expectedRevision: before.revision, doc: theirs }])
    await notice(editor, 'The timeline changed during the drag')
    await release()
    expect(await editor.getByRole('alert').count()).toBe(0)
    // The next edit builds on their revision; had the old drag been written, it would sit between the two
    await page.keyboard.press('n')
    release = await drag(editor, 8050, 500)
    await release()
    await expect.poll(() => lines()).toEqual(['0 2000-6000', '3000 2000-7500 ~1000', '8500 2500-4000'])
    expect(await revision()).toBe(before.revision + 2)
    expect(errors).toEqual([])
  }, 60_000)

  it('refuses without a neighbour, on a locked track and in a snapshot', async () => {
    const editor = await openCut(cut())
    const before = await saved()
    await page.keyboard.press('n')
    await (await drag(editor, 50, 500))()
    await notice(editor, 'This tool needs clips that touch')
    const lock = editor.getByRole('group', { name: 'Video', exact: true }).getByRole('button', { name: 'Lock track', exact: true })
    await lock.click()
    await page.keyboard.press('u')
    await (await drag(editor, 6000, 500))()
    await notice(editor, 'locked')
    await page.keyboard.press('Alt+ArrowRight')
    expect(await saved()).toEqual(before)
    await lock.click()

    await admin.call('timeline.snapshotCreate', { requestId: crypto.randomUUID(), slotId: before.slotId, name: 'Before trims', doc: before.doc })
    await editor.getByRole('button', { name: /^Snapshots/ }).click()
    await editor.getByRole('listitem', { name: 'Before trims', exact: true }).getByRole('button', { name: 'Compare', exact: true }).click()
    await editor.getByRole('region', { name: 'A/B compare', exact: true }).waitFor()
    expect(await tool(editor, 'Slide tool').isDisabled()).toBe(true)
    expect(await editor.getByRole('button', { name: 'Extract', exact: true }).isDisabled()).toBe(true)
    await (await drag(editor, 6000, 500))()
    for (const key of ['w', 'd', ';', "'", 'Alt+ArrowRight']) await page.keyboard.press(key)
    await editor.getByRole('button', { name: 'Exit compare', exact: true }).click()
    expect(await saved()).toEqual(before)
    expect(errors).toEqual([])
  }, 60_000)
})
