import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

export type DockTab = 'library' | 'sessions'
/** width is one pane's custom width; null follows the default for the window. split is a wish: it shows only where it fits. */
export type DockLayout = { open: boolean; tab: DockTab; width: number | null; split: boolean }

export const DOCK_MIN_WIDTH = 320
export const DOCK_MAX_WIDTH = 560
export const DOCK_RAIL_WIDTH = 44
export const DOCK_SPLIT_MIN_VIEWPORT = 1520
export const CANVAS_MIN_WIDTH = 720
/** The board and a written work reflow, so the dock stays beside them where it would already float over the canvas. */
export const PAGE_MIN_WIDTH = 480
/** The Team inbox beside the dock (.app-team-panel in app.css) takes its room from the same canvas. */
export const TEAM_PANEL_WIDTH = 340

const DEFAULT_LAYOUT: DockLayout = { open: true, tab: 'sessions', width: null, split: false }
type DockStorage = Pick<Storage, 'getItem' | 'setItem'>
const storageKey = (projectId: string) => `vis.dock.${projectId}`
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const paneWidth = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? clamp(Math.round(value), DOCK_MIN_WIDTH, DOCK_MAX_WIDTH) : null

export function readDockLayout(projectId: string | undefined, storage?: DockStorage): DockLayout {
  if (!projectId) return DEFAULT_LAYOUT
  try {
    const store = storage ?? globalThis.localStorage
    const saved = store.getItem(storageKey(projectId))
    if (saved === null) return legacyLayout(projectId, store)
    const value = JSON.parse(saved)
    return { open: value.open !== false, tab: value.tab === 'library' ? 'library' : 'sessions', width: paneWidth(value.width), split: value.split === true }
  } catch { return DEFAULT_LAYOUT }
}

/** Before the dock, Library open state was saved per project, and the session panel's width and collapse once for all of them. */
function legacyLayout(projectId: string, store: DockStorage): DockLayout {
  const libraryOpen = JSON.parse(store.getItem(`vis.library.${projectId}`) ?? '{}')?.open === true
  const width = Number(store.getItem('vis.session.width') ?? NaN)
  return {
    ...DEFAULT_LAYOUT,
    open: libraryOpen || store.getItem('vis.session.collapsed') !== 'true',
    tab: libraryOpen ? 'library' : 'sessions',
    // 400 was written for everyone on first load, so it says nothing about what the author chose
    width: width === 400 ? null : paneWidth(width),
  }
}

export function writeDockLayout(projectId: string, layout: DockLayout, storage?: DockStorage): void {
  try { (storage ?? globalThis.localStorage).setItem(storageKey(projectId), JSON.stringify(layout)) } catch { /* Preferences are optional in private browser sessions. */ }
}

export type DockMetrics = {
  split: boolean
  /** Narrower than the content's minimum plus the smallest dock: the open dock floats over the content and only its rail takes room */
  overlay: boolean
  pane: number
  maxPane: number
  total: number
}

export const splitFits = (viewport: number, reserved = 0) => viewport - reserved >= DOCK_SPLIT_MIN_VIEWPORT

/** reserved: width other side panels already take from the canvas. contentMin decides only when the dock floats, so its width is the same on every page. */
export function dockMetrics(layout: Pick<DockLayout, 'width' | 'split'>, viewport: number, reserved = 0, contentMin = CANVAS_MIN_WIDTH): DockMetrics {
  const split = layout.split && splitFits(viewport, reserved)
  const panes = split ? 2 : 1
  const overlay = viewport < contentMin + DOCK_MIN_WIDTH
  // Beside a page, or with the Team inbox also open, a small window cannot keep both minimums, so the dock stops at its own
  const room = overlay ? viewport - DOCK_RAIL_WIDTH : Math.max(DOCK_MIN_WIDTH, Math.floor((viewport - reserved - CANVAS_MIN_WIDTH) / panes))
  const maxPane = Math.min(DOCK_MAX_WIDTH, room)
  const pane = Math.min(layout.width ?? (viewport >= 1440 ? 400 : 360), maxPane)
  return { split, overlay, pane, maxPane, total: pane * panes }
}

/** How the canvas controls arrange themselves in what a floating dock leaves in view: each step adds to the ones before it. */
const ROOM = [['compact', 725], ['tight', 486], ['slim', 340], ['minimal', 220], ['none', 160]] as const

/**
 * What an open floating dock does to the canvas. Other side panels sit between the two, so the dock covers those first and only the
 * rest of it reaches the canvas; `room` follows the width that is really in view, whichever of them took it.
 */
export function canvasUnderDock(total: number, viewport: number, reserved = 0): { inset: number; room: string } {
  const visible = viewport - Math.max(total, DOCK_RAIL_WIDTH + reserved)
  return { inset: Math.max(0, total - DOCK_RAIL_WIDTH - reserved), room: ROOM.filter(([, below]) => visible < below).map(([name]) => name).join(' ') }
}

/** The plugin sidebar on the left edge (RFC 0067 §4.4) */
export const SIDEBAR_MIN_WIDTH = 240
export const SIDEBAR_MAX_WIDTH = 420
export const SIDEBAR_WIDTH = 280

type SidebarSpace = { dock: Pick<DockLayout, 'open' | 'width' | 'split'>; reserved: number; contentMin: number | undefined }
/**
 * What the right dock and the content's own minimum leave for the plugin sidebar. The dock is sized first, by its own rules.
 * Beside an open dock that floats there is nothing to give: it covers part of the canvas already.
 */
export function sidebarRoom({ dock, reserved, contentMin = CANVAS_MIN_WIDTH }: SidebarSpace, viewport: number): number {
  const { overlay, total } = dockMetrics(dock, viewport, reserved, contentMin)
  if (dock.open && overlay) return 0
  return Math.max(0, viewport - (dock.open ? total : DOCK_RAIL_WIDTH) - reserved - contentMin)
}

const onResize = (listener: () => void) => {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}
export const useViewportWidth = () => useSyncExternalStore(onResize, () => window.innerWidth)
/** Renders its caller only when the answer changes, not on every pixel of a window resize. */
export const useSplitFits = (reserved: number) => useSyncExternalStore(onResize, () => splitFits(window.innerWidth, reserved))

export const useSidebarFits = (space: SidebarSpace) => useSyncExternalStore(onResize, () => sidebarRoom(space, window.innerWidth) >= SIDEBAR_MIN_WIDTH)

/** The project this page is about to open, in the order space.ts picks it, so a cold start does not flash another layout. */
function startingProject(): string | undefined {
  try { return new URLSearchParams(location.search).get('space') ?? localStorage.getItem('vis.project') ?? undefined } catch { return undefined }
}

/**
 * The dock of the open project. Until the first project is known the page already shows the dock of the one it expects, and the
 * author can use it: opening keeps those changes, so that finding the project does not take them back.
 */
export type DockState = {
  projectId: string | undefined
  layout: DockLayout
  opening: { expected: string | undefined; early: Partial<DockLayout> } | null
  /** The layout holds early changes that no storage has yet */
  unsaved: boolean
}

export function startDock(projectId: string | undefined, expected: string | undefined, storage?: DockStorage): DockState {
  return { projectId, layout: readDockLayout(projectId ?? expected, storage), opening: projectId ? null : { expected: expected || undefined, early: {} }, unsaved: false }
}

/** Another project is open now. Early changes go to the project they were made for, or to the first one if none was expected. */
export function openDock(state: DockState, projectId: string | undefined, storage?: DockStorage): DockState {
  const layout = readDockLayout(projectId, storage)
  const { expected, early } = state.opening ?? { expected: undefined, early: {} }
  if (!projectId || !Object.keys(early).length || (expected && expected !== projectId)) return { projectId, layout, opening: null, unsaved: false }
  return { projectId, layout: { ...layout, ...early }, opening: null, unsaved: true }
}

export function changeDock(state: DockState, patch: Partial<DockLayout>): DockState {
  const { projectId, opening } = state
  return { projectId, layout: { ...state.layout, ...patch }, opening: opening && { ...opening, early: { ...opening.early, ...patch } }, unsaved: false }
}

/** Also returns whose layout it is: the open project, or the one expected while the page finds it. */
export function useDockLayout(projectId: string | undefined): [DockLayout, (patch: Partial<DockLayout>) => void, string | undefined] {
  const [stored, setStored] = useState(() => startDock(projectId, startingProject()))
  let current = stored
  if (stored.projectId !== projectId) {
    // Read while rendering, so a project never shows one frame of the previous project's dock
    current = openDock(stored, projectId)
    setStored(current)
  }
  // In the commit itself: a change right after it writes the storage at once and must not be overwritten by this older layout
  useLayoutEffect(() => { if (current.unsaved && current.projectId) writeDockLayout(current.projectId, current.layout) }, [current])
  // Callbacks that awaited a project switch act on the project now open, not on the one they were created for
  const latest = useRef(current)
  latest.current = current
  const update = useCallback((patch: Partial<DockLayout>) => {
    const next = changeDock(latest.current, patch)
    latest.current = next
    if (next.projectId) writeDockLayout(next.projectId, next.layout)
    setStored(next)
  }, [])
  return [current.layout, update, current.projectId ?? current.opening?.expected]
}
