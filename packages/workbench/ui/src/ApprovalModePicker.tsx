import { CloseIcon, IconButton, describeError, useLocale, useMessages } from '@vis/ui-kit'
import { isBackdropClick } from './dialogBackdrop'
import type { ApprovalMode } from '@vis/protocol'
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react'
import { handOverMessages } from './hand-over-messages'
import { sessionMessages } from './messages'
import { ShieldIcon } from './ShieldIcon'

export function ApprovalModePicker({ mode, onSave, handOver }: {
  mode: ApprovalMode
  onSave(mode: ApprovalMode): Promise<void>
  /** RFC 0062: leaves the entry out when absent; blocked is an error reason that says why it cannot start now */
  handOver?: { blocked?: string | undefined; onChoose(): void } | undefined
}) {
  const m = useMessages(sessionMessages)
  const hm = useMessages(handOverMessages)
  const { locale } = useLocale()
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    if (!confirming) return
    const element = dialog.current
    element?.showModal()
    return () => { element?.close(); trigger.current?.focus() }
  }, [confirming])
  const save = async (next: ApprovalMode) => {
    setBusy(true)
    setError(null)
    try {
      await onSave(next)
      if (next === 'auto') {
        try { localStorage.setItem('vis.approval.auto.confirmed', 'true') } catch { /* With storage disabled, confirm again next time */ }
      }
      setConfirming(false)
    } catch (error) { setError(error) }
    finally { setBusy(false) }
  }
  const choose = (next: ApprovalMode) => {
    menu.current?.hidePopover()
    if (next === mode) return
    let confirmed = next === 'ask'
    try { confirmed ||= localStorage.getItem('vis.approval.auto.confirmed') === 'true' } catch { /* Use this confirmation */ }
    if (confirmed) void save(next)
    else setConfirming(true)
  }
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
    const index = items.indexOf(document.activeElement as HTMLButtonElement)
    items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }
  const label = mode === 'auto' ? m.autoApproval : m.askApproval
  const option = (value: ApprovalMode, title: string, hint: string) => <button type="button" role="menuitemradio" aria-checked={mode === value} onClick={() => choose(value)}>
    <span className="vis-approval-check" aria-hidden="true">{mode === value ? <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="m3 8 3.5 3.5L13 5" /></svg> : null}</span>{title}<small>{hint}</small></button>
  return <>
    <button ref={trigger} type="button" className="vis-ref-add" title={m.switchApprovalMode} aria-label={m.approvalMode(label)} aria-haspopup="menu" aria-expanded={open} aria-controls={id} popoverTarget={id} disabled={busy} onClick={() => {
      const rect = trigger.current?.getBoundingClientRect()
      if (rect && menu.current) {
        menu.current.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 288))}px`
        menu.current.style.top = `${rect.top - 8}px`
      }
    }}><ShieldIcon />{label}<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg></button>
    <div ref={menu} id={id} popover="auto" role="menu" aria-label={m.switchApprovalMode} className="vis-popover vis-approval-menu" onKeyDown={keys} onToggle={event => {
      const isOpen = event.newState === 'open'
      setOpen(isOpen)
      if (isOpen) menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
    }}>
      {option('ask', m.askApproval, hm.askHint)}
      {option('auto', m.autoApproval, hm.autoHint)}
      {handOver ? <><hr /><button type="button" role="menuitem" aria-disabled={handOver.blocked !== undefined} onClick={() => { if (handOver.blocked) return; menu.current?.hidePopover(); handOver.onChoose() }}>
        <span className="vis-approval-check" />{hm.menuEntry}<small>{handOver.blocked ? describeError({ message: '', data: { reason: handOver.blocked } }, locale) : hm.menuEntryHint}</small></button></> : null}
    </div>
    {confirming ? <dialog ref={dialog} onCancel={event => { event.preventDefault(); if (!busy) setConfirming(false) }} aria-label={m.enableAuto} className="vis-dialog vis-approval-confirm" onClick={event => { if (!busy && isBackdropClick(event)) setConfirming(false) }} onKeyDown={event => { if (event.key === 'Escape' && !busy) setConfirming(false) }}>
      <header className="vis-dialog-header"><h2>{m.enableAuto}</h2><IconButton label={m.close} disabled={busy} onClick={() => setConfirming(false)}><CloseIcon /></IconButton></header>
      <div className="vis-dialog-body"><ul><li>{m.autoScope}</li><li>{m.autoOutside}</li><li>{m.autoLimits}</li></ul></div>
      <footer className="vis-dialog-footer">
      <button type="button" autoFocus disabled={busy} onClick={() => setConfirming(false)}>{m.cancel}</button>
      <button className="is-primary" type="button" disabled={busy} onClick={() => void save('auto')}>{m.confirmEnable}</button></footer>
    </dialog> : null}
    {error ? <span role="alert">{describeError(error, locale)}</span> : null}
  </>
}
