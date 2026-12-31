import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { MonitorPopover, placeMonitorPopover, type MonitorPlacement } from './MonitorPopover'

/** `amount` keeps a fixed minimum width, so a number that gains a digit does not push its neighbors */
export type MonitorValue = { amount: string; unit: string }

/** One measured value. With content it is a button that opens a popover, without any it is plain text, and without a value it is nothing. */
export function MonitorChip({ label, value, placement, suspended = false, children }: {
  label: string
  value: MonitorValue | null
  placement: MonitorPlacement
  /** An editor covers the chip, so its popover must not stay above that editor */
  suspended?: boolean
  children?: ReactNode
}) {
  const id = useId()
  const popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => { if (suspended) popover.current?.hidePopover() }, [suspended])
  useEffect(() => {
    if (!open) return
    const close = () => popover.current?.hidePopover()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [open])
  // A tool call takes the value away. The popover someone is reading stays until they close it.
  if (!value && !open) return null
  const text = value ? <><span className="vis-monitor-amount">{value.amount}</span>{value.unit ? <span>{value.unit}</span> : null}</> : <span className="vis-monitor-amount">—</span>
  // Above its trigger the chip stands in a box of the host's: the number is centered there, and the popover keeps clear of the box
  const boxed = placement === 'above-start'
  const className = `vis-monitor-chip${boxed ? ' is-boxed' : ''}`
  if (!children) return <span className={className} title={label}>{text}</span>
  return <>
    <button type="button" className={className} title={label} aria-label={value ? `${label}: ${value.amount} ${value.unit}`.trim() : label}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={id} popoverTarget={id}
      onClick={event => { if (popover.current) placeMonitorPopover(boxed ? event.currentTarget.parentElement! : event.currentTarget, popover.current, placement) }}>{text}</button>
    <MonitorPopover ref={popover} id={id} label={label} onOpenChange={setOpen}>
      <strong className="vis-monitor-title">{label}</strong>
      {children}
    </MonitorPopover>
  </>
}
