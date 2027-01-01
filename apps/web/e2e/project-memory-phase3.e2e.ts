import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MemoryEntryView, MemoryStateView, MethodResult, WorkItemView } from '@vis/protocol'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { memoryMessages } from '../../../packages/library/ui/src/memory/messages'
import { libraryShellMessages } from '../../../packages/library/ui/src/messages'
import { habitDraftMessages, sessionMessages } from '../../../packages/workbench/ui/src/messages'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { mySkillsMessages, settingsMessages, workingHabitsMessages } from '../src/client/messages'
import { chromePath, removeTempDir } from './platform'

// RFC 0057 Phase 3 UI: Settings > Working habits (author CRUD, Agent drafts from the transcript, the shared budget in the
// Memory tab), series memory in the Memory tab (use, compare and update, reset, publish with both conflict choices) and a
// skill draft composed from memory. Copy comes from the dictionaries, so one flow runs in both languages.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const shots = join(tmpdir(), 'shots')
const SERIES = 'Harbor tales'
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let episodeOne: string
let episodeTwo: string
const errors: string[] = []
const rid = () => crypto.randomUUID()
// A fake key shape the secret detector must catch, assembled at run time; never a real credential
const fakeKey = () => ['sk', 'e2e'.padEnd(24, 'x')].join('-')
const copy = (locale: Locale) => ({
  memory: messagesFor(memoryMessages, locale), shell: messagesFor(libraryShellMessages, locale), habits: messagesFor(workingHabitsMessages, locale),
  card: messagesFor(habitDraftMessages, locale), settings: messagesFor(settingsMessages, locale), skills: messagesFor(mySkillsMessages, locale), session: messagesFor(sessionMessages, locale),
})
const short = (text: string) => text.length > 40 ? `${text.slice(0, 39)}…` : text
const shot = (name: string) => page.screenshot({ path: join(shots, name), animations: 'disabled' })

/** Admin calls act on the subscribed project; series steps switch between the two episodes. */
async function inProject<T>(spaceId: string, work: () => Promise<T>): Promise<T> {
  await admin.call('events.subscribe', { spaceId })
  try { return await work() } finally { await admin.call('events.subscribe', { spaceId: episodeOne }) }
}
const entries = async (): Promise<MemoryEntryView[]> => (await admin.call('memory.list', { limit: 200 })).items
const entryNamed = async (title: string) => (await entries()).find(entry => entry.title === title)!
const memoryState = async (): Promise<MemoryStateView> => (await admin.call('memory.list', { limit: 1 })).state
const habitList = (): Promise<MethodResult<'habit.list'>> => admin.call('habit.list', {})
const create = (title: string, statement: string, status?: 'pinned') => admin.call('memory.create', { requestId: rid(), entry: { kind: 'decision_log', title, statement, rationale: '' }, ...(status ? { status } : {}) }) as Promise<MemoryEntryView>
const edit = async (title: string, statement: string) => {
  const entry = await entryNamed(title)
  return admin.call('memory.update', { requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision, edits: { statement } })
}
const publish = async (title: string) => {
  const entry = await entryNamed(title)
  return admin.call('memory.publish', { requestId: rid(), entryId: entry.entryId, expectedRevision: entry.revision }) as Promise<{ seriesMemoryId: string; seriesRevision: number }>
}
/** Edit episode two's copy and publish it, moving the series on. */
const publishFromTwo = (title: string, statement: string) => inProject(episodeTwo, async () => { await edit(title, statement); return publish(title) })

async function open(spaceId: string) {
  const url = new URL(host.url)
  url.searchParams.set('space', spaceId)
  await page.goto(url.href)
  await page.locator('.react-flow__pane').waitFor()
}
/** The language is an app setting, so a switch holds for every later page until switched back. */
async function setLanguage(locale: Locale) {
  const lang = locale === 'en' ? 'en' : 'zh-CN'
  if ((await page.locator('html').getAttribute('lang'))?.startsWith(lang === 'en' ? 'en' : 'zh')) return
  const current = copy(locale === 'en' ? 'zh-CN' : 'en')
  await page.getByRole('button', { name: current.settings.settingsTitle, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: current.settings.settingsTitle, exact: true })
  const language = current.settings.settingsLanguage
  await dialog.getByRole('button', { name: current.settings.settingsGeneral, exact: true }).click()
  await dialog.getByRole('combobox', { name: language, exact: true }).selectOption(locale === 'en' ? 'en' : 'zh-CN')
  await expect.poll(async () => (await page.locator('html').getAttribute('lang'))?.slice(0, 2)).toBe(lang.slice(0, 2))
  await page.getByRole('button', { name: copy(locale).settings.settingsClose, exact: true }).click()
}
function ui(locale: Locale) {
  const c = copy(locale)
  const library = () => page.getByRole('complementary', { name: c.shell.library, exact: true })
  const settings = () => page.getByRole('dialog', { name: c.settings.settingsTitle, exact: true })
  const habits = () => settings().getByRole('region', { name: c.habits.title, exact: true })
  const card = (title: string) => library().getByRole('article', { name: title, exact: true })
  const tab = () => library().getByRole('tab', { name: new RegExp(`^${c.memory.tab}`) })
  return {
    c, library, settings, habits, card, tab,
    dialog: (name: string) => page.getByRole('dialog', { name, exact: true }),
    async memory() {
      if (!await library().isVisible()) await page.getByRole('button', { name: c.shell.library, exact: true }).click()
      if (await tab().getAttribute('aria-selected') !== 'true') await tab().click()
    },
    async menu(title: string) {
      await card(title).getByRole('button', { name: c.memory.actions(title), exact: true }).click()
      return library().getByRole('menu', { name: c.memory.actions(title), exact: true })
    },
    async openHabits() {
      if (!await settings().isVisible()) await page.getByRole('button', { name: c.settings.settingsTitle, exact: true }).click()
      await settings().getByRole('button', { name: c.habits.title, exact: true }).click()
      await habits().waitFor()
    },
    async closeSettings() {
      await settings().getByRole('button', { name: c.settings.settingsClose, exact: true }).click()
      await settings().waitFor({ state: 'hidden' })
    },
  }
}
async function agentSays(sessionId: string, text: string, reply: string) {
  const before = (await admin.call('session.getTranscript', { sessionId })).items.length
  await admin.call('session.sendMessage', { requestId: rid(), sessionId, text, refs: [] })
  await expect.poll(async () => (await admin.call('session.getTranscript', { sessionId })).items.slice(before).some(item =>
    item.kind === 'assistant_text' && String(item.payload.text).startsWith(reply)), { timeout: 20_000 }).toBe(true)
  await expect.poll(async () => (await admin.call('session.list')).sessions.find(session => session.sessionId === sessionId)?.activeTurnId ?? null, { timeout: 20_000 }).toBeNull()
}

describe.skipIf(!ready)('Project memory, Phase 3 UI', () => {
  beforeAll(async () => {
    mkdirSync(shots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-project-memory-p3-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'project-memory-p3-e2e',
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) },
      providers: [], defaults: {}, secretStore: createMemorySecretStore(),
    })
    episodeOne = daemon.spaces.create('Episode one').spaceId
    episodeTwo = daemon.spaces.create('Episode two').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    const joined = await admin.call('space.setSeries', { requestId: rid(), spaceId: episodeOne, series: { name: SERIES } })
    await admin.call('space.setSeries', { requestId: rid(), spaceId: episodeTwo, series: { seriesId: joined.series!.seriesId } })
    await admin.call('events.subscribe', { spaceId: episodeOne })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
  })
  afterEach(async ({ task }) => {
    if (!page) return
    if (task.result?.state === 'fail') await shot(`project-memory-p3-failure-${task.name.slice(0, 24).replace(/\W+/g, '-')}.png`)
    // A failed step can leave a dialog open; the next test starts from the canvas
    for (let i = 0; i < 3 && await page.locator('dialog[open]').count(); i++) await page.keyboard.press('Escape')
  })
  afterAll(async () => {
    await page?.close()
    await browser?.close()
    admin?.close()
    await host?.close()
    await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  for (const locale of ['en', 'zh-CN'] as const) {
    it(`keeps Working habits as the author's own: CRUD, the budget, Agent drafts from the transcript and the secret refusal (${locale})`, async () => {
      const { c, habits, openHabits, closeSettings, settings, memory, library } = ui(locale)
      const tag = locale === 'en' ? 'en' : 'zh'
      await open(episodeOne)
      await setLanguage(locale)
      for (const habit of (await habitList()).habits) await admin.call('habit.delete', { requestId: rid(), habitId: habit.habitId, expectedRevision: habit.revision })
      await openHabits()
      // Honest about scope, and nothing provider-related in this section
      await habits().getByText(c.habits.scope, { exact: true }).waitFor()
      await settings().getByText(c.habits.empty, { exact: true }).waitFor()
      const meter = habits().getByRole('meter', { name: c.habits.budgetLabel, exact: true })
      expect(await meter.getAttribute('aria-valuenow')).toBe('0')

      // Create, with the live counter
      const first = locale === 'en' ? 'Report in English, briefly, with the result first' : '用中文汇报，先说结果，再说过程'
      await habits().getByRole('button', { name: c.habits.create, exact: true }).click()
      const editor = habits().getByRole('group', { name: c.habits.newTitle, exact: true })
      await editor.getByRole('combobox', { name: c.habits.category, exact: true }).selectOption('reporting')
      await editor.getByRole('textbox', { name: c.habits.text, exact: true }).fill(first)
      await editor.getByText(c.habits.counter(String(first.length), '280'), { exact: true }).waitFor()
      await editor.getByRole('button', { name: c.habits.save, exact: true }).click()
      await habits().getByText(c.habits.statusSaved, { exact: true }).waitFor()
      const saved = habits().getByRole('list', { name: c.habits.savedList, exact: true })
      await saved.getByText(first, { exact: true }).waitFor()
      await expect.poll(async () => Number(await meter.getAttribute('aria-valuenow'))).toBeGreaterThan(0)
      expect((await habitList()).habits.map(habit => [habit.category, habit.text])).toEqual([['reporting', first]])

      // Secret-looking text is refused and nothing is saved
      await habits().getByRole('button', { name: c.habits.create, exact: true }).click()
      await editor.getByRole('textbox', { name: c.habits.text, exact: true }).fill(`Use ${fakeKey()}`)
      await editor.getByRole('button', { name: c.habits.save, exact: true }).click()
      await habits().getByRole('alert').filter({ hasText: c.habits.secretLike }).waitFor()
      expect((await habitList()).habits).toHaveLength(1)
      page.once('dialog', dialog => void dialog.accept())
      await editor.getByRole('button', { name: c.habits.cancel, exact: true }).click()

      // Edit carries the revision; the edit lands and the budget rereads
      const reworded = `${first}${locale === 'en' ? ', in one paragraph' : '，一段话说完'}`
      await saved.getByRole('button', { name: c.habits.editName(short(first)), exact: true }).click()
      const editing = habits().getByRole('group', { name: c.habits.editTitle, exact: true })
      await editing.getByRole('textbox', { name: c.habits.text, exact: true }).fill(reworded)
      await editing.getByRole('button', { name: c.habits.save, exact: true }).click()
      await saved.getByText(reworded, { exact: true }).waitFor()
      expect((await habitList()).habits[0]!.revision).toBe(2)
      await shot(`working-habits-${tag}.png`)
      await closeSettings()

      // The always-loaded budget in the Memory tab shows the habits share beside the project's own always-loaded memory
      if (!(await entries()).some(entry => entry.title === 'Harbor light')) await create('Harbor light', 'Every night scene keeps one warm window lit', 'pinned')
      await memory()
      const habitsShare = (await memoryState()).prefix.habits ?? 0
      expect(habitsShare).toBeGreaterThan(0)
      await library().getByText(c.memory.meterHabits(habitsShare.toLocaleString(locale)), { exact: true }).waitFor()

      // An Agent drafts on request: the transcript card opens Settings on that draft; the author rewords and saves
      const { item } = await admin.call('work.create', { requestId: rid(), title: `Habit partner ${tag}`, chat: { agentKind: 'codex' } }) as { item: WorkItemView }
      const session = item.sessions[0]!.sessionId
      await page.getByRole('tab', { name: c.session.sessions, exact: true }).click()
      const back = page.getByRole('button', { name: c.session.backToList, exact: true })
      if (await back.isVisible()) await back.click()
      await page.getByRole('listitem', { name: new RegExp(`^${item.title}[,，]`) }).click()
      const proposed = locale === 'en' ? 'Offer two or three directions before a big change' : '大改之前先给两三个方向'
      await agentSays(session, `habit-draft ${JSON.stringify({ category: 'options', text: proposed })}`, 'Habit draft is in Settings > Working habits')
      const draftCard = page.getByRole('article', { name: c.card.title, exact: true }).filter({ hasText: proposed })
      await draftCard.waitFor()
      expect((await habitList()).habits).toHaveLength(1)
      await shot(`habit-draft-card-${tag}.png`)
      await draftCard.getByRole('button', { name: c.card.reviewLabel, exact: true }).click()
      const review = habits().getByRole('group', { name: c.habits.draftTitle, exact: true })
      const box = review.getByRole('textbox', { name: c.habits.text, exact: true })
      await expect.poll(() => box.inputValue()).toBe(proposed)
      const mine = `${proposed}${locale === 'en' ? ', each with a reason' : '，每个都说明理由'}`
      await box.fill(mine)
      await review.getByRole('button', { name: c.habits.saveDraft, exact: true }).click()
      await saved.getByText(mine, { exact: true }).waitFor()
      expect((await habitList()).drafts).toEqual([])
      expect((await habitList()).habits.map(habit => habit.text).sort()).toEqual([mine, reworded].sort())
      await closeSettings()
      await draftCard.getByText(c.card.saved, { exact: true }).waitFor()

      // A second draft is discarded in Settings; the card says so
      const unwanted = locale === 'en' ? 'Name files by date' : '文件按日期命名'
      await agentSays(session, `habit-draft ${JSON.stringify({ category: 'naming', text: unwanted })}`, 'Habit draft is in Settings > Working habits')
      const unwantedCard = page.getByRole('article', { name: c.card.title, exact: true }).filter({ hasText: unwanted })
      await unwantedCard.waitFor()
      await openHabits()
      const drafts = habits().getByRole('list', { name: c.habits.draftList, exact: true })
      await drafts.getByRole('button', { name: c.habits.discardName(unwanted), exact: true }).click()
      await drafts.getByRole('button', { name: c.habits.discardConfirm, exact: true }).click()
      await habits().getByText(c.habits.statusDiscarded, { exact: true }).waitFor()
      expect((await habitList()).drafts).toEqual([])
      await closeSettings()
      await unwantedCard.getByText(c.card.discarded, { exact: true }).waitFor()

      // An Agent's secret-looking draft is refused before it exists
      await agentSays(session, `habit-draft ${JSON.stringify({ category: 'budget', text: `Remember ${fakeKey()}` })}`, 'Habit draft refused: memory.secret_like')
      expect((await habitList()).drafts).toEqual([])

      // Delete asks inline, then removes
      await openHabits()
      await saved.getByRole('button', { name: c.habits.deleteName(short(mine)), exact: true }).click()
      await saved.getByRole('button', { name: c.habits.deleteConfirm, exact: true }).click()
      await habits().getByText(c.habits.statusDeleted, { exact: true }).waitFor()
      expect((await habitList()).habits.map(habit => habit.text)).toEqual([reworded])
      await closeSettings()
    }, 120_000)
  }

  it('uses, compares and updates, resets and publishes series memory, with both conflict choices', async () => {
    const { c, library, card, tab, dialog, memory, menu } = ui('en')
    await open(episodeOne)
    await setLanguage('en')
    await inProject(episodeTwo, async () => {
      await create('Night palette', 'Teal shadows and sodium-orange highlights')
      await create('Rain motif', 'Rain on glass opens every chapter')
      expect((await publish('Night palette')).seriesRevision).toBe(1)
      expect((await publish('Rain motif')).seriesRevision).toBe(1)
    })
    await memory()
    // Unused series memory waits in its own section; using one copies its latest revision in as this project's own entry
    const unused = library().locator('details.memory-series-unused')
    await unused.getByText(c.memory.unusedSeries(SERIES, '2'), { exact: true }).click()
    await unused.getByRole('button', { name: c.memory.useInProjectLabel('Night palette'), exact: true }).click()
    await card('Night palette').getByText(c.memory.seriesRevision('1'), { exact: true }).waitFor()
    await unused.getByText(c.memory.unusedSeries(SERIES, '1'), { exact: true }).waitFor()
    expect((await entryNamed('Night palette')).series?.seriesRevision).toBe(1)

    // A newer series revision changes nothing here until the author takes it; the tab counts it
    await publishFromTwo('Night palette', 'Teal shadows, sodium-orange highlights, wet asphalt')
    const newer = card('Night palette').getByRole('button', { name: c.memory.seriesNewerLabel('Night palette'), exact: true })
    await newer.waitFor()
    await expect.poll(() => tab().textContent()).toBe(c.memory.tabCountSeries('1'))
    expect((await entryNamed('Night palette')).statement).toBe('Teal shadows and sodium-orange highlights')
    await shot('series-memory-newer-en.png')
    await newer.click()
    const compare = dialog(c.memory.seriesUpdateTitle)
    for (const column of [c.memory.seriesLocal, c.memory.seriesPinned, c.memory.seriesLatest]) await compare.getByRole('region', { name: column, exact: true }).waitFor()
    await compare.getByRole('region', { name: c.memory.seriesLatest, exact: true }).getByText('Teal shadows, sodium-orange highlights, wet asphalt', { exact: true }).waitFor()
    await shot('series-memory-compare-en.png')
    await compare.getByRole('button', { name: c.memory.seriesUpdateAction, exact: true }).click()
    await card('Night palette').getByText(c.memory.seriesRevision('2'), { exact: true }).waitFor()
    await expect.poll(() => tab().textContent()).toBe(c.memory.tab)
    expect((await entryNamed('Night palette')).statement).toBe('Teal shadows, sodium-orange highlights, wet asphalt')

    // A local edit is marked; reset returns to the pinned series revision
    await edit('Night palette', 'Only teal, no orange')
    await card('Night palette').getByText('Only teal, no orange', { exact: true }).waitFor()
    await card('Night palette').getByText(c.memory.seriesModified, { exact: true }).waitFor()
    await (await menu('Night palette')).getByRole('menuitem', { name: c.memory.seriesReset, exact: true }).click()
    await dialog(c.memory.seriesResetTitle).getByRole('button', { name: c.memory.seriesResetAction, exact: true }).click()
    await card('Night palette').getByText(c.memory.seriesModified, { exact: true }).waitFor({ state: 'detached' })
    expect((await entryNamed('Night palette')).statement).toBe('Teal shadows, sodium-orange highlights, wet asphalt')

    // Publishing after the series moved on asks; Adopt latest series takes the series text
    await edit('Night palette', 'Teal only, from this episode')
    await publishFromTwo('Night palette', 'Teal, orange and a single red neon sign')
    // What the author sees before choosing: their edit, marked, and the series' newer revision
    await card('Night palette').getByText(c.memory.seriesModified, { exact: true }).waitFor()
    await newer.waitFor()
    await (await menu('Night palette')).getByRole('menuitem', { name: c.memory.seriesPublish, exact: true }).click()
    await dialog(c.memory.seriesPublishTitle).getByRole('button', { name: c.memory.seriesPublish, exact: true }).click()
    const conflict = dialog(c.memory.seriesConflictTitle)
    await conflict.waitFor()
    await shot('series-memory-conflict-en.png')
    await conflict.getByRole('button', { name: c.memory.seriesTakeSeries, exact: true }).click()
    await card('Night palette').getByText(c.memory.seriesRevision('3'), { exact: true }).waitFor()
    expect((await entryNamed('Night palette')).statement).toBe('Teal, orange and a single red neon sign')

    // The same conflict with Overwrite series publishes this episode's text over the newer revision
    await edit('Night palette', 'Teal and one red neon sign, no orange')
    await publishFromTwo('Night palette', 'Orange everywhere')
    await card('Night palette').getByText(c.memory.seriesModified, { exact: true }).waitFor()
    await newer.waitFor()
    await (await menu('Night palette')).getByRole('menuitem', { name: c.memory.seriesPublish, exact: true }).click()
    await dialog(c.memory.seriesPublishTitle).getByRole('button', { name: c.memory.seriesPublish, exact: true }).click()
    await conflict.getByRole('button', { name: c.memory.seriesOverwrite, exact: true }).click()
    await card('Night palette').getByText(c.memory.seriesRevision('5'), { exact: true }).waitFor()
    const latest = (await admin.call('memory.seriesList', {})).items.find(value => value.latest.title === 'Night palette')!
    expect([latest.latest.revision, latest.latest.statement]).toEqual([5, 'Teal and one red neon sign, no orange'])
    expect(await card('Night palette').getByText(c.memory.seriesModified, { exact: true }).count()).toBe(0)
  }, 120_000)

  it('turns selected memory into a skill draft that opens in My skills, without entry ids', async () => {
    const en = ui('en')
    await open(episodeOne)
    await setLanguage('en')
    const { seriesMemoryId, seriesRevision } = await inProject(episodeTwo, async () => {
      await create('Harbor palette', 'Keep the harbor lights warm at night')
      return publish('Harbor palette')
    })
    await admin.call('memory.linkSeries', { requestId: rid(), seriesMemoryId })
    await create('Quiet endings', 'End each chapter on a held, silent shot')
    await en.memory()
    // From a card: that entry is preselected
    await (await en.menu('Quiet endings')).getByRole('menuitem', { name: en.c.memory.skillDraft, exact: true }).click()
    const pick = en.dialog(en.c.memory.skillDraft)
    expect(await pick.getByRole('checkbox', { name: /Quiet endings/ }).isChecked()).toBe(true)
    expect(await pick.getByRole('checkbox', { name: /Harbor palette/ }).isChecked()).toBe(false)
    await pick.getByRole('button', { name: en.c.memory.skillDraftCreate, exact: true }).click()
    const skills = en.settings().getByRole('region', { name: en.c.skills.title, exact: true })
    await expect.poll(() => skills.getByLabel(en.c.skills.name, { exact: true }).inputValue()).toBe('Quiet endings')
    await en.closeSettings()

    // From the action bar in Chinese: several entries make one draft under the shared name
    await setLanguage('zh-CN')
    const zh = ui('zh-CN')
    await zh.memory()
    await zh.card('Harbor palette').getByText(zh.c.memory.seriesRevision(String(seriesRevision)), { exact: true }).waitFor()
    const actions = zh.library().getByRole('group', { name: zh.c.memory.actionsLabel, exact: true })
    await actions.getByRole('button', { name: zh.c.memory.moreActions, exact: true }).click()
    await actions.getByRole('menuitem', { name: zh.c.memory.skillDraft, exact: true }).click()
    const zhPick = zh.dialog(zh.c.memory.skillDraft)
    await zhPick.getByRole('checkbox', { name: /Harbor palette/ }).check()
    await zhPick.getByRole('checkbox', { name: /Quiet endings/ }).check()
    await zhPick.getByText(zh.c.memory.skillDraftCount('2'), { exact: true }).waitFor()
    await shot('memory-skill-draft-zh.png')
    await zhPick.getByRole('button', { name: zh.c.memory.skillDraftCreate, exact: true }).click()
    const zhSkills = zh.settings().getByRole('region', { name: zh.c.skills.title, exact: true })
    await expect.poll(() => zhSkills.getByLabel(zh.c.skills.name, { exact: true }).inputValue()).toBe(zh.c.memory.skillMultiName)

    const ids = (await entries()).map(entry => entry.entryId)
    const { drafts } = await admin.call('skill.libraryList', {})
    expect(drafts.map(draft => draft.name).sort()).toEqual(['Quiet endings', zh.c.memory.skillMultiName].sort())
    expect(drafts.find(draft => draft.name === zh.c.memory.skillMultiName)?.body).toContain('Harbor palette')
    for (const draft of drafts) {
      expect(draft.body).toContain('Quiet endings')
      for (const id of ids) expect(draft.body).not.toContain(id)
    }
    // Nothing is saved until the author saves it in My skills
    expect((await admin.call('skill.libraryList', {})).skills).toEqual([])
    await zh.closeSettings()
    expect(errors).toEqual([])
  }, 120_000)
})
