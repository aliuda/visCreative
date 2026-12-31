// RFC 0033 step c: a Global skill reaches existing and new projects live, gives way to a project's own, and leaves with one
// switch. Real studiod, web host and Chrome; Agents are a local fake.
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LibrarySkill, SkillView, SpaceSummary, WorkItemView } from '@vis/protocol'
import { type Browser, chromium, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'
import { chromePath, removeTempDir, spawnNodeFixture } from './platform'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const chrome = chromePath()
const ready = existsSync(chrome) && existsSync(join(root, 'services/studiod/dist/studiod.mjs')) && existsSync(join(root, 'apps/web/dist/vis-web.mjs'))
const artifacts = join(tmpdir(), 'vis-global-skills')
const processes: ChildProcess[] = []
const errors: string[] = []
let data: string
let projects: string
let browser: Browser
let page: Page
let admin: StudiodLink
let first: SpaceSummary
let second: SpaceSummary
let sequence = 0
const rid = () => `global-skills-${++sequence}`
const settings = () => page.getByRole('dialog', { name: '设置', exact: true })
const library = () => settings().getByRole('region', { name: '我的 Skill', exact: true })
const manager = () => page.getByRole('dialog', { name: '项目 Skill', exact: true })
const composer = () => page.getByRole('textbox', { name: '给 Agent 发消息', exact: true })
const globalSwitch = (name: string) => library().getByRole('switch', { name: `全局使用 ${name}`, exact: true })
const chip = (name: string) => page.locator('.vis-composer .vis-skill-chip').filter({ hasText: name })
const skillNamed = async (name: string): Promise<LibrarySkill> => (await admin.call('skill.libraryList', {})).skills.find((skill: LibrarySkill) => skill.name === name)
const offered = async (project: SpaceSummary): Promise<SkillView[]> => (await admin.call('fs.listSkills', { spaceId: project.spaceId })).skills

async function start(script: string, env: Record<string, string>, pattern: RegExp): Promise<string> {
  const proc = spawnNodeFixture(script, env)
  processes.push(proc)
  return new Promise((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error(`Startup timed out: ${script}\n${output}`)), 15_000)
    const read = (chunk: Buffer) => { output += chunk; const match = output.match(pattern); if (match) { clearTimeout(timeout); resolve(match[1] ?? match[0]) } }
    proc.stdout!.on('data', read)
    proc.stderr!.on('data', read)
    proc.once('error', reject)
    proc.once('exit', code => { clearTimeout(timeout); reject(new Error(`Process exited (${code}): ${output}`)) })
  })
}
async function saveSkill(name: string, body: string) {
  const { drafts } = await admin.call('skill.importDrafts', { requestId: rid(), files: [{ filename: 'a.md', content: `---\nname: ${name}\ndescription: ${name} 的说明\n---\n${body}` }] })
  await admin.call('skill.librarySave', { requestId: rid(), draftId: drafts[0].draftId, expectedRevision: 1, name, description: `${name} 的说明`, body })
}
async function openProject(project: SpaceSummary, item?: WorkItemView) {
  const back = page.getByRole('button', { name: '返回列表', exact: true })
  if (await back.isVisible()) await back.click()
  await page.getByRole('button', { name: '切换项目', exact: true }).click()
  await page.getByRole('menu', { name: '项目', exact: true }).getByRole('menuitem').filter({ has: page.getByText(project.name, { exact: true }) }).click()
  await expect.poll(() => page.getByRole('button', { name: '切换项目', exact: true }).textContent()).toContain(project.name)
  if (!item) return
  await page.getByRole('region', { name: '工作区', exact: true }).getByRole('listitem', { name: new RegExp(`^${item.title}，`) }).click()
  await composer().waitFor()
}
async function openLibrary() {
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await settings().getByRole('button', { name: '我的 Skill', exact: true }).click()
  await library().waitFor()
}
async function closeSettings() {
  await settings().getByRole('button', { name: '关闭设置', exact: true }).click()
  await settings().waitFor({ state: 'hidden' })
}
async function choose(name: string) {
  await page.getByRole('button', { name: 'Skill', exact: true }).click()
  await page.getByRole('listbox', { name: 'Skill', exact: true }).getByRole('option', { name: new RegExp(`^/${name}`, 'i') }).click()
}
async function send(text: string) {
  await composer().focus()
  await page.keyboard.type(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}
const createWork = async (project: SpaceSummary, title: string): Promise<WorkItemView> => (await admin.call('work.create', { requestId: rid(), spaceId: project.spaceId, title, chat: { agentKind: 'codex' } })).item
const evidence = (item: WorkItemView) => {
  const file = join(item.workDir, '.vis-e2e-agent.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
}
/** The fake Agent opened exactly this file, chosen in the text and as its native input, from a folder it was told to scan. */
async function readBy(item: WorkItemView, count: number, path: string, body: string) {
  await expect.poll(() => evidence(item).filter(entry => entry.method === 'author-skill-read').length, { timeout: 10_000 }).toBe(count)
  const log = evidence(item)
  const read = log.filter(entry => entry.method === 'author-skill-read').at(-1)
  expect(read.path).toBe(path)
  expect(read.body).toContain(body)
  expect(log.filter(entry => entry.method === 'turn/start').at(-1).nativeSkills).toMatchObject([{ type: 'skill', path }])
  expect(log.filter(entry => entry.method === 'turn/start').at(-1).extraRoots).toContain(dirname(dirname(path)))
}

describe.skipIf(!ready)('RFC 0033 Global skills', () => {
  beforeAll(async () => {
    mkdirSync(artifacts, { recursive: true })
    data = mkdtempSync(join(tmpdir(), 'vis-global-data-'))
    projects = realpathSync(mkdtempSync(join(tmpdir(), 'vis-global-projects-')))
    const env = { VIS_DATA_DIR: data, VIS_PROJECTS_DIR: projects, VIS_CLI_BIN_DIR: join(root, 'apps/cli/dist'), VIS_CODEX_PATH: join(root, 'apps/web/e2e/fake-codex.mjs') }
    await start(join(root, 'services/studiod/dist/studiod.mjs'), env, /\[studiod\] Started /)
    const url = await start(join(root, 'apps/web/dist/vis-web.mjs'), env, /(http:\/\/127\.0\.0\.1:\d+\/#t=\S+)/)
    admin = await openStudiodLink({ socketPath: studiodEndpoint(data), tokenPath: join(data, 'run/studiod.token') })
    first = await admin.call('space.create', { requestId: rid(), name: '短片 · 初剪', rootPath: join(projects, 'first') })
    second = await admin.call('space.create', { requestId: rid(), name: '短片 · 续集', rootPath: join(projects, 'second') })
    await saveSkill('calm-cut', '第一版：停顿留满。')
    await saveSkill('other-method', '无关的方法。')
    browser = await chromium.launch({ executablePath: chrome, headless: true })
    page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.stack ?? error.message))
    await page.goto(url)
    await page.getByRole('button', { name: '设置', exact: true }).waitFor()
  }, 30_000)
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(artifacts, 'global-failure.png'), animations: 'disabled' })
  })
  afterAll(async () => {
    admin?.close()
    await browser?.close()
    for (const proc of processes) proc.kill('SIGINT')
    await Promise.all(processes.map(proc => proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => proc.once('exit', () => resolve()))))
    removeTempDir(data)
    removeTempDir(projects)
  }, 30_000)

  it('one switch offers a skill in every project at once; an Agent in an existing project reads it, then its next version', async () => {
    const item = await createWork(second, '续集剪辑')
    mkdirSync(join(second.rootPath, 'skills/aaa-local'), { recursive: true })
    writeFileSync(join(second.rootPath, 'skills/aaa-local/SKILL.md'), '---\nname: aaa-local\ndescription: 项目自己的\n---\n本地内容')
    await openProject(first)
    await openLibrary()
    const control = globalSwitch('calm-cut')
    expect(await control.isChecked()).toBe(false)
    await control.click()
    await expect.poll(() => control.isChecked()).toBe(true)
    await library().getByText('此项目可用', { exact: true }).waitFor()
    await closeSettings()
    expect(readdirSync(join(first.rootPath, 'skills'))).toEqual([])

    await openProject(second, item)
    await page.getByRole('button', { name: 'Skill', exact: true }).click()
    const option = page.getByRole('listbox', { name: 'Skill', exact: true }).getByRole('option', { name: /^\/calm-cut/ })
    await option.getByText('全局', { exact: true }).waitFor()
    await option.click()
    await send('author-skill-read calm-cut')
    const [, started] = await offered(second)
    await readBy(item, 1, started!.path, '第一版：停顿留满。')
    await expect.poll(() => chip('calm-cut').count()).toBe(0)

    // An edit reaches a chip chosen before it: same choice, new version
    await choose('calm-cut')
    const live = await skillNamed('calm-cut')
    await admin.call('skill.librarySave', { requestId: rid(), skillId: live.skillId, expectedRevision: live.revision, name: 'calm-cut', description: 'calm-cut 的说明', body: '第二版：停顿减半。', globalAware: true })
    const next = (await offered(second)).find(skill => skill.name === 'calm-cut')!
    expect(next.path).not.toBe(started!.path)
    await expect.poll(() => chip('calm-cut').getAttribute('title')).toBe(next.path)
    await page.getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByRole('option', { name: /^\/calm-cut ✓/ }).waitFor()
    await page.keyboard.press('Escape')
    await admin.call('events.subscribe', { spaceId: second.spaceId })
    await expect.poll(async () => (await admin.call('session.list', { spaceId: second.spaceId })).sessions[0].activeTurnId, { timeout: 10_000 }).toBeNull()
    await send('author-skill-read calm-cut')
    await readBy(item, 2, next.path, '第二版：停顿减半。')
    expect(readdirSync(join(second.rootPath, 'skills'))).toEqual(['aaa-local'])
    expect(errors).toEqual([])
  }, 60_000)

  it('a new project has it without a copy, and a copy made there takes over until it is removed', async () => {
    const made: SpaceSummary = await admin.call('space.create', { requestId: rid(), name: '全新项目', rootPath: join(projects, 'fresh') })
    const item = await createWork(made, '全新剪辑')
    expect(made.skippedSkills).toBeUndefined()
    expect(readdirSync(join(made.rootPath, 'skills'))).toEqual([])
    await page.reload()
    await openProject(made, item)
    await page.getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByRole('button', { name: '管理', exact: true }).click()
    await manager().waitFor()
    const group = manager().getByRole('region', { name: '全局 Skill', exact: true })
    await group.getByText('calm-cut', { exact: true }).waitFor()
    await manager().getByText('此项目还没有自己的 Skill。', { exact: true }).waitFor()
    await group.getByRole('button', { name: '在此项目创建 calm-cut 的副本', exact: true }).click()
    await group.getByText('此项目使用自己的同名 Skill', { exact: true }).waitFor()
    const copy = join(made.rootPath, 'skills/calm-cut/SKILL.md')
    expect(readFileSync(copy, 'utf8')).toContain('第二版：停顿减半。')
    writeFileSync(copy, '---\nname: calm-cut\ndescription: 本项目的节奏\n---\n只属于这个项目。')
    await page.screenshot({ path: join(artifacts, '05-skill-manager-global.png'), animations: 'disabled' })
    await manager().getByRole('button', { name: '关闭', exact: true }).click()
    await choose('calm-cut')
    await send('author-skill-read calm-cut')
    await readBy(item, 1, realpathSync(copy), '只属于这个项目。')
    expect((await offered(second)).find(skill => skill.name === 'calm-cut')!.scope).toBe('global')

    await page.getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByRole('button', { name: '管理', exact: true }).click()
    await manager().getByRole('button', { name: '移除 calm-cut', exact: true }).click()
    await page.getByText('移除后，只要没有其他同名内容，此项目将改用全局版本。', { exact: true }).waitFor()
    await page.getByRole('button', { name: '确认移除', exact: true }).click()
    await group.getByText('此项目可用', { exact: true }).waitFor()
    expect(existsSync(copy)).toBe(false)
    // From here the author can go straight to the switch
    await group.getByRole('button', { name: '在设置中管理', exact: true }).click()
    await library().waitFor()
    await closeSettings()
    expect(errors).toEqual([])
  }, 60_000)

  it('removes the folder of the row the author chose when a damaged copy and another skill share a name', async () => {
    const made: SpaceSummary = await admin.call('space.create', { requestId: rid(), name: '同名整理', rootPath: join(projects, 'twins') })
    const live = await skillNamed('other-method')
    await admin.call('skill.use', { requestId: rid(), spaceId: made.spaceId, skillId: live.skillId, version: live.version })
    const file = (folder: string) => join(made.rootPath, 'skills', folder, 'SKILL.md')
    writeFileSync(file('other-method'), '损坏的副本')
    mkdirSync(join(made.rootPath, 'skills/a-real'))
    writeFileSync(file('a-real'), '---\nname: other-method\ndescription: 完好的那一个\n---\n正文')
    const item = await createWork(made, '整理')
    await page.reload()
    await openProject(made, item)
    await page.getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByRole('button', { name: '管理', exact: true }).click()
    const rows = manager().getByRole('button', { name: '移除 other-method', exact: true })
    await expect.poll(() => rows.count()).toBe(2)
    await rows.nth(1).click()
    const removing = page.getByRole('dialog', { name: '移除 Skill', exact: true })
    await removing.getByText('other-method', { exact: true }).waitFor()
    // Changed while the question is open: nothing moves, and the list starts over
    writeFileSync(file('other-method'), '又改了一次')
    await removing.getByRole('button', { name: '确认移除', exact: true }).click()
    await manager().getByText('“other-method”在列出后有改动，未移除任何内容。', { exact: false }).waitFor()
    expect([existsSync(file('a-real')), existsSync(file('other-method'))]).toEqual([true, true])
    await rows.nth(1).click()
    await removing.getByRole('button', { name: '确认移除', exact: true }).click()
    await expect.poll(() => rows.count()).toBe(1)
    expect([existsSync(file('a-real')), existsSync(file('other-method'))]).toEqual([true, false])
    await manager().getByRole('button', { name: '关闭', exact: true }).click()
    expect(errors).toEqual([])
  }, 60_000)

  it('a selection made before the skill is turned off says so and is refused, until the author removes it', async () => {
    const item = await createWork(first, '收尾')
    await openProject(first, item)
    await choose('calm-cut')
    const live = await skillNamed('calm-cut')
    await admin.call('skill.setGlobal', { skillId: live.skillId, expectedRevision: live.revision, enabled: false })
    await chip('calm-cut').getByText('此项目已不再提供这个 Skill，请移除', { exact: true }).waitFor()
    await send('author-skill-read calm-cut')
    await page.getByText(/此项目已不再提供所选的 Skill：calm-cut/).first().waitFor()
    expect(await composer().textContent()).toContain('author-skill-read calm-cut')
    expect(evidence(item).filter(entry => entry.method === 'turn/start')).toEqual([])
    await chip('calm-cut').getByRole('button').click()
    await composer().fill('')
    await send('没有 Skill 也能继续')
    await expect.poll(() => evidence(item).filter(entry => entry.method === 'turn/start').length, { timeout: 10_000 }).toBe(1)
    const [turn] = evidence(item).filter(entry => entry.method === 'turn/start')
    expect(turn.prompt).not.toContain('calm-cut')
    expect(turn.extraRoots).toEqual([join(first.rootPath, 'skills')])
    for (const project of [first, second]) expect((await offered(project)).some(skill => skill.scope === 'global')).toBe(false)
    expect(errors).toEqual([])
  }, 60_000)
})
