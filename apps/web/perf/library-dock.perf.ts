import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { cpus, totalmem, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type CDPSession, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, it, vi } from 'vitest'
import type { CanvasOp } from '@vis/protocol'
import { createFfmpegMedia } from '../../../packages/assets/src/index'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from '../e2e/platform'

/*
 * Resizing the right dock while the Library shows a photo project: 28 phone photos and stills, 43 videos and 2 sounds,
 * all on the canvas too. Run after `pnpm build`:
 *   pnpm --filter @vis/web perf library-dock
 * Takes the VIS_PERF_* variables of canvas-media.perf.ts; point VIS_PERF_CLIENT_DIR at another checkout's client for a
 * before/after comparison. VIS_PERF_RUNS repeats the timed drag (default 3) and the report keeps every run.
 *
 * The pointer follows wall-clock time at 125 Hz and never waits for the page. Waiting for each move, as page.mouse does,
 * would slow the hand down whenever a frame is late and hide exactly the frames this measures.
 */

const root = fileURLToPath(new URL('../../../', import.meta.url))
const clientDir = process.env.VIS_PERF_CLIENT_DIR ?? join(root, 'apps/web/dist/client')
const ready = existsSync(chromePath()) && existsSync(join(clientDir, 'index.html'))
const throttle = Number(process.env.VIS_PERF_CPU_THROTTLE ?? 1) || 1
const runs = Number(process.env.VIS_PERF_RUNS ?? 3) || 3
const outDir = process.env.VIS_PERF_OUT ?? '/tmp/vis-perf'
const label = `library-dock-${(process.env.VIS_PERF_LABEL ?? 'current').replace(/[^a-zA-Z0-9_-]/g, '_')}-cpu${throttle}`
const VIEWPORT = { width: 2048, height: 1192 }
const SIZES = [...Array<string>(14).fill('2296x4080'), ...Array<string>(6).fill('4080x2296'), ...Array<string>(6).fill('2274x1280'), ...Array<string>(2).fill('1920x1080')]
const VIDEOS = 43
/** The dock's own limits, so the sweep crosses every column change */
const WIDE = 560
const NARROW = 320
const SWEEP_MS = 4800
const CYCLES = 3
const TRACE_CATEGORIES = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'cc', 'disabled-by-default-cc.debug', 'viz', 'blink', 'toplevel', 'benchmark']

type TraceEvent = { name: string; ph: string; dur?: number; ts: number; pid: number; tid: number }
type Sample = { frames: number[]; long: number[]; widths: number[]; commits: number }
type Probe = { frames: number[]; long: number[]; widths: number[]; on: boolean; commits: number; count: boolean; renders: Record<string, number>; observer?: PerformanceObserver }

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let cdp: CDPSession
let gpu = ''
const results: Record<string, unknown>[] = []
let renders: Record<string, number> = {}

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))] ?? NaN
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const ffmpeg = (args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-nostdin', '-y', ...args], { stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 })

async function register(path: string) {
  const info = await createFfmpegMedia().probe(path)
  const space = daemon.spaces.list()[0]!.spaceId
  const open = daemon.spaces.get(space)!
  return open.assets.registerVersion(open.db, {
    staged: await open.assets.stageFile(path), kind: info.kind, mime: info.mime, origin: 'import',
    ...('width' in info && info.width ? { width: info.width, height: info.height } : {}),
    ...(info.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
  }).assetVersionId
}

async function buildProject() {
  const encoders = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  const codec = encoders.includes('libx264') ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28'] : ['-c:v', 'h264_videotoolbox', '-b:v', '4M']
  const media: { kind: 'image' | 'video' | 'audio'; id: string }[] = []
  for (const [i, size] of SIZES.entries()) {
    const file = join(dir, `photo-${i}.jpg`)
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=1,hue=h=${i * 13},noise=alls=10:allf=t`, '-frames:v', '1', '-q:v', '4', file])
    media.push({ kind: 'image', id: await register(file) })
  }
  for (let i = 0; i < VIDEOS; i++) {
    const file = join(dir, `clip-${i}.mp4`)
    ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=10:duration=1,hue=h=${i * 8}`, ...codec, '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file])
    media.push({ kind: 'video', id: await register(file) })
  }
  for (let i = 0; i < 2; i++) {
    const file = join(dir, `sound-${i}.wav`)
    ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${300 + i * 100}:duration=2`, file])
    media.push({ kind: 'audio', id: await register(file) })
  }
  const ops: CanvasOp[] = media.map(({ kind, id }, i) => ({ op: 'node.create', tempId: `n${i}`, kind, title: `${kind} ${i + 1}`, x: (i % 10) * 340, y: Math.floor(i / 10) * 460, content: { assetVersionId: id } }))
  await admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
  // Made up front, so no measurement waits for ffmpeg
  for (const { kind, id } of media) if (kind !== 'audio') await admin.call('media.preview', { assetVersionId: id, kind: kind === 'image' ? 'thumbnail' : 'poster' })
}

/**
 * Counts React commits through the DevTools hook, which production builds also call. The per-component count walks the
 * committed tree and costs time itself, so it runs in a pass of its own that is never timed.
 */
function installProbe() {
  const probe: Probe = { frames: [], long: [], widths: [], on: false, commits: 0, count: false, renders: {} }
  ;(window as unknown as { visProbe: Probe }).visProbe = probe
  type Fiber = { tag: number; flags: number; type: unknown; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null }
  const names: [string, string][] = [['right-dock-surface', 'RightDock'], ['library-panel-tools', 'LibraryPanel'], ['library-media-sections', 'MediaTab'], ['library-kind-section', 'MediaSection'], ['library-virtual-media', 'VirtualMedia'], ['vis-node-media', 'Canvas media card'], ['app-header-actions', 'App']]
  const known = new Map<unknown, string>()
  const nameOf = (type: unknown) => {
    const fn = typeof type === 'function' ? type : (type as { type?: unknown; render?: unknown } | null)?.type ?? (type as { render?: unknown } | null)?.render
    if (typeof fn !== 'function') return 'other'
    if (!known.has(fn)) { const source = String(fn); known.set(fn, names.find(([mark]) => source.includes(mark))?.[1] ?? 'other') }
    return known.get(fn)!
  }
  const walk = (first: Fiber | null) => {
    for (let fiber = first; fiber; fiber = fiber.sibling) {
      const previous = fiber.alternate
      // 0: function, 11: forwardRef, 14 and 15: memo. Flag 1 is PerformedWork.
      if ([0, 11, 14, 15].includes(fiber.tag) && (fiber.flags & 1)) { const name = nameOf(fiber.type); probe.renders[name] = (probe.renders[name] ?? 0) + 1; probe.renders.total = (probe.renders.total ?? 0) + 1 }
      // An unchanged child pointer means React skipped the subtree, and its flags are left over from an older commit
      if (!previous || fiber.child !== previous.child) walk(fiber.child)
    }
  }
  ;(window as unknown as { __REACT_DEVTOOLS_GLOBAL_HOOK__: unknown }).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject: () => 1, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {}, checkDCE() {},
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      if (!probe.on) return
      probe.commits++
      if (probe.count) walk(root.current.child)
    },
  }
}

const start = (count: boolean) => page.evaluate(count => {
  const probe = (window as unknown as { visProbe: Probe }).visProbe
  Object.assign(probe, { frames: [], long: [], widths: [], commits: 0, renders: {}, count, on: true })
  const dock = document.querySelector<HTMLElement>('.right-dock')!
  let last = performance.now()
  const tick = (time: number) => {
    if (!probe.on) return
    probe.frames.push(time - last)
    last = time
    // The inline style is read, not the box: a layout forced here would be the harness's own cost
    probe.widths.push(parseFloat(dock.style.width))
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  probe.observer = new PerformanceObserver(list => { for (const entry of list.getEntries()) probe.long.push(entry.duration) })
  probe.observer.observe({ type: 'longtask' })
}, count)
const stop = () => page.evaluate(() => {
  const probe = (window as unknown as { visProbe: Probe }).visProbe
  probe.on = false
  probe.observer?.disconnect()
  return { frames: probe.frames.slice(1), long: probe.long, widths: probe.widths, commits: probe.commits, renders: probe.renders }
})

const divider = () => page.getByRole('separator', { name: 'Resize dock', exact: true })
const send = (type: 'mousePressed' | 'mouseMoved' | 'mouseReleased', x: number, y: number) =>
  cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, ...(type === 'mouseMoved' ? {} : { clickCount: 1 }) })

/** Sweeps the dock edge over its whole range and back, CYCLES times, ending where it began. */
async function sweep() {
  const box = (await divider().boundingBox())!
  const x = box.x + box.width / 2
  const y = 600
  const travel = WIDE - NARROW
  await page.mouse.move(x, y)
  await send('mousePressed', x, y)
  const pending: Promise<unknown>[] = []
  const began = performance.now()
  for (;;) {
    const elapsed = performance.now() - began
    if (elapsed >= SWEEP_MS) break
    pending.push(send('mouseMoved', Math.round(x + travel * (1 - Math.cos(elapsed / SWEEP_MS * CYCLES * 2 * Math.PI)) / 2), y))
    await new Promise(resolve => setTimeout(resolve, 8))
  }
  await Promise.all(pending)
  await send('mouseReleased', x, y)
  return { moves: pending.length, overrunMs: performance.now() - began - SWEEP_MS }
}

async function trace<T>(action: () => Promise<T>): Promise<{ result: T; events: TraceEvent[] }> {
  await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: TRACE_CATEGORIES } })
  const result = await action()
  const complete = new Promise<string>(resolve => cdp.once('Tracing.tracingComplete', event => resolve(event.stream!)))
  await cdp.send('Tracing.end')
  const handle = await complete
  const chunks: string[] = []
  for (;;) {
    const chunk = await cdp.send('IO.read', { handle, size: 1 << 20 })
    chunks.push(chunk.base64Encoded ? Buffer.from(chunk.data, 'base64').toString('utf8') : chunk.data)
    if (chunk.eof) break
  }
  await cdp.send('IO.close', { handle })
  const text = chunks.join('')
  if (process.env.VIS_PERF_KEEP_TRACE) writeFileSync(join(outDir, `trace-${label}.json`), text)
  const parsed = JSON.parse(text) as { traceEvents?: TraceEvent[] } | TraceEvent[]
  return { result, events: Array.isArray(parsed) ? parsed : parsed.traceEvents ?? [] }
}

function costs(events: TraceEvent[]) {
  const total = (pattern: RegExp) => {
    const found = events.filter(event => event.ph === 'X' && event.dur !== undefined && pattern.test(event.name)).map(event => event.dur! / 1000)
    return { count: found.length, ms: Math.round(sum(found)), max: Math.round(Math.max(0, ...found)) }
  }
  return {
    script: total(/^(?:FunctionCall|EventDispatch|FireAnimationFrame)$/), layout: total(/^Layout$/), style: total(/^UpdateLayoutTree$/), prePaint: total(/^PrePaint$/), paint: total(/^Paint$/), commit: total(/^Commit$/),
    commitWait: total(/WaitForCommitCompletion/), raster: total(/^RasterTask$/), decode: total(/^(?:Decode Image|ImageDecodeTask)$/), drawn: total(/^DrawFrame$/).count || events.filter(event => event.name === 'DrawFrame').length,
    droppedFrames: events.filter(event => event.name === 'DroppedFrame').length,
  }
}

function summarize({ frames, long, widths, commits }: Sample) {
  // The slowest half second, which is what a hand notices; one late frame alone makes 1000 / max look worse than it is
  let slowest = Infinity
  for (let from = 0; from < frames.length; from++) {
    let time = 0
    let count = 0
    while (from + count < frames.length && time < 500) time += frames[from + count++]!
    if (time >= 500) slowest = Math.min(slowest, count * 1000 / time)
  }
  return {
    frames: frames.length, fps: 1000 / (sum(frames) / Math.max(1, frames.length)), slowestHalfSecondFps: slowest, p50: percentile(frames, 0.5), p95: percentile(frames, 0.95), max: Math.max(0, ...frames),
    over33ms: frames.filter(value => value > 33.4).length, longTasks: long.length, longTaskMs: sum(long), widthUpdates: widths.filter((value, index) => index > 0 && value !== widths[index - 1]).length, commits,
  }
}

describe.skipIf(!ready)('Library dock resize performance', () => {
  beforeAll(async () => {
    mkdirSync(outDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-perf-dock-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: join(dir, 'data'), studiodVersion: 'perf', runtimes: {}, secretStore: createMemorySecretStore(), media: createFfmpegMedia(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } } })
    const spaceId = daemon.spaces.create('Library dock performance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    await buildProject()
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: clientDir })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: VIEWPORT, deviceScaleFactor: 2 })
    await page.addInitScript(installProbe)
    await page.addInitScript(([id, width]) => localStorage.setItem(`vis.dock.${id}`, JSON.stringify({ open: true, tab: 'library', width, split: false })), [spaceId, WIDE] as const)
    cdp = await page.context().newCDPSession(page)
    if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
    page.setDefaultTimeout(60_000)
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    await page.locator('.react-flow__node').first().waitFor()
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.locator('.library-media-card').nth(20).waitFor()
    await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.library-media-card img, .react-flow__node img')].filter(img => img.checkVisibility()).every(img => img.complete && img.naturalWidth > 0), undefined, { timeout: 120_000 })
    await page.waitForTimeout(1500)
    gpu = await page.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl')
      const info = gl?.getExtension('WEBGL_debug_renderer_info')
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'no WebGL'
    })
  }, 600_000)

  afterAll(async () => {
    const machine = `${cpus()[0]?.model ?? 'unknown'}, ${cpus().length} logical cores, ${Math.round(totalmem() / 2 ** 30)} GB, ${process.platform}; ${gpu}`
    writeFileSync(join(outDir, `report-${label}.json`), JSON.stringify({ label, machine, throttle, viewport: VIEWPORT, results, renders }, null, 2))
    console.log(`[perf] ${machine}\n[perf] report: ${join(outDir, `report-${label}.json`)}`)
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  }, 120_000)

  it('drags the dock edge between its limits', async () => {
    const sources = await page.locator('.library-media-card img').evaluateAll(images => images.map(img => ({ route: (img as HTMLImageElement).currentSrc.split('?')[0]!.replace(/.*\/(assets|previews)\/.*?(poster|thumbnail)?$/, '$1 $2').trim(), pixels: `${(img as HTMLImageElement).naturalWidth}x${(img as HTMLImageElement).naturalHeight}` })))
    results.push({ pass: 'sources', cards: sources.length, routes: Object.fromEntries([...new Set(sources.map(item => item.route))].map(route => [route, sources.filter(item => item.route === route).length])), largest: sources.map(item => item.pixels).sort((a, b) => parseInt(b) - parseInt(a))[0] })
    for (let run = 0; run < runs; run++) {
      await start(false)
      const input = await sweep()
      const row = { pass: 'timed', run, ...summarize(await stop()), ...input }
      results.push(row)
      console.log(`[perf] ${JSON.stringify(row)}`)
      await page.waitForTimeout(800)
    }
    const { result, events } = await trace(async () => { await start(false); await sweep(); return stop() })
    results.push({ pass: 'traced', ...summarize(result), ...costs(events) })
    console.log(`[perf] ${JSON.stringify(results.at(-1))}`)
    await page.waitForTimeout(800)
    await start(true)
    await sweep()
    const counted = await stop()
    renders = { commits: counted.commits, ...counted.renders }
    console.log(`[perf] renders ${JSON.stringify(renders)}`)
  })

  it('takes Retina screenshots in the middle of a drag', async () => {
    const spaceId = daemon.spaces.list()[0]!.spaceId
    for (const [locale, width, height] of [['en-US', 1600, 1000], ['zh-CN', 1280, 800]] as const) {
      const context = await browser.newContext({ locale, viewport: { width, height }, deviceScaleFactor: 2 })
      const shot = await context.newPage()
      await shot.addInitScript(id => localStorage.setItem(`vis.dock.${id}`, JSON.stringify({ open: true, tab: 'library', width: 400, split: false })), spaceId)
      await shot.goto(host.url, { waitUntil: 'domcontentloaded' })
      await shot.locator('.library-media-card').nth(20).waitFor()
      const box = (await shot.locator('.right-dock-resize').boundingBox())!
      await shot.mouse.move(box.x + box.width / 2, 500)
      await shot.mouse.down()
      await shot.mouse.move(box.x + box.width / 2 - 90, 500, { steps: 12 })
      await shot.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.library-media-card img, .react-flow__node img')].filter(img => img.checkVisibility()).every(img => img.complete && img.naturalWidth > 0), undefined, { timeout: 60_000 })
      await shot.waitForTimeout(500)
      await shot.screenshot({ path: join(outDir, `${label}-${locale}-${width}.jpg`), type: 'jpeg', quality: 90 })
      await shot.mouse.up()
      await context.close()
    }
  })
})
