import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createMockProvider } from '../../../packages/generation/src/index'
import { codexRuntime } from '../../../services/studiod/src/codex'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const cli = join(root, 'apps/cli/dist/vis.mjs')
const ready = existsSync(chromePath()) && existsSync(cli) && existsSync(join(root, 'apps/web/dist/client/index.html'))
const artifacts = '/tmp/vis-next/compact'
const rid = () => crypto.randomUUID()
let dir: string
let daemon: Studiod
let host: WebHost
let admin: StudiodLink
let browser: Browser
let page: Page
let sessionId: string
let workDir: string
const errors: string[] = []
const panel = () => page.locator('.vis-session-panel')
const input = () => panel().getByRole('textbox', { name: 'Message the Agent', exact: true })
const option = () => panel().getByRole('option', { name: /^\/compact/ })
const notice = (text: RegExp) => panel().locator('.is-notice').filter({ hasText: text })
const session = async () => (await admin.call('session.list')).sessions.find(session => session.sessionId === sessionId)!
const outcome = (value: 'ok' | 'fail' | 'hang') => writeFileSync(join(workDir, '.vis-e2e-compact'), value)
const agentCalls = () => readFileSync(join(workDir, '.vis-e2e-agent.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method: string; prompt?: string })
const shot = (name: string) => page.screenshot({ path: join(artifacts, name), animations: 'disabled' })

describe.skipIf(!ready)('/compact in a Codex session', () => {
  beforeAll(async () => {
    mkdirSync(artifacts, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-compact-'))
    const dataDir = join(dir, 'data')
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    daemon = await startStudiod({ dataDir, studiodVersion: 'compact-e2e', secretStore: createMemorySecretStore(),
      runtimes: { codex: codexRuntime({ dataDir, socketPath: studiodEndpoint(dataDir), codexPath: join(root, 'apps/web/e2e/fake-codex.mjs'), visMcp: { command: process.execPath, args: [cli, 'mcp'] } }) },
      providers: [createMockProvider({ latencyMs: 0 })], defaults: { image: { provider: 'mock' }, video: { provider: 'mock' } },
    })
    const { spaceId } = daemon.spaces.create('Compact acceptance')
    admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
    await admin.call('events.subscribe', { spaceId })
    const { item } = await admin.call('work.create', { requestId: rid(), title: 'Long talk', chat: { agentKind: 'codex' } })
    sessionId = item.sessions[0]!.sessionId
    workDir = (await session()).workDir
    host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir: join(root, 'apps/web/dist/client') })
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(() => localStorage.setItem('vis.session.width', '520'))
    await page.goto(host.url)
    await page.getByRole('tab', { name: 'Canvas', exact: true }).click()
    await page.locator('.vis-work-tree').getByRole('listitem', { name: /^Long talk,/ }).click()
    await input().waitFor()
  })
  afterAll(async () => {
    await page?.close(); await browser?.close(); admin?.close(); await host?.close(); await daemon?.stop('user_quit')
    vi.unstubAllEnvs()
    removeTempDir(dir)
  })

  it('explains when there is nothing to compact yet and keeps the draft', async () => {
    await input().fill('/compact')
    await input().press('Enter')
    await panel().getByRole('alert').filter({ hasText: 'This session has no conversation to compact yet' }).waitFor()
    expect(await input().textContent()).toBe('/compact')
  })

  it('is offered after /, completes with one Enter, runs with the next, and shows progress and Stop', async () => {
    await input().fill('Keep the lantern dark')
    await input().press('Enter')
    await panel().locator('.is-assistant').filter({ hasText: 'Keep the lantern dark' }).waitFor()
    await expect.poll(async () => (await session()).activeTurnId).toBeNull()

    await input().fill('/co')
    await option().waitFor()
    await shot('picker.png')
    await input().press('Enter')
    expect(await input().textContent()).toBe('/compact')
    expect(await panel().locator('.is-user').count()).toBe(1)

    outcome('hang')
    await input().press('Enter')
    const block = panel().locator('.vis-work-block.is-running')
    await block.getByRole('status').filter({ hasText: 'Compacting context…' }).waitFor()
    await expect.poll(() => input().textContent()).toBe('')
    await expect.poll(() => agentCalls().some(call => call.method === 'thread/compact/start')).toBe(true)
    await shot('running.png')

    // Busy: a second one is refused with the reason and nothing is queued
    await input().fill('/compact')
    await input().press('Enter')
    await panel().getByRole('alert').filter({ hasText: 'Wait for the current turn to finish' }).waitFor()
    expect((await session()).queuedMessageCount).toBe(0)
    await input().fill('')
    await panel().getByRole('button', { name: 'Stop', exact: true }).last().click()
    await notice(/Compaction stopped/).waitFor()
    await block.waitFor({ state: 'detached' })
  })

  it('reports a failure, then a success, and the conversation goes on in the same thread with its history', async () => {
    outcome('fail')
    await input().fill('/compact')
    await input().press('Enter')
    await notice(/was not compacted and the conversation is unchanged: The model service is unavailable/).waitFor()
    await expect.poll(async () => (await session()).activeTurnId).toBeNull()

    outcome('ok')
    await input().fill('/compact')
    await input().press('Enter')
    await notice(/Context compacted/).waitFor()
    await expect.poll(async () => (await session()).activeTurnId).toBeNull()
    await shot('done.png')
    rmSync(join(workDir, '.vis-e2e-compact'))

    await input().fill('And the river?')
    await input().press('Enter')
    await panel().locator('.is-assistant').filter({ hasText: 'And the river?' }).waitFor()
    await panel().locator('.is-user').filter({ hasText: 'Keep the lantern dark' }).waitFor()
    const calls = agentCalls()
    expect(calls.filter(call => call.method === 'thread/start')).toHaveLength(1)
    // The command never reaches the Agent as text
    expect(calls.filter(call => call.prompt?.includes('/compact'))).toEqual([])
    expect(calls.filter(call => call.method === 'turn/start')).toHaveLength(2)
  })

  it('refuses extra text beside the command without sending it', async () => {
    await expect.poll(async () => (await session()).activeTurnId).toBeNull()
    const sent = await panel().locator('.is-user').count()
    await input().fill('/compact keep the shot list')
    await input().press('Enter')
    await panel().getByRole('alert').filter({ hasText: '/compact takes no extra text' }).waitFor()
    expect(await input().textContent()).toBe('/compact keep the shot list')
    expect(await panel().locator('.is-user').count()).toBe(sent)
    expect(errors).toEqual([])
  })
})
