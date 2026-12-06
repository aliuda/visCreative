import { isMemoryForgotten, type MemoryEntryView, type MemoryRunView, type MethodResult } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { ChevronIcon } from './icons'
import { memoryMessages } from './messages'
import { memoryRunStatus } from './model'

type Reverted = Exclude<MethodResult<'memory.runRevert'>, { forgotten: true }>
type Report = { run: MemoryRunView; withdrawn: string[]; reverted: string[]; skipped: Reverted['skipped'] }

/**
 * Recent Organize memory runs. Reverting withdraws what is still waiting and undoes accepted changes group by group;
 * groups that changed since, were forgotten or that later changes rely on stay, and the report names each one.
 */
export function RunHistory({ host, runs, entries, more = false, onLoadOlder }: {
  host: MemoryLibraryHost; runs: readonly MemoryRunView[]; entries: ReadonlyMap<string, MemoryEntryView>; more?: boolean; onLoadOlder?(): Promise<void>
}) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const [confirm, setConfirm] = useState<MemoryRunView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [report, setReport] = useState<Report | null>(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  if (!runs.length) return null
  const revert = async (run: MemoryRunView) => {
    setBusy(true); setError(null)
    try {
      const result = await host.call('memory.runRevert', { requestId: crypto.randomUUID(), runId: run.runId })
      // A replayed receipt that forget rewrote carries no details; the run list below still shows the outcome
      setReport(isMemoryForgotten(result) ? { run, withdrawn: [], reverted: [], skipped: [] } : { run: result.run, withdrawn: result.withdrawn, reverted: result.reverted, skipped: result.skipped })
      setConfirm(null)
    } catch (cause) { setError(cause) } finally { setBusy(false); void refreshMemory(host) }
  }
  // A change group is named after the proposal it came from, by title; never by an internal id
  const titleOf = (run: MemoryRunView, proposalId: string) => {
    const proposal = run.proposals.find(item => item.proposalId === proposalId)
    const target = proposal?.targetEntryId ? entries.get(proposal.targetEntryId) : undefined
    return proposal?.entry?.title ?? target?.title ?? (proposal ? m[`action_${proposal.action}`] : m.unknownEntry)
  }
  return <details className="memory-section memory-runs">
    <summary><h3>{m.runHistory} <span className="memory-count">{format.number(runs.length)}</span></h3><ChevronIcon /></summary>
    <ul className="memory-run-list">
      {runs.map(run => {
        const status = memoryRunStatus(run)
        const accepted = run.proposals.filter(proposal => proposal.status === 'accepted').length
        const date = format.dateTime(run.startedAt)
        return <li key={run.runId} aria-label={m.runLabel(date)}>
          <header>
            <time dateTime={new Date(run.startedAt).toISOString()}>{date}</time>
            <span className={`memory-run-status is-${status}`}>{m[`runStatus_${status}`]}</span>
            <span>{m[`trigger_${run.trigger}`]}</span>
            <span>{m[`scope_${run.scope.kind}`]}</span>
          </header>
          <p className="memory-hint">{m.runCounts(format.number(run.proposals.length), format.number(accepted))}</p>
          {status !== 'reverted' ? <button type="button" disabled={busy} onClick={() => { setError(null); setReport(null); setConfirm(run) }}>{m.revertRun}</button> : null}
        </li>
      })}
    </ul>
    {more && onLoadOlder ? <button type="button" className="memory-quiet" disabled={loadingOlder} aria-busy={loadingOlder}
      onClick={() => { setLoadingOlder(true); void onLoadOlder().finally(() => setLoadingOlder(false)) }}>{m.loadOlderRuns}</button> : null}
    {report ? <div className="memory-notice is-report" role="status" aria-label={m.revertReportTitle}>
      <p>{m.revertReport(format.number(report.withdrawn.length), format.number(report.reverted.length), format.number(report.skipped.length))}</p>
      {report.skipped.length ? <ul>{report.skipped.map(item => <li key={item.groupId}>{m.skippedItem(titleOf(report.run, item.groupId), m[`skipped_${item.reason}`])}</li>)}</ul> : null}
      <button type="button" className="memory-quiet" onClick={() => setReport(null)}>{m.dismiss}</button>
    </div> : null}
    {error && !confirm ? <p role="alert">{describeError(error, locale)}</p> : null}
    {confirm ? <SettingsDialog title={m.revertConfirmTitle} onClose={() => { if (!busy) setConfirm(null) }} footer={<>
      <button type="button" disabled={busy} onClick={() => setConfirm(null)}>{m.cancel}</button>
      <button type="button" className="is-primary" disabled={busy} aria-busy={busy} onClick={() => void revert(confirm)}>{m.revertRun}</button>
    </>}>
      <div className="memory-editor">
        <p>{m.revertConfirmBody}</p>
        {error ? <p role="alert">{describeError(error, locale)}</p> : null}
      </div>
    </SettingsDialog> : null}
  </details>
}
