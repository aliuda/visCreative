import { MEMORY_RUN_LIMITS, type MemoryStateView, type MethodParams } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useState } from 'react'
import { SettingsDialog } from '../settings/Dialog'
import { refreshMemory } from './data'
import type { MemoryLibraryHost } from './host'
import { memoryMessages } from './messages'
import { Field } from './MemoryFields'
import { useMemorySessions, useSessionLabel } from './OrganizeDialog'

const whole = (text: string, min: number, max: number) => /^\d+$/.test(text.trim()) && Number(text) >= min && Number(text) <= max

/**
 * The memory session and the milestone trigger. The trigger is off until the author turns it on, runs with the
 * session's own agent and model (it never changes the session), and its allowance is enforced by how much is read
 * and the turn limit only, because no adapter reports token usage yet.
 */
export function MemorySettings({ host, state, onClose }: { host: MemoryLibraryHost; state: MemoryStateView | null; onClose(): void }) {
  const m = useMessages(memoryMessages)
  const format = useFormat()
  const { locale } = useLocale()
  const { sessions } = useMemorySessions(host)
  const label = useSessionLabel(host)
  const stored = state?.organizer?.autoOrganize ?? null
  const [sessionId, setSessionId] = useState(state?.organizer?.sessionId ?? '')
  const [enabled, setEnabled] = useState(!!stored)
  const [byDone, setByDone] = useState(stored ? stored.everyDone !== undefined : true)
  const [everyDone, setEveryDone] = useState(String(stored?.everyDone ?? 3))
  const [byAccepted, setByAccepted] = useState(stored?.everyAccepted !== undefined)
  const [everyAccepted, setEveryAccepted] = useState(String(stored?.everyAccepted ?? 20))
  const [maxItems, setMaxItems] = useState(String(stored?.budget.maxItems ?? MEMORY_RUN_LIMITS.maxItems))
  const [maxChars, setMaxChars] = useState(String(stored?.budget.maxChars ?? MEMORY_RUN_LIMITS.maxChars))
  const [autoMerge, setAutoMerge] = useState(stored?.autoMergeProductionNotes ?? false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    // The stored session may no longer be eligible; the picker then starts empty rather than on a session that would be refused
    if (sessions && sessionId && !sessions.some(session => session.sessionId === sessionId)) setSessionId('')
  }, [sessions])
  const session = sessions?.find(item => item.sessionId === sessionId)
  const agent = session?.agentKind ? host.agentLabel?.(session.agentKind) ?? session.agentKind : ''
  // The trigger records the agent and model it runs with; a session on its agent's default model has no model to record
  const problems = enabled ? [
    !session ? m.autoNeedsSession : session.model ? '' : m.autoNeedsModel,
    !byDone && !byAccepted ? m.milestoneRequired : '',
    byDone && !whole(everyDone, 1, 100) ? m.invalidNumber(m.everyDone, format.number(1), format.number(100)) : '',
    byAccepted && !whole(everyAccepted, 1, 500) ? m.invalidNumber(m.everyAccepted, format.number(1), format.number(500)) : '',
    !whole(maxItems, 1, MEMORY_RUN_LIMITS.maxItems) ? m.invalidNumber(m.maxItems, format.number(1), format.number(MEMORY_RUN_LIMITS.maxItems)) : '',
    !whole(maxChars, 1, MEMORY_RUN_LIMITS.maxChars) ? m.invalidNumber(m.maxChars, format.number(1), format.number(MEMORY_RUN_LIMITS.maxChars)) : '',
  ].filter(Boolean) : []
  const save = async () => {
    setBusy(true); setError(null); setSaved(false)
    try {
      const chosen = sessionId || null
      if (chosen !== (state?.organizer?.sessionId ?? null)) await host.call('memory.setSession', { requestId: crypto.randomUUID(), sessionId: chosen })
      const autoOrganize: MethodParams<'memory.setAutoOrganize'>['autoOrganize'] = enabled && session?.agentKind && session.model ? {
        agentKind: session.agentKind, model: session.model,
        ...(byDone ? { everyDone: Number(everyDone) } : {}), ...(byAccepted ? { everyAccepted: Number(everyAccepted) } : {}),
        budget: { maxItems: Number(maxItems), maxChars: Number(maxChars) }, autoMergeProductionNotes: autoMerge,
      } : null
      if (autoOrganize || stored) await host.call('memory.setAutoOrganize', { requestId: crypto.randomUUID(), autoOrganize })
      setSaved(true)
    } catch (cause) { setError(cause) } finally { setBusy(false); void refreshMemory(host) }
  }
  const minutes = format.number(Math.round(MEMORY_RUN_LIMITS.turnMs / 60_000))
  return <SettingsDialog title={m.memorySettings} onClose={() => { if (!busy) onClose() }} footer={<>
    <button type="button" disabled={busy} onClick={onClose}>{m.close}</button>
    <button type="button" className="is-primary" disabled={busy || problems.length > 0} aria-busy={busy} onClick={() => void save()}>{m.save}</button>
  </>}>
    <div className="memory-editor memory-fields memory-settings">
      <section>
        {sessions === null ? <p role="status">{m.loading}</p> : <Field label={m.organizerSession}>{id => <select id={id} value={sessionId} disabled={busy} onChange={event => { setSessionId(event.target.value); setSaved(false) }}>
          <option value="">{m.noSessionChosen}</option>
          {sessions.map(item => <option key={item.sessionId} value={item.sessionId}>{label(item)}</option>)}
        </select>}</Field>}
        <p className="memory-hint">{sessions?.length === 0 ? m.noMemorySessions : m.organizerSessionHint}</p>
      </section>
      <section className="memory-settings-auto">
        <label className="memory-check"><input type="checkbox" role="switch" checked={enabled} disabled={busy} onChange={event => { setEnabled(event.target.checked); setSaved(false) }} />{m.autoTitle}</label>
        <p className="memory-hint">{m.autoHint}</p>
        {enabled ? <div className="memory-settings-sub">
          {session?.agentKind && session.model ? <p className="memory-hint" role="status">{m.autoUses(agent, session.model)}</p> : null}
          <div className="memory-settings-row">
            <label className="memory-check"><input type="checkbox" checked={byDone} disabled={busy} onChange={event => setByDone(event.target.checked)} />{m.everyDone}</label>
            <input type="number" inputMode="numeric" min={1} max={100} aria-label={m.everyDone} value={everyDone} disabled={busy || !byDone} onChange={event => setEveryDone(event.target.value)} />
          </div>
          <div className="memory-settings-row">
            <label className="memory-check"><input type="checkbox" checked={byAccepted} disabled={busy} onChange={event => setByAccepted(event.target.checked)} />{m.everyAccepted}</label>
            <input type="number" inputMode="numeric" min={1} max={500} aria-label={m.everyAccepted} value={everyAccepted} disabled={busy || !byAccepted} onChange={event => setEveryAccepted(event.target.value)} />
          </div>
          <Field label={m.maxItems}>{id => <input id={id} type="number" inputMode="numeric" min={1} max={MEMORY_RUN_LIMITS.maxItems} value={maxItems} disabled={busy} onChange={event => setMaxItems(event.target.value)} />}</Field>
          <Field label={m.maxChars}>{id => <input id={id} type="number" inputMode="numeric" min={1} max={MEMORY_RUN_LIMITS.maxChars} value={maxChars} disabled={busy} onChange={event => setMaxChars(event.target.value)} />}</Field>
          <p className="memory-notice is-cap">{m.capNotice(minutes)}</p>
          <label className="memory-check"><input type="checkbox" checked={autoMerge} disabled={busy} onChange={event => setAutoMerge(event.target.checked)} />{m.autoMerge}</label>
          <p className="memory-hint">{m.autoMergeHint}</p>
        </div> : null}
      </section>
      {problems.length ? <ul className="memory-problems" role="status">{problems.map(problem => <li key={problem}>{problem}</li>)}</ul> : null}
      {saved ? <p role="status" className="memory-hint">{m.settingsSaved}</p> : null}
      {error ? <p role="alert">{describeError(error, locale)}</p> : null}
    </div>
  </SettingsDialog>
}
