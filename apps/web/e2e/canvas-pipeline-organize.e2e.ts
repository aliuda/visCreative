import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, MethodResult, NodeView } from '../../../packages/protocol/src/index'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// Real studiod + web host + Chrome with the fake Codex; no models or paid services. The whole-canvas Organize overview,
// its stage layout, Suggest settings, More layouts and single-frame release.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = process.env.VIS_PIPELINE_SHOTS ?? join(tmpdir(), 'vis-pipeline-organize')
const rid = () => crypto.randomUUID()
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: rid(), ops })
const preview = (): Promise<MethodResult<'canvas.organize.preview'>> => admin.call('canvas.organize.preview', {})
const layout = (items: NodeView[]) => items.map(({ nodeId, x, y, w, h, frameId }) => ({ nodeId, x, y, w, h, frameId })).sort((a, b) => a.nodeId.localeCompare(b.nodeId))
const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`)
const overview = () => page.getByRole('dialog', { name: '整理画布', exact: true })
const organizeButton = () => page.locator('.vis-canvas-toolbar').getByRole('button', { name: '整理画布', exact: true })
const menu = () => page.getByRole('menu', { name: '画布右键菜单', exact: true })
const zoneNames = { unlinked: '未关联', docs: '资料与总结', script: '分镜脚本', characters: '人物类资产', props_scenes: '道具与场景资产', other_assets: '其他资产', videos: '视频' } as const

async function settle() {
  let previous = ''
  await expect.poll(async () => {
    const current = await page.locator('.react-flow__viewport').evaluate(element => getComputedStyle(element).transform)
    const settled = current === previous
    previous = current
    return settled
  }, { intervals: [120], timeout: 5_000 }).toBe(true)
}
async function fitCanvas() {
  await page.getByRole('button', { name: '适应画布', exact: true }).click()
  await settle()
}
async function undo(redo = false) {
  await page.locator('.vis-canvas-wrap').focus()
  await page.keyboard.press(redo ? 'ControlOrMeta+Shift+Z' : 'ControlOrMeta+Z')
}
const shot = (name: string) => page.screenshot({ path: join(shots, name), animations: 'disabled' })
/** Screenshots wait for every rendered card picture, so they show real media instead of loading placeholders. */
async function mediaLoaded() {
  await expect.poll(() => page.locator('.react-flow__node img').evaluateAll(images => images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)), { timeout: 15_000 }).toBe(true)
}

/** A labeled PNG drawn by the browser, so cards and the overview thumbnails show something readable. */
async function picture(label: string, background: string, figure: string) {
  const base64 = await page.evaluate(([text, bg, fg]) => {
    const canvas = document.createElement('canvas')
    canvas.width = 480; canvas.height = 360
    const context = canvas.getContext('2d')!
    context.fillStyle = bg!; context.fillRect(0, 0, 480, 360)
    context.fillStyle = fg!; context.beginPath(); context.arc(240, 150, 78, 0, Math.PI * 2); context.fill()
    context.fillStyle = '#ffffff'; context.font = 'bold 40px sans-serif'; context.textAlign = 'center'; context.fillText(text!, 240, 320)
    return canvas.toDataURL('image/png').split(',')[1]!
  }, [label, background, figure])
  const space = daemon.spaces.get(spaceId)!
  const staged = await space.assets.stageBytes(Buffer.from(base64, 'base64'))
  return space.assets.registerVersion(space.db, { staged, kind: 'image', mime: 'image/png', origin: 'import', width: 480, height: 360 })
}
async function clip(name: string, color: string) {
  const path = join(dir, `${name}.mp4`)
  if (!existsSync(path)) execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path])
  const space = daemon.spaces.get(spaceId)!
  return space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(path), kind: 'video', mime: 'video/mp4', origin: 'import', width: 320, height: 180, durationMs: 1000 })
}
async function voice() {
  const path = join(dir, 'voice.wav')
  if (!existsSync(path)) execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=1', path])
  const space = daemon.spaces.get(spaceId)!
  return space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(path), kind: 'audio', mime: 'audio/wav', origin: 'import', durationMs: 1000 })
}

/**
 * A realistic, scattered project: an isolated note, a document chain feeding a script, a character with cover,
 * turnaround and voice, a prop and a scene setting, one raw still no setting claims, shot takes, a video chain and the
 * author's own mood-board frame.
 */
async function richCanvas() {
  const [front, side, lantern, dock, raw, moodA, moodB, keyframe] = [
    await picture('Lin · front', '#2f4f73', '#e7c9a9'), await picture('Lin · side', '#2f4f73', '#d8b48f'),
    await picture('Lantern', '#5a4423', '#f2c45a'), await picture('Harbor dock', '#1f4b4a', '#7fb7b0'),
    await picture('Raw still', '#4a3a55', '#c3a7d8'), await picture('Mood A', '#3c3c3c', '#9a9a9a'), await picture('Mood B', '#3c3c3c', '#b5b5b5'),
    await picture('Shot 1 first', '#24364d', '#a5c4e8'),
  ]
  const [take1, take2, drift, driftLong] = [await clip('take-1', 'navy'), await clip('take-2', 'teal'), await clip('drift', 'purple'), await clip('drift-long', 'maroon')]
  const lin = await voice()
  const media = (tempId: string, kind: 'image' | 'video' | 'audio', title: string, assetVersionId: string, x: number, y: number, extra: Partial<Extract<CanvasOp, { op: 'node.create' }>> = {}): CanvasOp =>
    ({ op: 'node.create', tempId, kind, title, x, y, w: kind === 'audio' ? 360 : 320, h: kind === 'audio' ? 140 : kind === 'video' ? 180 : 240, content: { assetVersionId }, ...extra })
  const { idMap } = await apply([
    { op: 'frame.create', tempId: 'mood', title: 'Mood board', x: -1000, y: 100, w: 820, h: 400 },
    media('moodA', 'image', 'Mood A', moodA.assetVersionId, -970, 160),
    media('moodB', 'image', 'Mood B', moodB.assetVersionId, -580, 160),
    { op: 'node.create', tempId: 'idea', kind: 'text', title: 'Loose idea', x: 2300, y: 1500, w: 320, h: 200, content: { text: 'A lantern that hums at low tide.' } },
    { op: 'node.create', tempId: 'notes', kind: 'text', title: 'Story notes', x: 1700, y: 1100, w: 320, h: 200, content: { text: 'Lin returns to the harbor at night.' } },
    { op: 'node.create', tempId: 'treatment', kind: 'text', title: 'Treatment', x: 200, y: 1400, w: 320, h: 200, inputNodeIds: ['notes'], content: { text: 'Two shots: arrival, then the lantern.' } },
    { op: 'node.create', tempId: 'script', kind: 'script', title: 'Harbor night', x: 1200, y: 100, inputNodeIds: ['treatment'] },
    media('front', 'image', 'Lin front', front.assetVersionId, 2400, 200),
    media('side', 'image', 'Lin turnaround', side.assetVersionId, 100, 700),
    media('voice', 'audio', 'Lin voice', lin.assetVersionId, 1500, 1500),
    media('lantern', 'image', 'Brass lantern', lantern.assetVersionId, 800, 1100),
    media('dock', 'image', 'Harbor dock', dock.assetVersionId, 2000, 700),
    media('raw', 'image', 'Raw still', raw.assetVersionId, 600, 300),
    media('keyframe', 'image', 'Shot 1 first frame', keyframe.assetVersionId, 1100, 900),
    media('take1', 'video', 'Shot 1 take', take1.assetVersionId, 300, 1000),
    media('take2', 'video', 'Shot 2 take', take2.assetVersionId, 2600, 1000),
    media('drift', 'video', 'Drift', drift.assetVersionId, 0, 200, { inputNodeIds: ['raw'] }),
    media('driftLong', 'video', 'Drift extended', driftLong.assetVersionId, 1800, 300, { inputNodeIds: ['drift'] }),
  ])
  const script = (await nodes()).find(node => node.nodeId === idMap.script)!
  const shots = await apply([{ op: 'script.patch', slotId: script.slots.find(slot => slot.slotKey === 'main')!.slotId, ops: [
    { kind: 'shot.insert', tempId: 'arrival', afterShotId: null, shot: { description: 'Lin arrives at the dock' } },
    { kind: 'shot.insert', tempId: 'glow', afterShotId: 'arrival', shot: { description: 'The lantern glows' } },
  ] }])
  await apply([
    { op: 'node.setMeta', nodeId: idMap.keyframe, shot: { scriptNodeId: idMap.script, shotId: shots.idMap.arrival, role: 'first' } },
    { op: 'node.setMeta', nodeId: idMap.take1, shot: { scriptNodeId: idMap.script, shotId: shots.idMap.arrival, role: 'video' } },
    { op: 'node.setMeta', nodeId: idMap.take2, shot: { scriptNodeId: idMap.script, shotId: shots.idMap.glow, role: 'video' } },
  ])
  await admin.call('entity.create', { requestId: rid(), kind: 'character', name: 'Lin', refs: [{ assetVersionId: front.assetVersionId }, { assetVersionId: side.assetVersionId }],
    members: [{ assetId: front.assetId, role: 'image' }, { assetId: side.assetId, role: 'image' }, { assetId: lin.assetId, role: 'voice' }] })
  await admin.call('entity.create', { requestId: rid(), kind: 'prop', name: 'Brass lantern', refs: [{ assetVersionId: lantern.assetVersionId }], members: [{ assetId: lantern.assetId, role: 'image' }] })
  await admin.call('entity.create', { requestId: rid(), kind: 'scene', name: 'Harbor dock', refs: [{ assetVersionId: dock.assetVersionId }], members: [{ assetId: dock.assetId, role: 'image' }] })
  await expect.poll(async () => { await fitCanvas(); return card(idMap.script).count() }, { timeout: 10_000 }).toBe(1)
  return idMap
}

describe.skipIf(!ready)('Whole-canvas Organize overview', () => {
  beforeAll(async () => {
    mkdirSync(shots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-pipeline-organize-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'pipeline-organize-e2e', secretStore: createMemorySecretStore(), providers: [], defaults: {},
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'),
        visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) } })
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async ({ task }) => {
    spaceId = daemon.spaces.create(`Harbor night ${task.name.slice(0, 12)}`).spaceId
    await admin.call('events.subscribe', { spaceId })
    errors.length = 0
    page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    const url = new URL(host.url)
    url.searchParams.set('space', spaceId)
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    await page.locator('.react-flow__pane').waitFor()
    await page.evaluate(() => document.fonts.ready)
  })
  afterEach(async ({ task }) => {
    try {
      if (task.result?.state === 'fail') await shot(`failure-${task.name.replaceAll(/[^a-z0-9]+/gi, '-')}.png`)
      expect(errors).toEqual([])
    } finally {
      for (const item of (await admin.call('work.list', { scope: 'space' })).items) {
        if (item.status === 'in_progress') await admin.call('work.recall', { requestId: rid(), workItemId: item.workItemId })
      }
      await page?.close()
    }
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    if (dir) removeTempDir(dir)
  })

  it('previews the whole canvas in a non-modal overview, organizes it into stage zones, shows the result and undoes exactly', async () => {
    const ids = await richCanvas()
    const before = layout(await nodes())
    await mediaLoaded()
    await shot('pipeline-e2e-before.png')
    // The overview always covers the whole canvas, whatever is selected.
    await card(ids.idea).locator('.vis-node-label').click()
    await organizeButton().click()
    await overview().waitFor()
    expect(await organizeButton().getAttribute('aria-expanded')).toBe('true')
    expect(await page.locator('dialog:modal').count()).toBe(0)
    expect(await overview().getByRole('radio').count()).toBe(0)
    expect(await overview().getByRole('combobox').count()).toBe(0)
    expect(await overview().getByRole('checkbox').count()).toBe(0)
    const planned = await preview()
    const { plan } = planned
    const zoneOf = (id: string) => plan.zones.find(zone => zone.nodeIds.includes(id))?.key
    expect(plan.zones.map(zone => zone.key)).toEqual(['unlinked', 'docs', 'script', 'characters', 'props_scenes', 'other_assets', 'videos'])
    expect([ids.idea, ids.notes, ids.treatment, ids.script, ids.front, ids.side, ids.voice, ids.lantern, ids.dock, ids.raw, ids.take1, ids.take2, ids.drift, ids.driftLong].map(zoneOf))
      .toEqual(['unlinked', 'docs', 'docs', 'script', 'characters', 'characters', 'characters', 'props_scenes', 'props_scenes', 'other_assets', 'videos', 'videos', 'videos', 'videos'])
    expect(zoneOf(ids.moodA)).toBeUndefined()
    expect(planned.unclassifiedMediaNodeIds).toEqual([ids.raw])
    for (const zone of plan.zones) await overview().getByRole('listitem', { name: `${zoneNames[zone.key]}，${zone.nodeIds.length} 个节点`, exact: true }).waitFor()
    await overview().getByText('不会删除任何节点', { exact: true }).waitFor()
    await overview().getByText('其中未归类资产 1 个', { exact: true }).waitFor()
    await overview().getByText(`移动 ${plan.ops.length} 个节点 · 保留 1 个已有框原位不动`, { exact: true }).waitFor()
    await overview().getByText('有 1 个素材还没有归入设定', { exact: true }).waitFor()
    await overview().getByRole('button', { name: '请 Agent 建议设定', exact: true }).waitFor()
    await overview().getByLabel('展开人物类资产的节点', { exact: true }).click()
    await expect.poll(() => overview().locator('.vis-pipeline-samples img').evaluateAll(images => images.filter(image => (image as HTMLImageElement).naturalWidth > 0).length)).toBeGreaterThanOrEqual(2)
    await mediaLoaded()
    await shot('pipeline-e2e-overview.png')
    expect(layout(await nodes())).toEqual(before)

    const viewport = await page.locator('.react-flow__viewport').evaluate(element => getComputedStyle(element).transform)
    await overview().getByRole('button', { name: '确认整理', exact: true }).click()
    await overview().waitFor({ state: 'hidden' })
    const notice = page.getByRole('status').filter({ hasText: `已整理 ${plan.ops.length} 个节点` })
    await notice.waitFor()
    await expect.poll(async () => layout(await nodes())).not.toEqual(before)
    const after = layout(await nodes())
    // No camera jump: the viewport stays where the author left it.
    expect(await page.locator('.react-flow__viewport').evaluate(element => getComputedStyle(element).transform)).toBe(viewport)
    const arranged = new Map((await nodes()).map(node => [node.nodeId, node]))
    const span = (key: string) => {
      const members = plan.zones.find(zone => zone.key === key)!.nodeIds.map(id => arranged.get(id)!)
      return { left: Math.min(...members.map(node => node.x)), right: Math.max(...members.map(node => node.x + node.w)),
        top: Math.min(...members.map(node => node.y)), bottom: Math.max(...members.map(node => node.y + node.h)) }
    }
    expect(span('unlinked').right).toBeLessThan(span('docs').left)
    expect(span('docs').right).toBeLessThan(span('script').left)
    expect(span('script').right).toBeLessThan(span('characters').left)
    expect(span('characters').right).toBeLessThan(span('videos').left)
    expect(span('characters').bottom).toBeLessThan(span('props_scenes').top)
    for (const id of [ids.mood, ids.moodA, ids.moodB]) expect(after.find(node => node.nodeId === id)).toEqual(before.find(node => node.nodeId === id))
    for (const node of arranged.values()) if (node.kind !== 'frame' && node.nodeId !== ids.moodA && node.nodeId !== ids.moodB) expect(node.frameId ?? null).toBeNull()

    const show = notice.getByRole('button', { name: '定位到结果', exact: true })
    await expect.poll(() => show.isEnabled()).toBe(true)
    await show.click()
    await settle()
    expect(await page.locator('.react-flow__viewport').evaluate(element => getComputedStyle(element).transform)).not.toBe(viewport)
    // The whole canvas shows the zones beside the author's untouched frame.
    await fitCanvas()
    await mediaLoaded()
    await shot('pipeline-e2e-after.png')

    await undo()
    await expect.poll(async () => layout(await nodes())).toEqual(before)
    await undo(true)
    await expect.poll(async () => layout(await nodes())).toEqual(after)

    await organizeButton().click()
    await overview().getByText('画布已经按创作阶段排好，没有需要移动的节点。', { exact: true }).waitFor()
    expect(await overview().getByRole('button', { name: '确认整理', exact: true }).isDisabled()).toBe(true)
    expect((await preview()).plan.ops).toEqual([])
    await page.keyboard.press('Escape')
    await overview().waitFor({ state: 'hidden' })
    await expect.poll(() => organizeButton().evaluate(button => button === document.activeElement)).toBe(true)
  }, 90_000)

  it('asks the Library session for setting proposals it cannot bypass, and reflects the accepted setting after Refresh', async () => {
    const raw = await picture('Raw still', '#4a3a55', '#c3a7d8')
    const take = await clip('drift', 'purple')
    const { idMap } = await apply([
      { op: 'node.create', tempId: 'raw', kind: 'image', title: 'Raw still', x: 0, y: 0, w: 320, h: 240, content: { assetVersionId: raw.assetVersionId } },
      { op: 'node.create', tempId: 'drift', kind: 'video', title: 'Drift', x: 900, y: 400, w: 320, h: 180, inputNodeIds: ['raw'], content: { assetVersionId: take.assetVersionId } },
    ])
    await card(idMap.raw).waitFor()
    await organizeButton().click()
    const suggest = overview().getByRole('button', { name: '请 Agent 建议设定', exact: true })
    await suggest.click()
    await overview().getByRole('status').filter({ hasText: '先在资产库选择负责整理的会话。' }).waitFor()
    await overview().getByRole('button', { name: '打开资产库', exact: true }).waitFor()
    expect((await admin.call('library.runList', { limit: 5 })).runs).toEqual([])

    const { item } = await admin.call('work.create', { requestId: rid(), title: 'Library curator', chat: { agentKind: 'codex' } })
    const sessionId = item.sessions[0]!.sessionId
    await admin.call('library.setSession', { sessionId })
    await suggest.click()
    await overview().getByRole('status').filter({ hasText: '已请 Agent 提出设定建议。在资产库确认后点刷新预览。' }).waitFor()
    // One request per preview: asking again would start a second run.
    expect(await suggest.isDisabled()).toBe(true)
    const runs = (await admin.call('library.runList', { limit: 5 })).runs
    expect(runs).toMatchObject([{ kind: 'merge', sessionId }])
    await expect.poll(async () => (await admin.call('session.getTranscript', { sessionId, limit: 50 })).items
      .filter((entry: { kind: string }) => entry.kind === 'user').map((entry: { payload: { text: string } }) => entry.payload.text).join('\n'), { timeout: 15_000 })
      .toContain(`Canvas media nodes not yet in any setting: ${idMap.raw}`)
    // The Agent's turn tried a direct setting write first (refused by studiod), then proposed into the task's run.
    await expect.poll(async () => (await admin.call('session.getTranscript', { sessionId, limit: 50 })).items
      .some((entry: { kind: string; payload: { text?: string } }) => entry.kind === 'assistant_text' && entry.payload.text === 'Completed settings suggestion'), { timeout: 15_000 }).toBe(true)
    // Nothing is written for the author: no setting exists until they accept one.
    expect((await admin.call('entity.list', {})).items).toEqual([])
    const [proposal, ...others] = (await admin.call('entity.proposalList', { status: 'pending' })).items
    expect(others).toEqual([])
    expect(proposal).toMatchObject({ runId: runs[0]!.runId, sessionId, name: 'Raw still figure', members: [{ assetId: raw.assetId, role: 'image' }] })
    expect(await overview().getByRole('button', { name: '确认整理', exact: true }).isEnabled()).toBe(true)

    // The author accepts the proposal in the Library; the open overview goes stale instead of replanning by itself.
    await admin.call('entity.proposalResolve', { requestId: rid(), proposalId: proposal.proposalId, accept: true })
    expect((await admin.call('entity.list', {})).items).toMatchObject([{ name: 'Raw still figure', members: [{ assetId: raw.assetId, role: 'image' }] }])
    await overview().getByText('画布或设定已更新', { exact: true }).waitFor()
    expect(await overview().getByRole('button', { name: '确认整理', exact: true }).isDisabled()).toBe(true)
    await overview().getByText('刷新预览后才能整理', { exact: true }).waitFor()
    await overview().getByRole('button', { name: '刷新预览', exact: true }).click()
    await overview().getByRole('listitem', { name: '人物类资产，1 个节点', exact: true }).waitFor()
    expect(await overview().getByText('有 1 个素材还没有归入设定', { exact: true }).count()).toBe(0)
    expect(await overview().getByRole('button', { name: '确认整理', exact: true }).isEnabled()).toBe(true)

    // A live card edit marks it stale too; Organize waits for the refreshed plan.
    await apply([{ op: 'node.layout', nodeId: idMap.drift, x: 1400, y: 600 }])
    await overview().getByText('画布或设定已更新', { exact: true }).waitFor()
    await overview().getByRole('button', { name: '刷新预览', exact: true }).click()
    await expect.poll(() => overview().getByText('画布或设定已更新', { exact: true }).count()).toBe(0)
    await overview().getByRole('button', { name: '确认整理', exact: true }).click()
    await overview().waitFor({ state: 'hidden' })
    expect((await preview()).plan.ops).toEqual([])
  }, 90_000)

  it('releases a top-level frame and keeps its contents, and refuses a frame that holds a working document', async () => {
    const { idMap } = await apply([
      { op: 'frame.create', tempId: 'shell', title: 'Old group', x: 0, y: 0, w: 760, h: 360 },
      { op: 'node.create', tempId: 'a', kind: 'text', title: 'Keep A', x: 30, y: 60, w: 320, h: 200, content: { text: 'First kept card' } },
      { op: 'node.create', tempId: 'b', kind: 'text', title: 'Keep B', x: 400, y: 60, w: 320, h: 200, content: { text: 'Second kept card' } },
      { op: 'frame.create', tempId: 'notes', title: 'Agent notes', x: 1000, y: 0, w: 420, h: 320 },
      { op: 'node.create', tempId: 'plan', kind: 'text', title: 'Plan', purpose: 'working', x: 1040, y: 60, w: 320, h: 200, content: { text: 'Working plan' } },
    ])
    await card(idMap.b).waitFor()
    await fitCanvas()
    const before = layout(await nodes())
    expect(before.filter(node => node.frameId === idMap.shell).map(node => node.nodeId).sort()).toEqual([idMap.a, idMap.b].sort())
    await page.locator(`.react-flow__node[data-id="${idMap.shell}"] .vis-frame-header`).getByText('Old group', { exact: true }).click({ button: 'right' })
    await menu().getByRole('menuitem', { name: '解散框（保留内容）', exact: true }).click()
    const confirm = page.getByRole('dialog', { name: '解散框', exact: true })
    await confirm.getByText('解散『Old group』，框里的 2 个节点留在原位。可以撤销。', { exact: true }).waitFor()
    // The modal owns the keyboard: Cancel has the focus, and Delete opens no second, destructive dialog.
    await expect.poll(() => confirm.getByRole('button', { name: '取消', exact: true }).evaluate(button => button === document.activeElement)).toBe(true)
    await page.keyboard.press('Delete')
    expect(await page.locator('dialog:modal').count()).toBe(1)
    await confirm.getByRole('button', { name: '解散框', exact: true }).click()
    await confirm.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await nodes()).some(node => node.nodeId === idMap.shell)).toBe(false)
    const released = layout(await nodes())
    for (const id of [idMap.a, idMap.b]) expect(released.find(node => node.nodeId === id)).toEqual({ ...before.find(node => node.nodeId === id)!, frameId: null })
    await undo()
    await expect.poll(async () => layout(await nodes())).toEqual(before)

    await page.locator(`.react-flow__node[data-id="${idMap.notes}"] .vis-frame-header`).getByText('Agent notes', { exact: true }).click({ button: 'right' })
    await menu().getByRole('menuitem', { name: '解散框（保留内容）', exact: true }).click()
    await confirm.getByRole('button', { name: '解散框', exact: true }).click()
    await confirm.getByRole('alert').getByText('框内有工作文档，请先移出文档再解散', { exact: true }).waitFor()
    await confirm.getByRole('button', { name: '取消', exact: true }).click()
    await confirm.waitFor({ state: 'hidden' })
    // The canvas, not the page, gets the focus back.
    await expect.poll(() => page.evaluate(() => document.activeElement?.classList.contains('vis-canvas-wrap') ?? false)).toBe(true)
    expect(layout(await nodes())).toEqual(before)
  }, 60_000)

  it('keeps explicit layouts behind More layouts: Frame by category leaves uncategorized cards alone, and Frame groups opens the group editor', async () => {
    const { idMap } = await apply([
      { op: 'node.create', tempId: 'hero', kind: 'text', title: 'Hero', category: '人物', x: 600, y: 40, w: 300, h: 180, content: { text: 'Lin, a lantern keeper' } },
      { op: 'node.create', tempId: 'rival', kind: 'text', title: 'Rival', category: '人物', x: 40, y: 500, w: 300, h: 180, content: { text: 'Bo, a ferryman' } },
      { op: 'node.create', tempId: 'pier', kind: 'text', title: 'Pier', category: '场景', x: 1200, y: 300, w: 300, h: 180, content: { text: 'A wet pier at night' } },
      { op: 'node.create', tempId: 'loose', kind: 'text', title: 'Loose line', x: 1500, y: 900, w: 300, h: 180, content: { text: 'Uncategorized thought' } },
    ])
    await expect.poll(async () => { await fitCanvas(); return card(idMap.loose).count() }, { timeout: 10_000 }).toBe(1)
    const before = layout(await nodes())
    await organizeButton().click()
    await overview().getByRole('button', { name: '更多排布…', exact: true }).click()
    await overview().getByRole('menu', { name: '更多排布', exact: true }).getByRole('menuitem', { name: /^按类别建框/ }).click()
    await overview().waitFor({ state: 'hidden' })
    await expect.poll(async () => (await nodes()).filter(node => node.kind === 'frame').map(node => node.frame!.title).sort()).toEqual(['人物', '场景'])
    const framed = await nodes()
    expect(framed.some(node => node.frame?.title === '未分类')).toBe(false)
    expect(layout(framed).find(node => node.nodeId === idMap.loose)).toEqual(before.find(node => node.nodeId === idMap.loose))
    await undo()
    await expect.poll(async () => layout(await nodes())).toEqual(before)

    await organizeButton().click()
    await overview().getByRole('button', { name: '更多排布…', exact: true }).click()
    await overview().getByRole('menuitem', { name: /^手工分组…/ }).click()
    const groups = page.getByRole('dialog', { name: '手工分组', exact: true })
    await groups.waitFor()
    expect(await groups.getByRole('radio').count()).toBe(0)
    expect(await groups.getByRole('checkbox').count()).toBe(0)
    await groups.getByRole('textbox', { name: '第 1 组标题', exact: true }).waitFor()
    // The scope line counts the group members, whatever is selected.
    await groups.getByText('只为分组里的 4 个节点建框，其他节点不动；保留内容和连线，可一次撤销。', { exact: true }).waitFor()
    await groups.getByRole('button', { name: '确认整理', exact: true }).click()
    await groups.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await nodes()).filter(node => node.kind === 'frame').length).toBeGreaterThan(0)
    await undo()
    await expect.poll(async () => layout(await nodes())).toEqual(before)
  }, 60_000)
})
