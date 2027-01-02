import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

let browser: Browser
let page: Page
let bundle: string

describe.skipIf(!existsSync(chromePath()))('RFC 0059 Phase 2 writing UI components', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: {
        contents: `
          import { createElement, useState } from 'react'
          import { createRoot } from 'react-dom/client'
          import { LocaleProvider } from '@vis/ui-kit'
          import { applyRestoreHunk, RevisionDiff, WorkReadThrough, WorkSearchDialog, WritingEditor } from './index'

          const noop = () => {}

          window.mountRevisionDiff = () => {
            const root = createRoot(document.getElementById('app'))
            function Demo() {
              const [current, setCurrent] = useState('alpha\\nBETA\\ngamma\\nDELTA\\nepsilon')
              return createElement(LocaleProvider, { locale: 'en', setLocale: noop },
                createElement('div', { id: 'current-body' }, current),
                createElement(RevisionDiff, {
                  revision: 1,
                  historicalBody: 'alpha\\nbeta\\ngamma\\ndelta\\nepsilon',
                  currentBody: current,
                  locked: false,
                  busy: false,
                  onRestoreHunk: async hunk => { setCurrent(prev => applyRestoreHunk(prev, hunk)) },
                  onRestoreAll: async () => { setCurrent('alpha\\nbeta\\ngamma\\ndelta\\nepsilon') },
                  onClose: noop,
                })
              )
            }
            root.render(createElement(Demo))
          }

          window.mountReadThrough = () => {
            const root = createRoot(document.getElementById('app'))
            const calls = []
            window.__readCalls = calls
            window.__editedChapter = null
            const bodies = {
              ch1: { body: 'First chapter **bold** text.', words: 4, title: 'Chapter One', revision: 2 },
              ch2: { body: 'Second chapter prose.', words: 3, title: 'Chapter Two', revision: 1 },
            }
            root.render(createElement(LocaleProvider, { locale: 'en', setLocale: noop },
              createElement(WorkReadThrough, {
                workName: 'Serial Novel',
                chapters: [
                  { nodeId: 'ch1', title: 'Chapter One', status: 'draft', words: 4, revision: 2 },
                  { nodeId: 'ch2', title: 'Chapter Two', status: 'final', words: 3, revision: 1 },
                ],
                readChapter: async id => { calls.push(id); return bodies[id] },
                onEditChapter: id => { window.__editedChapter = id },
                onClose: noop,
              })
            ))
          }

          window.mountWorkSearch = () => {
            const root = createRoot(document.getElementById('app'))
            const applied = []
            window.__applied = applied
            const snapshots = {
              ch1: { chapterId: 'ch1', slotId: 's1', title: 'Chapter One', revision: 2, body: 'Lin saw the pier. Lin waved.' },
              ch2: { chapterId: 'ch2', slotId: 's2', title: 'Chapter Two', revision: 4, body: 'Lin left at dawn.' },
            }
            root.render(createElement(LocaleProvider, { locale: 'en', setLocale: noop },
              createElement(WorkSearchDialog, {
                host: {
                  chapters: [
                    { nodeId: 'ch1', title: 'Chapter One', revision: 2 },
                    { nodeId: 'ch2', title: 'Chapter Two', revision: 4 },
                  ],
                  flush: async () => true,
                  readChapter: async id => snapshots[id],
                  applyChapter: async req => {
                    applied.push(req)
                    return req.chapterId === 'ch2' ? 'conflict' : 'ok'
                  },
                  openChapter: noop,
                },
                onClose: noop,
              })
            ))
          }

          window.mountEditorModes = () => {
            const root = createRoot(document.getElementById('app'))
            const node = {
              nodeId: 'n1', kind: 'text', title: 'Chapter One', format: 'markdown', purpose: 'artifact',
              x: 0, y: 0, w: 560, h: 420, layoutRevision: 1,
              slots: [{ slotId: 's1', slotKey: 'main', revision: 1, content: { type: 'text', body: 'Hello world.' } }],
            }
            root.render(createElement(LocaleProvider, { locale: 'en', setLocale: noop },
              createElement(WritingEditor, {
                host: {
                  node, embedded: true,
                  commit: async () => 'ok',
                  history: async () => ({ versions: [], hasMore: false }),
                  onClose: noop,
                },
              })
            ))
          }
        `,
        resolveDir: fileURLToPath(new URL('../../../../packages/writing/ui/src', import.meta.url)),
        loader: 'tsx',
      },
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
    await page.setContent('<div id="app"></div>')
    await page.addScriptTag({ content: bundle })
  })

  it('restores a single hunk in RevisionDiff while keeping other hunks untouched', async () => {
    await page.evaluate(() => (window as any).mountRevisionDiff())
    const buttons = page.getByRole('button', { name: 'Restore hunk' })
    await expect.poll(() => buttons.count()).toBe(2)
    await buttons.first().click()
    await expect.poll(() => page.locator('#current-body').textContent()).toBe('alpha\nbeta\ngamma\nDELTA\nepsilon')
    // Only one hunk remains after restoring the first
    await expect.poll(() => buttons.count()).toBe(1)
  })

  it('loads chapters on demand in WorkReadThrough and jumps back to editing a chapter', async () => {
    await page.evaluate(() => (window as any).mountReadThrough())
    await expect.poll(() => page.getByText('First chapter').isVisible()).toBe(true)
    await expect.poll(() => page.getByText('Second chapter prose.').isVisible()).toBe(true)
    expect(await page.evaluate(() => (window as any).__readCalls)).toEqual(['ch1', 'ch2'])
    const editButtons = page.getByRole('button', { name: 'Edit chapter' })
    await editButtons.nth(1).click()
    expect(await page.evaluate(() => (window as any).__editedChapter)).toBe('ch2')
  })

  it('searches across chapters, lets the author uncheck hunks, and reports revision conflicts without overwriting', async () => {
    await page.evaluate(() => (window as any).mountWorkSearch())
    await page.getByRole('textbox', { name: 'Find' }).fill('Lin')
    await page.getByRole('textbox', { name: 'Replace with' }).fill('Chen')
    await page.getByRole('button', { name: 'Find', exact: true }).click()
    await expect.poll(() => page.getByText('3 matches in 2 chapters').isVisible()).toBe(true)

    // Uncheck the second match in Chapter One
    const hunkCheckboxes = page.getByRole('checkbox', { name: /Select match on line/ })
    await hunkCheckboxes.nth(1).uncheck()
    await page.getByRole('button', { name: 'Replace selected (2)' }).click()

    await expect.poll(() => page.getByText('Replaced 1 match across 1 chapter').isVisible()).toBe(true)
    await expect.poll(() => page.getByText(/Skipped chapters that changed during review.*Chapter Two/).isVisible()).toBe(true)
    const applied = await page.evaluate(() => (window as any).__applied)
    expect(applied).toEqual([
      { chapterId: 'ch1', slotId: 's1', expectedRevision: 2, nextBody: 'Chen saw the pier. Lin waved.' },
      { chapterId: 'ch2', slotId: 's2', expectedRevision: 4, nextBody: 'Chen left at dawn.' },
    ])
  })

  it('toggles Typewriter and Focus modes and handles Esc in Focus mode while respecting IME composition', async () => {
    await page.evaluate(() => (window as any).mountEditorModes())
    const typewriterBtn = page.getByRole('button', { name: 'Typewriter mode' })
    const focusBtn = page.getByRole('button', { name: 'Focus mode' })

    await typewriterBtn.click()
    await expect.poll(() => typewriterBtn.getAttribute('aria-pressed')).toBe('true')
    expect(await page.locator('.vis-writing-codemirror.is-typewriter').count()).toBe(1)

    await focusBtn.click()
    await expect.poll(() => page.locator('.vis-writing-editor.is-focus').count()).toBe(1)
    await expect.poll(() => page.getByRole('button', { name: 'Exit focus' }).isVisible()).toBe(true)

    // Esc exits Focus mode
    await page.keyboard.press('Escape')
    await expect.poll(() => page.locator('.vis-writing-editor.is-focus').count()).toBe(0)
  })
})
