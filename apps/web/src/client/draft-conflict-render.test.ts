/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0053 editor conflict contract for canvas text cards: a revision_conflict keeps the typed draft, shows who wrote the
// winning version and what it says, and changes nothing until the author overwrites with the draft or discards it.
let browser: Browser
let page: Page
let js: string
let css: string
const pageErrors: string[] = []
type Commit = { body: string; expectedRevision: number }
const commits = () => page.evaluate(() => (window as any).commits as Commit[])
// Slots whose host conflict notice the editor asked to clear (RFC 0053: only on an explicit overwrite or discard).
const resolved = () => page.evaluate(() => (window as any).resolved as string[])

describe.skipIf(!existsSync(chromePath()))('canvas text draft conflicts', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import React, { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import './app.css'
        import { CanvasView } from '@vis/canvas-ui'
        const root = createRoot(document.getElementById('root'))
        const text = (body, revision, writer) => ({ nodeId: 'note', kind: 'text', format: 'plain', title: null, x: 80, y: 80, w: 420, h: 320, z: 1, layoutRevision: 1,
          slots: [{ slotId: 'slot', slotKey: 'main', contentType: 'text', revision, content: { type: 'text', body }, ...(writer ? { writer } : {}) }] })
        const people = { user_b: 'Bea' }
        function Canvas() {
          const [nodes, setNodes] = useState([text('Original', 1)])
          const actions = {
            onLayout: async () => {}, onMove: async () => {}, onDelete() {}, onCreateText() {}, onCreateGenNode() {}, onSetInputs: async () => {},
            onExtend: async () => '', onGenerate: async () => {}, onDownload() {},
            onConflictResolved: slotId => { window.resolved.push(slotId) },
            describeWriter: writer => writer?.userId ? people[writer.userId] ?? 'Former member' : undefined,
            onTextCommit: async (slotId, body, expectedRevision) => {
              window.commits.push({ body, expectedRevision })
              const current = window.revision
              if (expectedRevision !== current) return 'conflict'
              window.revision = current + 1
              setNodes([text(body, window.revision, { actor: 'user', userId: 'user_a' })])
              return 'ok'
            },
          }
          window.theirs = () => { window.revision = 2; setNodes([text('Their text', 2, { actor: 'user', userId: 'user_b' })]) }
          return <div style={{ position: 'relative', display: 'flex', width: '100%', height: '100vh' }}>
            <CanvasView nodes={nodes} {...actions} assetUrl={() => ''} posterUrl={() => ''} />
          </div>
        }
        window.mount = () => { window.commits = []; window.resolved = []; window.revision = 1; root.render(<LocaleProvider locale="en" setLocale={() => {}}><Canvas /></LocaleProvider>) }
      ` }, bundle: true, write: false, outdir: '/tmp/vis-draft-conflict-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  }, 30_000)
  beforeEach(async () => {
    pageErrors.length = 0
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
    await page.evaluate(() => (window as any).mount())
  })
  afterEach(() => { expect(pageErrors).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  async function conflictingDraft() {
    await page.getByText('Original', { exact: true }).dblclick()
    const editor = page.getByRole('textbox', { name: 'Text content' })
    await editor.fill('My draft')
    // Another person saves first; the draft still carries revision 1.
    await page.evaluate(() => (window as any).theirs())
    await editor.press('Control+Enter')
    const notice = page.getByRole('alert').filter({ hasText: 'Your draft is kept' })
    await notice.waitFor()
    return { editor, notice }
  }

  it('keeps the draft, names the other writer, shows their version and overwrites only on request', async () => {
    const { editor, notice } = await conflictingDraft()
    expect(await editor.inputValue()).toBe('My draft')
    expect(await notice.textContent()).toContain('Bea changed this content.')
    await notice.getByText('Show the latest version').click()
    await expect.poll(() => notice.locator('pre').textContent()).toBe('Their text')
    // Blur and Enter do not retry the conflicting save.
    await editor.press('Control+Enter')
    await page.mouse.click(1200, 900)
    expect(await editor.inputValue()).toBe('My draft')
    expect(await commits()).toEqual([{ body: 'My draft', expectedRevision: 1 }])
    expect(await resolved()).toEqual([])

    await notice.getByRole('button', { name: 'Overwrite with my draft' }).click()
    await expect.poll(resolved).toEqual(['slot'])
    await expect.poll(commits).toEqual([{ body: 'My draft', expectedRevision: 1 }, { body: 'My draft', expectedRevision: 2 }])
    await page.getByRole('alert').filter({ hasText: 'Your draft is kept' }).waitFor({ state: 'detached' })
    await page.getByText('My draft', { exact: true }).waitFor()
  })

  it('keeps the draft when Escape is pressed while the conflict is pending', async () => {
    const { editor, notice } = await conflictingDraft()
    await editor.press('Escape')
    expect(await editor.inputValue()).toBe('My draft')
    expect(await notice.isVisible()).toBe(true)
    expect(await commits()).toEqual([{ body: 'My draft', expectedRevision: 1 }])
    expect(await resolved()).toEqual([])
  })

  it('discards the draft only through the notice and then shows the latest version', async () => {
    const { notice } = await conflictingDraft()
    await notice.getByRole('button', { name: 'Discard my draft' }).click()
    await page.getByRole('textbox', { name: 'Text content' }).waitFor({ state: 'detached' })
    await page.getByText('Their text', { exact: true }).waitFor()
    expect(await commits()).toEqual([{ body: 'My draft', expectedRevision: 1 }])
    expect(await resolved()).toEqual(['slot'])
  })
})
