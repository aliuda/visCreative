import { HAND_OVER_LIMIT_MAX, HandOverLimits, type HandOverPlan } from '@vis/protocol'
import { CloseIcon, describeError, IconButton, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { type FormEvent, type RefObject, useEffect, useRef, useState } from 'react'
import type { HandOverHost } from './hand-over-host'
import { handOverMessages } from './hand-over-messages'
import { useModal } from './WorkspaceDialog'

const KINDS = ['image', 'video', 'audio'] as const
const REMEMBERED = 'vis.handOver.limits'
/** The first time only: about five shots, with a second try at each picture and room for music and a voice. */
const FIRST: HandOverLimits = { image: 10, video: 5, audio: 3 }

/** The author's last numbers, or small ones that today's daily limit still allows. */
export function startingLimits(plan: HandOverPlan): HandOverLimits {
  try {
    const last = HandOverLimits.safeParse(JSON.parse(localStorage.getItem(REMEMBERED) ?? 'null'))
    if (last.success) return last.data
  } catch { /* Unreadable storage counts as a first time */ }
  return Object.fromEntries(KINDS.map(kind => [kind, Math.min(FIRST[kind], plan.remainingToday[kind] ?? Infinity)])) as HandOverLimits
}

/** taskInput: where the author goes next, once it has started */
type Props = { sessionId: string; host: HandOverHost; onClose(): void; taskInput?: RefObject<HTMLElement | null> | undefined }

/** Opens once the check is back, so the author never sees a dialog change its mind. */
export function HandOverDialog(p: Props) {
  const [checked, setChecked] = useState<{ plan: HandOverPlan } | { error: unknown } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    void p.host.plan(p.sessionId).then(plan => { if (live) setChecked({ plan }) }, error => { if (live) setChecked({ error }) })
    return () => { live = false }
    // The host is rebuilt on every render of the app; only another session or a retry asks again
  }, [p.sessionId, attempt])
  if (!checked) return null
  if ('error' in checked) return <Unavailable onClose={p.onClose} error={checked.error} onRetry={() => { setChecked(null); setAttempt(value => value + 1) }} />
  if (checked.plan.blocked) return <Unavailable onClose={p.onClose} error={{ message: '', data: { reason: `handover.${checked.plan.blocked}` } }} />
  return <HandOverForm {...p} plan={checked.plan} onReread={async () => setChecked({ plan: await p.host.plan(p.sessionId) })} />
}

function Unavailable({ error, onClose, onRetry }: { error: unknown; onClose(): void; onRetry?(): void }) {
  const m = useMessages(handOverMessages)
  const { locale } = useLocale()
  const modal = useModal(onClose)
  return <dialog ref={modal.ref} aria-label={m.title} className="vis-dialog vis-hand-over-dialog" onClick={modal.onClick} onCancel={modal.onCancel} onKeyDown={event => event.stopPropagation()}>
    <header className="vis-dialog-header"><h2>{m.title}</h2><IconButton label={m.close} onClick={onClose}><CloseIcon /></IconButton></header>
    <div className="vis-dialog-body"><p role="status">{onRetry ? `${m.planFailed}: ` : ''}{describeError(error, locale)}</p></div>
    <footer className="vis-dialog-footer">
      {onRetry ? <button type="button" onClick={onRetry}>{m.retry}</button> : null}
      <button type="button" data-initial-focus onClick={onClose}>{m.close}</button>
    </footer>
  </dialog>
}

// Retrying keeps the request ID. Changing limits or reopening the dialog starts a new intent.
export function useHandOverSubmission(onClose: () => void, focus?: RefObject<HTMLElement | null>, dirty = false) {
  const { locale } = useLocale()
  const [{ busy = false, error }, setState] = useState<{ error?: unknown; busy?: boolean }>({})
  const requestId = useRef<string | null>(null)
  const modal = useModal(() => { if (!busy) onClose() }, dirty)
  const reset = () => { requestId.current = null; setState({}) }
  const submit = async (send: (requestId: string) => Promise<unknown>) => {
    if (busy) return
    setState({ busy: true })
    try {
      await send(requestId.current ??= `web-${crypto.randomUUID()}`)
      modal.returnFocus.current = focus?.current ?? null
      onClose()
    } catch (error) { setState({ error }) }
  }
  return { modal, busy, error: error ? describeError(error, locale) : null, reset, submit }
}

function HandOverForm({ sessionId, host, plan, onReread, onClose, taskInput }: Props & { plan: HandOverPlan; onReread(): Promise<void> }) {
  const m = useMessages(handOverMessages)
  const format = useFormat()
  const [values, setValues] = useState(() => {
    const limits = plan.generation ? startingLimits(plan) : { image: 0, video: 0, audio: 0 }
    return { image: String(limits.image), video: String(limits.video), audio: String(limits.audio) }
  })
  const [dirty, setDirty] = useState(false)
  /** Start was refused because the plan no longer held. The one shown now is new, and the numbers are still the author's. */
  const [changed, setChanged] = useState(false)
  const { busy, error, modal, submit, reset } = useHandOverSubmission(onClose, taskInput, dirty)
  const parsed = HandOverLimits.safeParse(Object.fromEntries(KINDS.map(kind => [kind, /^\d+$/.test(values[kind]) ? Number(values[kind]) : NaN])))

  const start = (event: FormEvent) => {
    event.preventDefault()
    if (parsed.success) void submit(async id => {
      setChanged(false)
      try { await host.start(sessionId, parsed.data, plan.working, id) } catch (error) {
        if ((error as { data?: { reason?: unknown } }).data?.reason === 'handover.changed') { await onReread(); setChanged(true); reset() }
        throw error
      }
      if (plan.generation) try { localStorage.setItem(REMEMBERED, JSON.stringify(parsed.data)) } catch { /* Start small again next time */ }
    })
  }

  return <dialog ref={modal.ref} aria-label={m.title} className="vis-dialog vis-hand-over-dialog" onClick={modal.onClick} onCancel={modal.onCancel} onKeyDown={event => event.stopPropagation()}>
    <form onSubmit={start}>
      <header className="vis-dialog-header"><h2>{m.title}</h2><IconButton label={m.close} disabled={busy} onClick={onClose}><CloseIcon /></IconButton></header>
      <div className="vis-dialog-body">
        {plan.working ? <p>{m.takesOver}</p> : null}
        <ul className="vis-hand-over-warning">
          <li><strong>{m.reachLead}</strong>{m.reach}</li>
          <li><strong>{m.irreversibleLead}</strong>{m.irreversible}</li>
        </ul>
        {plan.generation ? <fieldset className="vis-hand-over-limits" disabled={busy}>
          <legend>{m.limitsTitle}</legend>
          <div>{KINDS.map(kind => {
            const left = plan.remainingToday[kind]
            return <label key={kind}>
              <span>{m[kind]}</span>
              <input type="number" min={0} max={HAND_OVER_LIMIT_MAX} step={1} inputMode="numeric" aria-label={m[kind]} value={values[kind]} onFocus={event => event.target.select()}
                onChange={event => { const next = event.target.value; setValues(current => ({ ...current, [kind]: next })); setDirty(true); reset() }} />
              <small className={left !== null && Number(values[kind]) > left ? 'is-over' : undefined}>{left === null ? m.noDailyLimit : m.remainingToday(format.number(left))}</small>
            </label>
          })}</div>
          {parsed.success ? null : <p role="alert" className="vis-dialog-error">{m.limitInvalid}</p>}
          <p className="vis-hand-over-guard">{m.guard}</p>
        </fieldset> : null}
        <details className="vis-hand-over-fold vis-hand-over-more">
          <summary>{m.learnMore}<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></summary>
          <ul>{plan.working ? <><li>{m.moreWaitingDelete}</li>{plan.generation ? <li>{m.moreWaitingBatch}</li> : null}</> : null}{plan.generation ? <><li>{m.moreProtected}</li><li>{m.moreCount}</li></> : <li>{m.moreProtected}</li>}<li>{m.moreRuns}</li></ul>
        </details>
        {error ? <p role="alert" className="vis-dialog-error">{changed ? plan.working ? m.changedToWorking : m.changedToIdle : error}</p> : null}
      </div>
      <footer className="vis-dialog-footer">
        <button type="button" data-initial-focus disabled={busy} onClick={onClose}>{m.cancel}</button>
        <button type="submit" className="is-primary" disabled={busy || !parsed.success}>{busy ? m.starting : m.start}</button>
      </footer>
    </form>
  </dialog>
}
