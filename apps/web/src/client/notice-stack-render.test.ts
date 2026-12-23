/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// Host notices must stay visible and clickable over every overlay. A modal <dialog> (the script editor, confirmations) sits
// in the browser top layer and makes the rest of the page inert, so the stack has to move inside the topmost modal.
let browser: Browser
let page: Page
let js: string
let css: string
const pageErrors: string[] = []
const LONG = `${'/projects/'}${'x'.repeat(200)}.vispkg`

describe.skipIf(!existsSync(chromePath()))('host notice stack', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import React, { useEffect, useRef, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import '@vis/ui-kit/theme.css'
        import { CanvasView } from '@vis/canvas-ui'
        import './app.css'
        import { NoticeStack } from './NoticeStack'
        // Keeps the canvas styles (the script editor dialog) in the bundle.
        window.canvasView = CanvasView
        function Modal({ className, label, children }) {
          const ref = useRef(null)
          useEffect(() => { const element = ref.current; element.showModal(); return () => element.close() }, [])
          return <dialog ref={ref} className={className} aria-label={label}>{children}</dialog>
        }
        function App() {
          const [notices, setNotices] = useState([])
          const [editor, setEditor] = useState(false)
          const [confirm, setConfirm] = useState(false)
          window.push = (text, copy) => setNotices(list => [...list, { id: list.length + 1, kind: copy ? 'error' : 'info', text, ...(copy ? { copy } : {}) }])
          window.step = (text, label) => setNotices(list => [{ id: (list[0]?.id ?? 0) + 1, kind: 'info', key: 'history', text, action: { label, run: () => window.step('Redone', 'Undo') } }])
          window.editor = setEditor
          window.confirm = setConfirm
          return <>
            {editor ? <Modal className="vis-script-editor" label="Script editor">
              <div className="vis-script-table-scroll nowheel" style={{ flex: 1, overflow: 'auto' }}><div style={{ height: 4000 }}><button>Row</button></div></div>
              {confirm ? <Modal className="vis-dialog" label="Confirm"><button>Keep</button></Modal> : null}
            </Modal> : null}
            <NoticeStack notices={notices} copyLabel="Copy my draft" closeLabel="Close" closeName="Close notice" onDismiss={id => setNotices(list => list.filter(n => n.id !== id))} />
          </>
        }
        window.mount = () => createRoot(document.getElementById('root')).render(<App />)
      ` }, bundle: true, write: false, outdir: '/tmp/vis-notice-stack-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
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
    await page.setViewportSize({ width: 1600, height: 1000 })
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
    await page.evaluate(() => (window as any).mount())
  })
  afterEach(() => { expect(pageErrors).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  // What a pointer at the notice's center actually reaches, and which dialog (if any) holds the stack.
  const probe = () => page.locator('.app-notice').first().evaluate(notice => {
    const box = notice.getBoundingClientRect()
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
    return { hit: hit?.closest('.app-notice') === notice, inside: notice.closest('dialog')?.getAttribute('aria-label') ?? null }
  })

  it('stays on top of the modal script editor and takes clicks without closing it', async () => {
    await page.evaluate(() => (window as any).editor(true))
    await page.getByRole('dialog', { name: 'Script editor' }).waitFor()
    await page.evaluate(() => (window as any).push('Someone just changed this text.', 'My draft'))
    await page.locator('.app-notice').waitFor()
    expect(await probe()).toEqual({ hit: true, inside: 'Script editor' })
    await page.getByRole('button', { name: 'Close notice', exact: true }).click()
    await page.locator('.app-notice').waitFor({ state: 'detached' })
    expect(await page.getByRole('dialog', { name: 'Script editor' }).evaluate(dialog => (dialog as HTMLDialogElement).open)).toBe(true)
  })

  it('runs a notice action from the keyboard and keeps the focus on the action that replaces it', async () => {
    await page.evaluate(() => (window as any).step('Undone', 'Redo'))
    await page.getByRole('button', { name: 'Redo', exact: true }).focus()
    await page.keyboard.press('Enter')
    await page.getByText('Redone', { exact: true }).waitFor()
    expect(await page.locator('.app-notice').count()).toBe(1)
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Undo')
  })

  it('follows the topmost modal as dialogs open and close', async () => {
    await page.evaluate(() => (window as any).push('Exported.'))
    await page.locator('.app-notice').waitFor()
    expect(await probe()).toEqual({ hit: true, inside: null })
    await page.evaluate(() => (window as any).editor(true))
    await expect.poll(probe).toEqual({ hit: true, inside: 'Script editor' })
    await page.evaluate(() => (window as any).confirm(true))
    await expect.poll(probe).toEqual({ hit: true, inside: 'Confirm' })
    await page.evaluate(() => (window as any).confirm(false))
    await expect.poll(probe).toEqual({ hit: true, inside: 'Script editor' })
    await page.evaluate(() => (window as any).editor(false))
    await expect.poll(probe).toEqual({ hit: true, inside: null })
  })

  it('takes the top modal from opening order when two dialogs change in the same tick', async () => {
    await page.evaluate(() => (window as any).push('Exported.'))
    await page.locator('.app-notice').waitFor()
    // "Later" comes first in the DOM but opens second, so it is the one on top.
    await page.evaluate(() => {
      const make = (label: string) => Object.assign(document.createElement('dialog'), { ariaLabel: label, className: 'vis-dialog' })
      const earlier = make('Earlier')
      const later = make('Later')
      document.body.prepend(later)
      document.body.append(earlier)
      earlier.showModal()
      later.showModal()
    })
    await expect.poll(probe).toEqual({ hit: true, inside: 'Later' })
    await page.evaluate(() => {
      const [later, earlier] = [...document.querySelectorAll('dialog')]
      later!.close()
      earlier!.close()
      earlier!.showModal()
      later!.showModal()
    })
    await expect.poll(probe).toEqual({ hit: true, inside: 'Later' })
    await page.evaluate(() => {
      const [later, earlier] = [...document.querySelectorAll('dialog')]
      later!.close()
      earlier!.close()
      later!.showModal()
      earlier!.showModal()
    })
    await expect.poll(probe).toEqual({ hit: true, inside: 'Earlier' })
  })

  it('ignores <details> toggles, which share the open attribute', async () => {
    await page.evaluate(() => (window as any).editor(true))
    await page.evaluate(() => (window as any).push('Exported.'))
    await expect.poll(probe).toEqual({ hit: true, inside: 'Script editor' })
    const queries = await page.evaluate(async () => {
      const details = document.createElement('details')
      details.innerHTML = '<summary>More</summary>'
      document.querySelector('.vis-script-table-scroll')!.append(details)
      let count = 0
      const original = document.querySelectorAll.bind(document)
      document.querySelectorAll = ((selector: string) => { count++; return original(selector) }) as typeof document.querySelectorAll
      details.open = true
      await new Promise(resolve => setTimeout(resolve, 50))
      details.open = false
      await new Promise(resolve => setTimeout(resolve, 50))
      document.querySelectorAll = original
      return count
    })
    expect(queries).toBe(0)
    expect(await probe()).toEqual({ hit: true, inside: 'Script editor' })
  })

  for (const width of [1600, 390]) it(`wraps a long unbroken path inside the notice at ${width}px`, async () => {
    await page.setViewportSize({ width, height: 1000 })
    await page.evaluate(text => (window as any).push(text, 'draft'), LONG)
    await page.locator('.app-notice').waitFor()
    const geometry = await page.locator('.app-notice').evaluate(notice => {
      const box = notice.getBoundingClientRect()
      return {
        scrollWidth: notice.scrollWidth, clientWidth: notice.clientWidth, left: box.left, right: box.right, viewport: innerWidth,
        buttons: [...notice.querySelectorAll('button')].map(button => {
          const rect = button.getBoundingClientRect()
          return { right: rect.right, top: rect.top, bottom: rect.bottom, fits: button.scrollWidth <= button.clientWidth + 1, oneLine: rect.height < 40 }
        }),
        top: box.top, bottom: box.bottom,
      }
    })
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1)
    expect(geometry.left).toBeGreaterThanOrEqual(0)
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewport)
    expect(geometry.buttons).toHaveLength(2)
    for (const button of geometry.buttons) {
      expect(button.right).toBeLessThanOrEqual(geometry.right)
      expect(button.top).toBeGreaterThanOrEqual(geometry.top)
      expect(button.bottom).toBeLessThanOrEqual(geometry.bottom)
      expect(button.fits).toBe(true)
      expect(button.oneLine).toBe(true)
    }
  })
})
