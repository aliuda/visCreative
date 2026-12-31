import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useMessages } from '@vis/ui-kit'
import { MonitorPopover, placeMonitorPopover } from '@vis/workbench-ui'
import { SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_WIDTH, sidebarRoom, useSidebarFits, useViewportWidth } from './dock-layout'
import { messages } from './messages'
import { useEdgeResize } from './useEdgeResize'
import './plugin-sidebar.css'

const STORAGE_KEY = 'vis.pluginSidebar'
/** One value for all projects, because plugins are global. It holds nothing about them. */
export type SidebarLayout = { open: boolean; width: number }
const DEFAULT_LAYOUT: SidebarLayout = { open: true, width: SIDEBAR_WIDTH }

export function readSidebarLayout(storage?: Pick<Storage, 'getItem'>): SidebarLayout {
  try {
    const { open, width } = JSON.parse((storage ?? globalThis.localStorage).getItem(STORAGE_KEY) ?? 'null')
    return typeof open === 'boolean' && Number.isInteger(width) && width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH ? { open, width } : DEFAULT_LAYOUT
  } catch { return DEFAULT_LAYOUT }
}
function writeSidebarLayout({ open, width }: SidebarLayout) {
  try { globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({ open, width })) } catch { /* Preferences are optional in private browser sessions. */ }
}

type Space = Parameters<typeof sidebarRoom>[0]
export type SidebarState = {
  id: string
  layout: SidebarLayout
  /** Beside the content. Otherwise the same panels open in a popover, and the saved layout waits for room. */
  docked: boolean
  /** On screen now, in either form */
  shown: boolean
  popover: RefObject<HTMLDivElement | null>
  /** The author pressed one of the two buttons that take each other's place */
  moveFocus: RefObject<boolean>
  update(patch: Partial<SidebarLayout>): void
  setPopoverOpen(open: boolean): void
  toggle(): void
}

/** Several controls open the one sidebar: the header button, the writing page's own and the command palette. */
export function usePluginSidebar({ space, stepAside }: { space: Space; /** Something on screen points at the header, so the content must not move */ stepAside: boolean }): SidebarState {
  const id = useId()
  const docked = useSidebarFits(space) && !stepAside
  const [layout, setLayout] = useState(() => readSidebarLayout())
  const latest = useRef(layout)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const popover = useRef<HTMLDivElement>(null)
  const moveFocus = useRef(false)
  const update = useCallback((patch: Partial<SidebarLayout>) => {
    latest.current = { ...latest.current, ...patch }
    writeSidebarLayout(latest.current)
    setLayout(latest.current)
  }, [])
  const toggle = useCallback(() => {
    if (docked) { update({ open: !latest.current.open }); return }
    const trigger = visibleToggle()
    if (!trigger || !popover.current) return
    placeMonitorPopover(trigger, popover.current, 'below-end', SIDEBAR_WIDTH)
    popover.current.togglePopover()
  }, [docked, update])
  useEffect(() => { if (docked) setPopoverOpen(false) }, [docked])
  const shown = docked ? layout.open : popoverOpen
  return useMemo(() => ({ id, layout, docked, shown, popover, moveFocus, update, setPopoverOpen, toggle }), [id, layout, docked, shown, update, toggle])
}

/** The writing page makes the header inert, so of the two buttons only one can take the focus */
const visibleToggle = () => [...document.querySelectorAll<HTMLElement>('[data-plugin-sidebar-toggle]')].find(button => !button.closest('[inert]') && button.checkVisibility())

export function PluginSidebarButton({ sidebar, className, text = false }: { sidebar: SidebarState; className: string; /** Beside other buttons with words */ text?: boolean }) {
  const m = useMessages(messages)
  const { id, docked, shown, popover, moveFocus, toggle } = sidebar
  return <button type="button" data-plugin-sidebar-toggle="" className={className} aria-label={m.pluginSidebar} title={m.pluginSidebar} aria-expanded={shown}
    {...(docked ? { onClick: () => { moveFocus.current = true; toggle() } } : {
      // The browser then closes it on a second press instead of closing and opening it again
      popoverTarget: id, 'aria-haspopup': 'dialog' as const,
      onClick: event => { if (popover.current) placeMonitorPopover(event.currentTarget, popover.current, 'below-end', SIDEBAR_WIDTH) },
    })}><SidebarIcon />{text ? m.plugins : null}</button>
}

function SidebarIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M6.25 3v10" /></svg>
}
function CollapseIcon() {
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="m10 4-4 4 4 4" /></svg>
}

/**
 * RFC 0067 §4.4: the plugin sidebar on the left edge. It takes real width, so it never covers the canvas, and collapsed it takes none.
 * Like the dock, it keeps a drag to itself until the pointer lifts.
 */
export function PluginSidebar({ sidebar, space, owner, suspended, children }: {
  sidebar: SidebarState
  space: Space
  /** The open project; a drag never outlives it */
  owner: string | undefined
  /** A full-screen editor covers the app */
  suspended: boolean
  children: ReactNode
}) {
  const m = useMessages(messages)
  const root = useRef<HTMLElement>(null)
  const { layout: { open, width }, docked, popover, moveFocus, update } = sidebar
  const max = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, sidebarRoom(space, useViewportWidth())))
  const resize = useEdgeResize({ edge: 'right', open: docked && open, owner, onCommit: width => update({ width: width ?? SIDEBAR_WIDTH }) })
  const shown = Math.min(resize.width ?? width, max)

  useLayoutEffect(() => {
    // The command palette collapses it too, and then only a focus that would be lost moves
    const lost = !open && !!root.current?.contains(document.activeElement)
    const asked = moveFocus.current
    moveFocus.current = false
    if (!docked || (!asked && !lost)) return
    if (open) root.current?.querySelector<HTMLElement>('.plugin-sidebar-collapse')?.focus()
    else visibleToggle()?.focus()
  }, [open, docked])
  useEffect(() => { if (suspended) popover.current?.hidePopover() }, [suspended, popover])
  useEffect(() => {
    if (docked) return
    const close = () => popover.current?.hidePopover()
    window.addEventListener('resize', close)
    return () => window.removeEventListener('resize', close)
  }, [docked, popover])

  if (!docked) return <MonitorPopover ref={popover} id={sidebar.id} label={m.plugins} className="plugin-sidebar-popover" onOpenChange={sidebar.setPopoverOpen}>{children}</MonitorPopover>
  return <aside ref={root} className={`plugin-sidebar${open ? '' : ' is-collapsed'}${resize.width === null ? '' : ' is-resizing'}`} style={{ width: open ? shown : 0 }} aria-label={m.plugins}>
    <div className="plugin-sidebar-clip">
      <div className="plugin-sidebar-surface" style={{ width: shown }}>
        <header className="plugin-sidebar-header">
          <h2>{m.plugins}</h2>
          <button type="button" className="plugin-sidebar-collapse" aria-label={m.pluginSidebarCollapse} title={m.pluginSidebarCollapse} aria-expanded={true}
            onClick={() => { moveFocus.current = true; update({ open: false }) }}><CollapseIcon /></button>
        </header>
        <div className="plugin-sidebar-panels">{children}</div>
      </div>
    </div>
    {open ? <div className="plugin-sidebar-resize" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={m.pluginSidebarResize} title={m.dockResizeHint}
      aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={max} aria-valuenow={shown} {...resize.handle({ width: shown, min: SIDEBAR_MIN_WIDTH, max })} /> : null}
  </aside>
}
