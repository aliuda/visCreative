import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMockProvider, printBrowserPath } from '@vis/generation'
import { PROTOCOL_VERSION, type ExportOptions } from '@vis/protocol'
import { appSchema, eq, openAppDb, spaceSchema } from '@vis/storage'
import { startStudiod, type Studiod } from './studiod'
import { createWorkBackups } from './writing-backup'
import { renderDocx } from './writing-docx'
import { createWritingExportRegistry, createWritingExports, EXPORT_LIMITS } from './writing-exports'
import { renderPrintHtml } from './writing-print'
import { readZip } from './zip'
import { writeZip } from './zip-write'

const OPTIONS: ExportOptions = { headingLevel: 1, includeTitles: true }

describe('writeZip', () => {
  it('round-trips through readZip, deterministically, with UTF-8 names', () => {
    const entries = [{ path: 'a.txt', data: 'hello '.repeat(100) }, { path: '目录/第一章.md', data: Buffer.from('正文') }, { path: 'empty', data: '' }]
    const zip = writeZip(entries)
    expect(writeZip(entries).equals(zip)).toBe(true)
    const read = readZip(zip)
    expect(read.map(entry => entry.path)).toEqual(['a.txt', '目录/第一章.md', 'empty'])
    expect(read[1]!.data.toString('utf8')).toBe('正文')
    // Local header: UTF-8 flag (bit 11) and the 1980-01-01 DOS date
    expect(zip.readUInt16LE(6) & 0x0800).toBe(0x0800)
    expect(zip.readUInt16LE(12)).toBe(0x21)
  })

  it('refuses unsafe paths, duplicates and more entries than a ZIP without ZIP64 holds', () => {
    for (const path of ['../x', '/abs', 'a\\b', 'a//b', '']) expect(() => writeZip([{ path, data: 'x' }]), path).toThrow()
    expect(() => writeZip([{ path: 'a', data: '1' }, { path: 'a', data: '2' }])).toThrow()
    const many = Array.from({ length: 0x10000 }, (_, i) => ({ path: `f${i}`, data: '' }))
    expect(() => writeZip(many)).toThrow(/at most 65535/)
  })
})

/** Every element that opens is closed, in order: enough to catch malformed XML from string building. */
function assertBalanced(xml: string) {
  const stack: string[] = []
  for (const match of xml.matchAll(/<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g)) {
    if (match[0].startsWith('<?')) continue
    const [, closing, name, , selfClosing] = match
    if (selfClosing) continue
    if (closing) expect(stack.pop(), name).toBe(name)
    else stack.push(name!)
  }
  expect(stack).toEqual([])
  expect(xml).not.toMatch(/&(?!amp;|lt;|gt;|quot;|apos;)/)
}

describe('DOCX', () => {
  const chapters = [
    { title: '第一章 <开始> & "引号"', body: '他说**重要**与*轻声*。\n第二行\n\n> 引文\n\n* * *\n\n- 甲\n- [x] 乙\n\n3. 三\n4. 四\n\n间隔\n\n1. 再一\n\n`code`\tTab\u0001￾' },
    { title: '第二章', body: '## 小节\n\n正文' },
  ]

  it('writes every part with structure, numbering and escaping', () => {
    const docx = renderDocx(chapters, { ...OPTIONS, fonts: { body: 'Noto Serif' }, paragraphs: { separator: 'blank', indent: 'two-ideographic-spaces' }, page: { size: 'A5', chapterStartsPage: true, pageNumbers: true } }, { title: '小说', createdAt: 0 })
    const parts = new Map(readZip(docx).map(entry => [entry.path, entry.data.toString('utf8')]))
    expect([...parts.keys()].sort()).toEqual(['[Content_Types].xml', '_rels/.rels', 'docProps/app.xml', 'docProps/core.xml', 'word/_rels/document.xml.rels', 'word/document.xml', 'word/numbering.xml', 'word/settings.xml', 'word/styles.xml'])
    for (const xml of parts.values()) assertBalanced(xml)
    const document = parts.get('word/document.xml')!
    expect(document).toContain('第一章 &lt;开始&gt; &amp; &quot;引号&quot;')
    expect(document.match(/<w:pageBreakBefore\/>/g)).toHaveLength(1)
    // A body heading sits below the chapter title: ## under a level-1 title is Heading3
    expect(document).toContain('<w:pStyle w:val="Heading3"/>')
    expect(document).toContain('<w:rPr><w:b/><w:bCs/></w:rPr><w:t xml:space="preserve">重要</w:t>')
    expect(document).toContain('<w:rPr><w:i/><w:iCs/></w:rPr><w:t xml:space="preserve">轻声</w:t>')
    expect(document).toContain('<w:r><w:br/></w:r>')
    expect(document).toContain('<w:tab/>')
    expect(document).toContain('<w:pStyle w:val="Quote"/>')
    expect(document).toContain('☒ ')
    expect(document).toContain('w:firstLineChars="200"')
    expect(document).toContain('<w:pgSz w:w="8391" w:h="11906"/>')
    expect(document).not.toMatch(/[\u0001￾]/)
    const numbering = parts.get('word/numbering.xml')!
    // One bullet list and two ordered lists, each ordered one restarting at its own start
    expect(numbering.match(/<w:num w:numId=/g)).toHaveLength(3)
    expect(numbering).toContain('<w:startOverride w:val="3"/>')
    expect(numbering).toContain('<w:startOverride w:val="1"/>')
    expect(numbering.match(/<w:lvl w:ilvl=/g)).toHaveLength(18)
    const styles = parts.get('word/styles.xml')!
    expect(styles).toContain('w:eastAsia="Noto Serif"')
    expect(styles).toContain('<w:lang w:val="en-US" w:eastAsia="zh-CN"')
    for (let level = 1; level <= 6; level++) expect(styles).toContain(`<w:outlineLvl w:val="${level - 1}"/>`)
    expect(renderDocx(chapters, OPTIONS, { title: '小说', createdAt: 0 }).equals(renderDocx(chapters, OPTIONS, { title: '小说', createdAt: 0 }))).toBe(true)
  })

  it('opens in LibreOffice when it is installed', () => {
    const soffice = spawnSync('soffice', ['--version'], { encoding: 'utf8', timeout: 20_000 })
    if (soffice.status !== 0) {
      console.info('soffice not found: skipping the LibreOffice DOCX conversion check')
      return
    }
    const dir = mkdtempSync(join(tmpdir(), 'vis-docx-'))
    try {
      writeFileSync(join(dir, 'work.docx'), renderDocx(chapters, OPTIONS, { title: '小说', createdAt: 0 }))
      const converted = spawnSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, join(dir, 'work.docx')], { encoding: 'utf8', timeout: 120_000 })
      expect(converted.status).toBe(0)
      expect(readFileSync(join(dir, 'work.pdf')).subarray(0, 5).toString('latin1')).toBe('%PDF-')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 150_000)
})

describe('print HTML', () => {
  it('escapes text, carries no scripts or external resources and follows the page options', () => {
    const html = renderPrintHtml([{ title: '<script>alert(1)</script>', body: '<img src=x onerror=alert(1)> [链接](javascript:alert(1))' }, { title: '二', body: '乙' }],
      { ...OPTIONS, fonts: { body: 'X"; } body { color: red' }, page: { size: 'Letter', chapterStartsPage: true, pageNumbers: true } }, '标题')
    expect(html).not.toMatch(/<script|<img|<link|<a |<iframe|url\(/i)
    expect(html).toContain('&lt;script&gt;')
    expect(html).toContain('@page { size: Letter;')
    expect(html).toContain('break-before: page')
    expect(html).toContain('line-break: strict')
    // A hostile font name stays inside one quoted family name
    expect(html).toContain('font-family: "X  body  color: red", ')
  })
})

describe('export registry', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'vis-exports-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const expired = expect.objectContaining({ details: expect.objectContaining({ reason: 'writing.export_expired' }) })

  it('serves three GETs to its own space only, ignores HEAD, and expires after 15 minutes', () => {
    let clock = 1000
    const registry = createWritingExportRegistry({ dataDir: dir, now: () => clock })
    const staged = registry.stage('work_a', { fileName: 'a.md', mime: 'text/markdown', data: 'x' })
    expect(staged.exportId).toMatch(/^[0-9a-f]{32}$/)
    expect(() => registry.resolve('work_b', staged.exportId, true)).toThrow(expired)
    for (let i = 0; i < 5; i++) registry.resolve('work_a', staged.exportId, false)
    for (let i = 0; i < 3; i++) expect(registry.resolve('work_a', staged.exportId, true).fileName).toBe('a.md')
    expect(() => registry.resolve('work_a', staged.exportId, true)).toThrow(expired)
    const later = registry.stage('work_a', { fileName: 'b.md', mime: 'text/markdown', data: 'y' })
    clock += EXPORT_LIMITS.ttlMs
    expect(() => registry.resolve('work_a', later.exportId, false)).toThrow(expired)
    expect(existsSync(join(dir, 'exports', 'writing', later.exportId))).toBe(false)
    registry.close()
  })

  it('keeps at most 20 per space, evicting the oldest with its file, and sweeps strays at start', () => {
    mkdirSync(join(dir, 'exports', 'writing'), { recursive: true })
    writeFileSync(join(dir, 'exports', 'writing', 'stray'), 'old')
    let clock = 0
    const registry = createWritingExportRegistry({ dataDir: dir, now: () => ++clock })
    registry.start()
    expect(existsSync(join(dir, 'exports', 'writing', 'stray'))).toBe(false)
    const ids = Array.from({ length: 21 }, (_, i) => registry.stage('work_a', { fileName: `${i}.md`, mime: 'text/markdown', data: String(i) }).exportId)
    registry.stage('work_b', { fileName: 'other.md', mime: 'text/markdown', data: 'b' })
    expect(() => registry.resolve('work_a', ids[0]!, false)).toThrow()
    expect(existsSync(join(dir, 'exports', 'writing', ids[0]!))).toBe(false)
    expect(registry.resolve('work_a', ids[1]!, false).fileName).toBe('1.md')
    registry.close()
    expect(readdirSync(join(dir, 'exports', 'writing'))).toEqual([])
  })

  it('reports a missing browser as writing.pdf_browser_missing', async () => {
    const registry = createWritingExportRegistry({ dataDir: dir })
    const exports = createWritingExports({ registry, workName: () => 'W', chromePath: join(dir, 'no-chrome') })
    // The browser is checked before the work is read, so no host is needed
    await expect(exports.exportChapters({ spaceId: 'work_a' } as never, { chapters: 'all', format: 'pdf', options: OPTIONS }))
      .rejects.toMatchObject({ code: 'unavailable', details: { reason: 'writing.pdf_browser_missing' } })
    registry.close()
  })
})

// -- Through studiod: exports, download scope, backups and restore ----------------------------------------------------

let dir: string
let studiod: Studiod

async function ui() {
  const socket = connect(studiod.socketPath)
  await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject) })
  socket.setEncoding('utf8')
  const pending = new Map<number, (msg: { result?: unknown; error?: { message: string; data?: { code: string; reason?: string } } }) => void>()
  let buffer = ''
  let nextId = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const msg = JSON.parse(buffer.slice(0, nl))
      buffer = buffer.slice(nl + 1)
      if ('id' in msg) pending.get(msg.id)?.(msg)
    }
  })
  const call = async (method: string, params: unknown = {}): Promise<any> => {
    const id = ++nextId
    const res = await new Promise<{ result?: unknown; error?: { message: string; data?: { code: string; reason?: string } } }>(resolve => {
      pending.set(id, resolve)
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
    if (res.error) throw Object.assign(new Error(res.error.message), { code: res.error.data?.code, reason: res.error.data?.reason })
    return res.result
  }
  await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token: readFileSync(studiod.tokenPath, 'utf8') } })
  return { call, close: () => socket.destroy() }
}

const noRuntime = () => ({ async ensureReady() {}, async dispatchTurn() {}, async terminateTurn() {}, async interruptTurn() {} })

describe('writing exports and backups through studiod', () => {
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'vis-writing-1c-'))
    vi.stubEnv('VIS_PROJECTS_DIR', join(dir, 'projects'))
    studiod = await startStudiod({
      dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: noRuntime },
      providers: [createMockProvider({ latencyMs: 50 })],
      defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
    })
  })
  afterEach(async () => {
    await studiod.stop('user_quit')
    rmSync(dir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  const body = '# 第一章\n**甲**文\n\n# 第二章\n乙文\n\n# 第三章\n丙文'
  async function work(c: Awaited<ReturnType<typeof ui>>, name = '小说') {
    const created = await c.call('writing.createWork', { requestId: `work-${name}`, name, source: { kind: 'file', fileName: 'novel.md', body },
      split: { level: 1, chapters: [{ index: 0, title: '第一章' }, { index: 1, title: '第二章' }, { index: 2, title: '第三章' }] } })
    await c.call('events.subscribe', { spaceId: created.workId })
    return created as { workId: string; chapterIds: string[] }
  }

  it('exports markdown, text and DOCX in chapter order, scoped to the work that made them', async () => {
    const c = await ui()
    const other = await ui()
    try {
      const { chapterIds } = await work(c)
      const text = await c.call('writing.export', { chapters: { ids: [chapterIds[2], chapterIds[0]] }, format: 'text', options: { paragraphs: { separator: 'single', indent: 'two-ideographic-spaces' } } })
      expect(text).toEqual({ kind: 'text', text: '第一章\n　　甲文\n第三章\n　　丙文\n' })
      const md = await c.call('writing.export', { chapters: { from: chapterIds[1], to: chapterIds[2] }, format: 'md', options: { headingLevel: 2 } })
      expect(md).toMatchObject({ kind: 'file', fileName: '小说.md', mime: 'text/markdown; charset=utf-8' })
      const file = await c.call('writing.exportDownload', { exportId: md.exportId })
      expect(readFileSync(file.path, 'utf8')).toBe('## 第二章\n\n乙文\n\n## 第三章\n\n丙文\n')
      const one = await c.call('writing.export', { chapters: { ids: [chapterIds[0]] }, format: 'docx' })
      expect(one.fileName).toBe('小说 - 第一章.docx')
      expect(readZip(readFileSync((await c.call('writing.exportDownload', { exportId: one.exportId })).path)).length).toBe(9)
      // Another work cannot resolve it, and a project cannot export at all
      const second = await work(other, '另一部')
      expect(second.workId).toBeDefined()
      await expect(other.call('writing.exportDownload', { exportId: md.exportId })).rejects.toMatchObject({ code: 'not_found', reason: 'writing.export_expired' })
      await expect(c.call('writing.export', { chapters: { ids: ['node_missing'] }, format: 'md' })).rejects.toMatchObject({ code: 'not_found', reason: 'writing.chapter_not_found' })
      const project = studiod.spaces.create('项目')
      await c.call('events.subscribe', { spaceId: project.spaceId })
      await expect(c.call('writing.export', { chapters: 'all', format: 'md' })).rejects.toMatchObject({ code: 'forbidden' })
    } finally { c.close(); other.close() }
  })

  it.skipIf(!printBrowserPath())('prints a PDF with one page per chapter, and stages the print view inline', async () => {
    const c = await ui()
    try {
      await work(c)
      const pdf = await c.call('writing.export', { chapters: 'all', format: 'pdf', options: { page: { size: 'A5' } } })
      expect(pdf).toMatchObject({ kind: 'file', fileName: '小说.pdf', mime: 'application/pdf' })
      const bytes = readFileSync((await c.call('writing.exportDownload', { exportId: pdf.exportId })).path)
      expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-')
      expect(bytes.toString('latin1').match(/\/Type\s*\/Page(?!s)/g)).toHaveLength(3)
      const view = await c.call('writing.printView', { chapters: 'all' })
      const file = await c.call('writing.exportDownload', { exportId: view.exportId, consume: false })
      expect(file).toMatchObject({ disposition: 'inline', mime: 'text/html; charset=utf-8' })
      expect(readFileSync(file.path, 'utf8')).toContain('<h1 class="chapter-title">第二章</h1>')
    } finally { c.close() }
  }, 120_000)

  it('backs up to a chosen folder and restores as a new work, replaying by requestId', async () => {
    const c = await ui()
    try {
      const { workId } = await work(c)
      const target = join(dir, 'chosen')
      mkdirSync(target)
      const backup = await c.call('writing.backupExport', { requestId: 'b1', targetDir: target })
      expect(backup.path.endsWith('.visworkbackup')).toBe(true)
      expect(await c.call('writing.backupExport', { requestId: 'b1', targetDir: target })).toEqual(backup)
      expect(readdirSync(target)).toEqual([backup.path.slice(target.length + 1)])
      expect(backup.manifest).toMatchObject({ format: 'vis-work-backup', version: 1, workId, name: '小说', chapters: 3 })
      const level = (readZip(readFileSync(backup.path)).find(entry => entry.path === 'manifest.json')!.data.toString('utf8'))
      expect(JSON.parse(level).spaceMigration).toBe(backup.manifest.spaceMigration)
      const restored = await c.call('writing.backupRestore', { requestId: 'r1', path: backup.path })
      expect(restored).toMatchObject({ kind: 'work', name: '小说 (2)' })
      expect(restored.spaceId).not.toBe(workId)
      expect(await c.call('writing.backupRestore', { requestId: 'r1', path: backup.path })).toEqual(restored)
      await c.call('events.subscribe', { spaceId: restored.spaceId })
      const text = await c.call('writing.export', { chapters: 'all', format: 'text' })
      expect(text.text).toBe('第一章\n\n甲文\n\n第二章\n\n乙文\n\n第三章\n\n丙文\n')
      // The original is untouched and still listed
      expect(studiod.spaces.list().filter(space => space.kind === 'work').map(space => space.name).sort()).toEqual(['小说', '小说 (2)'])
      const named = await c.call('writing.backupRestore', { requestId: 'r2', path: backup.path, name: '副本' })
      expect(named).toMatchObject({ name: '副本', kind: 'work' })
    } finally { c.close() }
  })

  it('refuses damaged, padded and side-file backups, cleaning up staging', async () => {
    const c = await ui()
    try {
      await work(c)
      const target = join(dir, 'chosen')
      mkdirSync(target)
      const { path } = await c.call('writing.backupExport', { requestId: 'b1', targetDir: target })
      const entries = readZip(readFileSync(path))
      const manifest = entries.find(entry => entry.path === 'manifest.json')!.data
      const db = entries.find(entry => entry.path === 'space.db')!.data
      const write = (name: string, files: { path: string; data: Buffer | string }[]) => { const file = join(target, name); writeFileSync(file, writeZip(files)); return file }
      const corrupt = Buffer.from(db)
      corrupt.fill(0x41, 4096, 8192)
      const sha = (await import('node:crypto')).createHash('sha256').update(corrupt).digest('hex')
      const reManifest = JSON.stringify({ ...JSON.parse(manifest.toString('utf8')), sha256: { 'space.db': sha } })
      const cases = {
        corrupt: write('corrupt.visworkbackup', [{ path: 'manifest.json', data: reManifest }, { path: 'space.db', data: corrupt }]),
        hash: write('hash.visworkbackup', [{ path: 'manifest.json', data: manifest }, { path: 'space.db', data: corrupt }]),
        extra: write('extra.visworkbackup', [{ path: 'manifest.json', data: manifest }, { path: 'space.db', data: db }, { path: 'space.db-wal', data: 'x' }]),
        sidecar: write('sidecar.visworkbackup', [{ path: 'manifest.json', data: manifest }, { path: 'space.db-journal', data: db }]),
        nested: write('nested.visworkbackup', [{ path: 'manifest.json', data: manifest }, { path: 'x/space.db', data: db }]),
        chapters: write('chapters.visworkbackup', [{ path: 'manifest.json', data: JSON.stringify({ ...JSON.parse(manifest.toString('utf8')), chapters: 2 }) }, { path: 'space.db', data: db }]),
        newer: write('newer.visworkbackup', [{ path: 'manifest.json', data: JSON.stringify({ ...JSON.parse(manifest.toString('utf8')), spaceMigration: 9999 }) }, { path: 'space.db', data: db }]),
        notzip: (() => { const file = join(target, 'notzip.visworkbackup'); writeFileSync(file, 'plain'); return file })(),
      }
      for (const [name, file] of Object.entries(cases)) {
        await expect(c.call('writing.backupRestore', { requestId: `bad-${name}`, path: file }), name)
          .rejects.toMatchObject({ code: 'invalid_params', reason: name === 'newer' ? 'writing.backup_too_new' : 'writing.backup_invalid' })
      }
      expect(readdirSync(join(dir, 'spaces')).filter(entry => entry.startsWith('.restore-'))).toEqual([])
      expect(studiod.spaces.list().filter(space => space.kind === 'work')).toHaveLength(1)
      // A failed request releases its ID and folder; a link is refused rather than followed
      let linked: string | undefined
      try { linked = join(target, 'link.visworkbackup'); symlinkSync(path, linked) } catch { linked = undefined }
      if (linked) await expect(c.call('writing.backupRestore', { requestId: 'link', path: linked })).rejects.toMatchObject({ reason: 'writing.backup_invalid' })
      else console.info('symlinks unavailable: skipping the linked backup check')
      expect(studiod.spaces.list().filter(space => space.kind === 'work')).toHaveLength(1)
    } finally { c.close() }
  })

  it('removes abandoned restore staging at startup and resets runtime state on restore', async () => {
    const c = await ui()
    try {
      const { workId } = await work(c)
      const host = studiod.spaces.get(workId)!
      const session = await c.call('session.create', { requestId: 's1', agentKind: 'codex', title: 'Helper' })
      host.db.update(spaceSchema.sessions).set({ agentResumeId: 'thread-1' }).run()
      const target = join(dir, 'chosen')
      mkdirSync(target)
      const { path } = await c.call('writing.backupExport', { requestId: 'b1', targetDir: target })
      const restored = await c.call('writing.backupRestore', { requestId: 'r1', path })
      const copy = studiod.spaces.get(restored.spaceId)!
      const row = copy.db.select().from(spaceSchema.sessions).where(eq(spaceSchema.sessions.id, session.sessionId)).get()!
      expect(row).toMatchObject({ agentResumeId: null, queuePaused: true })
      // Working directories move with the copy, never into the original's folders
      const original = studiod.spaces.list().find(space => space.spaceId === workId)!
      expect([join(dir, 'spaces', restored.spaceId), restored.rootPath].some(prefix => row.workDir.startsWith(prefix))).toBe(true)
      expect(row.workDir.startsWith(original.rootPath + sep)).toBe(false)
      expect(existsSync(row.workDir)).toBe(true)
    } finally { c.close() }
    mkdirSync(join(dir, 'spaces', '.restore-space_abandoned'), { recursive: true })
    await studiod.stop('user_quit')
    studiod = await startStudiod({
      dataDir: dir, studiodVersion: '0.0.0-test', runtimes: { codex: noRuntime },
      providers: [createMockProvider({ latencyMs: 50 })],
      defaults: { image: { provider: 'mock' }, video: { provider: 'mock' }, audio: { provider: 'mock' } },
    })
    expect(existsSync(join(dir, 'spaces', '.restore-space_abandoned'))).toBe(false)
  })

  it('takes rolling snapshots only when the work changed, keeping the newest N', async () => {
    const c = await ui()
    try {
      const { workId, chapterIds } = await work(c)
      let clock = 1_000_000
      const appDb = openAppDb(join(dir, 'app.db'))
      const backups = createWorkBackups({ appDb, spaces: studiod.spaces, dataDir: dir, keep: 3, now: () => clock++ })
      const host = studiod.spaces.get(workId)!
      expect(await backups.snapshotIfChanged(host)).toBe(true)
      // Idle: nothing new, however often it runs
      expect(await backups.snapshotIfChanged(host)).toBe(false)
      expect(await backups.snapshotIfChanged(host)).toBe(false)
      expect(backups.backupList(host).backups).toHaveLength(1)
      for (let i = 0; i < 4; i++) {
        // Alternate the first chapter between last and first, so every pass changes the order
        await c.call('writing.chapterMove', { requestId: `m${i}`, nodeId: chapterIds[0], beforeNodeId: i % 2 ? chapterIds[1] : null })
        expect(await backups.snapshotIfChanged(host)).toBe(true)
      }
      const list = backups.backupList(host)
      expect(list.keep).toBe(3)
      expect(list.backups).toHaveLength(3)
      expect(list.backups.map(item => item.createdAt)).toEqual([...list.backups.map(item => item.createdAt)].sort((x, y) => y - x))
      // A rolling snapshot restores like a manual backup
      const restored = await c.call('writing.backupRestore', { requestId: 'from-rolling', path: list.backups[0]!.path })
      expect(restored.kind).toBe('work')
      await backups.close()
      appDb.$client.close()
    } finally { c.close() }
  })

  it('serializes concurrent retries of one backup or restore request into one archive and one work', async () => {
    const c = await ui()
    try {
      const { workId } = await work(c)
      const appDb = openAppDb(join(dir, 'app.db'))
      const backups = createWorkBackups({ appDb, spaces: studiod.spaces, dataDir: dir })
      const host = studiod.spaces.get(workId)!
      const target = join(dir, 'chosen')
      mkdirSync(target)
      const [first, second] = await Promise.all([1, 2].map(() => backups.backupExport(host, { requestId: 'same', targetDir: target })))
      expect(second).toEqual(first)
      expect(readdirSync(target)).toEqual([first!.path.slice(target.length + 1)])
      const works = () => studiod.spaces.list().filter(space => space.kind === 'work')
      const [one, two] = await Promise.all([1, 2].map(() => backups.backupRestore({ requestId: 'restore-same', path: first!.path })))
      expect(two).toEqual(one)
      expect(works()).toHaveLength(2)
      expect(appDb.select().from(appSchema.idempotencyKeys).where(eq(appSchema.idempotencyKeys.requestId, 'restore-same')).all()).toHaveLength(1)
      expect(readdirSync(join(dir, 'spaces')).filter(entry => entry.startsWith('.restore-'))).toEqual([])
      expect(readdirSync(join(dir, 'projects'))).toHaveLength(2)
      await backups.close()
      appDb.$client.close()
    } finally { c.close() }
  })

  it('removes the rolling snapshots of a work when it is purged, even with a snapshot in flight', async () => {
    const c = await ui()
    try {
      const { workId } = await work(c)
      const other = await work(c, '另一部')
      const appDb = openAppDb(join(dir, 'app.db'))
      const backups = createWorkBackups({ appDb, spaces: studiod.spaces, dataDir: dir })
      const rolling = (id: string) => join(dir, 'backups', 'works', id)
      expect(await backups.snapshotIfChanged(studiod.spaces.get(workId)!)).toBe(true)
      expect(existsSync(rolling(workId))).toBe(true)
      await studiod.spaces.delete({ requestId: 'del-1', spaceId: workId })
      await studiod.spaces.purge({ requestId: 'purge-1', spaceId: workId })
      expect(existsSync(rolling(workId))).toBe(false)
      // No snapshots at all, and removing twice, are both fine
      await backups.remove(workId)
      await backups.remove('space_never_backed_up')
      // A snapshot in flight finishes before the folder goes, and no new one starts afterwards
      const host = studiod.spaces.get(other.workId)!
      const inFlight = backups.snapshotIfChanged(host)
      await backups.remove(other.workId)
      expect(await inFlight).toBe(true)
      expect(existsSync(rolling(other.workId))).toBe(false)
      expect(await backups.snapshotIfChanged(host)).toBe(false)
      expect(existsSync(rolling(other.workId))).toBe(false)
      await backups.close()
      appDb.$client.close()
    } finally { c.close() }
  })
})
