// Wave 4 §6.2–6.3: Desktop dialogs that transfer a local project to a cloud team and download a cloud project as a new local one.
// studiod owns the work (staging, upload, resume with a renewed grant, import); these dialogs start an action, watch it by its
// local transfer id and steer it. The id and the action's clientActionId are remembered, so a restart picks the same action up.
import { PROJECT_PACKAGE_LIMITS, transfer, type MethodParams, type MethodResult, type TransferMethodName } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { WorkDialog } from '@vis/workbench-ui'
import { useEffect, useId, useRef, useState } from 'react'
import type { RpcClient } from './rpc'
import { transferMessages } from './transfer-messages'

/** The studiod JSON-RPC client App.tsx already holds (conn.rpc); tests pass a fixture-backed object with the same call. */
export type TransferRpc = Pick<RpcClient, 'call'>
/** Where an unfinished action is remembered across restarts. Defaults to localStorage. */
export type TransferStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
/** A team the signed-in account can create projects in. storage, when the host knows it, drives the room indicator. */
export type TransferTeam = { id: string; name: string; storage?: { usedBytes: number; limitBytes: number } }

type StartMethod = 'cloud.transferStart' | 'cloud.downloadStart'
type StartParams<M extends StartMethod> = Omit<MethodParams<M>, 'clientActionId'>
type Status = MethodResult<'cloud.transferStatus'>
type View = Pick<Status, 'id' | 'op'> & Partial<Omit<Status, 'id' | 'op'>>
type State = Status['op']['state']
type Saved<P> = { clientActionId: string; params: P; id?: string }
type Busy = 'start' | 'resume' | 'cancel' | 'import' | 'trash'
type Failure = { during: 'start' | 'status' | 'resume' | 'cancel' | 'import' | 'trash'; failure: unknown }

const call = <M extends TransferMethodName>(rpc: TransferRpc, method: M, params: MethodParams<M>) => rpc.call<MethodResult<M>>(method, params)
const startParams = transfer.transferStart.params.shape
const TERMINAL: ReadonlySet<State> = new Set(['succeeded', 'failed', 'cancelled', 'expired'])
// The daemon resends these by itself; they only matter once it gives up and the op fails.
const AUTOMATIC = new Set(['cloud.parts_missing', 'cloud.part_size', 'cloud.hash_mismatch'])

function browserStorage(): TransferStorage | undefined {
  try { return localStorage } catch { return undefined }
}
function load<P>(storage: TransferStorage | undefined, key: string): Saved<P> | null {
  try {
    const saved = JSON.parse(storage?.getItem(key) ?? 'null') as Saved<P> | null
    return saved && typeof saved.clientActionId === 'string' && saved.params ? saved : null
  } catch { return null }
}
function persist(storage: TransferStorage | undefined, key: string, saved: Saved<unknown> | null) {
  try {
    if (saved) storage?.setItem(key, JSON.stringify(saved))
    else storage?.removeItem(key)
  } catch { /* Without storage the action still works until this window closes */ }
}

type ErrorFields = { code?: unknown; data?: { code?: unknown; reason?: unknown; cloudStatus?: unknown; transferId?: unknown } }
const errorCode = (error: unknown) => {
  const e = error as ErrorFields | null
  return typeof e?.data?.code === 'string' ? e.data.code : typeof e?.code === 'string' ? e.code : undefined
}
// Callers build inputs in a fixed key order, so equal inputs serialize equally, also after a reload from storage.
const sameInputs = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
// This id is gone for good: studiod refuses it to this account (forbidden), the op expired, the cloud dropped its record
// (op_not_found after terminal retention), or the author lost the project or their role in it. Only a new action helps.
// A rejected data grant (data_forbidden, also reported as cloud.access_ended) is different: resuming renews the grant.
const FINAL = new Set(['forbidden', 'op_expired', 'op_not_found', 'role_forbidden', 'origin_forbidden', 'project_not_found', 'project_deleted'])
function endedError(error: unknown) {
  const code = errorCode(error)
  const reason = (error as ErrorFields | null)?.data?.reason
  return FINAL.has(code ?? '') || reason === 'cloud.data_expired' || (reason === 'cloud.access_ended' && code !== 'data_forbidden')
}
// A cloud refusal closes the action in studiod, so repeating it would only repeat the refusal: the next start is a new action.
function closesAction(error: unknown) {
  const status = (error as ErrorFields | null)?.data?.cloudStatus
  return (typeof status === 'number' && status < 500 && ![408, 425, 429].includes(status)) || ['op_conflict', 'idempotency_conflict', 'op_expired'].includes(errorCode(error) ?? '')
}

/**
 * One user-started transfer or download. Starting mints a clientActionId; retrying the same inputs reuses it (studiod replays
 * the action instead of staging a second one), and new inputs or "start again" mint a fresh one.
 */
function useTransferAction<M extends StartMethod>(rpc: TransferRpc, method: M, key: string, storage: TransferStorage | undefined, pollMs: number) {
  const [saved, setSaved] = useState(() => load<StartParams<M>>(storage, key))
  const [view, setView] = useState<View | null>(null)
  const [busy, setBusy] = useState<Busy | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [cancelled, setCancelled] = useState(false)
  const [imported, setImported] = useState<string>()
  const [trashed, setTrashed] = useState(false)
  const [stopping, setStopping] = useState(false)
  // Set when the author cancels a running import: the import call then fails by design and must not read as an error.
  const importCancelled = useRef(false)
  // A late reply can arrive after another mount replaced this action under the same key. Only the action still stored there
  // may write or clear it; state updates of an unmounted hook are dropped by React anyway.
  const owns = (clientActionId: string) => load<unknown>(storage, key)?.clientActionId === clientActionId
  const remember = (next: Saved<StartParams<M>> | null, owner?: string) => {
    if (!owner || owns(owner)) persist(storage, key, next)
    setSaved(next)
  }
  const id = saved?.id
  const state: State | undefined = cancelled ? 'cancelled' : view?.op.state
  const done = !!state && TERMINAL.has(state)
  const importing = busy === 'import'
  // A start reply carries no status fields (trash eligibility, import), so read status once even when it is already final.
  const watching = !view?.local || !done
  // A download waits at ready for the author, so it is read more slowly there. It is still read: the snapshot can expire, and
  // an import an earlier window began goes on in studiod and reports its local project when it commits.
  const waiting = view?.op.kind === 'download' && state === 'ready' && !importing
  const ended = !!error && endedError(error.failure)

  useEffect(() => {
    // While a cancel stops an import, a read already in flight could land after it and bring back the old state.
    if (!id || ended || stopping || (busy && busy !== 'import') || !watching) return
    let current = true
    // After a failed read keep watching, more slowly: the work goes on in studiod, and a dropped connection heals by itself.
    const delay = error?.during === 'status' || waiting ? pollMs * 4 : view ? pollMs : 0
    const timer = setTimeout(() => {
      call(rpc, 'cloud.transferStatus', { id }).then(next => {
        if (!current) return
        setView(next)
        setError(shown => shown?.during === 'status' || shown?.during === 'start' ? null : shown)
      }, failure => { if (current && busy !== 'import') setError({ during: 'status', failure }) })
    }, delay)
    return () => { current = false; clearTimeout(timer) }
  }, [rpc, id, view, error, ended, stopping, busy, watching, waiting, pollMs])

  // Resolves true when the task succeeded; a failure is shown, never thrown.
  const run = async (kind: Busy, during: Failure['during'], task: () => Promise<void>) => {
    if (busy) return false
    setBusy(kind); setError(null)
    try { await task(); return true } catch (failure) { setError({ during, failure }); return false } finally { setBusy(null) }
  }
  const withId = (kind: Busy, during: Failure['during'], task: (id: string) => Promise<void>) => id ? run(kind, during, () => task(id)) : Promise.resolve(false)
  return {
    saved, id, view, state, done, ended, busy, error, trashed, stopping, importing,
    importedSpaceId: imported ?? view?.importedSpaceId,
    /** True when starting with these inputs repeats the remembered action that has not reached studiod yet. */
    repeats: (params: StartParams<M> | undefined) => !!saved && !saved.id && !!params && sameInputs(saved.params, params),
    start: (params: StartParams<M>) => {
      if (busy) return
      // An earlier mount's start may have replied since this one loaded: follow the transfer it began instead of a second one.
      const stored = load<StartParams<M>>(storage, key)
      if (!saved?.id && stored?.id) { setSaved(stored); return }
      const action = saved && !saved.id && sameInputs(saved.params, params) ? saved : { clientActionId: crypto.randomUUID(), params }
      remember(action)
      return run('start', 'start', async () => {
        try {
          const started = await call(rpc, method, { ...params, clientActionId: action.clientActionId } as MethodParams<M>)
          remember({ ...action, id: started.id }, action.clientActionId)
          setView(started)
        } catch (failure) {
          const transferId = (failure as ErrorFields | null)?.data?.transferId
          if (closesAction(failure)) remember(null, action.clientActionId)
          // studiod staged the action but could not reach the cloud: follow it by id, so resume and cancel apply to it.
          else if (typeof transferId === 'string') remember({ ...action, id: transferId }, action.clientActionId)
          throw failure
        }
      })
    },
    resume: () => withId('resume', 'resume', async id => setView(await call(rpc, 'cloud.transferResume', { id }))),
    /** Cancels the action. During an import it also stops the stream, which studiod supports; the import call then settles. */
    cancel: () => {
      const cancelTask = async (id: string) => {
        const result = await call(rpc, 'cloud.transferCancel', { id })
        if ('op' in result) setView(result)
        else setCancelled(true)
      }
      if (busy !== 'import') return withId('cancel', 'cancel', cancelTask)
      if (!id || stopping) return Promise.resolve(false)
      importCancelled.current = true
      setStopping(true)
      return cancelTask(id).then(() => true, async failure => {
        importCancelled.current = false
        setError({ during: 'cancel', failure })
        // The stream may already have stopped or committed: show what the op is now rather than the state before the click.
        await call(rpc, 'cloud.transferStatus', { id }).then(setView, () => {})
        return false
      }).finally(() => setStopping(false))
    },
    importDownload: () => withId('import', 'import', async id => {
      importCancelled.current = false
      try {
        setImported((await call(rpc, 'cloud.downloadImport', { id })).spaceId)
      } catch (failure) {
        // The snapshot may have expired while it waited at ready, which stops polling: show what the op is now.
        await call(rpc, 'cloud.transferStatus', { id }).then(setView, () => {})
        // A cancel stops the stream on purpose, so that failure is expected; one that ends the action is shown anyway.
        if (importCancelled.current && !endedError(failure)) return
        throw failure
      }
    }),
    trashSource: () => withId('trash', 'trash', async id => {
      try {
        await call(rpc, 'cloud.transferTrashSource', { id, confirm: true })
      } catch (failure) {
        // Eligibility may have changed (the project was edited, the cloud project went away): show the current answer.
        await call(rpc, 'cloud.transferStatus', { id }).then(setView, () => {})
        throw failure
      }
      if (saved && owns(saved.clientActionId)) persist(storage, key, null)
      setTrashed(true)
    }),
    /** Drops the remembered action; the next start is a new action with a fresh clientActionId. */
    reset: () => { remember(null, saved?.clientActionId); setView(null); setError(null); setCancelled(false); setImported(undefined); setTrashed(false) },
    /** Forgets a finished action so reopening the dialog starts fresh. */
    forget: () => { if (saved && owns(saved.clientActionId)) persist(storage, key, null) },
  }
}
type Action = ReturnType<typeof useTransferAction>

function ProgressView({ action, download }: { action: Action; download: boolean }) {
  const m = useMessages(transferMessages)
  const format = useFormat()
  const { view, state } = action
  if (action.ended) return null
  if (!view || !state) return action.error ? null : <p className="vis-work-muted" role="status">{download ? m.preparing : m.starting}</p>
  const op = view.op
  const n = (value: number) => format.number(value)
  const label = download && action.importing ? m.importing : download && state === 'open' ? m.state_queued : m[`state_${state}`]
  const step = op.progress ? m.phaseStep(m[`phase_${op.progress.phase}`], n(op.progress.done), n(op.progress.total)) : ''
  const local = view.local && view.local.bytesTotal > 0 && !action.done && (download ? action.importing : state === 'open') ? view.local : undefined
  const bar = local ? { done: local.bytesDone, total: local.bytesTotal } : op.progress && !action.done ? op.progress : undefined
  return <>
    <p role="status"><strong>{label}</strong>{step ? ` · ${step}` : ''}</p>
    {bar ? <progress aria-label={download ? m.downloadProgress : m.progress} max={Math.max(bar.total, 1)} value={Math.min(bar.done, bar.total)} /> : null}
    {local ? <p className="vis-work-muted">{(download ? m.downloadBytes : m.bytes)(format.bytes(local.bytesDone), format.bytes(local.bytesTotal))}</p> : null}
    {op.files && !download && !action.done ? <p className="vis-work-muted">{m.files(n(op.files.received), n(op.files.total))}</p> : null}
  </>
}

/** Structured failures: the call that failed, or the op's own error, through the locale's ui-kit reason dictionary. */
function FailureView({ action, download = false }: { action: Action; download?: boolean }) {
  const m = useMessages(transferMessages)
  const { locale } = useLocale()
  const { error, view } = action
  const wrap = { start: download ? m.downloadFailed : m.startFailed, status: m.statusFailed, resume: m.resumeFailed, cancel: m.cancelFailed, import: m.importFailed, trash: m.trashFailed }
  const opError = view?.op.error && !(AUTOMATIC.has(view.op.error.reason) && !action.done) ? describeError({ error: view.op.error }, locale) : ''
  return <>
    {opError ? <p className="vis-work-error" role="alert">{opError}</p> : null}
    {error ? <p className="vis-work-error" role="alert">{wrap[error.during](describeError(error.failure, locale))}</p> : null}
  </>
}

function HistoryToggle({ checked, hint, disabled, onChange }: { checked: boolean; hint: string; disabled: boolean; onChange(value: boolean): void }) {
  const m = useMessages(transferMessages)
  return <label className="vis-package-check"><span><input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)} /> {m.includeHistory}</span><small className="vis-work-muted">{hint}</small></label>
}

export type CloudTransferDialogProps = {
  rpc: TransferRpc
  spaceId: string
  /** The local project's name, also the default cloud project name. */
  name: string
  teams: readonly TransferTeam[]
  onClose(): void
  /** The local project moved to Recently deleted: the host should switch away from it. */
  onSourceTrashed?(spaceId: string): void
  onOpenCloudProject?(projectId: string): void
  storage?: TransferStorage
  pollMs?: number
}

/** Local → cloud: team, name, history, pre-flight checklist, progress with resume and cancel, and the guarded source trash. */
export function CloudTransferDialog(props: CloudTransferDialogProps) {
  // The remembered action belongs to one project: another project gets its own dialog state.
  return <TransferDialog key={props.spaceId} {...props} />
}

function TransferDialog({ rpc, spaceId, name, teams, onClose, onSourceTrashed, onOpenCloudProject, storage: given, pollMs = 1000 }: CloudTransferDialogProps) {
  const m = useMessages(transferMessages)
  const { locale } = useLocale()
  const format = useFormat()
  const [storage] = useState(() => given ?? browserStorage())
  const action = useTransferAction(rpc, 'cloud.transferStart', `vis.cloudTransfer.upload:${spaceId}`, storage, pollMs)
  const pending = action.saved && !action.saved.id ? action.saved.params : undefined
  const [teamId, setTeamId] = useState(pending?.teamId ?? teams[0]?.id ?? '')
  // The destination decides who can see the project, so it is pinned: the first team once the list arrives, then only the
  // author's choice. A team that leaves the list stays selected as unavailable instead of falling back to another one.
  useEffect(() => { if (!teamId && teams[0]) setTeamId(teams[0].id) }, [teamId, teams])
  const [cloudName, setCloudName] = useState(pending?.name ?? name)
  const [includeHistory, setIncludeHistory] = useState(pending?.includeHistory ?? true)
  const [preview, setPreview] = useState<MethodResult<'cloud.transferPreview'> | null>(null)
  const [previewError, setPreviewError] = useState<unknown>(null)
  const [attempt, setAttempt] = useState(0)
  const [confirmTrash, setConfirmTrash] = useState(false)
  const blockedId = useId()
  const formId = useId()
  const active = !!action.id
  useEffect(() => {
    if (active) return
    let current = true
    setPreview(null); setPreviewError(null)
    call(rpc, 'cloud.transferPreview', { spaceId, includeHistory })
      .then(result => { if (current) setPreview(result) }, failure => { if (current) setPreviewError(failure ?? new Error('Preview failed')) })
    return () => { current = false }
  }, [rpc, spaceId, includeHistory, attempt, active])

  const n = (value: number) => format.number(value)
  const team = teams.find(item => item.id === teamId)
  // An empty list may still be loading, and it cannot reassign the team either: Start stays off until the list has it.
  const teamGone = !!teamId && !team && teams.length > 0
  const parsedName = startParams.name.safeParse(cloudName)
  const manifestBlocked = !!preview && preview.manifestBytes > PROJECT_PACKAGE_LIMITS.maxManifestBytes
  const blocked = manifestBlocked || !!preview?.overLimit
  const starting = action.busy === 'start'
  const params = team && startParams.teamId.safeParse(team.id).success && parsedName.success ? { spaceId, teamId: team.id, name: parsedName.data, includeHistory } : undefined
  const canStart = !!preview && !blocked && !!params && !action.busy
  const repeats = action.repeats(params)
  const storageLow = team?.storage && preview ? team.storage.usedBytes + preview.totalSize > team.storage.limitBytes : false
  const submit = () => { if (canStart && params) void action.start(params) }
  // Leaving mid-start would hide which action is staging; once it runs, studiod carries on without this window.
  const close = () => {
    if (action.busy === 'start' || action.busy === 'trash') return
    if (action.done || action.trashed || action.ended) action.forget()
    onClose()
  }
  const result = action.view?.op.result
  const projectId = result && 'projectId' in result ? result.projectId : action.view?.op.projectId
  const openCloud = action.state === 'succeeded' && projectId && onOpenCloudProject ? () => { action.forget(); onOpenCloudProject(projectId) } : undefined
  // The actions sit in the pinned footer, so a long checklist never scrolls Start (or what follows it) out of view.
  const footer = !active ? <>
    <button type="button" onClick={close} disabled={starting}>{m.cancel}</button>
    <button type="submit" form={formId} className="is-primary" disabled={!canStart} aria-describedby={blocked ? blockedId : undefined}>{starting ? m.starting : repeats && action.error ? m.retryStart : m.start}</button>
  </> : <>
    {!action.done && !action.ended && (action.state === 'open' || action.error) ? <button type="button" disabled={!!action.busy} onClick={() => { void action.resume() }}>{action.busy === 'resume' ? m.resuming : m.resume}</button> : null}
    {!action.done && !action.ended ? <button type="button" disabled={!!action.busy} onClick={() => { void action.cancel() }}>{action.busy === 'cancel' ? m.cancelling : m.cancelTransfer}</button> : null}
    {(action.done && action.state !== 'succeeded') || action.ended ? <button type="button" onClick={() => { action.reset(); setConfirmTrash(false) }}>{m.newTransfer}</button> : null}
    {openCloud ? <button type="button" className="is-primary" onClick={openCloud}>{m.openCloud}</button> : null}
    {/* Opening the new cloud project is the next step, and the trash confirmation brings its own strong button. */}
    <button type="button" className={action.done && !openCloud && !confirmTrash ? 'is-primary' : undefined} disabled={action.busy === 'trash'} onClick={close}>{m.close}</button>
  </>

  return <WorkDialog title={m.uploadTitle(name)} subtitle={m.uploadHint} onClose={close} closeDisabled={starting || action.busy === 'trash'} hasUnsavedInput={!!action.busy} footer={footer}>
    {!active ? <form id={formId} className="vis-work-form vis-package-form" onSubmit={event => { event.preventDefault(); submit() }}>
      {teams.length ? <label>{m.team}
        <select aria-label={m.team} value={teamId} disabled={starting} aria-invalid={teamGone} onChange={event => setTeamId(event.currentTarget.value)}>
          {teamGone ? <option value={teamId} disabled>{m.teamUnavailable}</option> : null}
          {teams.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        {teamGone ? <small className="vis-work-error">{m.teamGone}</small> : null}
        {team?.storage ? <small className="vis-work-muted">{m.teamStorage(format.bytes(team.storage.usedBytes), format.bytes(team.storage.limitBytes))}</small> : null}
      </label> : <p className="vis-work-muted">{m.noTeams}</p>}
      <label>{m.cloudName}
        <input aria-label={m.cloudName} value={cloudName} disabled={starting} aria-invalid={!parsedName.success} onChange={event => setCloudName(event.currentTarget.value)} />
        {!parsedName.success ? <small className="vis-work-error">{m.nameInvalid}</small> : null}
      </label>
      <HistoryToggle checked={includeHistory} hint={m.includeHistoryHint} disabled={starting} onChange={setIncludeHistory} />
      <section aria-label={m.checklist} className="vis-work-form">
        {!preview && !previewError ? <p className="vis-work-muted" role="status">{m.checking}</p> : null}
        {previewError ? <><p className="vis-work-error" role="alert">{m.checkFailed(describeError(previewError, locale))}</p>
          <p><button type="button" onClick={() => setAttempt(value => value + 1)}>{m.retryStart}</button></p></> : null}
        {preview ? <>
          {blocked ? <div id={blockedId} role="alert" className="vis-work-error vis-package-blocked">
            <strong>{m.tooLargeTitle}</strong>
            <p>{manifestBlocked ? m.manifestBlocked(format.bytes(PROJECT_PACKAGE_LIMITS.maxManifestBytes)) : m.overLimit}</p>
            {preview.oversizedFiles.length ? <ul className="vis-package-list">{preview.oversizedFiles.map(file => <li key={file.sha256}>{m.oversizedFile(m[`kind_${file.kind}`], format.bytes(file.size), format.bytes(file.limit))}</li>)}</ul> : null}
          </div> : null}
          <section aria-label={m.moves}>
            <h3>{m.moves}</h3>
            <ul className="vis-package-list">
              <li>{m.movesNodes(n(preview.portable.nodes), n(preview.portable.frames))}</li>
              <li>{m.movesVersions(n(preview.portable.currentVersions), n(preview.portable.olderVersions))}</li>
              <li>{m.movesAssets(n(preview.portable.assets), n(preview.portable.assetVersions))}</li>
              <li>{m.movesEntities(n(preview.portable.entities))}</li>
              <li>{m.totalSize(format.bytes(preview.totalSize))}</li>
            </ul>
          </section>
          <section aria-label={m.stays}>
            <h3>{m.stays}</h3>
            <ul className="vis-package-list vis-work-muted">
              <li>{m.staysList(n(preview.staysLocal.sessions), n(preview.staysLocal.workItems), n(preview.staysLocal.generationJobs + preview.staysLocal.mediaTasks + preview.staysLocal.scriptBatches), n(preview.staysLocal.proposals))}</li>
              <li>{m.staysMore}</li>
            </ul>
          </section>
          {preview.fonts.length ? <section aria-label={m.fonts}>
            <h3>{m.fonts}</h3>
            <ul className="vis-package-list">{preview.fonts.map(font => <li key={font.assetId}>{font.label}{font.family && font.family !== font.label ? ` (${font.family})` : ''}{font.usedByTimelines ? <small className="vis-work-muted"> · {m.fontUsed}</small> : null}</li>)}</ul>
          </section> : null}
          <section aria-label={m.privacy}>
            <h3>{m.privacy}</h3>
            {preview.warnings.length ? <>
              <p className="vis-work-muted">{m.privacyHint}</p>
              <ul className="vis-package-list vis-package-warnings">{preview.warnings.map(warning => <li key={`${warning.source}:${warning.id}:${warning.kind}:${warning.excerpt}`}>
                <strong>{m[`warning_${warning.kind}`]}</strong> · {warning.label}{warning.history ? <small className="vis-work-muted"> ({m.historyOnly})</small> : null}<br /><code>{warning.excerpt}</code>
              </li>)}</ul>
              {preview.preview.warningsTruncated ? <ul className="vis-work-delete-warnings"><li>⚠ {m.privacyTruncated}</li></ul> : null}
            </> : preview.preview.warningsTruncated
              // The scan stopped early (for example on matches only in excluded history): an empty list proves nothing here.
              ? <ul className="vis-work-delete-warnings"><li>⚠ {m.privacyIncomplete}</li></ul>
              : <p className="vis-work-muted">{m.privacyNone}</p>}
          </section>
          {storageLow ? <ul className="vis-work-delete-warnings"><li>⚠ {m.teamStorageLow(format.bytes(preview.totalSize))}</li></ul> : null}
        </> : null}
      </section>
      {repeats && !action.error && !starting ? <p className="vis-work-muted">{m.pendingStart}</p> : null}
      <FailureView action={action} />
    </form> : <div className="vis-work-form vis-package-form">
      <section aria-label={m.progress} className="vis-work-form">
        <ProgressView action={action} download={false} />
        {!action.done && !action.ended ? <p className="vis-work-muted">{action.state === 'open' || action.error ? m.resumeHint : m.closeHint}</p> : null}
        {action.state === 'succeeded' ? <p>{m.succeeded}</p> : null}
        {action.state === 'cancelled' ? <p>{m.cancelled}</p> : null}
        {action.state === 'failed' ? <p>{m.failed}</p> : null}
        {action.state === 'expired' ? <p>{m.expired}</p> : null}
        <FailureView action={action} />
      </section>
      {action.state === 'succeeded' ? <section aria-label={m.trashTitle}>
        <h3>{m.trashTitle}</h3>
        {action.trashed ? <p role="status">{m.trashed}</p>
          : action.view?.canTrashSource ? confirmTrash ? <div role="group" aria-label={m.trashConfirmButton} className="vis-work-form">
            <p>{m.trashConfirm(name)}</p>
            <div className="vis-work-form-actions">
              <button type="button" autoFocus disabled={!!action.busy} onClick={() => setConfirmTrash(false)}>{m.keepLocal}</button>
              <button type="button" className="is-danger" disabled={!!action.busy} onClick={() => { void action.trashSource().then(ok => { if (ok) onSourceTrashed?.(spaceId) }) }}>{action.busy === 'trash' ? m.trashing : m.trashConfirmButton}</button>
            </div>
          </div> : <>
            <p className="vis-work-muted">{m.trashHint}</p>
            <p><button type="button" onClick={() => setConfirmTrash(true)}>{m.trashOffer}</button></p>
          </> : <>
            <p className="vis-work-muted" id={blockedId}>{m.trashBlocked}</p>
            <p><button type="button" disabled aria-describedby={blockedId}>{m.trashOffer}</button></p>
          </>}
      </section> : null}
    </div>}
  </WorkDialog>
}

export type CloudDownloadDialogProps = {
  rpc: TransferRpc
  projectId: string
  /** The cloud project's name. */
  name: string
  onClose(): void
  /** Opens the imported local project. */
  onOpenLocalSpace(spaceId: string): void
  storage?: TransferStorage
  pollMs?: number
}

/** Cloud → local: snapshot notice, progress with resume and cancel, then an idempotent import into a new local project. */
export function CloudDownloadDialog(props: CloudDownloadDialogProps) {
  return <DownloadDialog key={props.projectId} {...props} />
}

function DownloadDialog({ rpc, projectId, name, onClose, onOpenLocalSpace, storage: given, pollMs = 1000 }: CloudDownloadDialogProps) {
  const m = useMessages(transferMessages)
  const format = useFormat()
  const [storage] = useState(() => given ?? browserStorage())
  const action = useTransferAction(rpc, 'cloud.downloadStart', `vis.cloudTransfer.download:${projectId}`, storage, pollMs)
  const pending = action.saved && !action.saved.id ? action.saved.params : undefined
  const [includeHistory, setIncludeHistory] = useState(pending?.includeHistory ?? true)
  const repeats = action.repeats({ projectId, includeHistory })
  const starting = action.busy === 'start'
  const importing = action.importing
  const spaceId = action.importedSpaceId
  // An import may stream for a long time: closing keeps the remembered action (studiod finishes or keeps it), and reopening shows
  // the outcome. Only a start in flight holds the window, because its reply carries the id to follow.
  const close = () => {
    if (starting) return
    if (action.done || action.ended || spaceId) action.forget()
    onClose()
  }
  const result = action.view?.op.result
  const ready = action.state === 'ready' && !spaceId && !action.ended
  // A committed local import wins over the remote op's state: an interrupted acknowledgement can leave it cancelled or ready.
  const outcome = spaceId ? 'imported' : action.state
  const formId = useId()
  const footer = !action.id ? <>
    <button type="button" onClick={close} disabled={starting}>{m.cancel}</button>
    <button type="submit" form={formId} className="is-primary" disabled={!!action.busy}>{starting ? m.preparing : action.error && repeats ? m.retryStart : m.download}</button>
  </> : <>
    {!action.done && !action.ended && !ready && !spaceId && ['start', 'status', 'resume'].includes(action.error?.during ?? '') ? <button type="button" disabled={!!action.busy} onClick={() => { void action.resume() }}>{action.busy === 'resume' ? m.resuming : m.downloadResume}</button> : null}
    {!action.done && !action.ended && !spaceId ? <button type="button" disabled={(!!action.busy && !importing) || action.stopping} onClick={() => { void action.cancel() }}>{action.busy === 'cancel' || action.stopping ? m.cancelling : m.cancelDownload}</button> : null}
    {(action.done || action.ended) && !spaceId ? <button type="button" onClick={action.reset}>{m.newDownload}</button> : null}
    {ready ? <button type="button" className="is-primary" disabled={!!action.busy} onClick={() => { void action.importDownload() }}>{importing ? m.importing : m.importLocal}</button> : null}
    {spaceId ? <button type="button" className="is-primary" onClick={() => { action.forget(); onOpenLocalSpace(spaceId) }}>{m.openLocal}</button> : null}
    <button type="button" disabled={starting} onClick={close}>{m.close}</button>
  </>
  return <WorkDialog title={m.downloadTitle(name)} subtitle={m.downloadHint} onClose={close} closeDisabled={starting} hasUnsavedInput={!!action.busy} footer={footer}>
    {!action.id ? <form id={formId} className="vis-work-form vis-package-form" onSubmit={event => { event.preventDefault(); if (!action.busy) void action.start({ projectId, includeHistory }) }}>
      <section aria-label={m.snapshot}>
        <h3>{m.snapshot}</h3>
        <ul className="vis-package-list">
          <li>{m.snapshotIncludes}</li>
          <li><strong>{m.snapshotExcludes}</strong></li>
          <li>{m.snapshotSeparate}</li>
        </ul>
      </section>
      <HistoryToggle checked={includeHistory} hint={m.downloadHistoryHint} disabled={starting} onChange={setIncludeHistory} />
      {repeats && !action.error && !starting ? <p className="vis-work-muted">{m.downloadPendingStart}</p> : null}
      {starting ? <p className="vis-work-muted" role="status">{m.preparing}</p> : null}
      <FailureView action={action} download />
    </form> : <div className="vis-work-form vis-package-form">
      <section aria-label={m.downloadProgress} className="vis-work-form">
        {outcome === 'imported' ? <p role="status">{m.imported}</p> : ready && !importing ? <>
          <p role="status">{m.ready}</p>
          {result && 'totalSize' in result ? <p className="vis-work-muted">{m.readySize(format.bytes(result.totalSize), format.number(result.blobCount))}</p> : null}
        </> : <ProgressView action={action} download />}
        {!action.done && !action.ended && !ready && !spaceId ? <p className="vis-work-muted">{action.error ? m.downloadResumeHint : m.downloadCloseHint}</p> : null}
        {outcome === 'cancelled' ? <p>{m.downloadCancelled}</p> : null}
        {outcome === 'failed' ? <p>{m.downloadFailedState}</p> : null}
        {outcome === 'expired' ? <p>{m.downloadExpired}</p> : null}
        {spaceId ? null : <FailureView action={action} download />}
      </section>
    </div>}
  </WorkDialog>
}
