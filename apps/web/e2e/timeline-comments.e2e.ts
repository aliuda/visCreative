import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { isCollaborationMethod, PROTOCOL_VERSION, type CanvasOp, type NodeView, type TimelineCommentThread, type TimelineDoc } from '../../../packages/protocol/src/index'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { cloudServer } from '../../../services/studiod/src/testing/cloud-server'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { createMockCollaborationHost } from './mock-collaboration-host'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 2.6 against a real studiod, the vis MCP and a fake Codex (no model, no paid provider): the author notes
// moments and ranges of a cut, an Agent cites them in a proposal, and only the author ever changes a note.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
const ready = hasFfmpeg && existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-0058-comments')
const rid = () => crypto.randomUUID()

let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let sessionId: string
const errors: string[] = []
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: rid(), ops })
const slotOf = async (title: string) => (await nodes()).find(node => node.title === title)!.slots.find(slot => slot.slotKey === 'main')!
const docOf = async (title: string): Promise<TimelineDoc> => {
  const { content } = await slotOf(title)
  if (content.type !== 'timeline') throw new Error('Expected a timeline document')
  return content.doc
}
const notes = async (title: string): Promise<TimelineCommentThread[]> =>
  (await admin.call('timeline.comment.list', { slotId: (await slotOf(title)).slotId, includeResolved: true })).threads
const addNote = async (title: string, input: { timeMs: number } | { range: { startMs: number; endMs: number } }, body: string): Promise<TimelineCommentThread> =>
  (await admin.call('timeline.comment.create', { requestId: rid(), slotId: (await slotOf(title)).slotId, ...input, body })).thread

async function createCut(title: string, y: number) {
  const sources = (await nodes()).filter(node => node.kind === 'video').sort((a, b) => a.y - b.y).map(node => node.nodeId)
  await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title, x: 900, y, content: { timelineFrom: sources } }])
}

async function openEditor(title: string, on = page): Promise<Locator> {
  await on.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await on.getByRole('region', { name: new RegExp(`^Timeline ${title},`) }).getByText(/clips? · /).click()
  await on.getByRole('button', { name: 'Open timeline', exact: true }).click()
  const editor = on.getByRole('dialog', { name: title, exact: true })
  await editor.waitFor()
  return editor
}
async function closeEditor(editor: Locator) {
  await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
  await editor.waitFor({ state: 'detached' })
}
const playhead = (editor: Locator) => editor.locator('.vis-tl-timecode input').inputValue()
const toggle = (editor: Locator, open: number) => editor.getByRole('button', { name: `Comments, ${open} open`, exact: true })
const panelOf = (editor: Locator) => editor.getByRole('dialog', { name: 'Timeline comments', exact: true })
const row = (panel: Locator, text: string) => panel.getByRole('listitem').filter({ hasText: text })
const pin = (editor: Locator, name: string | RegExp) => editor.getByRole('button', { name })
/** Moves the playhead with the keyboard, focus on the editor rather than in a field */
async function seek(editor: Locator, seconds: number) {
  await editor.evaluate(element => (element as HTMLElement).focus())
  await page.keyboard.press('Home')
  for (let i = 0; i < seconds; i++) await page.keyboard.press('Shift+ArrowRight')
  await expect.poll(() => playhead(editor)).toBe(`00:0${seconds}.00`)
}
const shot = (name: string) => page.screenshot({ path: join(screenshots, `${name}.png`), animations: 'disabled' })

async function propose(title: string, summary: string, cite: string[]): Promise<string> {
  const replies = async () => (await admin.call('session.getTranscript', { sessionId })).items.filter(item => item.kind === 'assistant_text').map(item => String(item.payload.text))
  const before = (await replies()).length
  await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: `timeline-review propose ${JSON.stringify({ title, summary, cite })}`, refs: [] })
  let reply = ''
  await expect.poll(async () => reply = (await replies()).slice(before).find(text => text.startsWith('Proposed ')) ?? '', { timeout: 30_000 }).not.toBe('')
  await expect.poll(async () => (await admin.call('session.list')).sessions.find(session => session.sessionId === sessionId)?.activeTurnId, { timeout: 15_000 }).toBeNull()
  return reply.split(' ')[1]!
}

describe.skipIf(!ready)('Timed review comments (RFC 0058 2.6)', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-timeline-comments-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    // The review fixture's Agent, which here also reads the notes and cites the ones it is told to
    const script = readFileSync(join(root, 'apps/web/e2e/fake-timeline-review-agent.mjs'), 'utf8')
    const agent = script.replace('const proposed = await must(', "await must(turnId, 'timeline_comment_list', { slotId: slot.slotId })\n    const proposed = await must(").replace('summary: args.summary, doc }', 'summary: args.summary, doc, commentThreadIds: args.cite }')
    if (!agent.includes('timeline_comment_list') || !agent.includes('args.cite')) throw new Error('The review fixture changed; adapt how this test extends it')
    const codexPath = join(dir, 'fake-comments-agent.mjs')
    writeFileSync(codexPath, agent, { mode: 0o755 })
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'timeline-comments-e2e', secretStore: createMemorySecretStore(), providers: [], defaults: {},
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath, visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) } })
    const spaceId = daemon.spaces.create('Timeline comments').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const space = daemon.spaces.get(spaceId)!
    const ops: CanvasOp[] = []
    for (const [index, color] of ['Red', 'Blue', 'Green'].entries()) {
      const file = join(dir, `${color}.webm`)
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color.toLowerCase()}:size=160x90:rate=30:duration=2`, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', file], { shell: false, windowsHide: true })
      const assetVersionId = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(file), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 2000, fps: 30 }).assetVersionId
      ops.push({ op: 'node.create', tempId: color, kind: 'video', title: `${color} shot`, x: 40, y: 40 + index * 180, content: { assetVersionId } })
    }
    await apply(ops)
    for (const [index, title] of ['Noted cut', 'Shared cut', 'Cited cut'].entries()) await createCut(title, 40 + index * 520)
    sessionId = (await admin.call('session.create', { requestId: rid(), title: 'Timeline partner', agentKind: 'codex' })).sessionId
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
  }, 60_000)
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await shot(`failure-${task.name.replaceAll(/[^a-z0-9]+/gi, '-')}`)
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

  it('notes a moment and a range, keeps typed keys from the editor, and finds both after a reload', async () => {
    let editor = await openEditor('Noted cut')
    const before = await docOf('Noted cut')
    await seek(editor, 1)
    await toggle(editor, 0).click()
    let panel = panelOf(editor)
    await panel.getByText('No comments yet.', { exact: false }).waitFor()
    await panel.getByText('At the playhead, 00:01.00', { exact: true }).waitFor()
    await shot('panel-empty')

    // Every one of these plays, marks, splits, trims, adds a marker or deletes when pressed in the editor itself
    const text = 'jkl io smvnyuwd ;\' ,. hold'
    const field = panel.getByRole('textbox', { name: 'New comment' })
    await field.pressSequentially(text)
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Space', 'Backspace']) await page.keyboard.press(key)
    expect(await field.inputValue()).toBe(text)
    expect(await playhead(editor)).toBe('00:01.00')
    expect(await editor.locator('.vis-tl-range-mark').count()).toBe(0)
    expect(await docOf('Noted cut')).toEqual(before)

    // The moment is the one where typing began, wherever the playhead goes meanwhile
    await seek(editor, 3)
    await panel.getByText('Commenting on 00:01.00', { exact: true }).waitFor()
    await shot('composer-moment')
    await field.fill('Hold on the harbor')
    await field.press('ControlOrMeta+Enter')
    await row(panel, 'Hold on the harbor').waitFor()
    await expect.poll(() => field.inputValue()).toBe('')
    // Adding keeps the keyboard in the panel
    expect(await field.evaluate(element => element === document.activeElement)).toBe(true)

    await seek(editor, 2)
    await page.keyboard.press('i')
    await seek(editor, 4)
    await page.keyboard.press('o')
    await panel.getByText('On the In/Out range, 00:02.00 – 00:04.00', { exact: true }).waitFor()
    await field.fill('This part drags')
    await shot('composer-range')
    await panel.getByRole('button', { name: 'Add', exact: true }).click()
    await row(panel, 'This part drags').waitFor()
    expect((await notes('Noted cut')).map(({ timeMs, range, body }) => ({ timeMs, range, body }))).toEqual([
      { timeMs: 1000, range: undefined, body: 'Hold on the harbor' }, { timeMs: undefined, range: { startMs: 2000, endMs: 4000 }, body: 'This part drags' },
    ])
    await closeEditor(editor)

    await page.reload({ waitUntil: 'domcontentloaded' })
    editor = await openEditor('Noted cut')
    await toggle(editor, 2).waitFor()
    await page.keyboard.press('m')
    await shot('ruler')
    await pin(editor, 'Comment at 00:02.00 – 00:04.00: This part drags').click()
    panel = panelOf(editor)
    await expect.poll(() => playhead(editor)).toBe('00:02.00')
    expect(await row(panel, 'This part drags').getAttribute('aria-current')).toBe('true')
    // From a pin the keyboard stays with the timeline
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => playhead(editor)).toBe('00:02.01')
    await closeEditor(editor)
  })

  it('draws pins a pointer can hit and an eye can see, apart from cue markers', async () => {
    await addNote('Noted cut', { timeMs: 60_000 }, 'After the end')
    const editor = await openEditor('Noted cut')
    await toggle(editor, 3).waitFor()
    const end = pin(editor, /After the end/)
    const cue = editor.getByRole('button', { name: /^Marker/ }).first()
    await cue.waitFor()
    const facts = await editor.evaluate(element => {
      const rgb = (color: string) => color.match(/[\d.]+/g)!.slice(0, 3).map(Number)
      const luminance = (color: string) => rgb(color).map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0)
      const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05) }
      const ruler = getComputedStyle(element.querySelector('.vis-tl-ruler')!).backgroundColor
      return {
        pins: [...element.querySelectorAll('.vis-tl-comment-pin')].map(pin => { const { width, height, left } = pin.getBoundingClientRect(); return { width, height, left, contrast: contrast(getComputedStyle(pin.querySelector('svg')!).fill, ruler) } }),
        span: contrast(getComputedStyle(element.querySelector('.vis-tl-comment-span')!).backgroundColor, ruler),
        cueShape: getComputedStyle(element.querySelector('.vis-tl-marker')!).clipPath,
        end: element.querySelector('.vis-tl-end-marker')!.getBoundingClientRect().left,
      }
    })
    expect(facts.pins).toHaveLength(3)
    for (const { width, height, contrast } of facts.pins) {
      expect(width).toBeGreaterThanOrEqual(24)
      expect(height).toBeGreaterThanOrEqual(24)
      expect(contrast).toBeGreaterThanOrEqual(3)
    }
    expect(facts.span).toBeGreaterThanOrEqual(3)
    expect(facts.cueShape).toContain('polygon')
    // A note past the end sits at the end
    expect(Math.abs(facts.pins.at(-1)!.left - facts.end)).toBeLessThan(2)
    await end.click()
    await expect.poll(() => playhead(editor)).toBe('00:06.00')
    await closeEditor(editor)
  })

  it('resolves, reopens, deletes and brings back a note', async () => {
    const editor = await openEditor('Noted cut')
    await toggle(editor, 3).click()
    const panel = panelOf(editor)
    await row(panel, 'Hold on the harbor').getByRole('button', { name: 'Resolve', exact: true }).click()
    await toggle(editor, 2).waitFor()
    await row(panel, 'Hold on the harbor').waitFor({ state: 'detached' })
    expect(await pin(editor, /^Comment at .*Hold on the harbor/).count()).toBe(0)
    await panel.getByRole('button', { name: 'Show resolved (1)', exact: true }).click()
    await row(panel, 'Hold on the harbor').getByText('Resolved', { exact: true }).waitFor()
    await shot('panel-resolved')
    await row(panel, 'Hold on the harbor').getByRole('button', { name: 'Reopen', exact: true }).click()
    await toggle(editor, 3).waitFor()

    await row(panel, 'This part drags').getByRole('button', { name: 'Delete', exact: true }).click()
    await toggle(editor, 2).waitFor()
    expect((await notes('Noted cut')).map(note => note.body)).not.toContain('This part drags')
    await panel.getByRole('button', { name: 'Undo', exact: true }).click()
    await toggle(editor, 3).waitFor()
    expect((await notes('Noted cut')).find(note => note.body === 'This part drags')).toMatchObject({ range: { startMs: 2000, endMs: 4000 }, resolvedAt: null })
    expect(await panel.getByRole('button', { name: 'Undo', exact: true }).count()).toBe(0)
    await closeEditor(editor)
  })

  it('says when the cut changed after a note', async () => {
    const editor = await openEditor('Noted cut')
    await toggle(editor, 3).click()
    const panel = panelOf(editor)
    await addNote('Noted cut', { timeMs: 500 }, 'On the current cut')
    await row(panel, 'On the current cut').waitFor()
    expect(await row(panel, 'On the current cut').getByText('The cut has changed since this comment').count()).toBe(0)
    const slot = await slotOf('Noted cut')
    const doc = await docOf('Noted cut')
    await apply([{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc: { ...doc, tracks: doc.tracks.map((track, i) => i ? track : { ...track, name: 'Picture' }) } }])
    await row(panel, 'On the current cut').getByText('The cut has changed since this comment').waitFor()
    await shot('panel-cut-changed')
    await closeEditor(editor)
  })

  it('keeps typed text when a note changed or was deleted elsewhere', async () => {
    const first = await addNote('Shared cut', { timeMs: 1000 }, 'Original')
    const editor = await openEditor('Shared cut')
    await toggle(editor, 1).click()
    const panel = panelOf(editor)
    await row(panel, 'Original').getByRole('button', { name: 'Edit', exact: true }).click()
    const field = panel.getByRole('textbox', { name: 'Edit comment' })
    await field.fill('My wording')
    const second = (await admin.call('timeline.comment.edit', { requestId: rid(), threadId: first.threadId, expectedRevision: first.revision, body: 'Their wording' })).thread
    await panel.getByText('Their wording', { exact: true }).waitFor()
    expect(await field.inputValue()).toBe('My wording')
    expect(await panel.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true)
    await shot('panel-conflict')

    // Closing the panel keeps it too
    await field.press('Escape')
    await panel.waitFor({ state: 'detached' })
    await toggle(editor, 1).click()
    expect(await field.inputValue()).toBe('My wording')
    await panel.getByRole('button', { name: 'Keep my text', exact: true }).click()
    await panel.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(async () => (await notes('Shared cut'))[0]).toMatchObject({ body: 'My wording', revision: second.revision + 1 })

    await row(panel, 'My wording').getByRole('button', { name: 'Edit', exact: true }).click()
    await field.fill('Still mine')
    await admin.call('timeline.comment.delete', { requestId: rid(), threadId: first.threadId, expectedRevision: second.revision + 1 })
    await panel.getByText('This comment was deleted. Your text is still here.', { exact: true }).waitFor()
    expect(await field.inputValue()).toBe('Still mine')
    await panel.getByRole('button', { name: 'Add as a new comment', exact: true }).click()
    await expect.poll(async () => (await notes('Shared cut')).map(note => [note.timeMs, note.body])).toEqual([[1000, 'Still mine']])
    await closeEditor(editor)
  })

  it('lists the notes a proposal cites, seeks to them, and resolves none on accept', async () => {
    const kept = await addNote('Cited cut', { timeMs: 3000 }, 'Lose the green shot')
    const doomed = await addNote('Cited cut', { range: { startMs: 4000, endMs: 5000 } }, 'Or shorten it')
    await propose('Cited cut', 'Drop the green shot', [kept.threadId, doomed.threadId])
    await admin.call('timeline.comment.delete', { requestId: rid(), threadId: doomed.threadId, expectedRevision: doomed.revision })
    const editor = await openEditor('Cited cut')
    await toggle(editor, 1).waitFor()
    await editor.getByRole('button', { name: /^Review/ }).first().click()
    const review = editor.getByRole('dialog', { name: 'Agent proposals and edits to this timeline', exact: true })
    const cited = review.getByRole('list', { name: 'Comments it addresses', exact: true })
    await cited.getByText('Comment deleted', { exact: true }).waitFor()
    await shot('proposal-cited')
    await cited.getByRole('button', { name: 'Go to comment at 00:03.00: Lose the green shot', exact: true }).click()
    await expect.poll(() => playhead(editor)).toBe('00:03.00')

    // A deleted note never stands in the way of the proposal that cites it
    await review.getByRole('button', { name: 'Review…', exact: true }).click()
    const banner = editor.getByRole('region', { name: 'Review', exact: true })
    // The proposal has its own clock, so no note can take a time from it
    await toggle(editor, 1).click()
    await panelOf(editor).getByText('Return to your timeline (A) to add a comment', { exact: true }).waitFor()
    const field = panelOf(editor).getByRole('textbox', { name: 'New comment' })
    expect(await field.getAttribute('readonly')).not.toBeNull()
    await banner.getByRole('button', { name: 'Current timeline (A)', exact: true }).click()
    await panelOf(editor).getByText('At the playhead, 00:03.00', { exact: true }).waitFor()
    expect(await field.getAttribute('readonly')).toBeNull()
    await field.press('Escape')
    await banner.getByRole('button', { name: 'Accept', exact: true }).click()
    await editor.getByText('Proposal accepted.', { exact: false }).waitFor()
    await expect.poll(async () => (await docOf('Cited cut')).tracks[0]!.clips.length).toBe(2)
    expect(await notes('Cited cut')).toMatchObject([{ threadId: kept.threadId, resolvedAt: null, revision: kept.revision }])
    await toggle(editor, 1).waitFor()
    await closeEditor(editor)
  })

  it('shows no comments with a daemon that has none', async () => {
    const old = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, reducedMotion: 'reduce' })
    old.setDefaultTimeout(10_000)
    old.on('pageerror', error => errors.push(error.message))
    let refused = 0
    await old.routeWebSocket(/\/ws(?:\?|$)/, route => {
      const server = route.connectToServer()
      route.onMessage(message => {
        const request = JSON.parse(String(message))
        if (typeof request.method !== 'string' || !request.method.startsWith('timeline.comment.')) return server.send(message)
        refused++
        route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }))
      })
    })
    await old.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    const editor = await openEditor('Noted cut', old)
    await expect.poll(() => refused).toBeGreaterThan(0)
    await expect.poll(() => editor.getByRole('button', { name: /^Comments/ }).count()).toBe(0)
    expect(await editor.locator('.vis-tl-comment-pin').count()).toBe(0)
    expect(await editor.getByRole('alert').count()).toBe(0)
    await old.close()
  })

  it.each([['editor', true], ['viewer', false]] as const)('jumps from a timed comment of a cloud project: %s', async (role, write) => {
    const cloudDir = mkdtempSync(join(tmpdir(), 'vis-timeline-comments-cloud-e2e-'))
    const closing: (() => unknown)[] = [() => removeTempDir(cloudDir)]
    try {
      const cloud = await cloudServer()
      closing.unshift(() => cloud.close())
      vi.stubEnv('VIS_PROJECTS_DIR', join(cloudDir, 'projects'))
      const local = await startStudiod({ dataDir: cloudDir, studiodVersion: 'timeline-comments-cloud-e2e', runtimes: {}, providers: [], defaults: {}, secretStore: createMemorySecretStore(), cloudApiBase: cloud.base, cloudSecretStore: createMemorySecretStore() })
      closing.unshift(() => local.stop('user_quit'))
      local.spaces.create('Local film')
      const web = await createWebHost({ socketPath: local.socketPath, tokenPath: local.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
      closing.unshift(() => web.close())
      const shared = (await nodes()).find(node => node.title === 'Noted cut')!
      const slotId = shared.slots.find(slot => slot.slotKey === 'main')!.slotId
      const collab = createMockCollaborationHost()
      collab.handle('comment.create', { requestId: rid(), anchor: { kind: 'node', nodeId: shared.nodeId, slotId, timeMs: 3000 }, body: 'Hold this longer' }, 'bob')
      const cloudPage = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, reducedMotion: 'reduce' })
      closing.unshift(() => cloudPage.close())
      cloudPage.setDefaultTimeout(10_000)
      cloudPage.on('pageerror', error => errors.push(error.message))
      const methods: string[] = []
      await cloudPage.route(/\/v1\/canvas\/projects\//, route => route.fulfill({ status: 404 }))
      await cloudPage.routeWebSocket(/\/v1\/canvas\/ws$/, route => route.onMessage(message => {
        const request = JSON.parse(String(message))
        methods.push(request.method)
        const reply = (result: unknown) => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
        if (request.method === 'runtime.hello') return reply({ protocolVersion: PROTOCOL_VERSION, studiodVersion: 'mock-cloud', runtimeEpoch: 'epoch', people: { alice: { name: 'Alice' }, bob: { name: 'Bob' } }, userId: 'alice',
          capabilities: { collaboration: true, role, write, exportReady: false, assetUpload: false }, host: { projectId: 'project', connectionId: 'c1', mediaKey: 'media_key' } })
        if (request.method === 'events.subscribe') return reply({ reset: true, seq: 1, snapshot: { nodes: [shared], sessions: [], activeJobs: [], workItems: [] } })
        if (isCollaborationMethod(request.method)) return reply(collab.handle(request.method, request.params, 'alice'))
        route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Refused', data: { code: 'forbidden', reason: 'cloud.method_unknown' } } }))
      }))
      cloud.pollResult('approved')
      await cloudPage.goto(web.url)
      const menu = cloudPage.getByRole('menu', { name: 'Project', exact: true })
      await cloudPage.getByRole('button', { name: 'Switch project', exact: true }).click()
      await menu.getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
      await menu.getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
      await cloudPage.getByRole('button', { name: /Comments \(1 open\)/ }).click()
      const jump = cloudPage.getByRole('button', { name: 'Jump to Noted cut · 00:03.000', exact: true })
      await jump.click()
      const editor = cloudPage.getByRole('dialog', { name: 'Noted cut', exact: true })
      if (write) {
        await expect.poll(() => playhead(editor)).toBe('00:03.00')
        // The shared project keeps its comments beside the canvas: the editor offers none of its own
        expect(await editor.getByRole('button', { name: /^Comments/ }).count()).toBe(0)
        await editor.getByRole('button', { name: 'Close editor', exact: true }).click()
        await editor.waitFor({ state: 'detached' })
        await jump.click()
        await expect.poll(() => playhead(editor)).toBe('00:03.00')
      } else {
        await cloudPage.locator(`.react-flow__node.selected[data-id="${shared.nodeId}"]`).waitFor()
        expect(await editor.count()).toBe(0)
      }
      expect(methods.filter(method => method.startsWith('timeline.comment.'))).toEqual([])
    } finally {
      vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
      for (const close of closing) await close()
    }
  }, 40_000)
})
