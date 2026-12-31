import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, NodeView } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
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
const LONG_TITLE = 'The letters that came with the fog, and those that never did'
const BODY = '# The letter\n\nFog lay on the river.\n\n# The crossing\n\nThe ferry left without him.'
const COPY = {
  'en-US': { fit: 'Fit canvas', open: 'Open writing page', page: 'Writing page', menu: 'Chapter actions: The letter', hint: 'Open an Agent session first', shots: 'Break into shots', extract: 'Extract characters and scenes', agent: 'Agent sessions' },
  'zh-CN': { fit: '适应画布', open: '打开写作页', page: '写作页', menu: '章节操作：The letter', hint: '请先打开一个 Agent 会话', shots: '拆成分镜', extract: '提取人物和场景', agent: 'Agent 会话' },
} as const
/** Autosave waits for a pause in the typing, which is longer than expect.poll's default */
const SAVED = { timeout: 10_000 }
type PageLocale = keyof typeof COPY

describe.skipIf(!ready)('The Agent sessions beside the writing page', () => {
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let admin: StudiodLink
  let browser: Browser
  const errors: string[] = []

  /** A project of its own per case, so no case depends on the sessions or the layout another one left */
  async function project(name: string, sessions: string[] = []) {
    const { spaceId } = daemon.spaces.create(name)
    await admin.call('events.subscribe', { spaceId })
    const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
    const { idMap } = await apply([
      { op: 'node.create', tempId: 'book', kind: 'text', title: LONG_TITLE, format: 'markdown', x: 100, y: 200, content: { text: BODY } },
      { op: 'node.create', tempId: 'note', kind: 'text', title: 'Tide table', x: 700, y: 200, content: { text: 'High water at six.' } },
    ])
    const sessionIds: string[] = []
    for (const title of sessions) sessionIds.push((await admin.call('session.create', { requestId: crypto.randomUUID(), title, agentKind: 'codex' })).sessionId)
    return { spaceId, book: idMap.book!, note: idMap.note!, sessionIds }
  }
  const main = async (nodeId: string) => ((await admin.call('canvas.get', {})).nodes as NodeView[]).find(node => node.nodeId === nodeId)!.slots.find(slot => slot.slotKey === 'main')!
  const text = async (nodeId: string) => { const { content } = await main(nodeId); return content.type === 'text' ? content.body : '' }
  const messages = async (sessionId: string) => JSON.stringify((await admin.call('session.getTranscript', { sessionId })).items)

  async function openPage(spaceId: string, { locale = 'en-US', width = 1440 }: { locale?: PageLocale; width?: number } = {}) {
    const context = await browser.newContext({ locale, viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    const url = new URL(host.url)
    url.searchParams.set('space', spaceId)
    await page.goto(url.href, { waitUntil: 'domcontentloaded' })
    await page.locator('.react-flow__node').first().waitFor()
    return page
  }
  async function openWriting(page: Page, locale: PageLocale = 'en-US') {
    await page.getByRole('button', { name: COPY[locale].fit, exact: true }).click()
    await page.getByRole('button', { name: COPY[locale].open, exact: true }).first().click()
    await input(page).waitFor()
  }
  const editor = (page: Page) => page.locator('.vis-writing-editor')
  const input = (page: Page) => page.locator('.vis-writing-editor .cm-content')
  const dock = (page: Page) => page.locator('.right-dock')
  const composer = (page: Page) => dock(page).getByRole('textbox', { name: 'Message the Agent', exact: true })
  const toggle = (page: Page, locale: PageLocale = 'en-US') => editor(page).getByRole('button', { name: COPY[locale].agent, exact: true })
  const action = (page: Page, name: string) => editor(page).locator('.vis-writing-chapter details[open]').getByRole('button', { name, exact: true })
  const chapterMenu = (page: Page, locale: PageLocale = 'en-US') => editor(page).getByLabel(COPY[locale].menu, { exact: true })
  const width = async (target: Locator) => Math.round((await target.boundingBox())!.width)
  const focused = (target: Locator) => target.evaluate(element => element.contains(document.activeElement))
  const textLeft = (target: Locator) => target.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); return range.getBoundingClientRect().left })

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-writing-agent-dock-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'writing-agent-dock-e2e', secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } },
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) } })
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 60_000)
  afterEach(async () => {
    for (const context of browser.contexts()) await context.close()
    expect(errors.splice(0)).toEqual([])
  })
  afterAll(async () => {
    await browser?.close(); admin?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  it.each(['en-US', 'zh-CN'] as const)('lines up the outline heading with the chapters and the hint with the actions: %s', async locale => {
    const { spaceId } = await project(`Alignment ${locale}`)
    const page = await openPage(spaceId, { locale })
    await openWriting(page, locale)
    await chapterMenu(page, locale).click()
    const hint = action(page, COPY[locale].hint)
    await hint.waitFor()
    expect(await action(page, COPY[locale].shots).isDisabled()).toBe(true)
    const outline = editor(page).locator('.vis-writing-outline')
    expect(await textLeft(outline.locator('h2'))).toBe(await textLeft(outline.locator('.vis-writing-chapter > button').first()))
    const items = [action(page, COPY[locale].shots), action(page, COPY[locale].extract), hint]
    const [first, ...rest] = await Promise.all(items.map(async item => ({ text: await textLeft(item), padding: await item.evaluate(element => { const style = getComputedStyle(element); return [style.paddingLeft, style.paddingRight, style.borderLeftWidth, style.borderRightWidth] }) })))
    for (const item of rest) expect(item).toEqual(first)
    // Hovering changes the fill, never the box
    await hint.hover()
    expect(await textLeft(hint)).toBe(first!.text)
  })

  it('opens the first session from the hint and enables the chapter actions without leaving the page', async () => {
    const { spaceId, book } = await project('Closed loop')
    const page = await openPage(spaceId)
    await openWriting(page)
    await toggle(page).click()
    await expect.poll(() => width(dock(page))).toBe(44)
    await chapterMenu(page).click()
    await action(page, COPY['en-US'].hint).click()
    await expect.poll(() => width(dock(page))).toBe(400)
    await expect.poll(() => focused(dock(page))).toBe(true)

    await dock(page).getByRole('button', { name: 'Start creating', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'New workspace', exact: true })
    await dialog.getByRole('button', { name: 'Create workspace', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await composer(page).waitFor()
    expect(await editor(page).isVisible()).toBe(true)

    await chapterMenu(page).click()
    await expect.poll(() => action(page, COPY['en-US'].shots).isEnabled()).toBe(true)
    expect(await editor(page).getByText(COPY['en-US'].hint, { exact: true }).count()).toBe(0)
    await action(page, COPY['en-US'].extract).click()
    const { sessions } = await admin.call('session.list') as { sessions: { sessionId: string }[] }
    expect(sessions).toHaveLength(1)
    await expect.poll(() => messages(sessions[0]!.sessionId), { timeout: 15_000 }).toContain('Writing task: extract')

    // Chat and write in turn: each keeps its own text
    await composer(page).fill('Is the fog too much?')
    await composer(page).press('Enter')
    await expect.poll(() => messages(sessions[0]!.sessionId), { timeout: 15_000 }).toContain('Is the fog too much?')
    await input(page).locator('.cm-line').last().click()
    await page.keyboard.press('End')
    await page.keyboard.type(' He waited.')
    await expect.poll(() => text(book), SAVED).toBe(`${BODY} He waited.`)
    expect(await editor(page).isVisible()).toBe(true)
  })

  it('opens the only session there is at once, and leaves the choice open when there are several', async () => {
    const one = await project('One session', ['Editor'])
    let page = await openPage(one.spaceId)
    await openWriting(page)
    await chapterMenu(page).click()
    await action(page, COPY['en-US'].hint).click()
    await expect.poll(() => composer(page).count()).toBe(1)
    await expect.poll(() => focused(composer(page))).toBe(true)

    const two = await project('Two sessions', ['Editor', 'Researcher'])
    page = await openPage(two.spaceId)
    await openWriting(page)
    await chapterMenu(page).click()
    await action(page, COPY['en-US'].hint).click()
    await expect.poll(() => focused(dock(page).getByRole('listitem').first())).toBe(true)
    expect(await composer(page).count()).toBe(0)
    await dock(page).getByRole('listitem', { name: /^Researcher,/ }).click()
    await composer(page).waitFor()
    await chapterMenu(page).click()
    await expect.poll(() => action(page, COPY['en-US'].shots).isEnabled()).toBe(true)
  })

  it('shares the dock with the canvas: its state, an unsent message and a resize', async () => {
    const { spaceId } = await project('Shared dock', ['Editor'])
    const page = await openPage(spaceId)
    await dock(page).getByRole('listitem', { name: /^Editor,/ }).click()
    await composer(page).fill('Not sent yet')
    await openWriting(page)
    expect(await composer(page).textContent()).toBe('Not sent yet')
    // Edge to edge: the page above the header, the dock beside it from top to bottom
    const boxes = async () => [(await editor(page).boundingBox())!, (await dock(page).boundingBox())!]
    await expect.poll(boxes).toEqual([{ x: 0, y: 0, width: 1040, height: 900 }, { x: 1040, y: 0, width: 400, height: 900 }])
    const divider = page.getByRole('separator', { name: 'Resize dock', exact: true })
    await divider.press('ArrowLeft')
    await expect.poll(() => width(editor(page))).toBe(1020)
    await toggle(page).click()
    await expect.poll(() => width(editor(page))).toBe(1396)
    expect(await toggle(page).getAttribute('aria-expanded')).toBe('false')
    await toggle(page).click()
    await expect.poll(() => width(editor(page))).toBe(1020)
    expect(await composer(page).textContent()).toBe('Not sent yet')
    // Another tab in front counts as closed, so one press always brings the sessions
    await dock(page).getByRole('tab', { name: 'Library', exact: true }).click()
    await expect.poll(() => toggle(page).getAttribute('aria-expanded')).toBe('false')
    await toggle(page).click()
    await composer(page).waitFor()
    await editor(page).getByRole('button', { name: 'Close writing page', exact: true }).click()
    await editor(page).waitFor({ state: 'detached' })
    expect(await composer(page).textContent()).toBe('Not sent yet')
    await expect.poll(() => width(dock(page))).toBe(420)
    expect(await page.locator('.app-header').evaluate(element => element.inert)).toBe(false)
  })

  it('keeps the keys of the manuscript, the message and the app apart', async () => {
    const { spaceId } = await project('Keys', ['Editor'])
    const page = await openPage(spaceId)
    await dock(page).getByRole('listitem', { name: /^Editor,/ }).click()
    await openWriting(page)
    await expect.poll(() => focused(input(page))).toBe(true)
    // The dock's shortcut works from the text and leaves the caret there
    await page.keyboard.press('ControlOrMeta+Backslash')
    await expect.poll(() => width(dock(page))).toBe(44)
    expect(await focused(input(page))).toBe(true)
    await page.keyboard.press('ControlOrMeta+Backslash')
    await expect.poll(() => width(dock(page))).toBe(400)
    expect(await focused(input(page))).toBe(true)

    // From the message: Escape and the app's shortcuts reach neither the page nor what it covers
    await composer(page).fill('Draft')
    await page.keyboard.press('Escape')
    await page.keyboard.press('ControlOrMeta+Shift+B')
    await page.keyboard.press('ControlOrMeta+Shift+O')
    // Nothing to wait for when nothing should happen: give a wrong reaction time to show
    await page.waitForTimeout(300)
    expect(await editor(page).isVisible()).toBe(true)
    expect(await page.getByRole('dialog', { name: 'Home', exact: true }).count()).toBe(0)
    expect(await page.locator('.vis-work-board').count()).toBe(0)

    // The palette opens from the message with the page's commands, and offers the dock but nothing that is covered
    await composer(page).focus()
    await page.keyboard.press('ControlOrMeta+k')
    const palette = page.getByRole('dialog', { name: 'Command palette', exact: true })
    await palette.waitFor()
    expect(await palette.getByRole('group').first().getAttribute('aria-label')).toBe('Writing')
    const names = await palette.getByRole('option').locator('span').allInnerTexts()
    expect(names).toEqual(expect.arrayContaining(['Agent sessions', 'Collapse dock']))
    expect(names).not.toContain('Switch to board')
    await page.keyboard.type('collapse dock')
    await page.keyboard.press('Enter')
    await expect.poll(() => width(dock(page))).toBe(44)

    // A dialog of the page outranks the dock
    await editor(page).getByRole('button', { name: 'Split into episodes', exact: true }).click()
    const split = page.getByRole('dialog', { name: 'Split into episodes', exact: true })
    await split.waitFor()
    await page.keyboard.press('ControlOrMeta+Backslash')
    await page.waitForTimeout(200)
    expect(await width(dock(page))).toBe(44)
    expect(await page.evaluate(() => !!document.elementFromPoint(innerWidth - 20, 60)?.closest('.vis-writing-import-backdrop'))).toBe(true)
    await split.getByRole('button', { name: 'Cancel', exact: true }).click()
    await split.waitFor({ state: 'detached' })

    // From the text, Escape still closes the page
    await input(page).focus()
    await page.keyboard.press('Escape')
    await editor(page).waitFor({ state: 'detached' })
  })

  it('saves the draft before a message leads to the canvas, and stays when the save conflicts', async () => {
    const { spaceId, book, note, sessionIds } = await project('Leaving', ['Editor'])
    await admin.call('session.sendMessage', { requestId: crypto.randomUUID(), sessionId: sessionIds[0]!, text: 'Check the tide', refs: [note, book].map(nodeId => ({ nodeId, versionPolicy: 'latest-at-execution' })) })
    const page = await openPage(spaceId)
    await dock(page).getByRole('listitem', { name: /^Editor,/ }).click()
    await openWriting(page)
    const locate = (label: string) => dock(page).getByRole('button', { name: `Locate node: ${label}` }).first()
    // The manuscript is already in front
    await locate(LONG_TITLE).click()
    await page.waitForTimeout(200)
    expect(await editor(page).isVisible()).toBe(true)

    const type = async (value: string) => { await input(page).locator('.cm-line').last().click(); await page.keyboard.press('End'); await page.keyboard.type(value) }
    await type(' Mine.')
    await expect.poll(() => text(book), SAVED).toContain('Mine.')
    const slot = await main(book)
    await type(' Draft.')
    await admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops: [{ op: 'slot.setText', slotId: slot.slotId, expectedRevision: slot.revision, body: `${BODY} Theirs.` }] })
    await editor(page).getByRole('button', { name: 'Load their version', exact: true }).waitFor()
    await locate('Tide table').click()
    await page.waitForTimeout(300)
    expect(await input(page).innerText()).toContain('Mine. Draft.')
    await editor(page).getByRole('button', { name: 'Overwrite with my draft', exact: true }).click()
    await expect.poll(() => text(book), SAVED).toContain('Mine. Draft.')

    await type(' Last words.')
    await locate('Tide table').click()
    await editor(page).waitFor({ state: 'detached' })
    expect(await text(book)).toContain('Last words.')
  })

  it.each(['en-US', 'zh-CN'] as const)('fits a long title and every button beside the open dock: %s', async locale => {
    const { spaceId } = await project(`Narrow ${locale}`, ['Editor'])
    const page = await openPage(spaceId, { locale, width: 1280 })
    await openWriting(page, locale)
    for (const size of [1280, 1040]) {
      await page.setViewportSize({ width: size, height: 900 })
      for (const open of [true, false]) {
        if ((await toggle(page, locale).getAttribute('aria-expanded') === 'true') !== open) await toggle(page, locale).click()
        await expect.poll(async () => await width(editor(page)) + await width(dock(page))).toBe(size)
        const layout = await editor(page).evaluate(element => {
          const header = element.querySelector('.vis-writing-header')!
          const bounds = header.getBoundingClientRect()
          return {
            page: document.documentElement.scrollWidth, overflow: header.scrollWidth - header.clientWidth, rows: new Set([...header.querySelectorAll(':scope > button')].map(button => Math.round(button.getBoundingClientRect().top))).size,
            outside: [...header.children].filter(child => { const box = child.getBoundingClientRect(); return box.left < bounds.left || box.right > bounds.right || box.bottom > bounds.bottom }).length,
            column: element.querySelector('.cm-line')!.getBoundingClientRect().width,
          }
        })
        expect(layout).toMatchObject({ page: size, overflow: 0, outside: 0, ...(size === 1280 ? { rows: 1 } : {}) })
        // About 28 Han characters a line at 1280 and 17 at the narrowest window that keeps the dock beside the text
        expect(layout.column).toBeGreaterThanOrEqual(size === 1280 ? 500 : 310)
      }
    }
  })
})
