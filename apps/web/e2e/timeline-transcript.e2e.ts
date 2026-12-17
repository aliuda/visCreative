import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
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

// #44 Part B acceptance: transcribe a clip with a fake local whisper CLI (no model, no network), add the transcript as
// captions, cut a word out of the timeline and undo each step, in real Chromium at 1440×900. The fake CLI is a script
// with a shebang, which Windows cannot start without a shell.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = process.platform !== 'win32' && existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-transcript-e2e')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
let talkAsset: string
let runs: string
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
function document(node: NodeView): TimelineDoc {
  const content = node.slots.find(slot => slot.slotKey === 'main')!.content
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  return content.doc
}

describe.skipIf(!ready)('Timeline transcript and text-based editing (#44 Part B)', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-transcript-e2e-'))
    runs = join(dir, 'runs.log')
    // The author's "mlx_whisper": five words in two segments over the 4 s clip, written where the real CLI writes them
    const cli = join(dir, 'mlx_whisper')
    writeFileSync(cli, `#!${process.execPath}
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2), at = name => args[args.indexOf(name) + 1]
fs.appendFileSync(${JSON.stringify(runs)}, args.includes('--word-timestamps') ? 'words\\n' : 'plain\\n')
const word = (word, start, end) => ({ word, start, end })
fs.writeFileSync(path.join(at('--output-dir'), at('--output-name') + '.json'), JSON.stringify({ language: 'en', segments: [
  { start: 0.2, end: 1.9, text: ' Hello um there', words: [word(' Hello', 0.2, 0.8), word(' um', 1.0, 1.4), word(' there', 1.6, 1.9)] },
  { start: 2.2, end: 3.8, text: ' nice shot', words: [word(' nice', 2.2, 2.8), word(' shot', 3.2, 3.8)] },
] }))
`)
    chmodSync(cli, 0o755)
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    vi.stubEnv('VIS_WHISPER_PATH', cli)
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'transcript-e2e', runtimes: {}, secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { video: { provider: 'mock' } },
    })
    spaceId = daemon.spaces.create('Transcript acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const talk = join(dir, 'talk.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=48000:duration=4',
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-ac', '2', talk], { shell: false, windowsHide: true })
    const space = daemon.spaces.get(spaceId)!
    talkAsset = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(talk), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 4000, fps: 30 }).assetVersionId
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    // Built-in caption fonts are downloaded separately (resources/fonts/files); without them the preview's font request
    // 404s, which is unrelated to transcription. Every other console error fails the test.
    page.on('console', message => { if (message.type() === 'error' && !new URL(message.location().url || 'about:blank').pathname.startsWith('/fonts/')) errors.push(`${message.text()} ${message.location().url}`) })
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

  it('transcribes, adds captions and cuts a word, each as one undoable edit', async () => {
    const media = await apply([
      { op: 'node.create', tempId: 'talk', kind: 'video', title: 'Talking shot', x: 40, y: 40, content: { assetVersionId: talkAsset } },
      { op: 'node.create', tempId: 'tail', kind: 'video', title: 'Second shot', x: 40, y: 260, content: { assetVersionId: talkAsset } },
    ])
    const created = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Transcript cut', x: 700, y: 160, content: { timelineFrom: [media.idMap.talk!, media.idMap.tail!] } }])
    const liveDoc = async () => document((await nodes()).find(node => node.nodeId === created.idMap.cut)!)
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Transcript cut,/ }).getByText('2 clips · 00:08', { exact: true }).click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Transcript cut', exact: true })
    const lane = editor.getByRole('group', { name: 'Video', exact: true })
    const inspector = editor.getByRole('complementary', { name: 'Clip', exact: true })
    const before = await liveDoc()

    // Transcribe the first clip with the author's local whisper: nothing in the document changes
    await lane.getByRole('button', { name: /^Talking shot,/ }).first().click()
    await inspector.getByText('Transcript', { exact: true }).click()
    const engine = inspector.getByRole('combobox', { name: 'Transcription engine', exact: true })
    // No OpenAI service is configured here, so only the local engine is offered
    await expect.poll(() => engine.locator('option[value="openai"]').textContent()).toBe('OpenAI (billed per use) (unavailable)')
    expect(await engine.locator('option').evaluateAll(options => options.map(option => [(option as HTMLOptionElement).value, (option as HTMLOptionElement).disabled]))).toEqual([['auto', false], ['local', false], ['openai', true]])
    await inspector.getByRole('button', { name: 'Transcribe', exact: true }).click()
    await inspector.getByText(/^Transcribed 5 words\./).waitFor({ timeout: 15_000 })
    expect(readFileSync(runs, 'utf8')).toBe('words\n')
    const words = inspector.getByRole('group', { name: 'Transcript words', exact: true })
    await words.getByRole('button', { name: 'um', exact: true }).waitFor()
    expect(await liveDoc()).toEqual(before)
    // Zero crowding: the transcript stays inside the Inspector at 1440×900
    const [panel, box] = [await inspector.boundingBox(), await words.boundingBox()]
    expect(box!.x).toBeGreaterThanOrEqual(panel!.x)
    expect(box!.x + box!.width).toBeLessThanOrEqual(panel!.x + panel!.width + 0.5)

    // Add to captions: both segments in one edit, undone in one step
    await inspector.getByRole('button', { name: 'Add to captions', exact: true }).click()
    await expect.poll(async () => (await liveDoc()).textTracks?.[0]?.clips.map(clip => [clip.startMs, clip.durationMs, clip.text])).toEqual([[200, 1700, 'Hello um there'], [2200, 1600, 'nice shot']])
    await page.keyboard.press('Control+z')
    await expect.poll(liveDoc).toEqual(before)
    await page.keyboard.press('Control+Shift+z')
    await expect.poll(async () => (await liveDoc()).textTracks?.[0]?.clips.length).toBe(2)
    const captioned = await liveDoc()

    // Save the captioned timeline as a named snapshot before cutting (#45 with #44)
    const header = editor.locator('header')
    const toggle = header.getByRole('button', { name: /^Snapshots/ })
    const snapshots = editor.getByRole('dialog', { name: 'Snapshots', exact: true })
    await toggle.click()
    await snapshots.getByLabel('Snapshot name', { exact: true }).fill('Captioned')
    await snapshots.getByRole('button', { name: 'Save snapshot', exact: true }).click()
    await expect.poll(() => toggle.textContent()).toBe('Snapshots1')
    await page.keyboard.press('Escape')
    await expect.poll(() => snapshots.count()).toBe(0)

    // Click "um" (the middle word of the first caption): selected, and the playhead jumps to it. Cut selected text
    // ripples it out, and the caption loses exactly that word (#44 review P1-3)
    await words.getByRole('button', { name: 'um', exact: true }).click()
    await expect.poll(() => words.getByRole('button', { name: 'um', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await inspector.getByRole('button', { name: 'Cut selected text', exact: true }).click()
    // The feedback sits beside the commands, inside the viewport (#44 review P2-2)
    const done = inspector.getByRole('status').filter({ hasText: /^Cut 1 word, 0\.\d s in total\./ })
    await done.waitFor()
    const shown = await done.boundingBox()
    expect(shown!.y).toBeGreaterThanOrEqual(0)
    expect(shown!.y + shown!.height).toBeLessThanOrEqual(900)
    await expect.poll(async () => (await liveDoc()).tracks[0]!.clips.length).toBe(3)
    const cut = await liveDoc()
    const [first, second, tail] = cut.tracks[0]!.clips
    expect([first!.inMs, first!.outMs, second!.inMs, second!.outMs]).toEqual([0, 860, 1540, 4000])
    expect(second!.startMs).toBe(860)
    expect(tail!.startMs).toBe(860 + 2460)
    // Saved text and timing: "Hello there" ends with "there", "nice shot" followed "nice" to its new place
    expect(cut.textTracks![0]!.clips.map(clip => [clip.text, clip.startMs, clip.durationMs])).toEqual([['Hello there', 200, 1020], ['nice shot', 1520, 1600]])
    await page.screenshot({ path: join(screenshots, 'transcript-cut.png'), animations: 'disabled' })
    // One undo restores the uncut clip and its captions exactly
    await page.keyboard.press('Control+z')
    await expect.poll(liveDoc).toEqual(captioned)

    // The first word of a caption, then the last word of one, each one undo step
    for (const [spoken, expected] of [['nice', ['Hello um there', 'shot']], ['there', ['Hello um', 'nice shot']]] as const) {
      await lane.getByRole('button', { name: /^Talking shot,/ }).first().click()
      await words.getByRole('button', { name: spoken, exact: true }).click()
      await inspector.getByRole('button', { name: 'Cut selected text', exact: true }).click()
      await expect.poll(async () => (await liveDoc()).textTracks![0]!.clips.map(clip => clip.text)).toEqual(expected)
      const edited = await liveDoc()
      expect(edited.textTracks![0]!.clips.every((clip, i, all) => i === 0 || all[i - 1]!.startMs + all[i - 1]!.durationMs <= clip.startMs)).toBe(true)
      await page.keyboard.press('Control+z')
      await expect.poll(liveDoc).toEqual(captioned)
    }

    // Cut again, select a word, then compare with the snapshot and restore it: the restored timeline is the captioned
    // one exactly, and the transcript shows its words with a selection count that matches what is pressed
    await lane.getByRole('button', { name: /^Talking shot,/ }).first().click()
    await words.getByRole('button', { name: 'um', exact: true }).click()
    await inspector.getByRole('button', { name: 'Cut selected text', exact: true }).click()
    await expect.poll(async () => (await liveDoc()).tracks[0]!.clips.length).toBe(3)
    await words.getByRole('button', { name: 'Hello', exact: true }).click()
    await expect.poll(() => inspector.getByText('1 selected', { exact: true }).count()).toBe(1)
    await toggle.click()
    const row = snapshots.getByRole('listitem', { name: 'Captioned', exact: true })
    await row.getByRole('button', { name: 'Compare', exact: true }).click()
    const banner = editor.getByRole('region', { name: 'A/B compare', exact: true })
    await banner.getByRole('button', { name: 'Restore as current', exact: true }).click()
    await expect.poll(() => banner.count()).toBe(0)
    await expect.poll(liveDoc).toEqual(captioned)
    await lane.getByRole('button', { name: /^Talking shot,/ }).first().click()
    await words.getByRole('button', { name: 'um', exact: true }).waitFor()
    const pressed = await words.locator('button[aria-pressed="true"]').count()
    expect(await inspector.getByText(`${pressed} selected`, { exact: true }).count()).toBe(1)
    // Restore is one undoable edit too
    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await liveDoc()).tracks[0]!.clips.length).toBe(3)
    expect(errors).toEqual([])
  }, 90_000)
})
