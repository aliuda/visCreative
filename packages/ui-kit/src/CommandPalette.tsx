import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { commandMessages } from './command-messages'
import { activeScope, CommandRegistryContext, createCommandRegistry, formatShortcut, isComposingKey, isPaletteShortcut, matchCommands, modalBlocksPalette, onMac, type Command, type CommandRegistry, type CommandScope } from './commands'
import { messagesFor, useMessages } from './i18n'

const RECENT_KEY = 'vis.palette.recent'
const RECENT_LIMIT = 5
function readRecent(): readonly string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(saved) ? saved.filter(id => typeof id === 'string').slice(0, RECENT_LIMIT) : []
  } catch { return [] }
}
function remember(id: string) {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...readRecent().filter(other => other !== id)].slice(0, RECENT_LIMIT))) } catch { /* Preference storage unavailable */ }
}

/** Where the text selection of a contenteditable starts and ends, in characters: its nodes may be drawn again meanwhile */
function caretIn(host: Element | null): { start: number; end: number } | null {
  const selection = getSelection()
  if (!(host instanceof HTMLElement) || !host.isContentEditable || !selection?.rangeCount) return null
  const range = selection.getRangeAt(0)
  if (!host.contains(range.commonAncestorContainer)) return null
  const before = document.createRange()
  before.selectNodeContents(host)
  before.setEnd(range.startContainer, range.startOffset)
  const start = before.toString().length
  return { start, end: start + range.toString().length }
}
function placeCaret(host: HTMLElement, caret: { start: number; end: number }) {
  const range = document.createRange()
  range.selectNodeContents(host)
  range.collapse(false)
  const point = (offset: number, set: (node: Node, at: number) => void) => {
    const texts = document.createTreeWalker(host, NodeFilter.SHOW_TEXT)
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const length = node.nodeValue!.length
      if (offset <= length) { set(node, offset); return }
      offset -= length
    }
  }
  point(caret.start, (node, at) => range.setStart(node, at))
  point(caret.end, (node, at) => range.setEnd(node, at))
  getSelection()?.removeAllRanges()
  getSelection()?.addRange(range)
}

/** A field removed during its save never becomes editable again, so the wait for it has to end by itself */
export const RETURN_FOCUS_LIMIT_MS = 5000
/**
 * Gives a contenteditable its focus and caret back. A field that saves on blur can be read only until the save returns, and
 * cannot take the focus before that, so wait for it unless the author goes elsewhere first. Returns how to stop waiting;
 * `onStop` runs once when a wait ends, for whatever reason.
 */
export function returnFocus(target: HTMLElement, caret: { start: number; end: number } | null, onStop: () => void): (() => void) | null {
  target.focus({ preventScroll: true })
  if (!caret) return null
  if (target.isContentEditable) {
    // A field that saved on blur drew its text again: it has the focus, but typing would go nowhere without a caret
    if (!caretIn(target)) placeCaret(target, caret)
    return null
  }
  const stop = () => {
    observer.disconnect()
    clearTimeout(limit)
    window.removeEventListener('pointerdown', stop, true)
    window.removeEventListener('focusin', onFocusIn, true)
    onStop()
  }
  // The focus may be back on the page by the time the save returns, as after a dialog, so where it is then says too little
  const onFocusIn = (event: FocusEvent) => { if (!target.contains(event.target as Node | null)) stop() }
  const observer = new MutationObserver(() => {
    if (!target.isContentEditable) return
    stop()
    if (!target.isConnected || (document.activeElement && document.activeElement !== document.body)) return
    target.focus({ preventScroll: true })
    // The browser starts a field that became editable again at its first character
    placeCaret(target, caret)
  })
  observer.observe(target, { attributes: true, attributeFilter: ['contenteditable'] })
  window.addEventListener('pointerdown', stop, true)
  window.addEventListener('focusin', onFocusIn, true)
  const limit = setTimeout(stop, RETURN_FOCUS_LIMIT_MS)
  return stop
}

export type PaletteKey = { move: number } | 'run' | 'close' | 'trap' | null
/** What a key does in the palette; null leaves it to the text field. The keys of an input method never do anything. */
export function paletteKey(event: Pick<KeyboardEvent, 'key' | 'isComposing' | 'keyCode' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): PaletteKey {
  if (isComposingKey(event)) return null
  if (event.key === 'Escape') return 'close'
  // The input is the only stop, so Tab would leave the page
  if (event.key === 'Tab') return 'trap'
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  if (event.key === 'Enter') return 'run'
  return event.key === 'ArrowDown' ? { move: 1 } : event.key === 'ArrowUp' ? { move: -1 } : null
}

type Copy = ReturnType<typeof messagesFor<(typeof commandMessages)['zh-CN']>>
export type PaletteGroup = { label: string | null; commands: readonly Command[] }
type KeyHandler = (event: KeyboardEvent) => void

/** A search answers with everything it found, even what cannot run now; the full list offers only what can */
export function paletteGroups(commands: readonly Command[], { query, recent, available, scope, copy }: { query: string; recent: readonly string[]; available: ReadonlySet<string>; scope: CommandScope; copy: Copy }): PaletteGroup[] {
  const matches = matchCommands(commands, query, recent)
  if (query.trim()) return matches.length ? [{ label: null, commands: matches }] : []
  const shown = matches.filter(command => available.has(command.id))
  const global = shown.filter(command => command.scope === 'global')
  return [
    { label: scope === 'timeline' ? copy.groupTimeline : scope === 'writing' ? copy.groupWriting : copy.groupCanvas, commands: shown.filter(command => command.scope !== 'global') },
    { label: copy.groupRecent, commands: global.filter(command => recent.includes(command.id)) },
    { label: copy.groupGlobal, commands: global.filter(command => !recent.includes(command.id)) },
  ].filter(group => group.commands.length)
}

/** The listbox under the search field, or the note that nothing matches. The input points at the active option by id. */
export function PaletteList({ id, groups, active, available, copy, onPoint, onChoose }: {
  id: string; groups: readonly PaletteGroup[]; active: Command | undefined; available: ReadonlySet<string>; copy: Copy
  onPoint(command: Command): void; onChoose(command: Command): void
}) {
  const row = (command: Command) => <div key={command.id} id={`${id}-${command.id}`} role="option" aria-selected={command === active} aria-disabled={!available.has(command.id) || undefined}
    title={available.has(command.id) ? undefined : copy.unavailable} className="vis-command-row" onPointerMove={() => { if (command !== active) onPoint(command) }} onClick={() => onChoose(command)}>
    <span>{command.label}</span>{command.shortcut ? <kbd>{formatShortcut(command.shortcut)}</kbd> : null}
  </div>
  return <>
    <div id={`${id}-list`} role="listbox" aria-label={copy.palette} className="vis-command-list">
      {groups.map(group => group.label
        ? <div key={group.label} role="group" aria-label={group.label}><div className="vis-command-group" aria-hidden="true">{group.label}</div>{group.commands.map(row)}</div>
        : group.commands.map(row))}
    </div>
    {groups.length ? null : <p className="vis-command-empty" role="status">{copy.empty}</p>}
  </>
}

/** Mounted while open. `onClose` receives the chosen command, which the host runs once the dialog has gone. */
export function CommandPalette({ registry, scope, onClose, keys }: { registry: CommandRegistry; scope: CommandScope; onClose(command?: Command): void; keys?: RefObject<KeyHandler | null> }) {
  const m = useMessages(commandMessages)
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [chosen, setChosen] = useState<string | null>(null)
  const [recent] = useState(readRecent)
  const list = () => registry.list(scope)
  const commands = useSyncExternalStore(registry.subscribe, list, list)
  // Read once per opening and again after a refusal, so rows do not flicker while the app works underneath
  const [checked, recheck] = useState(0)
  const available = useMemo(() => new Set(commands.filter(command => command.enabled?.() ?? true).map(command => command.id)), [commands, checked])
  const groups = useMemo(() => paletteGroups(commands, { query, recent, available, scope, copy: m }), [commands, query, recent, available, scope, m])
  const rows = groups.flatMap(group => group.commands)
  const active = rows.find(command => command.id === chosen) ?? rows.find(command => available.has(command.id)) ?? rows[0]
  const optionId = (command: Command) => `${id}-${command.id}`

  useLayoutEffect(() => {
    dialog.current!.showModal()
    input.current?.focus()
  }, [])
  useLayoutEffect(() => {
    if (active) document.getElementById(optionId(active))?.scrollIntoView({ block: 'nearest' })
  }, [active?.id])

  const choose = (command: Command | undefined) => {
    if (!command) return
    if (command.enabled?.() ?? true) onClose(command)
    else { setChosen(command.id); recheck(count => count + 1) }
  }
  const onKey: KeyHandler = event => {
    const action = paletteKey(event)
    if (!action) return
    event.preventDefault()
    if (action === 'close') onClose()
    else if (action === 'run') { if (!event.repeat) choose(active) }
    else if (action !== 'trap' && rows.length) setChosen(rows[(rows.indexOf(active!) + action.move + rows.length) % rows.length]!.id)
  }
  useLayoutEffect(() => {
    if (!keys) return
    keys.current = onKey
    return () => { keys.current = null }
  })

  return <dialog ref={dialog} className="vis-dialog vis-command-palette" aria-label={m.palette} onCancel={event => { event.preventDefault(); onClose() }} onClose={() => onClose()}
    onMouseDown={event => {
      // The focus never leaves the input, whatever is pressed
      if (event.target !== input.current) event.preventDefault()
    }} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <input ref={input} type="text" role="combobox" aria-label={m.placeholder} placeholder={m.placeholder} aria-expanded="true" aria-autocomplete="list" aria-controls={`${id}-list`}
      aria-activedescendant={active ? optionId(active) : undefined} autoComplete="off" spellCheck={false} value={query} onChange={event => { setQuery(event.target.value); setChosen(null) }} />
    <PaletteList id={id} groups={groups} active={active} available={available} copy={m} onPoint={command => setChosen(command.id)} onChoose={choose} />
  </dialog>
}

/**
 * Provides the registry to the editors below, and the palette with its shortcut. Inside another provider it only passes
 * through, so a workspace can bring its own for hosts that have none.
 */
export function CommandPaletteProvider({ registry: given, children }: { registry?: CommandRegistry; children: ReactNode }) {
  const outer = useContext(CommandRegistryContext)
  const [own] = useState(createCommandRegistry)
  const registry = outer ?? given ?? own
  const nested = outer !== null
  const [scope, setScope] = useState<CommandScope | null>(null)
  const opened = useRef(false)
  const returnTo = useRef<Element | null>(null)
  const caret = useRef<{ start: number; end: number } | null>(null)
  const stopReturn = useRef<(() => void) | null>(null)
  const keys = useRef<KeyHandler | null>(null)
  useEffect(() => () => stopReturn.current?.(), [])
  useEffect(() => {
    if (nested) return
    // Registered once, before any editor or panel adds a capture listener of its own, so an open palette keeps every key
    const onKeyDown = (event: KeyboardEvent) => {
      if (opened.current) {
        event.stopImmediatePropagation()
        if (isPaletteShortcut(event, onMac())) event.preventDefault()
        else keys.current?.(event)
        return
      }
      if (!isPaletteShortcut(event, onMac())) return
      // Always claimed: browsers move the focus to their search field with it
      event.preventDefault()
      if (event.repeat || modalBlocksPalette()) return
      event.stopImmediatePropagation()
      stopReturn.current?.()
      returnTo.current = document.activeElement
      caret.current = caretIn(document.activeElement)
      opened.current = true
      setScope(activeScope(registry))
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [nested, registry])
  const close = (command?: Command) => {
    if (!opened.current) return
    opened.current = false
    // Closed by hand first: until it is, everything outside a modal dialog is inert and cannot take the focus
    document.querySelector<HTMLDialogElement>('dialog.vis-command-palette[open]')?.close()
    setScope(null)
    const target = returnTo.current
    returnTo.current = null
    if (target instanceof HTMLElement && target.isConnected && target !== document.body) {
      stopReturn.current = returnFocus(target, caret.current, () => { stopReturn.current = null })
    }
    // The app may have changed while the dialog was up, or because the focus moved
    if (!command || !(command.enabled?.() ?? true)) return
    remember(command.id)
    command.run()
  }
  return <CommandRegistryContext.Provider value={registry}>
    {children}
    {scope && !nested ? <CommandPalette registry={registry} scope={scope} keys={keys} onClose={close} /> : null}
  </CommandRegistryContext.Provider>
}
