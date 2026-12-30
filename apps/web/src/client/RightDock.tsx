import { ChevronRightIcon, useMessages } from '@vis/ui-kit'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { canvasUnderDock, DOCK_MIN_WIDTH, DOCK_RAIL_WIDTH, dockMetrics, splitFits, useViewportWidth, type DockLayout, type DockTab } from './dock-layout'
import { messages } from './messages'
import './right-dock.css'

const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
export const DOCK_SHORTCUT = mac ? '⌘\\' : 'Ctrl+\\'
export const LIBRARY_SHORTCUT = mac ? '⌥⌘L' : 'Ctrl+Alt+L'

export function dockShortcut(event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'getModifierState'>): 'toggle' | 'library' | null {
  if (event.isComposing || event.shiftKey || event.metaKey === event.ctrlKey) return null
  if (!event.altKey) return event.key === '\\' ? 'toggle' : null
  // AltGr reports Ctrl+Alt on Windows, and AltGr+L types ł on a Polish keyboard
  if (event.getModifierState('AltGraph')) return null
  // Option changes the reported character on macOS, so fall back to the key's position when it is not a plain letter
  return event.key.toLowerCase() === 'l' || (!/^[a-z]$/i.test(event.key) && event.code === 'KeyL') ? 'library' : null
}

/** Dialogs and full-screen editors cover the dock, so its shortcuts must not act behind them. The writing page leaves it in view and is not modal. */
const modalOpen = () => [...document.querySelectorAll('dialog:modal, [aria-modal="true"]')].some(element => element.checkVisibility())

export function LibraryIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="2.5" y="2.5" width="4.25" height="4.25" rx="1" /><rect x="9.25" y="2.5" width="4.25" height="4.25" rx="1" /><rect x="2.5" y="9.25" width="4.25" height="4.25" rx="1" /><rect x="9.25" y="9.25" width="4.25" height="4.25" rx="1" /></svg>
}
function SessionsIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M3.5 2.75h9a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7.25L4.5 13.25v-2.5h-1a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1Z" /></svg>
}
function SplitIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M8 3v10" /></svg>
}
function ExpandIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m10 4-4 4 4 4" /></svg>
}

const TAB_ICONS = { library: LibraryIcon, sessions: SessionsIcon }

/**
 * The one right-hand dock for Library and Sessions. Both panes stay mounted and laid out while hidden, so search text,
 * scroll positions and composer drafts survive tab switches and collapsing. The host owns the layout; a drag stays in
 * here until the pointer lifts, so resizing never re-renders the canvas app.
 */
export function RightDock({ layout, owner, onLayoutChange, reserved = 0, contentMin, library, sessions, rail, banner }: {
  layout: DockLayout
  /** The project the layout belongs to; a drag never outlives it */
  owner: string | undefined
  onLayoutChange(patch: Partial<DockLayout>): void
  /** Width other side panels take from the canvas */
  reserved?: number
  /** Below this width plus the smallest dock, the open dock floats over the content; the canvas minimum by default */
  contentMin?: number | undefined
  /** undefined: this page has no Library, only sessions. null: it has one that is not mounted yet. */
  library: ReactNode | undefined
  sessions: ReactNode
  /** Running sessions, shown while the dock is collapsed */
  rail?: ReactNode
  /** Stands between the header and the panes, for whichever of them is open */
  banner?: ReactNode
}) {
  const m = useMessages(messages)
  const viewport = useViewportWidth()
  const [dragWidth, setDragWidth] = useState<number | null>(null)
  const drag = useRef<{ x: number; pane: number; width: number | null; owner: string | undefined } | null>(null)
  const dock = useRef<HTMLDivElement>(null)
  const hasLibrary = library !== undefined
  const { open } = layout
  const metrics = dockMetrics({ width: dragWidth ?? layout.width, split: layout.split && hasLibrary }, viewport, reserved, contentMin)
  const { split, overlay, pane, maxPane, total } = metrics
  const panes = split ? 2 : 1
  const canSplit = splitFits(viewport, reserved)
  const active: DockTab = hasLibrary ? layout.tab : 'sessions'
  const shows = (tab: DockTab) => open && (split || active === tab)
  const libraryShown = hasLibrary && shows('library')
  const labels = { library: m.dockLibrary, sessions: m.dockSessions }
  const setWidth = (value: number) => onLayoutChange({ width: Math.max(DOCK_MIN_WIDTH, Math.min(maxPane, value)) })

  // Another project can open under a held pointer, and closing the dock takes the handle away without an event. Either ends the
  // drag before anything is drawn. A drag from before any project was known goes to the first one, like every early change.
  useLayoutEffect(() => {
    const from = drag.current?.owner
    if (!drag.current || (open && (from === undefined || from === owner))) return
    drag.current = null
    setDragWidth(null)
  }, [owner, open])

  // The canvas keeps its full width under a floating dock, so its controls need to know how much of it is covered. It is written on
  // the parent, not passed through the host, for the same reason a drag stays in here: resizing must not re-render the app.
  const { inset, room } = open && overlay ? canvasUnderDock(total, viewport, reserved) : { inset: 0, room: '' }
  useLayoutEffect(() => {
    const host = dock.current?.parentElement
    if (!host || !room) return
    host.style.setProperty('--vis-dock-inset', `${inset}px`)
    host.dataset.canvasRoom = room
    return () => { host.style.removeProperty('--vis-dock-inset'); delete host.dataset.canvasRoom }
  }, [inset, room])

  // Collapsing hides the pressed button and opening from the rail hides the rail, so focus moves to the counterpart
  const pendingFocus = useRef<'toggle' | 'tab' | 'search' | null>(null)
  const focusSearch = () => dock.current?.querySelector<HTMLInputElement>('[data-dock-pane="library"] input[type="search"]')?.focus()
  const toggle = () => { pendingFocus.current = 'toggle'; onLayoutChange({ open: !open }) }
  useLayoutEffect(() => {
    const request = pendingFocus.current
    pendingFocus.current = null
    // A link inside one pane can open the other, which hides the link that had focus
    const lostToTab = !request && open && !!document.activeElement?.closest('.right-dock-pane.is-hidden')
    if (request === 'search') focusSearch()
    else if (request === 'toggle') dock.current?.querySelector<HTMLElement>(open ? '.right-dock-collapse' : '.right-dock-expand')?.focus()
    else if (request === 'tab' || lostToTab) dock.current?.querySelector<HTMLElement>('.right-dock-tabs [aria-selected="true"], .right-dock-collapse')?.focus()
  }, [open, active, split])

  const shortcut = useRef<(event: KeyboardEvent) => void>(() => {})
  shortcut.current = event => {
    const action = dockShortcut(event)
    if (!action || (action === 'library' && !hasLibrary) || modalOpen()) return
    event.preventDefault()
    if (event.repeat) return
    // Pressed while writing beside the dock, the focus stays in the text
    if (action === 'toggle') { if (document.activeElement === document.body || dock.current?.contains(document.activeElement)) toggle(); else onLayoutChange({ open: !open }) }
    else if (libraryShown) focusSearch()
    else { pendingFocus.current = 'search'; onLayoutChange({ open: true, tab: 'library' }) }
  }
  useEffect(() => {
    // Capture, because the canvas prompt keeps its own keys from bubbling to the window
    const onKeyDown = (event: KeyboardEvent) => shortcut.current(event)
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [])

  useEffect(() => {
    // The Library used to unmount when closed; still mounted, its preview must not keep playing out of sight
    if (!libraryShown) dock.current?.querySelectorAll<HTMLMediaElement>('[data-dock-pane="library"] :is(audio, video)').forEach(media => media.pause())
  }, [libraryShown])

  const onTabKey = (event: ReactKeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const next: DockTab = event.key === 'Home' ? 'library' : event.key === 'End' ? 'sessions' : active === 'library' ? 'sessions' : 'library'
    onLayoutChange({ tab: next })
    dock.current?.querySelector<HTMLElement>(`#right-dock-tab-${next}`)?.focus()
  }
  const paneProps = (tab: DockTab) => ({
    'data-dock-pane': tab,
    className: `right-dock-pane${shows(tab) ? '' : ' is-hidden'}`,
    ...(split || !hasLibrary ? {} : { role: 'tabpanel', id: `right-dock-pane-${tab}`, 'aria-labelledby': `right-dock-tab-${tab}` }),
  })
  const splitLabel = canSplit ? m.dockSplit : m.dockSplitUnavailable
  return (
    <div ref={dock} className={`right-dock${open ? '' : ' is-collapsed'}${split ? ' is-split' : ''}${overlay ? ' is-overlay' : ''}${dragWidth === null ? '' : ' is-resizing'}`}
      style={{ width: open && !overlay ? total : DOCK_RAIL_WIDTH }}>
      <div className="right-dock-surface" style={open && overlay ? { width: total } : undefined}>
        {open ? <div className="right-dock-resize" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={m.dockResize} title={m.dockResizeHint}
          aria-valuemin={DOCK_MIN_WIDTH * panes} aria-valuemax={maxPane * panes} aria-valuenow={total}
          onPointerDown={event => {
            if (event.button !== 0) return
            event.preventDefault()
            event.currentTarget.setPointerCapture(event.pointerId)
            drag.current = { x: event.clientX, pane, width: null, owner }
          }}
          onPointerMove={event => {
            const current = drag.current
            if (!current || (current.width === null && event.clientX === current.x)) return
            // Side by side both panes share the change, so the divider stays under the pointer
            current.width = Math.max(DOCK_MIN_WIDTH, Math.min(maxPane, Math.round(current.pane + (current.x - event.clientX) / panes)))
            setDragWidth(current.width)
          }}
          onPointerUp={event => event.currentTarget.releasePointerCapture(event.pointerId)}
          onLostPointerCapture={() => {
            const width = drag.current?.width ?? null
            drag.current = null
            setDragWidth(null)
            if (width !== null) onLayoutChange({ width })
          }}
          onDoubleClick={() => onLayoutChange({ width: null })}
          onKeyDown={event => {
            if (event.key === 'Enter') { event.preventDefault(); onLayoutChange({ width: null }); return }
            if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
            event.preventDefault()
            setWidth(pane + (event.key === 'ArrowLeft' ? 20 : -20))
          }} /> : null}
        <div className="right-dock-rail" hidden={open}>
          <button type="button" className="right-dock-icon right-dock-expand" aria-label={m.dockExpand} title={`${m.dockExpand} (${DOCK_SHORTCUT})`} aria-expanded={false} onClick={toggle}><ExpandIcon /></button>
          {(hasLibrary ? ['library', 'sessions'] as const : ['sessions'] as const).map(tab => {
            const Icon = TAB_ICONS[tab]
            const label = tab === 'library' ? m.dockOpenLibrary : m.dockOpenSessions
            return <button key={tab} type="button" className="right-dock-icon" aria-label={label} title={label} onClick={() => { pendingFocus.current = 'tab'; onLayoutChange({ open: true, tab }) }}><Icon /></button>
          })}
          {open ? null : rail}
        </div>
        {/* Keeps the open width while collapsed: a pane squeezed to the rail would lose its scroll position */}
        <div className="right-dock-body" style={{ width: total }}>
          <header className="right-dock-header">
            {split ? (['library', 'sessions'] as const).map(tab => { const Icon = TAB_ICONS[tab]; return <span key={tab} className="right-dock-title" style={{ width: pane }}><Icon />{labels[tab]}</span> })
              : hasLibrary ? <div role="tablist" aria-label={m.dock} className="right-dock-tabs">{(['library', 'sessions'] as const).map(tab => {
                const Icon = TAB_ICONS[tab]
                return <button key={tab} type="button" role="tab" id={`right-dock-tab-${tab}`} aria-controls={`right-dock-pane-${tab}`} aria-selected={active === tab} tabIndex={active === tab ? 0 : -1}
                  title={tab === 'library' ? `${labels.library} (${LIBRARY_SHORTCUT})` : undefined} onClick={() => onLayoutChange({ tab })} onKeyDown={onTabKey}><Icon />{labels[tab]}</button>
              })}</div>
              : <span className="right-dock-title"><SessionsIcon />{labels.sessions}</span>}
            <div className="right-dock-actions">
              {hasLibrary ? <button type="button" className="right-dock-icon" aria-label={splitLabel} title={splitLabel} aria-pressed={split} aria-disabled={canSplit ? undefined : true} onClick={() => { if (canSplit) onLayoutChange({ split: !split }) }}><SplitIcon /></button> : null}
              <button type="button" className="right-dock-icon right-dock-collapse" aria-label={m.dockCollapse} title={`${m.dockCollapse} (${DOCK_SHORTCUT})`} aria-expanded={true} onClick={toggle}><ChevronRightIcon /></button>
            </div>
          </header>
          {banner}
          <div className="right-dock-panes">
            {hasLibrary ? <div key="library" {...paneProps('library')}>{library}</div> : null}
            <div key="sessions" {...paneProps('sessions')}>{sessions}</div>
          </div>
        </div>
      </div>
    </div>
  )
}
