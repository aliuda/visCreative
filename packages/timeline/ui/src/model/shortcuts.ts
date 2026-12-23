import { nextShuttleRate, type MonitorRate } from './monitor-rate'

/** The parts of a DOM element the focus guard reads; plain objects stand in for elements in tests. */
export type KeyTarget = { isContentEditable?: boolean; closest?(selector: string): unknown }

// Range sliders, checkboxes and buttons take no text, so timeline shortcuts still work after clicking one.
const TEXT_ENTRY = 'input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'

/** True when keys typed at this target belong to a text field (timecode, inspector fields, track names, dialogs), not the timeline. */
export function isTextEntry(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false
  const element = target as KeyTarget
  if (element.isContentEditable) return true
  return typeof element.closest === 'function' && !!element.closest(TEXT_ENTRY)
}

// The editor itself is role="dialog" and so are its popovers; only a dialog nested in it with aria-modal takes the keyboard.
export const INNER_MODAL = '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]'

type ModalScope<T> = { querySelectorAll(selector: string): ArrayLike<T> }

/**
 * The modal dialog open inside the editor that contains `from`, or null; no timeline shortcut may act behind it. With
 * several open, the last in the document, which is drawn on top.
 */
export function innerModal<T = HTMLElement>(from: { closest(selector: string): ModalScope<T> | null } | null): T | null {
  const open = from?.closest('.vis-tl-editor')?.querySelectorAll(INNER_MODAL)
  return open?.[open.length - 1] ?? null
}

/**
 * Where Tab has to go to stay inside `scope` (the editor, or the modal open in it), or null when the browser's own move
 * stays inside. `stops` are the scope's focusable controls in order; without any, the scope itself keeps the focus.
 */
export function tabTarget<T extends { contains(other: T | null): boolean }>(scope: T, stops: readonly T[], active: T | null, backwards: boolean): T | null {
  const enter = backwards ? stops.at(-1) : stops[0]
  if (!enter) return scope
  if (active === scope || !scope.contains(active)) return enter
  return active === (backwards ? stops[0] : stops.at(-1)) ? enter : null
}

export type KeyInput = { key: string; code?: string; shiftKey?: boolean; altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean }

/**
 * Transport keys. L shuttles: from pause it plays at 1x, while playing it steps the monitoring rate 1x -> 2x -> 4x
 * (issue #35). K pauses and J pauses and rewinds one second per press; both return the monitoring rate to 1x
 * (resetRate). Comma and period step one frame like the arrow keys; with Shift every step is one second.
 */
export type TransportAction = { kind: 'toggle' } | { kind: 'shuttle' } | { kind: 'pause'; resetRate?: true } | { kind: 'step'; deltaMs: number; resetRate?: true }

export function transportAction(event: KeyInput, fps: number): TransportAction | null {
  if (event.altKey || event.ctrlKey || event.metaKey) return null
  const frame = 1000 / fps
  const step = (direction: -1 | 1): TransportAction => ({ kind: 'step', deltaMs: direction * (event.shiftKey ? 1000 : frame) })
  if (event.code === 'Space' || event.key === ' ') return { kind: 'toggle' }
  // Shift turns , and . into < and > on most layouts; the physical key still means the same step.
  if (event.key === 'ArrowLeft' || event.key === ',' || event.code === 'Comma') return step(-1)
  if (event.key === 'ArrowRight' || event.key === '.' || event.code === 'Period') return step(1)
  const key = event.key.toLowerCase()
  if (key === 'k') return { kind: 'pause', resetRate: true }
  if (key === 'l') return { kind: 'shuttle' }
  if (key === 'j') return { kind: 'step', deltaMs: -1000, resetRate: true }
  return null
}

/** The clock surface transport keys drive; AudioClock satisfies it */
export type TransportClock = {
  now(): number
  playing(): boolean
  play(): void
  pause(): void
  seek(ms: number): void
  rate(): number
  setRate(rate: MonitorRate): void
}

export function applyTransport(clock: TransportClock, action: TransportAction): void {
  if (action.kind === 'toggle') {
    if (clock.playing()) clock.pause()
    else clock.play()
  } else if (action.kind === 'shuttle') {
    clock.setRate(nextShuttleRate(clock.rate(), clock.playing()))
    clock.play()
  } else {
    clock.pause()
    if (action.resetRate) clock.setRate(1)
    if (action.kind === 'step') clock.seek(clock.now() + action.deltaMs)
  }
}

/** Issue #35 review keys: I marks In, O marks Out, Alt+X clears both. Callers apply the text-entry guard first. */
export type RangeAction = 'in' | 'out' | 'clear'

export function rangeAction(event: KeyInput): RangeAction | null {
  if (event.ctrlKey || event.metaKey) return null
  // Option+X types a symbol on macOS layouts, so Alt+X is matched by the physical key
  if (event.altKey) return event.code === 'KeyX' && !event.shiftKey ? 'clear' : null
  if (event.shiftKey) return null
  const key = event.key.toLowerCase()
  if (key === 'i') return 'in'
  if (key === 'o') return 'out'
  return null
}

type Focusable = { focus(options?: FocusOptions): void }

/**
 * Notice and banner actions unmount the button that was clicked, which drops focus to the body where Space and J/K/L
 * no longer reach the editor. Find the editor root before acting, then call the result to put focus back on it.
 */
export function focusEditor(from: { closest(selector: string): Focusable | null } | null): () => void {
  const root = from?.closest('.vis-tl-editor') ?? null
  return () => root?.focus({ preventScroll: true })
}

/**
 * Timeline copy or paste for Cmd/Ctrl+C and Cmd/Ctrl+V, or null when the browser should keep the key: typing in a text
 * field (timecode, inspector, track name) or with page text selected, so native copy and paste are never taken over.
 */
export function clipboardAction(event: KeyInput & { target?: unknown }, selectedText: string): 'copy' | 'paste' | null {
  if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return null
  if (isTextEntry(event.target) || selectedText) return null
  const key = event.key.toLowerCase()
  return key === 'c' ? 'copy' : key === 'v' ? 'paste' : null
}

/**
 * Issue #27: M adds a marker at the playhead. Plain M only, matched by key so other layouts keep their letter, and never
 * while typing (a marker label, timecode or track name takes the letter instead).
 */
export function markerShortcut(event: KeyInput & { target?: unknown }): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  if (isTextEntry(event.target)) return false
  return event.key.toLowerCase() === 'm'
}

/** RFC 0058 2.1 three-point and range commands */
export type EditCommand = 'insert' | 'overwrite' | 'lift' | 'extract'
/** RFC 0058 2.1 pointer tools; Select is the editor's ordinary dragging */
export type TrimTool = 'select' | 'roll' | 'slip' | 'slide'

const plainKey = (event: KeyInput & { target?: unknown }) => !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !isTextEntry(event.target)

// Punctuation moves between layouts, so the physical key counts too, but never when it types a letter there (AZERTY has
// M on Semicolon) and never on the Comma and Period keys, which step frames.
const punctuation = (event: KeyInput, key: string, code: string) =>
  event.code === code ? !/^[a-z]$/i.test(event.key) : event.key === key && event.code !== 'Comma' && event.code !== 'Period'

/** W inserts and D overwrites from the source monitor; ; lifts and ' extracts the sequence range. Never while typing. */
export function editCommand(event: KeyInput & { target?: unknown }): EditCommand | null {
  if (!plainKey(event)) return null
  const key = event.key.toLowerCase()
  if (key === 'w') return 'insert'
  if (key === 'd') return 'overwrite'
  if (punctuation(event, ';', 'Semicolon')) return 'lift'
  if (punctuation(event, "'", 'Quote')) return 'extract'
  return null
}

export function trimToolKey(event: KeyInput & { target?: unknown }): TrimTool | null {
  if (!plainKey(event)) return null
  const key = event.key.toLowerCase()
  return key === 'v' ? 'select' : key === 'n' ? 'roll' : key === 'y' ? 'slip' : key === 'u' ? 'slide' : null
}

export const SOURCE_MONITOR = '.vis-tl-source-monitor'

/**
 * True when a key belongs to the source monitor it was pressed in. The timeline listens on window before the monitor
 * sees the key, so it must let go of everything there except W and D, which put the source on the timeline, and undo and
 * redo: the focus stays in the monitor after W or D, and the monitor has no history of its own.
 */
export function sourceMonitorOwns(event: KeyInput & { target?: unknown }): boolean {
  const target = event.target as KeyTarget | null | undefined
  if (typeof target?.closest !== 'function' || !target.closest(SOURCE_MONITOR)) return false
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'z') return false
  const command = editCommand(event)
  return command !== 'insert' && command !== 'overwrite'
}
