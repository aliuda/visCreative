import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LibrarySkill, ReferenceSkill, SpaceSummary } from '@vis/protocol'
import { type Browser, chromium, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir, spawnNodeFixture } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const chrome = chromePath()
const ready = existsSync(chrome) && existsSync(join(root, 'services/studiod/dist/studiod.mjs')) && existsSync(join(root, 'apps/web/dist/vis-web.mjs'))
const artifacts = '/tmp/vis-next/rfc58-reference-skills'
const processes: ChildProcess[] = []
const errors: string[] = []
let dir: string
let projects: string
let browser: Browser
let page: Page
let admin: StudiodLink
let project: SpaceSummary
let url: string
let sequence = 0
const rid = () => `reference-skills-e2e-${++sequence}`
const settings = () => page.getByRole('dialog', { name: '设置', exact: true })
const library = () => settings().getByRole('region', { name: '我的 Skill', exact: true })
const examples = () => library().getByRole('list', { name: 'Skill 示例', exact: true })
const button = (name: string) => library().getByRole('button', { name, exact: true })
const skills = async (): Promise<LibrarySkill[]> => (await admin.call('skill.libraryList', {})).skills
const references = async (): Promise<ReferenceSkill[]> => (await admin.call('skill.libraryList', {})).references
const shot = (name: string) => page.screenshot({ path: join(artifacts, `${name}.png`), animations: 'disabled' })
async function start(script: string, env: Record<string, string>, pattern: RegExp): Promise<string> {
  const proc = spawnNodeFixture(script, env)
  processes.push(proc)
  return new Promise((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error(`Startup timed out: ${script}\n${output}`)), 15_000)
    const data = (chunk: Buffer) => { output += chunk; const match = output.match(pattern); if (match) { clearTimeout(timeout); resolve(match[1] ?? match[0]) } }
    proc.stdout!.on('data', data)
    proc.stderr!.on('data', data)
    proc.once('error', reject)
    proc.once('exit', code => { clearTimeout(timeout); reject(new Error(`Process exited (${code}): ${output}`)) })
  })
}

describe.skipIf(!ready)('RFC 0058 2.5 reference editing skills', () => {
  beforeAll(async () => {
    mkdirSync(artifacts, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-reference-skills-data-'))
    projects = mkdtempSync(join(tmpdir(), 'vis-reference-skills-projects-'))
    const env = { VIS_DATA_DIR: dir, VIS_PROJECTS_DIR: projects, VIS_CLI_BIN_DIR: join(root, 'apps/cli/dist'), VIS_CODEX_PATH: join(root, 'apps/web/e2e/fake-codex.mjs') }
    await start(join(root, 'services/studiod/dist/studiod.mjs'), env, /\[studiod\] Started /)
    url = await start(join(root, 'apps/web/dist/vis-web.mjs'), env, /(http:\/\/127\.0\.0\.1:\d+\/#t=\S+)/)
    admin = await openStudiodLink({ socketPath: studiodEndpoint(dir), tokenPath: join(dir, 'run/studiod.token') })
    project = await admin.call('space.create', { requestId: rid(), name: '示例项目', rootPath: join(projects, 'first') })
    browser = await chromium.launch({ executablePath: chrome, headless: true })
    page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.stack ?? error.message))
    await page.goto(url)
  }, 30_000)
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await shot('failure')
  })
  afterAll(async () => {
    admin?.close()
    await browser?.close()
    for (const proc of processes) proc.kill('SIGINT')
    await Promise.all(processes.map(proc => proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => proc.once('exit', () => resolve()))))
    removeTempDir(dir)
    removeTempDir(projects)
  }, 30_000)

  it('previews an example, copies it without leaving the list, and uses only the author\'s edited copy in a project', async () => {
    await page.getByRole('button', { name: '切换项目', exact: true }).click()
    await page.getByRole('menu', { name: '项目', exact: true }).getByRole('menuitem').filter({ has: page.getByText(project.name, { exact: true }) }).click()
    await expect.poll(() => page.getByRole('button', { name: '切换项目', exact: true }).textContent()).toContain(project.name)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await settings().getByRole('button', { name: '我的 Skill', exact: true }).click()
    await library().waitFor()
    const summary = library().getByText('Skill 示例（7）', { exact: true })
    await summary.waitFor()
    // Collapsed until the author asks, and nothing is installed by looking
    expect(await examples().isVisible()).toBe(false)
    await summary.focus()
    await page.keyboard.press('Enter')
    await examples().waitFor()
    expect(await examples().getByRole('listitem').count()).toBe(7)
    await shot('examples')

    const [beatCut] = await references()
    await button('预览 踩点剪辑').click()
    const preview = library().getByRole('region', { name: '踩点剪辑 的正文', exact: true })
    expect(await preview.textContent()).toBe(beatCut!.body)
    const previewBox = await preview.boundingBox()
    const listBox = await examples().boundingBox()
    expect(previewBox!.x).toBeGreaterThanOrEqual(listBox!.x)
    expect(previewBox!.x + previewBox!.width).toBeLessThanOrEqual(listBox!.x + listBox!.width + 1)
    await shot('preview')
    await button('预览 踩点剪辑').click()
    await preview.waitFor({ state: 'detached' })
    expect(await skills()).toEqual([])
    expect((await admin.call('skill.list', { spaceId: project.spaceId })).skills).toEqual([])

    // The list stays: the row says it is there now, its button opens the copy, and a notice leads to the saved skill
    const row = examples().getByRole('listitem').filter({ hasText: '踩点剪辑' })
    await button('复制 踩点剪辑 到我的 Skill').click()
    await library().getByText('已将「踩点剪辑」复制到我的 Skill。可以改成你自己的做法。', { exact: true }).waitFor()
    await row.getByText('已加入我的 Skill', { exact: true }).waitFor()
    expect(await examples().isVisible()).toBe(true)
    expect(await library().getByLabel('名称', { exact: true }).count()).toBe(0)
    expect(await button('复制 踩点剪辑 到我的 Skill').count()).toBe(0)
    await expect.poll(() => button('打开我的 踩点剪辑').evaluate(element => element === document.activeElement)).toBe(true)
    await shot('copied-in-place')
    await button('查看 踩点剪辑').click()
    await expect.poll(() => button('编辑 beat-cut').evaluate(element => element === document.activeElement)).toBe(true)
    const [copied] = await skills()
    expect(copied).toMatchObject({ name: 'beat-cut', revision: 1, addToNewProjects: false })
    expect(existsSync(join(project.rootPath, 'skills/beat-cut'))).toBe(false)

    await button('打开我的 踩点剪辑').click()
    await expect.poll(() => library().getByLabel('名称', { exact: true }).inputValue()).toBe('beat-cut')
    expect(await library().getByLabel('Skill 正文', { exact: true }).inputValue()).toBe(beatCut!.body)
    expect(await button('重新读取').count()).toBe(0)
    const mine = '# 我的踩点\n\n只在重拍上切，其余留给呼吸。\n'
    await library().getByLabel('Skill 正文', { exact: true }).fill(mine)
    await button('保存到我的 Skill').click()
    await library().getByText('已保存到我的 Skill。', { exact: true }).waitFor()
    await button('返回我的 Skill').click()
    // The section stays open across the editor
    await row.getByText('已加入我的 Skill', { exact: true }).waitFor()
    expect(await button('复制 踩点剪辑 到我的 Skill').count()).toBe(0)
    await button('在此项目使用 beat-cut').click()
    await library().getByText(/^已复制到此项目/).waitFor()
    expect(readFileSync(join(project.rootPath, 'skills/beat-cut/SKILL.md'), 'utf8')).toContain(mine)
    expect(JSON.parse(readFileSync(join(project.rootPath, 'skills/beat-cut/.vis-skill-origin.json'), 'utf8'))).toMatchObject({ skillId: copied!.skillId })
    await button('打开我的 踩点剪辑').click()
    await expect.poll(() => library().getByLabel('Skill 正文', { exact: true }).inputValue()).toBe(mine)
    await button('返回我的 Skill').click()
    expect(errors).toEqual([])
  }, 40_000)

  it('shows the shadowed state in English, and offers the example again once the author deletes their copy', async () => {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    try {
      const english = await context.newPage()
      english.setDefaultTimeout(5000)
      english.on('pageerror', error => errors.push(error.stack ?? error.message))
      await english.goto(url)
      await english.getByRole('button', { name: 'Settings', exact: true }).click()
      const dialog = english.getByRole('dialog', { name: 'Settings', exact: true })
      await dialog.getByRole('button', { name: 'My skills', exact: true }).click()
      await dialog.getByText('Example skills (7)', { exact: true }).click()
      const row = dialog.getByRole('list', { name: 'Example skills', exact: true }).getByRole('listitem').filter({ hasText: 'Cut on the beat' })
      await row.getByText('In My skills', { exact: true }).waitFor()
      await row.scrollIntoViewIfNeeded()
      await english.screenshot({ path: join(artifacts, 'shadowed-en.png'), animations: 'disabled' })
      const [mine] = await skills()
      await admin.call('skill.libraryDelete', { skillId: mine!.skillId, expectedRevision: mine!.revision })
      await row.getByRole('button', { name: 'Copy Cut on the beat to My skills', exact: true }).click()
      await dialog.getByText('Copied “Cut on the beat” to My skills. Change it to suit the way you work.', { exact: true }).waitFor()
      const [again, ...others] = await skills()
      expect(others).toEqual([])
      expect(again!.skillId).not.toBe(mine!.skillId)
    } finally { await context.close() }
    expect(errors).toEqual([])
  })

  it('makes one copy when the connection drops, whether the request or its response was lost', async () => {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, reducedMotion: 'reduce' })
    try {
      const lossy = await context.newPage()
      lossy.setDefaultTimeout(5000)
      const requests: { requestId: string; referenceId: string }[] = []
      let lose: 'request' | 'response' | undefined
      await lossy.routeWebSocket(/.*/, socket => {
        const server = socket.connectToServer()
        let lost: number | undefined
        const drop = () => { lose = undefined; void server.close(); void socket.close() }
        socket.onMessage(message => {
          const call = JSON.parse(String(message))
          if (call.method === 'skill.installReference') {
            requests.push(call.params)
            if (lose === 'request') return drop()
            if (lose === 'response') lost = call.id
          }
          server.send(message)
        })
        server.onMessage(message => {
          if (lost !== undefined && JSON.parse(String(message)).id === lost) return drop()
          socket.send(message)
        })
      })
      await lossy.goto(url)
      await lossy.getByRole('button', { name: '设置', exact: true }).click()
      const dialog = lossy.getByRole('dialog', { name: '设置', exact: true })
      await dialog.getByRole('button', { name: '我的 Skill', exact: true }).click()
      await dialog.getByText('Skill 示例（7）', { exact: true }).click()
      const named = async (name: string) => (await skills()).filter(skill => skill.name === name).length

      lose = 'request'
      const copy = dialog.getByRole('button', { name: '复制 剪掉静音 到我的 Skill', exact: true })
      await copy.click()
      await dialog.getByRole('alert').waitFor()
      expect(await named('trim-silence')).toBe(0)
      // Retry as the author would, until the page has reconnected
      await expect.poll(async () => {
        if (await copy.isVisible() && await copy.isEnabled()) await copy.click()
        return named('trim-silence')
      }, { timeout: 10_000, interval: 300 }).toBe(1)
      await dialog.getByText('已将「剪掉静音」复制到我的 Skill。可以改成你自己的做法。', { exact: true }).waitFor()
      expect(requests).toHaveLength(2)
      expect(requests[1]).toEqual(requests[0])

      lose = 'response'
      await dialog.getByRole('button', { name: '复制 改为竖屏构图 到我的 Skill', exact: true }).click()
      await dialog.getByRole('button', { name: '打开我的 改为竖屏构图', exact: true }).waitFor()
      expect(await named('vertical-reframe')).toBe(1)
      expect(requests).toHaveLength(3)
    } finally { await context.close() }
  })
})
