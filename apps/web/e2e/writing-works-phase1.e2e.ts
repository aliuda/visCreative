import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Download, type FileChooser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeView } from '@vis/protocol'
import { createMockProvider } from '../../../packages/generation/src/index'
import { printBrowserPath } from '../../../packages/generation/src/print-pdf'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { readZip } from '../../../services/studiod/src/zip'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0059 Phase 1 end to end: a work with chapters, a pinned source copy in a project, exports, and backup and restore.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html')) && !!printBrowserPath()
const shotDir = process.env.VIS_PHASE1_SHOT_DIR
const WORK = '雾中来信 / Letters in the Fog'
const FIRST = ['清晨的雾里，林舟收到一封**没有署名**的信。', 'The letter was *folded twice*.']
const SECOND = ['第二天，信纸上的字迹变了。', 'Nobody in the town remembered writing it.']
const EDIT = '雾散之前，他决定回信。'
let dir: string
let backupDir: string
let daemon: Studiod
let host: WebHost
let workLink: StudiodLink
let projectLink: StudiodLink
let browser: Browser
let page: Page
let projectId: string
let workId: string
const errors: string[] = []
// Set by a test to answer the page's requests out of turn; `reply` sends to the page
type Intercept = { request?(request: { id?: number; method?: string }, reply: (message: object | string) => void): boolean; answer?(message: { id?: number; method?: string }, raw: string, reply: (message: object | string) => void): boolean }
let intercept: Intercept | undefined

const shot = async (name: string) => { if (shotDir) await page.screenshot({ path: join(shotDir, name), animations: 'disabled' }) }
const switcher = () => page.getByRole('button', { name: 'Switch project', exact: true })
const manuscript = () => page.getByRole('textbox', { name: 'Manuscript', exact: true })
const exportDialog = () => page.getByRole('dialog', { name: 'Export chapters', exact: true })
const backupDialog = () => page.getByRole('dialog', { name: 'Backup & restore', exact: true })
const workText = async () => (await workLink.call('writing.export', { chapters: 'all', format: 'text' }) as { text: string }).text
const projectNodes = async (): Promise<NodeView[]> => (await projectLink.call('canvas.get', {})).nodes
const bodyOf = (node: NodeView) => { const content = node.slots.find(slot => slot.slotKey === 'main')?.content; return content?.type === 'text' ? content.body : '' }

async function openFromShelf(shelf: 'Projects' | 'Works', name: string) {
  await switcher().click()
  const menu = page.getByRole('menu', { name: 'Project', exact: true })
  await menu.getByRole('tab', { name: shelf, exact: true }).click()
  await menu.getByRole('menuitem').filter({ has: page.getByText(name, { exact: true }) }).click()
}

/** Clicks a button that opens the system file picker and answers it with a file. */
async function chooseFile(click: () => Promise<void>, path: string) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), click()]) as [FileChooser, unknown]
  await chooser.setFiles(path)
}

/** Type a paragraph per line at the end of the open chapter. */
async function write(lines: readonly string[]) {
  await manuscript().click()
  await page.keyboard.press('Control+End')
  for (const line of lines) {
    await page.keyboard.press('Enter')
    await page.keyboard.insertText(line)
    await page.keyboard.press('Enter')
  }
}

/** Restores a file through the Works shelf's own menu item. */
async function restoreFromShelf(path: string) {
  await switcher().click()
  const menu = page.getByRole('menu', { name: 'Project', exact: true })
  await menu.getByRole('tab', { name: 'Works', exact: true }).click()
  await chooseFile(() => menu.getByRole('menuitem', { name: 'Restore from backup…', exact: true }).click(), path)
}
const backupFile = () => join(backupDir, readdirSync(backupDir).find(name => name.endsWith('.visworkbackup'))!)
const restoreFailure = () => page.getByText(/^Restore from a backup file failed: /)

async function download(format: 'Markdown' | 'Word document (DOCX)' | 'Printable PDF'): Promise<{ name: string; bytes: Buffer }> {
  await exportDialog().getByRole('radio', { name: format, exact: true }).check()
  const [file] = await Promise.all([page.waitForEvent('download', { timeout: 60_000 }), exportDialog().getByRole('button', { name: 'Export', exact: true }).click()]) as [Download, unknown]
  const path = await file.path()
  return { name: file.suggestedFilename(), bytes: readFileSync(path) }
}

describe.skipIf(!ready)('Writing works, Phase 1 journey', () => {
  beforeAll(async () => {
    if (shotDir) mkdirSync(shotDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-works-e2e-'))
    backupDir = join(dir, 'chosen-backups')
    mkdirSync(backupDir)
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'works-e2e', runtimes: {}, secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } } })
    projectId = daemon.spaces.create('Seed project').spaceId
    projectLink = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await projectLink.call('events.subscribe', { spaceId: projectId })
    workLink = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, acceptDownloads: true })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
    page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`) })
    // The web host would ask studiod to show a system folder dialog; the test answers it with its own folder
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
      const server = route.connectToServer()
      const reply = (message: object | string) => route.send(typeof message === 'string' ? message : JSON.stringify(message))
      server.onMessage(message => {
        if (!intercept?.answer?.(JSON.parse(String(message)), String(message), reply)) route.send(message)
      })
      route.onMessage(message => {
        const request = JSON.parse(String(message)) as { id?: number; method?: string }
        if (intercept?.request?.(request, reply)) return
        if (request.method !== 'fs.pickDirectory') { server.send(message); return }
        route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { path: backupDir, cancelled: false, unsupported: false } }))
      })
    })
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await switcher().waitFor()
  }, 60_000)
  afterAll(async () => {
    await browser?.close(); workLink?.close(); projectLink?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  it('creates a work from the Works shelf and writes two chapters', async () => {
    await switcher().click()
    const menu = page.getByRole('menu', { name: 'Project', exact: true })
    await menu.getByRole('tab', { name: 'Works', exact: true }).click()
    await menu.getByRole('menuitem', { name: '＋ New work', exact: true }).click()
    const create = page.getByRole('dialog', { name: 'New work', exact: true })
    // A blank work is the default: a name and Enter are enough
    expect(await create.getByRole('radio', { name: 'Blank work', exact: true }).isChecked()).toBe(true)
    await create.getByRole('textbox', { name: 'Work name', exact: true }).fill(WORK)
    await page.keyboard.press('Enter')
    await create.waitFor({ state: 'hidden' })
    await expect.poll(() => daemon.spaces.list().find(space => space.kind === 'work')?.name).toBe(WORK)
    workId = daemon.spaces.list().find(space => space.kind === 'work')!.spaceId
    await workLink.call('events.subscribe', { spaceId: workId })

    // An empty work says so once in the list, and invites the first chapter in the page
    await page.getByRole('heading', { name: 'Begin with the first chapter', exact: true }).waitFor()
    expect(await page.getByText('No chapters yet', { exact: true }).count()).toBe(1)
    // The page's own button follows the list's
    await page.getByRole('button', { name: '＋ Add chapter', exact: true }).last().click()
    await page.getByRole('button', { name: 'Open chapter: Chapter 1', exact: true }).waitFor()
    await manuscript().waitFor()
    await write(FIRST)
    await page.getByRole('button', { name: '＋ Add chapter', exact: true }).click()
    await page.getByRole('button', { name: 'Open chapter: Chapter 2', exact: true }).waitFor()
    // Adding a chapter saves the first and opens the new one
    await expect.poll(async () => (await manuscript().innerText()).includes('林舟')).toBe(false)
    await write(SECOND)
    // Saved: the work's own text, in chapter order, holds both chapters
    await expect.poll(workText, { timeout: 10_000 }).toContain(SECOND[1])
    const saved = await workText()
    expect(saved).toContain('清晨的雾里，林舟收到一封没有署名的信。')
    expect(saved).toContain('The letter was folded twice.')
    expect(saved.indexOf('林舟')).toBeLessThan(saved.indexOf('第二天'))
    // One header bar: no adaptations until a project adapts the chapter, no page eyebrow, no Preamble, one word count
    expect(await page.getByText('Adapted in', { exact: true }).count()).toBe(0)
    expect(await page.getByText('No project adapts this chapter yet.', { exact: true }).count()).toBe(0)
    expect(await page.getByText('Writing page', { exact: true }).count()).toBe(0)
    expect(await page.getByText('Preamble', { exact: true }).count()).toBe(0)
    expect(await page.getByText(/ words in (document|chapter)$/).count()).toBe(0)
    await page.getByRole('button', { name: 'Break into shots in…', exact: true }).waitFor()
    await shot('01-work-editor.png')
  }, 60_000)

  it('pins chapter 1 into a project, then compares and refreshes the copy after an edit', async () => {
    const outline = await workLink.call('writing.outline', {}) as { chapters: { nodeId: string; title: string }[] }
    const chapter1 = outline.chapters.find(chapter => chapter.title === 'Chapter 1')!
    await projectLink.call('writing.attach', { projectSpaceId: projectId, workId })
    const pinned = await projectLink.call('writing.pinChapter', { requestId: crypto.randomUUID(), spaceId: projectId, workId, chapterId: chapter1.nodeId }) as { nodeId: string; sourceRevision: number }

    // The author edits chapter 1 in the work
    await page.getByRole('button', { name: 'Open chapter: Chapter 1', exact: true }).click()
    await expect.poll(async () => (await manuscript().innerText()).includes('林舟')).toBe(true)
    await write([EDIT])
    await expect.poll(workText, { timeout: 10_000 }).toContain(EDIT)

    // In the project the copy is marked as a read-only source copy with newer text in the work
    await openFromShelf('Projects', 'Seed project')
    await page.getByRole('button', { name: 'Fit canvas', exact: true }).click()
    await page.getByText(`Source copy · v${pinned.sourceRevision}`).waitFor()
    await page.getByText(/^Newer text in work \(v\d+ → v\d+\)$/).waitFor({ timeout: 15_000 })
    // A copy has no inline editing: the card offers Compare and Edit in work instead
    await page.getByRole('button', { name: 'Edit in work', exact: true }).waitFor()
    expect(bodyOf((await projectNodes()).find(node => node.nodeId === pinned.nodeId)!)).not.toContain(EDIT)
    await page.getByRole('button', { name: 'Compare', exact: true }).click()
    const compare = page.getByRole('dialog', { name: 'Compare source: Chapter 1', exact: true })
    await compare.getByText(/^Copy v\d+ → work v\d+$/).first().waitFor()
    await compare.getByText(EDIT).first().waitFor()
    await shot('02-pinned-compare.png')
    // No shot quotes the copy, so there is nothing to move: one pin action and no move action
    expect(await compare.getByRole('button', { name: /^Move \d+ shots?/ }).count()).toBe(0)
    expect(await compare.getByRole('button', { name: /^Pin v\d+ only$/ }).count()).toBe(0)
    await compare.getByRole('button', { name: /^Pin v\d+ as a new copy$/ }).click()
    await compare.getByText(/^Pinned v\d+ as a new copy on the canvas\. The old copy stays unchanged\.$/).waitFor()
    expect(await compare.getByRole('button', { name: /^Move \d+ shots?/ }).count()).toBe(0)
    await expect.poll(async () => (await projectNodes()).some(node => node.nodeId !== pinned.nodeId && bodyOf(node).includes(EDIT))).toBe(true)
    // The old copy keeps the text it was pinned with
    expect(bodyOf((await projectNodes()).find(node => node.nodeId === pinned.nodeId)!)).not.toContain(EDIT)
    await compare.getByRole('button', { name: 'Close', exact: true }).click()
    await compare.waitFor({ state: 'hidden' })
  }, 60_000)

  it('exports Markdown, DOCX and a printable PDF of the whole work', async () => {
    await openFromShelf('Works', WORK)
    await page.getByRole('button', { name: 'Open chapter: Chapter 1', exact: true }).click()
    // The pinned chapter names its project inline in the header
    await page.getByRole('button', { name: 'Open project Seed project', exact: true }).waitFor()
    expect(await page.getByText('Adapted in', { exact: true }).count()).toBe(1)
    await page.getByRole('button', { name: 'Export…', exact: true }).click()
    await exportDialog().waitFor()
    await exportDialog().getByRole('radio', { name: 'Whole work', exact: true }).check()
    // Formatting is folded away until asked for, and the print view waits for a PDF that could not be made
    const titles = exportDialog().getByRole('checkbox', { name: 'Use chapter titles as headings', exact: true })
    expect(await titles.isVisible()).toBe(false)
    await shot('03-export-dialog.png')
    await exportDialog().getByText('Formatting options', { exact: true }).click()
    await titles.waitFor()
    expect(await titles.isChecked()).toBe(true)
    await exportDialog().getByRole('radio', { name: 'Printable PDF', exact: true }).check()
    expect(await exportDialog().getByRole('button', { name: 'Open print view', exact: true }).count()).toBe(0)
    await shot('03b-export-formatting.png')

    const md = await download('Markdown')
    expect(md.name.endsWith('.md')).toBe(true)
    const markdown = md.bytes.toString('utf8')
    expect(markdown).toContain('# Chapter 1')
    expect(markdown).toContain('**没有署名**')
    expect(markdown).toContain(EDIT)
    expect(markdown.indexOf('# Chapter 1')).toBeLessThan(markdown.indexOf('# Chapter 2'))

    const docx = await download('Word document (DOCX)')
    expect(docx.name.endsWith('.docx')).toBe(true)
    expect(docx.bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true)
    const parts = readZip(docx.bytes)
    for (const part of ['[Content_Types].xml', 'word/document.xml', 'word/styles.xml']) expect(parts.map(entry => entry.path)).toContain(part)
    const document = parts.find(entry => entry.path === 'word/document.xml')!.data.toString('utf8')
    expect(document).toContain('第二天，信纸上的字迹变了。')
    expect(document).toContain(EDIT)

    const pdf = await download('Printable PDF')
    expect(pdf.name.endsWith('.pdf')).toBe(true)
    expect(pdf.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(pdf.bytes.length).toBeGreaterThan(1000)
    await exportDialog().getByRole('button', { name: 'Close', exact: true }).click()
    await exportDialog().waitFor({ state: 'hidden' })
  }, 120_000)

  it('backs the work up to a folder and restores it as a new work with both chapters', async () => {
    await page.getByRole('button', { name: 'Backup & restore…', exact: true }).click()
    await backupDialog().waitFor()
    await backupDialog().getByRole('button', { name: 'Back up to a folder…', exact: true }).click()
    await backupDialog().getByText(/^Saved to .+\.visworkbackup$/).waitFor({ timeout: 30_000 })
    const files = readdirSync(backupDir).filter(name => name.endsWith('.visworkbackup'))
    expect(files).toHaveLength(1)
    // One pick restores: no path to type
    await chooseFile(() => backupDialog().getByRole('button', { name: 'Choose backup file (.visworkbackup)…', exact: true }).click(), join(backupDir, files[0]!))
    await backupDialog().getByText(/^Restored as the new work “.+”\.$/).waitFor({ timeout: 30_000 })
    await shot('04-backup-dialog.png')
    const restored = daemon.spaces.list().filter(space => space.kind === 'work' && space.spaceId !== workId)
    expect(restored).toHaveLength(1)
    await backupDialog().getByRole('button', { name: `Open ${restored[0]!.name}`, exact: true }).click()
    await backupDialog().waitFor({ state: 'hidden' })
    await expect.poll(async () => (await switcher().innerText()).includes(restored[0]!.name)).toBe(true)
    await page.getByRole('button', { name: 'Open chapter: Chapter 1', exact: true }).waitFor()
    await page.getByRole('button', { name: 'Open chapter: Chapter 2', exact: true }).waitFor()
    await expect.poll(async () => (await manuscript().innerText()).includes('林舟')).toBe(true)
    const copyLink = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    try {
      await copyLink.call('events.subscribe', { spaceId: restored[0]!.spaceId })
      const text = (await copyLink.call('writing.export', { chapters: 'all', format: 'text' }) as { text: string }).text
      expect(text).toContain(EDIT)
      expect(text).toContain(SECOND[1])
    } finally { copyLink.close() }
    // The copy is a new work: no project adapts its chapters yet
    expect(await page.getByText('Adapted in', { exact: true }).count()).toBe(0)
  }, 90_000)

  it('restores a backup from the Works shelf and opens it', async () => {
    const before = new Set(daemon.spaces.list().map(space => space.spaceId))
    await restoreFromShelf(backupFile())
    await expect.poll(() => daemon.spaces.list().filter(space => space.kind === 'work' && !before.has(space.spaceId)).length, { timeout: 30_000 }).toBe(1)
    const added = daemon.spaces.list().find(space => space.kind === 'work' && !before.has(space.spaceId))!
    await expect.poll(async () => (await switcher().innerText()).includes(added.name), { timeout: 15_000 }).toBe(true)
    await page.getByRole('button', { name: 'Open chapter: Chapter 2', exact: true }).waitFor()
    await page.getByText(`Restored as the new work “${added.name}”.`, { exact: true }).waitFor()
    await shot('05-shelf-restore.png')
    expect(errors).toEqual([])
  }, 90_000)

  it('opens a restored work when a change notice makes the page read the project list again', async () => {
    const before = new Set(daemon.spaces.list().map(space => space.spaceId))
    const reads: number[] = []
    const answers = new Map<number, string>()
    intercept = {
      // The page's read after the restore gets company: a change notice starts a second read before the first answers
      request: (request, reply) => {
        if (request.method === 'space.list' && reads.push(request.id!) === 1) reply({ jsonrpc: '2.0', method: 'events.spacesChanged', params: {} })
        return false
      },
      // The daemon's own notice travels apart from the upload's answer, so only the one above decides the order
      answer: (message, raw, reply) => {
        if (message.method === 'events.spacesChanged') return true
        if (!reads.includes(message.id!)) return false
        answers.set(message.id!, raw)
        if (answers.size === 2) for (const id of reads) reply(answers.get(id)!)
        return answers.size <= 2
      },
    }
    try {
      await restoreFromShelf(backupFile())
      await expect.poll(() => answers.size, { timeout: 30_000 }).toBe(2)
      const added = daemon.spaces.list().find(space => space.kind === 'work' && !before.has(space.spaceId))!
      await page.getByText(`Restored as the new work “${added.name}”.`, { exact: true }).waitFor()
      await expect.poll(() => new URL(page.url()).searchParams.get('space')).toBe(added.spaceId)
      await expect.poll(async () => (await switcher().innerText()).includes(added.name)).toBe(true)
      await page.getByRole('button', { name: 'Open chapter: Chapter 2', exact: true }).waitFor()
      expect(await restoreFailure().count()).toBe(0)
      expect(errors).toEqual([])
    } finally { intercept = undefined }
  }, 90_000)

  it('says a restored work could not be opened, not that the restore failed', async () => {
    const before = new Set(daemon.spaces.list().map(space => space.spaceId))
    intercept = { request: (request, reply) => {
      if (request.method !== 'events.subscribe') return false
      reply({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Connection lost', data: { code: 'unavailable' } } })
      return true
    } }
    try {
      await restoreFromShelf(backupFile())
      await page.getByText(/^Switch project failed: /).waitFor({ timeout: 30_000 })
      const added = daemon.spaces.list().find(space => space.kind === 'work' && !before.has(space.spaceId))!
      await page.getByText(`Restored as the new work “${added.name}”.`, { exact: true }).waitFor()
      expect(await restoreFailure().count()).toBe(0)
    } finally { intercept = undefined }
  }, 90_000)

  it('says so when a restore really fails', async () => {
    const count = daemon.spaces.list().length
    const broken = join(dir, 'broken.visworkbackup')
    writeFileSync(broken, 'not a backup')
    await page.reload({ waitUntil: 'domcontentloaded' })
    // The page takes the focus once its text is there, which closes a menu opened earlier
    await manuscript().waitFor()
    await expect.poll(() => manuscript().evaluate(element => element.contains(document.activeElement))).toBe(true)
    await restoreFromShelf(broken)
    await restoreFailure().waitFor({ timeout: 30_000 })
    expect(await page.getByText(/^Restored as the new work /).count()).toBe(0)
    expect(daemon.spaces.list()).toHaveLength(count)
  }, 60_000)
})
