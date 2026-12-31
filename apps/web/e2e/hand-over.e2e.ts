// RFC 0062 in the real page: real daemon, gateway and Codex adapter, a scripted fake Codex and a fake paid service.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { EMPTY_SCENE, type SessionSummary, type WorkItemView } from '@vis/protocol'
import { createMockProvider, ProviderError, type ProviderAdapter } from '../../../packages/generation/src/index'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = '/tmp/vis-next/rfc62'
const rid = () => crypto.randomUUID()
let dir: string
let projects: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
let sent: string[]
const errors: string[] = []
let reads = 0
let received = ''
/** Saves of a manuscript that the test holds back, until it lets the oldest go on. */
let holdSaves = false
const saves: (() => void)[] = []
/** Requests of the page to go on with a queue, held back while this is set. */
let resumes: (() => void)[] | undefined
/** Holds an Agent back while it gets ready, before it has a message. */
let holdStart: (() => Promise<void>) | undefined

// "paid" by type, free in truth: nothing leaves this process
const service = (): ProviderAdapter => {
  const mock = createMockProvider({ latencyMs: 50 })
  return { ...mock, id: 'paid', type: 'paid-test' as never, async submit(request, options) {
    if (request.prompt.startsWith('Refused')) throw new ProviderError('rejected', 'The service refused this prompt')
    sent.push(request.prompt)
    return mock.submit(request, options)
  } }
}

const words = {
  en: { locale: 'en-US', saved: 'en', permissions: /^Permissions:/, ask: 'Ask first', entry: /^Hand over…/, title: 'Hand over', pictures: 'Pictures', clips: 'Clips', learn: 'Learn more', stop: 'Stop', start: 'Hand over', task: 'Send the task and it will start',
    status: 'Hand-over status', end: 'End', endTitle: 'End the hand-over?', endConfirm: 'Stop and end', keep: 'Keep going', goOn: 'Continue', cancel: 'Cancel', clear: 'Clear', undelivered: 'Not delivered', reopen: 'Reopen work and send', library: 'Library', memory: 'Memory', organize: 'Organize memory', organizeSession: 'Memory session', organizeStart: 'Start', organizeRefused: 'This session is handed over, or still waits for you after a hand-over. Choose another one', childHint: 'End it in the main session', composer: 'Message the Agent', send: 'Send', report: 'Hand-over report', finished: 'Task finished', details: 'Details, 2 refused', play: 'Play Fog', open: 'Open Harbour', review: 'Review My words', locate: 'Locate Refused: too bright', rejectAll: 'Reject all', closeWriting: 'Close writing page', more: /^Show \d+ more$/, takesOver: 'The task goes on. Its requests are allowed from now on, including any waiting for you. Full access starts next turn.', nowWorking: 'Not handed over yet. Since you opened this, the session has got a task. Starting now takes it over, as described above.', nowIdle: 'Not handed over yet. The task has ended since you opened this. Starting now waits for you to send a new one.' },
  zh: { locale: 'zh-CN', saved: 'zh-CN', permissions: /^\u6743\u9650/, ask: '\u5148\u8be2\u95ee', entry: /^\u6258\u7ba1\u2026/, title: '\u6258\u7ba1', pictures: '\u56fe\u7247', clips: '\u89c6\u9891', learn: '\u4e86\u89e3\u66f4\u591a', stop: '\u505c\u6b62', start: '\u5f00\u59cb\u6258\u7ba1', task: '\u53d1\u9001\u4efb\u52a1\uff0c\u5b83\u5c31\u4f1a\u5f00\u59cb',
    status: '\u6258\u7ba1\u72b6\u6001', end: '\u7ed3\u675f', endTitle: '\u7ed3\u675f\u6258\u7ba1\uff1f', endConfirm: '\u505c\u6b62\u5e76\u7ed3\u675f', keep: '\u7ee7\u7eed\u6258\u7ba1', goOn: '\u7ee7\u7eed', cancel: '\u53d6\u6d88', clear: '\u6e05\u7a7a', undelivered: '\u672a\u9001\u8fbe', reopen: '\u91cd\u5f00\u5de5\u4f5c\u5e76\u53d1\u9001', library: '\u8d44\u4ea7\u5e93', memory: '\u8bb0\u5fc6', organize: '\u6574\u7406\u8bb0\u5fc6', organizeSession: '\u6574\u7406\u8bb0\u5fc6\u4f1a\u8bdd', organizeStart: '\u5f00\u59cb\u6574\u7406', organizeRefused: '\u8fd9\u4e2a\u4f1a\u8bdd\u6b63\u5728\u6258\u7ba1\uff0c\u6216\u6258\u7ba1\u7ed3\u675f\u540e\u8fd8\u6ca1\u7ee7\u7eed\u3002\u8bf7\u6362\u4e00\u4e2a\u4f1a\u8bdd', childHint: '\u5728\u4e3b\u4f1a\u8bdd\u91cc\u7ed3\u675f', composer: '\u7ed9 Agent \u53d1\u6d88\u606f', send: '\u53d1\u9001', report: '\u6258\u7ba1\u62a5\u544a', finished: '\u4efb\u52a1\u5b8c\u6210', details: '\u8be6\u60c5\uff0c2 \u9879\u88ab\u62d2\u7edd', play: '\u64ad\u653e Fog', open: '\u67e5\u770b\u5927\u56fe Harbour', review: '\u67e5\u770b\u5efa\u8bae My words', locate: '\u5b9a\u4f4d Refused: too bright', rejectAll: '\u5168\u90e8\u62d2\u7edd', closeWriting: '\u5173\u95ed\u5199\u4f5c\u9875', more: /^\u663e\u793a\u5176\u4f59/, takesOver: '\u5f53\u524d\u4efb\u52a1\u4f1a\u63a5\u7740\u505a\u3002\u4ece\u73b0\u5728\u8d77\u81ea\u52a8\u5141\u8bb8\u5b83\u7684\u8bf7\u6c42\uff0c\u5305\u62ec\u6b63\u5728\u7b49\u4f60\u786e\u8ba4\u7684\u3002\u4ece\u4e0b\u4e00\u8f6e\u5f00\u59cb\uff0cAgent \u6709\u5b8c\u6574\u6743\u9650\u3002', nowWorking: '\u8fd8\u6ca1\u6709\u5f00\u59cb\u6258\u7ba1\u3002\u6253\u5f00\u8fd9\u4e2a\u7a97\u53e3\u540e\uff0c\u4f1a\u8bdd\u53c8\u6709\u4e86\u4efb\u52a1\u3002\u73b0\u5728\u5f00\u59cb\u4f1a\u63a5\u624b\u5b83\uff0c\u89c1\u4e0a\u65b9\u8bf4\u660e\u3002', nowIdle: '\u8fd8\u6ca1\u6709\u5f00\u59cb\u6258\u7ba1\u3002\u6253\u5f00\u8fd9\u4e2a\u7a97\u53e3\u540e\uff0c\u539f\u6765\u7684\u4efb\u52a1\u5df2\u7ecf\u7ed3\u675f\u3002\u73b0\u5728\u5f00\u59cb\u4f1a\u7b49\u4f60\u53d1\u9001\u65b0\u4efb\u52a1\u3002' },
}
type Words = typeof words.en
const session = async (sessionId: string): Promise<SessionSummary> => (await admin.call('session.list')).sessions.find((item: SessionSummary) => item.sessionId === sessionId)
/** Start as the dialog does: with what the plan says at that moment */
const handOver = async (sessionId: string, limits: object) => admin.call('handOver.start', { requestId: rid(), sessionId, limits, working: (await admin.call('handOver.plan', { sessionId })).working })
const status = (w: Words) => page.getByRole('group', { name: w.status, exact: true })
const report = (w: Words) => page.getByRole('region', { name: w.report, exact: true }).last()

async function open(title: string, w: Words): Promise<string> {
  // Every open workspace holds an execution slot; the finished ones give theirs back
  for (const old of (await admin.call('work.list')).items as WorkItemView[]) if (old.status !== 'done') await admin.call('work.move', { requestId: rid(), workItemId: old.workItemId, status: 'done' })
  const { item }: { item: WorkItemView } = await admin.call('work.create', { requestId: rid(), title, chat: { agentKind: 'codex' } })
  const back = page.getByRole('button', { name: /^(Back to list|\u8fd4\u56de\u5217\u8868)$/ })
  if (await back.isVisible()) await back.click()
  await page.getByRole('listitem', { name: new RegExp(`^${title}`) }).click()
  await page.getByRole('textbox', { name: w.composer, exact: true }).waitFor()
  return item.sessions[0]!.sessionId
}
/** From one session to another that is there already. */
async function show(title: string, w: Words) {
  await page.getByRole('button', { name: /^(Back to list|\u8fd4\u56de\u5217\u8868)$/ }).click()
  await page.getByRole('listitem', { name: new RegExp(`^${title}`) }).last().click()
  await page.getByRole('textbox', { name: w.composer, exact: true }).waitFor()
}
/** What the fake Agent of this session was sent, message by message; also of one that is archived. */
const prompts = async (sessionId: string): Promise<string[]> => {
  const { sessions } = await admin.call('session.list', { includeArchived: true })
  const log = join(sessions.find((item: SessionSummary) => item.sessionId === sessionId).workDir, '.vis-e2e-agent.jsonl')
  return existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(record => record.method === 'turn/start').map(record => record.prompt) : []
}
const child = (scenario: object) => `\u5de5\u4f5c\u4ee3\u7406\u68c0\u67e5\uff1a${JSON.stringify(scenario)}`
/** The author's words go into the message; what the fake Agent does with them lies beside its session. */
async function send(sessionId: string, text: string, does: object, w: Words) {
  writeFileSync(join((await session(sessionId)).workDir, '.vis-e2e-script.json'), JSON.stringify(does))
  await page.getByRole('textbox', { name: w.composer, exact: true }).fill(text)
  await page.getByRole('button', { name: w.send, exact: true }).click()
}
/** The dock floats over the canvas in small windows, so the panel is measured, not assumed. */
async function narrow(on: boolean, w: Words) {
  await page.evaluate(([key, value]) => { if (value) localStorage.setItem(key!, value); else localStorage.removeItem(key!) }, [`vis.dock.${spaceId}`, on ? JSON.stringify({ open: true, tab: 'sessions', width: 320, split: false }) : ''])
  await admin.call('preferences.set', { locale: w.saved })
  await page.evaluate(locale => { localStorage.setItem('vis.locale', locale); localStorage.removeItem('vis.handOver.limits') }, w.saved)
  await page.reload({ waitUntil: 'domcontentloaded' })
}

/** The daemon, also a second time on what the first one left. */
async function startApp() {
  const codex = codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } })
  const gated: typeof codex = ctx => {
    const runtime = codex(ctx)
    return { ...runtime, async ensureReady(sessionId) { await holdStart?.(); await runtime.ensureReady(sessionId) } }
  }
  // Linux has no hand-over, but CI runs there: keep the page and the daemon under test and leave only the launch out
  const anywhere: typeof codex = ctx => {
    const runtime = gated(ctx)
    return { ...runtime, handOverReadiness: async () => ({ ready: true }), dispatchTurn: ({ handOver: _, ...input }) => runtime.dispatchTurn(input) }
  }
  daemon = await startStudiod({ dataDir: dir, studiodVersion: 'hand-over-e2e', secretStore: createMemorySecretStore(), providers: [service()], defaults: { image: { provider: 'paid' }, video: { provider: 'paid' } },
    runtimes: { codex: process.platform === 'linux' ? anywhere : gated } })
}
async function connect() {
  admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
  await admin.call('events.subscribe', { spaceId })
  host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
}

describe.skipIf(!ready)('Hand over', () => {
  beforeAll(async () => {
    vi.setConfig({ expect: { poll: { timeout: 10_000 } } })
    mkdirSync(shots, { recursive: true })
    sent = []
    dir = mkdtempSync(join(tmpdir(), 'vis-hand-over-'))
    // Beside the data folder, never inside it: a workspace there cannot be kept apart from the app's own files
    projects = mkdtempSync(join(tmpdir(), 'vis-hand-over-projects-'))
    vi.stubEnv('VIS_PROJECTS_DIR', projects)
    await startApp()
    spaceId = daemon.spaces.create('Night shift').spaceId
    await connect()
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('websocket', socket => {
      socket.on('framesent', ({ payload }) => { if (String(payload).includes('"handOver.report"')) reads++ })
      socket.on('framereceived', ({ payload }) => { received = received.slice(-200_000) + String(payload) })
    })
    await page.routeWebSocket('**/ws?*', socket => {
      const server = socket.connectToServer()
      socket.onMessage(raw => {
        const { method, params } = JSON.parse(String(raw))
        if (resumes && method === 'session.resumeQueue') resumes.push(() => server.send(raw))
        else if (holdSaves && method === 'canvas.apply' && params.ops[0].op === 'slot.setText') saves.push(() => server.send(raw))
        else server.send(raw)
      })
    })
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
  })
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail') await page.screenshot({ path: join(shots, 'failure.png'), animations: 'disabled' })
    // Checked here for every test, so an error counts against the one it happened in and not against a later one
    expect(errors.splice(0)).toEqual([])
  })
  afterAll(async () => {
    await browser?.close(); admin?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); vi.resetConfig(); for (const path of [dir, projects]) if (path) removeTempDir(path)
  })

  // First, while the canvas is empty: buttons of a node are drawn only near enough
  it('takes a button of the writing page as the task, without asking, and reports on it', async () => {
    const w = words.en
    await narrow(false, w)
    const sessionId = await open('Page task', w)
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'book', kind: 'text', title: 'Window', format: 'markdown', content: { text: '# Chapter one\n\nBy the window.\n\n# Chapter two\n\nOutside.' } }] })
    await handOver(sessionId, { image: 0, video: 0, audio: 0 })
    await status(w).waitFor()
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('button', { name: 'Open writing page', exact: true }).first().click()
    const editor = page.getByRole('dialog', { name: 'Writing page', exact: true })
    const actions = editor.getByLabel(/Chapter actions:/).first()
    await actions.click()
    await actions.locator('..').getByRole('button', { name: 'Break into shots', exact: true }).click()
    await page.getByRole('dialog', { name: 'Break into shots', exact: true }).getByRole('button', { name: 'Send to Agent', exact: true }).click()
    await expect.poll(async () => (await session(sessionId)).handOver).toMatchObject({ awaitingTask: false, status: 'ended', endReason: 'finished' })
    await report(w).getByText('Manuscript storyboard').waitFor()
    await editor.getByRole('button', { name: 'Close writing page', exact: true }).click()
  }, 60_000)

  it('opens each other kind of suggestion where it is decided', async () => {
    const w = words.en
    await narrow(false, w)
    const { idMap } = await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'stage', title: 'Harbour stage', kind: 'scene' }, { op: 'node.create', tempId: 'one', kind: 'text', title: 'One', content: { text: 'One' } }, { op: 'node.create', tempId: 'two', kind: 'text', title: 'Two', x: 900, y: 300, content: { text: 'Two' } }] })
    const main = async (nodeId: string) => (await admin.call('canvas.get')).nodes.find((node: { nodeId: string }) => node.nodeId === nodeId).slots[0]
    const stage = await main(idMap.stage!)
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'scene.set', slotId: stage.slotId, expectedRevision: stage.revision, doc: { ...EMPTY_SCENE, objects: [{ id: 'bench', name: 'Bench', source: { type: 'prop', propId: 'bench' }, hidden: false, createdBy: 'user', userTouched: true, transform: { position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] } }] } }] })
    const { jobId } = await admin.call('generation.submit', { requestId: rid(), kind: 'video', prompt: 'Waves' })
    await expect.poll(async () => (await admin.call('generation.get', { jobId })).status).toBe('succeeded')
    const clip = (await admin.call('generation.get', { jobId })).outputs[0].delivery.nodeId
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Harbour cut', content: { timelineFrom: [clip] } }] })

    for (const [text, button, opened] of [
      [`scene-proposal ${JSON.stringify({ nodeId: idMap.stage, summary: 'Move the bench', x: 3 })}`, 'Review Harbour stage', page.getByRole('button', { name: 'Close scene editor' })],
      [`canvas-organize-proposal ${JSON.stringify({ reason: 'Notes side by side', mode: 'inPlace', columns: 'auto', nodeIds: [idMap.one, idMap.two] })}`, 'Review Notes side by side', page.getByRole('dialog', { name: 'Organize canvas', exact: true }).getByText('Notes side by side')],
      ['timeline-edit', 'Review Harbour cut', page.getByRole('button', { name: 'Close editor', exact: true })],
    ] as const) {
      const sessionId = await open(`Suggest ${button}`, w)
      await handOver(sessionId, { image: 0, video: 0, audio: 0 })
      await admin.call('session.sendMessage', { requestId: rid(), sessionId, text, refs: [] })
      await expect.poll(async () => (await session(sessionId)).handOver?.status, { timeout: 20_000 }).toBe('ended')
      await report(w).getByRole('button', { name: button, exact: true }).click()
      await opened.waitFor()
      await page.reload({ waitUntil: 'domcontentloaded' })
    }
  }, 90_000)

  it('saves what the author is typing before Review opens another manuscript, and stays there if that fails', async () => {
    const w = words.en
    await narrow(false, w)
    const { idMap } = await admin.call('canvas.apply', { requestId: rid(), ops: ['North', 'South'].map((title, n) => ({ op: 'node.create', tempId: title, title, kind: 'text', x: n * 500, content: { text: `${title}: the sky is blue.` } })) })
    const slot = async (key: string) => (await admin.call('canvas.get')).nodes.find((node: { nodeId: string }) => node.nodeId === idMap[key]).slots[0]
    const propose = await Promise.all(['North', 'South'].map(async key => ({ slotId: (await slot(key)).slotId, baseRevision: 1, summary: 'Colours', edits: [{ find: 'blue', replace: 'golden' }] })))
    const sessionId = await open('Two manuscripts', w)
    await handOver(sessionId, { image: 0, video: 0, audio: 0 })
    await send(sessionId, 'Read both', { scenario: 'hand-over', propose }, w)
    const review = (key: string) => report(w).getByRole('button', { name: `Review ${key}`, exact: true })
    const manuscript = page.getByRole('textbox', { name: 'Manuscript', exact: true })
    const type = async (text: string) => { await manuscript.focus(); await page.keyboard.press('Control+Home'); await page.keyboard.insertText(text) }
    await review('North').click()
    await expect.poll(() => manuscript.innerText()).toContain('North')
    await type('Keep this line. ')
    await review('South').click()
    await expect.poll(() => manuscript.innerText()).toContain('South')
    expect((await slot('North')).content.body).toContain('Keep this line.')

    // Someone else has changed it meanwhile: the save is refused, so the words stay on the screen
    const south = await slot('South')
    await type('Unsaved line. ')
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setText', slotId: south.slotId, expectedRevision: south.revision, body: 'South: rewritten elsewhere.' }] })
    await review('North').click()
    await page.getByText(/Your draft is preserved/).waitFor()
    expect(await manuscript.innerText()).toContain('Unsaved line.')
  }, 60_000)

  describe.each(['manuscripts', 'chapters'] as const)('Review while the last text is still being saved, with %s', kind => {
    const w = words.en
    const titles = ['North', 'South', 'West']
    const review = (title: string) => report(w).getByRole('button', { name: `Review ${title}`, exact: true })
    const manuscript = () => page.getByRole('textbox', { name: 'Manuscript', exact: true })
    const type = async (text: string) => { await manuscript().focus(); await page.keyboard.press('Control+Home'); await page.keyboard.insertText(text) }
    const shown = async () => titles.find(title => title === heading) ?? null
    let heading: string | null = null
    let opened = 0
    const look = async () => { heading = await page.locator('.vis-writing-header h1').textContent({ timeout: 500 }).catch(() => null); return shown() }
    let project: string
    beforeAll(() => { project = spaceId })
    afterEach(async () => {
      holdSaves = false
      for (const save of saves.splice(0)) save()
      if (spaceId === project) return
      // Its session holds one of the slots that all projects share
      await admin.call('space.delete', { requestId: rid(), spaceId })
      spaceId = project
      await admin.call('events.subscribe', { spaceId })
      await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    })

    /** North is open with unsaved words, and Review of South waits for them. */
    async function waiting() {
      let ids: Record<string, string>
      if (kind === 'chapters') {
        const made = await admin.call('writing.createWork', { requestId: rid(), name: `Novel ${rid()}`, source: { kind: 'file', fileName: 'work.md', body: titles.map(title => `# ${title}\n${title}: the sky is blue.`).join('\n\n') }, split: { level: 1, chapters: titles.map((title, index) => ({ index, title })) } })
        spaceId = made.workId
        ids = Object.fromEntries(titles.map((title, index) => [title, made.chapterIds[index] as string]))
        await admin.call('events.subscribe', { spaceId })
        const url = new URL(host.url)
        url.searchParams.set('space', spaceId)
        await page.goto(url.href, { waitUntil: 'domcontentloaded' })
      } else ids = (await admin.call('canvas.apply', { requestId: rid(), ops: titles.map((title, n) => ({ op: 'node.create', tempId: title, title, kind: 'text', x: n * 500, content: { text: `${title}: the sky is blue.` } })) })).idMap
      await narrow(false, w)
      const slot = async (title: string) => (await admin.call('canvas.get', { nodeIds: [ids[title]] })).nodes[0].slots[0]
      const propose = await Promise.all(titles.map(async title => ({ slotId: (await slot(title)).slotId, baseRevision: 1, summary: 'Colours', edits: [{ find: 'blue', replace: 'golden' }] })))
      // Never a title used before: until the page hears that the last one is done, both cards would answer to it
      const sessionId = await open(`Review ${kind} ${++opened}`, w)
      await handOver(sessionId, { image: 0, video: 0, audio: 0 })
      await send(sessionId, 'Read them', { scenario: 'hand-over', propose }, w)
      await review('North').click({ timeout: 20_000 })
      await expect.poll(look).toBe('North')
      await type('Keep this. ')
      holdSaves = true
      await review('South').click()
      await expect.poll(() => saves.length).toBe(1)
      const saved = async () => {
        holdSaves = false
        saves.shift()!()
        await expect.poll(async () => (await slot('North')).content.body).toContain('Keep this.')
        // Long enough for the choice that waited to act, if it still did
        await page.waitForTimeout(300)
        return look()
      }
      return { ids, slot, saved }
    }

    it.each(['South', 'West', 'North'])('opens the last choice: %s', async last => {
      const { saved } = await waiting()
      await review(last).click()
      expect(await saved()).toBe(last)
    }, 60_000)

    it.each(kind === 'manuscripts' ? ['decided', 'deleted', 'code', 'closed'] : ['decided', 'deleted'])('stays where it is when that is %s meanwhile', async how => {
      const { ids, slot, saved } = await waiting()
      const { slotId } = await slot('South')
      if (how === 'decided') {
        const [proposal] = (await admin.call('text.proposal.list', { slotId, status: 'open' })).proposals
        await admin.call('text.proposal.resolve', { requestId: rid(), slotId, action: 'reject', edits: proposal.edits.map((edit: { editId: string }) => ({ proposalId: proposal.proposalId, editId: edit.editId })) })
      } else if (how === 'deleted') await (kind === 'chapters' ? admin.call('writing.chapterDelete', { requestId: rid(), nodeId: ids.South }) : admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId: ids.South }] }))
      else if (how === 'code') await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.setMeta', nodeId: ids.South, title: 'South as code', format: 'code' }] })
      else await page.getByRole('button', { name: w.closeWriting, exact: true }).click()
      if (how === 'code') await expect.poll(() => received.includes('South as code')).toBe(true)
      else if (how !== 'closed') await expect.poll(() => review('South').count()).toBe(0)
      expect(await saved()).toBe(how === 'closed' ? null : 'North')
    }, 60_000)
  })

  it('shows Continue at once when mail reaches a session whose hand-over has ended', async () => {
    const w = words.en
    await narrow(false, w)
    const sessionId = await open('Older mail', w)
    const { item } = await admin.call('work.dispatch', { requestId: rid(), parentId: (await session(sessionId)).workItemId, title: 'Older child', brief: child({ scenario: 'question' }), agentKind: 'codex', activate: false })
    await handOver(sessionId, { image: 0, video: 0, audio: 0 })
    await send(sessionId, 'The film', { scenario: 'hand-over' }, w)
    await report(w).waitFor({ timeout: 20_000 })
    const goOn = page.getByRole('button', { name: w.goOn, exact: true })
    expect(await goOn.count()).toBe(0)
    await admin.call('work.activate', { requestId: rid(), workItemId: item.workItemId })
    // Without a reload
    await goOn.waitFor()
    expect((await session(sessionId)).activeTurnId).toBeNull()
  }, 60_000)

  // In one language and width: neither changes what these show
  it('sends a reply that waited on work in review with the same button, once', async () => {
    const w = words.en
    await narrow(false, w)
    const sessionId = await open('Reply', w)
    const { item } = await admin.call('work.dispatch', { requestId: rid(), parentId: (await session(sessionId)).workItemId, title: 'Logo', brief: child({ scenario: 'done' }), agentKind: 'codex', activate: false })
    const kid = async () => (await admin.call('work.get', { workItemId: item.workItemId })).item as WorkItemView
    await send(sessionId, 'Wait for the logo', { scenario: 'hold' }, w)
    await admin.call('work.activate', { requestId: rid(), workItemId: item.workItemId })
    await expect.poll(async () => (await kid()).status).toBe('in_review')
    const { handOverId } = await handOver(sessionId, { image: 0, video: 0, audio: 0 })
    await admin.call('handOver.end', { requestId: rid(), handOverId })
    await admin.call('work.reply', { requestId: rid(), workItemId: item.workItemId, body: child({ scenario: 'hold' }) })
    await show('Logo', w)
    const button = page.getByRole('button', { name: w.reopen, exact: true })
    await button.click()
    const childSession = (await kid()).sessions[0]!.sessionId
    await expect.poll(async () => (await session(childSession)).activeTurnId).not.toBeNull()
    await button.waitFor({ state: 'hidden' })
    const texts = (await admin.call('session.getTranscript', { sessionId: childSession, limit: 100 })).items.filter((entry: { kind: string }) => entry.kind === 'user').map((entry: { payload: { text: string } }) => entry.payload.text)
    expect([texts.length, texts.filter((text: string) => text.includes('"done"')).length, texts.filter((text: string) => text.includes('"hold"')).length]).toEqual([2, 1, 1])
    await admin.call('session.stop', { requestId: rid(), sessionId: childSession, turnId: (await session(childSession)).activeTurnId })
  }, 60_000)

  it.each(['Stop', 'End'])('lets one click on Reopen start work once, whatever arrives late after %s', async how => {
    const w = words.en
    await narrow(false, w)
    const sessionId = await open(`Reopened ${how}`, w), { workItemId, workDir } = await session(sessionId)
    const script = (does: object) => writeFileSync(join(workDir, '.vis-e2e-script.json'), JSON.stringify(does))
    script({ scenario: 'hold' })
    await admin.call('work.move', { requestId: rid(), workItemId, status: 'in_review' })
    for (const text of ['First', 'Second']) await admin.call('session.sendMessage', { requestId: rid(), sessionId, text, refs: [] })
    sent = []
    const late: (() => void)[] = resumes = []
    try {
      await page.getByRole('button', { name: w.reopen, exact: true }).click()
      await expect.poll(async () => (await prompts(sessionId)).length).toBe(1)
      await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
      // The author stops it from another window. What the page asked for before that must not start the rest.
      if (how === 'End') {
        const { handOverId } = await handOver(sessionId, { image: 0, video: 0, audio: 0 })
        await admin.call('handOver.end', { requestId: rid(), handOverId })
      } else await admin.call('session.stop', { requestId: rid(), sessionId, turnId: (await session(sessionId)).activeTurnId })
      await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
      const goOn = page.getByRole('button', { name: w.goOn, exact: true })
      await goOn.waitFor()
      script({ scenario: 'hand-over', asks: false, pictures: [`After ${how}`] })
      resumes = undefined
      for (const request of late) request()
      // A later change of the same session shows that everything before it has been dealt with
      await admin.call('session.rename', { requestId: rid(), sessionId, title: `Renamed ${how}` })
      await expect.poll(() => received.includes(`Renamed ${how}`)).toBe(true)
      await new Promise(resolve => setTimeout(resolve, 500))
      expect([await prompts(sessionId), sent, (await session(sessionId)).activeTurnId]).toEqual([[expect.stringContaining('First')], [], null])
      expect(await goOn.isVisible()).toBe(true)
    } finally { resumes = undefined }
  }, 60_000)

  it.each([false, true])('gives a child that never had a turn its first brief before what was typed to it, with the same button (waited for its first slot: %s)', async waited => {
    const w = words.en
    await narrow(false, w)
    const sessionId = await open(`Cover ${waited}`, w)
    const title = `Border ${waited}`
    try {
      await send(sessionId, 'Wait for the cover', { scenario: 'hold' }, w)
      await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
      if (waited) await admin.call('work.setSlotLimit', { spaceId, limit: daemon.spaces.workSlots.view().bySpace.find(row => row.spaceId === spaceId)!.used })
      const { item, queued } = await admin.call('work.dispatch', { requestId: rid(), parentId: (await session(sessionId)).workItemId, title, brief: 'Only use the original photo', agentKind: 'codex', activate: waited })
      expect(queued).toBe(waited)
      const { handOverId } = await handOver(sessionId, { image: 0, video: 0, audio: 0 })
      await admin.call('handOver.end', { requestId: rid(), handOverId })
      await admin.call('work.setSlotLimit', { spaceId, limit: null })
      const kid = item.sessions[0].sessionId as string
      await show(title, w)
      await page.getByRole('textbox', { name: w.composer, exact: true }).fill('Use a blue border')
      await page.getByRole('button', { name: w.send, exact: true }).click()
      const button = page.getByRole('button', { name: w.reopen, exact: true })
      await button.click()
      await button.waitFor({ state: 'hidden' })
      const texts = async () => (await admin.call('session.getTranscript', { sessionId: kid, limit: 100 })).items.filter((entry: { kind: string }) => entry.kind === 'assistant_text' || entry.kind === 'user') as { kind: string; payload: { text: string } }[]
      const about = async (text: string) => (await texts()).filter(entry => entry.kind === 'user' && entry.payload.text.includes(text)).length
      // The fake answers each message with its beginning, so the answers show in which order it was given them
      await expect.poll(async () => (await texts()).filter(entry => entry.kind === 'assistant_text').length).toBe(2)
      const answers = (await texts()).filter(entry => entry.kind === 'assistant_text').map(entry => entry.payload.text)
      expect(answers[0]).toContain('brief')
      expect(answers[1]).toContain('Use a blue border')
      expect([await about('Only use the original photo'), await about('Use a blue border')]).toEqual([1, 1])
    } finally { await admin.call('work.setSlotLimit', { spaceId, limit: null }) }
  }, 60_000)

  it('takes what the author types as the task of top-level work that has a description, inside a zero limit, and End stops it', async () => {
    const w = words.en
    await narrow(false, w)
    // Its slot, before the board has given it an Agent
    for (const old of (await admin.call('work.list')).items as WorkItemView[]) if (old.status !== 'done') await admin.call('work.move', { requestId: rid(), workItemId: old.workItemId, status: 'done' })
    sent = []
    const { item: { workItemId } } = await admin.call('work.create', { requestId: rid(), title: 'Illustrations', brief: 'Paint eight large illustrations' })
    await admin.call('work.move', { requestId: rid(), workItemId, status: 'in_review' })
    const { item } = await admin.call('work.move', { requestId: rid(), workItemId, status: 'in_progress', agentKind: 'codex' })
    const sessionId = item.sessions[0].sessionId as string
    const back = page.getByRole('button', { name: 'Back to list', exact: true })
    if (await back.isVisible()) await back.click()
    await page.getByRole('listitem', { name: /^Illustrations/ }).click()
    await page.getByRole('button', { name: w.permissions }).click()
    await page.getByRole('menuitem', { name: w.entry }).click()
    const dialog = page.getByRole('dialog', { name: w.title, exact: true })
    await dialog.waitFor()
    for (const field of await dialog.getByRole('spinbutton').all()) await field.fill('0')
    await dialog.getByRole('button', { name: w.start, exact: true }).click()
    await status(w).waitFor()
    await send(sessionId, 'Only describe the lighting', { scenario: 'hand-over', pictures: ['Eight illustrations'], hold: true }, w)
    await expect.poll(async () => (await session(sessionId)).handOver).toMatchObject({ status: 'active', awaitingTask: false, refused: 1, used: { image: 0 } })
    expect(await session(sessionId)).toMatchObject({ pendingApprovals: 0, queuedMessageCount: 0 })
    await status(w).getByRole('button', { name: w.end, exact: true }).click()
    await page.getByRole('dialog', { name: w.endTitle, exact: true }).getByRole('button', { name: w.endConfirm, exact: true }).click()
    await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
    expect(sent).toEqual([])
    const typed = (await admin.call('session.getTranscript', { sessionId, limit: 100 })).items.filter((entry: { kind: string }) => entry.kind === 'user').map((entry: { payload: { text: string } }) => entry.payload.text)
    expect(typed).toEqual(['Only describe the lighting'])
  }, 60_000)

  it('takes memory and setting suggestions off the card once they are decided beside it', async () => {
    const w = words.en
    await narrow(false, w)
    await page.evaluate(id => localStorage.setItem(`vis.dock.${id}`, JSON.stringify({ open: true, tab: 'sessions', width: 340, split: true })), spaceId)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const memory = await open('Memory', w)
    await handOver(memory, { image: 0, video: 0, audio: 0 })
    await admin.call('session.sendMessage', { requestId: rid(), sessionId: memory, text: `memory-proposal ${JSON.stringify([{ action: 'create', reason: 'Discussed', entry: { kind: 'visual_directive', title: 'No rain', statement: 'Dry days only' } }])}`, refs: [] })
    const rain = report(w).getByRole('button', { name: 'Review No rain', exact: true })
    await rain.click()
    const suggestion = page.getByRole('article', { name: /suggests: No rain$/ })
    await suggestion.getByRole('button', { name: 'Reject', exact: true }).click()
    await suggestion.getByRole('textbox', { name: 'Reason (optional)', exact: true }).waitFor()
    await suggestion.getByRole('button', { name: 'Reject', exact: true }).click()
    await expect.poll(() => rain.count()).toBe(0)

    const setting = await open('Setting', w)
    await handOver(setting, { image: 2, video: 0, audio: 0 })
    await send(setting, 'Look at the coat', { scenario: 'hand-over', pictures: ['New coat', 'Old coat'], setting: 'Louise' }, w)
    const louise = report(w).getByRole('button', { name: 'Review Louise', exact: true })
    await louise.click({ timeout: 20_000 })
    const merge = page.getByRole('region', { name: 'Pending merges' }).getByRole('article', { name: 'Louise', exact: true })
    await merge.getByRole('button', { name: 'Accept', exact: true }).click()
    await expect.poll(() => louise.count()).toBe(0)
  }, 90_000)

  describe.each([['en', false], ['zh', false], ['en', true], ['zh', true]] as const)('in %s, narrowest panel %s', (language, small) => {
    const w: Words = words[language]
    const name = `${language}${small ? '-narrow' : ''}`
    const shot = (step: string) => page.screenshot({ path: join(shots, `${name}-${step}.png`), animations: 'disabled' })
    /** Nothing may reach outside the panel, in either language. */
    const fits = async (locator: ReturnType<Page['locator']>) => {
      const over = await locator.evaluate(element => [...element.querySelectorAll<HTMLElement>('*')].filter(child => child.getClientRects().length > 0 && child.className !== 'app-notices' && !['SVG', 'PATH'].includes(child.tagName.toUpperCase()))
        .filter(child => child.getBoundingClientRect().right > element.getBoundingClientRect().right + 0.5 || (child.scrollWidth > child.clientWidth + 1 && getComputedStyle(child).display !== 'inline' && getComputedStyle(child).textOverflow !== 'ellipsis')).map(child => `${child.tagName}.${child.className} ${child.textContent}`.trim()))
      expect(over).toEqual([])
    }

    /** The text of what waits stays on one line, and its buttons stay together: beside it or, where they do not fit, below. */
    const oneLine = async (buttons: number) => {
      const row = await page.locator('.vis-queue-status').evaluate(element => {
        const text = element.querySelector('[role="status"]')!, box = text.getBoundingClientRect()
        return { lines: Math.round(box.height / Number.parseFloat(getComputedStyle(text).fontSize) / 1.5), left: box.left, bottom: box.bottom,
          buttons: [...element.querySelectorAll('button')].map(button => { const { left, top } = button.getBoundingClientRect(); return { left, top } }) }
      })
      expect(row.lines).toBe(1)
      expect(row.buttons).toHaveLength(buttons)
      expect(new Set(row.buttons.map(button => button.top)).size).toBe(1)
      if (row.buttons[0]!.top >= row.bottom) expect(row.buttons[0]!.left).toBeCloseTo(row.left, 0)
      await fits(page.locator('.vis-session-panel'))
    }

    it('starts in three clicks, never asks, stays inside the limit and says at a glance what happened', async () => {
      await narrow(small, w)
      sent = []
      const drafts = Array.from({ length: 7 }, (_, n) => ({ op: 'node.create', tempId: `n${n}`, kind: 'text', title: n === 2 ? 'Notes on the long evening scene by the harbour, second pass' : `Shot note ${n + 1}`, content: { text: 'Note' } }))
      const { idMap } = await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'words', kind: 'text', title: 'My words', content: { text: 'It was raining.' } }] })
      const mine = (await admin.call('canvas.get')).nodes.find((node: { nodeId: string }) => node.nodeId === idMap.words)
      const title = `Trailer ${name}`
      const sessionId = await open(title, w)
      // Something of its own that it deletes during the hand-over
      await send(sessionId, small ? 'Start with a title card' : 'Start with a title card for the trailer', { scenario: 'canvas', reply: 'The title card is on the canvas.', ops: [{ op: 'node.create', tempId: 'old', kind: 'text', title: 'Old title card', content: { text: 'Old' } }] }, w)
      const cards = async () => (await admin.call('canvas.get')).nodes.filter((node: { title?: string }) => node.title === 'Old title card')
      // Its card first: no turn runs before this one has started, either
      await expect.poll(async () => (await cards()).length).toBeGreaterThan(0)
      await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
      const old = (await cards()).at(-1)

      await page.getByRole('button', { name: w.permissions }).click()
      const menu = page.getByRole('menu')
      await expect.poll(() => menu.getByRole('menuitemradio', { checked: true }).evaluate(element => element === document.activeElement)).toBe(true)
      expect(await menu.getByRole('menuitemradio', { checked: true }).innerText()).toContain(w.ask)
      await shot('1-menu')
      await fits(menu)
      await menu.getByRole('menuitem', { name: w.entry }).click()
      const dialog = page.getByRole('dialog', { name: w.title, exact: true })
      await dialog.waitFor()
      expect(await Promise.all((await dialog.getByRole('spinbutton').all()).map(field => field.inputValue()))).toEqual(['10', '5', '3'])
      await shot('2-dialog')
      await fits(dialog)
      await dialog.getByText(w.learn, { exact: true }).click()
      await shot('3-dialog-details')
      await dialog.getByRole('spinbutton', { name: w.pictures, exact: true }).fill('3')
      await dialog.getByRole('button', { name: w.start, exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })

      // The state is said once, and the message box is ready for the task
      await status(w).waitFor()
      expect(await page.getByRole('button', { name: w.permissions }).count()).toBe(0)
      const box = page.getByRole('textbox', { name: w.composer, exact: true })
      await expect.poll(() => box.evaluate(element => element === document.activeElement)).toBe(true)
      expect(await box.getAttribute('aria-placeholder')).toBe(w.task)
      await shot('4-started')

      await send(sessionId, 'Finish the trailer: five shots, rain at the harbour, then the fog', { scenario: 'hand-over', pictures: ['Rain', 'Harbour', 'Refused: too bright', 'One more', 'And another'], clips: ['Fog'], reply: 'The trailer is on the canvas. I left out the last two pictures, and suggested a new first line for your text.',
        ops: [...drafts, { op: 'node.delete', nodeId: old.nodeId }], deleteNodeId: idMap.words, propose: { slotId: mine.slots[0].slotId, baseRevision: 1, summary: 'Set the mood', edits: [{ find: 'It was raining.', replace: 'It had been raining for days.' }] } }, w)
      await expect.poll(async () => (await session(sessionId)).handOver, { timeout: 20_000 }).toMatchObject({ status: 'ended', endReason: 'finished', used: { image: 3, video: 1 }, refused: 3 })
      expect(sent.sort()).toEqual(['Fog', 'Harbour', 'Rain'])
      expect((await session(sessionId)).pendingApprovals).toBe(0)
      expect((await admin.call('canvas.get')).nodes.some((node: { nodeId: string }) => node.nodeId === idMap.words)).toBe(true)

      const card = report(w)
      await card.getByText(w.finished).waitFor()
      // The result first, then the two things only the author can settle
      await card.getByRole('button', { name: w.play, exact: true }).waitFor()
      await expect.poll(() => card.getByRole('listitem').count()).toBe(2)
      await expect.poll(() => card.locator('img').evaluateAll(images => images.length === 3 && images.every(image => (image as HTMLImageElement).naturalWidth > 0))).toBe(true)
      expect(await card.locator('img').evaluateAll(images => images.map(image => new URL((image as HTMLImageElement).src).pathname.split('/').at(-1)))).toEqual(['poster', 'thumbnail', 'thumbnail'])
      await card.scrollIntoViewIfNeeded()
      await shot('7-report')
      await fits(card)
      await card.getByRole('button', { name: w.open, exact: true }).click()
      await page.getByRole('dialog').locator('img').waitFor()
      await page.keyboard.press('Escape')
      await card.getByRole('button', { name: w.locate, exact: true }).click()
      await expect.poll(() => page.locator('.react-flow__node.selected').count()).toBe(1)
      await card.getByText(w.details, { exact: true }).click()
      await card.getByRole('button', { name: w.more }).click()
      // A deleted node is text, every other one leads to the canvas
      expect(await card.getByRole('button', { name: 'Old title card' }).count()).toBe(0)
      await card.getByText('Old title card').waitFor()
      await card.getByRole('button', { name: 'Shot note 1', exact: true }).waitFor()
      await card.scrollIntoViewIfNeeded()
      await shot('8-report-details')
      await fits(card)
      // Canvas changes render the whole app; none of them makes the card read its report again
      const before = reads
      for (const n of [1, 2, 3]) await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'later', kind: 'text', title: `Later ${n} ${name}`, content: { text: 'Later' } }] })
      await expect.poll(() => received.includes(`Later 3 ${name}`)).toBe(true)
      await page.waitForTimeout(600)
      expect(reads).toBe(before)
      // The suggestion opens where it is decided, and leaves the card once it is
      await card.getByRole('button', { name: w.review, exact: true }).click()
      await page.getByRole('button', { name: w.rejectAll, exact: true }).click()
      await page.locator('.vis-writing-review-bar').waitFor({ state: 'detached' })
      await page.getByRole('button', { name: w.closeWriting, exact: true }).click()
      await expect.poll(() => card.getByRole('button', { name: w.review, exact: true }).count()).toBe(0)
      // Over is over: the next message asks again. Linux runs its Agent read-only, which refuses without asking.
      await page.getByRole('button', { name: w.permissions }).waitFor()
      if (process.platform === 'linux') return
      await send(sessionId, 'Now clean up', { scenario: 'hand-over' }, w)
      await expect.poll(async () => (await session(sessionId)).pendingApprovals).toBe(1)
      await admin.call('session.stop', { requestId: rid(), sessionId, turnId: (await session(sessionId)).activeTurnId })
      await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
    }, 60_000)

    it('takes a session at work over, asks once before End and then stops the lead and its child', async () => {
      // Its own language, width and first-time numbers, whatever ran before
      await narrow(small, w)
      const sessionId = await open(`Second ${name}`, w)
      sent = []
      // It waits for an answer on its first command. Linux runs its Agent read-only, which refuses without asking.
      const asks = process.platform !== 'linux'
      await send(sessionId, 'Paint the harbour at night', asks ? { scenario: 'hand-over', pictures: [`Night ${name}`] } : { scenario: 'hold' }, w)
      await expect.poll(async () => { const { activeTurnId, pendingApprovals } = await session(sessionId); return [!!activeTurnId, pendingApprovals] }).toEqual([true, asks ? 1 : 0])
      await page.getByRole('button', { name: w.permissions }).click()
      await shot('9-busy-menu')
      await fits(page.getByRole('menu'))
      await page.getByRole('menuitem', { name: w.entry }).click()
      const dialog = page.getByRole('dialog', { name: w.title, exact: true })
      await dialog.getByText(w.takesOver, { exact: true }).waitFor()
      await shot('10-busy-dialog')
      await fits(dialog)
      await dialog.getByText(w.learn, { exact: true }).click()
      await shot('3-busy-dialog-details')
      await fits(dialog)
      const turnId = (await session(sessionId)).activeTurnId
      await dialog.getByRole('spinbutton', { name: w.pictures, exact: true }).fill('3')
      await dialog.getByRole('button', { name: w.start, exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      if (asks) {
        // The first turn asks for the picture, and the one that follows it asks again: it is bought once
        await expect.poll(async () => (await session(sessionId)).handOver, { timeout: 20_000 }).toMatchObject({ status: 'ended', endReason: 'finished', used: { image: 1 } })
        expect(sent).toEqual([`Night ${name}`])
      } else {
        await status(w).waitFor()
        expect((await session(sessionId)).activeTurnId).toBe(turnId)
        await admin.call('handOver.end', { requestId: rid(), handOverId: (await session(sessionId)).handOver!.handOverId })
      }
      await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()

      // By keyboard alone, with the numbers of the last time
      await page.getByRole('button', { name: w.permissions }).focus()
      await page.keyboard.press('Enter')
      await expect.poll(() => page.getByRole('menuitemradio', { checked: true }).evaluate(element => element === document.activeElement)).toBe(true)
      await page.keyboard.press('ArrowUp')
      await page.keyboard.press('Enter')
      const pictures = page.getByRole('dialog', { name: w.title, exact: true }).getByRole('spinbutton', { name: w.pictures, exact: true })
      expect(await pictures.inputValue()).toBe('3')
      // Large numbers have to fit too
      await page.getByRole('spinbutton', { name: w.clips, exact: true }).fill('120')
      await pictures.press('Enter')
      await status(w).waitFor()
      const before = await status(w).boundingBox()
      await send(sessionId, 'Finish the boat scene and write the captions', { scenario: 'hand-over', pictures: ['Boat'], child: `Captions ${name}`, hold: true }, w)
      const working = async () => (await admin.call('session.list')).sessions.filter((item: SessionSummary) => item.activeTurnId && item.handOver?.leadSessionId === sessionId).length
      await expect.poll(working).toBe(2)
      await status(w).getByText('1/3').waitFor()
      const after = await status(w).boundingBox()
      expect([after!.height, after!.width]).toEqual([before!.height, before!.width])
      await shot('5-status')
      await fits(status(w))
      // One more message waits for its turn when the author ends it
      await page.getByRole('textbox', { name: w.composer, exact: true }).fill('Then the captions')
      await page.getByRole('button', { name: w.send, exact: true }).click()
      await expect.poll(async () => (await session(sessionId)).queuedMessageCount).toBe(1)
      await status(w).getByRole('button', { name: w.end, exact: true }).click()
      const confirm = page.getByRole('dialog', { name: w.endTitle, exact: true })
      await expect.poll(() => confirm.getByRole('button', { name: w.keep, exact: true }).evaluate(element => element === document.activeElement)).toBe(true)
      await shot('6-end')
      await fits(confirm)
      expect((await session(sessionId)).handOver).toMatchObject({ status: 'active' })
      await confirm.getByRole('button', { name: w.endConfirm, exact: true }).click()
      await expect.poll(working).toBe(0)
      expect((await session(sessionId)).handOver).toMatchObject({ status: 'ended', endReason: 'author' })
      await status(w).waitFor({ state: 'hidden' })
      // It waits in sight, and goes on when the author says so
      const goOn = page.getByRole('button', { name: w.goOn, exact: true })
      await goOn.waitFor()
      await shot('11-ended-waiting')
      expect(await session(sessionId)).toMatchObject({ activeTurnId: null, queuedMessageCount: 1 })
      await goOn.click()
      await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
      expect((await session(sessionId)).handOver).toMatchObject({ status: 'ended' })
    }, 60_000)

    it('sends feedback that never got a slot with the button above the conversation, once', async () => {
      await narrow(small, w)
      const sessionId = await open(`No slot ${name}`, w)
      const { item } = await admin.call('work.dispatch', { requestId: rid(), parentId: (await session(sessionId)).workItemId, title: `Poster ${name}`, brief: child({ scenario: 'done' }), agentKind: 'codex', activate: false })
      const kid = async () => (await admin.call('work.get', { workItemId: item.workItemId })).item as WorkItemView
      try {
        await send(sessionId, 'Wait for the poster', { scenario: 'hold' }, w)
        await admin.call('work.activate', { requestId: rid(), workItemId: item.workItemId })
        await expect.poll(async () => (await kid()).status).toBe('in_review')
        const { handOverId } = await handOver(sessionId, { image: 0, video: 0, audio: 0 })
        await admin.call('work.setSlotLimit', { spaceId, limit: daemon.spaces.workSlots.view().bySpace.find(row => row.spaceId === spaceId)!.used })
        const feedback = child({ scenario: 'hold' })
        expect((await admin.call('work.review', { requestId: rid(), workItemId: item.workItemId, decision: 'reject', feedback })).queued).toBe(true)
        await admin.call('handOver.end', { requestId: rid(), handOverId })
        await admin.call('work.setSlotLimit', { spaceId, limit: null })
        await show(`Poster ${name}`, w)
        const button = page.getByRole('button', { name: w.reopen, exact: true })
        await button.waitFor()
        await shot('12-no-slot')
        await button.click()
        const childSession = (await kid()).sessions[0]!.sessionId
        await expect.poll(async () => (await session(childSession)).activeTurnId).not.toBeNull()
        await button.waitFor({ state: 'hidden' })
        const texts = (await admin.call('session.getTranscript', { sessionId: childSession, limit: 100 })).items.filter((entry: { kind: string }) => entry.kind === 'user').map((entry: { payload: { text: string } }) => entry.payload.text)
        // The first brief once, at the start, and the feedback once
        expect([texts.length, texts.filter((text: string) => text.includes('"done"')).length, texts.filter((text: string) => text.includes('"hold"')).length]).toEqual([2, 1, 1])
        await admin.call('session.stop', { requestId: rid(), sessionId: childSession, turnId: (await session(childSession)).activeTurnId })
      } finally { await admin.call('work.setSlotLimit', { spaceId, limit: null }) }
    }, 60_000)

    it.each(['stopped', 'moved to review'])('shows the question of a child that waits in work the author %s, and sends it once with the button', async how => {
      await narrow(small, w)
      const title = `Lead ${how} ${name}`
      const sessionId = await open(title, w)
      const { item } = await admin.call('work.dispatch', { requestId: rid(), parentId: (await session(sessionId)).workItemId, title: `Kid ${how} ${name}`, brief: child({ scenario: 'question' }), agentKind: 'codex', activate: false })
      if (how === 'stopped') {
        await send(sessionId, 'Plan the film', { scenario: 'hold' }, w)
        await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
        await page.getByRole('button', { name: w.stop, exact: true }).last().click()
        await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
      } else await admin.call('work.move', { requestId: rid(), workItemId: (await session(sessionId)).workItemId, status: 'in_review' })
      // From here on the fake answers what it gets
      writeFileSync(join((await session(sessionId)).workDir, '.vis-e2e-script.json'), '{}')
      const questions = async () => (await prompts(sessionId)).filter(prompt => prompt.includes('\u8bf7\u9009\u62e9\u7248\u672c A \u6216 B')).length
      const button = page.getByRole('button', { name: how === 'stopped' ? w.goOn : w.reopen, exact: true })
      expect(await button.count()).toBe(0)
      await admin.call('work.activate', { requestId: rid(), workItemId: item.workItemId })
      // Without a reload
      await button.waitFor()
      expect(await page.getByRole('button', { name: w.clear, exact: true }).count()).toBe(0)
      expect((await session(sessionId)).activeTurnId).toBeNull()
      await oneLine(1)
      await shot(how === 'stopped' ? '17-question-behind-stop' : '18-question-in-review')
      expect(await questions()).toBe(0)
      await button.click()
      await button.waitFor({ state: 'hidden' })
      await expect.poll(questions).toBe(1)
      // The Agent answers, so the question is dealt with and nothing sends it again
      await expect.poll(async () => (await admin.call('work.get', { workItemId: item.workItemId })).messages.find((message: { kind: string }) => message.kind === 'question').ackedAt).toBeTruthy()
      expect([await questions(), (await session(sessionId)).activeTurnId]).toEqual([1, null])
    }, 60_000)

    it('sends a brief that Stop kept from the Agent before what is typed next, once', async () => {
      await narrow(small, w)
      const lead = await open(`Set ${name}`, w)
      let ready!: () => void
      const opened = new Promise<void>(resolve => { ready = resolve })
      holdStart = () => opened
      try {
        const { item } = await admin.call('work.dispatch', { requestId: rid(), parentId: (await session(lead)).workItemId, title: `Cover ${name}`, brief: 'Only use the original photo', agentKind: 'codex' })
        const kid = item.sessions[0].sessionId as string
        await show(`Cover ${name}`, w)
        await page.getByRole('button', { name: w.stop, exact: true }).last().click()
        await expect.poll(async () => (await session(kid)).queuePaused).toBe(true)
        holdStart = undefined
        ready()
        await expect.poll(async () => (await session(kid)).activeTurnId).toBeNull()
        await page.getByText(w.undelivered, { exact: true }).waitFor()
        // The brief is on the card, not in the queue, so there is nothing to go on with
        expect(await page.getByRole('button', { name: w.goOn, exact: true }).count()).toBe(0)
        await fits(page.locator('.vis-session-panel'))
        await shot('16-stopped-at-start')
        expect(await prompts(kid)).toEqual([])
        await page.getByRole('textbox', { name: w.composer, exact: true }).fill('Use a blue border')
        await page.getByRole('button', { name: w.send, exact: true }).click()
        await expect.poll(async () => (await prompts(kid)).length).toBe(2)
        await expect.poll(async () => (await session(kid)).activeTurnId).toBeNull()
        await shot('16-then-typed')
        expect(await prompts(kid)).toEqual([expect.stringContaining('Only use the original photo'), expect.stringContaining('Use a blue border')])
        expect((await prompts(kid))[1]).not.toContain('Only use the original photo')
      } finally { holdStart = undefined; ready() }
    }, 60_000)

    it('offers Clear beside the same button for messages the author typed', async () => {
      await narrow(small, w)
      const sessionId = await open(`Typed ${name}`, w), { workItemId } = await session(sessionId)
      await send(sessionId, 'Plan the film', { scenario: 'hold' }, w)
      await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
      for (const text of ['Add a border', 'Use the blue one']) await admin.call('session.sendMessage', { requestId: rid(), sessionId, text, refs: [] })
      await page.getByRole('button', { name: w.stop, exact: true }).last().click()
      await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
      await page.getByRole('button', { name: w.goOn, exact: true }).waitFor()
      await oneLine(2)
      await shot('19-typed-behind-stop')
      await admin.call('work.move', { requestId: rid(), workItemId, status: 'in_review' })
      await page.getByRole('button', { name: w.reopen, exact: true }).waitFor()
      await oneLine(2)
      await shot('20-typed-in-review')
    }, 60_000)

    it('starts nothing when the session changed under the open dialog, says what is different and keeps the numbers', async () => {
      await narrow(small, w)
      const sessionId = await open(`Changed ${name}`, w), { workDir } = await session(sessionId)
      const dialog = page.getByRole('dialog', { name: w.title, exact: true }), start = dialog.getByRole('button', { name: w.start, exact: true })
      const pictures = dialog.getByRole('spinbutton', { name: w.pictures, exact: true })
      const show = async () => {
        await page.getByRole('button', { name: w.permissions }).click()
        await page.getByRole('menuitem', { name: w.entry }).click()
        await pictures.fill('7')
      }
      writeFileSync(join(workDir, '.vis-e2e-script.json'), JSON.stringify({ scenario: 'hold' }))
      await show()
      expect(await dialog.getByText(w.takesOver, { exact: true }).count()).toBe(0)
      await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: 'From another window', refs: [] })
      await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
      await start.click()
      await dialog.getByText(w.nowWorking, { exact: true }).waitFor()
      await dialog.getByText(w.takesOver, { exact: true }).waitFor()
      expect(await pictures.inputValue()).toBe('7')
      expect((await session(sessionId)).handOver).toBeUndefined()
      await fits(dialog)
      await shot('21-changed-to-working')
      await dialog.getByRole('button', { name: w.cancel, exact: true }).click()

      await show()
      await admin.call('session.stop', { requestId: rid(), sessionId, turnId: (await session(sessionId)).activeTurnId })
      await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
      await start.click()
      await dialog.getByText(w.nowIdle, { exact: true }).waitFor()
      expect(await dialog.getByText(w.takesOver, { exact: true }).count()).toBe(0)
      expect(await pictures.inputValue()).toBe('7')
      expect((await session(sessionId)).handOver).toBeUndefined()
      await fits(dialog)
      await shot('22-changed-to-idle')
      // The dialog now says what is so, and the second click does it
      await start.click()
      await dialog.waitFor({ state: 'hidden' })
      expect((await session(sessionId)).handOver).toMatchObject({ awaitingTask: true, limits: { image: 7 } })
      await admin.call('handOver.end', { requestId: rid(), handOverId: (await session(sessionId)).handOver!.handOverId })
    }, 60_000)

    it('says why the memory cannot be organized in a session that is handed over', async () => {
      await narrow(small, w)
      const title = `Busy ${name}`
      const sessionId = await open(title, w)
      const { handOverId } = await handOver(sessionId, { image: 0, video: 0, audio: 0 })
      await status(w).waitFor()
      await page.getByRole('tab', { name: w.library, exact: true }).click()
      await page.getByRole('tab', { name: w.memory, exact: true }).click()
      await page.getByRole('button', { name: w.organize, exact: true }).click()
      const organize = page.getByRole('dialog', { name: w.organize, exact: true })
      const picker = organize.getByLabel(w.organizeSession, { exact: true })
      const option = picker.locator('option', { hasText: title })
      await option.waitFor({ state: 'attached' })
      await picker.selectOption(await option.getAttribute('value'))
      await organize.getByRole('button', { name: w.organizeStart, exact: true }).click()
      await organize.getByRole('alert').getByText(w.organizeRefused).waitFor()
      await shot('14-organize-refused')
      await fits(organize)
      expect((await admin.call('memory.runList', {})).runs).toEqual([])
      expect((await session(sessionId)).activeTurnId).toBeNull()
      // Another session can still be chosen
      expect(await organize.getByRole('button', { name: w.organizeStart, exact: true }).isEnabled()).toBe(true)
      await page.keyboard.press('Escape')
      await admin.call('handOver.end', { requestId: rid(), handOverId })
    }, 60_000)

    it('shows a former lead the hand-over it works in now', async () => {
      await narrow(small, w)
      const sessionId = await open(`Former ${name}`, w)
      await handOver(sessionId, { image: 0, video: 0, audio: 0 })
      await send(sessionId, 'The first film', { scenario: 'hand-over' }, w)
      await report(w).getByText(w.finished).waitFor({ timeout: 20_000 })
      const parent: SessionSummary = await admin.call('session.create', { requestId: rid(), agentKind: 'codex' })
      await admin.call('work.reparent', { requestId: rid(), workItemId: (await session(sessionId)).workItemId, parentId: parent.workItemId })
      await send(sessionId, 'Help with the second', { scenario: 'hold' }, w)
      await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
      const { handOverId } = await handOver(parent.sessionId, { image: 0, video: 0, audio: 0 })
      await status(w).getByText(w.childHint).waitFor()
      expect(await page.getByRole('button', { name: w.permissions }).count()).toBe(0)
      // Its own report stays where it was
      await report(w).getByText(w.finished).waitFor()
      await shot('13-former-lead')
      await fits(status(w))
      await admin.call('handOver.end', { requestId: rid(), handOverId })
      await page.getByRole('button', { name: w.permissions }).waitFor()
    }, 60_000)
  })

  /** The author quits the app and opens it again, on another port. */
  async function restartApp(w: Words) {
    admin.close(); await host.close(); await daemon.stop('user_quit')
    await startApp(); await connect()
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await narrow(false, w)
  }

  // Last, because the app starts again
  it.each([false, true])('shows on a finished card, once the app was opened again, only what the author typed (typed: %s)', async typed => {
    const w = words.en, title = `Finished ${typed}`
    await narrow(false, w)
    const { item } = await admin.call('work.create', { requestId: rid(), title, brief: child({ scenario: 'hold' }), chat: { agentKind: 'codex' } })
    const { sessionId } = item.sessions[0]
    const back = page.getByRole('button', { name: /^(Back to list|\u8fd4\u56de\u5217\u8868)$/ })
    if (await back.isVisible()) await back.click()
    await page.getByRole('listitem', { name: new RegExp(`^${title}`) }).click()
    await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
    await page.getByRole('button', { name: w.stop, exact: true }).last().click()
    await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
    if (typed) await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: 'Add a border', refs: [] })
    await admin.call('work.move', { requestId: rid(), workItemId: item.workItemId, status: 'done' })
    await restartApp(w)
    // The restart has put the description, which was never acknowledged, in the queue again
    const { sessions } = await admin.call('session.list', { includeArchived: true })
    expect(sessions.find((item: SessionSummary) => item.sessionId === sessionId)).toMatchObject({ queuedMessageCount: typed ? 1 : 0, activeTurnId: null })
    if (await back.isVisible()) await back.click()
    await page.getByRole('button', { name: /^Done/ }).click()
    await page.getByRole('listitem', { name: new RegExp(`^${title}`) }).click()
    await page.getByText('This session is archived. You can only view its history.', { exact: true }).waitFor()
    if (typed) await page.getByRole('button', { name: w.reopen, exact: true }).waitFor()
    expect([await page.getByRole('button', { name: w.reopen, exact: true }).count(), await page.getByRole('button', { name: w.clear, exact: true }).count()]).toEqual(typed ? [1, 1] : [0, 0])
    await page.screenshot({ path: join(shots, `en-23-finished${typed ? '-typed' : ''}.png`), animations: 'disabled' })
    if (typed) return
    // Out of Done it shows what waits, in both other columns, without a reload, and the button sends it
    for (const status of ['todo', 'done', 'in_review'] as const) {
      await admin.call('work.move', { requestId: rid(), workItemId: item.workItemId, status })
      await page.getByRole('button', { name: w.reopen, exact: true }).waitFor({ state: status === 'done' ? 'hidden' : 'visible' })
    }
    const before = (await prompts(sessionId)).length
    await page.getByRole('button', { name: w.reopen, exact: true }).click()
    await expect.poll(async () => (await prompts(sessionId)).length).toBe(before + 1)
    await page.getByRole('button', { name: w.reopen, exact: true }).waitFor({ state: 'hidden' })
  }, 60_000)

  it.each(['on the board, then the author types', 'after a restart, then the author types', 'after a restart, and the author does nothing'])('takes over a description that waits to be read again, inside a zero limit, and End stops it: %s', async how => {
    const w = how.includes('nothing') ? words.zh : words.en
    await narrow(false, w)
    for (const old of (await admin.call('work.list')).items as WorkItemView[]) if (old.status !== 'done') await admin.call('work.move', { requestId: rid(), workItemId: old.workItemId, status: 'done' })
    sent = []
    const { item: { workItemId, workDir } } = await admin.call('work.create', { requestId: rid(), title: `Posters ${how}`, brief: 'Paint eight large posters' })
    writeFileSync(join(workDir, '.vis-e2e-script.json'), JSON.stringify({ scenario: 'hold' }))
    const start = () => admin.call('work.move', { requestId: rid(), workItemId, status: 'in_progress', agentKind: 'codex' })
    const sessionId = (await start()).item.sessions[0].sessionId as string
    const show = async () => {
      const back = page.getByRole('button', { name: /^(Back to list|\u8fd4\u56de\u5217\u8868)$/ })
      if (await back.isVisible()) await back.click()
      await page.getByRole('listitem', { name: new RegExp(`^Posters ${how}`) }).click()
    }
    await show()
    await expect.poll(async () => (await session(sessionId)).activeTurnId).not.toBeNull()
    if (how.startsWith('on the board')) { await admin.call('work.move', { requestId: rid(), workItemId, status: 'todo' }); await start() }
    await page.getByRole('button', { name: w.stop, exact: true }).click()
    await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
    if (how.startsWith('after a restart')) {
      await restartApp(w)
      await show()
    }
    // The description waits either way, in sight, and the dialog says what goes on
    const goOn = page.getByRole('button', { name: w.goOn, exact: true })
    await goOn.waitFor()
    expect(await page.getByRole('button', { name: w.clear, exact: true }).count()).toBe(0)
    writeFileSync(join(workDir, '.vis-e2e-script.json'), JSON.stringify({ scenario: 'hand-over', pictures: ['Eight posters'], hold: true }))
    await page.getByRole('button', { name: w.permissions }).click()
    await page.getByRole('menuitem', { name: w.entry }).click()
    const dialog = page.getByRole('dialog', { name: w.title, exact: true })
    await dialog.getByText(w.takesOver, { exact: true }).waitFor()
    for (const field of await dialog.getByRole('spinbutton').all()) await field.fill('0')
    await dialog.getByRole('button', { name: w.start, exact: true }).click()
    await status(w).waitFor()
    // The description is the task and is on its way, so nothing is left to go on with
    await expect.poll(() => goOn.count()).toBe(0)
    const composer = page.getByRole('textbox', { name: w.composer, exact: true })
    if (how.endsWith('types')) { await composer.fill('Only describe the lighting'); await page.getByRole('button', { name: w.send, exact: true }).click() }
    await expect.poll(async () => (await session(sessionId)).handOver).toMatchObject({ status: 'active', awaitingTask: false, refused: 1, used: { image: 0 } })
    await status(w).getByRole('button', { name: w.end, exact: true }).click()
    await page.getByRole('dialog', { name: w.endTitle, exact: true }).getByRole('button', { name: w.endConfirm, exact: true }).click()
    await expect.poll(async () => (await session(sessionId)).activeTurnId).toBeNull()
    expect(sent).toEqual([])
    // What the author typed meanwhile waits for them
    if (how.endsWith('types')) await goOn.waitFor()
    expect(await session(sessionId)).toMatchObject({ activeTurnId: null, queuedMessageCount: how.endsWith('types') ? 1 : 0 })
  }, 60_000)
})
