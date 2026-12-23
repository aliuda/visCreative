import { LocaleProvider, messagesFor, type Locale } from '@vis/ui-kit'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { CanvasHistoryControls } from './CanvasHistoryControls'
import { historyKeys, historyMessages } from './history-messages'

const render = (locale: Locale) => renderToStaticMarkup(createElement(LocaleProvider, {
  locale, setLocale: () => {}, children: createElement(CanvasHistoryControls, { history: { undo: vi.fn(), redo: vi.fn() } }),
}))

describe('canvas undo and redo buttons', () => {
  it.each([['en', 'Undo', 'Redo'], ['zh-CN', '撤销', '重做']] as const)('names both buttons in %s and never disables them', (locale, undo, redo) => {
    const html = render(locale)
    expect(html).toContain(`aria-label="${undo}"`)
    expect(html).toContain(`aria-label="${redo}"`)
    expect(html).not.toContain('disabled')
  })

  it('sits at the top left as an obstacle that prompt panels and toolbars avoid', () => {
    const html = render('en')
    expect(html).toContain('data-canvas-obstacle="top"')
    expect(html).toMatch(/class="[^"]*vis-canvas-history[^"]*top left/)
  })

  it('writes the shortcuts the way each platform does', () => {
    const mac = historyKeys(true)
    const other = historyKeys(false)
    expect([mac.undoAria, mac.redoAria, other.undoAria, other.redoAria]).toEqual(['Meta+Z', 'Meta+Shift+Z', 'Control+Z', 'Control+Shift+Z'])
    const [en, zh] = [messagesFor(historyMessages, 'en'), messagesFor(historyMessages, 'zh-CN')]
    expect([en.undoTitle(mac.undo), en.redoTitle(mac.redo)]).toEqual(['Undo (⌘Z)', 'Redo (⌘⇧Z)'])
    expect([en.undoTitle(other.undo), en.redoTitle(other.redo)]).toEqual(['Undo (Ctrl+Z)', 'Redo (Ctrl+Shift+Z)'])
    expect([zh.undoTitle(mac.undo), zh.redoTitle(other.redo)]).toEqual(['撤销（⌘Z）', '重做（Ctrl+Shift+Z）'])
  })
})
