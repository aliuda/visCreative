import { CloseIcon, IconButton, useMessages, useSaver } from '@vis/ui-kit'
import { isBackdropClick } from '../dialogBackdrop'
import { workMessages } from '../messages'
import { type ReactNode, useEffect, useId, useRef } from 'react'
import './work.css'

/** Mount on opening; the native modal constrains focus, and unmounting restores focus to the trigger. */
export interface WorkDialogProps {
  title: string
  onClose(): void
  children: ReactNode
  className?: string
  subtitle?: ReactNode
  footer?: ReactNode
  popover?: boolean
  hasUnsavedInput?: boolean
  /** The dialog cannot close right now (a step must finish first): the header close button shows as disabled and Escape does nothing. */
  closeDisabled?: boolean
}

export function WorkDialog({ title, subtitle, onClose, children, footer, className = '', popover = false, hasUnsavedInput = false, closeDisabled = false }: WorkDialogProps) {
  const t = useMessages(workMessages)
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useSaver(() => !hasUnsavedInput && !closeDisabled)
  useEffect(() => {
    const element = ref.current!
    const previous = document.activeElement
    if (popover) element.showPopover()
    else element.showModal()
    return () => {
      if (popover) element.hidePopover()
      else element.close()
      if (previous instanceof HTMLElement && previous.isConnected && (!popover || document.activeElement === document.body || element.contains(document.activeElement))) previous.focus()
    }
  }, [popover])
  return <dialog ref={ref} className={`${popover ? 'vis-popover' : 'vis-dialog'} vis-work-dialog ${className}`} role="dialog" popover={popover ? 'auto' : undefined} onToggle={event => { if (popover && event.newState === 'closed') onClose() }} onClick={event => { if (!hasUnsavedInput && !closeDisabled && isBackdropClick(event)) onClose() }} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!closeDisabled) onClose() }}
    // Chromium closes a modal on a second Escape without user activation even when cancel is prevented; reopen it while a
    // step holds the dialog, so the element never disappears while React still renders it.
    onClose={event => { const element = event.currentTarget; if (closeDisabled && !popover && element.isConnected && !element.open) element.showModal() }} onKeyDown={event => event.stopPropagation()}>
    <header className="vis-dialog-header vis-work-dialog-header"><div><h2 id={titleId}>{title}</h2>{subtitle ? <div className="vis-work-muted">{subtitle}</div> : null}</div><IconButton type="button" label={t.closeTitle(title)} disabled={closeDisabled} onClick={onClose}><CloseIcon /></IconButton></header>
    <div className="vis-dialog-body vis-work-dialog-body">{children}</div>
    {footer ? <footer className="vis-dialog-footer vis-work-dialog-footer">{footer}</footer> : null}
  </dialog>
}
