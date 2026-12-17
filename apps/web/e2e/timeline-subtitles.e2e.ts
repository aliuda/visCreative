import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type CanvasOp, type NodeView, type TextClip, type TimelineDoc } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// Issue #44: SRT / WebVTT import and export run entirely in the browser; no font or ASS filter is needed here.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-subtitles')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
let videoAsset: string
let sourceId: string
let sequence = 0
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const main = (node: NodeView) => node.slots.find(slot => slot.slotKey === 'main')!
const timelineDocument = (node: NodeView): TimelineDoc => {
  const content = main(node).content
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  return content.doc
}
const caption = (id: string, startMs: number, text = id): TextClip => ({ id, startMs, durationMs: 600, text, style: { preset: 'subtitle' }, fadeInMs: 0, fadeOutMs: 0 })
const savedDoc = async (nodeId: string) => timelineDocument((await nodes()).find(node => node.nodeId === nodeId)!)

async function createCut(title: string, texts: TextClip[] = []) {
  const { idMap } = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title, x: 700, y: ++sequence * 100 }])
  const nodeId = idMap.cut!
  const node = (await nodes()).find(node => node.nodeId === nodeId)!
  const doc: TimelineDoc = {
    version: 1, tracks: [{ id: `video-${sequence}`, kind: 'video', muted: false, volume: 1, clips: [
      { id: `shot-${sequence}`, source: { nodeId: sourceId, assetVersionId: videoAsset }, startMs: 0, inMs: 0, outMs: 2000, volume: 1, fadeInMs: 0, fadeOutMs: 0 },
    ] }],
    ...(texts.length ? { textTracks: [{ id: `text-${sequence}`, hidden: false, clips: texts }] } : {}),
  }
  await apply([{ op: 'timeline.set', slotId: main(node).slotId, expectedRevision: main(node).revision, doc }])
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  const card = page.getByRole('region', { name: new RegExp(`^Timeline ${title},`) })
  await card.getByText(new RegExp(`^${1 + texts.length} clips · `)).last().click()
  await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = page.getByRole('dialog', { name: title, exact: true })
  await editor.waitFor()
  return { nodeId, editor }
}

describe.skipIf(!ready)('Timeline subtitle interchange', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-subtitles-e2e-'))
    mkdirSync(screenshots, { recursive: true })
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'subtitles-e2e', secretStore: createMemorySecretStore(), runtimes: {},
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { video: { provider: 'mock' } } })
    spaceId = daemon.spaces.create('Subtitle interchange').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const video = join(dir, 'blue shot.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:size=320x180:rate=30:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-y', video], { windowsHide: true })
    videoAsset = (await admin.call('asset.import', { requestId: crypto.randomUUID(), path: video })).assetVersionId
    const created = await apply([{ op: 'node.create', tempId: 'source', kind: 'video', title: 'Subtitle shot', x: 40, y: 40, content: { assetVersionId: videoAsset } }])
    sourceId = created.idMap.source!
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    // The design target: the toolbar must hold the new control without crowding at a common laptop size
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, acceptDownloads: true })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
  })
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(screenshots, `failure-${sequence}.png`), animations: 'disabled' })
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it('imports a WebVTT file into a new track as one undoable edit, leaving a locked track untouched', async () => {
    const { editor, nodeId } = await createCut('Subtitle import', [caption('kept', 200)])
    const original = (await savedDoc(nodeId)).textTracks![0]!
    await editor.getByRole('group', { name: 'Text 1', exact: true }).getByRole('button', { name: 'Lock track', exact: true }).click()
    const vtt = [
      'WEBVTT', '',
      'NOTE exported elsewhere', '',
      '1', '00:00.500 --> 00:01.250 align:start', '<i>Hello</i> &amp; welcome', '',
      '00:00:01.000 --> 00:00:01.800', 'Second', 'two lines', '',
      'broken', 'not a timing line', '',
    ].join('\r\n')
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    const chooser = page.waitForEvent('filechooser')
    await editor.getByRole('menuitem', { name: 'Import .srt / .vtt…', exact: true }).click()
    await (await chooser).setFiles({ name: 'captions.vtt', mimeType: 'text/vtt', buffer: Buffer.from(`﻿${vtt}`) })
    await editor.getByText('Imported 2 captions to Text 2; skipped 1 invalid or unplaceable cue; 1 adjusted to fit timeline limits', { exact: true }).waitFor()
    await expect.poll(async () => (await savedDoc(nodeId)).textTracks?.[1]?.clips.map(clip => [clip.startMs, clip.durationMs, clip.text]))
      .toEqual([[500, 500, 'Hello & welcome'], [1000, 800, 'Second\ntwo lines']])
    expect((await savedDoc(nodeId)).textTracks![0]).toEqual(original)
    await page.screenshot({ path: join(screenshots, 'subtitles-imported.png'), animations: 'disabled' })
    // The toolbar keeps every control on one row at 1440 wide
    const toolbar = editor.locator('.vis-tl-toolbar')
    expect(await toolbar.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => (await savedDoc(nodeId)).textTracks?.length).toBe(1)
    expect((await savedDoc(nodeId)).textTracks![0]).toEqual(original)
  })

  it('exports one chosen track or all visible tracks as SRT and WebVTT downloads', async () => {
    const { editor } = await createCut('Subtitle export', [caption('first', 1250, 'First'), caption('second', 3000, 'Second')])
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    const srt = page.waitForEvent('download')
    await editor.getByRole('menuitem', { name: 'Export .srt', exact: true }).click()
    const srtFile = await srt
    expect(srtFile.suggestedFilename()).toBe('Subtitle export.srt')
    expect(readFileSync((await srtFile.path())!, 'utf8')).toBe('1\n00:00:01,250 --> 00:00:01,850\nFirst\n\n2\n00:00:03,000 --> 00:00:03,600\nSecond\n\n')
    await editor.getByText('Exported 2 captions to Subtitle export.srt', { exact: true }).waitFor()

    // A second track adds the scope choice; one chosen track is named in the file
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    const chooser = page.waitForEvent('filechooser')
    await editor.getByRole('menuitem', { name: 'Import .srt / .vtt…', exact: true }).click()
    await (await chooser).setFiles({ name: 'titles.srt', mimeType: 'application/x-subrip', buffer: Buffer.from('1\n00:00:00,000 --> 00:00:00,500\nTitle\n') })
    await editor.getByText('Imported 1 caption to Text 2', { exact: true }).waitFor()
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    const menu = editor.getByRole('menu', { name: 'SRT/VTT', exact: true })
    expect(await menu.getByRole('menuitemradio', { name: 'All visible text tracks', exact: true }).getAttribute('aria-checked')).toBe('true')
    await menu.getByRole('menuitemradio', { name: 'Text 2', exact: true }).click()
    const vtt = page.waitForEvent('download')
    await menu.getByRole('menuitem', { name: 'Export .vtt', exact: true }).click()
    const vttFile = await vtt
    expect(vttFile.suggestedFilename()).toBe('Subtitle export - Text 2.vtt')
    expect(readFileSync((await vttFile.path())!, 'utf8')).toBe('WEBVTT\n\n00:00:00.000 --> 00:00:00.500\nTitle\n\n')
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    await editor.getByRole('menuitemradio', { name: 'All visible text tracks', exact: true }).click()
    const all = page.waitForEvent('download')
    await editor.getByRole('menuitem', { name: 'Export .vtt', exact: true }).click()
    expect(readFileSync((await (await all).path())!, 'utf8').match(/^\S+(?= -->)/gm)).toEqual(['00:00:00.000', '00:00:01.250', '00:00:03.000'])
    // Escape closes the menu without closing the editor
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => editor.getByRole('menu', { name: 'SRT/VTT', exact: true }).count()).toBe(0)
    expect(await editor.isVisible()).toBe(true)
    expect(errors).toEqual([])
  })

  it('keeps plain-text angle brackets and entities through SRT and WebVTT download and reimport', async () => {
    const texts = ['2<3 and 5>4', '<music>', '&amp;']
    const { editor, nodeId } = await createCut('Subtitle literals', texts.map((text, index) => caption(`lit${index}`, index * 650, text)))
    for (const format of ['srt', 'vtt'] as const) {
      await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
      const download = page.waitForEvent('download')
      await editor.getByRole('menuitem', { name: `Export .${format}`, exact: true }).click()
      const file = await download
      const bytes = readFileSync((await file.path())!)
      await editor.getByText(`Exported 3 captions to Subtitle literals.${format}`, { exact: true }).waitFor()
      await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
      const chooser = page.waitForEvent('filechooser')
      await editor.getByRole('menuitem', { name: 'Import .srt / .vtt…', exact: true }).click()
      await (await chooser).setFiles({ name: file.suggestedFilename(), mimeType: format === 'srt' ? 'application/x-subrip' : 'text/vtt', buffer: bytes })
      await editor.getByText('Imported 3 captions to Text 2', { exact: true }).waitFor()
      await expect.poll(async () => (await savedDoc(nodeId)).textTracks?.[1]?.clips.map(clip => clip.text)).toEqual(texts)
      // Exporting the reimported track gives the same bytes back
      await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
      await editor.getByRole('menuitemradio', { name: 'Text 2', exact: true }).click()
      const again = page.waitForEvent('download')
      await editor.getByRole('menuitem', { name: `Export .${format}`, exact: true }).click()
      expect(readFileSync((await (await again).path())!).equals(bytes)).toBe(true)
      await page.keyboard.press('ControlOrMeta+z')
      await expect.poll(async () => (await savedDoc(nodeId)).textTracks?.length).toBe(1)
    }
    expect(errors).toEqual([])
  })

  it('treats a text track whose ID is "all" as a track, not the aggregate export', async () => {
    const { editor, nodeId } = await createCut('Subtitle scope')
    const node = (await nodes()).find(node => node.nodeId === nodeId)!
    await apply([{ op: 'timeline.set', slotId: main(node).slotId, expectedRevision: main(node).revision, doc: { ...timelineDocument(node), textTracks: [
      { id: 'all', hidden: false, clips: [caption('x1', 0, 'From all')] }, { id: 'b', hidden: false, clips: [caption('y1', 1000, 'From b')] },
    ] } }])
    await editor.getByRole('group', { name: 'Text 2', exact: true }).waitFor()
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    const menu = editor.getByRole('menu', { name: 'SRT/VTT', exact: true })
    expect(await menu.getByRole('menuitemradio').allTextContents()).toEqual(['All visible text tracks', 'Text 1', 'Text 2'])
    await menu.getByRole('menuitemradio', { name: 'Text 1', exact: true }).click()
    expect(await menu.getByRole('menuitemradio', { name: 'All visible text tracks', exact: true }).getAttribute('aria-checked')).toBe('false')
    const download = page.waitForEvent('download')
    await menu.getByRole('menuitem', { name: 'Export .srt', exact: true }).click()
    const file = await download
    expect(file.suggestedFilename()).toBe('Subtitle scope - Text 1.srt')
    expect(readFileSync((await file.path())!, 'utf8')).toBe('1\n00:00:00,000 --> 00:00:00,600\nFrom all\n\n')
    expect(errors).toEqual([])
  })

  it('disables export without captions and refuses imports when both text tracks are locked', async () => {
    const { editor, nodeId } = await createCut('Subtitle refusals')
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    expect(await editor.getByRole('menuitem', { name: 'Export .srt', exact: true }).isDisabled()).toBe(true)
    expect(await editor.getByText('No captions to export', { exact: true }).isVisible()).toBe(true)
    await page.keyboard.press('Escape')
    const node = (await nodes()).find(node => node.nodeId === nodeId)!
    const doc = timelineDocument(node)
    await apply([{ op: 'timeline.set', slotId: main(node).slotId, expectedRevision: main(node).revision, doc: { ...doc, textTracks: [
      { id: 'a', hidden: false, clips: [caption('a1', 0)] }, { id: 'b', hidden: false, clips: [caption('b1', 1000)] },
    ] } }])
    await editor.getByRole('group', { name: 'Text 2', exact: true }).waitFor()
    for (const name of ['Text 1', 'Text 2']) await editor.getByRole('group', { name, exact: true }).getByRole('button', { name: 'Lock track', exact: true }).click()
    await editor.getByRole('button', { name: 'SRT/VTT', exact: true }).click()
    const chooser = page.waitForEvent('filechooser')
    await editor.getByRole('menuitem', { name: 'Import .srt / .vtt…', exact: true }).click()
    await (await chooser).setFiles({ name: 'more.srt', mimeType: 'application/x-subrip', buffer: Buffer.from('00:00:05,000 --> 00:00:06,000\nMore\n') })
    await editor.getByText('Both text tracks are locked; unlock one to import captions', { exact: true }).waitFor()
    expect((await savedDoc(nodeId)).textTracks!.map(track => track.clips.length)).toEqual([1, 1])
  })
})
