import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MethodResult, NodeView } from '@vis/protocol'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { createMockProvider } from '../../../packages/generation/src/index'
import { sessionMessages } from '../../../packages/workbench/ui/src/messages'
import { seriesProjectMessages } from '../../../packages/workbench/ui/src/series-messages'
import { gatherMessages } from '../../../packages/writing/ui/src/gather-messages'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0059 D3 end to end: a manuscript split into episodes is gathered into a new work; the episodes are only read.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const ready = existsSync(chromePath()) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shotDir = process.env.VIS_GATHER_SHOT_DIR
const SERIES = 'Letters in the Fog'
const LONG = 'The harbor bell rings twice before the ferry disappears into the morning fog'
const RENAMED = 'The harbor bell rings once'
const MANUSCRIPT = `# ${LONG}\n\nNobody saw the ferry leave.\n\n# The reply\n\nShe wrote back at dusk.\n\n# The lighthouse\n\nThe lamp was cold.\n`
let dir: string
let daemon: Studiod
let host: WebHost
let link: StudiodLink
let browser: Browser
let page: Page
let seriesId: string
let episodes: { spaceId: string; nodeId: string }[]
const errors: string[] = []
const rid = () => crypto.randomUUID()

const shot = async (name: string, target = page) => { if (shotDir) await target.screenshot({ path: join(shotDir, name), animations: 'disabled' }) }
const works = () => daemon.spaces.list().filter(space => space.kind === 'work')
const dialog = (target = page, locale: Locale = 'en') => target.getByRole('dialog', { name: messagesFor(gatherMessages, locale).title, exact: true })
const title = (episode: string) => dialog().getByRole('textbox', { name: `Chapter title: ${episode}`, exact: true })
const include = (text: string) => dialog().getByRole('checkbox', { name: `Include: ${text}`, exact: true })
const create = () => dialog().getByRole('button', { name: 'Create work', exact: true })
const bodyOf = (node: NodeView) => { const content = node.slots.find(slot => slot.slotKey === 'main')?.content; return content?.type === 'text' ? content.body : '' }
const chapters = async (workId: string) => {
  await link.call('events.subscribe', { spaceId: workId })
  const outline = await link.call('writing.outline', {}) as { chapters: { nodeId: string; title: string }[] }
  const nodes = (await link.call('canvas.get', {})).nodes as NodeView[]
  return outline.chapters.map(chapter => [chapter.title, bodyOf(nodes.find(node => node.nodeId === chapter.nodeId)!)])
}
async function heading(target = page, locale: Locale = 'en') {
  const m = messagesFor(sessionMessages, locale)
  await target.getByRole('button', { name: m.switchProject, exact: true }).click()
  const menu = target.getByRole('menu', { name: m.project, exact: true })
  await menu.getByRole('tab', { name: m.projectsTab, exact: true }).click()
  return menu.getByRole('group', { name: SERIES, exact: true })
}
const gatherButton = async (target = page, locale: Locale = 'en') => (await heading(target, locale)).getByRole('menuitem', { name: `${messagesFor(seriesProjectMessages, locale).gather} ${SERIES}`, exact: true })
async function openDialog() {
  await (await gatherButton()).click()
  await dialog().getByText('Episode texts', { exact: true }).waitFor()
}

describe.skipIf(!ready)('Gather a series into a work', () => {
  beforeAll(async () => {
    if (shotDir) mkdirSync(shotDir, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-gather-e2e-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir: dir, studiodVersion: 'gather-e2e', runtimes: {}, secretStore: createMemorySecretStore(), providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' } } })
    link = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    // The manuscript project joins the series as episode 9; its chapters become episodes 1 to 3
    const manuscriptId = daemon.spaces.create('Full manuscript').spaceId
    await link.call('events.subscribe', { spaceId: manuscriptId })
    const { idMap } = await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'm', kind: 'text', format: 'markdown', content: { text: MANUSCRIPT } }] })
    const cuts = [...MANUSCRIPT.matchAll(/^# (.+)$/gm)].map(match => ({ from: match.index, name: match[1]! }))
    seriesId = (await link.call('series.create', { requestId: rid(), name: SERIES })).seriesId
    await link.call('space.setSeries', { requestId: rid(), spaceId: manuscriptId, series: { seriesId }, episode: 9 })
    const split = await link.call('writing.split', { requestId: rid(), nodeId: idMap.m, expectedRevision: 1,
      chapters: cuts.map((cut, index) => ({ ...cut, to: cuts[index + 1]?.from ?? MANUSCRIPT.length, episode: index + 1 })) }) as MethodResult<'writing.split'>
    expect(split.chapters.map(chapter => chapter.status)).toEqual(['succeeded', 'succeeded', 'succeeded'])
    episodes = split.chapters.map(chapter => ({ spaceId: chapter.spaceId!, nodeId: chapter.nodeId! }))
    await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.delete', nodeId: idMap.m }] })
    // Episode 4 holds only a pinned copy of another work's chapter
    const source = await link.call('writing.createWork', { requestId: rid(), name: 'Sea Stories', source: { kind: 'file', fileName: 'a.md', body: 'Already in a work.' } })
    const copy = await link.call('space.create', { requestId: rid(), name: 'Adapted chapter', series: { seriesId }, episode: 4 })
    await link.call('writing.attach', { projectSpaceId: copy.spaceId, workId: source.workId })
    await link.call('writing.pinChapter', { requestId: rid(), spaceId: copy.spaceId, workId: source.workId, chapterId: source.chapterIds[0] })
    const broken = await link.call('space.create', { requestId: rid(), name: 'Damaged episode', series: { seriesId }, episode: 5 })
    const readSpace = daemon.spaces.readSpace.bind(daemon.spaces)
    vi.spyOn(daemon.spaces, 'readSpace').mockImplementation((spaceId, read) => {
      if (spaceId === broken.spaceId) throw new Error('The database file is damaged')
      return readSpace(spaceId, read)
    })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
    page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`) })
    await page.goto(host.url, { waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'Switch project', exact: true }).waitFor()
  }, 60_000)
  afterAll(async () => {
    await browser?.close(); link?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.restoreAllMocks(); vi.unstubAllEnvs(); if (dir) removeTempDir(dir)
  })

  it.each(['en', 'zh-CN'] as const)('reveals the series actions on focus without covering the name at 1280px (%s)', async locale => {
    const target = await browser.newPage({ locale: locale === 'en' ? 'en-US' : locale, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    try {
      target.setDefaultTimeout(10_000)
      await target.goto(host.url, { waitUntil: 'domcontentloaded' })
      const gather = await gatherButton(target, locale)
      const group = target.getByRole('group', { name: SERIES, exact: true })
      const m = messagesFor(seriesProjectMessages, locale)
      const count = group.getByText(m.episodeCount('6'), { exact: true })
      await count.waitFor()
      const actions = group.locator('.vis-project-series-actions')
      expect(await actions.evaluate(node => getComputedStyle(node).opacity)).toBe('0')
      // The menu starts on the current project; the arrow keys reach the action
      for (let step = 0; step < 20 && !await gather.evaluate(node => node === document.activeElement); step++) await target.keyboard.press('ArrowUp')
      expect(await gather.evaluate(node => getComputedStyle(node).outlineStyle)).toBe('solid')
      await expect.poll(() => actions.evaluate(node => getComputedStyle(node).opacity)).toBe('1')
      expect(await count.isVisible()).toBe(false)
      const remove = group.getByRole('menuitem', { name: `${m.delete} ${SERIES}`, exact: true })
      const [name, first, second, row] = await Promise.all([group.getByText(SERIES, { exact: true }), gather, remove, group.locator('.vis-project-series-heading')].map(async item => (await item.boundingBox())!))
      expect(name!.width).toBeGreaterThan(60)
      expect(name!.x + name!.width).toBeLessThanOrEqual(first!.x)
      expect(first!.x + first!.width).toBeLessThanOrEqual(second!.x)
      expect(second!.x + second!.width).toBeLessThanOrEqual(row!.x + row!.width)
      // Only deleting looks destructive
      const color = (item: typeof gather) => item.evaluate(node => getComputedStyle(node).color)
      expect(await color(gather)).not.toBe(await color(remove))
      await shot(`01-heading-${locale}.png`, target)
      await gather.press('Enter')
      await dialog(target, locale).getByText(messagesFor(gatherMessages, locale).unavailable, { exact: true }).waitFor()
      await shot(`02-dialog-${locale}.png`, target)
      await target.keyboard.press('Escape')
      await dialog(target, locale).waitFor({ state: 'hidden' })
      // Closing returns the keyboard to where the dialog was opened from
      expect(await target.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe(messagesFor(sessionMessages, locale).switchProject)
    } finally { await target.close() }
  })

  it('previews every episode, with source copies unchecked and unreadable or empty episodes labelled', async () => {
    await openDialog()
    expect(await dialog().getByRole('textbox', { name: 'Work name', exact: true }).inputValue()).toBe(SERIES)
    // The full heading, not the node title writing.split cut at 60 units
    expect(await title(LONG).inputValue()).toBe(LONG)
    for (const text of [LONG, 'The reply', 'The lighthouse']) expect(await include(text).isChecked()).toBe(true)
    expect(await include('Sea Stories').isChecked()).toBe(false)
    await dialog().getByText('Copy of Sea Stories', { exact: true }).waitFor()
    await dialog().getByText('Could not be read', { exact: true }).waitFor()
    await dialog().getByText('No text', { exact: true }).waitFor()
    await dialog().getByText(/^3 chapters, \d+ words$/).waitFor()
    await shot('03-dialog.png')

    // Nothing selected, or a blank title, cannot be created
    for (const text of [LONG, 'The reply', 'The lighthouse']) await include(text).uncheck()
    expect(await create().isDisabled()).toBe(true)
    for (const text of [LONG, 'The reply', 'The lighthouse']) await include(text).check()
    await title('The reply').fill(' ')
    expect(await create().isDisabled()).toBe(true)
    await title('The reply').fill('A reply at dusk')
    expect(await create().isEnabled()).toBe(true)
  })

  it('recovers from an episode that left the series, keeping titles and choices, then opens the new work', async () => {
    const before = works().length
    await include('Sea Stories').check()
    // Meanwhile the first episode gets a new heading; its title in the dialog was never edited
    await link.call('events.subscribe', { spaceId: episodes[0]!.spaceId })
    const original = ((await link.call('canvas.get', { nodeIds: [episodes[0]!.nodeId] })).nodes as NodeView[])[0]!
    await link.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setText', slotId: original.slots[0]!.slotId, expectedRevision: 1, body: bodyOf(original).replace(LONG, RENAMED) }] })
    await link.call('space.setSeries', { requestId: rid(), spaceId: episodes[2]!.spaceId, series: null })
    await create().click()
    await dialog().getByRole('alert').getByText('“The lighthouse” can no longer be read', { exact: false }).waitFor()
    expect(works()).toHaveLength(before)
    await shot('04-unavailable.png')
    // In a short window the episode list gives way, so the error and the buttons stay in view
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect.poll(() => dialog().evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0)
    expect(await dialog().locator('.vis-gather-episodes').evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true)
    await page.setViewportSize({ width: 1600, height: 1000 })
    await dialog().getByRole('button', { name: 'Reload preview', exact: true }).click()
    await title('The lighthouse').waitFor({ state: 'detached' })
    expect(await dialog().getByRole('alert').count()).toBe(0)
    expect(await title('The reply').inputValue()).toBe('A reply at dusk')
    // An untouched title follows its text, so the new heading does not end up in the body as well
    expect(await title(LONG).inputValue()).toBe(RENAMED)
    expect(await include('Sea Stories').isChecked()).toBe(true)
    await include('Sea Stories').uncheck()
    await dialog().getByRole('textbox', { name: 'Work name', exact: true }).fill('The Fog Novel')
    await create().click()
    await dialog().waitFor({ state: 'hidden' })

    expect(works()).toHaveLength(before + 1)
    const work = works().find(space => space.name === 'The Fog Novel')!
    await page.getByRole('button', { name: `Open chapter: ${RENAMED}`, exact: true }).waitFor()
    await page.getByRole('button', { name: 'Open chapter: A reply at dusk', exact: true }).waitFor()
    await shot('05-work.png')
    // A heading that became the title left the body; a retitled chapter keeps its heading
    expect(await chapters(work.spaceId)).toEqual([[RENAMED, 'Nobody saw the ferry leave.'], ['A reply at dusk', '# The reply\n\nShe wrote back at dusk.\n\n']])
    await link.call('events.subscribe', { spaceId: episodes[0]!.spaceId })
    const node = ((await link.call('canvas.get', { nodeIds: [episodes[0]!.nodeId] })).nodes as NodeView[])[0]!
    expect([node.slots[0]!.revision, bodyOf(node)]).toEqual([2, `# ${RENAMED}\n\nNobody saw the ferry leave.\n\n`])
  })

  it('retries a lost response without a second work, and makes another one when gathered again', async () => {
    const before = works().length
    await openDialog()
    // The first request reaches the daemon and its answer is lost: the retry must return that same work
    const real = daemon.spaces.create.bind(daemon.spaces)
    const failing = vi.spyOn(daemon.spaces, 'create').mockImplementationOnce(params => { real(params); throw new Error('Connection lost') })
    await create().click()
    await dialog().getByRole('alert').waitFor()
    failing.mockRestore()
    expect(works()).toHaveLength(before + 1)
    await create().click()
    await dialog().waitFor({ state: 'hidden' })
    expect(works()).toHaveLength(before + 1)
    expect((await chapters(works().find(space => space.name === SERIES)!.spaceId)).map(([name]) => name)).toEqual([RENAMED, 'The reply'])
    expect(errors).toEqual([])
  })
})
