import { existsSync, readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'
import { handOverMessages } from '../../../../packages/workbench/ui/src/hand-over-messages'
import { createHandOverHost } from './App'
import type { RpcClient } from './rpc'
import type { HandOverChange, HandOverEndReason, HandOverMedia, HandOverReport, HandOverSummary, HandOverWaiting } from '@vis/protocol'

describe('App hand-over host', () => {
  it('calls the contract methods with their params and forwards node location', async () => {
    const calls: Array<[string, unknown]> = []
    const rpc = { call: async (method: string, params?: unknown) => { calls.push([method, params]); return {} }, close() {} } as unknown as RpcClient
    const located: string[] = []
    const host = createHandOverHost(rpc, { locate: nodeId => { located.push(nodeId) }, exists: () => true, review: () => undefined, thumbnailUrl: id => id })
    const limits = { image: 2, video: 3, audio: 1 }
    await host.plan('session-1')
    await host.start('session-1', limits, true, 'request-1')
    await host.end('ho-1', 'request-2')
    await host.report('ho-1')
    host.locate('node-1')
    expect(calls).toEqual([
      ['handOver.plan', { sessionId: 'session-1' }],
      ['handOver.start', { requestId: 'request-1', sessionId: 'session-1', limits, working: true }],
      ['handOver.end', { requestId: 'request-2', handOverId: 'ho-1' }],
      ['handOver.report', { handOverId: 'ho-1' }],
    ])
    expect(located).toEqual(['node-1'])
  })
})

const clientDir = import.meta.dirname
const source = (file: string) => JSON.stringify(`${clientDir}/../../../../packages/workbench/ui/src/${file}`)

// A tiny component harness bundled by esbuild; it uses the real components and React, with all host calls recorded.
const entry = `
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { LocaleProvider } from '@vis/ui-kit'
import { ApprovalModePicker } from ${source('ApprovalModePicker.tsx')}
import { HandOverDialog } from ${source('HandOverDialog.tsx')}
import { HandOverStatus } from ${source('HandOverStatus.tsx')}
import { HandOverReportCard } from ${source('HandOverReport.tsx')}
import { NoticeItem, SessionPanel } from ${source('SessionPanel.tsx')}

const initialState = () => ({ view: null, locale: 'en', nonce: 0, mode: 'ask', withHandOver: false,
  plan: null, planError: null, startError: null, startResult: null, endError: null,
  summary: undefined, lead: true, withHost: true, report: null, reportError: null,
  payload: null, reviews: ['text', 'scene', 'timeline', 'organize'], hostRenewed: 0, closed: 0 })
let state = initialState()
const calls = []
let rerender = () => {}
const host = {
  plan: async sessionId => { calls.push(['plan', sessionId]); if (state.planError) throw state.planError; return state.plan },
  start: async (sessionId, limits, working, requestId) => { calls.push(['start', sessionId, limits, working, requestId]); if (state.startError) throw state.startError; return state.startResult },
  end: async (handOverId, requestId) => { calls.push(['end', handOverId, requestId]); if (state.endError) throw state.endError; return state.summary },
  report: async handOverId => { calls.push(['report', handOverId]); if (state.reportError) throw state.reportError; return state.report },
  locate: nodeId => { calls.push(['locate', nodeId]) },
  exists: nodeId => !nodeId.startsWith('gone'),
  review: item => state.reviews.includes(item.proposal) ? () => { calls.push(['review', item.nodeId]) } : undefined,
  thumbnailUrl: id => 'http://localhost/thumbnail/' + id,
}
const urls = { assetUrl: id => 'http://localhost/asset/' + id, posterUrl: id => 'http://localhost/poster/' + id }

// The app renews the host when a suggestion comes or goes; the same number keeps the same object
const hosts = []
const reportHost = number => hosts[number] ??= { ...host }

function Harness() {
  const [, tick] = useState(0)
  rerender = () => tick(value => value + 1)
  const s = state
  let content = null
  if (s.view === 'dialog') content = <HandOverDialog key={'dialog-' + s.nonce} sessionId="session-1" host={host}
    onClose={() => { state.closed++; state.view = 'closed'; rerender() }} />
  else if (s.view === 'status') content = <HandOverStatus key={'status-' + s.nonce} summary={s.summary} lead={s.lead} host={s.withHost ? host : undefined} />
  else if (s.view === 'report') content = <HandOverReportCard key={'report-' + s.nonce} handOverId="ho-1" host={reportHost(s.hostRenewed)} summary={s.summary} {...urls} onShown={() => { calls.push(['shown']) }} />
  else if (s.view === 'notice') content = <NoticeItem key={'notice-' + s.nonce} {...urls} payload={s.payload} handOverHost={s.withHost ? host : undefined} handOverSummary={s.summary} />
  else if (s.view === 'picker') content = <ApprovalModePicker key={'picker-' + s.nonce} mode={s.mode}
    onSave={async mode => { calls.push(['save', mode]); if (s.saveError) throw s.saveError }}
    handOver={s.withHandOver ? { blocked: s.blocked, onChoose: () => { calls.push(['choose']) } } : undefined} />
  else if (s.view === 'panel') content = <SessionPanel key={'panel-' + s.nonce} {...urls} handOver={reportHost(s.hostRenewed)} transcript={s.transcript} projects={[]} projectId="project"
    sessions={[{ sessionId: 'session-1', agentKind: 'codex', title: 'Trailer', activeTurnId: null, approvalMode: 'ask', handOver: s.summary }]} openSessionId="session-1"
    drafts={new Map()} messageStates={new Map()} generationJobs={new Map()} attachments={[]} refs={[]} skills={[]} selectedSkills={[]} mentionNodes={[]} hasMore={false}
    resolveRef={() => ({ kind: 'missing', label: '' })} resolveViewedPaths={async paths => ({ results: paths.map(() => null) })} onSearchMentionAssets={async () => ({ names: new Map(), assets: [] })}
    {...(s.edits ? { timelineReviewHost: { proposals: () => [], edits: () => s.edits, nodeTitle: () => 'Trailer cut', slotRevision: () => 1, images: async () => { calls.push(['frames']); return { status: 'ready', urls: [] } } } } : {})} />
  return <LocaleProvider locale={s.locale} setLocale={() => {}}>{content}</LocaleProvider>
}

createRoot(document.getElementById('root')).render(<Harness />)
window.__handOver = {
  mount(config) { state = { ...initialState(), ...config, nonce: state.nonce + 1 }; calls.length = 0; rerender() },
  set(patch) { Object.assign(state, patch); rerender() },
  calls,
  state: () => state,
}
`

const plan = (patch: Record<string, unknown> = {}) => ({ blocked: null, working: false, generation: true, remainingToday: { image: 4, video: null, audio: 0 }, ...patch })

function handOverSummary(patch: Partial<HandOverSummary> = {}): HandOverSummary {
  return {
    handOverId: 'ho-1', leadSessionId: 'session-1', status: 'active', awaitingTask: false, endReason: null,
    startedAt: 1, endedAt: null, limits: { image: 10, video: 8, audio: 0 },
    used: { image: 12, video: 2, audio: 0 }, refused: 2, ...patch,
  }
}

let nodes = 0
function made(title: string, kind: 'image' | 'video' | 'audio', media: Partial<HandOverMedia> = {}): HandOverChange {
  const id = `${title.toLowerCase().replaceAll(' ', '-')}`
  return { nodeId: `node-${id}`, nodeKind: kind, title, change: 'created', media: { assetVersionId: id, kind, width: 1280, height: 720, durationMs: kind === 'image' ? null : 4000, hasAlpha: false, exported: false, ...media } }
}
const note = (title: string, change: HandOverChange['change'] = 'created', nodeId = `node-${nodes++}`): HandOverChange => ({ nodeId, nodeKind: 'text', title, change, media: null })
const waits = (kind: HandOverWaiting['kind'], title: string, patch: Partial<HandOverWaiting> = {}): HandOverWaiting => ({ kind, proposal: kind === 'suggestion' ? 'text' : null, nodeId: `node-${title}`, nodeKind: 'text', title, count: 1, proposalId: kind === 'suggestion' ? `proposal-${title}` : null, media: null, ...patch })
const outcome = (patch: Partial<HandOverReport['generation']['image']> = {}) => ({ requested: 0, delivered: 0, library: 0, failed: 0, unknown: 0, cancelled: 0, pending: 0, extra: 0, ...patch })

/** `changes` in the order they were made; the daemon lists the newest first. */
function handOverReport(changes: HandOverChange[] = [], patch: Partial<HandOverReport> = {}): HandOverReport {
  return {
    ...handOverSummary({ status: 'ended', endReason: 'finished', startedAt: 0, endedAt: (3 * 60 + 12) * 60_000, limits: { image: 12, video: 4, audio: 0 }, used: { image: 0, video: 0, audio: 0 } }),
    changes: [...changes].reverse(), changeCount: changes.length, generation: { image: outcome(), video: outcome(), audio: outcome() },
    refusals: [], waiting: [], waitingCount: patch.waiting?.length ?? 0, leftAlone: [], leftAloneCount: patch.leftAlone?.length ?? 0, retries: 0, ...patch,
  }
}
const film = () => made('Trailer', 'video', { exported: true, durationMs: 38_000 })

const styles = ['packages/ui-kit/src/theme.css', 'packages/workbench/ui/src/session.css'].map(file => readFileSync(`${clientDir}/../../../../${file}`, 'utf8')).join('\n')

const describeChrome = describe.skipIf(!existsSync(chromePath()))

describeChrome('hand-over interface in a real browser', () => {
  let browser: Browser
  let page: Page
  let pageErrors: string[]

  beforeAll(async () => {
    const result = await build({
      stdin: { contents: entry, resolveDir: clientDir, loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', logLevel: 'silent', jsx: 'automatic',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    const script = result.outputFiles.find(file => file.text.includes('__handOver'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    ;(browser as Browser & { __script?: string }).__script = script
  }, 60_000)

  afterAll(async () => { await browser?.close() }, 30_000)

  beforeEach(async () => {
    pageErrors = []
    page = await browser.newPage({ viewport: { width: 420, height: 900 } })
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.route('http://localhost/', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
    await page.goto('http://localhost/')
    await page.addScriptTag({ content: (browser as Browser & { __script?: string }).__script! })
    await page.waitForFunction(() => !!(window as any).__handOver)
  })

  afterEach(async () => {
    await page.close()
    expect(pageErrors).toEqual([])
  })

  const mount = async (config: Record<string, unknown>) => {
    await page.evaluate(next => (window as any).__handOver.mount(next), config)
  }
  const set = async (patch: Record<string, unknown>) => {
    await page.evaluate(next => (window as any).__handOver.set(next), patch)
  }
  const calls = async (): Promise<any[]> => page.evaluate(() => (window as any).__handOver.calls)
  const openPicker = async (config: Record<string, unknown> = {}) => {
    await mount({ view: 'picker', mode: 'ask', ...config })
    await page.getByRole('button', { name: /Permissions:/ }).click()
  }

  it('keeps Ask and Auto-allow as before, confirms Auto once, and leaves Hand over out without a host', async () => {
    await openPicker()
    expect(await page.getByRole('menuitemradio').count()).toBe(2)
    expect(await page.getByRole('menuitem', { name: /Hand over/ }).count()).toBe(0)
    await page.getByRole('menuitemradio', { name: /Auto-allow/ }).click()
    await page.getByRole('dialog', { name: 'Enable auto-allow' }).waitFor()
    expect((await calls()).filter(call => call[0] === 'save')).toEqual([])
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.evaluate(() => localStorage.setItem('vis.approval.auto.confirmed', 'true'))
    await openPicker()
    await page.getByRole('menuitemradio', { name: /Auto-allow/ }).click()
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'save')).toEqual([['save', 'auto']])

    await openPicker({ mode: 'auto' })
    await page.getByRole('menuitemradio', { name: /Ask first/ }).click()
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'save')).toEqual([['save', 'ask']])
  })

  it('offers Hand over as its own entry, moves with the arrow keys, and says in place why it cannot start', async () => {
    await openPicker({ withHandOver: true })
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-checked'))).toBe('true')
    await page.keyboard.press('End')
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await calls())).toEqual([['choose']])
    await openPicker({ withHandOver: true, blocked: 'handover.session_busy' })
    const entry = page.getByRole('menuitem', { name: /Hand over/ })
    await entry.getByText('Available once this session is idle').waitFor()
    await entry.click({ force: true })
    expect(await calls()).toEqual([])
  })

  it.each(['en', 'zh-CN'] as const)('shows a blocked reason and the ready form in %s', async locale => {
    const en = locale === 'en'
    await mount({ view: 'dialog', locale, plan: plan({ blocked: 'sandbox_unavailable' }) })
    await page.getByText(en ? /continue in an ordinary session/ : /继续用普通会话/).waitFor()
    expect(await page.getByRole('spinbutton').count()).toBe(0)

    await mount({ view: 'dialog', locale, plan: plan() })
    await page.getByRole('spinbutton').first().waitFor()
    // Four pictures and no audio are left today
    expect(await Promise.all((await page.getByRole('spinbutton').all()).map(field => field.inputValue()))).toEqual(['4', '5', '0'])
    expect(await page.getByText(en ? '4 left today' : '今日剩 4').count()).toBe(1)
    expect(await page.getByText(en ? 'No daily limit' : '今日不限').count()).toBe(1)
    for (const text of en ? ['Full access to this computer', 'No undo'] : ['完全访问这台电脑', '无法撤销']) expect(await page.getByText(text).isVisible(), text).toBe(true)
    const more = page.getByText(en ? /cannot delete your media/ : /不能删除你的素材/)
    expect(await more.isVisible()).toBe(false)
    await page.getByText(en ? 'Learn more' : '了解更多').click()
    expect(await more.isVisible()).toBe(true)
    await page.keyboard.press('Shift+Tab')

    await mount({ view: 'dialog', locale, plan: plan() })
    await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe(en ? 'Cancel' : '取消')
    await mount({ view: 'dialog', locale, plan: plan({ generation: false }) })
    await expect.poll(() => page.getByRole('spinbutton').count()).toBe(0)
    await page.getByText(en ? 'No undo' : '无法撤销').waitFor()
  })

  it.each(['en', 'zh-CN'] as const)('says on a session at work that waiting requests are allowed, and what is not, in %s', async locale => {
    const en = locale === 'en'
    const allowed = page.getByText(en ? /requests are allowed from now on, including any waiting for you/ : /自动允许它的请求，包括正在等你确认的/)
    const deletion = page.getByText(en ? /Deletions in the app that wait for you stay yours/ : /应用里等你确认的删除仍由你决定/)
    const batch = page.getByText(en ? /batch that waits for you is refused/ : /等你确认的批量生成，超出上面的数量就会被拒绝/)
    const show = async (patch: Record<string, unknown>) => {
      await mount({ view: 'dialog', locale, plan: plan(patch) })
      await page.getByText(en ? 'Learn more' : '了解更多').click()
      return Promise.all([allowed, deletion, batch].map(text => text.isVisible()))
    }
    expect(await show({ working: true })).toEqual([true, true, true])
    // A written work has no generation
    expect(await show({ working: true, generation: false })).toEqual([true, true, false])
    expect(await show({ working: false })).toEqual([false, false, false])
  })

  it('sends the three numbers, keeps the request ID on retry, and protects typed input from a backdrop click', async () => {
    await mount({ view: 'dialog', plan: plan(), startError: { data: { reason: 'handover.limit', params: { kind: 'image', limit: 10, used: 9, left: 1, requested: 2 } } } })
    await page.getByRole('spinbutton', { name: 'Pictures' }).fill('2')
    await page.getByRole('spinbutton', { name: 'Clips' }).fill('3')
    await page.getByRole('spinbutton', { name: 'Audio' }).fill('1')
    await page.mouse.click(2, 2)
    expect(await page.getByRole('dialog', { name: 'Hand over', exact: true }).isVisible()).toBe(true)
    await page.getByRole('button', { name: 'Hand over', exact: true }).click()
    await page.getByRole('alert').waitFor()
    let startCalls = (await calls()).filter(call => call[0] === 'start')
    expect(startCalls).toHaveLength(1)
    expect(startCalls[0]!.slice(0, 4)).toEqual(['start', 'session-1', { image: 2, video: 3, audio: 1 }, false])
    const requestId = startCalls[0]![4]
    expect(typeof requestId).toBe('string')

    await set({ startError: null })
    await page.getByRole('button', { name: 'Hand over', exact: true }).click()
    await page.waitForFunction(() => (window as any).__handOver.state().view === 'closed')
    startCalls = (await calls()).filter(call => call[0] === 'start')
    expect(startCalls).toHaveLength(2)
    expect(startCalls[1]![4]).toBe(requestId)
  })

  it('uses a new request ID if the author changes a limit after a failed start', async () => {
    await mount({ view: 'dialog', plan: plan(), startError: { data: { reason: 'handover.session_busy' } } })
    const start = page.getByRole('button', { name: 'Hand over', exact: true })
    await start.click()
    await page.getByRole('alert').waitFor()
    await page.getByRole('spinbutton', { name: 'Pictures' }).fill('2')
    await start.click()
    await page.getByRole('alert').waitFor()
    const ids = (await calls()).filter(call => call[0] === 'start').map(call => call[4])
    expect(new Set(ids).size).toBe(2)
  })

  it.each([['en', true], ['en', false], ['zh-CN', true], ['zh-CN', false]] as const)('says what changed when Start is refused, keeps the numbers, and sends what it shows now (%s, now at work: %s)', async (locale, working) => {
    const m = handOverMessages[locale], other = handOverMessages[locale === 'en' ? 'zh-CN' : 'en']
    await mount({ view: 'dialog', locale, plan: plan({ working: !working }) })
    await page.getByRole('spinbutton', { name: m.image }).fill('2')
    await set({ plan: plan({ working }), startError: { data: { reason: 'handover.changed' } } })
    const start = page.getByRole('button', { name: m.start, exact: true })
    await start.click()
    expect(await page.getByRole('alert').textContent()).toBe(working ? m.changedToWorking : m.changedToIdle)
    expect(await page.getByText(m.takesOver, { exact: true }).count()).toBe(working ? 1 : 0)
    expect(await page.getByText(other.takesOver, { exact: true }).count()).toBe(0)
    expect(await page.getByRole('spinbutton', { name: m.image }).inputValue()).toBe('2')
    await set({ startError: null })
    await start.click()
    await page.waitForFunction(() => (window as any).__handOver.state().view === 'closed')
    const starts = (await calls()).filter(call => call[0] === 'start')
    expect(starts.map(call => [call[2].image, call[3]])).toEqual([[2, !working], [2, working]])
    expect(starts[0]![4]).not.toBe(starts[1]![4])
  })

  it('closes on an outside click while pristine', async () => {
    await mount({ view: 'dialog', plan: plan() })
    await page.getByRole('spinbutton').first().waitFor()
    await page.mouse.click(2, 2)
    await page.waitForFunction(() => (window as any).__handOver.state().view === 'closed')
  })

  it('asks before End, says nothing until confirmed, and has no End on a child session', async () => {
    await mount({ view: 'status', summary: handOverSummary() })
    expect(await page.getByRole('group', { name: 'Hand-over status' }).textContent()).toContain('Pictures 12/10Clips 2/8')
    expect(await page.getByText(/Audio 0/).count()).toBe(0)
    await page.getByRole('button', { name: 'End', exact: true }).click()
    await page.getByRole('dialog', { name: 'End the hand-over?' }).waitFor()
    expect((await calls()).filter(call => call[0] === 'end')).toEqual([])
    expect(await page.getByText(/Running work stops within seconds, exports included/).count()).toBe(1)
    expect(await page.getByText(/Generation already sent will finish and be charged/).count()).toBe(1)
    await page.getByRole('button', { name: 'Keep going' }).click()
    expect(await page.getByRole('dialog').count()).toBe(0)
    expect((await calls()).filter(call => call[0] === 'end')).toEqual([])

    await page.getByRole('button', { name: 'End', exact: true }).click()
    await page.getByRole('button', { name: 'Stop and end' }).click()
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'end')).toHaveLength(1)
    const endCall = (await calls()).find(call => call[0] === 'end')!
    expect(endCall[1]).toBe('ho-1')
    expect(typeof endCall[2]).toBe('string')

    await mount({ view: 'status', summary: handOverSummary(), lead: false })
    await page.getByText('End it in the main session').waitFor()
    expect(await page.getByRole('button', { name: 'End', exact: true }).count()).toBe(0)

    await mount({ view: 'status' })
    await expect.poll(async () => page.locator('.vis-hand-over-status').count()).toBe(0)
    await mount({ view: 'status', summary: handOverSummary({ status: 'ended', endReason: 'finished' }) })
    await expect.poll(async () => page.locator('.vis-hand-over-status').count()).toBe(0)
  })

  const region = () => page.getByRole('region', { name: 'Hand-over report' })
  /** Requests for media files, by kind of address: thumbnail, poster or asset */
  const files: string[] = []
  const showReport = async (report: HandOverReport, config: Record<string, unknown> = {}) => {
    files.length = 0
    await page.route('http://localhost/*/*', route => {
      files.push(new URL(route.request().url()).pathname)
      return route.request().url().includes('lost') ? route.fulfill({ status: 404 }) : route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" fill="teal"/></svg>' })
    })
    await page.addStyleTag({ content: styles })
    await mount({ view: 'report', report, ...config })
    await page.getByRole('region').locator('header').waitFor()
  }

  it('puts the exported film first, then the other results, then what needs the author, and folds the rest', async () => {
    await showReport(handOverReport([made('Platform', 'image'), made('Bridge', 'video'), made('Harbour', 'image'), note('Shot notes'), { ...made('Tunnel', 'image'), media: null }, film(), ...['One', 'Two', 'Three', 'Four'].map(title => made(title, 'image'))], {
      used: { image: 7, video: 1, audio: 0 }, waiting: [waits('failed', 'Tunnel'), waits('suggestion', 'Scene three'), waits('unknown', 'Sunrise')],
      refusals: [{ reason: 'canvas.media_delete_protected', subject: 'canvas.apply', sessionId: 'session-1', count: 1, lastAt: 1, target: { nodeId: 'p', title: 'Old poster' } },
        { reason: 'handover.author_required', subject: 'text.requestDelete', sessionId: 'session-1', count: 1, lastAt: 2, target: { nodeId: 'p', title: 'Old poster' } },
        { reason: 'handover.author_required', subject: 'text.requestDelete', sessionId: 'session-1', count: 1, lastAt: 2, target: { nodeId: 'q', title: 'Older poster' } },
        { reason: 'handover.limit', params: { kind: 'image', limit: 12, used: 11, left: 1, requested: 4 }, subject: 'generation.submit', sessionId: 'session-1', count: 2, lastAt: 2 },
        { reason: 'handover.always_only', subject: 'ffmpeg -i final.mov', sessionId: 'session-1', count: 3, lastAt: 3 }, { reason: 'future.reason', subject: 'future.method', sessionId: 'session-1', count: 1, lastAt: 4 }],
      retries: 2, leftAlone: [{ nodeId: 'node-mine', title: 'My own sky', shotNumber: 4 }, { nodeId: 'gone-mine', title: '', shotNumber: 7 }],
    }))
    expect(await region().locator('header').innerText()).toMatch(/^Task finished\s+3 need you\s+3 h 12 min$/)
    const pictures = region().locator('.vis-report-tile')
    expect(await pictures.first().getAttribute('aria-label')).toBe('Play Trailer')
    // Clips before pictures, each in the order they were made; the last one stands for the rest
    expect(await pictures.evaluateAll(tiles => tiles.map(tile => tile.getAttribute('aria-label')))).toEqual(['Play Trailer', 'Play Bridge', 'Open Platform', 'Open Harbour', 'Show all pictures'])
    expect((await region().getByRole('listitem').allInnerTexts()).map(text => text.replace(/\s+/g, ' '))).toEqual(['Scene three 1 suggested change Review', 'Sunrise result unknown, may have been charged Locate', 'Tunnel was not generated Locate'])
    expect(await region().getByText('Old poster').isVisible()).toBe(false)

    // Refusals stay folded with their number in sight; two tries at the same thing are one
    await region().getByText('Details, 5 refused').click()
    const text = await region().innerText()
    for (const part of ['Wanted to delete “Old poster”, but that is yours to decide (2 times)', 'Wanted to delete “Older poster”, but that is yours to decide\n', 'Wanted 4 pictures more, with only 1 left (2 times)', 'Wanted to use a tool, but it could only be allowed for good', 'Wanted to do something else. The request was refused', '2 shots kept as you set them', 'My own sky shot 4', 'shot 7', 'Shot notes new', 'Continued by itself 2 times']) expect(text, part).toContain(part)
    // The empty node of a failed picture is named once, where it waits
    expect(text.match(/Tunnel/g)).toHaveLength(1)
    for (const internal of ['future.', 'canvas.apply', 'handover.']) expect(text, internal).not.toContain(internal)
    expect(text.indexOf('ffmpeg')).toBeGreaterThan(text.indexOf('allowed for good'))
    expect(await region().getByRole('img', { name: 'Pictures: 7 of 12 used' }).count()).toBe(1)
    expect(await region().getByRole('img', { name: /Audio/ }).count()).toBe(0)
  })

  it.each([['finished', 'Task finished'], ['author', 'You ended it'], ['errors', 'Stopped by errors'], ['restarted', 'Stopped at restart']] as const)('says how it ended (%s)', async (endReason: HandOverEndReason, words) => {
    await showReport(handOverReport([], { endReason, endedAt: 20_000 }))
    expect(await region().locator('header').innerText()).toMatch(new RegExp(`^${words}\\s+Under 1 min$`))
    await region().getByText('Nothing changed on the canvas').waitFor()
  })

  it('shows small previews only, and loads no video or sound before the author plays it', async () => {
    await showReport(handOverReport([made('Platform', 'image'), made('Bridge', 'video'), made('Theme', 'audio', { width: null, height: null, durationMs: 96_000 }), film()], { waiting: [] }))
    await expect.poll(() => files.toSorted()).toEqual(['/poster/bridge', '/poster/trailer', '/thumbnail/platform'])
    expect(await page.locator('video, audio').count()).toBe(0)

    const trailer = region().getByRole('button', { name: 'Play Trailer', exact: true })
    await trailer.click()
    expect(await page.getByRole('dialog').locator('video').getAttribute('src')).toBe('http://localhost/asset/trailer')
    await page.keyboard.press('Escape')
    await trailer.and(page.locator(':focus')).waitFor({ timeout: 5_000 })
    expect(await page.locator('dialog').count()).toBe(0)
    await region().getByRole('button', { name: 'Open Platform' }).click()
    expect(await page.getByRole('dialog').locator('img').getAttribute('src')).toBe('http://localhost/asset/platform')
    await page.keyboard.press('Escape')
    // Sound has no picture: a row with its length
    await region().getByRole('listitem').getByText('1:36').waitFor()
    await region().getByRole('button', { name: 'Play Theme' }).click()
    expect(await page.getByRole('dialog').locator('audio').getAttribute('src')).toBe('http://localhost/asset/theme')
  })

  it('opens every picture by keyboard and keeps the focus on the first one that was hidden', async () => {
    await showReport(handOverReport([...Array.from({ length: 30 }, (_, index) => made(`Shot ${index + 1}`, 'image')), film()]))
    const more = region().getByRole('button', { name: 'Show all pictures' })
    expect(await more.innerText()).toBe('+27')
    // What the card does not show is not asked for
    await expect.poll(() => files.length).toBe(5)
    await more.focus()
    await page.keyboard.press('Enter')
    expect(await region().getByRole('button', { name: /^Open Shot/ }).count()).toBe(30)
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('Open Shot 4')
  })

  it('gives a button only to what can still be opened', async () => {
    await showReport(handOverReport([note('Shot notes', 'created', 'node-notes'), note('Lost notes', 'created', 'gone-notes'), note('Old words', 'deleted', 'gone-words')], {
      waiting: [waits('suggestion', 'Scene three'), waits('suggestion', 'Settled', { proposal: 'entity', nodeId: null }), waits('failed', 'Lost shot', { nodeId: 'gone-shot' })],
    }))
    expect(await region().getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label') ?? button.textContent))).toEqual(['Shot notes', 'Review Scene three'])
    await region().getByRole('button', { name: 'Shot notes' }).click()
    await region().getByRole('button', { name: 'Review Scene three' }).click()
    expect((await calls()).filter(call => ['locate', 'review'].includes(call[0]))).toEqual([['locate', 'node-notes'], ['review', 'node-Scene three']])
  })

  it('counts what the report no longer lists', async () => {
    const waiting = Array.from({ length: 50 }, (_, index) => waits('failed', `Shot ${index}`))
    await showReport(handOverReport([note('Shot notes')], { waiting, waitingCount: 60 }))
    expect(await region().locator('header').innerText()).toContain('60 need you')
    await region().getByRole('button', { name: 'Show 55 more' }).click()
    expect(await region().getByRole('button', { name: /^Locate/ }).count()).toBe(50)
    await region().getByText('10 more not listed').waitFor()
    expect(await page.evaluate(() => document.activeElement?.textContent)).toContain('Shot 5')
  })

  it('gives a late result the place that waited for it, without moving anything', async () => {
    const early = [made('One', 'image'), made('Two', 'image')]
    const report = (extra: HandOverChange[], pending: number) => handOverReport([...early, ...extra], { endReason: 'author', generation: { image: outcome({ pending }), video: outcome(), audio: outcome({ pending: 1 }) }, waiting: [waits('suggestion', 'Scene three')] })
    await showReport(report([], 2))
    expect(await region().getByRole('img', { name: 'Still arriving' }).count()).toBe(2)
    await region().getByText('1 still in progress').waitFor()
    const boxes = () => region().locator('.vis-report-tile').evaluateAll(tiles => tiles.map(tile => { const { x, y, width, height } = tile.getBoundingClientRect(); return [x, y, width, height].map(Math.round) }))
    const before = await boxes(), height = (await region().boundingBox())!.height
    // Even an upright one, which is then shown whole inside the place
    await set({ report: report([made('Upright', 'image', { width: 720, height: 1280 })], 1) })
    await region().getByRole('button', { name: 'Open Upright' }).waitFor({ timeout: 8000 })
    expect(await boxes()).toEqual(before)
    expect((await region().boundingBox())!.height).toBe(height)
  }, 20_000)

  it('reads again when a suggestion was settled, and never for an unrelated render', async () => {
    const reads = async () => (await calls()).filter(call => call[0] === 'report').length
    await showReport(handOverReport([note('Shot notes')], { waiting: [waits('suggestion', 'Scene three')] }))
    for (let index = 0; index < 5; index++) await set({ closed: index })
    await page.waitForTimeout(500)
    expect(await reads()).toBe(1)
    await set({ hostRenewed: 1, report: handOverReport([note('Shot notes')]) })
    await expect.poll(() => region().getByText('Scene three').count()).toBe(0)
    expect(await reads()).toBe(2)
    // Nothing waits any more, so a renewed host is none of its business
    await set({ hostRenewed: 2 })
    await page.waitForTimeout(500)
    expect(await reads()).toBe(2)
    expect((await calls()).filter(call => call[0] === 'shown')).toHaveLength(1)
  })

  it('looks like loading until a picture is there, plays meanwhile, and keeps every place', async () => {
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    await showReport(handOverReport([]))
    await page.unroute('http://localhost/*/*')
    await page.route('http://localhost/*/*', async route => { await held; await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"/>' }) })
    await mount({ view: 'report', report: handOverReport([made('Platform', 'image'), made('Bridge', 'video'), film()]) })
    const tiles = region().locator('.vis-report-tile'), loading = region().locator('.is-loading')
    await expect.poll(() => loading.count(), { timeout: 5_000 }).toBe(3)
    const look = () => tiles.evaluateAll(all => all.map(tile => { const { x, y, width, height } = tile.getBoundingClientRect(); return [x, y, width, height].map(Math.round) }))
    const before = await look()
    expect(await tiles.first().evaluate(tile => getComputedStyle(tile).animationName)).toBe('vis-viewed-shimmer')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    expect(await tiles.first().evaluate(tile => getComputedStyle(tile).animationName)).toBe('none')
    await region().getByRole('button', { name: 'Play Trailer' }).click()
    await page.getByRole('dialog').locator('video').waitFor()
    await page.keyboard.press('Escape')
    // Arrived is not decoded: showing the film's place empty for that moment would be a black film
    await page.evaluate(() => { const decode = HTMLImageElement.prototype.decode; HTMLImageElement.prototype.decode = function () { return new Promise<void>(resolve => { (window as any).__decoded = resolve }).then(() => decode.call(this)) } })
    release()
    await expect.poll(() => tiles.first().locator('img').evaluate(image => (image as HTMLImageElement).complete), { timeout: 5_000 }).toBe(true)
    await page.waitForTimeout(100)
    expect(await loading.count()).toBe(3)
    await page.evaluate(() => { HTMLImageElement.prototype.decode = async () => {} })
    await mount({ view: 'report', report: handOverReport([made('Platform', 'image'), made('Bridge', 'video'), film()]) })
    await region().locator('header').waitFor()
    await expect.poll(() => loading.count(), { timeout: 5_000 }).toBe(0)
    expect(await look()).toEqual(before)
  })

  it('tells apart what failed, what never started and what only reached the library', async () => {
    await showReport(handOverReport([made('Platform', 'image')], { endReason: 'author', generation: { image: outcome({ delivered: 1, failed: 2, cancelled: 5, library: 1 }), video: outcome({ cancelled: 3 }), audio: outcome() },
      waiting: [waits('failed', 'Tunnel', { count: 2 }), waits('library', 'Sunrise', { nodeId: null, media: made('Sunrise', 'image').media }), waits('suggestion', '', { proposal: 'memory', nodeId: null, nodeKind: null })] }))
    expect((await region().getByRole('listitem').allInnerTexts()).map(text => text.replace(/\s+/g, ' '))).toEqual(['8 not started, at no cost', 'Project memory 1 suggestion', 'Sunrise made, but its node was gone: it is in the Library Open', 'Tunnel 2 were not generated Locate'])
    await region().getByRole('button', { name: 'Open Sunrise' }).click()
    expect(await page.getByRole('dialog').locator('img').getAttribute('src')).toBe('http://localhost/asset/sunrise')
  })

  it('names a clip whose poster failed, and still plays it', async () => {
    await showReport(handOverReport([made('Lost clip', 'video'), made('Lost sky', 'video'), { ...film(), title: 'Lost film', media: { ...film().media!, assetVersionId: 'lost-film' } }]))
    await region().getByText('Lost clip', { exact: true }).waitFor()
    expect(await region().locator('.is-loading').count()).toBe(0)
    for (const name of ['Play Lost clip', 'Play Lost film']) {
      await region().getByRole('button', { name }).click()
      await page.getByRole('dialog').locator('video').waitFor()
      await page.keyboard.press('Escape')
    }
  })

  it('shows a lost picture as unavailable and transparent ones on the checkerboard', async () => {
    await showReport(handOverReport([made('Lost', 'image'), made('Title', 'image', { hasAlpha: true })]))
    await region().getByRole('button', { name: 'Lost: deleted or unavailable' }).waitFor()
    expect(await region().getByRole('button', { name: /^Lost/ }).isDisabled()).toBe(true)
    expect(files.filter(file => file.includes('lost'))).toEqual(['/thumbnail/lost', '/asset/lost'])
    expect(await region().getByRole('button', { name: 'Open Title' }).evaluate(tile => getComputedStyle(tile).backgroundImage)).toContain('conic-gradient')
  })

  it.each([['en', 368], ['en', 288], ['zh-CN', 368], ['zh-CN', 288]] as const)('keeps one edge for icons and one for words (%s, %i px)', async (locale, width) => {
    const long = locale === 'en' ? 'The last night in the town by the sea, director’s cut with subtitles, second draft' : '海边小镇的最后一夜 导演剪辑版 带中英双语字幕 第二稿 送审用'
    const upright = made('Vertical', 'video', { exported: true, width: 720, height: 1280 })
    for (const [name, report] of Object.entries({
      film: handOverReport([...Array.from({ length: 12 }, (_, index) => made(`Shot ${index}`, 'image', index % 4 === 2 ? { width: 720, height: 1280 } : {})), { ...film(), title: long }], { used: { image: 11, video: 2, audio: 0 }, waiting: [waits('suggestion', long), waits('failed', 'Tunnel'), waits('unknown', 'Sunrise')] }),
      upright: handOverReport([made('Bridge', 'video'), made('One', 'image'), made('Two', 'image'), upright]),
      text: handOverReport([note(long), note('Two')]),
    })) {
      await showReport(report, { locale })
      await page.addStyleTag({ content: `#root { width: ${width}px }` })
      const found = await page.getByRole('region').evaluate(card => {
        const box = card.getBoundingClientRect(), left = (element: Element) => Math.round(element.getBoundingClientRect().left - box.left - 1)
        const words = [...card.querySelectorAll('strong, .vis-report-row > p, .vis-report-name > :last-child')].map(left)
        const icons = [...card.querySelectorAll('header > svg, .vis-report-row > span > svg, summary > svg')].map(left)
        const rows = [...card.querySelectorAll('.vis-report-line')].map(row => { const tiles = [...row.children].map(tile => tile.getBoundingClientRect()); return Math.max(Math.abs(tiles.at(-1)!.right - box.right + 1), Math.max(...tiles.map(tile => tile.height)) - Math.min(...tiles.map(tile => tile.height))) })
        const beside = card.querySelector('.vis-report-beside')
        return { words: [...new Set(words)], icons: [...new Set(icons)], uneven: Math.max(0, ...rows) > 0.6, over: [...card.querySelectorAll('*')].some(element => element.getBoundingClientRect().right > box.right + 0.5), beside: beside ? Math.round(beside.children[0]!.getBoundingClientRect().height - beside.children[1]!.getBoundingClientRect().height) : 0 }
      })
      expect(found, name).toEqual({ words: [36], icons: [12], uneven: false, over: false, beside: 0 })
    }
  })

  describe('in the conversation', () => {
    const entry = (id: number, kind: string, payload: object) => ({ itemId: `item-${id}`, turnId: null, kind, payload, createdSeq: id, revision: 1, createdAt: id * 1000, updatedAt: id * 1000 })
    const talk = (count: number, from = 0) => Array.from({ length: count }, (_, index) => entry(from + index, index % 2 ? 'assistant_text' : 'user', { text: `Message ${from + index}. ${'More about the harbour. '.repeat(8)}` }))
    const ended = entry(100, 'notice', { code: 'hand_over_ended', handOverId: 'ho-1' })
    const summary = handOverSummary({ status: 'ended', endReason: 'finished' })
    const report = handOverReport([made('Platform', 'image'), film(), note('Shot notes')], { waiting: [waits('suggestion', 'Scene three')] })
    const list = () => page.locator('.vis-transcript')
    const fromBottom = () => list().evaluate(element => Math.round(element.scrollHeight - element.clientHeight - element.scrollTop))
    // Give the transcript's ResizeObserver a layout cycle to follow newly rendered content.
    const afterLayout = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const readAt = async (top: number) => {
      await afterLayout()
      // Setting scrollTop moves the viewport immediately, but only the scroll event turns off following.
      const position = await list().evaluate((element, target) => new Promise<number>(resolve => {
        element.addEventListener('scroll', () => resolve(element.scrollTop), { once: true })
        element.scrollTop = target
      }), top)
      expect(position).toBe(top)
    }
    /** Where the report starts, seen from the top of the conversation */
    const reportTop = () => region().evaluate(card => Math.round(card.getBoundingClientRect().top - card.closest('.vis-transcript')!.getBoundingClientRect().top))
    const openPanel = async (transcript: object[], config: Record<string, unknown> = {}) => {
      await page.setViewportSize({ width: 400, height: 560 })
      await page.addStyleTag({ content: `${styles} #root { display: flex; height: 560px }` })
      await mount({ view: 'panel', transcript, report, summary, ...config })
      await list().getByText(/^Message 0/).waitFor({ state: 'attached' })
    }
    const seen = () => page.evaluate(() => localStorage.getItem('vis.handOver.seen'))

    it('opens at the top of a finished hand-over once, and at the end after that', async () => {
      await openPanel([...talk(8), ended])
      await expect.poll(reportTop).toBe(12)
      expect(await region().getByText('Task finished').isVisible()).toBe(true)
      await openPanel([...talk(8), ended])
      await region().locator('header').waitFor({ state: 'attached' })
      await expect.poll(fromBottom).toBe(0)
      expect(await reportTop()).toBeLessThan(0)
    })

    it('keeps its distance when the report just fits', async () => {
      await openPanel([...talk(8), ended])
      await expect.poll(reportTop).toBe(12)
      // As tall as the report, its margin and two pixels
      const spare = await list().evaluate(element => element.clientHeight - element.querySelector('.vis-hand-over-report')!.getBoundingClientRect().height)
      await page.evaluate(() => localStorage.clear())
      await openPanel([...talk(8), ended])
      await page.addStyleTag({ content: `#root { height: ${560 - Math.floor(spare) + 14}px !important }` })
      await page.evaluate(() => localStorage.clear())
      await mount({ view: 'panel', transcript: [...talk(8), ended], report, summary })
      await expect.poll(reportTop).toBe(12)
      await page.waitForTimeout(200)
      expect(await reportTop()).toBe(12)
    })

    it('does so too when it ends while the conversation is open, but not over the author’s typing or reading', async () => {
      await openPanel(talk(8), { summary: handOverSummary() })
      expect(await fromBottom()).toBe(0)
      await set({ transcript: [...talk(8), ended], summary })
      await expect.poll(reportTop).toBe(12)

      // Typing: the end stays in view, as for any other message
      await page.evaluate(() => localStorage.clear())
      await openPanel(talk(8), { summary: handOverSummary() })
      await page.getByRole('textbox', { name: 'Message the Agent' }).fill('And then')
      await set({ transcript: [...talk(8), ended], summary })
      await region().locator('header').waitFor({ state: 'attached' })
      await expect.poll(fromBottom).toBe(0)

      // Reading further up: nothing moves, and the report still opens at its top the next time
      await page.evaluate(() => localStorage.clear())
      await openPanel(talk(8), { summary: handOverSummary() })
      await region().waitFor({ state: 'detached' })
      await readAt(40)
      await set({ transcript: [...talk(8), ended], summary })
      await region().locator('header').waitFor({ state: 'attached' })
      await afterLayout()
      expect(await list().evaluate(element => element.scrollTop)).toBe(40)
      expect(await seen()).toBeNull()
    })

    it('folds the timeline review to one line while the report is the newest entry, and nowhere else', async () => {
      const edits = [{ operationId: 'op', slotId: 'slot', nodeId: 'cut', sessionId: 'session-1', firstRevision: 1, lastRevision: 1, createdAt: 1, revert: { status: 'available', removesTimeline: false, laterRevisions: 0 } }]
      await openPanel([...talk(8), ended], { edits })
      const review = page.getByRole('region', { name: 'Timeline review' }), line = page.getByText('Timeline review · 1')
      expect((await line.boundingBox())!.height).toBeLessThan(40)
      expect(await review.isVisible()).toBe(false)
      expect((await calls()).filter(call => call[0] === 'frames')).toEqual([])
      await line.click()
      await review.getByText('Trailer cut').waitFor()
      // The author goes on: the strip is as it always was
      await set({ transcript: [...talk(8), ended, ...talk(1, 200)] })
      await expect.poll(() => line.count()).toBe(0)
      expect(await review.isVisible()).toBe(true)
      await openPanel(talk(8), { edits, summary: undefined })
      expect(await review.isVisible()).toBe(true)
      expect(await line.count()).toBe(0)
    })

    it('stays at the end when the author has written since', async () => {
      await openPanel([...talk(6), ended, ...talk(1, 200)])
      await region().locator('header').waitFor({ state: 'attached' })
      await expect.poll(fromBottom).toBe(0)
      expect(await seen()).toBeNull()
    })

    it('asks for the task only while it waits for one, and until the author sends it', async () => {
      await openPanel(talk(2), { summary: handOverSummary({ awaitingTask: true }) })
      const box = page.getByRole('textbox', { name: 'Message the Agent' })
      expect(await box.getAttribute('aria-placeholder')).toMatch(/Send the task/)
      await set({ summary: handOverSummary({ awaitingTask: false }) })
      await expect.poll(() => box.getAttribute('aria-placeholder')).not.toMatch(/Send the task/)
    })

    it('leaves an ordinary session as it was: at the end, following new messages, still while reading', async () => {
      await openPanel(talk(8), { summary: undefined })
      expect(await fromBottom()).toBe(0)
      await set({ transcript: talk(9) })
      await list().getByText(/^Message 8\./).waitFor({ state: 'attached' })
      await expect.poll(fromBottom).toBe(0)
      await readAt(30)
      await set({ transcript: talk(10) })
      await list().getByText(/^Message 9\./).waitFor({ state: 'attached' })
      await afterLayout()
      expect(await list().evaluate(element => element.scrollTop)).toBe(30)
      expect(await seen()).toBeNull()
      expect(await calls()).toEqual([])
    })
  })

  it('replaces only the ended hand-over notice and leaves every other notice as it was', async () => {
    await mount({ view: 'notice', withHost: true, payload: { code: 'hand_over_ended', handOverId: 'ho-1' }, report: handOverReport([note('Shot notes')]) })
    await page.getByRole('region', { name: 'Hand-over report' }).waitFor()
    expect(await page.locator('.vis-item.is-notice').count()).toBe(0)

    await mount({ view: 'notice', withHost: false, payload: { code: 'hand_over_ended', handOverId: 'ho-1' } })
    await expect.poll(async () => page.locator('.vis-item.is-notice').count()).toBe(1)
    expect(await page.getByRole('region', { name: 'Hand-over report' }).count()).toBe(0)

    await mount({ view: 'notice', withHost: true, payload: { code: 'agent_inactive' } })
    const ordinary = page.locator('.vis-item.is-notice')
    await ordinary.waitFor()
    expect(await ordinary.textContent()).toBeTruthy()
    expect(await page.getByRole('region', { name: 'Hand-over report' }).count()).toBe(0)
  })

  it('shows report failure and retries, and rereads when the session summary changes', async () => {
    await mount({ view: 'report', reportError: { data: { reason: 'handover.not_found' } } })
    await page.getByText(/The report could not be read/).waitFor()
    expect((await calls()).filter(call => call[0] === 'report')).toHaveLength(1)
    await set({ report: handOverReport(), reportError: null })
    await page.getByRole('button', { name: 'Retry' }).click()
    await page.getByRole('region', { name: 'Hand-over report' }).getByText('Task finished').waitFor()
    expect((await calls()).filter(call => call[0] === 'report')).toHaveLength(2)

    await set({ summary: handOverSummary({ refused: 3 }) })
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'report')).toHaveLength(3)
    await set({ summary: handOverSummary({ refused: 4 }) })
    await expect.poll(async () => (await calls()).filter(call => call[0] === 'report')).toHaveLength(4)
  })
})
