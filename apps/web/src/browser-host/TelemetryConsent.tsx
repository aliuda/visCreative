import { CloseIcon, describeError, IconButton, useLocale, useMessages } from '@vis/ui-kit'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { TelemetryControls } from '../client/Telemetry'
import type { HostedTelemetry } from './telemetry'
import { hostedTelemetryMessages } from './telemetry-messages'
import './telemetry-consent.css'

/**
 * RFC 0063 Phase 1b: the question, as a bar above the canvas. It takes its own space, so it covers no work, takes no focus and
 * can wait; without an answer nothing is collected or stored.
 */
export function TelemetryConsentBar({ telemetry }: { telemetry: HostedTelemetry }) {
  const m = useMessages(hostedTelemetryMessages)
  const { locale } = useLocale()
  const id = useId()
  const { ask } = useSyncExternalStore(telemetry.subscribe, telemetry.getView)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  if (!ask) return null
  const answer = (choice: boolean) => {
    setBusy(true)
    setError(null)
    telemetry.choose(choice).catch(setError).finally(() => setBusy(false))
  }
  return <section className="telemetry-bar" aria-labelledby={id}>
    <div className="telemetry-bar-text">
      <h2 id={id}>{m.question}</h2>
      <p>{m.what} <span className="telemetry-never">{m.never}</span></p>
      <p>{m.deletion}</p>
      <p>{m.later}</p>
      {error ? <p className="telemetry-error" role="alert">{describeError(error, locale)}</p> : null}
    </div>
    {/* Equal on purpose: neither answer is the recommended one */}
    <div className="telemetry-bar-actions">
      <button type="button" disabled={busy} onClick={() => answer(false)}>{m.decline}</button>
      <button type="button" disabled={busy} onClick={() => answer(true)}>{m.accept}</button>
    </div>
  </section>
}

/** The way back: a small button in the free corner of the canvas, and what it opens. */
export function TelemetryButton({ telemetry }: { telemetry: HostedTelemetry }) {
  const m = useMessages(hostedTelemetryMessages)
  const { available } = useSyncExternalStore(telemetry.subscribe, telemetry.getView)
  const [open, setOpen] = useState(false)
  if (!available) return null
  return <>
    <button type="button" className="telemetry-button" aria-label={m.title} title={m.title} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.5 5 6v5.2c0 4.3 2.9 7.7 7 9.3 4.1-1.6 7-5 7-9.3V6l-7-2.5Z" /><path d="M9 13.5v-1.5M12 13.5v-4M15 13.5V11" /></svg>
    </button>
    {open ? <TelemetryDialog telemetry={telemetry} onClose={() => setOpen(false)} /> : null}
  </>
}

function TelemetryDialog({ telemetry, onClose }: { telemetry: HostedTelemetry; onClose(): void }) {
  const m = useMessages(hostedTelemetryMessages)
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const { state, consent } = useSyncExternalStore(telemetry.subscribe, telemetry.getView)
  useEffect(() => {
    const element = dialog.current!
    const previous = document.activeElement
    element.showModal()
    return () => {
      element.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [])
  return <dialog ref={dialog} className="vis-dialog telemetry-dialog" aria-labelledby={id} onCancel={event => { event.preventDefault(); onClose() }} onKeyDown={event => event.stopPropagation()} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <header className="vis-dialog-header"><h2 id={id}>{m.title}</h2><IconButton type="button" label={m.close} onClick={onClose}><CloseIcon /></IconButton></header>
    <div className="vis-dialog-body">
      <TelemetryControls copy={m} on={consent.choice === true} collecting={state === 'on'} choose={telemetry.choose} load={telemetry.queued}
        blocked={state === 'on' || state === 'off' ? undefined : m[`state_${state}`]} />
    </div>
  </dialog>
}
