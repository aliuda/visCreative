import { afterEach, describe, expect, it, vi } from 'vitest'
import { activeScope, appCovered, COMMAND_SCOPE_ATTRIBUTE, commandText, COVERS_APP_ATTRIBUTE, createCommandRegistry, formatShortcut, isPaletteShortcut, matchCommands, modalBlocksPalette, type Command, type CommandScope } from './commands'
import { commandMessages, commandSynonyms } from './command-messages'

const command = (id: string, scope: CommandScope, label = id, keywords = ''): Command => ({ id, scope, label, keywords, run() {} })
const ids = (commands: readonly Command[]) => commands.map(item => item.id)

describe('command registry', () => {
  it('throws on a duplicate id and registers nothing of that batch', () => {
    const registry = createCommandRegistry()
    registry.register([command('canvas.fit', 'canvas')])
    expect(() => registry.register([command('canvas.new', 'canvas'), command('canvas.fit', 'global')])).toThrow('Command "canvas.fit" is already registered')
    expect(() => registry.register([command('twice', 'global'), command('twice', 'global')])).toThrow('"twice"')
    expect(ids(registry.list('canvas'))).toEqual(['canvas.fit'])
  })

  it('lists the scope first, then global, and frees the ids on removal', () => {
    const registry = createCommandRegistry()
    const remove = registry.register([command('settings', 'global'), command('split', 'timeline'), command('fit', 'canvas')])
    expect(ids(registry.list('timeline'))).toEqual(['split', 'settings'])
    expect(ids(registry.list('global'))).toEqual(['settings'])
    remove()
    registry.register([command('split', 'timeline')])
    // Removing twice must not take the new owner's command away
    remove()
    expect(ids(registry.list('timeline'))).toEqual(['split'])
  })

  it('tells subscribers about changes and keeps a list stable in between', () => {
    const registry = createCommandRegistry()
    const listener = vi.fn()
    const unsubscribe = registry.subscribe(listener)
    const remove = registry.register([command('a', 'global')])
    const before = registry.list('canvas')
    expect(registry.list('canvas')).toBe(before)
    remove()
    expect(listener).toHaveBeenCalledTimes(2)
    expect(registry.list('canvas')).not.toBe(before)
    unsubscribe()
    registry.register([command('b', 'global')])
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('takes the scope from the editor on top, and global when none is there', () => {
    const registry = createCommandRegistry()
    registry.register([command('settings', 'global')])
    expect(activeScope(registry)).toBe('global')
    registry.register([command('fit', 'canvas')])
    expect(activeScope(registry)).toBe('canvas')
    const close = registry.register([command('split', 'timeline')])
    expect(activeScope(registry)).toBe('timeline')
    close()
    expect(activeScope(registry)).toBe('canvas')
  })
})

describe('matchCommands', () => {
  const commands = [
    command('fit', 'canvas', 'Fit canvas', '适应画布, zoom to fit'),
    command('zoomIn', 'canvas', 'Zoom in on canvas', '放大画布, enlarge'),
    command('settings', 'global', 'Settings', '设置, preferences'),
    command('library', 'global', 'Library', '资产库, assets'),
  ]
  it('without a query shows the scope, then recent, then global, each once', () => {
    expect(ids(matchCommands(commands, '  ', ['library', 'gone', 'fit', 'library']))).toEqual(['fit', 'zoomIn', 'library', 'settings'])
  })
  it('finds a label or keyword part in either language, label first', () => {
    expect(ids(matchCommands(commands, 'ZOOM', []))).toEqual(['zoomIn', 'fit'])
    expect(ids(matchCommands(commands, '画布', []))).toEqual(['fit', 'zoomIn'])
    expect(ids(matchCommands(commands, 'prefer', []))).toEqual(['settings'])
    // Full-width letters, as an input method leaves them
    expect(ids(matchCommands(commands, 'ｆｉｔ', []))).toEqual(['fit'])
  })
  it('falls back to letters in order, within one phrase', () => {
    expect(ids(matchCommands(commands, 'zmcv', []))).toEqual(['zoomIn'])
    expect(ids(matchCommands(commands, 'zoom canvas', []))).toEqual(['zoomIn'])
    expect(ids(matchCommands(commands, 'zoom enlarge', []))).toEqual([])
    expect(matchCommands(commands, 'xyz', [])).toEqual([])
  })
})

describe('shortcuts', () => {
  const key = (init: Partial<KeyboardEvent>) => ({ key: 'k', code: 'KeyK', keyCode: 75, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...init }) as KeyboardEvent
  it('is Cmd+K only on macOS and Ctrl+K only elsewhere', () => {
    expect(isPaletteShortcut(key({ metaKey: true }), true)).toBe(true)
    expect(isPaletteShortcut(key({ ctrlKey: true }), true)).toBe(false)
    expect(isPaletteShortcut(key({ ctrlKey: true, metaKey: true }), true)).toBe(false)
    expect(isPaletteShortcut(key({ ctrlKey: true }), false)).toBe(true)
    expect(isPaletteShortcut(key({ metaKey: true }), false)).toBe(false)
  })
  it('leaves other modifiers, input methods and other Latin layouts alone', () => {
    for (const init of [{ shiftKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }, { key: 't' }]) expect(isPaletteShortcut(key({ ctrlKey: true, ...init }), false)).toBe(false)
    expect(isPaletteShortcut(key({ ctrlKey: true, key: 'л' }), false)).toBe(true)
  })
  it('writes the modifier of the platform', () => {
    expect(formatShortcut('Mod ⇧ Z', true)).toBe('⌘ ⇧ Z')
    expect(formatShortcut('Mod K', false)).toBe('Ctrl K')
  })
})

describe('an editor beside a panel that stays usable', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  /** Only what the two checks read: which attributes an on-screen element has */
  const show = (...attributes: string[]) => {
    const element = { checkVisibility: () => true, classList: { contains: () => false }, matches: (selector: string) => attributes.some(name => selector.includes(`[${name}`)), querySelector: () => null }
    vi.stubGlobal('document', { querySelectorAll: (selector: string) => element.matches(selector) ? [element] : [] })
  }
  it('covers the app without being modal, and leaves the palette to its commands', () => {
    show(COVERS_APP_ATTRIBUTE, COMMAND_SCOPE_ATTRIBUTE)
    expect([appCovered(), modalBlocksPalette()]).toEqual([true, false])
    // Embedded in a page, the same editor covers nothing
    show(COMMAND_SCOPE_ATTRIBUTE)
    expect([appCovered(), modalBlocksPalette()]).toEqual([false, false])
    show('aria-modal')
    expect([appCovered(), modalBlocksPalette()]).toEqual([true, true])
  })
})

describe('bilingual text', () => {
  it('labels in the current language and finds the other one', () => {
    expect(commandText(commandMessages, 'palette', 'en', 'k, 面板')).toEqual({ label: 'Command palette', keywords: '命令面板, k, 面板' })
    expect(commandText(commandMessages, 'palette', 'zh-CN')).toEqual({ label: '命令面板', keywords: 'Command palette' })
  })
  it('has synonyms in both languages', () => {
    for (const words of Object.values(commandSynonyms)) {
      expect(words).toMatch(/[a-z0-9]/i)
      expect(words).toMatch(/\p{Script=Han}/u)
    }
  })
})
