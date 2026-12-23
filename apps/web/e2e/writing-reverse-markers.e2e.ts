import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0059 W2-1: shots from other projects beside a work's paragraphs, an honest list of changed quotes, and the jump both ways.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shotDir = process.env.VIS_REVERSE_SHOT_DIR
const FIRST = 'The letter arrived without a name.'
const SECOND = 'He read it twice by the river.'
const THIRD = 'Nobody remembered writing it.'
const BODY = `Morning came slowly.\n\n${FIRST}\n\n${SECOND}\n\n${THIRD}`
let dir: string
let daemon: Studiod
let host: WebHost
let link: StudiodLink
let browser: Browser
let page: Page
let workId: string
let chapterId: string
let alpha: string
let beta: string
const errors: string[] = []
// Set to hold the reply to opening a space until released
let hold: { spaceId: string; release: Promise<void> } | null = null

const rid = () => crypto.randomUUID()
const manuscript = () => page.getByRole('textbox', { name: 'Manuscript', exact: true })
const storyboard = () => page.getByRole('dialog', { name: 'Script editor', exact: true })
const gutter = () => page.getByRole('region', { name: 'Linked passages', exact: true })
const marker = (name: string) => gutter().getByRole('button', { name, exact: true })
const alphaFirst = '1 linked shot: Go to Alpha · Alpha board · Shot 1'
const betaSecond = '1 linked shot: Go to Beta · Beta board · Shot 1'
const highlights = () => page.locator('.vis-writing-shot-passage').allTextContents()
const drift = () => page.getByRole('button', { name: /shot quotes? changed$/ })
const saved = () => page.locator('.vis-writing-save.is-saved').waitFor()
const switcher = () => page.getByRole('button', { name: 'Switch project', exact: true })
const shot = async (name: string) => { if (shotDir) await page.screenshot({ path: join(shotDir, name), type: 'jpeg', animations: 'disabled' }) }
const chapterSlot = async () => {
  await link.call('events.subscribe', { spaceId: workId })
  return (await link.call('canvas.get', { nodeIds: [chapterId] })).nodes[0]!.slots[0]!
}
const chapterText = async () => { const { content } = await chapterSlot(); return content.type === 'text' ? content.body : '' }

async function openFromShelf(shelf: 'Projects' | 'Works', name: string) {
  await switcher().click()
  const menu = page.getByRole('menu', { name: 'Project', exact: true })
  await menu.getByRole('tab', { name: shelf, exact: true }).click()
  await menu.getByRole('menuitem').filter({ has: page.getByText(name, { exact: true }) }).click()
}
async function openWork() {
  await openFromShelf('Works', 'Letters')
  await manuscript().waitFor()
  await marker(alphaFirst).waitFor()
}
/** Puts the caret before a passage of the open chapter. */
async function caretBefore(text: string) {
  await manuscript().locator('.cm-line').filter({ hasText: text }).evaluate(line => {
    const node = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode()!
    ;(line.closest('.cm-content') as HTMLElement).focus()
    window.getSelection()!.setBaseAndExtent(node, 0, node, 0)
    document.dispatchEvent(new Event('selectionchange'))
  })
}

async function seedProject(name: string, quotes: string[]) {
  const spaceId = daemon.spaces.create(name).spaceId
  await link.call('writing.attach', { projectSpaceId: spaceId, workId })
  const copy = await link.call('writing.pinChapter', { requestId: rid(), spaceId, workId, chapterId, revision: 1 })
  await link.call('events.subscribe', { spaceId })
  const created = await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 's', kind: 'script', title: `${name} board`, x: 700, y: 0 }] })
  const slot = (await link.call('canvas.get', { nodeIds: [created.idMap.s!] })).nodes[0]!.slots.find(item => item.slotKey === 'main')!
  await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'script.patch', slotId: slot.slotId, ops: [...quotes].reverse().map((quote, index) => (
    { kind: 'shot.insert' as const, tempId: `n${index}`, afterShotId: null, shot: { description: `${name} shows: ${quote}`, source: { nodeId: copy.nodeId, quote } } })) }] })
  return spaceId
}

describe.skipIf(!ready)('Reverse adaptation markers', () => {
  beforeAll(async () => {
    if (shotDir) mkdirSync(shotDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-reverse-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'reverse-markers-e2e', runtimes: {}, secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } } })
    link = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    const work = await link.call('writing.createWork', { requestId: rid(), name: 'Letters', source: { kind: 'file', fileName: 'letters.md', body: BODY } })
    workId = work.workId
    chapterId = work.chapterIds[0]!
    alpha = await seedProject('Alpha', [FIRST, THIRD])
    beta = await seedProject('Beta', [SECOND])
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(id => { if (!localStorage.getItem('vis.project')) localStorage.setItem('vis.project', id) }, workId)
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
      const server = route.connectToServer()
      route.onMessage(message => {
        const request = JSON.parse(String(message)) as { method?: string; params?: { spaceId?: string } }
        if (hold && request.method === 'events.subscribe' && request.params?.spaceId === hold.spaceId) void hold.release.then(() => server.send(message))
        else server.send(message)
      })
    })
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
  }, 60_000)
  afterAll(async () => {
    await browser?.close(); link?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  // The daemon opens every project at startup, so reading a closed one is covered in writing-adaptations.test.ts
  it('shows shots from two projects beside their paragraphs', async () => {
    await marker(alphaFirst).waitFor()
    await marker(betaSecond).waitFor()
    await expect.poll(highlights).toEqual([FIRST, SECOND, THIRD])
    expect(await drift().count()).toBe(0)
    // Each marker sits on its own paragraph
    for (const [name, text] of [[alphaFirst, FIRST], [betaSecond, SECOND]] as const) {
      const line = (await manuscript().locator('.cm-line').filter({ hasText: text }).boundingBox())!
      const mark = (await marker(name).boundingBox())!
      expect(Math.abs(mark.y + mark.height / 2 - line.y - line.height / 2)).toBeLessThan(line.height / 2)
    }
    await shot('1-linked-markers.jpg')
  })

  it('moves highlights with every keystroke and searches quotes only once typing pauses', async () => {
    await page.evaluate(quote => {
      const original = String.prototype.indexOf
      const probe = window as unknown as { searches: number; restore(): void }
      probe.searches = 0
      // The first search of a pass has no start position; the second looks for a repeat
      String.prototype.indexOf = function (this: string, text: string, from?: number) {
        if (text === quote && from === undefined) probe.searches++
        return original.call(this, text, from)
      }
      probe.restore = () => { String.prototype.indexOf = original }
    }, FIRST)
    const searches = () => page.evaluate(() => (window as unknown as { searches: number }).searches)
    await caretBefore('Morning')
    // One task: no timer can run between these edits
    const during = await page.evaluate(async () => {
      ;(window as unknown as { searches: number }).searches = 0
      for (let index = 0; index < 20; index++) {
        document.execCommand('insertText', false, 'x')
        // Enough microtasks for CodeMirror and React to finish with one edit before the next
        for (let tick = 0; tick < 20; tick++) await Promise.resolve()
      }
      return { searches: (window as unknown as { searches: number }).searches, marks: [...document.querySelectorAll('.vis-writing-shot-passage')].map(mark => mark.textContent) }
    })
    expect(during).toEqual({ searches: 0, marks: [FIRST, SECOND, THIRD] })
    await expect.poll(searches).toBe(1)
    await saved()
    expect(await searches()).toBe(1)
    await page.evaluate(() => (window as unknown as { restore(): void }).restore())
    expect(await chapterText()).toContain('x'.repeat(20))
  })

  it('marks an edited quote as changed, keeps its place, and links it again after undo', async () => {
    const footer = await page.locator('.vis-writing-footer').boundingBox()
    await caretBefore(FIRST)
    await page.keyboard.press('ArrowRight')
    await page.keyboard.insertText('ZZ')
    await drift().waitFor()
    expect(await drift().innerText()).toBe('1 shot quote changed')
    // The count must not move the text the author is typing in
    expect(await page.locator('.vis-writing-footer').boundingBox()).toEqual(footer)
    await expect.poll(highlights).toEqual([SECOND, THIRD])
    await marker(`1 linked shot · 1 shot quote changed: Go to Alpha · Alpha board · Shot 1`).waitFor()
    await drift().click()
    const list = page.getByRole('region', { name: 'Shots whose quote changed', exact: true })
    await list.getByRole('button', { name: 'Go to Alpha · Alpha board · Shot 1', exact: true }).waitFor()
    await list.getByText('Not found in the text · quoted from v1', { exact: true }).waitFor()
    await list.getByText(FIRST, { exact: true }).waitFor()
    await shot('2-changed-quote.jpg')
    await page.keyboard.press('Escape')
    await expect.poll(() => list.count()).toBe(0)
    await manuscript().focus()
    await page.keyboard.press('ControlOrMeta+z')
    await marker(alphaFirst).waitFor()
    await expect.poll(highlights).toEqual([FIRST, SECOND, THIRD])
    expect(await drift().count()).toBe(0)
  })

  it('goes from a marker to the shot row, saving the draft first, and back to the paragraph', async () => {
    await saved()
    await caretBefore('xxxx')
    await page.keyboard.insertText('Unsaved words. ')
    await marker(betaSecond).click()
    const row = storyboard().getByRole('row', { name: 'Shot 1', exact: true })
    await expect.poll(() => row.getAttribute('aria-selected')).toBe('true')
    await expect.poll(async () => (await switcher().innerText()).includes('Beta')).toBe(true)
    expect(await chapterText()).toContain('Unsaved words. ')
    await shot('3-shot-row.jpg')

    await storyboard().getByRole('button', { name: 'View source passage', exact: true }).click()
    const copy = page.getByRole('dialog', { name: 'Writing page', exact: true })
    await expect.poll(() => copy.locator('.vis-writing-source-highlight').allTextContents()).toEqual([SECOND])
    await copy.getByRole('button', { name: 'Edit in work', exact: true }).click()
    await expect.poll(async () => (await switcher().innerText()).includes('Letters')).toBe(true)
    await expect.poll(() => page.locator('.app-work-page .vis-writing-source-highlight').allTextContents()).toEqual([SECOND])
    await marker(betaSecond).waitFor()
    expect(await manuscript().innerText()).toContain('Unsaved words. ')
    await shot('4-back-at-passage.jpg')
  })

  it('stays in the work with the draft when a save conflicts', async () => {
    await saved()
    await caretBefore('Unsaved words')
    await page.keyboard.insertText('Mine. ')
    await saved()
    const slot = await chapterSlot()
    const body = await chapterText()
    await caretBefore('Mine')
    await page.keyboard.insertText('Draft. ')
    // Someone else's revision lands while the draft is open
    await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setText', slotId: slot.slotId, expectedRevision: slot.revision, body: `${body}\n\nTheirs.` }] })
    await page.getByRole('button', { name: 'Load their version', exact: true }).waitFor()
    await marker(betaSecond).click()
    // Nothing to wait for when nothing should happen: give a wrong navigation time to show
    await page.waitForTimeout(500)
    expect(await switcher().innerText()).toContain('Letters')
    expect(await storyboard().count()).toBe(0)
    expect(await manuscript().innerText()).toContain('Draft. Mine.')
    await page.getByRole('button', { name: 'Load their version', exact: true }).click()
    await expect.poll(async () => (await manuscript().innerText()).includes('Theirs.')).toBe(true)
    await expect.poll(highlights).toEqual([FIRST, SECOND, THIRD])
  })

  it('drops the target when the author opens another project before the first has loaded', async () => {
    let release = () => {}
    hold = { spaceId: beta, release: new Promise<void>(resolve => { release = resolve }) }
    await marker(betaSecond).click()
    await expect.poll(async () => (await switcher().innerText()).includes('Beta')).toBe(true)
    await openFromShelf('Projects', 'Alpha')
    hold = null
    release()
    await page.getByRole('button', { name: 'Expand storyboard', exact: true }).waitFor()
    expect(await switcher().innerText()).toContain('Alpha')
    expect(await storyboard().count()).toBe(0)
    // Opening the first project later must not replay the jump either
    await openFromShelf('Projects', 'Beta')
    await page.getByRole('button', { name: 'Expand storyboard', exact: true }).waitFor()
    await page.waitForTimeout(300)
    expect(await storyboard().count()).toBe(0)
  })

  it('stays in the project and says so when the shot is gone, and refreshes on window focus', async () => {
    await openWork()
    await link.call('events.subscribe', { spaceId: beta })
    const script = (await link.call('canvas.get', {})).nodes.find(node => node.kind === 'script')!
    await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId: script.nodeId }] })
    await marker(betaSecond).click()
    await page.getByText("This shot is no longer in the project's script.", { exact: true }).waitFor()
    expect(await switcher().innerText()).toContain('Beta')
    await openWork()
    await expect.poll(() => marker(betaSecond).count()).toBe(0)
    await link.call('events.subscribe', { spaceId: beta })
    await link.call('canvas.undo', { requestId: rid() })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await marker(betaSecond).waitFor()
    expect(errors).toEqual([])
  })
})
