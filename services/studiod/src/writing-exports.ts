import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { chapterOrder, isChapter } from '@vis/canvas-core'
import { VisError } from '@vis/domain'
import { printBrowserPath, printHtmlToPdf, PrintBrowserMissing } from '@vis/generation'
import { chaptersToMarkdown, chaptersToPlainText, type ChapterSelection, type ExportChapter, type MethodParams, type MethodResult } from '@vis/protocol'
import { and, eq, isNull, spaceSchema as s } from '@vis/storage'
import { renderDocx } from './writing-docx'
import { renderPrintHtml } from './writing-print'
import { safeDirectoryName } from './project-package'
import type { SpaceHost } from './space-host'

export const EXPORT_LIMITS = { ttlMs: 15 * 60_000, maxGets: 3, perSpace: 20, sweepMs: 5 * 60_000 } as const

type ExportRecord = {
  exportId: string; spaceId: string; path: string; fileName: string; mime: string
  disposition: 'attachment' | 'inline'; createdAt: number; expiresAt: number; gets: number
}

const expired = (exportId: string): never => {
  throw VisError.of('not_found', 'writing.export_expired', { exportId }, 'This export has expired or was already downloaded; export again')
}

/**
 * RFC 0059 slice 1C: staged one-time downloads. An export is a random 128-bit ID bound to the space that made it, valid
 * for 15 minutes and three GETs; files live under <dataDir>/exports/writing and are written beside their name, then
 * renamed. Records are in memory, so every file left from an earlier run is removed at start.
 */
export function createWritingExportRegistry(deps: { dataDir: string; now?: () => number }) {
  const now = deps.now ?? Date.now
  const dir = resolve(deps.dataDir, 'exports', 'writing')
  const records = new Map<string, ExportRecord>()

  const drop = (record: ExportRecord) => {
    records.delete(record.exportId)
    // A file still streaming can refuse removal on Windows; the next sweep tries again
    try { rmSync(record.path, { force: true }) } catch { /* swept later */ }
  }

  function stage(spaceId: string, file: { fileName: string; mime: string; data: Buffer | string; disposition?: 'attachment' | 'inline' }) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const live = [...records.values()].filter(record => record.spaceId === spaceId).sort((x, y) => x.createdAt - y.createdAt)
    for (const old of live.slice(0, Math.max(0, live.length - EXPORT_LIMITS.perSpace + 1))) drop(old)
    const exportId = randomBytes(16).toString('hex')
    const path = join(dir, exportId)
    const temp = `${path}.tmp`
    writeFileSync(temp, file.data, { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
    const createdAt = now()
    const record: ExportRecord = { exportId, spaceId, path, fileName: file.fileName, mime: file.mime, disposition: file.disposition ?? 'attachment', createdAt, expiresAt: createdAt + EXPORT_LIMITS.ttlMs, gets: 0 }
    records.set(exportId, record)
    return { exportId, expiresAt: record.expiresAt, bytes: typeof file.data === 'string' ? Buffer.byteLength(file.data) : file.data.length }
  }

  /** A GET consumes one of three downloads; HEAD and range requests answer without consuming. Other spaces never see it. */
  function resolveDownload(spaceId: string, exportId: string, consume: boolean): MethodResult<'writing.exportDownload'> {
    const record = records.get(exportId)
    if (!record || record.spaceId !== spaceId) return expired(exportId)
    if (record.expiresAt <= now() || !existsSync(record.path)) { drop(record); return expired(exportId) }
    if (record.gets >= EXPORT_LIMITS.maxGets) return expired(exportId)
    if (consume) record.gets++
    return { path: record.path, fileName: record.fileName, mime: record.mime, disposition: record.disposition }
  }

  function sweep() {
    const at = now()
    for (const record of [...records.values()]) if (record.expiresAt <= at) drop(record)
    if (!existsSync(dir)) return
    const known = new Set([...records.values()].map(record => record.exportId))
    for (const name of readdirSync(dir)) if (!known.has(name)) { try { rmSync(join(dir, name), { force: true }) } catch { /* next sweep */ } }
  }

  let timer: NodeJS.Timeout | undefined
  return {
    stage, resolve: resolveDownload, sweep,
    start() {
      sweep()
      timer = setInterval(sweep, EXPORT_LIMITS.sweepMs)
      timer.unref?.()
    },
    close() {
      if (timer) clearInterval(timer)
      timer = undefined
      for (const record of [...records.values()]) drop(record)
      sweep()
    },
  }
}
export type WritingExportRegistry = ReturnType<typeof createWritingExportRegistry>

/** Chapters of the selection, in chapter order, with their current text. A missing chapter is refused, never skipped. */
export function readExportChapters(host: SpaceHost, selection: ChapterSelection): (ExportChapter & { nodeId: string })[] {
  return host.db.transaction(tx => {
    const order = chapterOrder(tx)
    let ids: string[]
    if (selection === 'all') ids = order
    else if ('ids' in selection) {
      const wanted = new Set(selection.ids)
      for (const id of wanted) if (!order.includes(id)) throw VisError.of('not_found', 'writing.chapter_not_found', { nodeId: id }, 'The chapter does not exist or has been deleted')
      ids = order.filter(id => wanted.has(id))
    } else {
      const from = order.indexOf(selection.from)
      const to = order.indexOf(selection.to)
      if (from < 0 || to < 0) throw VisError.of('not_found', 'writing.chapter_not_found', { nodeId: from < 0 ? selection.from : selection.to }, 'The chapter does not exist or has been deleted')
      ids = order.slice(Math.min(from, to), Math.max(from, to) + 1)
    }
    return ids.map(nodeId => {
      const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, nodeId), isNull(s.nodes.deletedAt))).get()
      const slot = tx.select().from(s.slots).where(and(eq(s.slots.nodeId, nodeId), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt))).get()
      if (!node || !slot || !isChapter(tx, nodeId)) throw VisError.of('not_found', 'writing.chapter_not_found', { nodeId }, 'The chapter does not exist or has been deleted')
      const body = slot.currentRevision === 0 ? '' : tx.select({ body: s.slotRevisions.textBody }).from(s.slotRevisions)
        .where(and(eq(s.slotRevisions.slotId, slot.id), eq(s.slotRevisions.revision, slot.currentRevision))).get()?.body ?? ''
      return { nodeId, title: node.title ?? '', body }
    })
  })
}

const EXTENSIONS = { md: ['md', 'text/markdown; charset=utf-8'], docx: ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'], pdf: ['pdf', 'application/pdf'] } as const

/** The gateway side of writing.export and writing.printView. */
export function createWritingExports(deps: { registry: WritingExportRegistry; workName: (workId: string) => string; now?: () => number; chromePath?: string }) {
  const now = deps.now ?? Date.now

  function baseName(host: SpaceHost, chapters: readonly ExportChapter[], selection: ChapterSelection) {
    const work = deps.workName(host.spaceId)
    const one = chapters.length === 1 && selection !== 'all' ? chapters[0]!.title.trim() : ''
    return safeDirectoryName(one ? `${work} - ${one}` : work)
  }

  async function exportChapters(host: SpaceHost, params: MethodParams<'writing.export'>): Promise<MethodResult<'writing.export'>> {
    // Before any reading: a PDF without a browser fails fast, and the UI offers the print view
    if (params.format === 'pdf' && !printBrowserPath(deps.chromePath)) throw browserMissing()
    const chapters = readExportChapters(host, params.chapters)
    const options = params.options
    const textOptions = { headingLevel: options.headingLevel, includeTitles: options.includeTitles, ...options.paragraphs }
    if (params.format === 'text') return { kind: 'text', text: chaptersToPlainText(chapters, textOptions) }
    let data: Buffer | string
    if (params.format === 'md') data = chaptersToMarkdown(chapters, textOptions)
    else if (params.format === 'docx') data = renderDocx(chapters, options, { title: deps.workName(host.spaceId), createdAt: now() })
    else {
      try {
        data = await printHtmlToPdf(renderPrintHtml(chapters, options, deps.workName(host.spaceId)), { footer: options.page?.pageNumbers !== false, ...(deps.chromePath ? { chromePath: deps.chromePath } : {}) })
      } catch (error) {
        if (error instanceof PrintBrowserMissing) throw browserMissing()
        throw VisError.of('unavailable', 'writing.pdf_failed', {}, 'Printing the PDF failed; try the print view')
      }
    }
    const [extension, mime] = EXTENSIONS[params.format]
    const fileName = `${baseName(host, chapters, params.chapters)}.${extension}`
    const staged = deps.registry.stage(host.spaceId, { fileName, mime, data })
    return { kind: 'file', exportId: staged.exportId, fileName, mime, bytes: staged.bytes, expiresAt: staged.expiresAt }
  }

  function printView(host: SpaceHost, params: MethodParams<'writing.printView'>): MethodResult<'writing.printView'> {
    const chapters = readExportChapters(host, params.chapters)
    const html = renderPrintHtml(chapters, params.options, deps.workName(host.spaceId))
    const staged = deps.registry.stage(host.spaceId, { fileName: `${baseName(host, chapters, params.chapters)}.html`, mime: 'text/html; charset=utf-8', data: html, disposition: 'inline' })
    return { exportId: staged.exportId, expiresAt: staged.expiresAt }
  }

  return { exportChapters, printView }
}

const browserMissing = () => VisError.of('unavailable', 'writing.pdf_browser_missing', {}, 'No Chrome or Edge was found to print a PDF; use the print view instead')
