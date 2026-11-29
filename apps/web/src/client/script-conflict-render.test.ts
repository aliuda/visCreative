/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// RFC 0053 script editor banner: it waits on conflicted cell drafts, so every way a draft can disappear without the
// author's overwrite or discard must also drop its key, or the banner sticks. The host toast is left alone in those
// cases, because it still carries the draft text.
let browser: Browser
let page: Page
let js: string
let css: string
const pageErrors: string[] = []
const resolved = () => page.evaluate(() => (window as any).resolved as string[])
const editor = () => page.getByRole('dialog', { name: 'Script editor', exact: true })
const banner = () => editor().getByRole('status').filter({ hasText: 'Another editor changed this row.' })
const cardBanner = () => page.locator('.vis-script-card .vis-script-notice')
const row = (number: number) => editor().getByRole('row', { name: `Shot ${number}`, exact: true })
const cell = (number: number, field: string) => `Shot ${number} · ${field}`

describe.skipIf(!existsSync(chromePath()))('script editor conflict banner', () => {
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
        const shot = (index, extra = {}) => ({ id: 'shot-' + (index + 1), rev: 1, description: 'Scene ' + (index + 1), transition: 'cut', characterIds: [], propIds: [], sceneId: null, durationSec: 3, ...extra })
        const scriptNode = (shots, revision) => ({ nodeId: 'script', kind: 'script', title: 'Board', x: 40, y: 40, w: 400, h: 280, z: 0, layoutRevision: 1,
          slots: [{ slotId: 'slot', slotKey: 'main', contentType: 'script', revision, content: { type: 'script', doc: { version: 1, rev: revision, castIds: [], styleId: null, style: null, sessionId: null, assets: [], shots } } }] })
        function Canvas({ count }) {
          const [state, setState] = useState({ shots: Array.from({ length: count }, (_, index) => shot(index, index === 0 ? { endState: 'The door closes' } : {})), revision: 1 })
          // 'conflict' rejects at once; 'defer' holds the write until the test settles it.
          window.remote = edit => setState(current => ({ shots: edit(current.shots), revision: current.revision + 1 }))
          const actions = {
            onLayout: async () => {}, onMove: async () => {}, onDelete() {}, onTextCommit: async () => 'ok', onCreateText() {}, onCreateGenNode() {},
            onSetInputs: async () => {}, onExtend: async () => '', onGenerate: async () => {}, onDownload() {},
            describeWriter: () => 'Bea',
            onConflictResolved: (slotId, part) => { window.resolved.push(part) },
            onApply: () => {
              const conflict = { code: 'revision_conflict' }
              if (window.mode === 'defer') return new Promise((_, reject) => { window.settle = () => reject(conflict) })
              return Promise.reject(conflict)
            },
          }
          return <div style={{ position: 'relative', display: 'flex', width: '100%', height: '100vh' }}>
            <CanvasView nodes={[scriptNode(state.shots, state.revision)]} {...actions} assetUrl={() => ''} posterUrl={() => ''} />
          </div>
        }
        window.mount = count => { window.resolved = []; window.mode = 'conflict'; root.render(<LocaleProvider locale="en" setLocale={() => {}}><Canvas count={count} /></LocaleProvider>) }
      ` }, bundle: true, write: false, outdir: '/tmp/vis-script-conflict-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  }, 30_000)
  beforeEach(async () => {
    pageErrors.length = 0
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
  })
  afterEach(() => { expect(pageErrors).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  async function open(count: number) {
    await page.evaluate(count => (window as any).mount(count), count)
    await page.getByRole('button', { name: 'Expand storyboard', exact: true }).last().click()
    await editor().waitFor()
  }
  async function draft(number: number, field: string, text: string) {
    await editor().getByRole('button', { name: cell(number, field), exact: true }).click()
    const input = editor().getByRole('textbox', { name: cell(number, field), exact: true })
    await input.fill(text)
    await input.press('Enter')
  }

  it('ignores a conflict that lands after the editor was closed mid-save', async () => {
    await open(2)
    await page.evaluate(() => { (window as any).mode = 'defer' })
    await draft(1, 'Description', 'Typed before closing')
    await expect.poll(() => page.evaluate(() => typeof (window as any).settle)).toBe('function')
    await page.getByRole('button', { name: 'Close script editor', exact: true }).click()
    await editor().waitFor({ state: 'detached' })
    await page.evaluate(() => (window as any).settle())
    // Give the rejection time to run through the write queue before checking that it left nothing behind.
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)))
    expect(await cardBanner().count()).toBe(0)
    await page.getByRole('button', { name: 'Expand storyboard', exact: true }).last().click()
    await editor().waitFor()
    expect(await banner().count()).toBe(0)
  })

  it('drops the banner when the conflicted row is deleted, without resolving its host toast', async () => {
    await open(3)
    await draft(2, 'Description', 'Draft on a doomed row')
    await row(2).getByRole('alert').filter({ hasText: 'Your draft is kept' }).waitFor()
    await banner().waitFor()
    await page.evaluate(() => (window as any).remote((shots: { id: string }[]) => shots.filter(shot => shot.id !== 'shot-2')))
    await banner().waitFor({ state: 'detached' })
    expect(await resolved()).toEqual([])
  })

  it('drops the banner when an end frame prompt loses its end state, without resolving its host toast', async () => {
    await open(2)
    await editor().getByRole('tab', { name: 'Prompts', exact: true }).click()
    await draft(1, 'End frame prompt', 'A closed door')
    await banner().waitFor()
    await page.evaluate(() => (window as any).remote((shots: object[]) => shots.map((shot, index) => index === 0 ? { ...shot, endState: null, rev: 2 } : shot)))
    await editor().getByRole('textbox', { name: cell(1, 'End frame prompt'), exact: true }).waitFor({ state: 'detached' })
    await banner().waitFor({ state: 'detached' })
    expect(await resolved()).toEqual([])
  })

  it('keeps a conflicted row mounted while the long table scrolls away, so its draft can still be settled', async () => {
    await open(40)
    await draft(1, 'Description', 'Draft at the top')
    await banner().waitFor()
    // Focus moves to another row first, so the conflicted row is no longer pinned as the focused one.
    await editor().getByRole('checkbox', { name: 'Select shot 3', exact: true }).click()
    await editor().locator('.vis-script-table-scroll').evaluate(element => { element.scrollTop = element.scrollHeight })
    await row(40).waitFor()
    // An ordinary off-screen row is virtualized away; the conflicted one stays with its draft.
    expect(await row(2).count()).toBe(0)
    expect(await editor().getByRole('textbox', { name: cell(1, 'Description'), exact: true }).textContent()).toBe('Draft at the top')
    await row(1).getByRole('button', { name: 'Discard my draft', exact: true }).click()
    await banner().waitFor({ state: 'detached' })
    expect(await resolved()).toEqual(['shot-1:description'])
  })
})
