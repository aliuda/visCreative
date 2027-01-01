import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MemoryEntryView, MemoryProposalView, WorkItemView } from '@vis/protocol'
import { spaceSchema as s } from '../../../packages/storage/src/index'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0057 Phase 1: the Memory tab, the transcript link to a proposal and the author's controls over every entry.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = join(tmpdir(), 'shots')
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let projectId: string
let projectNumber = 0
const errors: string[] = []
const rid = () => crypto.randomUUID()
const entries = async (): Promise<MemoryEntryView[]> => (await admin.call('memory.list', { limit: 200 })).items
const entryNamed = async (title: string) => (await entries()).find(entry => entry.title === title)
const proposals = async (status: 'open' | 'all' = 'all'): Promise<MemoryProposalView[]> => (await admin.call('memory.proposalList', { status })).items
const library = () => page.getByRole('complementary', { name: 'Library', exact: true })
const tab = (name: string | RegExp) => library().getByRole('tab', typeof name === 'string' ? { name, exact: true } : { name })
const card = (title: string) => library().getByRole('article', { name: title, exact: true })
const section = (name: string) => library().getByRole('region', { name, exact: true })
const meter = () => library().getByRole('meter', { name: 'Always-loaded memory', exact: true })
const menu = async (title: string) => {
  await card(title).getByRole('button', { name: `More actions for “${title}”`, exact: true }).click()
  return library().getByRole('menu', { name: `More actions for “${title}”`, exact: true })
}
const editor = (name: string) => page.getByRole('dialog', { name, exact: true })
const selected = async () => library().getByRole('tab', { selected: true }).textContent()
const shot = (name: string) => page.screenshot({ path: join(shots, name), animations: 'disabled' })

async function openMemory() {
  if (!await library().isVisible()) await page.getByRole('button', { name: /^Library(,|$)/ }).click()
  const memory = tab(/^Memory/)
  if (await memory.getAttribute('aria-selected') !== 'true') await memory.click()
}

async function workSession(title: string) {
  const { item } = await admin.call('work.create', { requestId: rid(), title, chat: { agentKind: 'codex' } }) as { item: WorkItemView }
  return item.sessions[0]!.sessionId
}
async function propose(sessionId: string, list: unknown[]) {
  const before = (await admin.call('session.getTranscript', { sessionId })).items.length
  await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: `memory-proposal ${JSON.stringify(list)}`, refs: [] })
  await expect.poll(async () => (await admin.call('session.getTranscript', { sessionId })).items.slice(before).some(item =>
    item.kind === 'assistant_text' && String(item.payload.text).startsWith('Completed memory proposal')), { timeout: 20_000 }).toBe(true)
  await expect.poll(async () => (await admin.call('session.list')).sessions.find(session => session.sessionId === sessionId)?.activeTurnId ?? null, { timeout: 20_000 }).toBeNull()
}

describe.skipIf(!ready)('Project memory', () => {
  beforeAll(async () => {
    mkdirSync(shots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-project-memory-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'project-memory-e2e',
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) },
      providers: [], defaults: {}, secretStore: createMemorySecretStore(),
    })
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async () => {
    projectId = daemon.spaces.create(`Memory acceptance ${++projectNumber}`).spaceId
    await admin.call('events.subscribe', { spaceId: projectId })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce', acceptDownloads: true })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    const url = new URL(host.url)
    url.searchParams.set('space', projectId)
    await page.goto(url.href)
    await page.locator('.react-flow__pane').waitFor()
  })
  afterEach(async () => {
    await page?.close()
  })
  afterAll(async () => {
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('offers three tabs that follow the WAI-ARIA keyboard pattern', async () => {
    await page.getByRole('button', { name: 'Library', exact: true }).click()
    await tab('Media').click()
    await tab('Media').press('ArrowRight')
    await expect.poll(selected).toBe('Settings')
    await expect.poll(() => tab('Settings').evaluate(element => element === document.activeElement)).toBe(true)
    await page.keyboard.press('ArrowRight')
    await expect.poll(selected).toBe('Memory')
    await page.keyboard.press('ArrowRight')
    await expect.poll(selected).toBe('Media')
    await page.keyboard.press('ArrowLeft')
    await expect.poll(selected).toBe('Memory')
    await page.keyboard.press('Home')
    await expect.poll(selected).toBe('Media')
    await page.keyboard.press('End')
    await expect.poll(selected).toBe('Memory')
    await expect.poll(() => tab('Memory').evaluate(element => element === document.activeElement)).toBe(true)
    await library().getByText('No project memory yet', { exact: true }).waitFor()
    expect(await library().getByRole('searchbox', { name: 'Search memory', exact: true }).isVisible()).toBe(true)
  })

  it('lets the author create, edit, restore, pin, lock, supersede, archive and forget entries', async () => {
    await openMemory()
    await library().getByRole('button', { name: 'New memory', exact: true }).first().click()
    const create = editor('New memory')
    await create.getByLabel('Title', { exact: true }).fill('Night palette')
    await create.getByLabel('Statement', { exact: true }).fill('Teal shadows, amber practicals')
    await create.getByLabel('Why (optional)', { exact: true }).fill('Keeps night scenes readable')
    await create.getByLabel('Your exact words (optional)', { exact: true }).fill('Keep it cold')
    await create.getByLabel('Send to agents on every turn (always loaded)', { exact: true }).check()
    await create.getByRole('button', { name: 'Save', exact: true }).click()
    await card('Night palette').waitFor()
    expect(await section('Always loaded').getByRole('article', { name: 'Night palette', exact: true }).count()).toBe(1)
    expect(await card('Night palette').locator('blockquote').textContent()).toBe('Keep it cold')
    const full = await meter().getAttribute('aria-valuetext')
    expect(full).not.toBe('0 / 1,200')
    await shot('memory-entry-dark.png')

    // Edit changes only what the author touched; clearing the quote removes it
    await (await menu('Night palette')).getByRole('menuitem', { name: 'Edit', exact: true }).click()
    const edit = editor('Edit memory')
    await edit.getByLabel('Statement', { exact: true }).fill('Teal shadows, warm amber practicals')
    await edit.getByLabel('Your exact words (optional)', { exact: true }).fill('')
    await edit.getByRole('button', { name: 'Save', exact: true }).click()
    await card('Night palette').getByText('Teal shadows, warm amber practicals', { exact: true }).waitFor()
    expect(await card('Night palette').locator('blockquote').count()).toBe(0)
    expect((await entryNamed('Night palette'))?.authorQuote).toBeUndefined()

    // History brings the first version back
    await (await menu('Night palette')).getByRole('menuitem', { name: 'History and restore', exact: true }).click()
    const history = editor('History of “Night palette”')
    await history.getByRole('button', { name: 'Restore version 1', exact: true }).click()
    await card('Night palette').locator('blockquote').getByText('Keep it cold', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await history.waitFor({ state: 'detached' })

    // Pin toggles between always loaded and on demand, and the meter follows
    const pin = card('Night palette').getByRole('button', { name: 'Keep always loaded', exact: true })
    expect(await pin.getAttribute('aria-pressed')).toBe('true')
    await pin.click()
    await section('On demand').getByRole('article', { name: 'Night palette', exact: true }).waitFor()
    await expect.poll(() => meter().getAttribute('aria-valuetext')).toBe('0 / 1,200')
    await card('Night palette').getByRole('button', { name: 'Keep always loaded', exact: true }).click()
    await expect.poll(() => meter().getAttribute('aria-valuetext')).toBe(full)

    // Locked entries refuse forget, archive and supersede, in the menu and in the backend
    await card('Night palette').getByRole('button', { name: 'Lock', exact: true }).click()
    await expect.poll(() => card('Night palette').getByRole('button', { name: 'Lock', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await card('Night palette').getByText('Locked', { exact: true }).waitFor()
    const lockedMenu = await menu('Night palette')
    const forget = lockedMenu.getByRole('menuitem', { name: 'Forget', exact: true })
    expect(await forget.getAttribute('aria-disabled')).toBe('true')
    let asked = false
    page.once('dialog', dialog => { asked = true; void dialog.dismiss() })
    // A refused item stays focusable so its reason is announced; activating it does nothing
    await forget.focus()
    await page.keyboard.press('Enter')
    await lockedMenu.getByText('Locked. Unlock it to archive, supersede or forget it.', { exact: true }).waitFor()
    expect(asked).toBe(false)
    await shot('memory-locked-menu-dark.png')
    await page.keyboard.press('Escape')
    await lockedMenu.waitFor({ state: 'detached' })
    page.removeAllListeners('dialog')
    const locked = (await entryNamed('Night palette'))!
    await expect(admin.call('memory.forget', { requestId: rid(), entryId: locked.entryId, expectedRevision: locked.revision })).rejects.toMatchObject({ data: { reason: 'memory.locked' } })
    await card('Night palette').getByRole('button', { name: 'Lock', exact: true }).click()
    await expect.poll(() => card('Night palette').getByRole('button', { name: 'Lock', exact: true }).getAttribute('aria-pressed')).toBe('false')

    // Supersede keeps the old entry in Archived
    await (await menu('Night palette')).getByRole('menuitem', { name: 'Supersede', exact: true }).click()
    const supersede = editor('Supersede with a new entry')
    await supersede.getByLabel('Title', { exact: true }).fill('Night palette, revised')
    await supersede.getByRole('button', { name: 'Save', exact: true }).click()
    await card('Night palette, revised').waitFor()
    await library().locator('summary').filter({ hasText: 'Archived' }).click()
    await card('Night palette').getByText('Replaced by: Night palette, revised', { exact: true }).waitFor()

    // Archive and restore
    await (await menu('Night palette, revised')).getByRole('menuitem', { name: 'Archive', exact: true }).click()
    await expect.poll(async () => (await entryNamed('Night palette, revised'))?.status).toBe('archived')
    await (await menu('Night palette, revised')).getByRole('menuitem', { name: 'Restore', exact: true }).click()
    await expect.poll(async () => (await entryNamed('Night palette, revised'))?.status).toBe('active')
    await section('On demand').getByRole('article', { name: 'Night palette, revised', exact: true }).waitFor()

    // Forget asks first, then removes the entry and its history
    page.once('dialog', dialog => void dialog.accept())
    await (await menu('Night palette')).getByRole('menuitem', { name: 'Forget', exact: true }).click()
    await card('Night palette').waitFor({ state: 'detached' })
    expect(await entryNamed('Night palette')).toBeUndefined()
  })

  it('decides a new memory on its chat card, and sends a change to an existing one to the Memory tab', async () => {
    const partner = await workSession('Chat partner')
    await page.getByRole('listitem', { name: /^Chat partner,/ }).click()
    const suggestion = (title: string) => page.getByRole('article', { name: `Memory suggestion: ${title}`, exact: true })
    const create = (title: string) => propose(partner, [{ action: 'create', reason: 'The author said so', entry: { kind: 'visual_directive', title, statement: `${title}, always` } }])
    await create('Neon stays green')
    // The suggestion is the last thing in the finished turn, below the reply
    await suggestion('Neon stays green').waitFor()
    expect(await page.locator('.vis-transcript > :last-child').getAttribute('aria-label')).toBe('Memory suggestion: Neon stays green')
    await suggestion('Neon stays green').getByRole('button', { name: 'Accept', exact: true }).click()
    await page.getByText('Saved to memory · Neon stays green', { exact: true }).waitFor()
    const entry = (await entryNamed('Neon stays green'))!
    expect(entry).toMatchObject({ status: 'active', origin: 'proposal' })
    await page.getByRole('button', { name: 'Library', exact: true }).waitFor()

    await create('Rain in every scene')
    await suggestion('Rain in every scene').getByRole('button', { name: 'Reject', exact: true }).click()
    await page.getByText('Rejected · Rain in every scene', { exact: true }).waitFor()
    expect(await entryNamed('Rain in every scene')).toBeUndefined()
    await shot('memory-chat-decided-dark.png')

    await propose(partner, [{ action: 'update', targetEntryId: entry.entryId, baseRevision: entry.revision, reason: 'The author changed it', entry: { kind: 'visual_directive', title: 'Neon turns blue', statement: 'Blue from act two' } }])
    await suggestion('Neon turns blue').getByText('Changes an existing memory, so compare first', { exact: true }).waitFor()
    expect(await suggestion('Neon turns blue').getByRole('button').allTextContents()).toEqual(['Review'])
    expect(errors).toEqual([])
  })

  it('links a proposal from the transcript and lets the author edit-and-accept, reject with a reason and pick between conflicts', async () => {
    await openMemory()
    const partner = await workSession('Memory partner')
    await propose(partner, [{ action: 'create', reason: 'The author asked for this twice', entry: { kind: 'visual_directive', title: 'Handheld only in chases', statement: 'Use handheld camera only during chase scenes' } }])
    await expect.poll(() => tab(/^Memory/).textContent()).toBe('Memory · 1 to review')
    await tab('Media').click()
    await page.getByRole('tab', { name: 'Sessions', exact: true }).click()
    await page.getByRole('listitem', { name: /^Memory partner,/ }).click()
    const suggestion = page.getByRole('article', { name: 'Memory suggestion: Handheld only in chases', exact: true })
    await suggestion.getByText('Use handheld camera only during chase scenes', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Library, 1 memory suggestion to review', exact: true }).waitFor()
    await shot('memory-chat-card-dark.png')
    await suggestion.getByRole('button', { name: 'Review this suggestion in the Memory tab', exact: true }).click()
    await expect.poll(selected).toBe('Memory · 1 to review')
    const proposal = library().getByRole('article', { name: /suggests: Handheld only in chases$/ })
    await expect.poll(() => proposal.evaluate(element => ({
      focused: element === document.activeElement, highlighted: element.classList.contains('is-highlighted'),
    }))).toEqual({ focused: true, highlighted: true })
    // When it was suggested, with the full date on hover
    const suggested = (await proposals('open')).find(item => item.entry?.title === 'Handheld only in chases')!.createdAt
    expect(await proposal.locator('header time').getAttribute('datetime')).toBe(new Date(suggested).toISOString())
    expect(await proposal.locator('header time').textContent()).toMatch(/ago$|^now$/)
    await shot('memory-proposal-dark.png')

    await proposal.getByRole('button', { name: 'Edit first', exact: true }).click()
    await proposal.getByLabel('Title', { exact: true }).fill('Handheld only in chase scenes')
    await proposal.getByRole('button', { name: 'Save and accept', exact: true }).click()
    await card('Handheld only in chase scenes').waitFor()
    const accepted = (await entryNamed('Handheld only in chase scenes'))!
    expect(accepted.origin).toBe('proposal')
    expect((await proposals()).find(item => item.resolvedEntryId === accepted.entryId)?.status).toBe('accepted')

    await propose(partner, [{ action: 'create', reason: 'Seen in the last brief', entry: { kind: 'production_note', title: 'Shoot on Fridays', statement: 'Shoot days fall on Fridays' } }])
    const second = library().getByRole('article', { name: /suggests: Shoot on Fridays$/ })
    await second.getByRole('button', { name: 'Reject', exact: true }).click()
    await second.getByLabel('Reason (optional)', { exact: true }).fill('Not for this project')
    await second.getByRole('button', { name: 'Reject', exact: true }).click()
    await second.waitFor({ state: 'detached' })
    const rejected = (await proposals()).find(item => item.entry?.title === 'Shoot on Fridays')!
    expect(rejected).toMatchObject({ status: 'rejected', rejectReason: 'Not for this project' })

    // Two sessions changing the same entry become a conflict pair shown side by side
    const rival = await workSession('Second partner')
    const target = { action: 'update', targetEntryId: accepted.entryId, baseRevision: accepted.revision }
    await propose(partner, [{ ...target, reason: 'Chases need energy', entry: { kind: 'visual_directive', title: 'Handheld only in chase scenes', statement: 'Handheld for chases and fights' } }])
    await propose(rival, [{ ...target, reason: 'Fights stay locked off', entry: { kind: 'visual_directive', title: 'Handheld only in chase scenes', statement: 'Handheld for chases; tripod for fights' } }])
    const pair = library().getByRole('group', { name: 'These suggestions change the same thing. Pick one, or reject all.', exact: true })
    await expect.poll(() => pair.getByRole('article').count()).toBe(2)
    await shot('memory-conflict-dark.png')
    await pair.getByRole('article').filter({ hasText: 'Fights stay locked off' }).getByRole('button', { name: 'Accept', exact: true }).click()
    await pair.waitFor({ state: 'detached' })
    expect((await entryNamed('Handheld only in chase scenes'))?.statement).toBe('Handheld for chases; tripod for fights')
    // The losing side is no longer a conflict; the author can still reject it
    const loser = library().getByRole('article', { name: /suggests: Handheld only in chase scenes$/ }).filter({ hasText: 'Chases need energy' })
    await loser.getByRole('button', { name: 'Reject', exact: true }).click()
    await loser.getByRole('textbox', { name: 'Reason (optional)', exact: true }).waitFor()
    await loser.getByRole('button', { name: 'Reject', exact: true }).click()
    await loser.waitFor({ state: 'detached' })
    expect((await proposals()).find(item => item.reason === 'Chases need energy')?.status).toBe('rejected')
    expect(await proposals('open')).toEqual([])
    await expect.poll(() => tab(/^Memory/).textContent()).toBe('Memory')

    // A draft written against one version never lands on a newer one: the target changes while the editor is open
    const current = (await entryNamed('Handheld only in chase scenes'))!
    await propose(partner, [{ action: 'update', targetEntryId: current.entryId, baseRevision: current.revision, reason: 'Night chases too', entry: { kind: 'visual_directive', title: 'Handheld only in chase scenes', statement: 'Handheld for every chase, day or night' } }])
    const raced = library().getByRole('article', { name: /suggests: Handheld only in chase scenes$/ })
    await raced.getByRole('button', { name: 'Edit first', exact: true }).click()
    await raced.getByLabel('Title', { exact: true }).fill('Handheld in chases, day or night')
    await admin.call('memory.update', { requestId: rid(), entryId: current.entryId, expectedRevision: current.revision, edits: { statement: 'Tripod everywhere from now on' } })
    await expect.poll(() => raced.locator('.memory-proposal-current').textContent()).toContain('Tripod everywhere from now on')
    await raced.getByRole('button', { name: 'Save and accept', exact: true }).click()
    await library().getByText('The entry just changed. It’s been refreshed; take another look.', { exact: true }).waitFor()
    expect((await entryNamed('Handheld only in chase scenes'))?.statement).toBe('Tripod everywhere from now on')
    // Having been told, the author accepts their draft over the version now shown
    await raced.getByRole('button', { name: 'Save and accept', exact: true }).click()
    await card('Handheld in chases, day or night').waitFor()
    expect((await entryNamed('Handheld in chases, day or night'))?.statement).toBe('Handheld for every chase, day or night')
  })

  it('names the entries to move when always-loaded memory is full', async () => {
    await openMemory()
    let created = 0
    for (; created < 200; created++) {
      try {
        await admin.call('memory.create', { requestId: rid(), status: 'pinned', locked: true, entry: { kind: 'world_rule', title: `Rule ${String(created).padStart(3, '0')} keeps the harbor district lit by sodium lamps every night`, statement: 'Filler' } })
      } catch (error) {
        expect(error).toMatchObject({ data: { reason: 'memory.prefix_full' } })
        break
      }
    }
    expect(created).toBeLessThan(200)
    // Locked, so Tier A cannot quietly demote it to make room; the author has to choose what moves
    await admin.call('memory.create', { requestId: rid(), locked: true, entry: { kind: 'world_rule', title: 'The ferry never runs at dawn', statement: 'No dawn ferries' } })
    await card('The ferry never runs at dawn').getByRole('button', { name: 'Keep always loaded', exact: true }).click()
    const alert = library().getByRole('alert').filter({ hasText: 'Always-loaded memory is full.' })
    await alert.waitFor()
    await shot('memory-prefix-full-dark.png')
    await alert.getByRole('button', { name: /^Move to on demand: Rule 000/ }).click()
    await alert.waitFor({ state: 'detached' })
    await card('The ferry never runs at dawn').getByRole('button', { name: 'Keep always loaded', exact: true }).click()
    await expect.poll(async () => (await entryNamed('The ferry never runs at dawn'))?.status).toBe('pinned')
  })

  it('asks the author to confirm imported memory and exports MEMORY.md as a download', async () => {
    await admin.call('memory.create', { requestId: rid(), entry: { kind: 'decision_log', title: 'Night palette, revised', statement: 'Teal shadows, amber practicals' } })
    await admin.call('memory.create', { requestId: rid(), entry: { kind: 'visual_directive', title: 'Handheld in chases, day or night', statement: 'Handheld for every chase, day or night' } })
    // An imported project arrives without a confirmation row
    daemon.spaces.get(projectId)!.db.delete(s.memoryState).run()
    await page.reload()
    await page.locator('.react-flow__pane').waitFor()
    await openMemory()
    const banner = library().getByRole('region', { name: 'This memory came with an imported project', exact: true })
    await banner.waitFor()
    expect((await admin.call('memory.list', { limit: 1 })).state.confirmed).toBe(false)
    await shot('memory-import-banner-dark.png')
    await banner.getByRole('button', { name: 'Confirm project memory', exact: true }).click()
    await banner.waitFor({ state: 'detached' })
    expect((await admin.call('memory.list', { limit: 1 })).state.confirmed).toBe(true)

    const download = page.waitForEvent('download')
    await library().getByRole('button', { name: 'More memory actions', exact: true }).click()
    await library().getByRole('menuitem', { name: 'Export MEMORY.md', exact: true }).click()
    const file = await download
    expect(file.suggestedFilename()).toMatch(/\.md$/)
    const text = readFileSync((await file.path())!, 'utf8')
    expect(text).toContain('Handheld in chases, day or night')
    // The export uses the Memory tab's words, not stored enums
    expect(text).toContain('· on demand')
    expect(text).not.toMatch(/· (active|pinned|cold)\b/)
    expect(text).toContain('Night palette, revised')
  })

  it('shows the tabs in Chinese with the same keyboard behaviour', async () => {
    const zh = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    try {
      zh.setDefaultTimeout(10_000)
      zh.on('pageerror', error => errors.push(error.message))
      const url = new URL(host.url)
      url.searchParams.set('space', projectId)
      await zh.goto(url.href)
      await zh.locator('.react-flow__pane').waitFor()
      if (await zh.locator('html').getAttribute('lang') !== 'zh-CN') {
        await zh.getByRole('button', { name: 'Settings', exact: true }).click()
        const settings = zh.getByRole('dialog', { name: 'Settings', exact: true })
        await settings.getByRole('button', { name: 'General', exact: true }).click()
        await settings.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN')
        await expect.poll(() => zh.locator('html').getAttribute('lang')).toBe('zh-CN')
        await zh.getByRole('button', { name: '关闭设置', exact: true }).click()
      }
      const panel = zh.getByRole('complementary', { name: '资产库', exact: true })
      if (!await panel.isVisible()) await zh.getByRole('button', { name: '资产库', exact: true }).click()
      const names = await panel.getByRole('tab').allTextContents()
      expect(names.slice(0, 2)).toEqual(['素材', '设定'])
      expect(names[2]).toMatch(/^记忆( · \d+ 条待处理)?$/)
      await panel.getByRole('tab', { name: '素材', exact: true }).click()
      await panel.getByRole('tab', { name: '素材', exact: true }).press('ArrowLeft')
      expect(await panel.getByRole('tab', { selected: true }).textContent()).toMatch(/^记忆/)
      await panel.getByRole('button', { name: '新建记忆', exact: true }).first().waitFor()
      await zh.screenshot({ path: join(shots, 'memory-zh-dark.png'), animations: 'disabled' })
    } finally { await zh.close() }
    expect(errors).toEqual([])
  })
})
