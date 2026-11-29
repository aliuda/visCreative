import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { startStudiod, type Studiod } from '../../../services/studiod/src/studiod'
import { createMemorySecretStore } from '../../../services/studiod/src/secret-store'
import { cloudServer } from '../../../services/studiod/src/testing/cloud-server'
import { createWebHost, type WebHost } from '../src/host/server'
import { openStudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir } from './platform'

const dirs: string[] = []
const hosts: WebHost[] = []
const daemons: Studiod[] = []
let browser: Browser
let mock: Awaited<ReturnType<typeof cloudServer>>
let staticDir: string
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'vis-cloud-e2e-')); dirs.push(dir); return dir }
const errors: string[] = []

beforeAll(async () => {
  staticDir = temp()
  await build({
    entryPoints: [fileURLToPath(new URL('./cloud-account-harness.tsx', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', jsx: 'automatic', outfile: join(staticDir, 'harness.js'),
    logLevel: 'silent',
  })
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/harness.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>')
  mock = await cloudServer()
  browser = await chromium.launch({ executablePath: chromePath(), headless: true })
})
afterAll(async () => {
  await browser?.close()
  for (const host of hosts) await host.close()
  for (const daemon of daemons) await daemon.stop('user_quit')
  await mock?.close()
  for (const dir of dirs) removeTempDir(dir)
})
async function setup(configured: boolean, locale: 'en' | 'zh-CN') {
  const dataDir = temp()
  const projectsDir = temp()
  vi.stubEnv('VIS_PROJECTS_DIR', projectsDir)
  let daemon: Studiod
  try {
    daemon = await startStudiod({
      dataDir, studiodVersion: 'test', runtimes: {}, providers: [], defaults: {},
      ...(configured ? { cloudApiBase: mock.base } : {}), cloudSecretStore: createMemorySecretStore(),
    })
  } finally { vi.unstubAllEnvs() }
  daemons.push(daemon)
  const space = daemon.spaces.create('Local film')
  const host = await createWebHost({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath, staticDir })
  hosts.push(host)
  const page = await browser.newPage({ locale, viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
  page.setDefaultTimeout(5000)
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(host.url.replace('/#', `/?locale=${locale}#`))
  return { page, host, daemon, space, projectsDir }
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

it('keeps device verification inside the project switcher and dismisses it on cloud selection', async () => {
  mock.pollResult('authorization_pending')
  const { page, daemon, host } = await setup(true, 'en')
  await button(page, 'Switch project').click()
  const menu = page.getByRole('menu', { name: 'Project', exact: true })
  await menu.getByRole('button', { name: 'Sign in to cloud', exact: true }).click()
  // The code the author compares with the website sits in its own block; the link stays readable beneath it.
  const code = menu.getByRole('group', { name: 'Verification code: ABCD', exact: true })
  expect(await code.locator('output').textContent()).toBe('ABCD')
  await code.getByRole('button', { name: 'Copy verification code', exact: true }).waitFor()
  await menu.getByText('Or open in browser:', { exact: true }).waitFor()
  await menu.getByRole('link', { name: `${mock.base}/verify`, exact: true }).waitFor()
  mock.advance()
  mock.approve()
  await menu.getByRole('menuitem', { name: 'Film · Studio · Editor', exact: true }).click()
  await expect.poll(() => menu.count()).toBe(0)
  await expect.poll(() => page.evaluate(() => (window as unknown as { canvasTickets: unknown[] }).canvasTickets.length)).toBe(1)
  await page.close()
  await host.close()
  hosts.splice(hosts.indexOf(host), 1)
  await daemon.stop('user_quit')
  daemons.splice(daemons.indexOf(daemon), 1)
})

it('keeps the unconfigured local project switcher free of cloud and Team entries', async () => {
  const count = mock.requests.length
  const { page } = await setup(false, 'en')
  await button(page, 'Switch project').click()
  await page.getByRole('menuitem', { name: 'Local film', exact: true }).waitFor()
  expect(await page.getByRole('region', { name: 'Cloud account' }).count()).toBe(0)
  expect(await page.getByRole('region', { name: 'Cloud projects' }).count()).toBe(0)
  expect(await page.getByRole('region', { name: 'Team inbox', exact: true }).count()).toBe(0)
  expect(mock.requests).toHaveLength(count)
  await page.close()
})

it.each(['en', 'zh-CN'] as const)('signs in, lists cloud projects, streams Team actions and exports no credentials (%s)', async locale => {
  const zh = locale === 'zh-CN'
  mock.pollResult('authorization_pending')
  mock.resetInbox()
  const { page, host, daemon, space, projectsDir } = await setup(true, locale)
  const account = page.getByRole('region', { name: zh ? '云端账号' : 'Cloud account', exact: true })
  await account.getByRole('button', { name: zh ? '登录云端账号' : 'Sign in to cloud', exact: true }).click()
  await account.getByRole('group', { name: zh ? '验证码：ABCD' : 'Verification code: ABCD', exact: true }).waitFor()
  await account.getByRole('button', { name: zh ? '在浏览器中验证' : 'Verify in browser' }).click()
  expect(await page.evaluate(() => (window as any).openedUrls)).toContain(`${mock.base}/verify`)
  mock.approve()
  await account.getByRole('button', { name: zh ? '退出登录' : 'Sign out', exact: true }).waitFor()
  await button(page, zh ? '切换项目' : 'Switch project').click()
  await page.getByRole('heading', { name: zh ? '本地项目' : 'Local projects', exact: true }).waitFor()
  await page.getByRole('region', { name: zh ? '云端项目' : 'Cloud projects', exact: true }).getByRole('menuitem', { name: zh ? 'Film · Studio · 编辑者' : 'Film · Studio · Editor', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).canvasTickets.length)).toBe(1)
  expect(await page.evaluate(() => (window as any).canvasTickets[0])).toEqual({ ticket: mock.ticket, expiresAt: mock.now() + 60000, webSocketUrl: `${mock.base.replace('http:', 'ws:')}/v1/canvas/ws` })
  await page.keyboard.press('Escape')
  const team = page.getByRole('region', { name: zh ? '团队收件箱' : 'Team inbox', exact: true })
  await team.getByRole('article', { name: 'Review the cut', exact: true }).waitFor()
  const review = team.getByRole('article', { name: 'Review the cut', exact: true })
  await review.getByRole('button', { name: zh ? '静音项目' : 'Mute project', exact: true }).click()
  await review.getByRole('button', { name: zh ? '取消静音项目' : 'Unmute project', exact: true }).waitFor()
  expect(await team.getByRole('article', { name: 'A comment mentions you' }).count()).toBe(0)
  expect(await review.count()).toBe(1)
  await review.getByRole('button', { name: zh ? '标为已读' : 'Mark read', exact: true }).click()
  await team.getByLabel(zh ? '0 条未读团队通知' : '0 unread team notifications', { exact: true }).waitFor()
  await review.getByRole('button', { name: zh ? '标记完成' : 'Mark done', exact: true }).click()
  await expect.poll(() => review.count()).toBe(0)
  await team.getByRole('tab', { name: zh ? '已完成' : 'Done', exact: true }).click()
  expect(await team.getByRole('tab', { name: zh ? '已完成' : 'Done', exact: true }).getAttribute('aria-selected')).toBe('true')
  await review.getByRole('button', { name: zh ? '移回待处理' : 'Move back', exact: true }).click()
  await team.getByRole('tab', { name: zh ? '待处理' : 'Open', exact: true }).click()
  await review.waitFor()
  mock.items[0]!.threadSummary = 'Updated review'
  mock.push()
  await team.getByRole('article', { name: 'Updated review', exact: true }).waitFor()
  mock.items[0]!.threadSummary = 'Review the cut'

  const admin = await openStudiodLink({ socketPath: daemon.socketPath, tokenPath: daemon.tokenPath })
  const targetDir = temp()
  try {
    const result = await admin.call('space.exportPackage', { spaceId: space.spaceId, targetDir })
    expect(existsSync(join(result.path, 'manifest.json'))).toBe(true)
    const scan = (dir: string): boolean => readdirSync(dir, { withFileTypes: true }).some(entry => entry.isDirectory() ? scan(join(dir, entry.name)) : readFileSync(join(dir, entry.name)).includes(Buffer.from(mock.token)))
    expect(scan(result.path)).toBe(false)
    expect(scan(projectsDir)).toBe(false)
  } finally { admin.close() }
  await account.getByRole('button', { name: zh ? '退出登录' : 'Sign out', exact: true }).click()
  await account.getByRole('button', { name: zh ? '登录云端账号' : 'Sign in to cloud', exact: true }).waitFor()
  expect(await team.count()).toBe(0)
  expect(errors).toEqual([])
  await page.close()
  await host.close()
  hosts.splice(hosts.indexOf(host), 1)
  await daemon.stop('user_quit')
  daemons.splice(daemons.indexOf(daemon), 1)
})
