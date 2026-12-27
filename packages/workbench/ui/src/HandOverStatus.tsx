import type { HandOverSummary } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { type RefObject, useState } from 'react'
import type { HandOverHost } from './hand-over-host'
import { useHandOverSubmission } from './HandOverDialog'
import { handOverMessages } from './hand-over-messages'
import { ShieldIcon } from './ShieldIcon'

const KINDS = ['image', 'video', 'audio'] as const

/** Stands in for the permission button while a hand-over runs, so the state is said once. */
export function HandOverStatus({ summary, lead, host, messageInput }: { summary?: HandOverSummary | undefined; lead: boolean; host?: HandOverHost | undefined; messageInput?: RefObject<HTMLElement | null> | undefined }) {
  const m = useMessages(handOverMessages)
  const format = useFormat()
  const [confirming, setConfirming] = useState(false)
  if (summary?.status !== 'active') return null
  const kinds = KINDS.filter(kind => summary.limits[kind] > 0 || summary.used[kind] > 0)
  return <>
    <div className="vis-hand-over-status" role="group" aria-label={m.statusLabel}>
      <div>
        <span className="vis-hand-over-state"><ShieldIcon />{m.statusActive}</span>
        {lead ? kinds.length ? <span className="vis-hand-over-counts">{kinds.map(kind =>
          <span key={kind}>{m[kind]} <b>{format.number(summary.used[kind])}/{format.number(summary.limits[kind])}</b></span>)}</span> : null : <span className="vis-hand-over-aside">{m.childHint}</span>}
      </div>
      {lead && host ? <button type="button" onClick={() => setConfirming(true)}>{m.end}</button> : null}
    </div>
    {confirming && host ? <EndHandOverDialog host={host} handOverId={summary.handOverId} onClose={() => setConfirming(false)} messageInput={messageInput} /> : null}
  </>
}

function EndHandOverDialog({ host, handOverId, onClose, messageInput }: { host: HandOverHost; handOverId: string; onClose(): void; messageInput?: RefObject<HTMLElement | null> | undefined }) {
  const m = useMessages(handOverMessages)
  const { busy, error, modal, submit } = useHandOverSubmission(onClose, messageInput)
  return <dialog ref={modal.ref} aria-label={m.endTitle} className="vis-dialog vis-hand-over-dialog" onClick={modal.onClick} onCancel={modal.onCancel} onKeyDown={event => event.stopPropagation()}>
    <header className="vis-dialog-header"><h2>{m.endTitle}</h2></header>
    <div className="vis-dialog-body">
      <p>{m.endBody}</p>
      {error ? <p role="alert" className="vis-dialog-error">{error}</p> : null}
    </div>
    <footer className="vis-dialog-footer">
      <button type="button" data-initial-focus disabled={busy} onClick={onClose}>{m.keepGoing}</button>
      <button type="button" className="is-danger" disabled={busy} onClick={() => void submit(id => host.end(handOverId, id))}>{busy ? m.ending : m.endConfirm}</button>
    </footer>
  </dialog>
}
