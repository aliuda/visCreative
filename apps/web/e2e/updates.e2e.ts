// RFC 0065 in the real page: the header item, the Settings group, and what the page answers before the app closes.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { UpdateState } from '@vis/protocol'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { chromePath, removeTempDir } from './platform'
import { fakeUpdates, IDLE, OFFER } from './update-harness'

const staticDir = join(fileURLToPath(new URL('../../../', import.meta.url)), 'apps/web/dist/client')
const ready = existsSync(chromePath()) && existsSync(join(staticDir, 'index.html'))
const AVAILABLE: UpdateState = { ...IDLE, phase: { kind: 'available' }, offer: OFFER! }
/** What a build shows that installs nothing itself */
const BY_HAND: UpdateState = { ...AVAILABLE, offer: { ...OFFER!, mode: null } }
const READY: UpdateState = { ...AVAILABLE, phase: { kind: 'ready_to_install' } }
const none = { activeTurns: 0, activeJobs: 0, activeMediaTasks: 0, activeScriptBatches: 0, activeHandOvers: 0, activeTransfers: 0, activeOperations: 0 }

describe.skipIf(!ready)('RFC 0065 updates', () => {
  let browser: Browser
  let dir: string
  let daemon: Studiod
  let host: WebHost
  let page: Page
  const errors: string[] = []

  beforeAll(async () => { browser = await chromium.launch({ executablePath: chromePath(), headless: true }) })
  afterAll(async () => { await browser?.close() })
  beforeEach(async () => {
    errors.length = 0
    dir = mkdtempSync(join(tmpdir(), 'vis-updates-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: '0.2.0', runtimes: {}, providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
      secretStore: createMemorySecretStore(), hostingSecretStore: createMemorySecretStore(), proxySecretStore: createMemorySecretStore(), cloudSecretStore: createMemorySecretStore() })
    daemon.spaces.create('Harbour at dawn')
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir })
  })
  afterEach(async () => {
    await page?.close()
    await host.close()
    await daemon.stop('user_quit')
    removeTempDir(dir)
    vi.unstubAllEnvs()
    expect(errors).toEqual([])
  })
  async function open(first: UpdateState | null, width = 1440) {
    page = await browser.newPage({ locale: 'en-US', viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await fakeUpdates(page, first)
    await page.goto(host.url)
    await page.getByRole('button', { name: 'Settings', exact: true }).waitFor()
  }
  const set = (state: UpdateState) => page.evaluate(next => window.updateFake.set(next), state)
  const actions = () => page.evaluate(() => window.updateFake.actions)
  const settings = () => page.locator('dialog.provider-settings')
  const group = () => settings().getByRole('group', { name: 'Version and updates' })
  async function general() {
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await settings().getByRole('button', { name: 'General', exact: true }).click()
  }

  it('says so quietly in the header, leads to Settings, and does nothing by itself', async () => {
    await open(IDLE)
    const item = page.getByRole('button', { name: 'Update available', exact: true })
    expect(await item.count()).toBe(0)
    await set(AVAILABLE)
    await item.focus()
    await page.keyboard.press('Enter')
    await group().getByText('Version 0.2.0-preview.6 is available (272.2 MB)').waitFor()
    expect(await actions()).toEqual([])
    // No dialog but Settings, and no accent or warning color on the item
    expect(await page.locator('dialog[open]').count()).toBe(1)
    expect(await item.evaluate(element => { const { color, backgroundColor } = getComputedStyle(element); return [color, backgroundColor] })).toEqual(['rgb(180, 180, 180)', 'rgba(0, 0, 0, 0)'])
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Hide this for 0.2.0-preview.6', exact: true }).click()
    expect(await actions()).toEqual([{ type: 'dismiss' }])
    await set({ ...AVAILABLE, dismissed: true })
    await item.waitFor({ state: 'detached' })
    await set(READY)
    await page.getByRole('button', { name: 'Update ready', exact: true }).waitFor()
  })

  it('shows one line and one action for each state', async () => {
    await open(IDLE)
    await general()
    const steps: [UpdateState, RegExp, string, string][] = [
      [IDLE, /^Up to date\. Checked 2 hours ago$/, 'Check for updates', 'check'],
      [{ ...IDLE, phase: { kind: 'idle', result: 'stale' } }, /^Could not check\. Last checked 2 hours ago$/, 'Check for updates', 'check'],
      [AVAILABLE, /is available/, 'Download', 'download'],
      [{ ...AVAILABLE, phase: { kind: 'downloading', received: 120_000_000, total: 285_373_134 } }, /^Downloading, 42%$/, 'Cancel', 'cancel'],
      // A build whose gates have not been passed yet: never a download, and looking again stays possible
      [BY_HAND, /is available/, 'Check for updates', 'check'],
      [READY, /is ready$/, 'Quit and open disk image', 'install'],
      [{ ...READY, offer: { ...OFFER!, mode: 'run_installer' } }, /is ready$/, 'Quit and open installer', 'install'],
      [{ ...READY, phase: { kind: 'ready_to_install', blockedBy: { kind: 'work', counts: { ...none, activeTurns: 1, activeMediaTasks: 2 } } } }, /^Still running: 1 Agent turn, 2 exports or media tasks\. Try again once it has finished\.$/, 'Try again', 'retry'],
      [{ ...READY, phase: { kind: 'error', code: 'checksum_mismatch', retry: 'download' } }, /did not pass its check and was deleted/, 'Try again', 'retry'],
    ]
    for (const [state, text, action, type] of steps) {
      await set(state)
      await group().getByRole('status').filter({ hasText: text }).waitFor()
      await group().getByRole('button', { name: action, exact: true }).click()
      expect((await actions()).at(-1)).toEqual({ type })
    }
    expect(await actions()).toHaveLength(steps.length)
    await set({ ...READY, phase: { kind: 'installing', stage: 'closing' } })
    expect(await group().getByRole('button', { name: 'Cancel', exact: true }).isDisabled()).toBe(true)
    const auto = group().getByRole('switch', { name: 'Check automatically' })
    expect(await auto.isChecked()).toBe(true)
    await auto.click()
    expect((await actions()).at(-1)).toEqual({ type: 'setAutoCheck', enabled: false })
  })

  it('shows the background service and says when it is another version, and always links to the release page', async () => {
    await open({ ...IDLE, serviceVersion: '0.2.0-preview.5' })
    await general()
    const differs = group().getByText('The background service is another version than the app.', { exact: false })
    await group().getByText('Background service', { exact: true }).waitFor()
    expect(await group().getByText('0.2.0-preview.5', { exact: true }).count()).toBe(2)
    expect(await differs.count()).toBe(0)
    await set({ ...IDLE, serviceVersion: '0.2.0-preview.4' })
    await differs.waitFor()
    await group().getByText('0.2.0-preview.4', { exact: true }).waitFor()
    await group().getByRole('button', { name: 'View release page', exact: true }).click()
    expect(await actions()).toEqual([{ type: 'release_page' }])
    // Not known, for example before the first connection: nothing is claimed
    await set(IDLE)
    await differs.waitFor({ state: 'detached' })
    expect(await group().getByText('Background service', { exact: true }).count()).toBe(0)
  })

  // P1.10: this is what a restart shows from the last run, and nothing else would ever look again
  it.each<[string, UpdateState, RegExp, boolean]>([
    ['a withdrawal', IDLE, /^Up to date\./, false],
    ['a newer release', { ...BY_HAND, offer: { ...BY_HAND.offer!, version: '0.2.0-preview.7' } }, /^Version 0\.2\.0-preview\.7 is available/, true],
  ])('with automatic checks off, a check by hand can still find %s', async (_name, found, text, byHand) => {
    const off = (state: UpdateState) => ({ ...state, autoCheck: false })
    await open(off({ ...BY_HAND, dismissed: true }))
    await general()
    const advice = group().getByText('This version cannot install updates itself yet.', { exact: false })
    await advice.waitFor()
    expect(await group().getByRole('switch', { name: 'Check automatically' }).isChecked()).toBe(false)
    expect(await group().getByRole('button', { name: 'Download', exact: true }).count()).toBe(0)
    const releasePage = group().getByRole('button', { name: 'View release page', exact: true })
    await releasePage.click()
    await group().getByRole('button', { name: 'Check for updates', exact: true }).click()
    expect(await actions()).toEqual([{ type: 'release_page' }, { type: 'check' }])
    await set(off({ ...BY_HAND, phase: { kind: 'checking' } }))
    await group().getByRole('status').filter({ hasText: 'Checking for updates' }).waitFor()
    await set(off(found))
    await group().getByRole('status').filter({ hasText: text }).waitFor()
    // The advice goes with the offer it was about
    expect(await advice.count()).toBe(byHand ? 1 : 0)
    expect(await group().getByText('0.2.0-preview.6', { exact: false }).count()).toBe(0)
    expect(await releasePage.count()).toBe(1)
  })

  it('offers a check beside a download and an install as well', async () => {
    await open(AVAILABLE)
    await general()
    for (const state of [AVAILABLE, READY]) {
      await set(state)
      await group().getByRole('button', { name: state === READY ? 'Quit and open disk image' : 'Download', exact: true }).waitFor()
      await group().getByRole('button', { name: 'Check for updates', exact: true }).click()
    }
    expect(await actions()).toEqual([{ type: 'check' }, { type: 'check' }])
  })

  // P1.3: the window that comes back after a failed install has no memory, only the app's state
  it('warns on the page that an install may not be called off, whatever a check finds, until it is closed', async () => {
    const uncertain = (state: UpdateState): UpdateState => ({ ...state, notCalledOff: true })
    await open(uncertain({ ...READY, phase: { kind: 'error', code: 'timed_out', retry: 'install' } }))
    const warning = page.getByText('the installer may still open after you quit', { exact: false })
    await warning.waitFor()
    // Longer than any other notice stays
    await page.waitForTimeout(6500)
    for (const state of [uncertain(IDLE), uncertain(AVAILABLE)]) { await set(state); expect(await warning.count()).toBe(1) }
    await page.reload()
    await warning.waitFor()
    // Also over Settings, where the install was started from
    await general()
    await warning.click({ trial: true })
    await page.getByRole('button', { name: 'Close notice', exact: true }).click()
    expect(await actions()).toEqual([{ type: 'acknowledge' }])
    await set(AVAILABLE)
    await warning.waitFor({ state: 'detached' })
  })

  it('shows nothing where no updates are installed', async () => {
    await open(null)
    await general()
    await settings().getByText('Appearance', { exact: true }).waitFor()
    expect(await group().count()).toBe(0)
  })

  it('stays inside a narrow window', async () => {
    await open(READY, 640)
    await general()
    await group().waitFor()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0)
    expect(await group().evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0)
    expect(await page.getByRole('button', { name: 'Update ready', exact: true }).count()).toBe(0)
  })

  it('refuses to close over unsaved input, and locks the page once everything is saved', async () => {
    await open(READY)
    const inert = () => page.evaluate(() => document.documentElement.inert)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await settings().getByRole('navigation').getByRole('button', { name: 'Network proxy', exact: true }).click()
    const field = settings().getByRole('textbox').first()
    await field.fill('http://127.0.0.1:8080')
    expect(await page.evaluate(() => window.updateFake.prepare())).toBe('unsaved')
    expect(await inert()).toBe(false)
    // Still there, and the page works on
    expect(await field.inputValue()).toBe('http://127.0.0.1:8080')
    await field.fill('')
    expect(await page.evaluate(() => window.updateFake.prepare())).toBe('ready')
    expect(await inert()).toBe(true)
    await page.evaluate(() => window.updateFake.resume())
    expect(await inert()).toBe(false)
    // Asked in the same moment as the last key, before anything has rendered
    const typed = await field.evaluate(element => {
      const input = element as HTMLInputElement
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'http://127.0.0.1:9')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      return window.updateFake.prepare()
    })
    expect(typed).toBe('unsaved')
  })

  it('saves a timeline edit that still waits for its delay before it answers', async () => {
    const space = daemon.spaces.list()[0]!
    const canvas = daemon.spaces.get(space.spaceId)!.canvas
    canvas.apply({ kind: 'user' }, { requestId: 'cut-1', ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Cut', x: 0, y: 0 }] })
    await open(READY)
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Cut,/ }).getByText('0 clips', { exact: false }).last().click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Cut', exact: true })
    await editor.getByRole('button', { name: 'Add text', exact: true }).click()
    const text = editor.getByRole('textbox', { name: 'Text content', exact: true })
    await text.fill('First light')
    // The edit is on its way or still waiting for its delay; either way it is stored before the answer
    expect(await page.evaluate(() => window.updateFake.prepare())).toBe('ready')
    expect(JSON.stringify(canvas.get({}).nodes)).toContain('First light')
    await page.evaluate(() => window.updateFake.resume())
  })

  it('refuses over text in a form that nobody registered', async () => {
    await open(READY)
    // Any form of a later change: the page knows nothing about it but that somebody typed there
    await page.evaluate(() => { const form = document.createElement('form'); form.innerHTML = '<textarea aria-label="Note"></textarea><input type="search" aria-label="Find">'; document.body.append(form) })
    const prepare = async () => { const answer = await page.evaluate(() => window.updateFake.prepare()); await page.evaluate(() => window.updateFake.resume()); return answer }
    await page.getByRole('searchbox', { name: 'Find' }).fill('pond')
    expect(await prepare()).toBe('ready')
    const note = page.getByRole('textbox', { name: 'Note' })
    await note.fill('Keep this')
    expect(await prepare()).toBe('unsaved')
    expect(await note.inputValue()).toBe('Keep this')
    await note.fill('')
    expect(await prepare()).toBe('ready')
  })

  const ask = () => page.evaluate(() => window.updateFake.prepare())
  const resume = () => page.evaluate(() => window.updateFake.resume())

  it.each([['body', 'Typed'], ['body', ''], ['prompt', 'Typed']] as const)('refuses over a %s draft (%j) whose save failed and whose card is out of view', async (slot, typed) => {
    const canvas = daemon.spaces.get(daemon.spaces.list()[0]!.spaceId)!.canvas
    canvas.apply({ kind: 'user' }, { requestId: 'card-1', ops: [slot === 'body' ? { op: 'node.create', tempId: 't', kind: 'text', x: 0, y: 0, title: 'Card', content: { text: 'Stored' } } : { op: 'node.create', tempId: 't', kind: 'image', x: 0, y: 0, title: 'Card', prompt: 'Stored' }] })
    const stored = () => canvas.get({}).nodes[0]!.slots.map(entry => entry.content).flatMap(content => content.type === 'text' ? [content.body] : [])
    await open(READY)
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    const card = page.locator('.react-flow__node')
    await card.waitFor()
    if (slot === 'body') await card.getByText('Stored', { exact: true }).dblclick(); else await card.click()
    const field = page.getByRole('textbox', { name: slot === 'body' ? 'Text content' : 'Prompt', exact: true })
    await field.fill(typed)
    // The daemon cannot take the write this once, as after a lost connection
    const apply = vi.spyOn(canvas, 'apply').mockImplementationOnce(() => { throw new Error('disk I/O error') })
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    const box = (await page.locator('.react-flow__pane').boundingBox())!
    await page.mouse.click(box.x + 40, box.y + box.height - 160)
    await expect.poll(() => apply.mock.calls.length).toBe(1)
    await page.mouse.wheel(0, 6000)
    await card.waitFor({ state: 'detached' })
    expect(await ask()).toBe('unsaved')
    expect(stored()).toEqual(['Stored'])
    // Back in view the text is still there, and saves
    await page.mouse.wheel(0, -6000)
    await card.waitFor()
    if (slot === 'prompt') await card.click()
    expect(slot === 'body' ? await field.inputValue() : await field.textContent()).toBe(typed)
    await field.focus()
    await page.mouse.click(box.x + 40, box.y + box.height - 160)
    await expect.poll(stored).toEqual([typed])
    await expect.poll(async () => { const answer = await ask(); await resume(); return answer }).toBe('ready')
  })

  it('refuses over a timeline comment and an edit, whether their panel is open, closed or open again', async () => {
    const space = daemon.spaces.get(daemon.spaces.list()[0]!.spaceId)!
    const { idMap } = space.canvas.apply({ kind: 'user' }, { requestId: 'cut-2', ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Cut', x: 0, y: 0 }] })
    const slotId = space.canvas.get({ nodeIds: [idMap.cut!] }).nodes[0]!.slots[0]!.slotId
    await open(READY)
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Cut,/ }).getByText('0 clips', { exact: false }).last().click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Cut', exact: true })
    const toggle = editor.getByRole('button', { name: /^Comments/ })
    const answer = async () => { const result = await ask(); await resume(); return result }
    expect(await answer()).toBe('ready')
    await toggle.click()
    const body = editor.getByRole('textbox', { name: 'New comment', exact: true })
    await body.fill('Hold this longer')
    expect(await answer()).toBe('unsaved')
    await body.press('Escape')
    await body.waitFor({ state: 'detached' })
    expect(await answer()).toBe('unsaved')
    // Opened again the field starts out with the unsent text, which does not make it sent
    await toggle.click()
    await body.focus()
    expect([await body.inputValue(), await answer()]).toEqual(['Hold this longer', 'unsaved'])
    await editor.getByRole('button', { name: 'Add', exact: true }).click()
    await editor.getByText('Hold this longer', { exact: true }).waitFor()
    await expect.poll(answer).toBe('ready')
    await editor.getByRole('button', { name: 'Edit', exact: true }).click()
    const edit = editor.getByRole('textbox', { name: 'Edit comment', exact: true })
    expect(await answer()).toBe('ready')
    await edit.fill('Hold this for two seconds')
    await edit.press('Escape')
    expect(await answer()).toBe('unsaved')
    // Somebody deletes the note: the edit is the only place its new text is in
    const [thread] = space.timelineComments.list({ slotId }).threads
    space.timelineComments.delete({ requestId: 'gone-1', threadId: thread!.threadId, expectedRevision: thread!.revision } as never, { kind: 'user' } as never)
    await toggle.click()
    await editor.getByRole('button', { name: 'Discard', exact: true }).waitFor()
    expect(await answer()).toBe('unsaved')
    await editor.getByRole('button', { name: 'Discard', exact: true }).click()
    expect(await answer()).toBe('ready')
  })

  it('takes no click and no key in Settings while the app closes, also in a dialog that opens meanwhile', async () => {
    await open(READY)
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await settings().getByRole('navigation').getByRole('button', { name: 'Network proxy', exact: true }).click()
    const field = settings().getByRole('textbox').first()
    const { x, y, width, height } = (await field.boundingBox())!
    /** What a person does: no locator, which would wait for the field to accept it */
    const type = async (text: string, at = { x: x + width / 2, y: y + height / 2 }) => { await page.mouse.click(at.x, at.y); await page.keyboard.type(text) }
    expect(await ask()).toBe('ready')
    await type('late')
    await page.mouse.click(...await settings().getByRole('button', { name: 'General', exact: true }).boundingBox().then(box => [box!.x + 20, box!.y + 10] as const))
    expect([await field.inputValue(), await settings().getByRole('heading', { name: 'Network proxy' }).count()]).toEqual(['', 1])
    // The lock is not only on what was open when it began
    await page.evaluate(() => { const dialog = document.createElement('dialog'); dialog.innerHTML = '<input aria-label="Late" autofocus style="width:300px;height:60px">'; document.body.append(dialog); dialog.showModal() })
    const late = page.getByLabel('Late')
    await expect.poll(() => late.evaluate(element => element.closest('dialog')!.inert)).toBe(true)
    const lateBox = (await late.boundingBox())!
    await type('late', { x: lateBox.x + 20, y: lateBox.y + 20 })
    expect(await late.inputValue()).toBe('')
    await late.evaluate(element => element.closest('dialog')!.remove())
    await resume()
    await type('http://127.0.0.1:1')
    expect(await field.inputValue()).toBe('http://127.0.0.1:1')
  })

  it('unlocks for good when the app has given up on the answer, and leaves alone what was inert before', async () => {
    await open(READY)
    await page.evaluate(() => { document.querySelector<HTMLElement>('header')!.inert = true })
    const answer = await page.evaluate(async () => { const asked = window.updateFake.prepare(); window.updateFake.resume(); return asked })
    expect(answer).toBe('unsaved')
    expect(await page.evaluate(() => [document.documentElement.inert, document.querySelector<HTMLElement>('header')!.inert])).toEqual([false, true])
  })

  it('saves the title that is being typed on the canvas before it answers', async () => {
    const space = daemon.spaces.list()[0]!
    daemon.spaces.get(space.spaceId)!.canvas.apply({ kind: 'user' }, { requestId: 'node-1', ops: [{ op: 'node.create', tempId: 't', kind: 'text', x: 0, y: 0, title: 'Before', content: { text: 'A pond' } }] })
    await open(READY)
    const title = page.locator('.react-flow__node').getByText('Before', { exact: true })
    await title.dblclick()
    await page.keyboard.press('ControlOrMeta+A')
    await page.keyboard.type('After')
    expect(await page.evaluate(() => window.updateFake.prepare())).toBe('ready')
    expect(daemon.spaces.get(space.spaceId)!.canvas.get({}).nodes.map(node => node.title)).toEqual(['After'])
  })
})
