import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type CanvasOp, type NodeView, type TimelineDoc } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// Issues #27–#29 acceptance: markers with M and 8 px snap, beat detection with its waveform overlay and one-step
// import, and library audio added from the media bin through the real editor and studiod.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-timeline-markers')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
let shotAsset: string
let clickAsset: string
let libraryAsset: string
const reviewAssets: Record<string, string> = {}
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')!
function document(node: NodeView): TimelineDoc {
  const content = main(node).content
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  return content.doc
}

describe.skipIf(!ready)('Timeline markers, beats and library audio (issues #27–#29)', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-markers-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'markers-e2e', runtimes: {}, secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { video: { provider: 'mock' } },
    })
    spaceId = daemon.spaces.create('Markers acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const shot = join(dir, 'shot.webm')
    const click = join(dir, 'click.wav')
    const song = join(dir, 'song.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=8', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', shot], { shell: false, windowsHide: true })
    // 120 BPM: a 10 ms 2 kHz click every 500 ms for 8 s
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.8*sin(2*PI*2000*t)\\,0):s=44100:d=8', click], { shell: false, windowsHide: true })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100:duration=3', song], { shell: false, windowsHide: true })
    const space = daemon.spaces.get(spaceId)!
    shotAsset = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(shot), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 8000, fps: 30 }).assetVersionId
    clickAsset = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(click), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 8000 }).assetVersionId
    // Only in the library: no canvas node shows it, so adding it has to create one
    libraryAsset = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(song), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 3000, displayName: 'Library song' }).assetVersionId
    // Review regressions: one unused library item per case, so each case starts without a canvas node
    for (const title of ['Double song', 'Refused song', 'Drag song', 'Pending song']) {
      reviewAssets[title] = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(song), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 3000, displayName: title }).assetVersionId
    }
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
  })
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

  it('adds markers with M, snaps clips to them, imports beats in one undo step and adds library audio', async () => {
    const media = await apply([
      { op: 'node.create', tempId: 'shot', kind: 'video', title: 'Wide shot', x: 40, y: 40, content: { assetVersionId: shotAsset } },
      { op: 'node.create', tempId: 'click', kind: 'audio', title: 'Click track', x: 40, y: 260, content: { assetVersionId: clickAsset } },
    ])
    const created = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Beat cut', x: 700, y: 160, content: { timelineFrom: [media.idMap.shot!, media.idMap.click!] } }])
    const liveDoc = async () => document((await nodes()).find(node => node.nodeId === created.idMap.cut)!)
    const initial = await liveDoc()
    expect('markers' in initial).toBe(false)
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Beat cut,/ }).getByText('2 clips · 00:08', { exact: true }).click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Beat cut', exact: true })
    const area = editor.getByRole('application', { name: 'Timeline', exact: true })
    const music = editor.getByRole('group', { name: 'Music', exact: true })
    const clip = music.getByRole('button', { name: /^Click track,/ })
    await clip.waitFor()

    // M at the playhead adds one cue marker; typing m into the media search adds nothing
    const ruler = area.locator('.vis-tl-ruler')
    const rulerBox = (await ruler.boundingBox())!
    await page.mouse.click(rulerBox.x + 168 + 180, rulerBox.y + 12)
    await page.keyboard.press('m')
    await expect.poll(async () => (await liveDoc()).markers?.length ?? 0).toBe(1)
    const cue = (await liveDoc()).markers![0]!
    expect(cue).toMatchObject({ kind: 'cue' })
    expect(Math.abs(cue.timeMs - 3000)).toBeLessThan(150)
    const search = editor.getByRole('searchbox', { name: 'Search media', exact: true })
    await search.fill('m')
    await page.keyboard.press('m')
    await expect.poll(() => search.inputValue()).toBe('mm')
    await search.fill('')
    expect((await liveDoc()).markers).toHaveLength(1)
    const pin = area.getByRole('button', { name: /^Marker \d\d:\d\d\.\d\d$/ })
    await pin.waitFor()

    // Move the playhead away, then drag the clip so its start lands 4 px past the marker: Snap pulls it onto the cue
    await page.mouse.click(rulerBox.x + 168 + 2, rulerBox.y + 12)
    const clipBox = (await clip.boundingBox())!
    const pinBox = (await pin.boundingBox())!
    const markerX = pinBox.x + pinBox.width / 2
    const grabX = clipBox.x + 40
    await page.mouse.move(grabX, clipBox.y + clipBox.height / 2)
    await page.mouse.down()
    for (let step = 1; step <= 10; step++) await page.mouse.move(grabX + (markerX + 4 - clipBox.x) * step / 10, clipBox.y + clipBox.height / 2)
    await page.mouse.up()
    await expect.poll(async () => (await liveDoc()).tracks.find(track => track.kind === 'audio')!.clips[0]!.startMs).toBe(cue.timeMs)
    await page.screenshot({ path: join(screenshots, 'marker-snap.png'), animations: 'disabled' })
    // Each step undoes alone: the move, then the marker, back to a document without the field
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await liveDoc()).tracks.find(track => track.kind === 'audio')!.clips[0]!.startMs).toBe(0)
    await page.keyboard.press('Control+z')
    await expect.poll(async () => 'markers' in await liveDoc()).toBe(false)

    // The marker editor names, moves and deletes a cue; Escape closes it without closing the editor
    await page.keyboard.press('Control+Shift+z')
    await expect.poll(async () => (await liveDoc()).markers?.length ?? 0).toBe(1)
    await area.getByRole('button', { name: /^Marker / }).click()
    const popover = editor.getByRole('dialog', { name: 'Marker', exact: true })
    await popover.getByRole('textbox', { name: 'Name', exact: true }).fill('Drop')
    await popover.getByRole('textbox', { name: 'Name', exact: true }).press('Enter')
    await expect.poll(async () => (await liveDoc()).markers?.[0]?.label).toBe('Drop')
    await page.keyboard.press('Escape')
    await expect.poll(() => popover.count()).toBe(0)
    await editor.waitFor()

    // Detect beats on the click track: 120 BPM, ticks over its waveform, then Apply beats is one undo step
    await clip.click()
    const inspector = editor.getByRole('complementary', { name: 'Clip', exact: true })
    await inspector.getByRole('button', { name: 'Detect beats', exact: true }).click()
    await inspector.getByText(/^120 BPM · 1\d beats/).waitFor({ timeout: 15_000 })
    await clip.getByRole('img', { name: 'Beats', exact: true }).waitFor()
    const beforeBeats = await liveDoc()
    await inspector.getByRole('button', { name: 'Apply beats to markers', exact: true }).click()
    await expect.poll(async () => (await liveDoc()).markers?.filter(marker => marker.kind === 'beat').length ?? 0).toBeGreaterThanOrEqual(15)
    const withBeats = await liveDoc()
    const beats = withBeats.markers!.filter(marker => marker.kind === 'beat').map(marker => marker.timeMs)
    for (const beat of beats) expect(Math.min(beat % 500, 500 - beat % 500)).toBeLessThanOrEqual(20)
    expect(withBeats.markers!.filter(marker => marker.kind === 'cue')).toEqual(beforeBeats.markers)
    expect(withBeats.tracks).toEqual(beforeBeats.tracks)
    await page.screenshot({ path: join(screenshots, 'beats-applied.png'), animations: 'disabled' })
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await liveDoc()).markers).toEqual(beforeBeats.markers)
    // The Apply result belongs to the click track: selecting another clip withdraws it
    await editor.getByRole('group', { name: 'Video', exact: true }).getByRole('button', { name: /^Wide shot,/ }).click()
    await expect.poll(() => inspector.getByText(/^Added \d+ beat markers/).count()).toBe(0)

    // Library audio: the asset has no canvas node yet, so adding it creates one and pins the clip to it
    const bin = editor.getByRole('complementary', { name: 'Media bin', exact: true })
    await bin.getByRole('button', { name: 'Audio', exact: true }).click()
    await bin.getByRole('button', { name: 'Library', exact: true }).click()
    await bin.getByRole('searchbox', { name: 'Search media', exact: true }).fill('song')
    await bin.getByRole('listitem').filter({ hasText: 'Library song' }).waitFor()
    await bin.getByRole('button', { name: 'Add Library song to the timeline', exact: true }).click()
    await expect.poll(async () => (await liveDoc()).tracks.flatMap(track => track.clips).filter(candidate => candidate.source.assetVersionId === libraryAsset).length).toBe(1)
    const added = (await liveDoc()).tracks.flatMap(track => track.clips).find(candidate => candidate.source.assetVersionId === libraryAsset)!
    const node = (await nodes()).find(candidate => candidate.nodeId === added.source.nodeId)!
    expect(node).toMatchObject({ kind: 'audio', title: 'Library song' })
    expect(main(node).content).toMatchObject({ type: 'asset', assetVersionId: libraryAsset })
    expect(added).toMatchObject({ inMs: 0, outMs: 3000 })
    await bin.getByRole('listitem').filter({ hasText: 'Library song' }).getByLabel('On canvas').waitFor()
    // Adding it again reuses that node instead of placing a second copy on the canvas
    await bin.getByRole('button', { name: 'Add Library song to the timeline', exact: true }).click()
    await expect.poll(async () => (await liveDoc()).tracks.flatMap(track => track.clips).filter(candidate => candidate.source.assetVersionId === libraryAsset).length).toBe(2)
    const holders = (await nodes()).filter(candidate => candidate.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset' && slot.content.assetVersionId === libraryAsset))
    expect(holders.map(candidate => candidate.nodeId)).toEqual([added.source.nodeId])
    await page.screenshot({ path: join(screenshots, 'library-audio.png'), animations: 'disabled' })

    // Drag from the library onto the free part of the music track
    const lane = music.getByRole('group', { name: 'Music lane', exact: true })
    const before = (await liveDoc()).tracks.flatMap(track => track.clips).length
    await bin.getByRole('listitem').filter({ hasText: 'Library song' }).dragTo(lane, { targetPosition: { x: 168 + 60 * 10, y: 20 } })
    await expect.poll(async () => (await liveDoc()).tracks.flatMap(track => track.clips).length).toBe(before + 1)
    expect(errors).toEqual([])
  }, 90_000)

  // Review P1 #1–#3 and P2: one add per gesture, one node per version across a pending drop and click, no orphan node
  // for a refused add, the On canvas badge after a drag, and an untouched Time field that keeps an off-frame cue
  const holders = async (assetVersionId: string) => (await nodes()).filter(candidate => candidate.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset' && slot.content.assetVersionId === assetVersionId))
  async function openCut(view: Page, title: string) {
    const media = await apply([
      { op: 'node.create', tempId: 'shot', kind: 'video', title: `${title} shot`, x: 40, y: 1200, content: { assetVersionId: shotAsset } },
      { op: 'node.create', tempId: 'click', kind: 'audio', title: `${title} click`, x: 40, y: 1420, content: { assetVersionId: clickAsset } },
    ])
    const created = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title, x: 700, y: 1300, content: { timelineFrom: [media.idMap.shot!, media.idMap.click!] } }])
    await view.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await view.getByRole('region', { name: new RegExp(`^Timeline ${title},`) }).getByText('2 clips · 00:08', { exact: true }).click()
    await view.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = view.getByRole('dialog', { name: title, exact: true })
    const bin = editor.getByRole('complementary', { name: 'Media bin', exact: true })
    await bin.getByRole('button', { name: 'Audio', exact: true }).click()
    await bin.getByRole('button', { name: 'Library', exact: true }).click()
    const card = (name: string) => bin.getByRole('listitem').filter({ hasText: name })
    const lane = editor.getByRole('group', { name: 'Music', exact: true }).getByRole('group', { name: 'Music lane', exact: true })
    const clipsOf = async (assetVersionId: string) => document((await nodes()).find(candidate => candidate.nodeId === created.idMap.cut)!).tracks.flatMap(track => track.clips).filter(candidate => candidate.source.assetVersionId === assetVersionId)
    return { editor, bin, card, lane, clipsOf, cut: created.idMap.cut! }
  }

  async function freshPage() {
    const view = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    view.setDefaultTimeout(5000)
    view.on('pageerror', error => errors.push(error.message))
    view.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    return view
  }

  it('review fixes: one add per double click, no orphan node on refusal, live On canvas badge and a stable cue time', async () => {
    const page = await freshPage()
    try {
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    const { editor, card, lane, clipsOf, cut } = await openCut(page, 'Review cut')
    await card('Double song').waitFor()

    // P1 #1: a double click on + adds exactly one clip
    await card('Double song').getByRole('button', { name: 'Add Double song to the timeline', exact: true }).dblclick({ delay: 110 })
    await expect.poll(async () => (await clipsOf(reviewAssets['Double song']!)).length).toBe(1)
    await page.waitForTimeout(800)
    expect(await clipsOf(reviewAssets['Double song']!)).toHaveLength(1)
    expect(await holders(reviewAssets['Double song']!)).toHaveLength(1)

    // P1 #3: a drop onto the occupied click track is refused before any node exists
    const before = (await nodes()).length
    await card('Refused song').dragTo(lane, { targetPosition: { x: 60 * 2, y: 20 } })
    await editor.getByText('Clips on the same track cannot overlap', { exact: true }).first().waitFor()
    await page.waitForTimeout(500)
    expect(await holders(reviewAssets['Refused song']!)).toHaveLength(0)
    expect((await nodes()).length).toBe(before)

    // P2: a successful drag shows On canvas without a click add
    await card('Drag song').dragTo(lane, { targetPosition: { x: 60 * 10, y: 20 } })
    await expect.poll(async () => (await clipsOf(reviewAssets['Drag song']!)).length).toBe(1)
    await card('Drag song').getByLabel('On canvas', { exact: true }).waitFor()

    // P2: an off-frame cue keeps its time when the Time field is only focused and left
    const area = editor.getByRole('application', { name: 'Timeline', exact: true })
    const ruler = (await area.locator('.vis-tl-ruler').boundingBox())!
    await page.mouse.click(ruler.x + 168 + 190, ruler.y + 12)
    await page.keyboard.press('m')
    const markers = async () => document((await nodes()).find(candidate => candidate.nodeId === cut)!).markers
    await expect.poll(async () => (await markers())?.length ?? 0).toBe(1)
    // Typed seconds keep their milliseconds: 3.25 s is 3250 ms, between two frames at 30 fps
    await area.getByRole('button', { name: /^Marker / }).click()
    const popover = editor.getByRole('dialog', { name: 'Marker', exact: true })
    const time = popover.getByRole('textbox', { name: 'Time', exact: true })
    await time.fill('3.25')
    await time.press('Enter')
    await expect.poll(async () => (await markers())?.[0]?.timeMs).toBe(3250)
    await page.keyboard.press('Escape')
    await expect.poll(() => popover.count()).toBe(0)
    // Focusing the untouched field and tabbing away must not round the cue to a frame (3233 ms)
    await area.getByRole('button', { name: /^Marker / }).click()
    await time.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Escape')
    await page.waitForTimeout(600)
    expect((await markers())?.[0]?.timeMs).toBe(3250)
    await page.screenshot({ path: join(screenshots, 'review-fixes.png'), animations: 'disabled' })
    } finally {
      await page.close()
    }
    expect(errors).toEqual([])
  }, 90_000)

  it('review fix P1 #2: a pending drop and a click on the same library item create one canvas node', async () => {
    const view = await freshPage()
    const held: (string | Buffer)[] = []
    let forward: ((message: string | Buffer) => void) | undefined
    try {
      // Hold the library node creation on this page's socket, as on a slow connection
      await view.routeWebSocket(/\/ws(?:\?|$)/, route => {
        const server = route.connectToServer()
        forward = message => server.send(message)
        route.onMessage(message => {
          const request = JSON.parse(String(message))
          if (request.method === 'canvas.apply' && request.params?.ops?.[0]?.tempId === 'library-audio') held.push(message)
          else server.send(message)
        })
      })
      await view.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
      const { card, lane, clipsOf } = await openCut(view, 'Pending cut')
      const asset = reviewAssets['Pending song']!
      await card('Pending song').waitFor()
      await card('Pending song').dragTo(lane, { targetPosition: { x: 60 * 10, y: 20 } })
      await expect.poll(() => held.length).toBe(1)
      // The + is still enabled while the drop waits; a double click on it joins the pending creation
      await card('Pending song').getByRole('button', { name: 'Add Pending song to the timeline', exact: true }).dblclick({ delay: 110 })
      await view.waitForTimeout(500)
      expect(held).toHaveLength(1)
      for (const message of held.splice(0)) forward!(message)
      // One clip per gesture (the drop and the double click), both pinned to the one node
      await expect.poll(async () => (await clipsOf(asset)).length).toBe(2)
      await view.waitForTimeout(800)
      const clips = await clipsOf(asset)
      expect(clips).toHaveLength(2)
      const owners = await holders(asset)
      expect(owners).toHaveLength(1)
      expect(new Set(clips.map(candidate => candidate.source.nodeId))).toEqual(new Set([owners[0]!.nodeId]))
      await view.screenshot({ path: join(screenshots, 'pending-library-add.png'), animations: 'disabled' })
    } finally {
      await view.close()
    }
    expect(errors).toEqual([])
  }, 90_000)
})
