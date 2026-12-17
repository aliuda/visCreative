// RFC 0054: export a project as a portable package, or import one as a new local project.
import type { ExportPreview, MethodResult, SpaceSummary } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { DirectoryPickerButton, WorkDialog } from '@vis/workbench-ui'
import { useEffect, useState } from 'react'
import { packageMessages } from './messages'
import type { RpcClient } from './rpc'

// Wave 4 §6.3: the cloud transfer and download dialogs sit beside the package dialogs, so the App.tsx mount (lane C1) can
// import every dialog that moves a project from this module.
export { CloudDownloadDialog, CloudTransferDialog, type CloudDownloadDialogProps, type CloudTransferDialogProps, type TransferRpc,
  type TransferStorage, type TransferTeam } from './CloudProjectTransfer'

type Rpc = Pick<RpcClient, 'call'>
type Picker = (defaultPath?: string) => Promise<string | undefined>
const absolute = (path: string) => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path)

export function ExportProjectDialog({ rpc, spaceId, name, defaultDir, onPickDirectory, onClose, onExported }: {
  rpc: Rpc
  spaceId: string
  name: string
  defaultDir: string
  onPickDirectory: Picker
  onClose(): void
  onExported(path: string): void
}) {
  const m = useMessages(packageMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const [preview, setPreview] = useState<ExportPreview | null>(null)
  const [error, setError] = useState('')
  const [includeHistory, setIncludeHistory] = useState(true)
  const [targetDir, setTargetDir] = useState(defaultDir)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [previewFailed, setPreviewFailed] = useState(false)
  useEffect(() => {
    let current = true
    setError('')
    setPreviewFailed(false)
    rpc.call<ExportPreview>('space.exportPreview', { spaceId })
      .then(result => { if (current) setPreview(result) }, failure => { if (current) { setPreviewFailed(true); setError(m.previewFailed(describeError(failure, locale))) } })
    return () => { current = false }
  }, [rpc, spaceId, m, locale, attempt])
  const n = (value: number) => format.number(value)
  const warnings = preview?.warnings.filter(warning => includeHistory || !warning.history) ?? []
  const submit = async () => {
    if (!preview || busy) return
    if (!absolute(targetDir.trim())) { setError(m.absolutePath); return }
    setBusy(true); setError('')
    try {
      const result = await rpc.call<MethodResult<'space.exportPackage'>>('space.exportPackage', { spaceId, targetDir: targetDir.trim(), includeHistory })
      onExported(result.path)
    } catch (failure) {
      setError(m.exportFailed(describeError(failure, locale)))
      setBusy(false)
    }
  }
  // A running export finishes or fails on its own; closing mid-way would hide where the package went.
  return <WorkDialog title={m.exportTitle(name)} subtitle={m.exportHint} onClose={() => { if (!busy) onClose() }} hasUnsavedInput={busy}>
    <form className="vis-work-form vis-package-form" onSubmit={event => { event.preventDefault(); void submit() }}>
      {!preview && !error ? <p className="vis-work-muted" role="status">{m.exportLoading}</p> : null}
      {preview ? <>
        <section aria-label={m.moves}>
          <h3>{m.moves}</h3>
          <ul className="vis-package-list">
            <li>{m.movesNodes(n(preview.moves.nodes), n(preview.moves.frames))}</li>
            <li>{m.movesVersions(n(preview.moves.currentVersions), n(includeHistory ? preview.moves.olderVersions : 0))}</li>
            {/* Named timeline snapshots are history (RFC 0024 #45): listed only when they actually move */}
            {includeHistory && preview.moves.timelineSnapshots ? <li>{m.movesSnapshots(n(preview.moves.timelineSnapshots))}</li> : null}
            <li>{m.movesAssets(n(preview.moves.assets), n(preview.moves.assetVersions), format.bytes(preview.blobBytes))}</li>
            <li>{m.movesEntities(n(preview.moves.entities))}</li>
          </ul>
          {preview.series ? <p className="vis-work-muted">{m.seriesNote}</p> : null}
        </section>
        <section aria-label={m.stays}>
          <h3>{m.stays}</h3>
          <ul className="vis-package-list vis-work-muted">
            <li>{m.staysList(n(preview.stays.sessions), n(preview.stays.workItems), n(preview.stays.generationJobs + preview.stays.mediaTasks + preview.stays.scriptBatches), n(preview.stays.proposals))}</li>
            <li>{m.staysMore}</li>
          </ul>
        </section>
        <label className="vis-package-check"><span><input type="checkbox" checked={includeHistory} onChange={event => setIncludeHistory(event.currentTarget.checked)} /> {m.includeHistory}</span><small className="vis-work-muted">{m.includeHistoryHint}</small></label>
        {preview.fonts.length ? <section aria-label={m.fonts}>
          <h3>{m.fonts}</h3>
          <ul className="vis-package-list">{preview.fonts.map(font => <li key={font.assetId}>{font.label}{font.family && font.family !== font.label ? ` (${font.family})` : ''}{font.usedByTimelines ? <small className="vis-work-muted"> · {m.fontUsed}</small> : null}</li>)}</ul>
        </section> : null}
        <section aria-label={m.privacy}>
          <h3>{m.privacy}</h3>
          {warnings.length ? <>
            <p className="vis-work-muted">{m.privacyHint}</p>
            <ul className="vis-package-list vis-package-warnings">{warnings.map(warning => <li key={`${warning.source}:${warning.id}:${warning.kind}:${warning.excerpt}`}>
              <strong>{m[`warning_${warning.kind}`]}</strong> · {warning.label}{warning.history ? <small className="vis-work-muted"> ({m.historyOnly})</small> : null}<br /><code>{warning.excerpt}</code>
            </li>)}</ul>
            {preview.warningsTruncated ? <p className="vis-work-muted">{m.privacyTruncated}</p> : null}
          </> : <p className="vis-work-muted">{m.privacyNone}</p>}
        </section>
        <label>{m.targetDir}
          <span className="vis-package-path"><input aria-label={m.targetDir} value={targetDir} onChange={event => { setTargetDir(event.currentTarget.value); setError('') }} spellCheck={false} />
            <DirectoryPickerButton label={m.chooseFolder} busyLabel={m.choosingFolder} disabled={busy} onPick={() => onPickDirectory(targetDir || undefined).then(path => { if (path) { setTargetDir(path); setError('') } }, failure => setError(describeError(failure, locale)))} /></span>
        </label>
      </> : null}
      {error ? <p className="vis-work-error" role="alert">{error}</p> : null}
      {previewFailed ? <p><button type="button" onClick={() => setAttempt(value => value + 1)}>{m.retry}</button></p> : null}
      <div className="vis-work-form-actions"><button type="button" onClick={onClose} disabled={busy}>{m.cancel}</button><button type="submit" className="is-primary" disabled={!preview || busy || !targetDir.trim()}>{busy ? m.exporting : m.export}</button></div>
    </form>
  </WorkDialog>
}

export function ImportProjectDialog({ rpc, onPickDirectory, onClose, onImported }: {
  rpc: Rpc
  onPickDirectory: Picker
  onClose(): void
  onImported(project: SpaceSummary): void
}) {
  const m = useMessages(packageMessages)
  const { locale } = useLocale()
  const [path, setPath] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [requestId, setRequestId] = useState(() => `web-${crypto.randomUUID()}`)
  // Retrying the same inputs reuses the requestId, so a lost reply never imports twice; changed inputs are a new request.
  const changePath = (value: string) => {
    if (value !== path) { setPath(value); setRequestId(`web-${crypto.randomUUID()}`) }
    setError('')
  }
  const changeName = (value: string) => { if (value !== name) { setName(value); setRequestId(`web-${crypto.randomUUID()}`); setError('') } }
  const submit = async () => {
    if (busy) return
    if (!absolute(path.trim())) { setError(m.absolutePath); return }
    setBusy(true); setError('')
    try {
      onImported(await rpc.call<SpaceSummary>('space.importPackage', { requestId, path: path.trim(), ...(name.trim() ? { name: name.trim() } : {}) }))
    } catch (failure) {
      setError(m.importFailed(describeError(failure, locale)))
      setBusy(false)
    }
  }
  return <WorkDialog title={m.importTitle} subtitle={m.importHint} onClose={() => { if (!busy) onClose() }} hasUnsavedInput={busy}>
    <form className="vis-work-form vis-package-form" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label>{m.packagePath}
        <span className="vis-package-path"><input aria-label={m.packagePath} value={path} onChange={event => changePath(event.currentTarget.value)} spellCheck={false} autoFocus />
          <DirectoryPickerButton label={m.chooseFolder} busyLabel={m.choosingFolder} disabled={busy} onPick={() => onPickDirectory(path || undefined).then(picked => { if (picked) changePath(picked) }, failure => setError(describeError(failure, locale)))} /></span>
      </label>
      <label>{m.projectName}<input aria-label={m.projectName} value={name} maxLength={200} onChange={event => changeName(event.currentTarget.value)} /></label>
      {error ? <p className="vis-work-error" role="alert">{error}</p> : null}
      <div className="vis-work-form-actions"><button type="button" onClick={onClose} disabled={busy}>{m.cancel}</button><button type="submit" className="is-primary" disabled={busy || !path.trim()}>{busy ? m.importing : m.import}</button></div>
    </form>
  </WorkDialog>
}
