import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { LOCALES, messagesFor, type Dictionary, type Locale, type Messages } from './i18n'

// RFC 0060: the actions the command palette can run. Editors register what they already offer; nothing here knows them.
export type CommandScope = 'global' | 'canvas' | 'timeline' | 'writing'
export type Command = {
  id: string
  scope: CommandScope
  /** In the current language */
  label: string
  /** The other language's label, then synonyms, separated by commas */
  keywords: string
  /** 'Mod K' format, shown through formatShortcut */
  shortcut?: string
  /** Read when the palette opens and again right before running */
  enabled?(): boolean
  run(): void
}
export interface CommandRegistry {
  /** Throws on a duplicate id and then registers none of them; returns the way to remove them again */
  register(commands: readonly Command[]): () => void
  /** That scope, then global. The same array until something is registered or removed. */
  list(scope: CommandScope): readonly Command[]
  subscribe(listener: () => void): () => void
}

export function createCommandRegistry(): CommandRegistry {
  const commands = new Map<string, Command>()
  const listeners = new Set<() => void>()
  const lists = new Map<CommandScope, readonly Command[]>()
  const changed = () => { lists.clear(); for (const listener of [...listeners]) listener() }
  return {
    register(added) {
      const ids = new Set<string>()
      for (const { id } of added) {
        if (commands.has(id) || ids.has(id)) throw new Error(`Command "${id}" is already registered`)
        ids.add(id)
      }
      for (const command of added) commands.set(command.id, command)
      if (added.length) changed()
      let active = true
      return () => {
        if (!active) return
        active = false
        for (const id of ids) commands.delete(id)
        if (ids.size) changed()
      }
    },
    list(scope) {
      let list = lists.get(scope)
      if (!list) {
        const all = [...commands.values()]
        list = [...(scope === 'global' ? [] : all.filter(command => command.scope === scope)), ...all.filter(command => command.scope === 'global')]
        lists.set(scope, list)
      }
      return list
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/** The view the author is in: a full-screen editor covers the canvas, and a view with nothing registered is not on screen */
export function activeScope(registry: CommandRegistry): CommandScope {
  return (['timeline', 'writing', 'canvas'] as const).find(scope => registry.list(scope).some(command => command.scope === scope)) ?? 'global'
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
function lettersInOrder(text: string, query: string): boolean {
  let from = 0
  for (const letter of query) {
    if (letter === ' ') continue
    const at = text.indexOf(letter, from)
    if (at < 0) return false
    from = at + letter.length
  }
  return true
}

/** Lower is better; Infinity is no match. Letters in order must fall inside one phrase, or long keywords match anything. */
function rank(command: Command, query: string): number {
  const label = normalize(command.label)
  if (label.startsWith(query)) return 0
  if (label.includes(query)) return 1
  const keywords = normalize(command.keywords)
  if (keywords.includes(query)) return 2
  if (lettersInOrder(label, query)) return 3
  return keywords.split(',').some(phrase => lettersInOrder(phrase, query)) ? 4 : Infinity
}

/** `commands` is one list(scope). Without a query: that scope, then the recent ones, then the other global commands. */
export function matchCommands(commands: readonly Command[], query: string, recent: readonly string[]): readonly Command[] {
  const wanted = normalize(query)
  if (!wanted) {
    const global = commands.filter(command => command.scope === 'global')
    const used = [...new Set(recent)].flatMap(id => global.find(command => command.id === id) ?? [])
    return [...commands.filter(command => command.scope !== 'global'), ...used, ...global.filter(command => !used.includes(command))]
  }
  return commands.map(command => ({ command, rank: rank(command, wanted) }))
    .filter(entry => entry.rank < Infinity).sort((a, b) => a.rank - b.rank).map(entry => entry.command)
}

export const onMac = () => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

export function formatShortcut(keys: string, mac = onMac()) {
  return keys.replaceAll('Mod', mac ? '⌘' : 'Ctrl')
}

/** A key that belongs to an input method: it picks or drops a candidate and must do nothing else */
export const isComposingKey = (event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>) => event.isComposing || event.keyCode === 229

/** Cmd+K on macOS, where Ctrl+K deletes to the end of the line in every text field; Ctrl+K elsewhere */
export function isPaletteShortcut(event: KeyboardEvent, mac: boolean): boolean {
  if (isComposingKey(event) || event.shiftKey || event.altKey) return false
  if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return false
  // The physical key counts only when the layout types no Latin letter, so Dvorak keeps its own K
  return /^[a-z]$/i.test(event.key) ? event.key.toLowerCase() === 'k' : event.code === 'KeyK'
}

/** Marks the part of a full-screen editor that registers commands; without it, an aria-modal surface blocks the palette */
export const COMMAND_SCOPE_ATTRIBUTE = 'data-command-scope'
/** Marks a full-screen editor that is not modal because a panel stays usable beside it; the app behind it is still covered */
export const COVERS_APP_ATTRIBUTE = 'data-covers-app'

const visibleModals = () => typeof document === 'undefined' ? []
  : [...document.querySelectorAll<HTMLElement>(`dialog:modal, [aria-modal="true"], [${COVERS_APP_ATTRIBUTE}]`)].filter(element => element.checkVisibility())

/** True while the palette is open: window capture listeners must then leave every key to it */
export const isPaletteOpen = () => typeof document !== 'undefined' && document.querySelector('dialog.vis-command-palette[open]') !== null

/** A dialog, or a full-screen editor without commands of its own, has the keyboard */
export function modalBlocksPalette(): boolean {
  const marker = `[${COMMAND_SCOPE_ATTRIBUTE}]`
  return visibleModals().some(element => !element.matches(marker) && !element.querySelector(marker))
}

/** A dialog or full-screen editor covers the app, so an action on what lies behind it would run out of sight */
export const appCovered = () => visibleModals().some(element => !element.classList.contains('vis-command-palette'))

type TextKey<T extends Messages> = { [K in keyof T]: T[K] extends string ? K : never }[keyof T]

/** Label in the current language, findable by every other language's label and the synonyms */
export function commandText<T extends Messages>(dictionary: Dictionary<T>, key: TextKey<T>, locale: Locale, synonyms = ''): Pick<Command, 'label' | 'keywords'> {
  // Some copy carries a trailing space for the count that follows it on a button
  const text = (language: Locale) => (messagesFor(dictionary, language)[key] as string).trim()
  return { label: text(locale), keywords: [...LOCALES.filter(language => language !== locale).map(text), synonyms].filter(Boolean).join(', ') }
}

export const CommandRegistryContext = createContext<CommandRegistry | null>(null)

/**
 * Registers a component's commands while it is mounted. They always run the closures of the latest render; only a change
 * of ids or copy registers them again. Without a registry, as in an isolated test, this does nothing.
 */
export function useCommands(commands: readonly Command[], own?: CommandRegistry): void {
  const context = useContext(CommandRegistryContext)
  const registry = own ?? context
  const latest = useRef(commands)
  useLayoutEffect(() => { latest.current = commands })
  const copy = JSON.stringify(commands.map(command => [command.id, command.scope, command.label, command.keywords, command.shortcut]))
  // A layout effect: React runs every cleanup of a commit first, so a view can hand its ids over to the next one
  useLayoutEffect(() => {
    if (!registry) return
    const current = (id: string) => latest.current.find(command => command.id === id)
    return registry.register(commands.map(command => ({
      ...command,
      enabled: () => { const live = current(command.id); return !!live && (live.enabled?.() ?? true) },
      run: () => current(command.id)?.run(),
    })))
  }, [registry, copy])
}
