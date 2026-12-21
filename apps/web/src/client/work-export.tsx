import type { ChapterSelection, ExportFormat, ExportPageSize, MethodParams, MethodResult } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useRef, useState, type Ref } from 'react'
import { pickDirectory } from './desktop-bridge'
import { RpcError } from './rpc'
import type { SpaceConnection } from './space'
import { workExportMessages } from './work-export-messages'

type Chapter = { nodeId: string; title: string }
type Scope = 'current' | 'range' | 'all'
type FontChoice = 'default' | 'serif' | 'sans' | 'custom'

/** The author's last choices, kept in this browser only; layout defaults stay neutral until the author picks. */
export type ExportPrefs = {
  scope: Scope; format: Exclude<ExportFormat, 'text'>; includeTitles: boolean; headingLevel: 1 | 2 | 3
  separator: 'blank' | 'single'; indent: 'none' | 'two-ideographic-spaces'
  font: FontChoice; customFont: string; size: ExportPageSize; chapterStartsPage: boolean; pageNumbers: boolean
}
export const DEFAULT_EXPORT_PREFS: ExportPrefs = {
  scope: 'current', format: 'md', includeTitles: true, headingLevel: 1, separator: 'blank', indent: 'none',
  font: 'default', customFont: '', size: 'A4', chapterStartsPage: true, pageNumbers: true,
}
const PREFS_KEY = 'vis.work.exportOptions'

/** Stored values are checked one by one: anything unknown falls back to its default instead of reaching the request. */
export function readExportPrefs(raw: string | null): ExportPrefs {
  let stored: Record<string, unknown> = {}
  try { stored = raw ? JSON.parse(raw) as Record<string, unknown> : {} } catch { stored = {} }
  if (!stored || typeof stored !== 'object') stored = {}
  const pick = <K extends keyof ExportPrefs>(key: K, allowed: readonly ExportPrefs[K][]) =>
    allowed.includes(stored[key] as ExportPrefs[K]) ? stored[key] as ExportPrefs[K] : DEFAULT_EXPORT_PREFS[key]
  return {
    scope: pick('scope', ['current', 'range', 'all']), format: pick('format', ['md', 'docx', 'pdf']),
    includeTitles: pick('includeTitles', [true, false]), headingLevel: pick('headingLevel', [1, 2, 3]),
    separator: pick('separator', ['blank', 'single']), indent: pick('indent', ['none', 'two-ideographic-spaces']),
    font: pick('font', ['default', 'serif', 'sans', 'custom']),
    customFont: typeof stored.customFont === 'string' ? stored.customFont.slice(0, 200) : '',
    size: pick('size', ['A4', 'Letter', 'A5']), chapterStartsPage: pick('chapterStartsPage', [true, false]), pageNumbers: pick('pageNumbers', [true, false]),
  }
}

/** The request options for the chosen prefs. Fonts are names; serif and sans are presets the print layout expands. */
export function exportOptions(prefs: ExportPrefs): MethodParams<'writing.export'>['options'] {
  const body = prefs.font === 'custom' ? prefs.customFont.trim() : prefs.font === 'default' ? '' : prefs.font
  return {
    headingLevel: prefs.headingLevel, includeTitles: prefs.includeTitles,
    paragraphs: { separator: prefs.separator, indent: prefs.indent },
    ...(body ? { fonts: { body } } : {}),
    page: { size: prefs.size, chapterStartsPage: prefs.chapterStartsPage, pageNumbers: prefs.pageNumbers },
  }
}

export function exportSelection(scope: Scope, current: string | null, from: string, to: string): ChapterSelection {
  if (scope === 'all') return 'all'
  if (scope === 'range' && from && to) return { from, to }
  return { ids: [current ?? from] }
}

const downloadUrl = (conn: SpaceConnection, workId: string, exportId: string) =>
  `/writing-exports/${encodeURIComponent(workId)}/${encodeURIComponent(exportId)}?t=${encodeURIComponent(conn.token)}`

function useDialog() {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])
  return ref
}

const reasonOf = (error: unknown) => error instanceof RpcError ? (error.data as { reason?: string } | undefined)?.reason : undefined

/** Export: scope, format and layout, with the open draft saved first so the export has what the author sees. */
export function ExportDialog({ conn, workId, chapters, currentId, flush, close }: {
  conn: SpaceConnection
  workId: string
  chapters: readonly Chapter[]
  currentId: string | null
  flush(): Promise<boolean>
  close(): void
}) {
  const m = useMessages(workExportMessages)
  const { locale } = useLocale()
  const dialog = useDialog()
  const [prefs, setPrefs] = useState<ExportPrefs>(() => { try { return readExportPrefs(localStorage.getItem(PREFS_KEY)) } catch { return DEFAULT_EXPORT_PREFS } })
  const current = chapters.find(chapter => chapter.nodeId === currentId) ?? null
  const [from, setFrom] = useState(current?.nodeId ?? chapters[0]?.nodeId ?? '')
  const [to, setTo] = useState(current?.nodeId ?? chapters.at(-1)?.nodeId ?? '')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [printOffer, setPrintOffer] = useState(false)
  const scope: Scope = prefs.scope === 'current' && !current ? 'all' : prefs.scope
  const set = <K extends keyof ExportPrefs>(key: K, value: ExportPrefs[K]) => setPrefs(previous => {
    const next = { ...previous, [key]: value }
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)) } catch { /* Preference storage unavailable */ }
    return next
  })
  const selection = () => exportSelection(scope, current?.nodeId ?? null, from, to)

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true); setError(null); setStatus(null); setPrintOffer(false)
    try {
      if (!await flush()) return
      await task()
    } catch (cause) {
      setError(cause)
      if (['writing.pdf_browser_missing', 'writing.pdf_failed'].includes(reasonOf(cause) ?? '')) setPrintOffer(true)
    } finally { setBusy(false) }
  }, [flush])

  const exportFile = () => run(async () => {
    const result = await conn.rpc.call<MethodResult<'writing.export'>>('writing.export', { chapters: selection(), format: prefs.format, options: exportOptions(prefs) })
    if (result.kind !== 'file') return
    // An anchor with download keeps the page; the host sends the file as an attachment with its UTF-8 name
    const link = document.createElement('a')
    link.href = downloadUrl(conn, workId, result.exportId)
    link.download = result.fileName
    link.rel = 'noopener'
    document.body.append(link)
    link.click()
    link.remove()
    setStatus(m.exported(result.fileName))
  })
  const copyText = () => run(async () => {
    const result = await conn.rpc.call<MethodResult<'writing.export'>>('writing.export', { chapters: selection(), format: 'text', options: exportOptions(prefs) })
    if (result.kind !== 'text') return
    try { await navigator.clipboard.writeText(result.text); setStatus(m.copied) }
    catch { setStatus(m.copyFailed) }
  })
  const printView = () => run(async () => {
    const result = await conn.rpc.call<MethodResult<'writing.printView'>>('writing.printView', { chapters: selection(), options: exportOptions(prefs) })
    window.open(downloadUrl(conn, workId, result.exportId), '_blank', 'noopener')
    setStatus(m.printHint)
  })

  const paged = prefs.format !== 'md'
  return <dialog ref={dialog} className="vis-dialog app-source-dialog app-export-dialog" aria-label={m.exportTitle} onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <header className="vis-dialog-header"><h2>{m.exportTitle}</h2></header>
    <div className="vis-dialog-body app-export-body">
      <fieldset className="app-export-group" disabled={busy}>
        <legend>{m.scope}</legend>
        {current ? <label className="app-adapt-check"><input type="radio" name="export-scope" checked={scope === 'current'} onChange={() => set('scope', 'current')} /><span>{m.scopeCurrent(current.title)}</span></label> : null}
        <label className="app-adapt-check"><input type="radio" name="export-scope" checked={scope === 'range'} disabled={!chapters.length} onChange={() => set('scope', 'range')} /><span>{m.scopeRange}</span></label>
        {scope === 'range' ? <div className="app-export-range">
          <label className="app-adapt-field"><span>{m.rangeFrom}</span><select value={from} onChange={event => setFrom(event.target.value)}>
            {chapters.map(chapter => <option key={chapter.nodeId} value={chapter.nodeId}>{chapter.title}</option>)}</select></label>
          <label className="app-adapt-field"><span>{m.rangeTo}</span><select value={to} onChange={event => setTo(event.target.value)}>
            {chapters.map(chapter => <option key={chapter.nodeId} value={chapter.nodeId}>{chapter.title}</option>)}</select></label>
        </div> : null}
        <label className="app-adapt-check"><input type="radio" name="export-scope" checked={scope === 'all'} onChange={() => set('scope', 'all')} /><span>{m.scopeAll}</span></label>
      </fieldset>
      <fieldset className="app-export-group" disabled={busy}>
        <legend>{m.format}</legend>
        {([['md', m.formatMd], ['docx', m.formatDocx], ['pdf', m.formatPdf]] as const).map(([value, label]) =>
          <label key={value} className="app-adapt-check"><input type="radio" name="export-format" checked={prefs.format === value} onChange={() => set('format', value)} /><span>{label}</span></label>)}
      </fieldset>
      {/* Layout is a second look, not a first step: scope and format are what most exports need */}
      <details className="app-export-advanced">
      <summary>{m.formatting}</summary>
      <fieldset className="app-export-group" disabled={busy}>
        <label className="app-adapt-check"><input type="checkbox" checked={prefs.includeTitles} onChange={event => set('includeTitles', event.target.checked)} /><span>{m.titles}</span></label>
        {paged ? <label className="app-adapt-check"><input type="checkbox" checked={prefs.chapterStartsPage} onChange={event => set('chapterStartsPage', event.target.checked)} /><span>{m.chapterStartsPage}</span></label> : null}
        {prefs.format === 'pdf' ? <label className="app-adapt-check"><input type="checkbox" checked={prefs.pageNumbers} onChange={event => set('pageNumbers', event.target.checked)} /><span>{m.pageNumbers}</span></label> : null}
        <div className="app-export-options">
        <label className="app-adapt-field"><span>{m.headingLevel}</span><select value={prefs.headingLevel} disabled={!prefs.includeTitles} onChange={event => set('headingLevel', Number(event.target.value) as 1 | 2 | 3)}>
          {[1, 2, 3].map(level => <option key={level} value={level}>{m.headingOption(String(level))}</option>)}</select></label>
        <label className="app-adapt-field"><span>{m.separator}</span><select value={prefs.separator} onChange={event => set('separator', event.target.value as ExportPrefs['separator'])}>
          <option value="blank">{m.separatorBlank}</option><option value="single">{m.separatorSingle}</option></select></label>
        <label className="app-adapt-field"><span>{m.indent}</span><select value={prefs.indent} onChange={event => set('indent', event.target.value as ExportPrefs['indent'])}>
          <option value="none">{m.indentNone}</option><option value="two-ideographic-spaces">{m.indentTwo}</option></select></label>
        {paged ? <>
          <label className="app-adapt-field"><span>{m.font}</span><select value={prefs.font} onChange={event => set('font', event.target.value as FontChoice)}>
            <option value="default">{m.fontDefault}</option><option value="serif">{m.fontSerif}</option><option value="sans">{m.fontSans}</option><option value="custom">{m.fontCustom}</option></select></label>
          {prefs.font === 'custom' ? <label className="app-adapt-field"><span>{m.fontName}</span><input value={prefs.customFont} maxLength={200} onChange={event => set('customFont', event.target.value)} /></label> : null}
          <label className="app-adapt-field"><span>{m.pageSize}</span><select value={prefs.size} onChange={event => set('size', event.target.value as ExportPageSize)}>
            {(['A4', 'A5', 'Letter'] as const).map(size => <option key={size} value={size}>{size}</option>)}</select></label>
        </> : null}
        </div>
      </fieldset>
      </details>
      {busy ? <p role="status" className="app-source-hint">{m.exporting}</p> : null}
      {status ? <p role="status">{status}</p> : null}
      {error ? <p role="alert" className="app-error">{describeError(error, locale)}</p> : null}
    </div>
    <footer className="vis-dialog-footer">
      <span className="app-dialog-aside">
        <button disabled={busy || !chapters.length} onClick={() => void copyText()}>{m.copyText}</button>
        {/* Only after a PDF could not be made: the browser's own print dialog is the way out */}
        {printOffer ? <button disabled={busy || !chapters.length} onClick={() => void printView()}>{m.printFallback}</button> : null}
      </span>
      <button disabled={busy} onClick={close}>{m.close}</button>
      <button className="is-primary" disabled={busy || !chapters.length} onClick={() => void exportFile()}>{m.export}</button>
    </footer>
  </dialog>
}

/** Back up this work to a chosen folder, or restore one as a new work from the rolling list or a file. */
export function BackupDialog({ conn, flush, close, openWork }: {
  conn: SpaceConnection
  flush(): Promise<boolean>
  close(): void
  openWork(spaceId: string): void
}) {
  const m = useMessages(workExportMessages)
  const f = useFormat()
  const { locale } = useLocale()
  const dialog = useDialog()
  const [rolling, setRolling] = useState<MethodResult<'writing.backupList'> | null>(null)
  const picker = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState<'backup' | 'restore' | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [restored, setRestored] = useState<{ spaceId: string; name: string } | null>(null)
  const [error, setError] = useState<unknown>(null)
  // One request ID per action and target: a retry after a lost response replays the receipt instead of copying twice
  const requests = useRef(new Map<string, string>())
  const requestId = (key: string) => {
    let id = requests.current.get(key)
    if (!id) { id = `work-backup-${crypto.randomUUID()}`; requests.current.set(key, id) }
    return id
  }

  useEffect(() => {
    let live = true
    conn.rpc.call<MethodResult<'writing.backupList'>>('writing.backupList', {}).then(result => { if (live) setRolling(result) }, cause => { if (live) setError(cause) })
    return () => { live = false }
  }, [conn])

  const backup = async () => {
    setError(null); setStatus(null)
    const picked = await pickDirectory(conn.rpc).catch(cause => { setError(cause); return null })
    if (!picked?.path) return
    setBusy('backup')
    try {
      if (!await flush()) return
      const result = await conn.rpc.call<MethodResult<'writing.backupExport'>>('writing.backupExport', { requestId: requestId(`backup:${picked.path}`), targetDir: picked.path })
      setStatus(m.backedUp(result.path))
    } catch (cause) { setError(cause) } finally { setBusy(null) }
  }
  const restore = async (run: () => Promise<{ spaceId: string; name: string }>) => {
    setError(null); setStatus(null); setRestored(null); setBusy('restore')
    try {
      const result = await run()
      setRestored({ spaceId: result.spaceId, name: result.name })
    } catch (cause) { setError(cause) } finally { setBusy(null) }
  }
  const restoreRolling = (path: string) => restore(() => conn.rpc.call<MethodResult<'writing.backupRestore'>>('writing.backupRestore', { requestId: requestId(`restore:${path}`), path }))
  const restoreFile = (file: File) => restore(() => uploadWorkBackup(conn.token, file, requestId(`upload:${file.name}:${file.size}:${file.lastModified}`)))

  return <dialog ref={dialog} className="vis-dialog app-source-dialog app-export-dialog" aria-label={m.backupTitle} onCancel={event => { event.preventDefault(); if (!busy) close() }}>
    <header className="vis-dialog-header"><h2>{m.backupTitle}</h2></header>
    <div className="vis-dialog-body app-export-body">
      <section className="app-export-group">
        <p className="app-source-hint">{m.backupHint}</p>
        <div><button className={restored ? undefined : 'is-primary'} disabled={!!busy} onClick={() => void backup()}>{busy === 'backup' ? m.backingUp : m.backupNow}</button></div>
      </section>
      <section className="app-export-group">
        <h3>{m.rollingTitle}</h3>
        {rolling ? <p className="app-source-hint">{m.rollingHint(f.number(rolling.keep))}</p> : null}
        {rolling && !rolling.backups.length ? <p className="app-source-hint">{m.noRolling}</p> : null}
        {rolling?.backups.length ? <ul className="app-export-backups">{rolling.backups.map(item => <li key={item.path}>
          <span>{m.rollingItem(f.dateTime(item.createdAt), f.bytes(item.bytes))}</span>
          <button disabled={!!busy} onClick={() => void restoreRolling(item.path)}>{m.restore}</button>
        </li>)}</ul> : null}
      </section>
      <section className="app-export-group">
        <h3>{m.restoreFile}</h3>
        <div><button disabled={!!busy} onClick={() => picker.current?.click()}>{m.chooseBackup}</button></div>
        <BackupFileInput ref={picker} pick={file => void restoreFile(file)} />
        <p className="app-source-hint">{m.restoreHint}</p>
      </section>
      {busy === 'restore' ? <p role="status" className="app-source-hint">{m.restoring}</p> : null}
      {status ? <p role="status">{status}</p> : null}
      {restored ? <p role="status">{m.restored(restored.name)}</p> : null}
      {error ? <p role="alert" className="app-error">{describeError(error, locale)}</p> : null}
    </div>
    <footer className="vis-dialog-footer">
      <button disabled={!!busy} onClick={close}>{m.close}</button>
      {restored ? <button className="is-primary" onClick={() => { close(); openWork(restored.spaceId) }}>{m.openRestored(restored.name)}</button> : null}
    </footer>
  </dialog>
}

/**
 * Sends a picked backup file to the web host, which hands it to the global writing.backupRestore (RFC 0059 1C). The
 * same requestId for the same file lets a retry after a lost answer replay the receipt instead of restoring twice.
 */
export async function uploadWorkBackup(token: string, file: File, requestId: string): Promise<MethodResult<'writing.backupRestore'>> {
  const response = await fetch(`/upload?kind=work-backup&t=${encodeURIComponent(token)}&requestId=${encodeURIComponent(requestId)}`, { method: 'POST', body: file })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new RpcError(data.error?.code ?? 'unavailable', data.error?.message ?? `HTTP ${response.status}`, data.error?.data)
  return data as MethodResult<'writing.backupRestore'>
}

/** A hidden file input; the value is cleared after each pick so choosing the same file again still restores. */
export function BackupFileInput({ ref, pick }: { ref: Ref<HTMLInputElement>; pick(file: File): void }) {
  return <input ref={ref} type="file" accept=".visworkbackup" hidden onChange={event => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) pick(file)
  }} />
}
