import { ChevronDownIcon, isComposingKey, useFormat, useMessages } from '@vis/ui-kit'
import { useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react'
import { workMessages } from '../messages'
import { projectFilterOptions } from './model'

const WIDTH = 320
const EDGE = 8

/** One row however many projects there are: a button naming the choice, and a searchable list behind it. */
export function ProjectFilter({ projects, counts, selected, onChange }: {
  projects: readonly { spaceId: string; name: string }[]
  counts: ReadonlyMap<string, number>
  selected: readonly string[]
  onChange(selected: string[]): void
}) {
  const t = useMessages(workMessages)
  const format = useFormat()
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const popover = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const names = projects.filter(project => selected.includes(project.spaceId)).map(project => project.name)
  const options = projectFilterOptions(projects, counts, query)

  const place = () => {
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect || !popover.current) return
    popover.current.style.left = `${Math.max(EDGE, Math.min(rect.left, window.innerWidth - WIDTH - EDGE))}px`
    popover.current.style.top = `${rect.bottom + 6}px`
    popover.current.style.maxHeight = `${Math.max(160, Math.min(420, window.innerHeight - rect.bottom - 6 - EDGE))}px`
  }
  useEffect(() => {
    if (!open) return
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open])

  // Arrows walk the search box and the list; Tab and Space keep their native meaning
  const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      popover.current?.hidePopover()
      trigger.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    const stops = [...event.currentTarget.querySelectorAll('input')]
    const next = stops[stops.indexOf(event.target as HTMLInputElement) + (event.key === 'ArrowDown' ? 1 : -1)]
    event.preventDefault()
    next?.focus()
  }

  // Tab must not reach a control behind the open list. The trigger is left to its own toggle: closing here would let its click reopen the list.
  const leave = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget
    if (!next || popover.current?.contains(next) || trigger.current?.contains(next)) return
    popover.current?.hidePopover()
  }

  return <div className="vis-work-project-filters" role="group" aria-label={t.projectFilter} onBlur={leave}>
    <button ref={trigger} type="button" className={`vis-work-filter-trigger${names.length ? ' is-active' : ''}`} title={names.length ? names.join(t.nameSeparator) : undefined}
      aria-label={t.projectFilterValue(names.length ? names.join(t.nameSeparator) : t.all)} aria-haspopup="dialog" aria-expanded={open} aria-controls={id} popoverTarget={id} onClick={place}>
      <span className="vis-work-filter-names">{t.projectFilterValue(names.length ? names.slice(0, 2).join(t.nameSeparator) : t.all)}</span>
      {names.length > 2 ? <span className="vis-work-filter-more">+{format.number(names.length - 2)}</span> : null}
      <ChevronDownIcon />
    </button>
    {names.length ? <button type="button" className="vis-work-filter-clear" aria-label={t.projectFilterClear} onClick={() => { onChange([]); trigger.current?.focus() }}>{t.clear}</button> : null}
    <div ref={popover} id={id} popover="auto" role="dialog" tabIndex={-1} className="vis-popover vis-work-filter-popover" aria-label={t.projectFilter} onKeyDown={keyDown} onToggle={event => {
      const isOpen = event.newState === 'open'
      setOpen(isOpen)
      if (isOpen) popover.current?.querySelector('input')?.focus()
      else setQuery('')
    }}>
      {/* Not type="search": Chrome gives Escape there a meaning of its own and clears the text */}
      <input type="text" role="searchbox" value={query} placeholder={t.projectFilterSearch} aria-label={t.projectFilterSearch} onChange={event => setQuery(event.target.value)} />
      <div className="vis-work-filter-options" role="group" aria-label={t.projectFilterOptions}>{options.map(project => <label key={project.spaceId} title={project.name}>
        <input type="checkbox" aria-label={t.projectFilterOption(project.name, format.number(project.count))} checked={selected.includes(project.spaceId)}
          onChange={() => onChange(selected.includes(project.spaceId) ? selected.filter(value => value !== project.spaceId) : [...selected, project.spaceId])} />
        <span>{project.name}</span><small>{format.number(project.count)}</small>
      </label>)}</div>
      {!options.length ? <p role="status">{t.projectFilterNoMatch}</p> : null}
    </div>
  </div>
}
