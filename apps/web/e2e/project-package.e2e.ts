import { studiodEndpoint } from '../../../runtime/studiod-endpoint'
import { chromePath, removeTempDir, spawnNodeFixture } from './platform'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
// RFC 0054: real studiod, web host and Chrome; data, projects and packages live in temporary directories.
import type { ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { NodeView, SpaceSummary } from '@vis/protocol'
import { type Browser, chromium, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openStudiodLink, type StudiodLink } from '../src/host/studiod-link'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const CHROME = chromePath()
const ready = existsSync(CHROME) && existsSync(join(root, 'services/studiod/dist/studiod.mjs')) && existsSync(join(root, 'apps/web/dist/vis-web.mjs'))
const artifacts = join(tmpdir(), 'vis-0054-project-package')
const processes: ChildProcess[] = []
const errors: string[] = []
let dir: string
let projectsDir: string
let packagesDir: string
let browser: Browser
let page: Page
let admin: StudiodLink
let sequence = 0
const rid = () => `project-package-e2e-${++sequence}`

async function start(script: string, env: Record<string, string>, readyText: RegExp): Promise<string> {
  const proc = spawnNodeFixture(script, env)
  processes.push(proc)
  return new Promise((resolve, reject) => {
    let output = ''
    const timeout = setTimeout(() => reject(new Error(`Startup timed out: ${script}\n${output}`)), 15_000)
    const onData = (chunk: Buffer) => {
      output += chunk.toString()
      const match = output.match(readyText)
      if (match) { clearTimeout(timeout); resolve(match[1] ?? match[0]) }
    }
    proc.stdout!.on('data', onData)
    proc.stderr!.on('data', onData)
    proc.once('error', error => { clearTimeout(timeout); reject(error) })
    proc.once('exit', code => { clearTimeout(timeout); reject(new Error(`${script} exited (${code}): ${output}`)) })
  })
}

async function spaces(): Promise<SpaceSummary[]> { return (await admin.call('space.list')).spaces }
const switcher = () => page.getByRole('button', { name: '切换项目', exact: true })
async function openImport() {
  await switcher().click()
  await page.getByRole('menu', { name: '项目', exact: true }).getByRole('menuitem', { name: '导入项目…', exact: true }).click()
  return page.getByRole('dialog', { name: '导入项目', exact: true })
}

describe.skipIf(!ready)('RFC 0054 project packages', () => {
  beforeAll(async () => {
    mkdirSync(artifacts, { recursive: true })
    dir = mkdtempSync(join(tmpdir(), 'vis-project-package-data-'))
    projectsDir = mkdtempSync(join(tmpdir(), 'vis-project-package-projects-'))
    packagesDir = mkdtempSync(join(tmpdir(), 'vis-project-package-out-'))
    const env = {
      VIS_DATA_DIR: dir, VIS_PROJECTS_DIR: projectsDir,
      VIS_CLI_BIN_DIR: join(root, 'apps/cli/dist'), VIS_CODEX_PATH: join(root, 'apps/web/e2e/fake-codex.mjs'),
    }
    await start(join(root, 'services/studiod/dist/studiod.mjs'), env, /\[studiod\] Started /)
    const url = await start(join(root, 'apps/web/dist/vis-web.mjs'), env, /(http:\/\/127\.0\.0\.1:\d+\/#t=\S+)/)
    admin = await openStudiodLink({ socketPath: studiodEndpoint(dir), tokenPath: join(dir, 'run/studiod.token') })
    browser = await chromium.launch({ executablePath: CHROME, headless: true })
    page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2, reducedMotion: 'reduce' })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => errors.push(error.stack ?? error.message))
    await page.goto(url)
    await page.getByRole('button', { name: '开始创作', exact: true }).waitFor()
  }, 30_000)

  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail' && page) await page.screenshot({ path: join(artifacts, `failure-${task.name.replace(/[^\p{L}\p{N}]+/gu, '-')}.png`), animations: 'disabled' })
    expect(errors).toEqual([])
  })
  afterAll(async () => {
    admin?.close()
    await browser?.close()
    for (const proc of processes) proc.kill('SIGINT')
    await Promise.all(processes.map(proc => proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => proc.once('exit', () => resolve()))))
    removeTempDir(dir)
    removeTempDir(projectsDir)
    removeTempDir(packagesDir)
  }, 30_000)

  it('exports with a privacy checklist and imports the package as a new project; a broken package is refused', async () => {
    const source = (await spaces())[0]!
    await admin.call('events.subscribe', { spaceId: source.spaceId })
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'node.create', tempId: 't', kind: 'text', x: 0, y: 0, w: 240, h: 120, title: '联系人', content: { text: '片尾致谢 草稿见 D:/drafts/credits.txt' } }] })
    // The draft with a local path survives only in history once the address replaces it.
    const draft = ((await admin.call('canvas.get')).nodes as NodeView[]).find(node => node.title === '联系人')!.slots[0]!
    await admin.call('canvas.apply', { requestId: rid(), ops: [{ op: 'slot.setText', slotId: draft.slotId, body: '片尾致谢 me@example.com', expectedRevision: draft.revision }] })

    await switcher().click()
    const menu = page.getByRole('menu', { name: '项目', exact: true })
    await menu.getByRole('menuitem').filter({ has: page.getByText(source.name, { exact: true }) }).hover()
    await menu.getByRole('menuitem', { name: `${source.name}的更多操作`, exact: true }).click()
    await page.getByRole('menu', { name: `${source.name}的操作`, exact: true }).getByRole('menuitem', { name: '导出项目…', exact: true }).click()
    const exportDialog = page.getByRole('dialog', { name: `导出项目「${source.name}」`, exact: true })
    await exportDialog.getByRole('region', { name: '会带走', exact: true }).getByText('1 个节点、0 个画框', { exact: true }).waitFor()
    await exportDialog.getByRole('region', { name: '留在本机', exact: true }).waitFor()
    expect(await exportDialog.getByRole('checkbox', { name: '包含版本历史' }).isChecked()).toBe(true)
    // The checkbox keeps its own size and sits right before its label on one line, not stretched across the dialog.
    const checkbox = (await exportDialog.getByRole('checkbox', { name: '包含版本历史' }).boundingBox())!
    const checkRow = (await exportDialog.locator('.vis-package-check > span').boundingBox())!
    expect(checkbox.width).toBeLessThan(24)
    expect(checkbox.x - checkRow.x).toBeLessThan(4)
    expect(checkRow.height).toBeLessThan(checkbox.height * 2)
    const privacy = exportDialog.getByRole('region', { name: '导出前请看一看', exact: true })
    await privacy.getByText('邮箱', { exact: true }).waitFor()
    await privacy.getByText('m…@example.com', { exact: true }).waitFor()
    const historyOnly = privacy.getByRole('listitem').filter({ hasText: 'D:/drafts/credits.txt' })
    await historyOnly.getByText('本机路径', { exact: true }).waitFor()
    await historyOnly.getByText('(仅在历史版本中)').waitFor()
    // Without history the old version stays behind, and so does its notice; the current one remains.
    await exportDialog.getByRole('checkbox', { name: '包含版本历史' }).uncheck()
    await historyOnly.waitFor({ state: 'detached' })
    await privacy.getByText('m…@example.com', { exact: true }).waitFor()
    await exportDialog.getByRole('checkbox', { name: '包含版本历史' }).check()
    await historyOnly.waitFor()
    await exportDialog.getByRole('textbox', { name: '导出到文件夹', exact: true }).fill(packagesDir)
    await exportDialog.getByRole('button', { name: '导出', exact: true }).click()
    await exportDialog.waitFor({ state: 'hidden' })
    const packagePath = join(packagesDir, `${source.name}.visproject`)
    await page.getByText(`已导出到 ${packagePath}`, { exact: true }).waitFor()
    expect(readdirSync(packagePath).sort()).toEqual(['manifest.json', 'project.db'])

    let importDialog = await openImport()
    await importDialog.getByRole('textbox', { name: '项目包文件夹', exact: true }).fill(packagePath)
    await importDialog.getByRole('textbox', { name: '项目名（可选）', exact: true }).fill('导入副本')
    await importDialog.getByRole('button', { name: '导入', exact: true }).click()
    await importDialog.waitFor({ state: 'hidden' })
    await page.getByText('已导入项目「导入副本」', { exact: true }).waitFor()
    await expect.poll(() => switcher().textContent()).toContain('导入副本')
    const copy = (await spaces()).find(space => space.name === '导入副本')!
    await admin.call('events.subscribe', { spaceId: copy.spaceId })
    const nodes = (await admin.call('canvas.get')).nodes as NodeView[]
    expect(nodes.map(node => [node.title, node.slots[0]!.content])).toEqual([['联系人', { type: 'text', body: '片尾致谢 me@example.com' }]])

    const broken = mkdtempSync(join(packagesDir, 'broken-'))
    writeFileSync(join(broken, 'manifest.json'), '{"formatVersion":1}')
    const before = (await spaces()).length
    importDialog = await openImport()
    await importDialog.getByRole('textbox', { name: '项目包文件夹', exact: true }).fill(broken)
    await importDialog.getByRole('button', { name: '导入', exact: true }).click()
    await importDialog.getByRole('alert').getByText('无法导入：这不是有效的项目包，或者项目包已损坏；没有创建任何项目', { exact: true }).waitFor()
    await importDialog.getByRole('button', { name: '取消', exact: true }).click()
    await importDialog.waitFor({ state: 'hidden' })
    expect((await spaces()).length).toBe(before)

    // The other two stable reasons reach the dialog in the author's language.
    const manifest = JSON.parse(readFileSync(join(packagePath, 'manifest.json'), 'utf8'))
    const newer = mkdtempSync(join(packagesDir, 'newer-'))
    writeFileSync(join(newer, 'manifest.json'), JSON.stringify({ ...manifest, formatVersion: manifest.formatVersion + 1 }))
    const huge = mkdtempSync(join(packagesDir, 'huge-'))
    writeFileSync(join(huge, 'manifest.json'), JSON.stringify({ ...manifest, counts: { ...manifest.counts, nodes: 100_001 } }))
    for (const [path, text] of [
      [newer, '无法导入：这个项目包由更新版本的 visCreative 导出，请先升级再导入'],
      [huge, '无法导入：项目包超出导入上限（数据库最大 2 GB，总大小最大 64 GB，最多 10 万个节点）'],
    ] as const) {
      importDialog = await openImport()
      await importDialog.getByRole('textbox', { name: '项目包文件夹', exact: true }).fill(path)
      await importDialog.getByRole('button', { name: '导入', exact: true }).click()
      await importDialog.getByRole('alert').getByText(text, { exact: true }).waitFor()
      await importDialog.getByRole('button', { name: '取消', exact: true }).click()
      await importDialog.waitFor({ state: 'hidden' })
    }
    expect((await spaces()).length).toBe(before)
  }, 60_000)

  it('gives every default import of the same package its own suffixed name, even from a project in a custom folder', async () => {
    const customRoot = mkdtempSync(join(tmpdir(), 'vis-project-package-custom-'))
    try {
      const source = await admin.call('space.create', { requestId: rid(), name: '别处的片子', rootPath: join(customRoot, '别处的片子') }) as SpaceSummary
      const exported = await admin.call('space.exportPackage', { spaceId: source.spaceId, targetDir: packagesDir })
      for (const expected of ['别处的片子 (2)', '别处的片子 (3)']) {
        const importDialog = await openImport()
        await importDialog.getByRole('textbox', { name: '项目包文件夹', exact: true }).fill(exported.path)
        await importDialog.getByRole('button', { name: '导入', exact: true }).click()
        await importDialog.waitFor({ state: 'hidden' })
        await page.getByText(`已导入项目「${expected}」`, { exact: true }).waitFor()
        await expect.poll(() => switcher().textContent()).toContain(expected)
      }
      const copies = (await spaces()).filter(space => space.name.startsWith('别处的片子'))
      expect(copies.map(space => space.name).sort()).toEqual(['别处的片子', '别处的片子 (2)', '别处的片子 (3)'])
      for (const copy of copies.filter(space => space.spaceId !== source.spaceId)) expect(copy.rootPath).toBe(join(projectsDir, copy.name))
      // The switcher tells the source and both copies apart.
      await switcher().click()
      const menu = page.getByRole('menu', { name: '项目', exact: true })
      for (const name of ['别处的片子', '别处的片子 (2)', '别处的片子 (3)']) await menu.getByRole('menuitem').filter({ has: page.getByText(name, { exact: true }) }).waitFor()
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
    } finally { removeTempDir(customRoot) }
  }, 60_000)

  it('disables directory picking until the reply and restores it after cancellation, selection and busy errors', async () => {
    let requests = 0
    let respond: ((payload: object) => void) | undefined
    await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
      const server = route.connectToServer()
      route.onMessage(message => {
        const request = JSON.parse(String(message))
        if (request.method !== 'fs.pickDirectory') { server.send(message); return }
        requests++
        respond = payload => route.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...payload }))
      })
    })
    await page.reload()
    await switcher().click()
    await page.getByRole('menuitem', { name: '＋ 新建项目', exact: true }).click()
    const project = page.getByRole('dialog', { name: '新建项目', exact: true })
    const chooseDirectory = project.getByRole('button', { name: '选择目录', exact: true })
    const choosingDirectory = project.getByRole('button', { name: '正在选择目录…', exact: true })
    const location = project.getByRole('textbox', { name: '项目位置', exact: true })
    await project.getByRole('button', { name: 'Codex', exact: true }).waitFor()
    // The folder shown is the one that would be created, whatever the name contains
    await project.getByRole('textbox', { name: '项目名称', exact: true }).fill('Dusk: part 1?')
    expect(await location.inputValue()).toBe(`${projectsDir}/Dusk- part 1-`)
    // Pasted tabs around a name are not part of it
    await project.getByRole('textbox', { name: '项目名称', exact: true }).fill('\tDusk\t')
    expect(await location.inputValue()).toBe(`${projectsDir}/Dusk`)
    const original = join(projectsDir, 'typed-location')
    await location.fill(original)
    const locationBox = (await location.boundingBox())!
    const directoryBox = (await chooseDirectory.boundingBox())!
    await chooseDirectory.click()
    await expect.poll(() => requests).toBe(1)
    expect(await choosingDirectory.isDisabled()).toBe(true)
    expect(await choosingDirectory.getAttribute('aria-busy')).toBe('true')
    expect(await choosingDirectory.innerText()).toBe('正在选择目录…')
    expect(await choosingDirectory.boundingBox()).toEqual(directoryBox)
    expect(await location.boundingBox()).toEqual(locationBox)
    expect(await choosingDirectory.evaluate(button => getComputedStyle(button).cursor)).toBe('progress')
    await choosingDirectory.evaluate(button => (button as HTMLButtonElement).click())
    respond!({ result: { cancelled: true, unsupported: false } })
    await expect.poll(() => chooseDirectory.isEnabled()).toBe(true)
    expect(await location.inputValue()).toBe(original)
    expect(requests).toBe(1)
    const pickerBusy = { error: { code: -32000, message: 'A folder picker is already open', data: { code: 'busy', reason: 'fs.picker_busy' } } }
    await chooseDirectory.click()
    await expect.poll(() => requests).toBe(2)
    respond!(pickerBusy)
    const pickerAlert = project.getByRole('alert').getByText('目录选择窗口已打开，请先完成选择或取消')
    await pickerAlert.waitFor()
    expect(await location.evaluate(input => input.closest('label')?.nextElementSibling?.getAttribute('role'))).toBe('alert')
    await location.fill('relative-project-location')
    await pickerAlert.waitFor({ state: 'detached' })
    await project.getByRole('textbox', { name: '项目名称', exact: true }).fill('Picker retry fixture')
    await project.getByRole('button', { name: '暂不创建', exact: true }).click()
    await chooseDirectory.click()
    await expect.poll(() => requests).toBe(3)
    respond!(pickerBusy)
    await pickerAlert.waitFor()
    await project.getByRole('button', { name: '创建项目', exact: true }).click()
    await project.getByRole('alert').getByText('项目目录必须是绝对路径', { exact: true }).waitFor()
    await pickerAlert.waitFor({ state: 'detached' })
    await project.getByRole('button', { name: '取消', exact: true }).click()

    const packageImport = await openImport()
    const chooseFolder = packageImport.getByRole('button', { name: '选择…', exact: true })
    const choosingFolder = packageImport.getByRole('button', { name: '正在选择…', exact: true })
    const packagePath = packageImport.getByRole('textbox', { name: '项目包文件夹', exact: true })
    const packagePathBox = (await packagePath.boundingBox())!
    await chooseFolder.click()
    await expect.poll(() => requests).toBe(4)
    expect(await choosingFolder.isDisabled()).toBe(true)
    expect(await packagePath.boundingBox()).toEqual(packagePathBox)
    respond!(pickerBusy)
    await packageImport.getByRole('alert').getByText('目录选择窗口已打开，请先完成选择或取消').waitFor()
    await chooseFolder.click()
    await expect.poll(() => requests).toBe(5)
    respond!({ result: { path: packagesDir, cancelled: false, unsupported: false } })
    await expect.poll(() => chooseFolder.isEnabled()).toBe(true)
    expect(await packagePath.inputValue()).toBe(packagesDir)
    expect(await packageImport.getByRole('alert').count()).toBe(0)
    await packageImport.getByRole('button', { name: '取消', exact: true }).click()
  })
})
