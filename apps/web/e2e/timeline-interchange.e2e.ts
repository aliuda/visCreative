import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { CanvasOp } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0058 1.4 acceptance: the author exports an editable OTIO project from the Export split button in one dialog,
// through the real studiod, with the folder picker stubbed by VIS_PICK_DIRECTORY; an export left running in the
// background reports its end with a toast.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const screenshots = join(tmpdir(), 'vis-timeline-interchange')
// Optional review screenshots (Chromium, 1600x1000 at 2x); nothing is written when the variable is unset
const shotDir = process.env.VIS_INTERCHANGE_SHOT_DIR
const shot = async (name: string) => { if (shotDir) await page.screenshot({ path: join(shotDir, name), animations: 'disabled' }) }
let dir: string
let target: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let spaceId: string
let shotAsset: string
const errors: string[] = []
const apply = (ops: CanvasOp[]) => admin.call('canvas.apply', { requestId: crypto.randomUUID(), ops })

describe.skipIf(!ready)('Editable timeline export (RFC 0058 1.4A)', () => {
  beforeAll(async () => {
    mkdirSync(screenshots, { recursive: true })
    if (shotDir) mkdirSync(shotDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-interchange-e2e-'))
    // Outside the data directory, which the export refuses; canonical, as the export reports it (macOS links /var,
    // hosted Windows runners use 8.3 short names that only the native call expands)
    target = realpathSync.native(mkdtempSync(join(tmpdir(), 'vis-interchange-target-')))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    vi.stubEnv('VIS_PICK_DIRECTORY', target)
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'interchange-e2e', runtimes: {}, secretStore: createMemorySecretStore(),
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { video: { provider: 'mock' } },
    })
    spaceId = daemon.spaces.create('Interchange acceptance').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const shot = join(dir, 'shot.webm')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=4', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-pix_fmt', 'yuv420p', shot], { shell: false, windowsHide: true })
    const space = daemon.spaces.get(spaceId)!
    shotAsset = space.assets.registerVersion(space.db, { staged: await space.assets.stageFile(shot), kind: 'video', mime: 'video/webm', origin: 'import', width: 160, height: 90, durationMs: 4000, fps: 30, displayName: 'Harbour wide' }).assetVersionId
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    await page.goto(host.url, { waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Timeline', exact: true }).waitFor()
  })
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(screenshots, `failure-${task.name.slice(0, 40).replace(/\W+/g, '-')}.png`), animations: 'disabled' })
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
    removeTempDir(target)
  })

  it('exports an OTIO folder from one dialog and reports where it went and what carried over', async () => {
    const media = await apply([{ op: 'node.create', tempId: 'shot', kind: 'video', title: 'Harbour wide', x: 40, y: 40, content: { assetVersionId: shotAsset } }])
    await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Harbour cut', x: 700, y: 160, content: { timelineFrom: [media.idMap.shot!] } }])
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Harbour cut,/ }).getByText('1 clips · 00:04', { exact: true }).click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Harbour cut', exact: true })
    // The editable export sits under the Export split button, below the render options; More actions no longer has it
    await editor.getByRole('button', { name: 'More actions', exact: true }).click()
    await editor.getByRole('menuitem', { name: 'Show on canvas', exact: true }).waitFor()
    expect(await editor.getByRole('menuitem', { name: 'Export editable project…', exact: true }).count()).toBe(0)
    // Opening Export options closes the other header popover
    await editor.getByRole('button', { name: 'Export options', exact: true }).click()
    const options = editor.getByRole('dialog', { name: 'Export options', exact: true })
    await options.getByRole('button', { name: 'Export editable project…', exact: true }).waitFor()
    await expect.poll(() => editor.getByRole('menuitem', { name: 'Show on canvas', exact: true }).count()).toBe(0)
    await shot('01-editor-toolbar.png')
    await options.getByRole('button', { name: 'Export editable project…', exact: true }).click()
    await expect.poll(() => options.count()).toBe(0)

    const dialog = editor.getByRole('dialog', { name: 'Export editable project', exact: true })
    expect(await dialog.getByRole('radio', { name: 'OTIO', exact: true }).isChecked()).toBe(true)
    expect(await dialog.getByRole('radio', { name: 'FCPXML', exact: true }).isChecked()).toBe(false)
    const folder = dialog.getByRole('textbox', { name: 'Save to', exact: true })
    const exportButton = dialog.getByRole('button', { name: 'Export', exact: true })
    await expect.poll(() => exportButton.isDisabled()).toBe(true)
    await dialog.getByRole('button', { name: 'Choose…', exact: true }).click()
    await expect.poll(() => folder.inputValue()).toBe(target)
    // One optional choice, off by default
    expect(await dialog.getByRole('checkbox', { name: /^Include a reference render/ }).isChecked()).toBe(false)
    await shot('02-export-dialog.png')
    await exportButton.click()

    await dialog.getByText('Exported', { exact: true }).waitFor({ timeout: 30_000 })
    const bundle = readdirSync(target).find(name => name.startsWith('Harbour cut r'))!
    expect(bundle).toBeDefined()
    expect(await dialog.locator('code').textContent()).toBe(join(target, bundle))
    await dialog.getByText('Clips: 1 · Transitions: 0 · 120 frames at 30 fps', { exact: true }).waitFor()
    // Only non-zero counts, and what they are: VP9 WebM records no frame count, so it is estimated
    await dialog.getByText('Warnings: 1', { exact: true }).waitFor()
    expect(await dialog.getByText(/Not carried over|Approximated/).count()).toBe(0)
    await dialog.getByRole('list', { name: 'What did not carry over exactly' }).getByText('Source frame count estimated (1)', { exact: true }).waitFor()
    await dialog.getByText('Full details in translation-report.md.', { exact: true }).waitFor()
    // Open folder sits beside Copy path; it is not clicked here, which would open a real file manager window
    await dialog.getByRole('button', { name: 'Open folder', exact: true }).waitFor()
    await dialog.getByRole('button', { name: 'Copy path', exact: true }).waitFor()
    await shot('03-export-complete.png')
    // Only the bundle folder remains; staging is gone
    expect(readdirSync(target)).toEqual([bundle])
    expect(readdirSync(join(target, bundle)).sort()).toEqual(['Harbour cut.otio', 'media', 'translation-report.json', 'translation-report.md'])
    expect(readdirSync(join(target, bundle, 'media'))).toEqual(['Harbour wide.webm'])
    const otio = JSON.parse(readFileSync(join(target, bundle, 'Harbour cut.otio'), 'utf8'))
    expect(otio).toMatchObject({ OTIO_SCHEMA: 'Timeline.1', name: 'Harbour cut' })

    // The folder is remembered, and closing returns to the editor
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    await editor.getByRole('button', { name: 'Export options', exact: true }).click()
    await options.getByRole('button', { name: 'Export editable project…', exact: true }).click()
    await expect.poll(() => folder.inputValue()).toBe(target)
    // Cancel sits left of the primary action
    const actions = await dialog.locator('.vis-tl-review-dialog-actions button').allTextContents()
    expect(actions).toEqual(['Cancel', 'Export'])

    // Closed while it runs, the export still reports its end: a toast, and the dialog reopens on the result
    await dialog.getByRole('checkbox', { name: /^Include a reference render/ }).check()
    await exportButton.click()
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    const toast = editor.getByRole('status').filter({ hasText: 'Editable project exported' })
    await toast.waitFor({ timeout: 30_000 })
    await toast.getByRole('button', { name: 'Open folder', exact: true }).waitFor()
    await toast.getByRole('button', { name: 'View result', exact: true }).click()
    await dialog.getByText('Exported', { exact: true }).waitFor()
    const second = readdirSync(target).find(name => name !== bundle)!
    expect(await dialog.locator('code').textContent()).toBe(join(target, second))
    expect(readdirSync(join(target, second))).toContain('reference-render.mp4')
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    expect(errors).toEqual([])
  }, 90_000)

  it('keeps every key in the open dialog away from the selected clip behind it', async () => {
    const media = await apply([{ op: 'node.create', tempId: 'shot', kind: 'video', title: 'Pier wide', x: 40, y: 700, content: { assetVersionId: shotAsset } }])
    const cut = await apply([{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: 'Pier cut', x: 700, y: 820, content: { timelineFrom: [media.idMap.shot!] } }])
    // A fresh page, so an editor left open by an earlier failure cannot get in the way
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 })
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByRole('region', { name: /^Timeline Pier cut,/ }).getByText('1 clips · 00:04', { exact: true }).click()
    await page.getByRole('button', { name: 'Open timeline', exact: true }).click()
    const editor = page.getByRole('dialog', { name: 'Pier cut', exact: true })
    const clips = editor.getByRole('group', { name: 'Video', exact: true }).getByRole('button', { name: /^Pier wide,/ })
    const position = editor.getByRole('textbox', { name: 'Playback position', exact: true })
    const saved = async () => {
      const node = (await admin.call('canvas.get', {})).nodes.find(candidate => candidate.nodeId === cut.idMap.cut)
      const main = node?.slots.find(slot => slot.slotKey === 'main')
      return { revision: main?.revision, content: main?.content }
    }
    // What a leaked key would change: the clips (Delete, S, undo), the selection (Escape) and the playhead (arrows)
    const behind = async () => ({
      clips: await clips.evaluateAll(items => items.map(item => [item.getAttribute('aria-label'), item.getAttribute('aria-selected')])),
      position: await position.inputValue(),
    })

    // Split at 1s so undo has something to take back, then park the playhead inside the selected second clip so S would cut it
    await clips.first().click()
    await page.keyboard.press('Shift+ArrowRight')
    const opened = await saved()
    await page.keyboard.press('s')
    await expect.poll(() => clips.count()).toBe(2)
    await expect.poll(async () => (await saved()).revision).not.toBe(opened.revision)
    await clips.nth(1).click()
    await page.keyboard.press('Shift+ArrowRight')
    await expect.poll(() => clips.nth(1).getAttribute('aria-selected')).toBe('true')
    const before = await behind()
    const savedBefore = await saved()
    expect(before.clips.map(([, selected]) => selected)).toEqual(['false', 'true'])

    // Listeners behind the editor (a cloud canvas has its own undo) must not see these keys either
    await page.evaluate(() => {
      const seen: string[] = []
      Object.assign(window, { keysBehind: seen })
      window.addEventListener('keydown', event => { seen.push(event.key) })
    })
    const dialog = editor.getByRole('dialog', { name: 'Export editable project', exact: true })
    const folder = dialog.getByRole('textbox', { name: 'Save to', exact: true })
    const open = async () => {
      await editor.getByRole('button', { name: 'Export options', exact: true }).click()
      await editor.getByRole('button', { name: 'Export editable project…', exact: true }).click()
      await dialog.waitFor()
      // The form starts at the path: Export is disabled until there is one
      await expect.poll(() => folder.evaluate(element => element === document.activeElement)).toBe(true)
    }
    const checkbox = dialog.getByRole('checkbox', { name: /^Include a reference render/ })
    const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true })
    const focusTargets = [
      { name: 'path input', focus: () => folder.click(), focused: folder },
      { name: 'checkbox', focus: () => checkbox.click(), focused: checkbox },
      { name: 'button', focus: () => cancel.focus(), focused: cancel },
      { name: 'modal whitespace', focus: () => dialog.click({ position: { x: 6, y: 6 } }), focused: dialog },
      { name: 'backdrop', focus: () => dialog.locator('..').click({ position: { x: 6, y: 6 } }), focused: dialog },
    ]
    for (const target of focusTargets) {
      await open()
      await target.focus()
      expect(await target.focused.evaluate(element => element === document.activeElement), target.name).toBe(true)
      for (const key of ['Delete', 's', 'ArrowLeft', process.platform === 'darwin' ? 'Meta+z' : 'Control+z']) {
        await page.keyboard.press(key)
        expect(await behind(), `${key} on the ${target.name}`).toEqual(before)
        expect(await dialog.count(), `${key} on the ${target.name}`).toBe(1)
      }
      await page.keyboard.press('Escape')
      await expect.poll(() => dialog.count(), { message: `Escape on the ${target.name}` }).toBe(0)
      expect(await behind(), `Escape on the ${target.name}`).toEqual(before)
    }
    // Tab wraps inside the dialog, also from the container a backdrop press leaves focused, so Escape keeps working
    await open()
    await folder.fill(target)
    const save = dialog.getByRole('button', { name: 'Export', exact: true })
    const focused = (locator: typeof save) => locator.evaluate(element => element === document.activeElement)
    const pressBackdrop = async () => {
      await dialog.locator('..').click({ position: { x: 6, y: 6 } })
      expect(await focused(dialog)).toBe(true)
    }
    await page.keyboard.press('Shift+Tab')
    expect(await focused(save), 'Shift+Tab on the first control').toBe(true)
    await page.keyboard.press('Tab')
    expect(await focused(folder), 'Tab on the last control').toBe(true)
    await pressBackdrop()
    await page.keyboard.press('Tab')
    expect(await focused(folder), 'Tab on the dialog').toBe(true)
    await pressBackdrop()
    await page.keyboard.press('Shift+Tab')
    expect(await focused(save), 'Shift+Tab on the dialog').toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => dialog.count()).toBe(0)
    expect(await behind()).toEqual(before)
    expect(await page.evaluate(() => (window as unknown as { keysBehind: string[] }).keysBehind)).toEqual([])
    expect(await saved()).toEqual(savedBefore)

    // The dialog is gone, so the same keys edit the selected clip again
    await page.keyboard.press('s')
    await expect.poll(() => clips.count()).toBe(3)
    await clips.nth(2).click()
    await page.keyboard.press('Delete')
    await expect.poll(() => clips.count()).toBe(2)
    expect(errors).toEqual([])
  }, 60_000)
})
