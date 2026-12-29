/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { matchCommands } from '@vis/ui-kit'
import { canvasCommands, canvasZoomKey, EmptyShortcuts, formatShortcut, SHORTCUTS, ShortcutDialog, shortcutParts } from './shortcuts'

describe('Canvas shortcut list', () => {
  it('The empty canvas shows only the eight most common shortcuts; the full panel shows all items in four groups', () => {
    const common = SHORTCUTS.filter(shortcut => shortcut.common)
    expect(common.map(shortcut => shortcut.id)).toEqual(['pan-zoom', 'select', 'undo', 'clipboard', 'delete', 'preview', 'session-panel', 'board'])
    expect(new Set(SHORTCUTS.map(shortcut => shortcut.id)).size).toBe(SHORTCUTS.length)
    const empty = renderToStaticMarkup(createElement(EmptyShortcuts))
    const full = renderToStaticMarkup(createElement(ShortcutDialog, { onClose() {}, onRestoreFocus() {} }))
    for (const shortcut of SHORTCUTS) {
      expect(empty.includes(`<dt>${shortcut.label}</dt>`)).toBe(Boolean(shortcut.common))
      expect(full).toContain(`<dt>${shortcut.label}</dt>`)
    }
    for (const group of ['画布', '节点', '会话', '视图']) expect(full).toContain(`<h3>${group}</h3>`)
    expect(empty).toContain('pointer-events:none')
    expect(empty).not.toContain('<button')
  })

  it('Replace modifiers for the platform while preserving other keys', () => {
    expect(formatShortcut('Mod C / Mod ⇧ Z / Ctrl Y', true)).toBe('⌘ C / ⌘ ⇧ Z / Ctrl Y')
    expect(formatShortcut('Mod C / Mod ⇧ Z / Ctrl Y', false)).toBe('Ctrl C / Ctrl ⇧ Z / Ctrl Y')
  })

  it('draws keys as keycaps, leaves gestures as words and keeps the text unchanged', () => {
    const caps = (keys: string) => shortcutParts(keys).filter(part => part.key).map(part => part.text)
    expect(caps('⌘ C / ⌘ ⇧ Z / Ctrl Y')).toEqual(['⌘', 'C', '⌘', '⇧', 'Z', 'Ctrl', 'Y'])
    expect(caps('Drag empty canvas / two-finger scroll; pinch / ⌘ wheel')).toEqual(['⌘'])
    expect(caps('⌘ \\')).toEqual(['⌘', '\\'])
    for (const { keys } of SHORTCUTS) expect(shortcutParts(keys).map(part => part.text).join('')).toBe(keys)
  })

  it.each([
    ['README.md', '## Keyboard shortcuts', true],
    ['README.zh-CN.md', '## 快捷键', false],
  ] as const)('%s actions and keys match the full list item by item', (file, heading, english) => {
    const readme = readFileSync(new URL(`../../../../${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    const section = readme.split(`${heading}\n`)[1]?.split('\n## ')[0]
    expect(section).toBeDefined()
    const rows = section!.split('\n').filter(line => line.startsWith('| ')).slice(2)
    expect(rows).toEqual(SHORTCUTS.map(shortcut => `| ${english ? shortcut.labelEn : shortcut.label} | <kbd>${formatShortcut(english ? shortcut.keysEn ?? shortcut.keys : shortcut.keys, true)}</kbd> |`))
  })
})

describe('Canvas zoom keys', () => {
  const key = (key: string, init: Partial<KeyboardEvent> = {}) => canvasZoomKey({ key, code: '', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...init })
  it('zoom with the modifier of either platform and fit with Shift on the number keys', () => {
    for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
      expect(['=', '+', '-', '0'].map(name => key(name, mod))).toEqual(['in', 'in', 'out', 'reset'])
      expect(key('+', { ...mod, shiftKey: true })).toBe('in')
    }
    // Shift+1 types ! or 1, depending on the layout
    expect(key('!', { code: 'Digit1', shiftKey: true })).toBe('fit')
    expect(key('2', { code: 'Digit2', shiftKey: true })).toBe('fitSelection')
  })
  it('leave plain digits, other modifiers and input methods alone', () => {
    expect(key('1', { code: 'Digit1' })).toBeNull()
    expect(key('!', { code: 'Digit1', shiftKey: true, metaKey: true })).toBeNull()
    expect(key('=', { metaKey: true, ctrlKey: true })).toBeNull()
    expect(key('0', { ctrlKey: true, altKey: true })).toBeNull()
    expect(key('!', { code: 'Digit1', shiftKey: true, isComposing: true })).toBeNull()
  })
})

describe('Canvas commands', () => {
  const build = (locale: 'en' | 'zh-CN', count = 0, visible = true) => canvasCommands({
    tools: [{ id: 'image', label: 'x', icon: 'image', run() {} }, { id: 'organize', label: 'x', icon: 'organize', disabled: true, run() {} }],
    locale, visible: () => visible, zoom() {}, history: undefined, selection: { count, duplicate() {}, delete() {} },
  })
  it('are found by the label of either language in both languages', () => {
    for (const locale of ['en', 'zh-CN'] as const) for (const [en, zh, id] of [['Generate image', '生图', 'canvas.image'], ['Fit canvas', '适应画布', 'canvas.fit'], ['Duplicate', '创建副本', 'canvas.duplicate']] as const) {
      expect(matchCommands(build(locale), en, [])[0]!.id).toBe(id)
      expect(matchCommands(build(locale), zh, [])[0]!.id).toBe(id)
    }
  })
  it('need what their buttons need, and a canvas on screen', () => {
    const enabled = (...args: Parameters<typeof build>) => build(...args).filter(command => command.enabled!()).map(command => command.id)
    expect(enabled('en')).toEqual(['canvas.image', 'canvas.zoom-reset', 'canvas.fit'])
    expect(enabled('en', 1)).toEqual(['canvas.image', 'canvas.zoom-reset', 'canvas.fit', 'canvas.fit-selection', 'canvas.duplicate', 'canvas.delete'])
    expect(enabled('en', 1, false)).toEqual([])
    // Undo, redo and frames change the canvas, so a read-only role is not offered them
    expect(build('en').some(command => ['canvas.undo', 'canvas.redo', 'canvas.frame-selection'].includes(command.id))).toBe(false)
  })
})
