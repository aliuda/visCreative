import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { MoreIcon } from './icons'
import './memory.css'

export type ActionMenuItem = { key: string; label: string; title?: string | undefined; refused?: boolean | undefined; danger?: boolean | undefined; onSelect(): void }

/**
 * A small menu button: arrow keys move between items, Escape closes it and returns the focus. A press outside closes it too,
 * but leaves the focus to what was pressed.
 */
export function ActionMenu({ label, items, disabled = false, note }: { label: string; items: readonly ActionMenuItem[]; disabled?: boolean; note?: ReactNode }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const id = useId()
  // Closed for good, not only out of sight: it must not come back by itself when the button is enabled again
  if (disabled && open) setOpen(false)
  useEffect(() => {
    if (!open) return
    const items = menu.current?.querySelectorAll<HTMLElement>('[role=menuitem]')
    const first = [...items ?? []].find(item => item.getAttribute('aria-disabled') !== 'true') ?? items?.[0]
    first?.focus()
    const outside = (event: PointerEvent) => { if (!menu.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false) }
    // Capture, because the canvas and the dock stop some presses
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [open])
  // The focus is back on the button before an item acts, so a dialog it opens has somewhere to return it to
  const close = () => { setOpen(false); button.current?.focus() }
  const keys = (event: KeyboardEvent) => {
    const all = [...menu.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? []]
    const index = all.indexOf(document.activeElement as HTMLElement)
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); all[event.key === 'ArrowDown' ? (index + 1) % all.length : index <= 0 ? all.length - 1 : index - 1]?.focus() }
    else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); (event.key === 'Home' ? all[0] : all.at(-1))?.focus() }
    else if (event.key === 'Tab') setOpen(false)
  }
  const shown = open && !disabled
  // The keys work from the button and from the note as well: the menu itself takes the focus of a press between its items
  return <span className="memory-menu-anchor" onKeyDown={shown ? keys : undefined}>
    <button ref={button} type="button" className="memory-toggle" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={shown} aria-controls={shown ? id : undefined} disabled={disabled} onClick={() => setOpen(value => !value)}><MoreIcon /></button>
    {shown ? <div ref={menu} id={id} role="menu" tabIndex={-1} aria-label={label} className="memory-menu">
      {items.map(item => <button key={item.key} type="button" role="menuitem" tabIndex={-1} className={item.danger ? 'is-danger' : undefined}
        aria-disabled={item.refused ? true : undefined} title={item.title}
        onClick={() => { if (item.refused) return; close(); item.onSelect() }}>{item.label}</button>)}
      {note}
    </div> : null}
  </span>
}
