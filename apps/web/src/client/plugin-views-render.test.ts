/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

type Setup = { canvas?: boolean; width?: number; locale?: 'en' | 'zh-CN'; tabs?: number; popover?: boolean; config?: Record<string, boolean>; broken?: boolean }
let browser: Browser
let page: Page
let js: string
let css: string
const errors: string[] = []
const usage = { source: 'app-server', inputTokens: 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 3100, totalTokens: 3110 }

// The real panel, chip and store on a stand-in connection. The dock clips its panes as in the app.
describe.skipIf(!existsSync(chromePath()))('measured speed in the session heading', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import { Profiler, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider, SlotErrorBoundary } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import { AgentsContext, SessionPanel } from '@vis/workbench-ui'
        import { usePluginChip, usePluginRuntime, useSlotFailures } from './plugin-views'

        const agents = [['codex', 'Codex'], ['claude', 'Claude'], ['deepseek', 'DeepSeek'], ['minimax', 'MiniMax Code'], ['codebuddy', 'CodeBuddy']].map(([kind, label]) => ({ kind, label, icon: [], capabilities: { compact: false } }))
        const listeners = { view: new Set(), event: new Set(), speed: new Set() }
        const listen = set => listener => { set.add(listener); return () => set.delete(listener) }
        const session = (sessionId, activeTurnId = null) => ({ sessionId, agentKind: sessionId, title: 'Harbor at dawn, act two of the storyboard', activeTurnId, approvalMode: 'ask', createdAt: 1, agentConfig: { model: null, effort: null, serviceTier: null } })
        let view = { status: 'open', ready: true, space: { spaceId: 'a' }, state: { sessions: new Map([['codex', session('codex')]]) } }
        const conn = { getView: () => view, subscribe: listen(listeners.view), onEvent: listen(listeners.event), onTurnSpeed: listen(listeners.speed) }
        const flush = (set, value) => flushSync(() => { for (const listener of set) listener(value) })
        let seq = 0
        window.turn = id => { view = { ...view, state: { sessions: new Map([['codex', session('codex', id)]]) } }; flush(listeners.view) }
        window.speed = (turnId, live, more = {}) => flush(listeners.speed, { sessionId: 'codex', turnId, live, ...more })
        window.end = (turnId, payload) => { flush(listeners.event, { seq: ++seq, type: 'turn.stateChanged', payload: { turnId, status: 'completed', ...payload } }); window.turn(null) }

        const switches = ['show-live', 'show-average'].map(key => ({ key, type: 'boolean', label: { en: key }, default: true }))
        const catalog = ({ canvas = false, popover = true, config = {}, broken = false }, revision) => ({
          revision, config: { 'vis.output-speed': config },
          plugins: [{ granted: true, manifest: { id: 'vis.output-speed', settings: switches, contributes: { views: [{ id: 'speed',
            // A name that is not text breaks the display while it renders
            name: { en: broken ? { not: 'text' } : 'Output speed' },
            surfaces: { 'canvas.hudChip': { live: 'speed.live', idle: 'speed.average' }, 'chat.statusChip': { live: 'speed.live', idle: 'speed.average' }, ...(popover ? { 'chat.popover': { rows: ['speed.average', 'latency.firstOutput', 'usage.outputTokens', 'time.active'] } } : {}) } }] } } }],
          placement: { theme: null, surfaces: { 'chat.statusChip': [{ plugin: 'vis.output-speed', view: 'speed' }], 'canvas.hudChip': canvas ? [{ plugin: 'vis.output-speed', view: 'speed' }] : [], 'sidebar.panel': [] } },
        })
        const nothing = async () => {}
        const props = { projects: [], projectsDir: '/', projectId: 'a', transcript: [], drafts: new Map(), messageStates: new Map(), generationJobs: new Map(), attachments: [], refs: [], skills: [], selectedSkills: [], mentionNodes: [], hasMore: false,
          resolveRef: () => ({ kind: 'missing', label: '' }), resolveViewedPaths: async paths => ({ results: paths.map(() => null) }), onSelect() {}, onLocate() {}, assetUrl: () => '', posterUrl: () => '', onAgentOptions: async () => [] }
        window.renders = 0
        window.escapes = 0
        window.addEventListener('keydown', event => { if (event.key === 'Escape') window.escapes++ })
        function Panel({ setup, chosen, suspended }) {
          const { tabs = 1, width = 320 } = setup
          const runtime = usePluginRuntime(conn, chosen)
          const monitor = usePluginChip(runtime, chosen, 'chat.statusChip', 'codex', suspended)
          const hud = usePluginChip(runtime, chosen, 'canvas.hudChip', 'codex', suspended)
          window.failures = useSlotFailures(runtime, 'vis.output-speed', chosen.revision)
          const item = { workItemId: 'work', spaceId: 'a', parentId: null, childIds: [], title: 'Harbor at dawn, act two of the storyboard', brief: '', status: 'in_progress', pinned: false, reviewBy: 'user', workDir: '/', createdBy: { kind: 'user' }, revision: 1, activationSeq: null, waitingSlotSince: null,
            pendingFeedback: false, reviewReportId: null, activity: 'idle', unreadCount: 0, unresolvedCount: 0, waitingOn: null, todayGenerations: 0, changeCount: 0, lastChangeSeq: null, statusChangedAt: 1, createdAt: 1, archivedAt: null,
            sessions: agents.slice(0, tabs).map(({ kind }) => ({ ...session(kind), archived: false, doing: null, lastActivityAt: null, silentSince: null })) }
          return <div style={{ width, height: 600, display: 'flex', overflow: 'clip' }}><Profiler id="panel" onRender={() => { window.renders++ }}>
            <SessionPanel {...props} sessions={[session('codex')]} openSessionId="codex" workTree={{ items: [item], onSession() {}, onSelect() {} }} monitor={monitor} />
          </Profiler>{hud}</div>
        }
        const root = createRoot(document.getElementById('root'))
        let revision = 0
        window.show = (setup, suspended = false) => {
          const chosen = window.kept && setup === 'same' ? window.kept : { setup, chosen: catalog(setup, ++revision) }
          window.kept = chosen
          flushSync(() => root.render(<LocaleProvider locale={chosen.setup.locale ?? 'en'} setLocale={() => {}}><AgentsContext.Provider value={agents}><Panel {...chosen} suspended={suspended} /></AgentsContext.Provider></LocaleProvider>))
        }
        // One slot that throws beside one that does not
        function Fragile({ fail, children }) { if (fail) throw new Error('broken display'); return children }
        window.slots = (fail, resetKey) => flushSync(() => root.render(<main>
          <SlotErrorBoundary resetKey={resetKey} onError={() => { window.told = (window.told ?? 0) + 1 }}><Fragile fail={fail}>First</Fragile></SlotErrorBoundary>
          <SlotErrorBoundary resetKey={resetKey}><p>Second</p></SlotErrorBoundary><p>Canvas</p></main>))
      ` }, bundle: true, write: false, outdir: '/tmp/vis-plugin-views-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 700, height: 640 } })
    page.setDefaultTimeout(3000)
    errors.length = 0
    page.on('pageerror', error => errors.push(error.message))
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  const show = async (setup: Setup) => {
    await page.evaluate(value => (window as any).show(value), setup)
    if (!setup.broken) expect(errors).toEqual([])
  }
  const turn = (id: string | null) => page.evaluate(value => (window as any).turn(value), id)
  const speed = (turnId: string, live: number | null, more = {}) => page.evaluate(([turnId, live, more]) => (window as any).speed(turnId, live, more), [turnId, live, more] as const)
  const end = (turnId: string, payload = {}) => page.evaluate(([turnId, payload]) => (window as any).end(turnId, payload), [turnId, payload] as const)
  const chip = () => page.locator('.vis-monitor-chip')
  const popover = () => page.getByRole('dialog', { name: 'Output speed', exact: true })
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const heading = () => page.evaluate(() => {
    const row = document.querySelectorAll('.vis-session-heading-row')[1]!
    const chip = document.querySelector('.vis-monitor-chip')
    const tabs = [...row.querySelectorAll('[role=tab]')].map(tab => Math.round(tab.getBoundingClientRect().top))
    return { height: row.getBoundingClientRect().height, lines: new Set(tabs).size, right: row.getBoundingClientRect().right, chip: chip && getComputedStyle(chip).visibility === 'visible' ? chip.getBoundingClientRect().toJSON() as DOMRect : null }
  })

  it('takes no room without a value, shows a live number without a box, and leaves again', async () => {
    await show({})
    const before = await heading()
    expect(await page.locator('.vis-heading-monitor').evaluate(element => getComputedStyle(element).display)).toBe('none')
    await turn('t1')
    await speed('t1', 42.4)
    expect(await chip().innerText()).toMatch(/≈ 42\s*tok\/s/)
    const shown = await heading()
    expect(shown.height).toBe(before.height)
    expect(Math.abs(shown.chip!.right - 6 - shown.right)).toBeLessThan(1)
    const style = await chip().evaluate(element => { const { backgroundColor, borderTopWidth, animationName, fontVariantNumeric } = getComputedStyle(element); return { backgroundColor, borderTopWidth, animationName, fontVariantNumeric } })
    expect(style).toEqual({ backgroundColor: 'rgba(0, 0, 0, 0)', borderTopWidth: '0px', animationName: 'none', fontVariantNumeric: 'tabular-nums' })
    // More digits, the same width
    const widths = new Set([shown.chip!.width])
    for (const live of [7.25, 88, 140]) { await speed('t1', live); widths.add((await heading()).chip!.width) }
    expect(widths.size).toBe(1)
    await speed('t1', null)
    expect(await chip().count()).toBe(0)
    expect(errors).toEqual([])
  })

  it.each(['en', 'zh-CN'] as const)('gives way before the Agent tabs wrap in the narrowest dock (%s)', async locale => {
    const seen: string[] = []
    for (const tabs of [1, 2, 3, 4, 5]) {
      await show({ locale, tabs })
      await turn(null)
      await settle()
      const without = await heading()
      await turn(`t${tabs}`)
      await speed(`t${tabs}`, 142)
      await settle()
      const { chip, ...withChip } = await heading()
      // Whatever the tabs do alone, they do beside the chip
      expect({ tabs, ...withChip }).toEqual({ tabs, height: without.height, lines: without.lines, right: without.right })
      if (without.lines > 1) expect(chip).toBeNull()
      seen.push(chip ? 'shown' : 'hidden')
      await end(`t${tabs}`)
    }
    // Both outcomes occur, so the check above is not about one of them only
    expect(seen[0]).toBe('shown')
    expect(seen.at(-1)).toBe('hidden')
    // A wider dock brings it back without a new value
    await show({ locale, tabs: 3, width: 560 })
    await turn('wide')
    await speed('wide', 142)
    await expect.poll(async () => !!(await heading()).chip).toBe(true)
    await page.evaluate(() => { document.querySelector<HTMLElement>('#root > div')!.style.width = '240px' })
    await expect.poll(async () => !!(await heading()).chip).toBe(false)
    await page.evaluate(() => { document.querySelector<HTMLElement>('#root > div')!.style.width = '560px' })
    await expect.poll(async () => !!(await heading()).chip).toBe(true)
  })

  it('redraws the chip alone: the conversation renders for no new number', async () => {
    await show({})
    await turn('t1')
    await speed('t1', 20)
    const before = await page.evaluate(() => { const panel = document.querySelector('.vis-conversation')!; (window as any).touched = 0; new MutationObserver(list => { (window as any).touched += list.length }).observe(panel, { childList: true, subtree: true, attributes: true, characterData: true }); return (window as any).panelRenders = (window as any).renders })
    for (let live = 21; live < 31; live++) await speed('t1', live)
    expect(await chip().innerText()).toContain('30')
    expect(await page.evaluate(() => (window as any).touched)).toBe(0)
    // The profiler counts commits below it. Each one is the chip's own; a render of the panel would touch the conversation
    expect(await page.evaluate(() => (window as any).renders) - before).toBeLessThanOrEqual(10)
  })

  it('opens the last turn in the top layer, closes on Escape and gives focus back', async () => {
    await show({})
    await turn('t1')
    await speed('t1', 30, { firstOutputMs: 840 })
    await end('t1', { usage, timing: { activeMs: 100_000 } })
    expect(await chip().innerText()).toMatch(/^31\s*tok\/s$/)
    await chip().focus()
    await page.keyboard.press('Enter')
    await popover().waitFor()
    expect(await popover().locator('dl > div').allInnerTexts()).toEqual(['Last turn average\n31 tok/s', 'First output\n840 ms', 'Last turn output\n3,100 tok', 'Last turn active time\n1 min 40 s'])
    // The panel clips at 320px. The popover is whole, inside the window and on top
    const box = (await popover().boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(8)
    expect(await popover().evaluate((element, { x, y, width, height }) => [[x + 4, y + 4], [x + width - 4, y + height - 4]].every(([left, top]) => element.contains(document.elementFromPoint(left!, top!))), box)).toBe(true)
    await expect.poll(() => chip().getAttribute('aria-expanded')).toBe('true')
    await page.keyboard.press('Escape')
    await popover().waitFor({ state: 'hidden' })
    await expect.poll(() => chip().evaluate(element => element === document.activeElement)).toBe(true)
    expect(await page.evaluate(() => (window as any).escapes)).toBe(0)
  })

  it('keeps Escape inside the monitor even before the opening toggle event runs', async () => {
    await show({})
    await turn('t1')
    await speed('t1', 30)
    const focusedOnOpen = await chip().evaluate((trigger: HTMLButtonElement) => {
      const dialog = document.getElementById(trigger.getAttribute('aria-controls')!)!
      // Hold back the queued open notification so a real key press cannot race the test runner.
      dialog.addEventListener('toggle', event => {
        if (event.newState === 'open') event.stopImmediatePropagation()
      }, { capture: true, once: true })
      trigger.focus()
      trigger.click()
      return dialog.matches(':popover-open') && dialog === document.activeElement
    })
    await page.keyboard.press('Escape')
    await popover().waitFor({ state: 'hidden' })
    expect(await page.evaluate(() => (window as any).escapes)).toBe(0)
    expect(focusedOnOpen).toBe(true)
    await expect.poll(() => chip().evaluate(element => element === document.activeElement)).toBe(true)
    // Once dismissed the next Escape belongs to the page again.
    await page.keyboard.press('Escape')
    expect(await page.evaluate(() => (window as any).escapes)).toBe(1)
  })

  it('keeps an open popover through a tool call, says why a figure is missing, and closes under an editor', async () => {
    await show({})
    await turn('t1')
    await speed('t1', 30)
    await chip().click()
    await speed('t1', null)
    await popover().getByText('Figures appear after the Agent finishes a turn.', { exact: true }).waitFor()
    await end('t1', { timing: { activeMs: 9000 } })
    await popover().getByText('No average: this Agent did not report token usage.', { exact: true }).waitFor()
    // Closing must release the empty chip even if the queued toggle has not reached React.
    await popover().evaluate((dialog: HTMLDivElement) => {
      dialog.addEventListener('toggle', event => {
        if (event.newState === 'closed') event.stopImmediatePropagation()
      }, { capture: true })
    })
    await page.evaluate(() => (window as any).show('same', true))
    await popover().waitFor({ state: 'hidden' })
    await chip().waitFor({ state: 'detached' })
  })

  it('follows the declared switches and is plain text without a declared popover', async () => {
    await show({ popover: false, config: { 'show-live': false } })
    await turn('t1')
    await speed('t1', 30)
    expect(await chip().count()).toBe(0)
    await end('t1', { usage, timing: { activeMs: 100_000 } })
    expect(await chip().innerText()).toContain('31')
    expect(await chip().evaluate(element => element.tagName)).toBe('SPAN')
    await show({ config: { 'show-average': false } })
    expect(await chip().count()).toBe(0)
  })

  it('keeps both chips empty throughout a second active turn when live speed is disabled', async () => {
    await show({ canvas: true, config: { 'show-live': false } })
    await turn('t1')
    await end('t1', { usage, timing: { activeMs: 100_000 } })
    expect(await chip().locator('.vis-monitor-amount').allTextContents()).toEqual(['31', '31'])
    await turn('t2')
    expect(await chip().count()).toBe(0)
    await speed('t2', 75)
    expect(await chip().count()).toBe(0)
    await end('t2', { usage, timing: { activeMs: 50_000 } })
    expect(await chip().locator('.vis-monitor-amount').allTextContents()).toEqual(['62', '62'])
  })

  it('labels SDK timing as elapsed time including startup', async () => {
    await show({})
    await turn('t1')
    await end('t1', { usage: { ...usage, source: 'sdk' }, timing: { activeMs: 100_000 } })
    await chip().click()
    await popover().getByText('Last turn SDK elapsed time (includes startup)', { exact: true }).waitFor()
    expect(await popover().getByText('Last turn active time', { exact: true }).count()).toBe(0)
  })

  it('loses only the broken display, tells the host once and tries again after a change', async () => {
    await page.evaluate(() => (window as any).slots(true, 1))
    expect(await page.locator('main').innerText()).toBe('Second\n\nCanvas')
    await page.evaluate(() => (window as any).slots(false, 1))
    expect(await page.locator('main').innerText()).toBe('Second\n\nCanvas')
    expect(await page.evaluate(() => (window as any).told)).toBe(1)
    await page.evaluate(() => (window as any).slots(false, 2))
    expect(await page.locator('main').innerText()).toContain('First')

    await turn('t1')
    await show({ broken: true })
    await speed('t1', 30)
    await page.getByRole('complementary', { name: 'Sessions' }).waitFor()
    expect(await page.locator('.vis-session-heading strong').innerText()).toContain('Harbor at dawn')
    expect(await chip().count()).toBe(0)
    await expect.poll(() => page.evaluate(() => (window as any).failures)).toEqual(['chat.statusChip'])
    await show({})
    await turn('t2')
    await speed('t2', 30)
    await chip().waitFor()
    expect(await page.evaluate(() => (window as any).failures)).toEqual([])
  })
})
