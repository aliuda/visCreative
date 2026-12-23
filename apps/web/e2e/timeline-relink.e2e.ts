import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, MediaProxyView, NodeView, TimelineClip, TimelineDoc } from '@vis/protocol'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 2.4 against a real studiod: lost files show as offline, identical bytes come back without an edit, and other
// files replace their sources in one revision and one undo step. Clips are generated here; nothing leaves the machine.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-relink')
let dir: string
let spaceId: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let timelineId = ''
const errors: string[] = []
/** Answers for calls that must not reach studiod: the system folder dialog, and proxy states no short clip gets */
const answers = new Map<string, (params: { assetVersionIds?: string[] }) => unknown>()
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
async function saved() {
  const slot = (await nodes()).find(node => node.nodeId === timelineId)!.slots.find(slot => slot.slotKey === 'main')!
  if (slot.content.type !== 'timeline') throw new Error('Expected a timeline document')
  return { doc: slot.content.doc, revision: slot.revision, slotId: slot.slotId }
}
const clips = (doc: TimelineDoc) => doc.tracks.flatMap(track => track.clips)

type Footage = { nodeId: string; version: string; path: string }
/** The hue makes the bytes differ, so equal names and lengths never mean equal content */
function record(folder: string, name: string, seconds: number, hue: number) {
  const target = join(dir, 'footage', folder)
  mkdirSync(target, { recursive: true })
  const path = join(target, name)
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=160x90:rate=30:duration=${seconds}`, '-vf', `hue=h=${hue}`, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-g', '30', '-pix_fmt', 'yuv420p', path], { shell: false, windowsHide: true })
  return path
}
async function footage(name: string, seconds: number, y: number): Promise<Footage> {
  const path = record('original', name, seconds, 0)
  const asset = await admin.call('asset.import', { requestId: crypto.randomUUID(), path })
  const { idMap } = await apply([{ op: 'node.create', tempId: 'n', kind: 'video', title: name.replace('.webm', ''), x: 40, y, content: { assetVersionId: asset.assetVersionId } }])
  return { nodeId: idMap.n!, version: asset.assetVersionId, path }
}
function blobOf(version: string) {
  const space = daemon.spaces.get(spaceId)!
  return space.assets.blobPath(space.assets.getVersion(space.db, version)!.blobHash)
}
const lose = (...sources: Footage[]) => { for (const { version } of sources) renameSync(blobOf(version), `${blobOf(version)}.lost`) }
const clip = (id: string, source: Footage, startMs: number, inMs: number, outMs: number, over: Partial<TimelineClip> = {}): TimelineClip =>
  ({ id, source: { nodeId: source.nodeId, assetVersionId: source.version }, startMs, inMs, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0, ...over })
const cut = (main: TimelineClip[], over: TimelineClip[] = []): TimelineDoc => ({ version: 1, tracks: [
  { id: 'main', kind: 'video', muted: false, volume: 1, clips: main },
  { id: 'over', kind: 'overlay', muted: false, volume: 1, clips: over },
] })

/** A new timeline per test, so its editor starts with a clean draft */
async function openCut(source: Footage, doc: TimelineDoc): Promise<Locator> {
  const open = page.getByRole('button', { name: 'Close editor', exact: true })
  if (await open.count()) await open.click()
  if (timelineId) await apply([{ op: 'node.delete', nodeId: timelineId }])
  timelineId = (await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Relink cut', x: 700, y: 160, content: { timelineFrom: [source.nodeId] } }])).idMap.cut!
  const { slotId, revision } = await saved()
  await apply([{ op: 'timeline.set', slotId, expectedRevision: revision, doc }])
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await page.getByRole('region', { name: /^Timeline Relink cut,/ }).getByText(/clips? · /).click()
  await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Relink cut', exact: true })
  await editor.getByRole('group', { name: 'Video lane', exact: true }).waitFor()
  return editor
}
const offlineNotice = (editor: Locator, count: number) => editor.getByRole('status').filter({ hasText: count === 1 ? '1 source is offline.' : `${count} sources are offline.` })
async function openRelink(editor: Locator) {
  await editor.getByRole('button', { name: 'Relink…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Relink offline sources', exact: true })
  await dialog.waitFor()
  return dialog
}
async function searchIn(dialog: Locator, path: string) {
  await dialog.getByRole('textbox', { name: 'File or folder path', exact: true }).fill(path)
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await dialog.getByText(/^Looked at \d+ files?\.$/).waitFor({ timeout: 20_000 })
}
const choice = (dialog: Locator, source: string) => dialog.getByRole('group', { name: source, exact: true })

describe.skipIf(!ready)('Timeline source relink', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-relink-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'vis-relink-e2e', secretStore: createMemorySecretStore(), runtimes: {}, providers: [], defaults: {} })
    spaceId = daemon.spaces.create('Relink acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
      const server = route.connectToServer()
      route.onMessage(message => {
        const request = JSON.parse(String(message))
        const answer = answers.get(request.method)
        if (answer) route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer(request.params) }))
        else server.send(message)
      })
    })
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
  }, 60_000)
  afterEach(async ({ task }) => {
    answers.clear()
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

  it('relinks three lost sources in five clips on two tracks as one revision and one undo', async () => {
    const [a, b, c] = [await footage('batch-a.webm', 6, 40), await footage('batch-b.webm', 5, 260), await footage('batch-c.webm', 4, 480)]
    record('batch', 'batch-a.webm', 6, 120)
    record('batch', 'batch-b.webm', 5, 120)
    // Another length contradicts, so this one needs the author
    record('batch', 'batch-c.webm', 8, 120)
    lose(a, b, c)
    const doc = cut([clip('a1', a, 0, 500, 2500), clip('b1', b, 2000, 0, 3000), clip('a2', a, 5000, 3000, 5000), clip('c1', c, 7000, 1000, 3000)], [clip('a3', a, 500, 0, 1000, { overlay: { x: 0.5, y: 0.5, width: 0.3, opacity: 1 } })])
    const editor = await openCut(a, doc)
    await offlineNotice(editor, 3).waitFor()
    const before = await saved()
    const nodeCount = (await nodes()).length
    await page.screenshot({ path: join(screenshots, 'offline.png') })

    const dialog = await openRelink(editor)
    expect(await dialog.getAttribute('aria-modal')).toBe('true')
    await searchIn(dialog, join(dir, 'footage', 'batch'))
    await dialog.getByText('Looked at 3 files.', { exact: true }).waitFor()
    expect(await choice(dialog, 'batch-a.webm').getByRole('radio').first().isChecked()).toBe(true)
    expect(await choice(dialog, 'batch-b.webm').getByRole('radio').first().isChecked()).toBe(true)
    const uncertain = choice(dialog, 'batch-c.webm')
    expect(await uncertain.getByRole('radio', { name: 'Leave offline', exact: true }).isChecked()).toBe(true)
    await uncertain.getByText('length is 8 s, was 4 s').waitFor()
    await dialog.getByRole('button', { name: 'Relink 2', exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'choices.png') })
    await uncertain.getByRole('radio').first().check()

    // Keys pressed in the dialog never reach the timeline behind it
    await page.keyboard.press('Delete')
    await page.keyboard.press('m')
    await page.keyboard.press('Control+z')
    expect((await saved()).revision).toBe(before.revision)

    await dialog.getByText(/These new nodes stay there if you undo/).waitFor()
    await dialog.getByRole('button', { name: 'Relink 3', exact: true }).click()
    const done = page.getByRole('dialog', { name: 'Done', exact: true })
    await done.getByText('Relinked 3 sources in 5 clips. One undo brings everything back.', { exact: true }).waitFor({ timeout: 20_000 })
    await done.getByText('All sources are online.', { exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'done.png') })
    await done.getByRole('button', { name: 'Close', exact: true }).click()
    await editor.getByText('Saved', { exact: true }).waitFor()
    await expect.poll(async () => (await saved()).revision).toBe(before.revision + 1)

    const after = (await saved()).doc
    const lost = new Set([a.version, b.version, c.version])
    expect(clips(after).some(item => lost.has(item.source.assetVersionId))).toBe(false)
    const bare = (doc: TimelineDoc) => clips(doc).map(({ source: _source, ...rest }) => rest)
    expect(bare(after)).toEqual(bare(before.doc))
    expect(await nodes()).toHaveLength(nodeCount + 3)

    await page.keyboard.press('Control+z')
    await expect.poll(async () => (await saved()).doc).toEqual(before.doc)
    expect((await saved()).revision).toBe(before.revision + 2)
    // The clips point at the lost files again, and the new nodes stay
    await offlineNotice(editor, 3).waitFor()
    expect(await nodes()).toHaveLength(nodeCount + 3)
  }, 90_000)

  it('restores a missing and a damaged file from renamed copies without a revision', async () => {
    const [gone, damaged] = [await footage('restore-gone.webm', 3, 700), await footage('restore-damaged.webm', 4, 920)]
    mkdirSync(join(dir, 'footage', 'copies'), { recursive: true })
    copyFileSync(gone.path, join(dir, 'footage', 'copies', 'copy (2).webm'))
    copyFileSync(damaged.path, join(dir, 'footage', 'copies', 'something else.webm'))
    lose(gone)
    truncateSync(blobOf(damaged.version), 100)
    const editor = await openCut(gone, cut([clip('g', gone, 0, 0, 2000), clip('d', damaged, 2000, 0, 2000)]))
    await offlineNotice(editor, 2).waitFor()
    const before = await saved()
    const nodeCount = (await nodes()).length
    const dialog = await openRelink(editor)
    await dialog.getByText(/^File damaged · /).waitFor()
    await searchIn(dialog, join(dir, 'footage', 'copies'))
    expect(await dialog.getByText('Original file found', { exact: true }).count()).toBe(2)
    await dialog.getByRole('button', { name: 'Relink 2', exact: true }).click()
    await page.getByRole('dialog', { name: 'Done', exact: true }).getByText(/^Restored the original files of 2 sources\./).waitFor()
    await page.keyboard.press('Escape')
    await offlineNotice(editor, 2).waitFor({ state: 'detached' })
    expect(existsSync(blobOf(gone.version))).toBe(true)
    expect(await saved()).toEqual(before)
    expect(await nodes()).toHaveLength(nodeCount)
    const status = await admin.call('media.sourceStatus', { assetVersionIds: [gone.version, damaged.version] })
    expect(status.sources.map(source => source.state)).toEqual(['online', 'online'])
  }, 60_000)

  it('names every clip a short file cannot fill, changes nothing, and lets the author leave that source offline', async () => {
    const [long, fine] = [await footage('short-long.webm', 6, 1140), await footage('short-fine.webm', 3, 1360)]
    record('short', 'short-long.webm', 2, 120)
    record('short', 'short-fine.webm', 3, 120)
    lose(long, fine)
    const editor = await openCut(long, cut([clip('l1', long, 0, 0, 1000), clip('l2', long, 1000, 1000, 4000), clip('f', fine, 4000, 0, 2000), clip('l3', long, 6000, 0, 6000)]))
    await offlineNotice(editor, 2).waitFor()
    const before = await saved()
    const nodeCount = (await nodes()).length
    const dialog = await openRelink(editor)
    await searchIn(dialog, join(dir, 'footage', 'short'))
    await choice(dialog, 'short-long.webm').getByRole('radio').first().check()
    await dialog.getByRole('button', { name: 'Relink 2', exact: true }).click()
    const refusal = dialog.getByRole('alert')
    await refusal.getByText(/needs 4 s, the new file has 2 s$/).waitFor()
    await refusal.getByText(/needs 6 s, the new file has 2 s$/).waitFor()
    expect(await refusal.getByRole('listitem').count()).toBe(2)
    await page.screenshot({ path: join(screenshots, 'too-short.png') })
    expect(await saved()).toEqual(before)
    expect(await nodes()).toHaveLength(nodeCount)
    await refusal.getByRole('button', { name: 'Leave “short-long.webm” offline', exact: true }).click()
    await dialog.getByRole('button', { name: 'Relink 1', exact: true }).click()
    const done = page.getByRole('dialog', { name: 'Done', exact: true })
    await done.getByText('1 source is still offline.', { exact: true }).waitFor()
    await done.getByRole('button', { name: 'Close', exact: true }).click()
    await expect.poll(async () => (await saved()).revision).toBe(before.revision + 1)
    await offlineNotice(editor, 1).waitFor()
  }, 60_000)

  it('asks for a pasted path where no folder dialog opens, and reports a path that is not there', async () => {
    const source = await footage('picker.webm', 2, 1580)
    lose(source)
    const editor = await openCut(source, cut([clip('p', source, 0, 0, 1000)]))
    const dialog = await openRelink(editor)
    answers.set('fs.pickDirectory', () => ({ cancelled: false, unsupported: true }))
    await dialog.getByRole('button', { name: 'Choose folder…', exact: true }).click()
    await dialog.getByText('The system folder picker is not available here. Paste a path instead.', { exact: true }).waitFor()
    const missing = join(dir, 'footage', 'nowhere')
    await dialog.getByRole('textbox', { name: 'File or folder path', exact: true }).fill(missing)
    await page.keyboard.press('Enter')
    await dialog.getByRole('alert').filter({ hasText: 'The search failed:' }).waitFor()
    await dialog.getByRole('button', { name: `Remove ${missing}`, exact: true }).click()
    await dialog.getByRole('alert').waitFor({ state: 'detached' })
    // The folder the system dialog returned is searched like a pasted one
    record('picked', 'picker.webm', 2, 120)
    answers.set('fs.pickDirectory', () => ({ cancelled: false, unsupported: false, path: join(dir, 'footage', 'picked') }))
    await dialog.getByRole('button', { name: 'Choose folder…', exact: true }).click()
    await dialog.getByRole('button', { name: 'Relink 1', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    // Escape closed the dialog, not the editor
    expect(await editor.isVisible()).toBe(true)
  }, 60_000)

  it('shows proxy states on media cards, clears them from the source monitor and says exports use the original', async () => {
    const source = await footage('proxy.webm', 2, 1800)
    let state: MediaProxyView['state'] = 'none'
    const cleared: unknown[] = []
    answers.set('media.proxyStatus', ({ assetVersionIds = [] }) => ({ proxies: assetVersionIds.map(assetVersionId => {
      const has = assetVersionId === source.version && state === 'ready'
      return { assetVersionId, state: assetVersionId === source.version ? state : 'none', bytes: has ? 3 * 1024 ** 2 : 0, ranges: has ? [{ startMs: 0, endMs: 2000, height: 360 }] : [] }
    }) }))
    answers.set('media.proxyClear', params => { cleared.push(params); state = 'none'; return { freedBytes: 3 * 1024 ** 2 } })
    const editor = await openCut(source, cut([clip('x', source, 0, 0, 1000)]))
    const card = editor.getByRole('button', { name: 'proxy', exact: true })
    await card.waitFor()
    // Footage without a proxy is the normal case and carries no mark
    expect(await editor.locator('.vis-tl-proxy-badge').count()).toBe(0)
    expect(await card.getAttribute('aria-description')).toBeNull()
    state = 'generating'
    await card.getByText('Making…', { exact: true }).waitFor({ timeout: 15_000 })
    state = 'ready'
    await card.getByText('Proxy', { exact: true }).waitFor()
    expect(await card.getAttribute('aria-description')).toBe('Preview proxy ready')
    await editor.getByRole('button', { name: 'Open in source monitor: proxy', exact: true }).click()
    const monitor = editor.getByRole('tabpanel', { name: /^Source monitor: / })
    await monitor.getByText('Preview proxies: 3 MB', { exact: true }).waitFor()
    await monitor.getByText('Exports always use the original.', { exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'proxies.png') })
    await monitor.getByRole('button', { name: 'Clear preview proxies', exact: true }).click()
    await monitor.getByText('Freed 3 MB.', { exact: true }).waitFor()
    expect(cleared).toEqual([{ assetVersionIds: [source.version] }])
    await card.locator('.vis-tl-proxy-badge').waitFor({ state: 'detached' })
    expect(clips((await saved()).doc)[0]!.source.assetVersionId).toBe(source.version)
  }, 60_000)

  it('recognizes a browser upload by the name of the author\'s file, not of the temporary copy', async () => {
    const path = record('upload', 'pier take 4.webm', 1, 60)
    const uploaded = await page.evaluate(async ({ bytes, query }) => {
      const response = await fetch(`/upload?t=${encodeURIComponent(sessionStorage.getItem('vis-token')!)}&${query}`, { method: 'POST', body: new Uint8Array(bytes) })
      return await response.json() as { assetVersionId: string }
    }, { bytes: [...readFileSync(path)], query: new URLSearchParams({ space: spaceId, name: 'pier take 4.webm' }).toString() })
    const space = daemon.spaces.get(spaceId)!
    expect(space.assets.getVersion(space.db, uploaded.assetVersionId)).toMatchObject({ sourceFilename: 'pier take 4.webm', startTimecode: '' })
  })

  it('raised no page error', () => { expect(errors).toEqual([]) })
})
