import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { cpus, totalmem, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type CDPSession, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import type { CanvasOp, NodeView } from '@vis/protocol'
import { createFfmpegMedia } from '../../../packages/assets/src/index'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from '../e2e/platform'

/*
 * Canvas pan, zoom, drag and selection over high-resolution media, the case that made real projects stutter: a 91 MP
 * original and 4K photos drawn into cards a few dozen pixels wide, next to video posters, timelines and text. Run after
 * `pnpm build`:
 *   pnpm --filter @vis/web perf canvas-media
 * Environment:
 *   VIS_PERF_CLIENT_DIR    web client to serve, default apps/web/dist/client. Point it at another checkout's build
 *                          (for example main) for a before/after comparison against the same host and fixtures.
 *   VIS_PERF_LABEL         report name, default "current"
 *   VIS_PERF_CPU_THROTTLE  Chrome CPU slowdown factor (e.g. 4)
 *   VIS_PERF_OUT           report and screenshot directory, default /tmp/vis-perf
 * Everything runs on an ephemeral port with a temporary data directory. Numbers go to a Markdown and JSON report with
 * Retina (2x) screenshots; nothing here asserts a threshold.
 */

const root = fileURLToPath(new URL('../../../', import.meta.url))
const clientDir = process.env.VIS_PERF_CLIENT_DIR ?? join(root, 'apps/web/dist/client')
// Reports get shared: name the client by its place in this checkout, never by an absolute path on this machine.
const clientLabel = (() => {
  const path = relative(root, clientDir)
  return path && !path.startsWith('..') && !isAbsolute(path) ? path.split('\\').join('/') : 'external build (VIS_PERF_CLIENT_DIR)'
})()
const ready = existsSync(chromePath()) && existsSync(join(clientDir, 'index.html'))
const throttle = Number(process.env.VIS_PERF_CPU_THROTTLE ?? 1) || 1
const outDir = process.env.VIS_PERF_OUT ?? '/tmp/vis-perf'
const label = `canvas-media-${(process.env.VIS_PERF_LABEL ?? 'current').replace(/[^a-zA-Z0-9_-]/g, '_')}-cpu${throttle}`
// The profiled project: 26 images (one 91 MP, the rest 4K plus a transparent cutout), 24 videos, 11 timelines, 13 texts.
const HUGE = { width: 13500, height: 6750 }
const PHOTO = { width: 4080, height: 2296 }
const PHOTOS = 24
const VIDEO_SOURCES = 6
const VIDEOS = 24
const TIMELINES = 11
const TEXTS = 13
// Trace events the report counts, by name: the compositor waiting on a commit, and image decodes.
const COMMIT_WAIT = /WaitForCommitCompletion/
const DECODE = /^(?:GpuImageDecodeCache::DecodeImage|ImageDecodeTask|Decode Image|SoftwareImageDecodeCache::DecodeImage)$/
const TRACE_CATEGORIES = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'cc', 'disabled-by-default-cc.debug', 'gpu', 'viz', 'blink', 'toplevel', 'benchmark']

type Row = { scenario: string; fps: string; p95: string; max: string; long: string; commitWait: string; decode: string }
const rows: Row[] = []
const checks: { check: string; value: string }[] = []
const raw: Record<string, unknown> = {}

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let cdp: CDPSession
let spaceId: string
const titles = { huge: 'Panorama 91 MP', alpha: 'Transparent cutout', photo: (i: number) => `Photo ${i + 1}`, video: (i: number) => `Video ${i + 1}`, timeline: (i: number) => `Cut ${i + 1}`, text: (i: number) => `Note ${i + 1}` }
const imageVersions = new Map<string, string>()

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? NaN
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes

function fixtureFfmpeg(args: string[]) {
  execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-y', ...args], { stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 })
}

/** Busy synthetic pictures (noise defeats JPEG's easy cases), one transparent PNG and short 1080p clips. */
function makeFixtures() {
  const huge = join(dir, 'huge.jpg')
  fixtureFfmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${HUGE.width}x${HUGE.height}:rate=1,noise=alls=10:allf=t`, '-frames:v', '1', '-q:v', '4', huge])
  const photos = Array.from({ length: PHOTOS }, (_, i) => {
    const file = join(dir, `photo-${i}.jpg`)
    fixtureFfmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${PHOTO.width}x${PHOTO.height}:rate=1,hue=h=${i * 15},noise=alls=10:allf=t`, '-frames:v', '1', '-q:v', '4', file])
    return file
  })
  // Fully transparent left half, a soft-edged opaque gradient on the right.
  const alpha = join(dir, 'cutout.png')
  fixtureFfmpeg(['-f', 'lavfi', '-i', 'color=c=orange:s=2048x1024:d=0.1,format=rgba,geq=r=\'X/8\':g=\'Y/4\':b=\'128\':a=\'clip((X-W/2)/2,0,255)\'', '-frames:v', '1', '-pix_fmt', 'rgba', alpha])
  const encoders = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const codec = encoders.includes('libx264') ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23'] : ['-c:v', 'h264_videotoolbox', '-b:v', '6M']
  const videos = Array.from({ length: VIDEO_SOURCES }, (_, i) => {
    const file = join(dir, `clip-${i}.mp4`)
    fixtureFfmpeg(['-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=30:duration=2,hue=h=${i * 60}`, ...codec, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file])
    return file
  })
  return { huge, photos, alpha, videos }
}

async function register(path: string) {
  const info = await createFfmpegMedia().probe(path)
  const space = daemon.spaces.get(spaceId)!
  return space.assets.registerVersion(space.db, {
    staged: await space.assets.stageFile(path), kind: info.kind, mime: info.mime, origin: 'import',
    ...('width' in info && info.width ? { width: info.width, height: info.height } : {}),
    ...(info.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
  }).assetVersionId
}

/** Lays the cards out in rows of 10, about as dense as the profiled project. */
async function buildCanvas(files: ReturnType<typeof makeFixtures>) {
  const huge = await register(files.huge)
  const alpha = await register(files.alpha)
  const photos = await Promise.all(files.photos.map(register))
  const videos = await Promise.all(files.videos.map(register))
  const ops: CanvasOp[] = []
  let slot = 0
  const at = () => { const index = slot++; return { x: (index % 10) * 360, y: Math.floor(index / 10) * 360 } }
  const image = (tempId: string, title: string, assetVersionId: string) => {
    imageVersions.set(title, assetVersionId)
    ops.push({ op: 'node.create', tempId, kind: 'image', title, ...at(), content: { assetVersionId } })
  }
  image('huge', titles.huge, huge)
  image('alpha', titles.alpha, alpha)
  photos.forEach((id, i) => image(`p${i}`, titles.photo(i), id))
  for (let i = 0; i < VIDEOS; i++) ops.push({ op: 'node.create', tempId: `v${i}`, kind: 'video', title: titles.video(i), ...at(), content: { assetVersionId: videos[i % videos.length]! } })
  for (let i = 0; i < TEXTS; i++) ops.push({ op: 'node.create', tempId: `t${i}`, kind: 'text', title: titles.text(i), ...at(), w: 320, h: 200, content: { text: `Shot notes ${i + 1}: light, lens and blocking.` } })
  const { idMap } = await apply(ops)
  // Timelines open on an image first clip half of the time, so their stills are image previews too.
  const timelineOps: CanvasOp[] = Array.from({ length: TIMELINES }, (_, i) => ({ op: 'node.create', tempId: `cut${i}`, kind: 'timeline', title: titles.timeline(i), ...at(),
    content: { timelineFrom: i % 2 ? [idMap[`v${i}`]!, idMap[`v${i + 1}`]!, idMap[`p${i}`]!] : [idMap[`p${i}`]!, idMap[`v${i}`]!] } }))
  await apply(timelineOps)
}

/** Every request the canvas will make for a preview, made up front so measurements never wait for ffmpeg. */
async function warmPreviews() {
  const started = performance.now()
  for (const node of await nodes()) {
    const content = node.slots.find(slot => slot.slotKey === 'main')?.content
    if (content?.type !== 'asset') continue
    const kind = node.kind === 'image' ? 'thumbnail' : node.kind === 'video' ? 'poster' : null
    if (!kind) continue
    const one = performance.now()
    const result = await admin.call('media.preview', { assetVersionId: content.assetVersionId, kind })
    if (node.title === titles.huge || node.title === titles.alpha) checks.push({ check: `${kind} of "${node.title}"`, value: `${Math.round(performance.now() - one)} ms, ${'width' in result ? `${result.width}×${result.height}` : ''}` })
  }
  raw.previewWarmMs = Math.round(performance.now() - started)
}

async function canvasBox() {
  const box = await page.locator('.react-flow').boundingBox()
  if (!box) throw new Error('Canvas has no bounding box')
  return box
}

async function fitCanvas() {
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  let previous = ''
  for (let i = 0; i < 50; i++) {
    await page.waitForTimeout(100)
    const current = await page.locator('.react-flow__viewport').evaluate(el => getComputedStyle(el).transform)
    if (current === previous) return
    previous = current
  }
}

/** Waits until every mounted card image has decoded, so a scenario starts from a settled canvas; a broken image never settles. */
async function settleImages() {
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.react-flow__node img')].every(img => img.complete && img.naturalWidth > 0), undefined, { timeout: 120_000 })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

type TraceEvent = { name: string; ph: string; dur?: number; ts: number; pid: number; tid: number }
async function trace<T>(action: () => Promise<T>): Promise<{ result: T; events: TraceEvent[] }> {
  await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: TRACE_CATEGORIES } })
  const result = await action()
  const complete = new Promise<string>(resolve => cdp.once('Tracing.tracingComplete', event => resolve(event.stream!)))
  await cdp.send('Tracing.end')
  const handle = await complete
  let text = ''
  for (;;) {
    const chunk = await cdp.send('IO.read', { handle, size: 1 << 20 })
    text += chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString('utf8') : chunk.data
    if (chunk.eof) break
  }
  await cdp.send('IO.close', { handle })
  const parsed = JSON.parse(text) as { traceEvents?: TraceEvent[] } | TraceEvent[]
  return { result, events: Array.isArray(parsed) ? parsed : parsed.traceEvents ?? [] }
}

/** Durations in ms of complete ('X') events and of matched begin/end pairs whose name matches. */
function durations(events: TraceEvent[], pattern: RegExp) {
  const out: number[] = []
  const open = new Map<string, number[]>()
  for (const event of events) {
    if (!pattern.test(event.name)) continue
    if (event.ph === 'X' && event.dur !== undefined) out.push(event.dur / 1000)
    else if (event.ph === 'B') { const key = `${event.pid}:${event.tid}:${event.name}`; open.set(key, [...open.get(key) ?? [], event.ts]) }
    else if (event.ph === 'E') {
      const key = `${event.pid}:${event.tid}:${event.name}`
      const start = open.get(key)?.pop()
      if (start !== undefined) out.push((event.ts - start) / 1000)
    }
  }
  return out
}

/** Frame intervals, long tasks and traced commit waits and decodes while `action` runs. */
async function measure(scenario: string, action: () => Promise<void>) {
  await page.evaluate(() => {
    const w = window as unknown as { perfFrames: number[]; perfLong: number[]; perfOn: boolean; perfObserver?: PerformanceObserver }
    w.perfFrames = []
    w.perfLong = []
    w.perfOn = true
    let last = performance.now()
    const tick = (time: number) => {
      if (!w.perfOn) return
      w.perfFrames.push(time - last)
      last = time
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
    w.perfObserver = new PerformanceObserver(list => { for (const entry of list.getEntries()) w.perfLong.push(entry.duration) })
    w.perfObserver.observe({ type: 'longtask' })
  })
  // Sampling stops as the gesture ends, inside the trace, so downloading and parsing the trace never counts as frames.
  const { result: sample, events } = await trace(async () => {
    await action()
    return page.evaluate(() => {
      const w = window as unknown as { perfFrames: number[]; perfLong: number[]; perfOn: boolean; perfObserver?: PerformanceObserver }
      w.perfOn = false
      w.perfObserver?.disconnect()
      return { frames: w.perfFrames.slice(1), long: w.perfLong }
    })
  })
  const mean = sample.frames.reduce((sum, value) => sum + value, 0) / Math.max(1, sample.frames.length)
  const commit = durations(events, COMMIT_WAIT)
  const decode = durations(events, DECODE)
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
  const result = {
    frames: sample.frames.length, fps: 1000 / mean, p95: percentile(sample.frames, 0.95), max: Math.max(0, ...sample.frames),
    longTasks: sample.long.length, longTaskMax: Math.max(0, ...sample.long), longTaskTotal: sum(sample.long),
    commitWaitMs: sum(commit), commitWaitMax: Math.max(0, ...commit),
    decodes: decode.length, decodeOver100: decode.filter(value => value > 100).length, decodeMax: Math.max(0, ...decode), decodeMs: sum(decode),
  }
  raw[scenario] = result
  rows.push({
    scenario, fps: result.fps.toFixed(1), p95: `${result.p95.toFixed(1)} ms`, max: `${result.max.toFixed(0)} ms`,
    long: `${result.longTasks} (max ${result.longTaskMax.toFixed(0)} ms)`, commitWait: `${result.commitWaitMs.toFixed(0)} ms (max ${result.commitWaitMax.toFixed(0)})`,
    decode: `${result.decodes}, ${result.decodeOver100} over 100 ms (max ${result.decodeMax.toFixed(0)} ms)`,
  })
  console.log(`[perf] ${scenario}: ${JSON.stringify(result)}`)
  return result
}

async function dragPan(dx: number, dy: number, steps: number) {
  const box = await canvasBox()
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(start.x, start.y)
  // The middle button pans even when the gesture starts over a card.
  await page.mouse.down({ button: 'middle' })
  await page.mouse.move(start.x + dx, start.y + dy, { steps })
  await page.mouse.move(start.x, start.y, { steps })
  await page.mouse.up({ button: 'middle' })
}

async function zoomAround(x: number, y: number, ticks: number, delta: number) {
  await page.mouse.move(x, y)
  await page.keyboard.down('Control')
  for (let i = 0; i < ticks; i++) { await page.mouse.wheel(0, delta); await page.waitForTimeout(16) }
  await page.keyboard.up('Control')
}

const card = (title: string) => page.locator('.react-flow__node').filter({ has: page.getByTitle(title, { exact: true }) }).first()

/** Which source a mounted card image shows: the preview route or the original asset. */
const cardSource = (title: string) => card(title).locator('img.vis-node-media').last().evaluate(img => (img as HTMLImageElement).currentSrc.includes('/previews/') ? 'preview' : 'original')

describe.skipIf(!ready)('Canvas media performance', () => {
  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-perf-media-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: join(dir, 'data'), studiodVersion: 'perf', runtimes: {}, secretStore: createMemorySecretStore(), media: createFfmpegMedia(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } })
    spaceId = daemon.spaces.create('Canvas media performance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const started = performance.now()
    const files = makeFixtures()
    raw.fixtureMs = Math.round(performance.now() - started)
    await buildCanvas(files)
    await warmPreviews()
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: clientDir })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    cdp = await page.context().newCDPSession(page)
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
    page.setDefaultTimeout(30_000)
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.locator('.react-flow__node').first().waitFor({ timeout: 60_000 })
    await fitCanvas()
    await settleImages()
  }, 600_000)

  afterAll(async () => {
    const report = [
      `# Canvas media performance — ${label}`, '',
      `- Date: ${new Date().toISOString()}`,
      `- Machine: ${cpus()[0]?.model ?? 'unknown'}, ${cpus().length} logical cores, ${Math.round(totalmem() / 2 ** 30)} GB, ${process.platform}`,
      `- Client: ${clientLabel}`,
      `- Chrome CPU throttle: ${throttle}x; viewport 1600×1000 at deviceScaleFactor 2`,
      `- Canvas: 1 image of ${HUGE.width}×${HUGE.height}, ${PHOTOS} of ${PHOTO.width}×${PHOTO.height}, 1 transparent PNG, ${VIDEOS} videos, ${TIMELINES} timelines, ${TEXTS} texts`, '',
      '| Scenario | FPS | p95 frame | Max frame | Long tasks (>50 ms) | WaitForCommitCompletion | Image decodes |', '|---|---|---|---|---|---|---|',
      ...rows.map(row => `| ${row.scenario} | ${row.fps} | ${row.p95} | ${row.max} | ${row.long} | ${row.commitWait} | ${row.decode} |`), '',
      '| Check | Value |', '|---|---|', ...checks.map(row => `| ${row.check} | ${row.value} |`), '',
    ]
    writeFileSync(join(outDir, `report-${label}.md`), report.join('\n'))
    writeFileSync(join(outDir, `report-${label}.json`), JSON.stringify({ label, rows, checks, raw }, null, 2))
    console.log(`[perf] report: ${join(outDir, `report-${label}.md`)}`)
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  }, 120_000)

  it('pans by dragging the fitted canvas', async () => {
    await measure('drag-pan (fit)', () => dragPan(500, 260, 90))
  })

  it('pans fast', async () => {
    await measure('fast-pan (fit)', async () => { for (let i = 0; i < 3; i++) await dragPan(900, 420, 20) })
  })

  it('zooms fast in and out around the 91 MP card', async () => {
    await fitCanvas()
    const box = await card(titles.huge).boundingBox()
    await measure('fast-zoom', async () => {
      await zoomAround(box!.x + box!.width / 2, box!.y + box!.height / 2, 14, -120)
      await zoomAround(box!.x + box!.width / 2, box!.y + box!.height / 2, 14, 120)
    })
    await fitCanvas()
  })

  it('drags the 91 MP card', async () => {
    const box = (await card(titles.huge).boundingBox())!
    const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    await measure('card drag (91 MP)', async () => {
      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      await page.mouse.move(start.x + 240, start.y + 120, { steps: 60 })
      await page.mouse.move(start.x, start.y, { steps: 60 })
      await page.mouse.up()
    })
    await page.keyboard.press('Escape')
  })

  it('switches the selected card', async () => {
    const targets = [titles.photo(0), titles.timeline(0), titles.text(0), titles.photo(5), titles.timeline(3), titles.huge, titles.text(4), titles.alpha]
    await measure('select (8 cards)', async () => {
      for (const title of targets) {
        const box = (await card(title).boundingBox())!
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
        await page.waitForTimeout(120)
      }
    })
    await page.keyboard.press('Escape')
  })

  it('records sources, alpha and Retina screenshots', async () => {
    await fitCanvas()
    await settleImages()
    checks.push({ check: '91 MP card source when fitted', value: await cardSource(titles.huge) })
    await page.screenshot({ path: join(outDir, `${label}-fit.png`) })
    // Zoom into the 91 MP card until the preview would be magnified: the card must switch to the original.
    const box = (await card(titles.huge).boundingBox())!
    await zoomAround(box.x + box.width / 2, box.y + box.height / 2, 40, -120)
    await page.waitForTimeout(400)
    await settleImages()
    const zoom = await page.locator('.react-flow__viewport').evaluate(el => new DOMMatrixReadOnly(getComputedStyle(el).transform).a)
    checks.push({ check: `91 MP card source at zoom ${zoom.toFixed(2)}`, value: await cardSource(titles.huge) })
    await page.screenshot({ path: join(outDir, `${label}-zoomed.png`) })
    // Deep zoom deliberately shows the original; this is what panning over it costs.
    await measure(`drag-pan (zoom ${zoom.toFixed(1)} on the 91 MP original)`, () => dragPan(300, 160, 60))
    await fitCanvas()
    const alpha = await card(titles.alpha).locator('img.vis-node-media').last().evaluate(async img => {
      const image = img as HTMLImageElement
      const response = await fetch(image.currentSrc)
      const bitmap = await createImageBitmap(await response.blob())
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      const context = canvas.getContext('2d')!
      context.drawImage(bitmap, 0, 0)
      return { type: response.headers.get('content-type'), left: context.getImageData(4, bitmap.height / 2, 1, 1).data[3], right: context.getImageData(bitmap.width - 4, bitmap.height / 2, 1, 1).data[3], size: `${bitmap.width}×${bitmap.height}` }
    })
    checks.push({ check: 'transparent card source', value: `${alpha.type}, ${alpha.size}, alpha ${alpha.left} left / ${alpha.right} right` })
    const alphaBox = (await card(titles.alpha).boundingBox())!
    await page.screenshot({ path: join(outDir, `${label}-alpha.png`), clip: { x: alphaBox.x - 20, y: alphaBox.y - 20, width: alphaBox.width + 40, height: alphaBox.height + 40 } })
  })
})
