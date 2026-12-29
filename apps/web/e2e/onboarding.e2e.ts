// RFC 0064 in the real page: the four steps on the starter sample, where the guide stands, and who never sees it.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ClientDeclaration, NodeView } from '@vis/protocol'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { appSchema, eq, openAppDb } from '../../../packages/storage/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { registerAgents } from '../../../services/studiod/src/agents'
import type { AgentRuntimeFactory, AgentRuntimes } from '../../../services/studiod/src/space-host'
import { claudeDescriptor } from '../../../packages/workbench/claude/src/descriptor'
import { codexDescriptor } from '../../../packages/workbench/codex/src/descriptor'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { telemetryServer, type TelemetryServer } from '../../../services/studiod/src/testing/telemetry-server'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const staticDir = join(root, 'apps/web/dist/client')
const ready = existsSync(chromePath()) && existsSync(join(staticDir, 'index.html'))
/** Set to keep the pictures of every step, taken from the real page */
const shotDir = process.env.VIS_ONBOARDING_SHOT_DIR
const COPY = {
  en: { guide: 'First-run guide', title: 'Sample: Rainy Neon Alley', step1: 'Explore the starter canvas', step2: 'Check services & Agent', step3: 'Place an asset on the canvas', step4: 'Create your first project here', next: 'Continue', skip: 'Skip', umbrella: 'Prop · Neon Umbrella', shot: 'Shot 01 · Establishing' },
  // english-exempt: the Chinese interface is part of what this file checks
  'zh-CN': { guide: '新手引导', title: '示例：雨夜霓虹巷', step1: '先逛逛示例画布', step2: '检查服务与 Agent 环境', step3: '把素材放到画布上', step4: '在这里新建你的第一个项目', next: '继续', skip: '跳过引导', umbrella: '道具 · 霓虹雨伞', shot: '镜 01 · 霓虹巷全景' },
} as const
type Lang = keyof typeof COPY

describe.skipIf(!ready)('RFC 0064 first-run guide', () => {
  let browser: Browser
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let page: Page
  let server: TelemetryServer | undefined
  const errors: string[] = []

  beforeAll(async () => { if (shotDir) mkdirSync(shotDir, { recursive: true }); browser = await chromium.launch({ executablePath: chromePath(), headless: true }) })
  afterAll(async () => { await browser?.close() })
  beforeEach(() => {
    errors.length = 0
    dir = mkdtempSync(join(tmpdir(), 'vis-onboarding-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    vi.stubEnv('DO_NOT_TRACK', '')
    vi.stubEnv('VIS_TELEMETRY_DISABLED', '')
  })
  afterEach(async () => {
    await page?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    await server?.close()
    server = undefined
    removeTempDir(dir)
    vi.unstubAllEnvs()
    expect(errors).toEqual([])
  })

  const agent = (found: boolean | undefined) => Object.assign((() => ({ async ensureReady() {}, async dispatchTurn() {}, async terminateTurn() {}, async interruptTurn() {} })) as AgentRuntimeFactory, found === undefined ? {} : { availability: () => ({ available: found }) })
  async function boot(options: { agent?: boolean; runtimes?: AgentRuntimes; telemetry?: boolean; projects?: string[] } = {}) {
    const client: ClientDeclaration = { surface: 'desktop_mac', appVersion: '0.2.0', telemetry: 'allowed' }
    if (options.telemetry) server = await telemetryServer()
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: '0.2.0', runtimes: options.runtimes ?? { codex: agent(options.agent) }, providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
      ...(server ? { telemetry: { endpoint: server.endpoint, buildChannel: 'release' as const, firstFlushMs: 60_000, slowWriteMs: Infinity } } : {}),
      secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(), proxySecretStore: createMemorySecretStore(), cloudSecretStore: createMemorySecretStore(),
    })
    for (const name of options.projects ?? []) daemon.spaces.create(name)
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir, client })
  }
  async function visit({ lang = 'en', width = 1440, height = 900 }: { lang?: Lang; width?: number; height?: number } = {}) {
    page = await browser.newPage({ locale: lang === 'en' ? 'en-US' : lang, viewport: { width, height }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(host.url)
  }
  const guide = (lang: Lang = 'en') => page.getByRole('region', { name: COPY[lang].guide, exact: true })
  const heading = (name: string) => page.getByRole('region', { name: /First-run guide|新手引导/ }).getByRole('heading', { name, exact: true })
  const button = (name: string | RegExp) => page.getByRole('button', { name, exact: true })
  const switcher = () => page.locator('.app-header .vis-project-switcher')
  const record = () => daemon.onboarding.get()
  const sampleNodes = async (): Promise<NodeView[]> => { const { sampleSpace } = await record(); return sampleSpace ? daemon.spaces.get(sampleSpace.spaceId)!.canvas.get({}).nodes : [] }
  async function pictures() {
    await expect.poll(() => page.locator('.react-flow__node img, .library-media-thumbnail img').evaluateAll(images => images.length >= 5 && images.every(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0))).toBe(true)
  }
  async function shoot(name: string) {
    if (!shotDir) return
    await pictures()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(shotDir, `${name}.png`), animations: 'disabled' })
  }
  /** The guide lies in the window, over none of the controls, and nothing lies over it. */
  async function standsClear(lang: Lang = 'en') {
    await expect.poll(() => guide(lang).evaluate(element => {
      const box = element.getBoundingClientRect()
      // The dock's content is one pixel wider than what its border leaves
      const inside = box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight
      const covered = ['.vis-canvas-history', '.vis-canvas-toolbar', '.vis-canvas-navigation', '.app-header .vis-project-switcher'].filter(selector => {
        const other = document.querySelector(selector)?.getBoundingClientRect()
        return other && other.width && !element.closest('.right-dock') && other.left < box.right && other.right > box.left && other.top < box.bottom && other.bottom > box.top
      })
      const reachable = [...element.querySelectorAll('button')].every(item => { const r = item.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!top && item.contains(top) })
      return { inside, covered, reachable }
    })).toEqual({ inside: true, covered: [], reachable: true })
  }

  it.each(['en', 'zh-CN'] as const)('leads from the sample to a first project in four steps: %s', async lang => {
    const c = COPY[lang]
    const name = lang === 'en' ? 'en' : 'zh'
    await boot({ agent: false })
    await visit({ lang })
    await heading(c.step1).waitFor()
    // Named as the sample, without the views and lists of a project, and the browser remembers nothing of it
    await expect.poll(() => switcher().innerText()).toContain(c.title)
    expect(await page.locator('.app-view-switch').count()).toBe(0)
    await page.locator('.library-media-card').nth(2).waitFor()
    await standsClear(lang)
    await shoot(`after-step1-${name}-1440`)
    const { sampleSpaceId } = (await record()).state
    expect(await page.evaluate(() => [localStorage.getItem('vis.project'), new URL(location.href).searchParams.get('space'), localStorage.getItem('vis.home.visits')])).toEqual([null, null, null])
    expect(daemon.spaces.list()).toEqual([])

    await button(c.next).click()
    await heading(c.step2).waitFor()
    const rows = guide(lang).locator('.onboarding-readiness li')
    expect(await rows.evaluateAll(items => items.map(item => item.className))).toEqual(['is-missing', 'is-missing'])
    if (lang === 'en') {
      await button('Install help').click()
      await button('Install help').click()
      // No service yet: straight to choosing one. Closing it comes back to the same step
      await button('Add service').click()
      await page.locator('.provider-settings-chooser button').first().waitFor()
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await page.locator('dialog.provider-settings').waitFor({ state: 'detached' })
      await heading(c.step2).waitFor()
    }
    await standsClear(lang)
    if (lang === 'zh-CN') await shoot('after-step2-1440')
    await guide(lang).locator('.onboarding-actions button').click()

    await heading(c.step3).waitFor()
    expect((await record()).state).toMatchObject({ step: 3, completedSteps: [1, 2], skippedSetup: true })
    const before = await sampleNodes()
    const card = page.locator('.library-media-card').filter({ has: page.getByRole('button', { name: c.umbrella, exact: true }) })
    if (lang === 'en') await card.locator('.library-media-place').click()
    else {
      // Dropped, it lies where it was let go
      const pane = (await page.locator('.react-flow__pane').boundingBox())!
      await card.locator('.library-media-open').dragTo(page.locator('.react-flow__pane'), { targetPosition: { x: pane.width * .7, y: 110 } })
    }
    await guide(lang).locator('.onboarding-note.is-done').waitFor()
    const after = await sampleNodes()
    expect(after).toHaveLength(before.length + 1)
    // What was there is as it was: texts, connections and places
    for (const node of before) expect(after.find(other => other.nodeId === node.nodeId)).toEqual(node)
    await expect.poll(async () => (await record()).state.completedSteps).toEqual([1, 2, 3])
    await standsClear(lang)
    if (lang === 'en') { await expect.poll(() => page.locator('.react-flow__node img').count()).toBe(3); await shoot('after-step3-placed-1440') }
    await button(c.next).click()

    await heading(c.step4).waitFor()
    await standsClear(lang)
    if (lang === 'zh-CN') await shoot('after-step4-1440')
    // An open menu is what the author looks at; the guide steps aside and comes back
    await switcher().click()
    await expect.poll(() => guide(lang).count()).toBe(0)
    await page.keyboard.press('Escape')
    await heading(c.step4).waitFor()
    await guide(lang).locator('.onboarding-actions .is-primary').click()
    const dialog = page.locator('dialog.vis-workspace-dialog')
    await dialog.locator('[data-initial-focus]').fill('Harbour at dawn')
    await dialog.locator('.vis-skip-first-workspace').click()
    await dialog.locator('button[type=submit]').click()
    await expect.poll(() => switcher().innerText()).toContain('Harbour at dawn')
    expect(await guide(lang).count()).toBe(0)
    expect((await record()).state).toMatchObject({ status: 'completed', sampleSpaceId })
    // The sample and what was placed on it are still there, behind the switcher
    await switcher().click()
    expect(await page.locator('.vis-project-menu .vis-project-menu-choice').count()).toBe(1)
    await page.locator('.vis-project-menu .vis-project-sample').click()
    await heading(c.step1).waitFor()
    await expect.poll(() => page.locator('.react-flow__node').count()).toBe(after.length)
    // A replay is this window's own: the record does not move, and a reload is back in the project
    await button(c.next).click()
    await heading(c.step2).waitFor()
    expect((await record()).state).toMatchObject({ status: 'completed', step: 4 })
    await page.reload()
    await expect.poll(() => switcher().innerText()).toContain('Harbour at dawn')
    expect(await guide(lang).count()).toBe(0)
  }, 60_000)

  it('waits for the question about usage data, while the sample is already open behind it', async () => {
    await boot({ telemetry: true, agent: true })
    await visit()
    const prompt = page.getByRole('dialog', { name: 'Send usage data to help improve new versions?', exact: true })
    await prompt.waitFor()
    await page.locator('.react-flow__node').first().waitFor()
    await expect.poll(() => switcher().innerText()).toContain(COPY.en.title)
    // Hidden content behind a modal is not in the accessibility tree, so the element itself is asked for
    expect(await page.locator('.onboarding-card').count()).toBe(0)
    await page.keyboard.press('Escape')
    await heading(COPY.en.step1).waitFor()
    // Closed without an answer: nothing is collected, and the guide sent nothing either
    expect(existsSync(join(dir, 'telemetry.db'))).toBe(false)
    expect(server!.requests).toEqual([])
  })

  it('shows an Agent without a check as unverified and never moves on because of it', async () => {
    await boot()
    await visit()
    await button(COPY.en.next).click()
    const row = guide().locator('.onboarding-readiness li').nth(1)
    await expect.poll(() => row.innerText()).toContain('Unverified (checked on first run)')
    expect(await row.getAttribute('class')).toBe('is-unknown')
    await row.getByRole('button', { name: 'Recheck', exact: true }).click()
    await page.waitForTimeout(500)
    await heading(COPY.en.step2).waitFor()
    expect((await record()).state.step).toBe(2)
  })

  it.each([['unknown', true], ['missing', false]] as const)('says how to install an Agent when readiness is %s', async (state, withUnchecked) => {
    // As the shipped daemon registers them: one that is looked for and one that has no check of its own
    const none = agent(false)
    await boot({ runtimes: registerAgents([
      { descriptor: codexDescriptor, runtime: none, availability: () => ({ available: false, reason: 'executable_missing' }) },
      ...(withUnchecked ? [{ descriptor: claudeDescriptor, runtime: none }] : []),
    ]) })
    await visit()
    await button(COPY.en.next).click()
    const row = guide().locator('.onboarding-readiness li').nth(1)
    await expect.poll(() => row.getAttribute('class')).toBe(`is-${state}`)
    await row.getByRole('button', { name: 'Recheck', exact: true }).waitFor()
    const help = guide().locator('.onboarding-help')
    expect(await help.isVisible()).toBe(false)
    await row.getByRole('button', { name: 'Install help', exact: true }).click()
    await help.getByText('npm install -g @openai/codex', { exact: true }).waitFor()
    expect(await help.getByText('npm install -g @anthropic-ai/claude-code', { exact: true }).count()).toBe(withUnchecked ? 1 : 0)
    expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
    await standsClear()
    if (withUnchecked) await shoot('step2-unknown-help-1440')
    await row.getByRole('button', { name: 'Install help', exact: true }).click()
    expect(await help.isVisible()).toBe(false)
  })

  it.each([['hears of it', true], ['has not heard of it', false]] as const)('an old question never removes a sample that replaced the one it was about: this window %s', async (_name, hears) => {
    await boot({ agent: true })
    await daemon.onboarding.openSample({ locale: 'en' })
    const first = (await record()).state.sampleSpaceId!
    daemon.spaces.create('Harbour')
    const inProject = (window: Page) => expect.poll(() => window.locator('.app-header .vis-project-switcher').innerText()).toContain('Harbour')
    const choose = async (window: Page, name: string) => { await window.locator('.app-header .vis-project-switcher').click(); await window.getByRole('menuitem', { name, exact: true }).click() }
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    if (!hears) await page.routeWebSocket(/\/ws/, socket => {
      const server = socket.connectToServer()
      server.onMessage(message => { if (!String(message).includes('events.onboardingChanged')) socket.send(message) })
    })
    await page.goto(host.url)
    await inProject(page)
    const other = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    other.setDefaultTimeout(10_000)
    try {
      await other.goto(host.url)
      await inProject(other)
      await choose(other, 'Open starter sample & guide')
      await other.getByRole('region', { name: COPY.en.guide, exact: true }).waitFor()
      // This window asks, hears that the other one shows the sample, and agrees to nothing yet
      await choose(page, 'Leave & remove sample')
      const dialog = page.getByRole('dialog', { name: 'Remove the starter sample?', exact: true })
      await dialog.getByRole('button', { name: 'Remove sample', exact: true }).click()
      await dialog.getByRole('button', { name: 'Close everywhere and remove', exact: true }).waitFor()
      // Meanwhile the other one removes it itself, makes a new one and leaves that
      await choose(other, 'Leave & remove sample')
      await other.getByRole('dialog').getByRole('button', { name: 'Remove sample', exact: true }).click()
      await inProject(other)
      await choose(other, 'Open starter sample & guide')
      await other.locator('.react-flow__node').nth(3).waitFor()
      const second = (await record()).state.sampleSpaceId!
      expect(second).not.toBe(first)
      await choose(other, 'Harbour')
      await inProject(other)
      if (!hears) await dialog.getByRole('button', { name: 'Close everywhere and remove', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      await page.getByText('The sample changed in another window, so nothing was removed.', { exact: false }).waitFor()
      expect((await record()).state.sampleSpaceId).toBe(second)
      expect(await sampleNodes()).toHaveLength(4)
      // Asked again, it is about the new one, and nothing agreed before counts
      await choose(page, 'Leave & remove sample')
      await dialog.getByRole('button', { name: 'Remove sample', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      await expect.poll(async () => (await record()).state.sampleSpaceId).toBeNull()
    } finally { await other.close() }
  }, 60_000)

  it('refuses live work in the sample and says where it runs', async () => {
    await boot({ agent: true })
    await visit()
    await heading(COPY.en.step1).waitFor()
    await page.getByRole('tab', { name: 'Sessions', exact: true }).click()
    const demo = page.getByRole('region', { name: 'Demo session', exact: true })
    await demo.waitFor()
    expect(await demo.getByRole('textbox').count()).toBe(0)
    await demo.getByText('Starter canvas is local-only', { exact: false }).waitFor()
    // The daemon refuses by itself, whatever a page would send
    const { sampleSpaceId } = (await record()).state
    const link = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    try {
      await link.call('events.subscribe', { spaceId: sampleSpaceId! })
      await expect(link.call('generation.submit', { requestId: 'live', kind: 'image', prompt: 'Rain' })).rejects.toMatchObject({ code: 'forbidden', data: { reason: 'sample.local_only' } })
      await expect(link.call('work.create', { requestId: 'agent', title: 'Paint', chat: { agentKind: 'codex' } })).rejects.toMatchObject({ data: { reason: 'sample.local_only' } })
    } finally { link.close() }
    expect(await sampleNodes()).toHaveLength(4)
  })

  it.each([['wide', 1440, 900], ['docked', 1200, 800], ['floating', 960, 720], ['narrow', 680, 720], ['phone', 400, 720]] as const)('finds room at every step: %s', async (_name, width, height) => {
    await boot({ agent: false })
    await visit({ width, height })
    const inDock = width <= 680
    await expect.poll(() => page.locator(inDock ? '.onboarding-banner' : '.onboarding-card').count()).toBe(1)
    expect(await page.locator('.onboarding-card, .onboarding-banner, .onboarding-pill').count()).toBe(1)
    await standsClear()
    if (inDock) {
      // With the dock closed one button is left, clear of the controls that stack at the left edge
      await button('Collapse dock').click()
      if (width === 400) {
        const pill = button('Guide 1/4 · Open')
        await pill.waitFor()
        const overlaps = await pill.evaluate(element => { const a = element.getBoundingClientRect(); return ['.vis-canvas-history', '.vis-canvas-toolbar', '.vis-canvas-navigation'].filter(selector => { const b = document.querySelector(selector)?.getBoundingClientRect(); return b && b.width && b.left < a.right && b.right > a.left && b.top < a.bottom && b.bottom > a.top }) })
        expect(overlaps).toEqual([])
        await pill.click()
        await page.locator('.onboarding-banner').waitFor()
      } else await page.locator('.onboarding-card').waitFor()
    }
    await button(COPY.en.next).click()
    await heading(COPY.en.step2).waitFor()
    await standsClear()
    await button('Continue without configuring').click()
    await heading(COPY.en.step3).waitFor()
    await standsClear()
    await button('Place it for me').click()
    await button(COPY.en.next).click()
    await heading(COPY.en.step4).waitFor()
    // The last step points at the switcher, so a dock that leaves the canvas no room has closed for it
    await page.locator('.onboarding-coach').waitFor()
    expect(await page.locator('.right-dock').evaluate(element => element.classList.contains('is-collapsed'))).toBe(inDock)
    await standsClear()
    if (width === 960) await shoot('after-step4-960')
  }, 60_000)

  it('skips in one click, keeps the sample open, and removes it only when asked', async () => {
    await boot({ agent: false })
    await visit()
    await heading(COPY.en.step1).waitFor()
    await button(COPY.en.skip).click()
    await expect.poll(() => guide().count()).toBe(0)
    await expect.poll(() => switcher().innerText()).toContain(COPY.en.title)
    expect((await record()).state.status).toBe('dismissed')
    // The next start has no project to open, and says so instead of starting the guide again
    expect(await sampleNodes()).toHaveLength(4)
    const { sampleSpaceId } = (await record()).state
    await page.reload()
    await page.getByText('No projects yet. Create a project to get started').first().waitFor()
    expect(await guide().count()).toBe(0)
    await switcher().click()
    await page.getByRole('menuitem', { name: 'Open starter sample & guide', exact: true }).click()
    await heading(COPY.en.step1).waitFor()
    await switcher().click()
    await page.getByRole('menuitem', { name: 'Leave & remove sample', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Remove the starter sample?', exact: true })
    expect(await dialog.getByRole('button', { name: 'Cancel', exact: true }).evaluate(element => element === document.activeElement)).toBe(true)
    await dialog.getByRole('button', { name: 'Remove sample', exact: true }).click()
    await page.getByText('No projects yet. Create a project to get started').first().waitFor()
    expect((await record()).state).toMatchObject({ status: 'dismissed', sampleSpaceId: null })
    expect(existsSync(join(dir, 'sample', sampleSpaceId!))).toBe(false)
  })

  it('never interrupts an author who already uses the app', async () => {
    // The first daemon stands for the earlier release: a project, later deleted, is all it leaves
    await boot({ projects: ['Old film'] })
    const [old] = daemon.spaces.list()
    await daemon.spaces.delete({ requestId: 'gone', spaceId: old!.spaceId })
    await host.close(); await daemon.stop('user_quit')
    const db = openAppDb(join(dir, 'app.db'))
    db.delete(appSchema.settings).where(eq(appSchema.settings.key, 'ui.onboarding.v1')).run()
    db.$client.close()
    await boot()
    expect((await record()).state).toMatchObject({ status: 'completed', reason: 'existing_user' })
    // What the packaged daemon does next for a profile without projects
    expect(daemon.onboarding.startsWithSample()).toBe(false)
    daemon.spaces.create('Untitled')
    await visit()
    await page.locator('.vis-empty-shortcuts').waitFor()
    await page.locator('.app-view-switch').waitFor()
    expect(await page.locator('.onboarding-card, .onboarding-coach, .onboarding-banner, .onboarding-pill').count()).toBe(0)
    expect(existsSync(join(dir, 'sample'))).toBe(false)
    if (shotDir) await page.screenshot({ path: join(shotDir, 'before-empty.png'), animations: 'disabled' })
  })
})
