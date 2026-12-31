import { existsSync, readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

let browser: Browser
let page: Page
let bundle: string

const textarea = () => page.getByRole('textbox', { name: 'Message the Agent' })
const list = () => page.getByRole('listbox', { name: 'Canvas nodes', exact: true })
const options = () => list().getByRole('option')

describe.skipIf(!existsSync(chromePath()))('Composer @ references', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement, useRef, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { LocaleProvider } from '@vis/ui-kit'
        import { Composer } from '../../../../packages/workbench/ui/src/SessionPanel'
        const noop = () => {}
        const pixel = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
        window.calls = { refs: [], assets: [], sent: [], searches: [] }
        const version = id => ({ assetVersionId: 'ver-' + id, assetId: 'asset-' + id, version: 2, kind: 'image', mime: 'image/png', url: '' })
        const mood = { asset: version('mood'), name: 'moodboard.png' }
        const moon = { asset: version('moon'), name: 'moon.png' }
        // Distinct answers per query, so a stale answer is distinguishable from the current one
        const answers = { m: [moon, mood] }
        const search = async query => {
          window.calls.searches.push(query)
          await new Promise(resolve => setTimeout(resolve, window.searchDelay ?? 0))
          if (window.failSearch) throw new Error('Library unavailable')
          return { names: new Map([['img', 'hero-shot.png']]), assets: window.empty ? [] : answers[query] ?? [mood] }
        }
        function Harness() {
          const inputRef = useRef(null)
          window.composerCaret = () => {
            const selection = window.getSelection()
            if (!selection?.isCollapsed || !inputRef.current.element.contains(selection.focusNode)) return null
            // A contenteditable can split lines into separate nodes. Measure both offsets across the whole draft.
            const { linear, caret } = inputRef.current.getState()
            return [linear.length, caret]
          }
          const [text, setText] = useState('')
          const [sending, setSending] = useState(false)
          return createElement(Composer, { inputRef, text, onTextChange: setText, sending, onSendingChange: setSending,
            sessions: [{ sessionId: 'session', agentKind: 'example', activeTurnId: null }], openSessionId: 'session',
            attachments: [], skills: [], selectedSkills: [], refs: [], pendingAgentConfig: false,
            mentionNodes: window.empty ? [] : [{ nodeId: 'img', label: 'Image', detail: '', selected: false }, { nodeId: 'titled', label: 'Video', detail: '', selected: false, title: 'Rain street' }],
            resolveRef: nodeId => ({ kind: 'image', src: pixel, label: nodeId }), assetUrl: () => pixel, posterUrl: () => pixel,
            onSearchMentionAssets: search, onAddRef: id => window.calls.refs.push(id), onAddAssetRef: asset => window.calls.assets.push(asset.assetVersionId + ':' + asset.displayName),
            onSend: async body => { window.calls.sent.push(body) }, onResumeQueue: async () => {}, onStop: noop })
        }
        createRoot(document.getElementById('root')).render(createElement(LocaleProvider, { locale: 'en', setLocale: noop }, createElement(Harness)))
      `, resolveDir: import.meta.dirname, loader: 'ts' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
      plugins: [{ name: 'test-component-access', setup(builder) {
        builder.onLoad({ filter: /[/\\]SessionPanel\.tsx$/ }, args => ({ contents: readFileSync(args.path, 'utf8').replace('function Composer(', 'export function Composer('), loader: 'tsx' }))
      } }],
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async () => {
    page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle })
    await textarea().waitFor()
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  it('opens after unspaced Chinese, punctuation and the full-width at sign, but not inside an email address', async () => {
    for (const draft of ['参照@', 'use,@', '参照＠']) {
      await textarea().fill(draft)
      await list().waitFor()
      await expect.poll(() => options().count()).toBe(3)
      await page.keyboard.press('Escape')
    }
    await textarea().fill('me@example.com')
    await textarea().fill('use@')
    expect(await list().count()).toBe(0)
  })

  it('recomputes the mention when only the caret moves', async () => {
    await textarea().fill('use @Ima then more')
    expect(await list().count()).toBe(0)
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowLeft')
    await list().waitFor()
    await expect.poll(() => options().allTextContents()).toEqual(['@Imagehero-shot.png'])
    await page.keyboard.press('End')
    await expect.poll(() => list().count()).toBe(0)
  })

  it('keeps a dismissed list closed while the caret moves within the same @, and reopens on typing', async () => {
    await textarea().fill('参照@Ima')
    await list().waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => list().count()).toBe(0)
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await page.waitForTimeout(50)
    expect(await list().count()).toBe(0)
    await page.keyboard.press('End')
    await page.keyboard.type('g')
    await list().waitFor()
  })

  it('ends a dismissal when the caret leaves its @, so Enter on another @ never removes the first one', async () => {
    await textarea().fill('@Ima\n@Vid')
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    await page.keyboard.press('Escape')
    await expect.poll(() => list().count()).toBe(0)
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => options().allTextContents()).toEqual(['@Imagehero-shot.png'])
    // Set the caret explicitly so the test does not depend on platform-specific
    // end-of-text keyboard shortcuts, then make a type/delete pair to trigger
    // the same input path the composer uses for a real edit.
    await page.evaluate(() => {
      const input = document.querySelector<HTMLElement>('.vis-composer-editor')!
      input.focus()
      const range = document.createRange()
      range.selectNodeContents(input)
      range.collapse(false)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await page.keyboard.type('x')
    await page.keyboard.press('Backspace')
    // Back on the second @: the list (if any) is for this token, never the first one's
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    await page.keyboard.press('Enter')
    expect(await page.evaluate('window.calls.refs')).toEqual(['titled'])
    expect(await textarea().textContent()).toBe('@Ima\n')
    expect(await page.evaluate('window.calls.sent')).toEqual([])
  })

  it('lets document shortcuts move the caret to either end while the @ list is open', async () => {
    const mac = process.platform === 'darwin'
    await textarea().fill('@Ima\n@Vid')
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    await page.keyboard.press('Escape')
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => options().allTextContents()).toEqual(['@Imagehero-shot.png'])
    await page.keyboard.press(mac ? 'Meta+ArrowDown' : 'Control+End')
    expect(await page.evaluate('window.composerCaret()')).toEqual([9, 9])
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    // Both lines can end at offset 4 in separate text nodes. Typing checks the actual insertion point.
    await page.keyboard.type('e')
    expect(await textarea().innerText()).toBe('@Ima\n@Vide')
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    await page.keyboard.press(mac ? 'Meta+ArrowUp' : 'Control+Home')
    await expect.poll(() => list().count()).toBe(0)
    await page.keyboard.type('x')
    expect(await textarea().innerText()).toBe('x@Ima\n@Vide')
  })

  it('lets Shift+Arrow extend the selection while the list is open instead of moving through it', async () => {
    await textarea().fill('@Ima\n@Vid')
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    await page.keyboard.press('Shift+ArrowUp')
    // The anchor stays at the end as the selection extends up one line.
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('\n@Vid')
  })

  it('keeps an @ dismissed with Escape before any match closed when a late library answer matches', async () => {
    await page.evaluate('window.searchDelay = 400')
    await textarea().fill('参照@mood')
    expect(await list().count()).toBe(0)
    await page.keyboard.press('Escape')
    // Longer than the debounce plus the stub's delay, so a late answer would have arrived by now
    await page.waitForTimeout(600)
    expect(await list().count()).toBe(0)
    await page.keyboard.press('Enter')
    await expect.poll(() => page.evaluate('window.calls.sent')).toEqual(['参照@mood'])
    expect(await page.evaluate('window.calls.assets')).toEqual([])
  })

  it('lets Enter send a bare @ when there are no nodes and no library assets', async () => {
    await page.evaluate('window.empty = true')
    await textarea().fill('use @')
    await expect.poll(() => page.evaluate('window.calls.searches')).toContain('')
    await expect.poll(async () => { await page.keyboard.press('Enter'); return page.evaluate('window.calls.sent') }).toEqual(['use @'])
  })

  it('offers library options only from the search for the current query, and none after a failed one', async () => {
    await textarea().fill('参照@mood')
    await expect.poll(() => options().allTextContents()).toEqual(['@moodboard.pngPinned version v2'])
    await page.evaluate('window.searchDelay = 400')
    for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace')
    // While "m" is searched, the answer for "mood" is not offered; the node that matches "m" is
    await expect.poll(() => options().allTextContents()).toEqual(['@Imagehero-shot.png'])
    await expect.poll(() => options().allTextContents()).toEqual(['@Imagehero-shot.png', '@moon.pngPinned version v2', '@moodboard.pngPinned version v2'])
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    expect(await page.evaluate('window.calls.assets')).toEqual(['ver-moon:moon.png'])
    // A failed search clears the earlier answer: "moodb" would still match moodboard.png
    await page.evaluate('window.searchDelay = 0')
    await textarea().fill('参照@mood')
    await expect.poll(() => options().allTextContents()).toEqual(['@moodboard.pngPinned version v2'])
    await page.evaluate('window.failSearch = true')
    await page.keyboard.type('b')
    await expect.poll(async () => { await page.keyboard.press('Enter'); return page.evaluate('window.calls.sent') }).toEqual(['参照@moodb'])
    expect(await page.evaluate('window.calls.assets')).toEqual(['ver-moon:moon.png'])
  })

  it('does not send while a library search for the typed query is still pending', async () => {
    await page.evaluate('window.searchDelay = 400')
    await textarea().fill('参照@mood')
    await page.keyboard.press('Enter')
    expect(await page.evaluate('window.calls.sent')).toEqual([])
    await expect.poll(() => options().allTextContents()).toEqual(['@moodboard.pngPinned version v2'])
  })

  it('searches filenames and titles and adds library-only assets as fixed versions', async () => {
    await textarea().fill('参照@hero')
    await expect.poll(() => options().allTextContents()).toEqual(['@Imagehero-shot.png'])
    await textarea().fill('参照@rain')
    await expect.poll(() => options().allTextContents()).toEqual(['@Video'])
    await textarea().fill('参照@mood')
    await expect.poll(() => options().allTextContents()).toEqual(['@moodboard.pngPinned version v2'])
    expect(await list().getByRole('group', { name: 'Library (not on the canvas)' }).count()).toBe(1)
    await page.keyboard.press('Enter')
    expect(await page.evaluate('window.calls.assets')).toEqual(['ver-mood:moodboard.png'])
    expect(await page.evaluate('window.calls.refs')).toEqual([])
    expect(await textarea().innerText()).toBe('参照')
    expect(await page.evaluate('window.calls.sent')).toEqual([])
  })

  it('lets Enter send when the text after @ matches nothing', async () => {
    await textarea().fill('参照@主角的样子')
    expect(await list().count()).toBe(0)
    // Once the library search for this query has settled with no match, Enter sends the text as typed
    await expect.poll(() => page.evaluate('window.calls.searches')).toContain('主角的样子')
    await expect.poll(async () => { await page.keyboard.press('Enter'); return page.evaluate('window.calls.sent') }).toEqual(['参照@主角的样子'])
  })

  it('waits for IME composition to end before opening the list', async () => {
    await textarea().focus()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.imeSetComposition', { text: '＠', selectionStart: 1, selectionEnd: 1 })
    await page.waitForTimeout(50)
    expect(await list().count()).toBe(0)
    await cdp.send('Input.insertText', { text: '＠' })
    await list().waitFor()
    expect(await textarea().innerText()).toBe('＠')
  })
})
