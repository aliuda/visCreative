import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MemoryEntryView, MemoryRunView, NodeView, WorkItemView } from '@vis/protocol'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

// RFC 0057 Phase 2: anchor previews and version compare, links between entries, Organize memory runs and Memory settings.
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
let keyArtV1: string
let keyArtV2: string
let orangePoster: string
let imageSlot: string
let organizer: string
let organizerItem: string
const errors: string[] = []
const rid = () => crypto.randomUUID()
const svg = (fill: string) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="${fill}"/></svg>`)
const entries = async (): Promise<MemoryEntryView[]> => (await admin.call('memory.list', { limit: 200 })).items
const entryNamed = async (title: string) => (await entries()).find(entry => entry.title === title)
const runs = async (): Promise<MemoryRunView[]> => (await admin.call('memory.runList', { limit: 10 })).runs
const create = async (entry: Record<string, unknown>, extra: Record<string, unknown> = {}) => admin.call('memory.create', { requestId: rid(), entry: { rationale: '', ...entry }, ...extra }) as Promise<MemoryEntryView>
const shot = (target: Page, name: string) => target.screenshot({ path: join(shots, name), animations: 'disabled' })

async function openPage(locale: 'en-US' | 'zh-CN') {
  const next = await browser.newPage({ locale, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
  next.setDefaultTimeout(10_000)
  next.on('pageerror', error => errors.push(error.message))
  return next
}
async function gotoMemory(target: Page, zh = false) {
  const url = new URL(host.url)
  url.searchParams.set('space', projectId)
  await target.goto(url.href)
  await target.locator('.react-flow__pane').waitFor()
  if (zh && await target.locator('html').getAttribute('lang') !== 'zh-CN') {
    await target.getByRole('button', { name: 'Settings', exact: true }).click()
    const settings = target.getByRole('dialog', { name: 'Settings', exact: true })
    await settings.getByRole('button', { name: 'General', exact: true }).click()
    await settings.getByRole('combobox', { name: 'Language', exact: true }).selectOption('zh-CN')
    await expect.poll(() => target.locator('html').getAttribute('lang')).toBe('zh-CN')
    await target.getByRole('button', { name: '关闭设置', exact: true }).click()
  }
  const name = zh ? '资产库' : 'Library'
  const panel = target.getByRole('complementary', { name, exact: true })
  if (!await panel.isVisible()) await target.getByRole('button', { name, exact: true }).click()
  const memory = panel.getByRole('tab', { name: zh ? /^记忆/ : /^Memory/ })
  if (await memory.getAttribute('aria-selected') !== 'true') await memory.click()
  return panel
}
async function waitTurnIdle(sessionId: string) {
  await expect.poll(async () => (await admin.call('session.list')).sessions.find(session => session.sessionId === sessionId)?.activeTurnId ?? null, { timeout: 20_000 }).toBeNull()
}
async function propose(sessionId: string, payload: unknown) {
  const before = (await admin.call('session.getTranscript', { sessionId })).items.length
  await admin.call('session.sendMessage', { requestId: rid(), sessionId, text: `memory-proposal ${JSON.stringify(payload)}`, refs: [] })
  await expect.poll(async () => (await admin.call('session.getTranscript', { sessionId })).items.slice(before).some(item =>
    item.kind === 'assistant_text' && String(item.payload.text).startsWith('Completed memory proposal')), { timeout: 20_000 }).toBe(true)
  await waitTurnIdle(sessionId)
}

describe.skipIf(!ready)('Project memory, Phase 2', () => {
  const library = () => page.getByRole('complementary', { name: 'Library', exact: true })
  const card = (title: string) => library().getByRole('article', { name: title, exact: true })
  const section = (name: string) => library().getByRole('region', { name, exact: true })
  const dialog = (name: string | RegExp) => page.getByRole('dialog', typeof name === 'string' ? { name, exact: true } : { name })
  const menu = async (title: string) => {
    await card(title).getByRole('button', { name: `More actions for “${title}”`, exact: true }).click()
    return library().getByRole('menu', { name: `More actions for “${title}”`, exact: true })
  }

  beforeAll(async () => {
    mkdirSync(shots, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-project-memory-p2-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({
      dataDir: dir, studiodVersion: 'project-memory-p2-e2e',
      runtimes: { codex: codexRuntime({ dataDir: dir, socketPath: studiodEndpoint(dir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) },
      providers: [], defaults: {}, secretStore: createMemorySecretStore(),
    })
    projectId = daemon.spaces.create('Memory phase 2').spaceId
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId: projectId })
    const space = daemon.spaces.get(projectId)!
    const first = space.assets.registerVersion(space.db, { staged: await space.assets.stageBytes(svg('steelblue')), kind: 'image', mime: 'image/svg+xml', origin: 'import', width: 80, height: 60, displayName: 'Key art' })
    keyArtV1 = first.assetVersionId
    keyArtV2 = space.assets.registerVersion(space.db, { staged: await space.assets.stageBytes(svg('goldenrod')), kind: 'image', mime: 'image/svg+xml', origin: 'import', width: 80, height: 60, assetId: first.assetId }).assetVersionId
    orangePoster = space.assets.registerVersion(space.db, { staged: await space.assets.stageBytes(svg('darkorange')), kind: 'image', mime: 'image/svg+xml', origin: 'import', width: 80, height: 60, displayName: 'Orange poster' }).assetVersionId
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 'still', kind: 'image', title: 'Harbor still', x: 0, y: 0, w: 280, h: 210, content: { assetVersionId: keyArtV1 } }] })
    const node = ((await admin.call('canvas.get')).nodes as NodeView[]).find(item => item.title === 'Harbor still')!
    imageSlot = node.slots.find(slot => slot.content.type === 'asset')!.slotId
    // The organizer session must belong to a work item in progress, the same rule as library runs
    const { item } = await admin.call('work.create', { requestId: rid(), title: 'Memory organizer', chat: { agentKind: 'codex' } }) as { item: WorkItemView }
    organizer = item.sessions[0]!.sessionId
    organizerItem = item.workItemId
    await admin.call('work.move', { requestId: rid(), spaceId: projectId, workItemId: organizerItem, status: 'in_progress' })
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await openPage('en-US')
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

  it('previews anchored media, compares pinned and current versions, and marks the entry stale the moment the canvas changes', async () => {
    await create({
      kind: 'decision_log', title: 'Poster direction', statement: 'Cool steel-blue key art for the harbor',
      rejectedOptions: [{ label: 'Orange poster', reason: 'Too warm for the night scenes' }],
      anchors: [{ targetKind: 'slot', targetId: imageSlot }, { targetKind: 'asset_version', targetId: keyArtV1, role: 'reference' }, { role: 'rejected', optionIndex: 0, targetKind: 'asset_version', targetId: orangePoster }],
    })
    await gotoMemory(page)
    const poster = card('Poster direction')
    const slotChip = poster.getByRole('button', { name: 'Compare versions: Harbor still · main r1', exact: true })
    const versionChip = poster.getByRole('button', { name: 'Compare versions: Key art v1', exact: true })
    const rejectedChip = poster.getByRole('button', { name: 'Compare versions: Orange poster v1', exact: true })
    // Every chip shows its pinned frame; a visual slot's frame is read from the revision the memory pinned
    for (const chip of [slotChip, versionChip, rejectedChip]) await expect.poll(() => chip.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    // The rejected option's preview sits with the option it illustrates
    expect(await poster.getByRole('list', { name: 'Linked to this option', exact: true }).getByRole('button').count()).toBe(1)
    await shot(page, 'memory-p2-anchor-thumbs-dark.png')

    await slotChip.click()
    let compare = dialog('Compare versions: Harbor still · main r1')
    await compare.getByText('This is still the latest version.', { exact: true }).waitFor()
    for (const side of ['Version this memory links to', 'Current version']) {
      await expect.poll(() => compare.getByRole('figure', { name: side, exact: true }).locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    }
    await page.keyboard.press('Escape')
    await compare.waitFor({ state: 'detached' })

    await versionChip.click()
    compare = dialog('Compare versions: Key art v1')
    const current = compare.getByRole('figure', { name: 'Current version', exact: true })
    await current.getByText('Version 2', { exact: true }).waitFor()
    await compare.getByRole('figure', { name: 'Version this memory links to', exact: true }).getByText('Version 1', { exact: true }).waitFor()
    expect(await compare.getByText('This is still the latest version.', { exact: true }).count()).toBe(0)
    await shot(page, 'memory-p2-compare-dark.png')
    await compare.getByRole('button', { name: 'Close', exact: true }).last().click()
    await compare.waitFor({ state: 'detached' })

    // A canvas write revises the slot; health is refreshed in the same transaction, so the card warns without a reload
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setAsset', slotId: imageSlot, assetVersionId: keyArtV2, expectedRevision: 1 }] })
    await section('Needs attention').getByRole('article', { name: 'Poster direction', exact: true }).waitFor()
    await poster.getByText('Linked content changed', { exact: true }).waitFor()
    await poster.getByRole('button', { name: 'Compare versions: Harbor still · main r1', exact: true }).getByText('changed', { exact: true }).waitFor()
    await poster.getByRole('button', { name: 'Compare versions: Harbor still · main r1', exact: true }).click()
    compare = dialog('Compare versions: Harbor still · main r1')
    await compare.getByRole('figure', { name: 'Current version', exact: true }).getByText('Version 2', { exact: true }).waitFor()
    await compare.getByRole('figure', { name: 'Version this memory links to', exact: true }).getByText('Version 1', { exact: true }).waitFor()
    await shot(page, 'memory-p2-compare-stale-dark.png')
    await page.keyboard.press('Escape')
    await compare.waitFor({ state: 'detached' })
    // Still holds re-pins to the current version and clears the warning
    await poster.getByRole('button', { name: 'Still holds', exact: true }).click()
    await poster.getByRole('button', { name: 'Compare versions: Harbor still · main r2', exact: true }).waitFor()
    expect((await entryNamed('Poster direction'))?.staleReason).toBeUndefined()
  })

  it('links entries from either end, jumps between them and removes a link', async () => {
    await create({ kind: 'visual_directive', title: 'Lantern light', statement: 'Paper lanterns are the only practicals' })
    await create({ kind: 'world_rule', title: 'Night market', statement: 'The market opens after dusk' })
    await gotoMemory(page)
    await (await menu('Lantern light')).getByRole('menuitem', { name: 'Link to another entry', exact: true }).click()
    const link = dialog('Link “Lantern light” to another entry')
    const options = await link.getByLabel('Other entry', { exact: true }).locator('option').allTextContents()
    // The entry itself is never offered, so a self link cannot be asked for
    expect(options).not.toContain('Lantern light')
    await link.getByLabel('Relation', { exact: true }).selectOption({ label: 'Depends on' })
    await link.getByLabel('Other entry', { exact: true }).selectOption({ label: 'Night market' })
    await link.getByText('Depends on “Night market”', { exact: true }).waitFor()
    await link.getByRole('button', { name: 'Link', exact: true }).click()
    await link.waitFor({ state: 'detached' })
    await card('Lantern light').getByRole('button', { name: 'Depends on “Night market”', exact: true }).waitFor()
    const incoming = card('Night market').getByRole('button', { name: 'Needed by “Lantern light”', exact: true })
    await incoming.waitFor()
    await shot(page, 'memory-p2-links-dark.png')
    await incoming.click()
    await expect.poll(() => card('Lantern light').evaluate(element => ({
      focused: element === document.activeElement, highlighted: element.classList.contains('is-highlighted'),
    }))).toEqual({ focused: true, highlighted: true })
    // The backend refuses a self link with a localized reason; the UI never sends one
    const lantern = (await entryNamed('Lantern light'))!
    await expect(admin.call('memory.link', { requestId: rid(), fromId: lantern.entryId, toId: lantern.entryId, relation: 'refines' })).rejects.toMatchObject({ data: { reason: 'memory.link_self' } })

    await card('Night market').getByRole('button', { name: 'Remove link: Needed by “Lantern light”', exact: true }).click()
    await card('Lantern light').getByRole('button', { name: 'Depends on “Night market”', exact: true }).waitFor({ state: 'detached' })
    expect((await admin.call('memory.get', { entryId: lantern.entryId })).links).toEqual([])
  })

  it('never calls a version current when its lookup failed, and loads it on retry', async () => {
    const flaky = await openPage('en-US')
    try {
      let failures = 1
      await flaky.routeWebSocket(/\/ws(?:\?|$)/, route => {
        const server = route.connectToServer()
        route.onMessage(message => {
          const request = JSON.parse(String(message))
          if (request.method === 'asset.versions' && failures > 0) {
            failures -= 1
            route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Temporarily unavailable', data: { code: 'unavailable' } } }))
          } else server.send(message)
        })
      })
      const panel = await gotoMemory(flaky)
      await panel.getByRole('article', { name: 'Poster direction', exact: true }).getByRole('button', { name: 'Compare versions: Key art v1', exact: true }).click()
      const compare = flaky.getByRole('dialog', { name: 'Compare versions: Key art v1', exact: true })
      const current = compare.getByRole('figure', { name: 'Current version', exact: true })
      await current.getByRole('alert').getByText('Couldn’t load the current version, so it can’t be compared yet. Try again.', { exact: true }).waitFor()
      await compare.getByRole('figure', { name: 'Version this memory links to', exact: true }).getByText('Version 1', { exact: true }).waitFor()
      expect(await compare.getByText('This is still the latest version.', { exact: true }).count()).toBe(0)
      await current.getByRole('button', { name: 'Retry', exact: true }).click()
      await current.getByText('Version 2', { exact: true }).waitFor()
      expect(await compare.getByText('This is still the latest version.', { exact: true }).count()).toBe(0)
    } finally { await flaky.close() }
  })

  it('reverts an Organize memory run at once when its task cannot be sent, retrying a failed revert', async () => {
    const failing = await openPage('en-US')
    try {
      let revertFailures = 1
      await failing.routeWebSocket(/\/ws(?:\?|$)/, route => {
        const server = route.connectToServer()
        route.onMessage(message => {
          const request = JSON.parse(String(message))
          if (request.method === 'session.sendMessage' && String(request.params?.requestId ?? '').startsWith('memory-message-')) {
            route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'The session is unavailable', data: { code: 'unavailable', reason: 'session.unavailable' } } }))
          } else if (request.method === 'memory.runRevert' && revertFailures > 0) {
            revertFailures -= 1
            route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Temporarily unavailable', data: { code: 'unavailable' } } }))
          } else server.send(message)
        })
      })
      const panel = await gotoMemory(failing)
      await panel.getByRole('button', { name: 'Organize memory', exact: true }).click()
      const organize = failing.getByRole('dialog', { name: 'Organize memory', exact: true })
      await organize.getByLabel('Memory session', { exact: true }).selectOption({ label: 'Memory organizer (Codex · default model)' })
      await organize.getByRole('radio', { name: 'Everything', exact: true }).check()
      await organize.getByRole('button', { name: 'Start', exact: true }).click()
      // The revert failed as well: the run is still open, and the dialog says so instead of claiming nothing changed
      await organize.getByRole('alert').getByText(/^Couldn’t send the task to the session \(.+\), and reverting the run failed too, so it is still open\./).waitFor()
      expect((await runs())[0]!.revertedAt).toBeUndefined()
      expect(await organize.getByRole('button', { name: 'Start', exact: true }).isDisabled()).toBe(true)
      await organize.getByRole('button', { name: 'Retry revert', exact: true }).click()
      await organize.getByRole('alert').getByText(/^Couldn’t send the task to the session \(.+\)\. This run was reverted and nothing changed\. Check the session and try again/).waitFor()
      await shot(failing, 'memory-p2-send-failed-dark.png')
      const [run] = await runs()
      expect(run).toBeDefined()
      expect(run!.revertedAt).toBeDefined()
      expect((await admin.call('memory.list', { limit: 1 })).state.organizer?.activeRunId).toBeUndefined()
      // The error never shows internal ids
      expect(await organize.getByRole('alert').textContent()).not.toMatch(/mrun_|mem_/)
    } finally { await failing.close() }
  })

  it('reviews a grouped run bundle with the review-only lock, accepts atomically and reverts honestly', async () => {
    const rule = await create({ kind: 'do_not', title: 'No lens flares', statement: 'Never add lens flares' })
    const colors = await create({ kind: 'production_note', title: 'Market colors', statement: 'Red and gold awnings' })
    const dupe = await create({ kind: 'production_note', title: 'Market colours (copy)', statement: 'Awnings are red and gold' })
    const lamps = await create({ kind: 'visual_directive', title: 'Harbor lamps', statement: 'Warm lamps at every wharf entrance' })
    const wharf = await create({ kind: 'world_rule', title: 'Wharf', statement: 'The wharf opens after dusk' })
    const { link: authorLink } = await admin.call('memory.link', { requestId: rid(), fromId: lamps.entryId, toId: wharf.entryId, relation: 'depends_on' })
    await gotoMemory(page)
    await library().getByRole('button', { name: 'Organize memory', exact: true }).click()
    const organize = dialog('Organize memory')
    await organize.getByLabel('Memory session', { exact: true }).selectOption({ label: 'Memory organizer (Codex · default model)' })
    await organize.getByText('Each run reads at most 200 history items and 60,000 characters, and stops after 10 minutes.', { exact: true }).waitFor()
    await organize.getByRole('radio', { name: 'Everything', exact: true }).check()
    await shot(page, 'memory-p2-organize-dark.png')
    await organize.getByRole('button', { name: 'Start', exact: true }).click()
    await organize.waitFor({ state: 'detached' })
    await library().getByText('Organizing has started. Its suggestions will appear under To review.', { exact: true }).waitFor()
    await expect.poll(async () => (await runs()).find(run => !run.revertedAt)?.runId).toBeDefined()
    const runId = (await runs()).find(run => !run.revertedAt)!.runId
    await waitTurnIdle(organizer)

    await propose(organizer, { runId, proposals: [
      { action: 'create', group: 'audit', reason: 'Said twice in the brief', entry: { kind: 'production_note', title: 'Rain on night exteriors', statement: 'Wet streets on every night exterior' } },
      { action: 'update', group: 'audit', targetEntryId: rule.entryId, baseRevision: rule.revision, reason: 'The author allowed one exception', entry: { kind: 'do_not', title: 'No lens flares', statement: 'Never add lens flares, except in the finale' } },
      { action: 'create', group: 'repeat_rejection', reason: 'Rejected in three reviews', entry: { kind: 'do_not', title: 'No dutch angles', statement: 'Keep the horizon level' } },
      { action: 'merge', group: 'merge_repair', targetEntryId: colors.entryId, baseRevision: colors.revision, mergeEntryIds: [{ entryId: dupe.entryId, baseRevision: dupe.revision }], reason: 'Two entries say the same', entry: { kind: 'production_note', title: 'Market colors', statement: 'Red and gold awnings throughout the market' } },
      { action: 'link', group: 'merge_repair', targetEntryId: lamps.entryId, baseRevision: lamps.revision, link: { toId: wharf.entryId, relation: 'constrains' }, reason: 'Lamps light the wharf' },
    ] })
    const bundle = library().getByRole('region', { name: /^Organize memory · / })
    await bundle.waitFor()
    for (const group of ['Settled in conversation', 'Rejected more than once', 'Merges and repairs']) await bundle.getByRole('group', { name: group, exact: true }).waitFor()
    // Run proposals never appear as online suggestions
    expect(await library().getByRole('article', { name: /suggests:/ }).count()).toBe(0)
    const locked = bundle.getByRole('article', { name: 'Edit: No lens flares', exact: true })
    await locked.getByText('Review on its own', { exact: true }).waitFor()
    await locked.getByText(/never preselected or included in Select all/).waitFor()
    expect(await locked.getByRole('checkbox').count()).toBe(0)
    // Creating a do-not rule is review-only as well, so it too has no checkbox and stays out of the bulk accept
    const newRule = bundle.getByRole('article', { name: 'New entry: No dutch angles', exact: true })
    await newRule.getByText('Review on its own', { exact: true }).waitFor()
    expect(await newRule.getByRole('checkbox').count()).toBe(0)
    const merge = bundle.getByRole('article', { name: 'Merge: Market colors', exact: true })
    await merge.getByText('Merge into: Market colors', { exact: true }).waitFor()
    await merge.getByText('Market colours (copy)', { exact: true }).waitFor()
    await bundle.getByRole('article', { name: 'Link: Harbor lamps', exact: true }).getByText('“Harbor lamps” constrains “Wharf”', { exact: true }).waitFor()
    const boxes = bundle.getByRole('checkbox')
    expect(await boxes.count()).toBe(3)
    for (const box of await boxes.all()) expect(await box.isChecked()).toBe(true)
    await bundle.getByRole('button', { name: 'Select none', exact: true }).click()
    for (const box of await boxes.all()) expect(await box.isChecked()).toBe(false)
    await bundle.getByRole('button', { name: 'Select all', exact: true }).click()
    // Select all takes every bulk proposal and still never a review-only one
    await bundle.getByRole('button', { name: 'Accept 3 selected', exact: true }).waitFor()
    expect(await locked.getByRole('checkbox').count()).toBe(0)
    expect(await newRule.getByRole('checkbox').count()).toBe(0)
    await shot(page, 'memory-p2-bundle-dark.png')
    await bundle.getByRole('checkbox', { name: 'Select: Market colors', exact: true }).uncheck()
    await bundle.getByRole('button', { name: 'Accept 2 selected', exact: true }).waitFor()
    await bundle.getByRole('checkbox', { name: 'Select: Market colors', exact: true }).check()
    await bundle.getByRole('button', { name: 'Accept 3 selected', exact: true }).click()
    await card('Rain on night exteriors').waitFor()
    await expect.poll(async () => (await entryNamed('Market colors'))?.statement).toBe('Red and gold awnings throughout the market')
    expect((await entryNamed('Market colours (copy)'))?.status).toBe('superseded')
    await card('Harbor lamps').getByRole('button', { name: 'Constrains “Wharf”', exact: true }).waitFor()
    // The review-only proposal is accepted on its own, after the bulk accept closed the run to new suggestions
    await locked.getByRole('button', { name: 'Accept this one', exact: true }).click()
    await expect.poll(async () => (await entryNamed('No lens flares'))?.statement).toBe('Never add lens flares, except in the finale')

    // The author edits one accepted entry, so revert must keep that group and say why
    const rain = (await entryNamed('Rain on night exteriors'))!
    await admin.call('memory.update', { requestId: rid(), entryId: rain.entryId, expectedRevision: rain.revision, edits: { statement: 'Wet streets on most night exteriors' } })
    const history = library().locator('summary').filter({ hasText: 'Organize history' })
    await history.click()
    const runItem = library().getByRole('listitem', { name: /^Run of / }).first()
    await runItem.getByText('Accepted', { exact: true }).waitFor()
    await runItem.getByRole('button', { name: 'Revert run', exact: true }).click()
    const confirm = dialog('Revert this run?')
    await confirm.getByRole('button', { name: 'Revert run', exact: true }).click()
    await confirm.waitFor({ state: 'detached' })
    const report = library().getByRole('status', { name: 'Revert result', exact: true })
    await report.getByText('Withdrew 1 pending suggestion and reverted 3 accepted changes. 1 change was kept.', { exact: true }).waitFor()
    await report.getByText('“Rain on night exteriors”: changed since, so its current content stays', { exact: true }).waitFor()
    await runItem.getByText('Reverted', { exact: true }).waitFor()
    await bundle.waitFor({ state: 'detached' })
    await shot(page, 'memory-p2-revert-dark.png')
    expect((await entryNamed('Market colours (copy)'))?.status).toBe('active')
    expect((await entryNamed('No lens flares'))?.statement).toBe('Never add lens flares')
    expect((await entryNamed('Rain on night exteriors'))?.statement).toBe('Wet streets on most night exteriors')
    expect((await admin.call('memory.get', { entryId: lamps.entryId })).links).toEqual([authorLink])
  })

  it('validates and keeps Memory settings for the milestone trigger, off by default', async () => {
    await library().getByRole('button', { name: 'More memory actions', exact: true }).click()
    await library().getByRole('menuitem', { name: 'Memory settings', exact: true }).click()
    let settings = dialog('Memory settings')
    const toggle = settings.getByRole('switch', { name: 'Organize at milestones', exact: true })
    expect(await toggle.isChecked()).toBe(false)
    await settings.getByRole('combobox', { name: 'Memory session', exact: true }).selectOption({ label: 'Memory organizer (Codex · default model)' })
    await toggle.check()
    // A session on its agent's default model has no model for the trigger to record
    await settings.getByText(/^This session uses its agent’s default model\./).waitFor()
    expect(await settings.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true)
    await settings.getByRole('button', { name: 'Close', exact: true }).last().click()
    await settings.waitFor({ state: 'detached' })

    await admin.call('session.setAgentConfig', { requestId: rid(), sessionId: organizer, model: 'gpt-fast', effort: null, serviceTier: null })
    await library().getByRole('button', { name: 'More memory actions', exact: true }).click()
    await library().getByRole('menuitem', { name: 'Memory settings', exact: true }).click()
    settings = dialog('Memory settings')
    await settings.getByRole('combobox', { name: 'Memory session', exact: true }).selectOption({ label: 'Memory organizer (Codex · gpt-fast)' })
    await settings.getByRole('switch', { name: 'Organize at milestones', exact: true }).check()
    await settings.getByText('Runs with Codex on gpt-fast, the same as the memory session.', { exact: true }).waitFor()
    await settings.getByText(/^This cap is enforced only by input size \(items and characters read\) and the 10-minute turn limit\. Agents don’t report token usage yet/).waitFor()
    await settings.getByRole('spinbutton', { name: 'Completed work items per run', exact: true }).fill('2')
    await settings.getByLabel('Max history items per run', { exact: true }).fill('0')
    await settings.getByText('Max history items per run: enter a whole number from 1 to 200.', { exact: true }).waitFor()
    expect(await settings.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true)
    await settings.getByLabel('Max history items per run', { exact: true }).fill('150')
    await settings.getByText(/^Production notes only\. Do not and locked entries are never applied automatically/).waitFor()
    expect(await settings.getByRole('checkbox', { name: 'Apply duplicate merges of production notes automatically', exact: true }).isChecked()).toBe(false)
    await shot(page, 'memory-p2-settings-dark.png')
    await settings.getByRole('button', { name: 'Save', exact: true }).click()
    await settings.getByText('Saved.', { exact: true }).waitFor()
    await expect.poll(async () => (await admin.call('memory.list', { limit: 1 })).state.organizer?.autoOrganize).toMatchObject({
      agentKind: 'codex', model: 'gpt-fast', everyDone: 2, budget: { maxItems: 150, maxChars: 60_000 }, autoMergeProductionNotes: false,
    })
    expect((await admin.call('memory.list', { limit: 1 })).state.organizer?.autoOrganize?.everyAccepted).toBeUndefined()

    // Persisted: a fresh page shows what was saved
    await page.reload()
    await gotoMemory(page)
    await library().getByRole('button', { name: 'More memory actions', exact: true }).click()
    await library().getByRole('menuitem', { name: 'Memory settings', exact: true }).click()
    settings = dialog('Memory settings')
    expect(await settings.getByRole('switch', { name: 'Organize at milestones', exact: true }).isChecked()).toBe(true)
    expect(await settings.getByRole('spinbutton', { name: 'Completed work items per run', exact: true }).inputValue()).toBe('2')
    expect(await settings.getByLabel('Max history items per run', { exact: true }).inputValue()).toBe('150')
    await settings.getByRole('switch', { name: 'Organize at milestones', exact: true }).uncheck()
    await settings.getByRole('button', { name: 'Save', exact: true }).click()
    await settings.getByText('Saved.', { exact: true }).waitFor()
    await expect.poll(async () => (await admin.call('memory.list', { limit: 1 })).state.organizer?.autoOrganize ?? null).toBeNull()
    await page.keyboard.press('Escape')
  })

  it('keeps one run open at a time and pages older runs into Organize history', async () => {
    const start = () => admin.call('memory.runStart', { requestId: rid(), sessionId: organizer, scope: { kind: 'project' }, budget: { maxItems: 200, maxChars: 60_000 } })
    const first = await start()
    await expect(start()).rejects.toMatchObject({ data: { reason: 'memory.run_already_active' } })
    await admin.call('memory.runRevert', { requestId: rid(), runId: first.runId })
    for (let i = 0; i < 9; i++) await admin.call('memory.runRevert', { requestId: rid(), runId: (await start()).runId })
    const total = (await admin.call('memory.runList', { limit: 50 })).runs.length
    expect(total).toBeGreaterThan(10)
    await page.reload()
    await gotoMemory(page)
    await library().locator('summary').filter({ hasText: 'Organize history' }).click()
    const items = library().getByRole('listitem', { name: /^Run of / })
    await expect.poll(() => items.count()).toBe(10)
    await library().getByRole('button', { name: 'Load older runs', exact: true }).click()
    await expect.poll(() => items.count()).toBe(total)
    await library().getByRole('button', { name: 'Load older runs', exact: true }).waitFor({ state: 'detached' })
  })

  it('reads naturally in Chinese: action bar, Organize memory, links, compare and run history', async () => {
    const lantern = (await entryNamed('Lantern light'))!
    const market = (await entryNamed('Night market'))!
    await admin.call('memory.link', { requestId: rid(), fromId: market.entryId, toId: lantern.entryId, relation: 'constrains' })
    const zh = await openPage('zh-CN')
    try {
      const panel = await gotoMemory(zh, true)
      const actions = panel.getByRole('group', { name: '记忆操作', exact: true })
      const more = actions.getByRole('button', { name: '更多记忆操作', exact: true })
      expect(await actions.getByRole('button').count()).toBe(2)
      await more.click()
      // Phase 3 adds Save as skill draft
      expect(await actions.getByRole('menuitem').allTextContents()).toEqual(['存为 Skill 草稿', '导出 MEMORY.md', '记忆设置'])
      await zh.keyboard.press('Escape')
      await panel.getByRole('article', { name: 'Night market', exact: true }).getByRole('button', { name: '约束“Lantern light”', exact: true }).waitFor()
      await panel.getByRole('article', { name: 'Lantern light', exact: true }).getByRole('button', { name: '受“Night market”约束', exact: true }).waitFor()
      await panel.getByRole('article', { name: 'Poster direction', exact: true }).getByRole('button', { name: '对比版本：Key art v1', exact: true }).click()
      const compare = zh.getByRole('dialog', { name: '版本对比：Key art v1', exact: true })
      await compare.getByRole('figure', { name: '记忆关联的版本', exact: true }).getByText('第 1 版', { exact: true }).waitFor()
      await compare.getByRole('figure', { name: '当前版本', exact: true }).getByText('第 2 版', { exact: true }).waitFor()
      await zh.keyboard.press('Escape')
      await compare.waitFor({ state: 'detached' })
      await actions.getByRole('button', { name: '整理记忆', exact: true }).click()
      const organize = zh.getByRole('dialog', { name: '整理记忆', exact: true })
      for (const scope of ['自上次整理以来', '全部内容', '指定工作项']) await organize.getByRole('radio', { name: scope, exact: true }).waitFor()
      await organize.getByText('每轮最多读取 200 条历史记录、60,000 个字符，最长 10 分钟。', { exact: true }).waitFor()
      await zh.screenshot({ path: join(shots, 'memory-p2-organize-zh-dark.png'), animations: 'disabled' })
      await organize.getByRole('button', { name: '取消', exact: true }).click()
      await panel.locator('summary').filter({ hasText: '整理记录' }).click()
      await panel.getByRole('listitem', { name: /的整理$/ }).filter({ hasText: '已撤销' }).first().waitFor()
      await more.click()
      await actions.getByRole('menuitem', { name: '记忆设置', exact: true }).click()
      const settings = zh.getByRole('dialog', { name: '记忆设置', exact: true })
      await settings.getByRole('switch', { name: '到达里程碑时自动整理', exact: true }).check()
      await settings.getByText(/^额度目前仅按读取条数、字符数上限和 10 分钟的回合时限执行；/).waitFor()
      await zh.screenshot({ path: join(shots, 'memory-p2-settings-zh-dark.png'), animations: 'disabled' })
      // No raw ids or enum codes anywhere in the tab
      const text = await panel.textContent() ?? ''
      expect(text).not.toMatch(/mem_|mrun_|depends_on|conflicts_with|merge_repair|prefix_hygiene|since_last_run/)
      expect(text).not.toMatch(/圣经|Bible/)
    } finally { await zh.close() }
    expect(errors).toEqual([])
  })
})
