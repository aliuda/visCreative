import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Notice } from './actions'

const isModal = (dialog: HTMLDialogElement) => {
  try { return dialog.matches(':modal') } catch { return false }
}

/**
 * The topmost open modal `<dialog>`, or null. A modal dialog lives in the browser top layer and makes the rest of the page
 * inert, so no z-index can lift a notice above it: a notice must render inside the dialog to stay visible and clickable.
 */
export function useModalHost(): HTMLDialogElement | null {
  const [host, setHost] = useState<HTMLDialogElement | null>(null)
  useEffect(() => {
    // Opening order, because the last modal opened is the one on top, whatever its place in the DOM. Only modals already open
    // at mount are taken in DOM order.
    let order = [...document.querySelectorAll('dialog')].filter(isModal)
    // showModal() and close() toggle the open attribute (so does <details>, which is ignored); an open dialog can also be
    // unmounted without closing. Other DOM churn (canvas, timeline playback) costs no query.
    const observer = new MutationObserver(records => {
      const toggled = records.flatMap(record => record.type === 'attributes' && record.target instanceof HTMLDialogElement ? [record.target] : [])
      if (!toggled.length && order.every(dialog => dialog.isConnected)) return
      // Records arrive in the order things happened, so `a.close(); b.showModal()` in one tick still leaves b on top.
      for (const dialog of toggled) {
        order = order.filter(entry => entry !== dialog)
        if (isModal(dialog)) order.push(dialog)
      }
      order = order.filter(dialog => dialog.isConnected && isModal(dialog))
      setHost(order.at(-1) ?? null)
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
    setHost(order.at(-1) ?? null)
    return () => observer.disconnect()
  }, [])
  return host
}

export function NoticeStack({ notices, copyLabel, closeLabel, closeName, onDismiss }: {
  notices: readonly Notice[]
  copyLabel: string
  closeLabel: string
  /** Accessible name; inside a modal the stack shares the dialog's tree, where a bare "Close" would read as closing the dialog */
  closeName: string
  onDismiss(id: number): void
}) {
  const host = useModalHost()
  const stack = <div className="app-notices" aria-live="polite">
    {notices.map(n => (
      // A notice replaced under the same key keeps its element, so the keyboard stays on its action
      <div key={n.key ?? n.id} className={`app-notice is-${n.kind}`}>
        <span>{n.text}</span>
        {n.action ? <button type="button" className="is-action" onClick={n.action.run}>{n.action.label}</button> : null}
        {n.copy ? <button type="button" onClick={() => void navigator.clipboard.writeText(n.copy!)}>{copyLabel}</button> : null}
        <button type="button" aria-label={closeName} onClick={() => onDismiss(n.id)}>{closeLabel}</button>
      </div>
    ))}
  </div>
  return host ? createPortal(stack, host) : stack
}
