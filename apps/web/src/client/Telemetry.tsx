import { TELEMETRY_NOTICE_VERSION, type Locale, type MethodResult, type TelemetryConsent } from '@vis/protocol'
import { describeError, Switch, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { telemetryMessages } from './messages'
import type { RpcClient } from './rpc'
import './telemetry.css'

type Rpc = Pick<RpcClient, 'call'>
type Status = MethodResult<'telemetry.status'>
/** RFC 0063: the author's choice, for the first-run question and the Settings switch. Absent when this app can never collect. */
export type TelemetryChoice = { consent: TelemetryConsent; ask: boolean; choose(choice: boolean): Promise<void>; later(): void }

/**
 * Keeps the consent of the connected daemon. `loaded` takes what preferences.get returned; `locale` is sent back unchanged.
 * `failed` says that it could not be read: what is known stays, and nothing will be asked.
 * `resolved` says that it is known whether the question will be asked, also where it never is, so that nothing else speaks to
 * the author before it (RFC 0064).
 */
export function useTelemetryChoice(rpc: Rpc, locale: Locale | null): { telemetry: TelemetryChoice | undefined; resolved: boolean; loaded(consent: TelemetryConsent | undefined): void; failed(): void } {
  const [consent, setConsent] = useState<TelemetryConsent>()
  const [ask, setAsk] = useState(false)
  const [resolved, setResolved] = useState(false)
  const loaded = useCallback((next: TelemetryConsent | undefined) => {
    setConsent(next)
    setAsk(false)
    // Asked only where a yes would work: not after DO_NOT_TRACK, nor beside a launcher that did not declare itself
    const open = next?.choice === null
    setResolved(!open)
    if (open) void rpc.call<Status>('telemetry.status').then(status => setAsk(status.available && status.state === 'off'), () => {}).finally(() => setResolved(true))
  }, [rpc])
  const choose = useCallback(async (choice: boolean) => {
    const result = await rpc.call<MethodResult<'preferences.set'>>('preferences.set', { locale, telemetry: { choice, noticeVersion: TELEMETRY_NOTICE_VERSION } })
    setConsent(result.telemetry)
    setAsk(false)
  }, [rpc, locale])

  const on = consent?.choice === true
  useEffect(() => {
    if (!on) return
    let sent = ''
    // An active day is something the author did here; a window left open is not one
    const act = () => {
      const day = new Date().toISOString().slice(0, 10)
      if (sent === day) return
      sent = day
      rpc.call('telemetry.record', { event: 'day_active' }).catch(() => { sent = '' })
    }
    const options = { capture: true, passive: true }
    window.addEventListener('pointerdown', act, options)
    window.addEventListener('keydown', act, options)
    return () => {
      window.removeEventListener('pointerdown', act, options)
      window.removeEventListener('keydown', act, options)
    }
  }, [on, rpc])
  const later = useCallback(() => setAsk(false), [])
  const failed = useCallback(() => setResolved(true), [])
  return { telemetry: consent && { consent, ask, choose, later }, resolved, loaded, failed }
}

/**
 * The one question, at the first start. Closing it without an answer is allowed: nothing is collected, and the next start
 * asks again. The dialog itself takes the focus, so that no key press chooses by accident.
 */
export function TelemetryPrompt({ choose, onLater }: { choose(choice: boolean): Promise<void>; onLater(): void }) {
  const m = useMessages(telemetryMessages)
  const { locale } = useLocale()
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    element.focus()
    return () => {
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  const answer = (choice: boolean) => {
    setBusy(true)
    setError(null)
    choose(choice).catch(setError).finally(() => setBusy(false))
  }
  return <dialog ref={dialog} className="vis-dialog telemetry-prompt" tabIndex={-1} aria-labelledby={id} onCancel={event => { event.preventDefault(); if (!busy) onLater() }} onKeyDown={event => event.stopPropagation()}>
    <header className="vis-dialog-header"><h2 id={id}>{m.question}</h2></header>
    <div className="vis-dialog-body">
      <p>{m.what}</p>
      <p className="telemetry-never">{m.never}</p>
      <p>{m.deletion}</p>
      <p>{m.later}</p>
      {error ? <p className="telemetry-error" role="alert">{describeError(error, locale)}</p> : null}
    </div>
    {/* Equal on purpose: neither answer is the recommended one, so there is no primary button */}
    <footer className="vis-dialog-footer telemetry-prompt-actions">
      <button type="button" disabled={busy} onClick={() => answer(false)}>{m.decline}</button>
      <button type="button" disabled={busy} onClick={() => answer(true)}>{m.accept}</button>
    </footer>
  </dialog>
}

type Copy = { toggle: string; what: string; never: string; deletion: string; viewEvents(count: string): string; hideEvents: string; eventsHint: string; noEvents: string; eventsLabel: string }

/**
 * The switch, what it covers and what is waiting, shared by Settings and the hosted canvas. `blocked` says why nothing is
 * collected although the switch may be on; the switch itself already says on or off.
 */
export function TelemetryControls({ copy: m, on, blocked, collecting, choose, load }: {
  copy: Copy; on: boolean; blocked?: string | undefined; collecting: boolean
  choose(choice: boolean): Promise<void>
  load(): Promise<{ queued: number; rows: readonly object[] }>
}) {
  const { locale } = useLocale()
  const format = useFormat()
  const id = useId()
  const [waiting, setWaiting] = useState<{ queued: number; rows: readonly object[] }>()
  const [open, setOpen] = useState(false)
  // What the person just set, shown until it is stored
  const [pending, setPending] = useState<boolean>()
  const [error, setError] = useState<unknown>(null)
  const refresh = useCallback(() => load().then(setWaiting, setError), [load])
  useEffect(() => { if (collecting) void refresh() }, [refresh, collecting])
  const change = (next: boolean) => {
    if (pending !== undefined) return
    setPending(next)
    setError(null)
    choose(next).catch(setError).finally(() => setPending(undefined))
  }
  return <div className="telemetry-settings">
    <label className="telemetry-switch"><Switch checked={pending ?? on} aria-busy={pending !== undefined} aria-describedby={`${id}-what ${id}-never ${id}-deletion`} onChange={event => change(event.currentTarget.checked)} />{m.toggle}</label>
    <p id={`${id}-what`}>{m.what}</p>
    <p id={`${id}-never`} className="telemetry-never">{m.never}</p>
    <p id={`${id}-deletion`}>{m.deletion}</p>
    {blocked ? <p className="telemetry-blocked" role="status">{blocked}</p> : null}
    {error ? <p className="telemetry-error" role="alert">{describeError(error, locale)}</p> : null}
    {collecting && waiting ? <>
      <button type="button" aria-expanded={open} aria-controls={`${id}-events`} onClick={() => { if (!open) void refresh(); setOpen(!open) }}>{open ? m.hideEvents : m.viewEvents(format.number(waiting.queued))}</button>
      <div id={`${id}-events`} hidden={!open}>
        <p>{waiting.rows.length ? m.eventsHint : m.noEvents}</p>
        {waiting.rows.length ? <pre className="telemetry-events" tabIndex={0} aria-label={m.eventsLabel}>{waiting.rows.map(row => JSON.stringify(row, null, 2)).join('\n')}</pre> : null}
      </div>
    </> : null}
  </div>
}

export function TelemetrySettings({ rpc, telemetry }: { rpc: Rpc; telemetry: TelemetryChoice }) {
  const m = useMessages(telemetryMessages)
  const id = useId()
  const [state, setState] = useState<Status['state']>()
  const { choice } = telemetry.consent
  const load = useCallback(async () => {
    const status = await rpc.call<Status>('telemetry.status')
    setState(status.state)
    return status
  }, [rpc])
  useEffect(() => { void load().catch(() => {}) }, [load, choice])
  return <section aria-labelledby={id}>
    <h2 id={id}>{m.title}</h2>
    <TelemetryControls copy={m} on={choice === true} collecting={state === 'on'} choose={telemetry.choose} load={load}
      blocked={state && state !== 'on' && state !== 'off' ? m[`state_${state}`] : undefined} />
  </section>
}
