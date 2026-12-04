// Wave 4 §6.3 / §7.10: the Desktop transfer and download dialogs in a real browser, answered from the typed transfer fixtures.
// The harness is served by the real web host; it never opens the studiod socket, so the fixtures are the only backend.
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { downloadImportReplayFixture, manifestSizeBlockFixture, PROJECT_PACKAGE_LIMITS, transferChecklistFixture, transferDialogFixtures,
  transferReasonFixtures } from '@vis/protocol'
import { describeError, formatter, type Locale } from '@vis/ui-kit'
import { transferCopy } from '../src/client/transfer-messages'
import { createWebHost, type WebHost } from '../src/host/server'
import { chromePath, removeTempDir } from './platform'

const client = fileURLToPath(new URL('../src/client/', import.meta.url))
const HARNESS = `
  import { createRoot } from 'react-dom/client'
  import { LocaleProvider } from '@vis/ui-kit'
  import '@vis/ui-kit/theme.css'
  import './app.css'
  import { RpcError } from './rpc'
  import { CloudDownloadDialog, CloudTransferDialog } from './ProjectPackage'
  const calls = []
  const events = []
  const settled = []
  const queues = {}
  const gates = {}
  let root
  let shown
  // Each method answers from its queue in order and repeats the last answer, like a daemon whose state stopped moving.
  // An answer's after replaces other queues when it settles, so a mutation (not the test) moves the daemon state: the polling
  // dialog can never see the new state before the click that causes it. An answer with a gate waits for release(gate).
  const rpc = {
    call(method, params) {
      calls.push({ method, params: structuredClone(params) })
      const queue = queues[method]
      if (!queue || !queue.length) return Promise.reject(new Error('No fixture for ' + method))
      const next = queue.length > 1 ? queue.shift() : queue[0]
      const settle = () => {
        for (const [other, answers] of Object.entries(next.after ?? {})) queues[other] = answers
        settled.push(method)
        if (next.error) throw new RpcError(next.error.code, next.error.message ?? next.error.code, next.error)
        return structuredClone(next.result)
      }
      return next.gate ? new Promise(resolve => { gates[next.gate] = resolve }).then(settle) : Promise.resolve().then(settle)
    },
  }
  const render = () => {
    const { kind, locale, props } = shown
    const common = { rpc, pollMs: 40, onClose: () => events.push(['close']) }
    root.render(<LocaleProvider locale={locale} setLocale={() => {}}>{kind === 'upload'
      ? <CloudTransferDialog {...common} onSourceTrashed={id => events.push(['trashed', id])} onOpenCloudProject={id => events.push(['openCloud', id])} {...props} />
      : <CloudDownloadDialog {...common} onOpenLocalSpace={id => events.push(['openLocal', id])} {...props} />}</LocaleProvider>)
  }
  window.harness = {
    calls, events, settled,
    respond(method, answers) { queues[method] = answers },
    release(gate) { gates[gate]() },
    mount(kind, locale, props) {
      root?.unmount()
      root = createRoot(document.getElementById('root'))
      shown = { kind, locale, props }
      render()
    },
    // Rerenders the mounted dialog with new props, as a host does when its data refreshes.
    update(props) { shown = { ...shown, props: { ...shown.props, ...props } }; render() },
  }
`

type Answer = ({ result: unknown } | { error: Record<string, unknown> }) & { after?: Record<string, Answer[]>; gate?: string }
type Call = { method: string; params: Record<string, unknown> }
const { progress, resume, rebind, cancel, trashAllowed, trashBlocked, downloadReady, downloadImported } = transferDialogFixtures
const id = progress.id
const projectId = 'b'.repeat(64)
const TEAMS = [
  { id: 'team-studio', name: 'Studio', storage: { usedBytes: 2 * 1024 ** 3, limitBytes: 10 * 1024 ** 3 } },
  { id: 'team-lab', name: 'Lab', storage: { usedBytes: 9.5 * 1024 ** 2, limitBytes: 10 * 1024 ** 2 } },
]
const UPLOAD = { spaceId: 'space-film', name: 'Film', teams: TEAMS }
const DOWNLOAD = { projectId, name: 'Film' }
const started = (status: { id: string; op: unknown }) => ({ result: { id: status.id, op: status.op } })
const downloadProgress = { ...progress, op: { ...progress.op, kind: 'download' as const, progress: { phase: 'building' as const, done: 1, total: 2 } } }
const lostReply = { error: { code: 'unavailable', message: 'Not connected' } }
// What the dialog receives for an error answer: the harness wraps it in an RpcError with the fields as data.
const rpcError = (fields: { code: string; message: string }) => Object.assign(new Error(fields.message), { code: fields.code, data: fields })

const ready = existsSync(chromePath())
let browser: Browser
let host: WebHost
let staticDir: string
let page: Page
const errors: string[] = []

async function open(locale: Locale) {
  page = await browser.newPage({ locale, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.stack ?? error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.goto(host.url)
  await page.waitForFunction(() => 'harness' in window)
  return { c: transferCopy(locale), f: formatter(locale) }
}
const respond = (method: string, ...answers: Answer[]) => page.evaluate(([m, a]) => (window as any).harness.respond(m, a), [method, answers] as const)
const mount = (kind: 'upload' | 'download', locale: Locale, props: object) => page.evaluate(([k, l, p]) => (window as any).harness.mount(k, l, p), [kind, locale, props] as const)
const calls = (method: string): Promise<Call[]> => page.evaluate(m => (window as any).harness.calls.filter((call: Call) => call.method === m), method)
const events = (): Promise<unknown[]> => page.evaluate(() => (window as any).harness.events)
const update = (props: object) => page.evaluate(p => (window as any).harness.update(p), props)
const release = (gate: string) => page.evaluate(g => (window as any).harness.release(g), gate)
const settled = (method: string): Promise<number> => page.evaluate(m => (window as any).harness.settled.filter((name: string) => name === m).length, method)
const stored = (key: string) => page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? 'null'), key)
const UPLOAD_KEY = 'vis.cloudTransfer.upload:space-film'
const DOWNLOAD_KEY = `vis.cloudTransfer.download:${'b'.repeat(64)}`
// Seeds what an earlier session left in storage: an action already followed by id unless the params say otherwise.
const seed = (key: string, params: object, fields: object = { id: transferDialogFixtures.progress.id }) =>
  page.evaluate(([k, v]) => localStorage.setItem(k, v), [key, JSON.stringify({ clientActionId: 'fixture-action', params, ...fields })] as const)
const UPLOAD_PARAMS = { spaceId: 'space-film', teamId: 'team-studio', name: 'Film', includeHistory: true }
const button = (name: string) => page.getByRole('button', { name, exact: true })
// Simulates an app restart: the page reloads, and only what the dialog wrote to storage survives.
async function restart() {
  await page.reload()
  await page.waitForFunction(() => 'harness' in window)
}

describe.skipIf(!ready)('Wave 4 Desktop cloud transfer dialogs', () => {
  beforeAll(async () => {
    staticDir = mkdtempSync(join(tmpdir(), 'vis-transfer-e2e-'))
    await build({
      stdin: { contents: HARNESS, resolveDir: client, loader: 'tsx', sourcefile: 'transfer-harness.tsx' },
      bundle: true, format: 'esm', platform: 'browser', jsx: 'automatic', outfile: join(staticDir, 'harness.js'), logLevel: 'silent',
    })
    writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>')
    host = await createWebHost({ socketPath: join(staticDir, 'no-studiod'), tokenPath: join(staticDir, 'no-token'), staticDir })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  afterEach(async () => {
    await page?.close()
    expect(errors.splice(0)).toEqual([])
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    if (staticDir) removeTempDir(staticDir)
  })

  it.each(['en', 'zh-CN'] as const)('shows the pre-flight checklist, team room and name rules before a transfer (%s)', async locale => {
    const { c, f } = await open(locale)
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await mount('upload', locale, UPLOAD)
    const dialog = page.getByRole('dialog', { name: c.uploadTitle('Film'), exact: true })
    const checklist = dialog.getByRole('region', { name: locale === 'en' ? 'Before you transfer' : '传输前检查', exact: true })
    const moves = checklist.getByRole('region', { name: c.moves, exact: true })
    for (const line of [c.movesNodes('3', '1'), c.movesVersions('3', '2'), c.movesAssets('1', '1'), c.movesEntities('0'), c.totalSize(f.bytes(transferChecklistFixture.totalSize))]) {
      await moves.getByText(line, { exact: true }).waitFor()
    }
    await checklist.getByRole('region', { name: c.stays, exact: true }).getByText(c.staysList('1', '1', '0', '0'), { exact: true }).waitFor()
    await checklist.getByRole('region', { name: c.fonts, exact: true }).getByText('Example Sans').waitFor()
    const privacy = checklist.getByRole('region', { name: c.privacy, exact: true })
    await privacy.getByText('m…@example.com', { exact: true }).waitFor()
    await privacy.getByText(c.warning_email, { exact: true }).waitFor()
    await dialog.getByText(c.teamStorage(f.bytes(TEAMS[0]!.storage.usedBytes), f.bytes(TEAMS[0]!.storage.limitBytes)), { exact: true }).waitFor()
    expect(await page.getByText(c.teamStorageLow(f.bytes(transferChecklistFixture.totalSize)), { exact: false }).count()).toBe(0)
    // The Lab team is nearly full: the room indicator warns without blocking, since the cloud skips files it already has.
    await dialog.getByRole('combobox', { name: c.team, exact: true }).selectOption('team-lab')
    await dialog.getByText(c.teamStorageLow(f.bytes(transferChecklistFixture.totalSize)), { exact: false }).waitFor()
    const start = button(c.start)
    expect(await start.isEnabled()).toBe(true)
    const name = dialog.getByRole('textbox', { name: c.cloudName, exact: true })
    expect(await name.inputValue()).toBe('Film')
    await name.fill('   ')
    await dialog.getByText(c.nameInvalid, { exact: true }).waitFor()
    expect(await start.isDisabled()).toBe(true)
    await name.fill('Film cut')
    await expect.poll(() => start.isEnabled()).toBe(true)
    await dialog.getByRole('checkbox', { name: c.includeHistory }).uncheck()
    await expect.poll(async () => (await calls('cloud.transferPreview')).map(call => call.params)).toEqual([
      { spaceId: 'space-film', includeHistory: true }, { spaceId: 'space-film', includeHistory: false },
    ])
    expect(await calls('cloud.transferStart')).toEqual([])
  })

  it('blocks a transfer whose content list is over the 8 MiB manifest limit and says how to fix it', async () => {
    const { c, f } = await open('en')
    await respond('cloud.transferPreview', { result: manifestSizeBlockFixture })
    await mount('upload', 'en', UPLOAD)
    const alert = page.getByRole('dialog').getByRole('alert')
    await alert.getByText(c.tooLargeTitle, { exact: true }).waitFor()
    await alert.getByText(c.manifestBlocked(f.bytes(PROJECT_PACKAGE_LIMITS.maxManifestBytes)), { exact: true }).waitFor()
    expect(c.manifestBlocked(f.bytes(PROJECT_PACKAGE_LIMITS.maxManifestBytes))).toContain('8 MB')
    expect(await button(c.start).isDisabled()).toBe(true)
    expect(await button(c.start).getAttribute('aria-describedby')).toBe(await alert.getAttribute('id'))
    expect(await calls('cloud.transferStart')).toEqual([])
  })

  it('reuses one clientActionId for retries of a start and mints a new one for new inputs and new transfers', async () => {
    const { c } = await open('en')
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', lostReply, lostReply, started(progress))
    await respond('cloud.transferStatus', { result: progress })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    await page.getByRole('alert').getByText(c.startFailed('Not connected'), { exact: true }).waitFor()
    await button(c.retryStart).click()
    await expect.poll(async () => (await calls('cloud.transferStart')).length).toBe(2)
    await page.getByRole('alert').waitFor()
    // Changing the inputs makes a different action, even right after a failure.
    await page.getByRole('textbox', { name: c.cloudName, exact: true }).fill('Film cut')
    await button(c.start).click()
    const progressRegion = page.getByRole('region', { name: c.progress, exact: true })
    await progressRegion.getByText(c.phaseStep(c.phase_rebuilding, '1', '4'), { exact: false }).waitFor()
    await progressRegion.getByRole('progressbar', { name: c.progress, exact: true }).waitFor()
    await progressRegion.getByText(c.closeHint, { exact: true }).waitFor()
    const [first, retry, renamed] = (await calls('cloud.transferStart')).map(call => call.params)
    expect(first).toEqual({ spaceId: 'space-film', teamId: 'team-studio', name: 'Film', includeHistory: true, clientActionId: expect.any(String) })
    expect(retry).toEqual(first)
    expect(renamed).toEqual({ ...first, name: 'Film cut', clientActionId: expect.any(String) })
    expect(renamed!.clientActionId).not.toBe(first!.clientActionId)

    // Only the cancel moves the daemon to cancelled; until it settles, status keeps answering progress.
    await respond('cloud.transferCancel', { result: cancel, after: { 'cloud.transferStatus': [{ result: cancel }] } })
    await button(c.cancelTransfer).click()
    await progressRegion.getByText(c.cancelled, { exact: true }).waitFor()
    expect((await calls('cloud.transferCancel')).map(call => call.params)).toEqual([{ id }])
    await respond('cloud.transferStart', started(progress))
    await respond('cloud.transferStatus', { result: progress })
    await button(c.newTransfer).click()
    await button(c.start).click()
    await progressRegion.getByText(c.state_running, { exact: true }).waitFor()
    const again = (await calls('cloud.transferStart')).at(-1)!.params
    // The form keeps the inputs; only the action is new.
    expect(again).toEqual({ ...renamed, clientActionId: expect.any(String) })
    expect(new Set([first!.clientActionId, renamed!.clientActionId, again.clientActionId]).size).toBe(3)
  })

  it('ends an action the cloud refused so the next start is a new action', async () => {
    const { c } = await open('en')
    const refusal = { code: 'quota_exceeded', reason: 'cloud.transfer_limit', params: { limit: 3 }, cloudStatus: 409, message: 'Transfer limit' }
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', { error: refusal }, started(progress))
    await respond('cloud.transferStatus', { result: progress })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    await page.getByRole('alert').getByText(c.startFailed(describeError({ data: refusal }, 'en')), { exact: true }).waitFor()
    expect(describeError({ data: refusal }, 'en')).toBe('Your team can run at most 3 project transfers at once. Wait for one to finish and try again')
    await button(c.start).click()
    await page.getByRole('region', { name: c.progress, exact: true }).waitFor()
    const [refused, next] = (await calls('cloud.transferStart')).map(call => call.params)
    expect(next!.clientActionId).not.toBe(refused!.clientActionId)
  })

  it('resumes a transfer after a restart and renews the upload when files are still missing', async () => {
    const { c, f } = await open('en')
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', started(resume))
    await respond('cloud.transferStatus', { result: resume })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    const region = page.getByRole('region', { name: c.progress, exact: true })
    await region.getByText(c.bytes(f.bytes(4096), f.bytes(8192)), { exact: true }).waitFor()

    await restart()
    // The first read after the restart fails; the dialog says so and keeps watching until studiod answers.
    await respond('cloud.transferStatus', lostReply, { result: resume })
    await mount('upload', 'en', UPLOAD)
    await region.getByRole('alert').getByText(c.statusFailed('Not connected'), { exact: true }).waitFor()
    await region.getByText(c.state_open, { exact: true }).waitFor()
    await expect.poll(() => region.getByRole('alert').count()).toBe(0)
    await region.getByText(c.bytes(f.bytes(4096), f.bytes(8192)), { exact: true }).waitFor()
    await region.getByText(c.resumeHint, { exact: true }).waitFor()
    expect((await calls('cloud.transferStatus'))[0]!.params).toEqual({ id })
    expect(await calls('cloud.transferStart')).toEqual([])
    expect(await calls('cloud.transferPreview')).toEqual([])

    await respond('cloud.transferStatus', { result: rebind })
    await region.getByText(c.files('1', '3'), { exact: true }).waitFor()
    // Status keeps reporting the stalled upload until the resume itself renews it.
    await respond('cloud.transferResume', { result: progress, after: { 'cloud.transferStatus': [{ result: progress }] } })
    const reads = (await calls('cloud.transferStatus')).length
    await expect.poll(async () => (await calls('cloud.transferStatus')).length).toBeGreaterThan(reads + 1)
    await region.getByText(c.files('1', '3'), { exact: true }).waitFor()
    expect(await region.getByText(c.state_running, { exact: true }).count()).toBe(0)
    await button(c.resume).click()
    await region.getByText(c.state_running, { exact: true }).waitFor()
    expect((await calls('cloud.transferResume')).map(call => call.params)).toEqual([{ id }])
  })

  it('moves the source to Recently deleted only when eligible and after the author confirms', async () => {
    const { c } = await open('en')
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', started(trashAllowed))
    await respond('cloud.transferStatus', { result: trashAllowed })
    await respond('cloud.transferTrashSource', { result: { ok: true } })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    const trash = page.getByRole('region', { name: c.trashTitle, exact: true })
    await page.getByText(c.succeeded, { exact: true }).waitFor()
    await trash.getByRole('button', { name: c.trashOffer, exact: true }).click()
    const confirm = trash.getByRole('group', { name: c.trashConfirmButton, exact: true })
    await confirm.getByText(c.trashConfirm('Film'), { exact: true }).waitFor()
    await confirm.getByRole('button', { name: c.keepLocal, exact: true }).click()
    await expect.poll(() => confirm.count()).toBe(0)
    expect(await calls('cloud.transferTrashSource')).toEqual([])
    await trash.getByRole('button', { name: c.trashOffer, exact: true }).click()
    await confirm.getByRole('button', { name: c.trashConfirmButton, exact: true }).click()
    await trash.getByText(c.trashed, { exact: true }).waitFor()
    expect((await calls('cloud.transferTrashSource')).map(call => call.params)).toEqual([{ id, confirm: true }])
    await button(c.openCloud).click()
    expect(await events()).toEqual([['trashed', 'space-film'], ['openCloud', projectId]])
  })

  it('explains why the source stays when the trash guard does not hold', async () => {
    const { c } = await open('en')
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', started(trashBlocked))
    await respond('cloud.transferStatus', { result: trashBlocked })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    const trash = page.getByRole('region', { name: c.trashTitle, exact: true })
    await trash.getByText(c.trashBlocked, { exact: true }).waitFor()
    const offer = trash.getByRole('button', { name: c.trashOffer, exact: true })
    expect(await offer.isDisabled()).toBe(true)
    expect(await page.getByRole('button', { name: c.trashOffer, exact: true }).getAttribute('aria-describedby')).toBe(await trash.getByText(c.trashBlocked).getAttribute('id'))
    await expect.poll(async () => (await calls('cloud.transferStatus')).length).toBeGreaterThan(0)
    expect(await calls('cloud.transferTrashSource')).toEqual([])
    await button(c.close).click()
    expect(await events()).toEqual([['close']])
    // Closing a finished transfer forgets it: reopening starts from the checklist.
    await restart()
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).waitFor()
    expect(await calls('cloud.transferStatus')).toEqual([])
  })

  it('offers a new transfer when studiod no longer serves the remembered one to this account', async () => {
    const { c } = await open('en')
    const saved = { clientActionId: 'fixture-action', params: { spaceId: 'space-film', teamId: 'team-studio', name: 'Film', includeHistory: true }, id }
    await page.evaluate(value => localStorage.setItem('vis.cloudTransfer.upload:space-film', value), JSON.stringify(saved))
    const denied = { code: 'forbidden', reason: 'cloud.access_ended', message: 'The transfer is unavailable to this account' }
    await respond('cloud.transferStatus', { error: denied })
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await mount('upload', 'en', UPLOAD)
    const region = page.getByRole('region', { name: c.progress, exact: true })
    await region.getByRole('alert').getByText(c.statusFailed('You no longer have access to this cloud project'), { exact: true }).waitFor()
    expect(await button(c.resume).count()).toBe(0)
    expect(await button(c.cancelTransfer).count()).toBe(0)
    // A refused read stops the polling instead of retrying forever.
    const reads = (await calls('cloud.transferStatus')).length
    await page.waitForTimeout(300)
    expect(await calls('cloud.transferStatus')).toHaveLength(reads)
    await button(c.newTransfer).click()
    await button(c.start).waitFor()
    expect(await page.evaluate(() => localStorage.getItem('vis.cloudTransfer.upload:space-film'))).toBeNull()
  })

  it('follows a download that studiod staged but could not start in the cloud, and resumes it', async () => {
    const { c } = await open('en')
    const unreachable = { code: 'unavailable', reason: 'cloud.request_failed', cloudStatus: 503, transferId: id, message: 'Cloud transfer start was interrupted' }
    await respond('cloud.downloadStart', { error: unreachable })
    await respond('cloud.transferStatus', lostReply)
    await mount('download', 'en', DOWNLOAD)
    await button(c.download).click()
    const region = page.getByRole('region', { name: c.downloadProgress, exact: true })
    await region.getByText(c.downloadResumeHint, { exact: true }).waitFor()
    await respond('cloud.transferResume', { result: downloadReady, after: { 'cloud.transferStatus': [{ result: downloadReady }] } })
    await button(c.downloadResume).click()
    await region.getByText(c.ready, { exact: true }).waitFor()
    expect((await calls('cloud.transferResume')).map(call => call.params)).toEqual([{ id }])
    expect(await calls('cloud.downloadStart')).toHaveLength(1)
  })

  it.each(['en', 'zh-CN'] as const)('downloads a snapshot without comments and imports it once even when the reply is lost (%s)', async locale => {
    const { c, f } = await open(locale)
    await mount('download', locale, DOWNLOAD)
    const dialog = page.getByRole('dialog', { name: c.downloadTitle('Film'), exact: true })
    const snapshot = dialog.getByRole('region', { name: c.snapshot, exact: true })
    await snapshot.getByText(c.snapshotExcludes, { exact: true }).waitFor()
    expect(c.snapshotExcludes).toContain(locale === 'en' ? 'Comments, reviews and Team inbox items' : '评论、审阅和团队收件箱')
    await snapshot.getByText(c.snapshotIncludes, { exact: true }).waitFor()
    await respond('cloud.downloadStart', started(downloadProgress))
    await respond('cloud.transferStatus', { result: downloadProgress })
    await button(c.download).click()
    const region = dialog.getByRole('region', { name: c.downloadProgress, exact: true })
    await region.getByText(c.phaseStep(c.phase_building, '1', '2'), { exact: false }).waitFor()
    await respond('cloud.transferStatus', { result: downloadReady })
    await region.getByText(c.ready, { exact: true }).waitFor()
    await region.getByText(c.readySize(f.bytes(65536), '0'), { exact: true }).waitFor()
    expect((await calls('cloud.downloadStart')).map(call => call.params)).toEqual([{ projectId, includeHistory: true, clientActionId: expect.any(String) }])

    await respond('cloud.downloadImport', lostReply, { result: downloadImportReplayFixture })
    await button(c.importLocal).click()
    await dialog.getByRole('alert').getByText(c.importFailed('Not connected'), { exact: true }).waitFor()
    await button(c.importLocal).click()
    await region.getByText(c.imported, { exact: true }).waitFor()
    expect((await calls('cloud.downloadImport')).map(call => call.params)).toEqual([{ id }, { id }])
    await button(c.openLocal).click()
    expect(await events()).toEqual([['openLocal', downloadImportReplayFixture.spaceId]])
  })

  it('shows an already imported download after a restart without importing again', async () => {
    const { c } = await open('en')
    await respond('cloud.downloadStart', started(downloadReady))
    await respond('cloud.transferStatus', { result: downloadReady })
    await mount('download', 'en', DOWNLOAD)
    await button(c.download).click()
    await button(c.importLocal).waitFor()
    await restart()
    await respond('cloud.transferStatus', { result: downloadImported })
    await mount('download', 'en', DOWNLOAD)
    await page.getByRole('region', { name: c.downloadProgress, exact: true }).getByText(c.imported, { exact: true }).waitFor()
    await button(c.openLocal).click()
    expect(await events()).toEqual([['openLocal', downloadImported.importedSpaceId]])
    expect(await calls('cloud.downloadImport')).toEqual([])
    expect(await calls('cloud.downloadStart')).toEqual([])
  })

  it.each(['en', 'zh-CN'] as const)('renders every structured transfer failure through the ui-kit reason dictionary (%s)', async locale => {
    const { c } = await open(locale)
    const saved = { clientActionId: 'fixture-action', params: { spaceId: 'space-film', teamId: 'team-studio', name: 'Film', includeHistory: true }, id }
    await page.evaluate(value => localStorage.setItem('vis.cloudTransfer.upload:space-film', value), JSON.stringify(saved))
    const region = page.getByRole('region', { name: c.progress, exact: true })
    const seen = new Set<string>()
    for (const error of transferReasonFixtures) {
      await respond('cloud.transferStatus', { result: { ...cancel, op: { ...cancel.op, state: 'failed', error } } })
      await mount('upload', locale, UPLOAD)
      const text = describeError({ error }, locale)
      await region.getByRole('alert').getByText(text, { exact: true }).waitFor()
      await region.getByText(c.failed, { exact: true }).waitFor()
      seen.add(text)
    }
    // Every reason has its own sentence; none falls back to the generic cloud failure.
    expect(seen.size).toBe(transferReasonFixtures.length)
    expect(seen).not.toContain(describeError({ error: { code: 'x', reason: 'cloud.request_failed' } }, locale))
    expect(seen).toContain(locale === 'en' ? 'Your team doesn’t have enough cloud storage (8 KB of 8 KB used, 4 KB more needed). Free up space and try again' : '团队云端存储空间不足（已用 8 KB，共 8 KB，还需要 4 KB），请腾出空间后重试')
    expect(seen).toContain(locale === 'en' ? 'This upload or download has expired. Start it again' : '这次上传或下载已过期，请重新开始')
    // Internal validator tokens never reach the author: the fixture's check is 'rows', the media one 'kind'.
    for (const text of seen) expect(text).not.toMatch(/\brows\b|\bkind\b/)
  })

  it('never moves the transfer to another team when the chosen or remembered team leaves the list', async () => {
    const { c } = await open('en')
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', started(progress))
    await respond('cloud.transferStatus', { result: progress })
    await mount('upload', 'en', UPLOAD)
    const team = page.getByRole('combobox', { name: c.team, exact: true })
    await team.selectOption('team-lab')
    await expect.poll(() => button(c.start).isEnabled()).toBe(true)
    // The host refreshes its team list and the chosen team is no longer in it.
    await update({ teams: [TEAMS[0]] })
    await page.getByText(c.teamGone, { exact: true }).waitFor()
    expect(await team.inputValue()).toBe('team-lab')
    expect(await team.getAttribute('aria-invalid')).toBe('true')
    expect(await page.getByRole('option', { name: c.teamUnavailable, exact: true }).evaluate(option => (option as HTMLOptionElement).disabled)).toBe(true)
    expect(await button(c.start).isDisabled()).toBe(true)
    await team.selectOption('team-studio')
    await expect.poll(() => page.getByText(c.teamGone, { exact: true }).count()).toBe(0)
    await button(c.start).click()
    await page.getByRole('region', { name: c.progress, exact: true }).waitFor()
    expect((await calls('cloud.transferStart')).map(call => call.params.teamId)).toEqual(['team-studio'])

    // A start remembered from before a restart keeps its team too, even when that team is gone now.
    await restart()
    await seed(UPLOAD_KEY, { ...UPLOAD_PARAMS, teamId: 'team-gone' }, {})
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await mount('upload', 'en', UPLOAD)
    await page.getByText(c.teamGone, { exact: true }).waitFor()
    expect(await team.inputValue()).toBe('team-gone')
    await expect.poll(async () => (await calls('cloud.transferPreview')).length).toBe(1)
    expect(await button(c.start).isDisabled()).toBe(true)
    expect(await calls('cloud.transferStart')).toEqual([])
  })

  it('keeps Resume and Cancel when the cloud rejects the data grant, and resumes the transfer', async () => {
    const { c } = await open('en')
    await seed(UPLOAD_KEY, UPLOAD_PARAMS)
    const rejected = { code: 'data_forbidden', reason: 'cloud.access_ended', cloudStatus: 403, message: 'The data grant was rejected' }
    await respond('cloud.transferStatus', { error: rejected })
    await respond('cloud.transferResume', { result: progress, after: { 'cloud.transferStatus': [{ result: progress }] } })
    await mount('upload', 'en', UPLOAD)
    const region = page.getByRole('region', { name: c.progress, exact: true })
    await region.getByRole('alert').getByText(c.statusFailed(describeError(rpcError(rejected), 'en')), { exact: true }).waitFor()
    expect(await button(c.resume).isEnabled()).toBe(true)
    expect(await button(c.cancelTransfer).isEnabled()).toBe(true)
    expect(await button(c.newTransfer).count()).toBe(0)
    // Resuming renews the grant, so the dialog keeps watching instead of giving the action up.
    const reads = (await calls('cloud.transferStatus')).length
    await expect.poll(async () => (await calls('cloud.transferStatus')).length).toBeGreaterThan(reads)
    await button(c.resume).click()
    await region.getByText(c.state_running, { exact: true }).waitFor()
    await expect.poll(() => region.getByRole('alert').count()).toBe(0)
    expect((await calls('cloud.transferResume')).map(call => call.params)).toEqual([{ id }])
    expect(await stored(UPLOAD_KEY)).toMatchObject({ id })
  })

  it.each([
    ['op_not_found', { code: 'op_not_found', cloudStatus: 404, message: 'The cloud has no record of this transfer' }],
    ['project_deleted', { code: 'project_deleted', reason: 'cloud.access_ended', cloudStatus: 410, message: 'The cloud project was deleted' }],
    ['role_forbidden', { code: 'role_forbidden', reason: 'cloud.access_ended', cloudStatus: 403, message: 'The role no longer allows this' }],
  ] as const)('treats a transfer the cloud ended for good (%s) as finished and forgets it on Close', async (_code, purged) => {
    const { c } = await open('en')
    await seed(UPLOAD_KEY, UPLOAD_PARAMS)
    await respond('cloud.transferStatus', { error: purged })
    await mount('upload', 'en', UPLOAD)
    const region = page.getByRole('region', { name: c.progress, exact: true })
    await region.getByRole('alert').getByText(c.statusFailed(describeError(rpcError(purged), 'en')), { exact: true }).waitFor()
    expect(await button(c.resume).count()).toBe(0)
    expect(await button(c.cancelTransfer).count()).toBe(0)
    await button(c.newTransfer).waitFor()
    // Negative check: a dead id is not read again.
    const reads = (await calls('cloud.transferStatus')).length
    await page.waitForTimeout(300)
    expect(await calls('cloud.transferStatus')).toHaveLength(reads)
    await button(c.close).click()
    expect(await events()).toEqual([['close']])
    expect(await stored(UPLOAD_KEY)).toBeNull()
    await restart()
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).waitFor()
    expect(await calls('cloud.transferStatus')).toEqual([])
  })

  it.each(['en', 'zh-CN'] as const)('says the privacy check is incomplete when it stopped early with nothing listed (%s)', async locale => {
    const { c } = await open(locale)
    const truncated = { ...transferChecklistFixture, warnings: [], preview: { ...transferChecklistFixture.preview, warnings: [], warningsTruncated: true } }
    await respond('cloud.transferPreview', { result: truncated })
    await mount('upload', locale, UPLOAD)
    const privacy = page.getByRole('region', { name: c.privacy, exact: true })
    await privacy.getByText(c.privacyIncomplete, { exact: false }).waitFor()
    expect(await privacy.getByText(c.privacyNone, { exact: false }).count()).toBe(0)
    expect(c.privacyIncomplete).toContain(locale === 'en' ? 'stopped early' : '检查已提前结束')
    expect(c.privacyIncomplete).not.toBe(c.privacyNone)
  })

  it('keeps the newer start when a superseded start replies late', async () => {
    const { c } = await open('en')
    const newer = { ...progress, id: 'f81d4fae-7dec-41d0-a765-00a0c91e6bf7' }
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', { ...started(progress), gate: 'first' }, started(newer))
    await respond('cloud.transferStatus', { result: newer })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    await expect.poll(async () => (await calls('cloud.transferStart')).length).toBe(1)
    expect(await stored(UPLOAD_KEY)).toEqual({ clientActionId: expect.any(String), params: UPLOAD_PARAMS })
    // The author switches to another project and back while that start is still in flight, then starts a renamed transfer.
    await update({ spaceId: 'space-other' })
    await button(c.start).waitFor()
    await update({ spaceId: 'space-film' })
    await page.getByRole('textbox', { name: c.cloudName, exact: true }).fill('Film cut')
    await button(c.start).click()
    await page.getByRole('region', { name: c.progress, exact: true }).getByText(c.state_running, { exact: true }).waitFor()
    const [first, second] = (await calls('cloud.transferStart')).map(call => call.params)
    expect(second!.clientActionId).not.toBe(first!.clientActionId)
    const kept = { clientActionId: second!.clientActionId, params: { ...UPLOAD_PARAMS, name: 'Film cut' }, id: newer.id }
    await expect.poll(() => stored(UPLOAD_KEY)).toEqual(kept)
    await release('first')
    await expect.poll(() => settled('cloud.transferStart')).toBe(2)
    expect(await stored(UPLOAD_KEY)).toEqual(kept)
    await restart()
    await respond('cloud.transferStatus', { result: newer })
    await mount('upload', 'en', UPLOAD)
    await page.getByRole('region', { name: c.progress, exact: true }).getByText(c.state_running, { exact: true }).waitFor()
    expect((await calls('cloud.transferStatus'))[0]!.params).toEqual({ id: newer.id })
  })

  it('follows a start that replied after the dialog was reopened instead of starting a second transfer', async () => {
    const { c } = await open('en')
    await respond('cloud.transferPreview', { result: transferChecklistFixture })
    await respond('cloud.transferStart', { ...started(progress), gate: 'first' }, started({ ...progress, id: 'f81d4fae-7dec-41d0-a765-00a0c91e6bf7' }))
    await respond('cloud.transferStatus', { result: progress })
    await mount('upload', 'en', UPLOAD)
    await button(c.start).click()
    await expect.poll(async () => (await calls('cloud.transferStart')).length).toBe(1)
    await update({ spaceId: 'space-other' })
    await button(c.start).waitFor()
    await update({ spaceId: 'space-film' })
    // The first start lands while the reopened dialog still shows the form.
    await release('first')
    await expect.poll(async () => (await stored(UPLOAD_KEY))?.id).toBe(id)
    await page.getByRole('textbox', { name: c.cloudName, exact: true }).fill('Film cut')
    await button(c.start).click()
    await page.getByRole('region', { name: c.progress, exact: true }).getByText(c.state_running, { exact: true }).waitFor()
    expect(await calls('cloud.transferStart')).toHaveLength(1)
    expect((await calls('cloud.transferStatus')).map(call => call.params)).toContainEqual({ id })
    expect(await stored(UPLOAD_KEY)).toMatchObject({ params: UPLOAD_PARAMS, id })
  })

  it('keeps reading a ready snapshot, so an import an earlier window began shows its local project', async () => {
    const { c } = await open('en')
    await seed(DOWNLOAD_KEY, { projectId, includeHistory: true })
    // studiod moves on by itself here: the import runs there, not in this window.
    await respond('cloud.transferStatus', { result: downloadReady }, { result: downloadReady }, { result: downloadImported })
    await mount('download', 'en', DOWNLOAD)
    const region = page.getByRole('region', { name: c.downloadProgress, exact: true })
    await region.getByText(c.ready, { exact: true }).waitFor()
    await region.getByText(c.imported, { exact: true }).waitFor()
    await button(c.openLocal).waitFor()
    expect(await calls('cloud.downloadImport')).toEqual([])
  })

  it('retires the ready snapshot when the import finds it expired', async () => {
    const { c } = await open('en')
    await seed(DOWNLOAD_KEY, { projectId, includeHistory: true })
    const expired = { ...downloadReady, op: { ...downloadReady.op, state: 'expired' as const } }
    const gone = { code: 'op_expired', reason: 'cloud.data_expired', message: 'The snapshot expired' }
    await respond('cloud.transferStatus', { result: downloadReady })
    await respond('cloud.downloadImport', { error: gone, after: { 'cloud.transferStatus': [{ result: expired }] } })
    await mount('download', 'en', DOWNLOAD)
    const region = page.getByRole('region', { name: c.downloadProgress, exact: true })
    await region.getByText(c.ready, { exact: true }).waitFor()
    await button(c.importLocal).click()
    await region.getByText(c.downloadExpired, { exact: true }).waitFor()
    await region.getByRole('alert').getByText(c.importFailed(describeError(rpcError(gone), 'en')), { exact: true }).waitFor()
    expect(await region.getByText(c.ready, { exact: true }).count()).toBe(0)
    expect(await button(c.importLocal).count()).toBe(0)
    expect(await button(c.cancelDownload).count()).toBe(0)
    await button(c.newDownload).click()
    await button(c.download).waitFor()
    expect(await stored(DOWNLOAD_KEY)).toBeNull()
    expect(await calls('cloud.downloadImport')).toHaveLength(1)
  })

  it('lets the author close the dialog and cancel during a long import, then shows the cancelled outcome', async () => {
    const { c } = await open('en')
    await seed(DOWNLOAD_KEY, { projectId, includeHistory: true })
    const cancelled = { ...downloadReady, op: { ...downloadReady.op, state: 'cancelled' as const } }
    await respond('cloud.transferStatus', { result: downloadReady })
    await respond('cloud.downloadImport', { error: { code: 'cancelled', message: 'The import was stopped' }, gate: 'import' })
    await respond('cloud.transferCancel', { result: cancelled, after: { 'cloud.transferStatus': [{ result: cancelled }] } })
    await mount('download', 'en', DOWNLOAD)
    await button(c.importLocal).click()
    const region = page.getByRole('region', { name: c.downloadProgress, exact: true })
    await region.getByText(c.importing, { exact: true }).waitFor()
    // Closing leaves the import to studiod and keeps the action, so reopening shows how it ended.
    await button(c.close).click()
    expect(await events()).toEqual([['close']])
    expect(await stored(DOWNLOAD_KEY)).toMatchObject({ id })
    await button(c.cancelDownload).click()
    await expect.poll(() => settled('cloud.transferCancel')).toBe(1)
    await release('import')
    await region.getByText(c.downloadCancelled, { exact: true }).waitFor()
    await expect.poll(() => settled('cloud.downloadImport')).toBe(1)
    expect(await page.getByRole('alert').count()).toBe(0)
    expect(await button(c.importLocal).count()).toBe(0)
    expect(await button(c.cancelDownload).count()).toBe(0)
    expect((await calls('cloud.transferCancel')).map(call => call.params)).toEqual([{ id }])
  })

  it('shows a committed import even when the remote op reads cancelled', async () => {
    const { c } = await open('en')
    await seed(DOWNLOAD_KEY, { projectId, includeHistory: true })
    await respond('cloud.transferStatus', { result: { ...downloadImported, op: { ...downloadImported.op, state: 'cancelled' } } })
    await mount('download', 'en', DOWNLOAD)
    const region = page.getByRole('region', { name: c.downloadProgress, exact: true })
    await region.getByText(c.imported, { exact: true }).waitFor()
    expect(await region.getByText(c.downloadCancelled, { exact: true }).count()).toBe(0)
    expect(await button(c.newDownload).count()).toBe(0)
    expect(await page.getByRole('alert').count()).toBe(0)
    await button(c.openLocal).click()
    expect(await events()).toEqual([['openLocal', downloadImported.importedSpaceId]])
    expect(await calls('cloud.downloadImport')).toEqual([])
  })
})
