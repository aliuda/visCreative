import { type ReactNode, type RefObject, useLayoutEffect } from 'react'
import './monitor.css'

/** Under the trigger and ending where it ends, or above it and starting where it starts */
export type MonitorPlacement = 'below-end' | 'above-start'
export type MonitorRow = { key: string; label: string; value: string | null }

const EDGE = 8
const GAP = 6

/** Call it as the trigger is pressed. Only edges are set, so rows that arrive later never move the popover off its trigger. */
export function placeMonitorPopover(trigger: Element, popover: HTMLElement, placement: MonitorPlacement, width = 248) {
  const rect = trigger.getBoundingClientRect()
  const { innerWidth, innerHeight } = window
  const size = Math.min(width, innerWidth - 2 * EDGE)
  const start = placement === 'below-end' ? rect.right - size : rect.left
  const above = placement === 'above-start'
  Object.assign(popover.style, {
    width: `${size}px`,
    left: `${Math.max(EDGE, Math.min(start, innerWidth - size - EDGE))}px`,
    top: above ? 'auto' : `${rect.bottom + GAP}px`,
    bottom: above ? `${innerHeight - rect.top + GAP}px` : 'auto',
    maxHeight: `${(above ? rect.top : innerHeight - rect.bottom) - GAP - EDGE}px`,
  })
}

/** In the top layer, so no panel it opens from can clip it. The browser closes it on Escape and gives focus back to the trigger. */
export function MonitorPopover({ ref, id, label, className = '', suspended, onOpenChange, children }: {
  ref: RefObject<HTMLDivElement | null>
  suspended: boolean
  id: string
  label: string
  className?: string
  onOpenChange(open: boolean): void
  children: ReactNode
}) {
  useLayoutEffect(() => { if (suspended) ref.current?.hidePopover() }, [suspended, ref])
  return <div ref={ref} id={id} popover="auto" role="dialog" aria-label={label} tabIndex={-1} className={`vis-popover vis-monitor-popover ${className}`}
    // An Escape spent on this popover must not also act on what lies behind it
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
    // The toggle event comes a task later. A value that ends in between would take the popover away as it opens
    onBeforeToggle={event => {
      if (event.target !== event.currentTarget || event.newState !== 'open') return
      if (suspended) { event.preventDefault(); return }
      // Native autofocus runs as the popover opens. Waiting for toggle leaves Escape on the trigger.
      event.currentTarget.autofocus = true
      onOpenChange(true)
    }}
    onToggle={event => {
      if (event.target !== event.currentTarget) return
      onOpenChange(event.newState === 'open')
    }}>{children}</div>
}

export function MonitorRows({ rows, notes = [] }: { rows: readonly MonitorRow[]; notes?: readonly string[] }) {
  return <>
    {rows.length ? <dl className="vis-monitor-rows">{rows.map(row => <div key={row.key}><dt>{row.label}</dt><dd>{row.value ?? '—'}</dd></div>)}</dl> : null}
    {notes.map(note => <p key={note} className="vis-monitor-note">{note}</p>)}
  </>
}
