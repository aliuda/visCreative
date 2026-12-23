import { mkdirSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type CDPSession, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp, NodeView } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0059 Phase 0: find and replace, formatting shortcuts and composition guards in the manuscript editor.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = '/tmp/vis-0059'
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let cdp: CDPSession
let manuscriptId: string
let cardId: string
const errors: string[] = []
// The searched words live only in the last chapter, far below the rendered viewport.
const opening = '# 第一章 雾中的来信\n\n' + '清晨的雾沿着河岸缓缓升起。林舟推开旧书店的木门，发现柜台上放着一封没有署名的信。\n\n'.repeat(400)
const ending = '# 第二章 灯塔\n\nThe lamp was lit. A lamp, then a Lamp, and lamplight on the water. One more lamp.\n'
const body = opening + ending
const card = '短卡片：午后的光'
const nodes = async (): Promise<NodeView[]> => (await admin.call('canvas.get', {})).nodes
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })
const slot = async (id = manuscriptId) => (await nodes()).find(node => node.nodeId === id)!.slots.find(slot => slot.slotKey === 'main')!
const text = async (id = manuscriptId) => { const content = (await slot(id)).content; return content.type === 'text' ? content.body : '' }
const editor = () => page.getByRole('dialog', { name: 'Writing page', exact: true })
const input = () => editor().getByRole('textbox', { name: 'Manuscript', exact: true })
const find = () => editor().getByRole('search', { name: 'Find and replace', exact: true })
const findField = () => find().getByRole('textbox', { name: 'Find', exact: true })
const status = () => find().locator('#vis-writing-find-status')
// Option+letter types a character on macOS, so the panel's options use Cmd+Option there
const option = process.platform === 'darwin' ? 'Meta+Alt' : 'Alt'
async function open() {
  await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
  await page.locator('.react-flow__node').filter({ hasText: '灯塔守望者' }).getByRole('button', { name: 'Open writing page', exact: true }).click()
  await input().waitFor()
}
// Closing flushes the draft, so the server body is final once the dialog is gone.
async function close() {
  await editor().getByRole('button', { name: 'Close writing page', exact: true }).click()
  await editor().waitFor({ state: 'detached' })
}
/** Chromium's own IME path: composition events and isComposing come from the browser, not from synthetic events. */
const compose = (value: string) => cdp.send('Input.imeSetComposition', { text: value, selectionStart: value.length, selectionEnd: value.length })
const commit = (value: string) => cdp.send('Input.insertText', { text: value })
const keyDuringComposition = async (key: 'Escape' | 'Enter', modifiers = 0) => {
  const code = key === 'Escape' ? 27 : 13
  // No nativeVirtualKeyCode: it is a platform code (27 is the minus key on macOS), and Chrome on macOS repeats the key
  for (const type of ['rawKeyDown', 'keyUp'] as const) await cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code, modifiers })
}

describe.skipIf(!ready)('Manuscript find, formatting and composition', () => {
  beforeAll(async () => {
    mkdirSync(shots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-writing-input-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'writing-input-e2e', runtimes: {}, secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } } })
    const spaceId = daemon.spaces.create('Manuscript input').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const created = await apply([
      { op: 'node.create', tempId: 'manuscript', kind: 'text', title: '灯塔守望者', format: 'markdown', content: { text: body } },
      { op: 'node.create', tempId: 'card', kind: 'text', content: { text: card }, x: 900, y: 0 },
    ])
    manuscriptId = created.idMap.manuscript!
    cardId = created.idMap.card!
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    cdp = await page.context().newCDPSession(page)
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Open writing page', exact: true }).first().waitFor()
  })
  afterAll(async () => {
    await browser?.close(); admin?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  it('finds text outside the rendered viewport with case, whole-word and regular-expression options', async () => {
    await open()
    expect(await input().innerText()).not.toContain('lamp')
    await page.keyboard.press('ControlOrMeta+F')
    await expect.poll(() => findField().evaluate(element => element === document.activeElement)).toBe(true)
    await page.keyboard.type('lamp')
    await expect.poll(() => status().innerText()).toBe('1 of 5')
    // The first match is scrolled into view and selected, though it was never rendered before.
    await editor().locator('.cm-searchMatch-selected').waitFor()
    await page.keyboard.press('Enter')
    await expect.poll(() => status().innerText()).toBe('2 of 5')
    await page.keyboard.press('Shift+Enter')
    await expect.poll(() => status().innerText()).toBe('1 of 5')
    await find().getByRole('button', { name: 'Match case', exact: true }).click()
    await expect.poll(() => status().innerText()).toBe('1 of 4')
    await page.keyboard.press(`${option}+W`)
    await expect.poll(() => status().innerText()).toBe('1 of 3')
    expect(await find().getByRole('button', { name: 'Whole word', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await page.keyboard.press(`${option}+R`)
    await findField().fill('(')
    await expect.poll(() => status().innerText()).toBe('Invalid regular expression')
    expect(await findField().getAttribute('aria-invalid')).toBe('true')
    await findField().fill('Lamp|lamplight')
    await expect.poll(() => status().innerText()).toBe('1 of 2')
    await page.screenshot({ path: join(shots, 'find-en.png'), animations: 'disabled' })
    await page.keyboard.press(`${option}+R`)
    await findField().fill('nothing like this')
    await expect.poll(() => status().innerText()).toBe('No results')
    expect(await find().getByRole('button', { name: 'Next match', exact: true }).isDisabled()).toBe(true)
    // Escape in the panel closes the panel and returns to the manuscript; the writing page stays open.
    await page.keyboard.press('Escape')
    await find().waitFor({ state: 'detached' })
    expect(await editor().count()).toBe(1)
    await expect.poll(() => input().evaluate(element => element === document.activeElement)).toBe(true)
    await close()
    expect(await text()).toBe(body)
    expect(errors).toEqual([])
  })

  it('saves replace all as its own revision and undoes it in one step, separate from typing just before', async () => {
    await open()
    const before = (await slot()).revision
    await input().click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.press('End')
    // Typed inside the autosave delay: it must still land in the revision before the replacement.
    await page.keyboard.insertText('（修订）')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H')
    const replace = find().getByRole('textbox', { name: 'Replace with', exact: true })
    await findField().fill('lamp')
    await find().getByRole('button', { name: 'Match case', exact: true }).click()
    await find().getByRole('button', { name: 'Whole word', exact: true }).click()
    await replace.fill('灯')
    await page.screenshot({ path: join(shots, 'replace-en.png'), animations: 'disabled' })
    await find().getByRole('button', { name: 'Replace all', exact: true }).click()
    await expect.poll(() => status().innerText()).toBe('Replaced 3 matches')
    const typed = body.replace('雾中的来信', '雾中的来信（修订）')
    const replaced = typed.replace('The lamp was', 'The 灯 was').replace('A lamp,', 'A 灯,').replace('One more lamp.', 'One more 灯.')
    await expect.poll(async () => (await slot()).revision).toBe(before + 2)
    const history = await admin.call('slot.history', { slotId: (await slot()).slotId, limit: 3 })
    const bodyAt = (revision: number) => { const content = history.versions.find(version => version.revision === revision)?.content; return content?.type === 'text' ? content.body : null }
    expect(bodyAt(before + 1)).toBe(typed)
    expect(bodyAt(before + 2)).toBe(replaced)
    await page.keyboard.press('Escape')
    await find().waitFor({ state: 'detached' })
    await page.keyboard.press('ControlOrMeta+Z')
    await close()
    expect(await text()).toBe(typed)
    expect(errors).toEqual([])
  })

  it('blocks replacing while a save conflict is unresolved', async () => {
    await open()
    await input().click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.insertText('未保存的草稿')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H')
    await findField().fill('lamp')
    await find().getByRole('textbox', { name: 'Replace with', exact: true }).fill('灯')
    const replaceAll = find().getByRole('button', { name: 'Replace all', exact: true })
    await expect.poll(() => replaceAll.isEnabled()).toBe(true)
    const current = await slot()
    const theirs = (await text()) + '另一位作者的修改'
    await apply([{ op: 'slot.setText', slotId: current.slotId, body: theirs, expectedRevision: current.revision }])
    await editor().getByRole('button', { name: 'Load their version', exact: true }).waitFor()
    expect(await replaceAll.isDisabled()).toBe(true)
    expect(await find().getByRole('button', { name: 'Replace', exact: true }).isDisabled()).toBe(true)
    expect(await find().getByRole('textbox', { name: 'Replace with', exact: true }).getAttribute('readonly')).not.toBeNull()
    // Loading their version starts a fresh editor state, so the panel closes with the discarded draft's undo history.
    await editor().getByRole('button', { name: 'Load their version', exact: true }).click()
    await find().waitFor({ state: 'detached' })
    await close()
    expect(await text()).toBe(theirs)
    expect(errors).toEqual([])
  })

  it('applies bold and italic shortcuts and continues Markdown lists', async () => {
    await apply([{ op: 'slot.setText', slotId: (await slot()).slotId, body, expectedRevision: (await slot()).revision }])
    await open()
    await input().click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('- 第一镜')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('第二镜')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('1. 远景')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('近景')
    for (let i = 0; i < 2; i++) await page.keyboard.press('Shift+ArrowLeft')
    await page.keyboard.press('ControlOrMeta+B')
    await page.keyboard.press('End')
    await page.keyboard.insertText(' ')
    await page.keyboard.press('ControlOrMeta+I')
    await page.keyboard.insertText('特写')
    await close()
    // Enter on the empty third item removed its marker, and the numbered list starts on that line.
    expect((await text()).slice(body.length)).toBe('\n- 第一镜\n- 第二镜\n1. 远景\n2. **近景** *特写*')
    expect(errors).toEqual([])
  })

  it('keeps Escape and Enter for the IME while Han candidates are composing', async () => {
    await apply([{ op: 'slot.setText', slotId: (await slot()).slotId, body, expectedRevision: (await slot()).revision }])
    await open()
    await page.evaluate(() => {
      const keys: { key: string; composing: boolean }[] = []
      ;(window as unknown as { visKeys: typeof keys }).visKeys = keys
      document.addEventListener('keydown', event => keys.push({ key: event.key, composing: event.isComposing }), true)
    })
    await input().click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.press('Enter')
    await page.keyboard.insertText('- 清单')
    await page.keyboard.press('Enter')
    for (const step of ['d', 'de', 'deng', '灯', '灯塔']) await compose(step)
    await keyDuringComposition('Escape')
    await keyDuringComposition('Enter')
    expect(await editor().count()).toBe(1)
    await commit('灯塔')
    const keys = await page.evaluate(() => (window as unknown as { visKeys: { key: string; composing: boolean }[] }).visKeys)
    expect(keys.slice(-2)).toEqual([{ key: 'Escape', composing: true }, { key: 'Enter', composing: true }])
    // After composition ends, Escape closes the page as before.
    await page.keyboard.press('Escape')
    await editor().waitFor({ state: 'detached' })
    expect(await text()).toBe(body + '\n- 清单\n- 灯塔')

    // A canvas card in edit mode keeps its draft through Escape and Ctrl+Enter during composition.
    const cardBody = page.locator('.react-flow__node').filter({ hasText: card }).locator('.vis-node-text-body')
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await cardBody.dblclick()
    const textarea = page.getByRole('textbox', { name: 'Text content', exact: true })
    await textarea.waitFor()
    await page.keyboard.press('End')
    for (const step of ['h', 'hu', 'huang', '黄', '黄昏']) await compose(step)
    await keyDuringComposition('Escape')
    await keyDuringComposition('Enter', process.platform === 'darwin' ? 4 : 2)
    expect(await textarea.count()).toBe(1)
    await commit('黄昏')
    await expect.poll(() => textarea.inputValue()).toBe(card + '黄昏')
    expect(await text(cardId)).toBe(card)
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect.poll(() => text(cardId)).toBe(card + '黄昏')
    expect(errors).toEqual([])
  })

  it('labels the panel in Chinese', async () => {
    await apply([{ op: 'slot.setText', slotId: (await slot()).slotId, body, expectedRevision: (await slot()).revision }])
    await admin.call('preferences.set', { locale: 'zh-CN' })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: '适应画布', exact: true }).click()
    await page.locator('.react-flow__node').filter({ hasText: '灯塔守望者' }).getByRole('button', { name: '打开写作页', exact: true }).click()
    const zh = page.getByRole('dialog', { name: '写作页', exact: true })
    await zh.getByRole('textbox', { name: '正文', exact: true }).waitFor()
    await page.keyboard.press('ControlOrMeta+F')
    const panel = zh.getByRole('search', { name: '查找和替换', exact: true })
    await panel.getByRole('textbox', { name: '查找', exact: true }).fill('lamp')
    await panel.getByRole('button', { name: '展开替换', exact: true }).click()
    await panel.getByRole('textbox', { name: '替换为', exact: true }).fill('灯')
    await expect.poll(() => panel.locator('#vis-writing-find-status').innerText()).toBe('第 1 处，共 5 处')
    await page.screenshot({ path: join(shots, 'replace-zh.png'), animations: 'disabled' })
    expect(errors).toEqual([])
  })
})
