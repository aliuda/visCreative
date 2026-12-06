import { MEMORY_RUN_LIMITS, type MemoryRunScope, type MemoryStateView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import type { LibrarySession } from '../host'
import { SettingsDialog } from '../settings/Dialog'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { memoryMessages } from './messages'
import { Field } from './MemoryFields'
import { memoryErrorReason } from './model'

type ScopeKind = MemoryRunScope['kind']
const SCOPES: readonly ScopeKind[] = ['since_last_run', 'project', 'work_item']

/** The session choices for Organize memory: the same eligibility as library runs, with each session's agent and model. */
export function useMemorySessions(host: MemoryLibraryHost) {
  const [sessions, setSessions] = useState<LibrarySession[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let active = true
    if (!host.sessions) { setSessions([]); return }
    void host.sessions().then(list => { if (active) setSessions(list) }, cause => { if (active) { setSessions([]); setError(cause) } })
    return () => { active = false }
  }, [host])
  return { sessions, error }
}

/** One session as a choice: its title, agent and model, so the author knows what will read their project. */
export function useSessionLabel(host: MemoryLibraryHost) {
  const m = useMessages(memoryMessages)
  return (session: LibrarySession) => m.sessionChoice(session.title, session.agentKind ? host.agentLabel?.(session.agentKind) ?? session.agentKind : m.actor_agent, session.model ?? m.defaultModel)
}

/**
 * Start an Organize memory run: choose the session and what it reads, then the run starts in exactly that session and
 * its task message is sent. A send that fails reverts the run at once; the dialog says it was reverted only once the
 * server confirmed it, and otherwise says the run is still open and offers to retry the revert.
 */
export function OrganizeDialog({ host, state, onStarted, onClose }: { host: MemoryLibraryHost; state: MemoryStateView | null; onStarted(notice: string): void; onClose(): void }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const { sessions, error: listError } = useMemorySessions(host)
  const label = useSessionLabel(host)
  const workItems = host.memoryWorkItems?.() ?? []
  const current = state?.organizer?.sessionId ?? null
  const [sessionId, setSessionId] = useState('')
  const [scope, setScope] = useState<ScopeKind>('since_last_run')
  const [workItemId, setWorkItemId] = useState(workItems[0]?.workItemId ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  // sendFailed: the task did not go out and the run was reverted. stranded: the revert failed too, so the run is open
  const [sendFailed, setSendFailed] = useState(false)
  const [stranded, setStranded] = useState<string | null>(null)
  useEffect(() => {
    if (sessions && !sessionId) setSessionId(sessions.find(session => session.sessionId === current)?.sessionId ?? sessions[0]?.sessionId ?? '')
  }, [sessions])
  const active = !!state?.organizer?.activeRunId
  const ready = !!sessionId && (scope !== 'work_item' || !!workItemId) && !active && !stranded && !!host.sendMemoryTask
  /** Revert a run whose task never went out; a run another window already reverted counts as reverted. */
  const revertUnsent = async (runId: string) => {
    try {
      await host.call('memory.runRevert', { requestId: crypto.randomUUID(), runId })
    } catch (cause) {
      if (memoryErrorReason(cause) !== 'memory.run_reverted') { setStranded(runId); setSendFailed(false); return }
    }
    setStranded(null)
    setSendFailed(true)
  }
  const start = async () => {
    setBusy(true); setError(null); setSendFailed(false); setStranded(null)
    try {
      if (sessionId !== current) await host.call('memory.setSession', { requestId: crypto.randomUUID(), sessionId })
      const runScope: MemoryRunScope = scope === 'work_item' ? { kind: 'work_item', workItemId } : { kind: scope }
      // The chosen session travels with the request: if another window changed it meanwhile, the start is refused
      const run = await host.call('memory.runStart', { requestId: crypto.randomUUID(), sessionId, scope: runScope, budget: { maxItems: MEMORY_RUN_LIMITS.maxItems, maxChars: MEMORY_RUN_LIMITS.maxChars } })
      try {
        await host.sendMemoryTask!({ runId: run.runId, sessionId: run.sessionId, scope: run.scope })
      } catch (cause) {
        setError(cause)
        await revertUnsent(run.runId)
        return
      }
      onStarted(m.started)
      onClose()
    } catch (cause) { setError(cause) } finally { setBusy(false); void refreshMemory(host) }
  }
  const retryRevert = async () => {
    if (!stranded) return
    setBusy(true)
    try { await revertUnsent(stranded) } finally { setBusy(false); void refreshMemory(host) }
  }
  const minutes = format.number(Math.round(MEMORY_RUN_LIMITS.turnMs / 60_000))
  return <SettingsDialog title={m.organize} onClose={() => { if (!busy) onClose() }} footer={<>
    <button type="button" disabled={busy} onClick={onClose}>{m.cancel}</button>
    <button type="button" className="is-primary" disabled={busy || !ready} aria-busy={busy} onClick={() => void start()}>{m.organizeStart}</button>
  </>}>
    <div className="memory-editor memory-fields">
      <p className="memory-hint">{m.organizeHint}</p>
      {active && !stranded ? <p className="memory-warning" role="status">{m.runStillOpen}</p> : null}
      {sessions === null ? <p role="status">{m.loading}</p> : sessions.length ? <Field label={m.organizeSession}>{id => <select id={id} value={sessionId} disabled={busy} onChange={event => setSessionId(event.target.value)}>
        {sessions.map(session => <option key={session.sessionId} value={session.sessionId}>{label(session)}</option>)}
      </select>}</Field> : <p className="memory-warning">{m.noMemorySessions}</p>}
      <fieldset className="memory-options-editor">
        <legend>{m.organizeScope}</legend>
        {SCOPES.map(value => <label key={value} className="memory-check"><input type="radio" name="memory-organize-scope" value={value} checked={scope === value} disabled={busy} onChange={() => setScope(value)} />{m[`scope_${value}`]}</label>)}
      </fieldset>
      {scope === 'work_item' ? workItems.length ? <Field label={m.workItem}>{id => <select id={id} value={workItemId} disabled={busy} onChange={event => setWorkItemId(event.target.value)}>
        {workItems.map(item => <option key={item.workItemId} value={item.workItemId}>{item.title}</option>)}
      </select>}</Field> : <p className="memory-warning">{m.noWorkItems}</p> : null}
      <p className="memory-hint">{m.organizeBudget(format.number(MEMORY_RUN_LIMITS.maxItems), format.number(MEMORY_RUN_LIMITS.maxChars), minutes)}</p>
      {sendFailed ? <p role="alert">{m.sendFailed(describeError(error, locale))}</p>
        : stranded ? <div role="alert" className="memory-notice"><p>{m.sendFailedOpen(describeError(error, locale))}</p>
          <button type="button" disabled={busy} onClick={() => void retryRevert()}>{m.retryRevert}</button></div>
        : error ? <p role="alert">{describeError(error, locale)}</p> : listError ? <p role="alert">{describeError(listError, locale)}</p> : null}
    </div>
  </SettingsDialog>
}
