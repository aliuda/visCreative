import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

let browser: Browser
let page: Page
let bundle: string

describe.skipIf(!existsSync(chromePath()))('Manuscript find field with an IME', () => {
  beforeAll(async () => {
    const result = await build({
      // Resolved from the writing package, so the panel and this harness share one copy of CodeMirror
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { EditorState } from '@codemirror/state'
        import { EditorView } from '@codemirror/view'
        import { search } from '@codemirror/search'
        import { LocaleProvider } from '@vis/ui-kit'
        import { FindPanel } from './search'
        const noop = () => {}
        const root = createRoot(document.getElementById('panel'))
        // The panel reads the editor state on every render, as the writing editor re-renders it on each update
        const render = () => root.render(createElement(LocaleProvider, { locale: 'en', setLocale: noop },
          createElement(FindPanel, { view, replacing: false, setReplacing: noop, locked: false, close: noop, replaceAll: async () => 0 })))
        const view = new EditorView({ parent: document.getElementById('editor'), state: EditorState.create({ doc: '浪花一朵朵，浪花拍岸。', extensions: [search(), EditorView.updateListener.of(() => render())] }) })
        flushSync(render)
      `, resolveDir: fileURLToPath(new URL('../../../../packages/writing/ui/src', import.meta.url)), loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)
  beforeEach(async () => {
    page = await browser.newPage()
    await page.setContent('<div id="editor"></div><div id="panel"></div>')
    await page.addScriptTag({ content: bundle })
  })

  it('does not search unconfirmed pinyin, then searches what the IME commits', async () => {
    const field = page.getByRole('textbox', { name: 'Find' })
    const status = page.locator('#vis-writing-find-status')
    await field.focus()
    const cdp = await page.context().newCDPSession(page)
    for (const text of ['l', 'la', 'lang']) await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    await expect.poll(() => field.inputValue()).toBe('lang')
    // The status stays quiet while composing instead of flashing "No results" for the raw pinyin
    expect(await status.textContent()).toBe('')
    await cdp.send('Input.insertText', { text: '浪' })
    await expect.poll(() => field.inputValue()).toBe('浪')
    await expect.poll(() => status.textContent()).toBe('1 of 2')
  })
})
