import { execFileSync, spawnSync } from 'node:child_process'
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

// Timeline handle hit targets (RFC 0024 UI spec 3.2).
// Verifies inward-only trim expansion, fade > trim > body priority, transition cut precedence,
// narrow 19-20 px clip usability, ruler cue marker + #78 comment pin access under the playhead,
// 5-button overlay track header fit, and coarse-pointer 32 px trim/fade targets.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
const ready = hasFfmpeg && existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-timeline-hit-targets')
const rid = () => crypto.randomUUID()

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let videoNodeId: string
let videoAssetId: string
let audioNodeId: string
let audioAssetId: string
let timelineId = ''
const errors: string[] = []

const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: rid(), ops })
async function saved() {
  const node: NodeView = (await admin.call('canvas.get', {})).nodes.find(candidate => candidate.nodeId === timelineId)!
  const slot = node.slots.find(candidate => candidate.slotKey === 'main')!
  if (slot.content.type !== 'timeline') throw new Error('Expected a timeline document')
  return { doc: slot.content.doc, revision: slot.revision, slotId: slot.slotId }
}

const makeClip = (id: string, kind: 'video' | 'audio', startMs: number, inMs: number, outMs: number): TimelineClip => ({
  id,
  source: {
    nodeId: kind === 'video' ? videoNodeId : audioNodeId,
    assetVersionId: kind === 'video' ? videoAssetId : audioAssetId,
  },
  startMs,
  inMs,
  outMs,
  volume: 1,
  fadeInMs: 0,
  fadeOutMs: 0,
})

async function openCut(doc: TimelineDoc, on = page): Promise<Locator> {
  const close = on.getByRole('button', { name: 'Close editor', exact: true })
  if (await close.count()) await close.click()
  if (timelineId) await apply([{ op: 'node.delete', nodeId: timelineId }])
  timelineId = (await apply([
    { op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Hit cut', x: 700, y: 160, content: { timelineFrom: [videoNodeId] } },
  ])).idMap.cut!
  const { slotId, revision } = await saved()
  await apply([{ op: 'timeline.set', slotId, expectedRevision: revision, doc }])
  await on.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await on.getByRole('region', { name: /^Timeline Hit cut,/ }).getByText(/clips? · /).click()
  await on.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = on.getByRole('dialog', { name: 'Hit cut', exact: true })
  await editor.getByRole('group', { name: 'Video lane', exact: true }).waitFor()
  return editor
}

type HitRow = { trimIn: number; body: number; trimOut: number; fadeIn: number; fadeOut: number; other: number }

async function scanClipRow(on: Page, clipId: string, yOffset: number): Promise<HitRow> {
  return on.evaluate(({ id, y }) => {
    const clip = document.querySelector<HTMLElement>(`[data-clip-id="${id}"]`)
    if (!clip) throw new Error(`Clip ${id} not found`)
    const rect = clip.getBoundingClientRect()
    const counts: HitRow = { trimIn: 0, body: 0, trimOut: 0, fadeIn: 0, fadeOut: 0, other: 0 }
    const startX = Math.ceil(rect.left)
    const endX = Math.floor(rect.right - 1)
    const py = rect.top + y
    for (let px = startX; px <= endX; px++) {
      const hit = document.elementFromPoint(px + 0.5, py)
      if (!hit) { counts.other++; continue }
      if (hit.closest('.vis-tl-fade.is-fadeIn .vis-tl-fade-handle')) counts.fadeIn++
      else if (hit.closest('.vis-tl-fade.is-fadeOut .vis-tl-fade-handle')) counts.fadeOut++
      else if (hit.closest('.vis-tl-trim.is-in')) counts.trimIn++
      else if (hit.closest('.vis-tl-trim.is-out')) counts.trimOut++
      else if (hit.closest(`[data-clip-id="${id}"]`) === clip) counts.body++
      else counts.other++
    }
    return counts
  }, { id: clipId, y: yOffset })
}

async function measureFadeHeight(on: Page, clipId: string, xOffset: number): Promise<number> {
  return on.evaluate(({ id, x }) => {
    const clip = document.querySelector<HTMLElement>(`[data-clip-id="${id}"]`)
    if (!clip) throw new Error(`Clip ${id} not found`)
    const rect = clip.getBoundingClientRect()
    let hits = 0
    for (let dy = 0; dy < Math.floor(rect.height); dy++) {
      const hit = document.elementFromPoint(rect.left + x, rect.top + dy + 0.5)
      if (hit?.closest('.vis-tl-fade.is-fadeIn .vis-tl-fade-handle')) hits++
    }
    return hits
  }, { id: clipId, x: xOffset })
}

describe.skipIf(!ready)('Timeline high-frequency handle hit targets', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-timeline-hit-targets-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir,
      studiodVersion: 'timeline-hit-targets-e2e',
      secretStore: createMemorySecretStore(),
      runtimes: {},
      providers: [],
      defaults: {},
    })
    const spaceId = daemon.spaces.create('Hit targets').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const videoFile = join(dir, 'shot.webm')
    const audioFile = join(dir, 'tone.wav')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=6', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', videoFile], { shell: false, windowsHide: true })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=6', audioFile], { shell: false, windowsHide: true })
    videoAssetId = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(videoFile), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 6000, fps: 30 }).assetVersionId
    audioAssetId = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(audioFile), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 6000 }).assetVersionId
    const created = await apply([
      { op: 'node.create', tempId: 'v', kind: 'video', title: 'Shot', x: 40, y: 40, content: { assetVersionId: videoAssetId } },
      { op: 'node.create', tempId: 'a', kind: 'audio', title: 'Tone', x: 40, y: 240, content: { assetVersionId: audioAssetId } },
    ])
    videoNodeId = created.idMap.v!
    audioNodeId = created.idMap.a!
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
  }, 60_000)

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) {
      await page.screenshot({ path: join(screenshots, `failure-${task.name.slice(0, 40).replace(/\W+/g, '-')}.png`), animations: 'disabled' })
    }
    expect(errors).toEqual([])
  })

  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it('expands clip hit targets inward at 19 px, 72 px and wide clips while keeping cut priority and header fit', async () => {
    // At default zoom (60 px/s):
    // - 3000 ms -> 179 px (wide)
    // - 1250 ms -> 74 px border-box (72 px content-box, @container min-width: 72px threshold)
    // - 334 ms  -> 19 px (narrow clip, trim capped at 33.34%)
    const doc: TimelineDoc = {
      version: 1,
      tracks: [
        {
          id: 'main',
          kind: 'video',
          muted: false,
          volume: 1,
          clips: [
            makeClip('wideA', 'video', 0, 1000, 4000),
            makeClip('wideB', 'video', 3000, 1000, 4000),
          ],
        },
        {
          id: 'overlay1',
          kind: 'overlay',
          muted: false,
          volume: 1,
          clips: [],
        },
        {
          id: 'audio1',
          kind: 'audio',
          muted: false,
          volume: 1,
          clips: [
            makeClip('narrow19', 'audio', 500, 1000, 1334),
            makeClip('mid72', 'audio', 2000, 1000, 2250),
          ],
        },
      ],
    }
    const editor = await openCut(doc)

    // Wide clip: 24 px inward trims on row below the centered cut button, fade > trim on top row, cut button above trims
    await editor.locator('[data-clip-id="wideA"]').click()
    const wideMid = await scanClipRow(page, 'wideA', 50)
    expect(wideMid.trimIn).toBeGreaterThanOrEqual(24)
    expect(wideMid.trimOut).toBeGreaterThanOrEqual(24)
    expect(wideMid.body).toBeGreaterThan(100)

    const wideTop = await scanClipRow(page, 'wideA', 6)
    expect(wideTop.fadeIn).toBeGreaterThanOrEqual(18)
    expect(wideTop.fadeOut).toBeGreaterThanOrEqual(18)
    expect(await measureFadeHeight(page, 'wideA', 8)).toBeGreaterThanOrEqual(20)

    // Transition button at the cut between touching clips wideA and wideB stays above both trims
    const cutBtn = editor.getByRole('button', { name: 'Transition: clips 1 → 2', exact: true })
    const cutBox = (await cutBtn.boundingBox())!
    const cutHit = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y)
      return !!el?.closest('.vis-tl-cut')
    }, { x: cutBox.x + cutBox.width / 2, y: cutBox.y + cutBox.height / 2 })
    expect(cutHit).toBe(true)

    // Adjacent touching clips never steal each other's edges (sampled below the centered cut button)
    const seam = await page.evaluate(() => {
      const a = document.querySelector<HTMLElement>('[data-clip-id="wideA"]')!.getBoundingClientRect()
      const b = document.querySelector<HTMLElement>('[data-clip-id="wideB"]')!.getBoundingClientRect()
      const y = a.top + 52
      const leftOfSeam = document.elementFromPoint(a.right - 2, y)
      const rightOfSeam = document.elementFromPoint(b.left + 2, y)
      return {
        leftClip: leftOfSeam?.closest<HTMLElement>('[data-clip-id]')?.dataset.clipId,
        leftIsOut: !!leftOfSeam?.closest('.vis-tl-trim.is-out'),
        rightClip: rightOfSeam?.closest<HTMLElement>('[data-clip-id]')?.dataset.clipId,
        rightIsIn: !!rightOfSeam?.closest('.vis-tl-trim.is-in'),
      }
    })
    expect(seam).toEqual({ leftClip: 'wideA', leftIsOut: true, rightClip: 'wideB', rightIsIn: true })

    // 72 px clip: @container (min-width: 72px) expands fade handle while keeping trims + body balanced
    const midBox = (await editor.locator('[data-clip-id="mid72"]').boundingBox())!
    expect(Math.round(midBox.width)).toBeGreaterThanOrEqual(72)
    await editor.locator('[data-clip-id="mid72"]').click()
    const midRow = await scanClipRow(page, 'mid72', 24)
    expect(midRow.trimIn).toBeGreaterThanOrEqual(23)
    expect(midRow.trimOut).toBeGreaterThanOrEqual(23)
    expect(midRow.body).toBeGreaterThanOrEqual(20)
    const midTop = await scanClipRow(page, 'mid72', 6)
    expect(midTop.fadeIn).toBeGreaterThanOrEqual(18)
    expect(midTop.fadeOut).toBeGreaterThanOrEqual(18)
    expect(await measureFadeHeight(page, 'mid72', 8)).toBeGreaterThanOrEqual(20)

    // 19 px clip: trims cap at 33.34% so left trim, body and right trim are all reachable
    const narrowBox = (await editor.locator('[data-clip-id="narrow19"]').boundingBox())!
    expect(Math.round(narrowBox.width)).toBe(19)
    await editor.locator('[data-clip-id="narrow19"]').click()
    const narrowMid = await scanClipRow(page, 'narrow19', 24)
    expect(narrowMid.trimIn).toBeGreaterThanOrEqual(5)
    expect(narrowMid.trimIn).toBeLessThanOrEqual(7)
    expect(narrowMid.body).toBeGreaterThanOrEqual(4)
    expect(narrowMid.trimOut).toBeGreaterThanOrEqual(5)
    expect(narrowMid.trimOut).toBeLessThanOrEqual(7)

    // 5-button overlay track header: every toggle is 24x24, reorder handle is 24 px wide, zero overflow in 168x48
    const headerCheck = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.vis-tl-track.is-overlay .vis-tl-track-header')!
      const headerRect = header.getBoundingClientRect()
      const buttons = [...header.querySelectorAll<HTMLElement>('.vis-tl-track-controls .vis-tl-track-mute')]
      const handle = header.querySelector<HTMLElement>('.vis-tl-track-handle')!
      const handleRect = handle.getBoundingClientRect()
      return {
        buttonCount: buttons.length,
        buttonSizes: buttons.map(btn => {
          const r = btn.getBoundingClientRect()
          return { w: Math.round(r.width), h: Math.round(r.height), inside: r.left >= headerRect.left - 0.5 && r.right <= headerRect.right + 0.5 && r.top >= headerRect.top - 0.5 && r.bottom <= headerRect.bottom + 0.5 }
        }),
        handleWidth: Math.round(handleRect.width),
        headerOverflowY: header.scrollHeight - header.clientHeight,
        headerOverflowX: header.scrollWidth - header.clientWidth,
      }
    })
    expect(headerCheck.buttonCount).toBe(5)
    for (const btn of headerCheck.buttonSizes) {
      expect(btn).toEqual({ w: 24, h: 24, inside: true })
    }
    expect(headerCheck.handleWidth).toBe(24)
    expect(headerCheck.headerOverflowX).toBeLessThanOrEqual(0)
    expect(headerCheck.headerOverflowY).toBeLessThanOrEqual(0)
  }, 60_000)

  it('trims a 20 px clip at both ends and moves it by its body', async () => {
    // 350 ms at 60 px/s -> width = 21 - 1 = 20 px
    const doc: TimelineDoc = {
      version: 1,
      tracks: [
        { id: 'main', kind: 'video', muted: false, volume: 1, clips: [makeClip('v1', 'video', 0, 0, 5000)] },
        { id: 'audio1', kind: 'audio', muted: false, volume: 1, clips: [makeClip('clip20', 'audio', 1500, 1500, 1850)] },
      ],
    }
    const editor = await openCut(doc)
    const clip = editor.locator('[data-clip-id="clip20"]')
    const box = (await clip.boundingBox())!
    expect(Math.round(box.width)).toBe(20)
    await clip.click()

    const audioClip = async () => (await saved()).doc.tracks.find(track => track.id === 'audio1')!.clips[0]!

    // Move by dragging the center body right by 60 px (+1000 ms)
    const cy = box.y + box.height / 2
    await page.keyboard.down('Alt')
    await page.mouse.move(box.x + box.width / 2, cy)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 60, cy, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(async () => (await audioClip()).startMs).toBeGreaterThan(2200)
    expect((await audioClip()).inMs).toBe(1500)
    expect((await audioClip()).outMs).toBe(1850)
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await audioClip()).startMs).toBe(1500)

    // Trim left (in) edge left by 30 px (-500 ms)
    const boxIn = (await clip.boundingBox())!
    await page.keyboard.down('Alt')
    await page.mouse.move(boxIn.x + 2, boxIn.y + boxIn.height / 2)
    await page.mouse.down()
    await page.mouse.move(boxIn.x + 2 - 30, boxIn.y + boxIn.height / 2, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(async () => (await audioClip()).inMs).toBeLessThan(1200)
    expect((await audioClip()).outMs).toBe(1850)
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await audioClip()).inMs).toBe(1500)

    // Trim right (out) edge right by 30 px (+500 ms)
    const boxOut = (await clip.boundingBox())!
    await page.keyboard.down('Alt')
    await page.mouse.move(boxOut.x + boxOut.width - 2, boxOut.y + boxOut.height / 2)
    await page.mouse.down()
    await page.mouse.move(boxOut.x + boxOut.width - 2 + 30, boxOut.y + boxOut.height / 2, { steps: 6 })
    await page.mouse.up()
    await page.keyboard.up('Alt')
    await expect.poll(async () => (await audioClip()).outMs).toBeGreaterThan(2100)
    expect((await audioClip()).inMs).toBe(1500)
  }, 60_000)

  it('opens both a cue marker and a comment pin when the playhead sits directly on them', async () => {
    const doc: TimelineDoc = {
      version: 1,
      tracks: [
        { id: 'main', kind: 'video', muted: false, volume: 1, clips: [makeClip('v1', 'video', 0, 0, 5000)] },
      ],
      markers: [{ id: 'cue1', kind: 'cue', timeMs: 2000, label: 'Beat drop' }],
    }
    const editor = await openCut(doc)
    const { slotId } = await saved()
    await admin.call('timeline.comment.create', { requestId: rid(), slotId, timeMs: 2000, body: 'Tighten cut here' })

    const cueBtn = editor.getByRole('button', { name: 'Marker “Beat drop” 00:02.00', exact: true })
    const commentBtn = editor.getByRole('button', { name: /^Comment at 00:02\.00/ })
    await cueBtn.waitFor()
    await commentBtn.waitFor()

    // Verify ruler hit-target dimensions: cue marker 24x12 top half, playhead head unchanged 10x14
    const rulerBox = (await editor.locator('.vis-tl-ruler').boundingBox())!
    const cueBox = (await cueBtn.boundingBox())!
    const commentBox = (await commentBtn.boundingBox())!
    const headBox = (await editor.getByRole('button', { name: 'Playhead', exact: true }).boundingBox())!
    expect(Math.round(cueBox.width)).toBe(24)
    expect(Math.round(cueBox.height)).toBe(12)
    expect(Math.round(cueBox.y - rulerBox.y)).toBe(0)
    expect(Math.round(commentBox.width)).toBe(24)
    expect(Math.round(commentBox.height)).toBe(24)
    expect(Math.round(headBox.width)).toBe(10)
    expect(Math.round(headBox.height)).toBe(14)

    // Move the playhead directly onto 00:02.00
    await editor.evaluate(element => (element as HTMLElement).focus())
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+ArrowRight')
    await page.keyboard.press('Shift+ArrowRight')
    await expect.poll(() => editor.locator('.vis-tl-timecode input').inputValue()).toBe('00:02.00')

    // Click the cue marker in the top half while playhead sits directly on 00:02.00
    await page.mouse.click(cueBox.x + cueBox.width / 2, cueBox.y + 5)
    const markerPopover = editor.getByRole('dialog', { name: 'Marker', exact: true })
    await markerPopover.waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => markerPopover.count()).toBe(0)

    // Click the comment pin in the lower half while playhead still sits on 00:02.00
    await page.mouse.click(commentBox.x + 12, commentBox.y + 18)
    const commentsPanel = editor.getByRole('dialog', { name: 'Timeline comments', exact: true })
    await commentsPanel.waitFor()
    await commentsPanel.getByText('Tighten cut here', { exact: true }).waitFor()
  }, 60_000)

  it('widens trim and fade targets to 32 px on coarse pointers while keeping header buttons 24 px', async () => {
    const coarseContext = await browser.newContext({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce', hasTouch: true })
    const coarsePage = await coarseContext.newPage()
    coarsePage.setDefaultTimeout(5000)
    const cdp = await coarseContext.newCDPSession(coarsePage)
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }] })
    try {
      await coarsePage.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
      await coarsePage.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
      expect(await coarsePage.evaluate(() => window.matchMedia('(pointer: coarse)').matches)).toBe(true)

      const doc: TimelineDoc = {
        version: 1,
        tracks: [
          { id: 'main', kind: 'video', muted: false, volume: 1, clips: [makeClip('wideCoarse', 'video', 0, 1000, 4000)] },
          { id: 'overlay1', kind: 'overlay', muted: false, volume: 1, clips: [] },
          { id: 'audio1', kind: 'audio', muted: false, volume: 1, clips: [makeClip('narrowCoarse', 'audio', 500, 1000, 1334)] },
        ],
      }
      const editor = await openCut(doc, coarsePage)
      await editor.locator('[data-clip-id="wideCoarse"]').click()

      // Wide clip: 32 px trim handles and 32 px tall fade hit zone
      const wideMid = await scanClipRow(coarsePage, 'wideCoarse', 40)
      expect(wideMid.trimIn).toBeGreaterThanOrEqual(32)
      expect(wideMid.trimOut).toBeGreaterThanOrEqual(32)
      expect(await measureFadeHeight(coarsePage, 'wideCoarse', 8)).toBeGreaterThanOrEqual(30)

      // Narrow 19 px clip still keeps trim/body/trim balance
      await editor.locator('[data-clip-id="narrowCoarse"]').click()
      const narrowMid = await scanClipRow(coarsePage, 'narrowCoarse', 24)
      expect(narrowMid.trimIn).toBeGreaterThanOrEqual(5)
      expect(narrowMid.body).toBeGreaterThanOrEqual(4)
      expect(narrowMid.trimOut).toBeGreaterThanOrEqual(5)

      // 5-button overlay header stays 24x24 and fits with zero overflow
      const headerButtons = await coarsePage.evaluate(() => {
        const header = document.querySelector<HTMLElement>('.vis-tl-track.is-overlay .vis-tl-track-header')!
        const r = header.getBoundingClientRect()
        return [...header.querySelectorAll<HTMLElement>('.vis-tl-track-controls .vis-tl-track-mute')].map(btn => {
          const b = btn.getBoundingClientRect()
          return { w: Math.round(b.width), h: Math.round(b.height), inside: b.right <= r.right + 0.5 && b.bottom <= r.bottom + 0.5 }
        })
      })
      expect(headerButtons).toHaveLength(5)
      for (const btn of headerButtons) {
        expect(btn).toEqual({ w: 24, h: 24, inside: true })
      }
    } finally {
      await coarseContext.close()
    }
  }, 60_000)
})
