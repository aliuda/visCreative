import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider, type Locale } from '@vis/ui-kit'
import { describe, expect, it } from 'vitest'
import { NoSession } from './SelectionActions'

const render = (locale: Locale, open?: () => void) => renderToStaticMarkup(createElement(LocaleProvider, { locale, setLocale() {}, children: createElement(NoSession, { open }) }))

describe('the hint that no session is open', () => {
  it('leads to the sessions where the host has a panel, and only explains elsewhere', () => {
    for (const [locale, text] of [['en', 'Open an Agent session first'], ['zh-CN', '请先打开一个 Agent 会话']] as const) {
      expect(render(locale, () => {})).toBe(`<button type="button" class="vis-writing-hint">${text}</button>`)
      expect(render(locale)).toBe(`<span class="vis-writing-hint">${text}</span>`)
    }
  })
})
