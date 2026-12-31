/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'
import { readSidebarLayout } from './PluginSidebar'

let browser: Browser
let page: Page
let js: string
let css: string
const errors: string[] = []

it('falls back to an open 280px sidebar for anything it did not write', () => {
  const read = (value: string | null) => readSidebarLayout({ getItem: () => value })
  const fallback = { open: true, width: 280 }
  for (const value of [null, '', '{', 'null', '[]', '{}', '{"open":false}', '{"width":300}', '{"open":"no","width":300}', '{"open":false,"width":"300"}', '{"open":false,"width":239}', '{"open":false,"width":421}', '{"open":false,"width":null}']) {
    expect(read(value), String(value)).toEqual(fallback)
  }
  expect(read('{"open":false,"width":420,"plugins":["me.one"]}')).toEqual({ open: false, width: 420 })
  expect(readSidebarLayout({ getItem: () => { throw new Error('storage is off') } })).toEqual(fallback)
})

// The app's own frame: header, sidebar, stage and the real dock. The writing page and a full-screen editor stand in by their own classes.
describe.skipIf(!existsSync(chromePath()))('plugin sidebar', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import { useMemo, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import '@vis/timeline-ui/timeline.css'
        import '@vis/writing-ui/writing.css'
        import './app.css'
        import { RightDock } from './RightDock'
        import { PluginSidebar, PluginSidebarButton, usePluginSidebar } from './PluginSidebar'
        window.saves = []
        const setItem = Storage.prototype.setItem
        Storage.prototype.setItem = function (key, value) { window.saves.push([key, value]); setItem.call(this, key, value) }
        window.stageRenders = 0
        function Stage() { window.stageRenders++; return <div className="app-workspace" data-canvas-surface>Canvas</div> }
        function App({ initial }) {
          const [state, setState] = useState({ project: 'a', contentMin: undefined, step4: false, writing: false, editor: false, panels: 1, reserved: 0, ...initial })
          const [dock, setDock] = useState({ open: true, tab: 'sessions', width: null, split: false, ...initial.dock })
          window.set = patch => flushSync(() => setState(current => ({ ...current, ...patch })))
          window.dock = patch => flushSync(() => setDock(current => ({ ...current, ...patch })))
          const { project, contentMin, step4, writing, editor, panels, reserved } = state
          const space = useMemo(() => ({ dock, reserved, contentMin }), [dock, reserved, contentMin])
          const sidebar = usePluginSidebar({ space, stepAside: step4 })
          window.command = () => flushSync(sidebar.toggle)
          const sections = Array.from({ length: panels }, (_, index) => <section key={index} className="plugin-panel" aria-label={'View ' + (index + 1)}><h3>View {index + 1}</h3><p>42</p></section>)
          const stage = useMemo(() => <Stage />, [])
          return <div className="app">
            <header className="app-header" inert={writing}><div className="app-header-actions">{panels ? <PluginSidebarButton sidebar={sidebar} className="app-toolbar-button" /> : null}<button>Settings</button></div></header>
            <main className={'app-main' + (writing ? ' is-writing' : '')}>
              {panels ? <PluginSidebar sidebar={sidebar} space={space} owner={project} suspended={editor}>{sections}</PluginSidebar> : null}
              <div className="app-stage"><div className="app-stage-content" inert={writing}>{stage}</div>
                {writing ? <section className="vis-writing-editor is-beside" aria-label="Writing"><header className="vis-writing-header"><h1>Draft</h1><PluginSidebarButton sidebar={sidebar} className="plugin-sidebar-toggle" text /></header></section> : null}</div>
              <RightDock layout={dock} owner={project} onLayoutChange={patch => { window.dockSaves = (window.dockSaves ?? 0) + 1; setDock(current => ({ ...current, ...patch })) }} contentMin={contentMin} reserved={reserved} library={<p>Library</p>} sessions={<p>Sessions</p>} />
            </main>
            {editor ? <section className="vis-tl-editor" role="dialog" aria-modal="true" aria-label="Timeline">Timeline</section> : null}
          </div>
        }
        window.mount = (initial = {}) => flushSync(() => createRoot(document.getElementById('root')).render(<LocaleProvider locale="en" setLocale={() => {}}><App initial={initial} /></LocaleProvider>))
      ` }, bundle: true, write: false, outdir: '/tmp/vis-plugin-sidebar-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  }, 30_000)
  beforeEach(async () => {
    page = await browser.newPage({ viewport: { width: 1600, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(3000)
    errors.length = 0
    page.on('pageerror', error => errors.push(error.message))
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }))
    await page.goto('http://localhost/')
  })
  afterEach(async () => { const seen = [...errors]; await page?.close(); expect(seen).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  const mount = async (initial: object = {}, saved?: string) => {
    if (saved) await page.evaluate(value => localStorage.setItem('vis.pluginSidebar', value), saved)
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
    await page.evaluate(value => (window as any).mount(value), initial)
  }
  const set = (patch: object) => page.evaluate(value => (window as any).set(value), patch)
  const saves = () => page.evaluate(() => (window as any).saves.filter(([key]: string[]) => key === 'vis.pluginSidebar').map(([, value]: string[]) => JSON.parse(value!)))
  const sidebar = () => page.locator('.plugin-sidebar')
  const width = async () => Math.round((await sidebar().boundingBox())?.width ?? -1)
  const edge = () => page.getByRole('separator', { name: 'Resize plugin sidebar', exact: true })
  const header = () => page.locator('.app-header').getByRole('button', { name: 'Plugin sidebar', exact: true })
  const collapse = () => page.getByRole('button', { name: 'Collapse plugin sidebar', exact: true })
  const popover = () => page.getByRole('dialog', { name: 'Plugins', exact: true })
  const focused = () => page.evaluate(() => `${document.activeElement?.className} ${document.activeElement?.getAttribute('aria-label')}`)
  /** Pressed and moved, not let go */
  const pull = async (by: number) => {
    const box = (await edge().boundingBox())!
    const x = box.x + box.width / 2
    await page.mouse.move(x, 400)
    await page.mouse.down()
    await page.mouse.move(x + by, 400, { steps: 5 })
  }

  it('widens to the right between 240 and 420px, saves once and renders nothing else meanwhile', async () => {
    await mount()
    expect(await width()).toBe(280)
    const before = await page.evaluate(() => (window as any).stageRenders)
    await pull(60)
    expect(await width()).toBe(340)
    expect(await saves()).toEqual([])
    await page.mouse.up()
    expect(await saves()).toEqual([{ open: true, width: 340 }])
    await pull(500)
    expect(await width()).toBe(420)
    await page.mouse.up()
    // Far past the window's edge it stops at the minimum and stays open
    await pull(-600)
    expect(await width()).toBe(240)
    await page.mouse.up()
    expect(await saves()).toEqual([{ open: true, width: 340 }, { open: true, width: 420 }, { open: true, width: 240 }])
    expect(await page.evaluate(() => (window as any).stageRenders)).toBe(before)
    await edge().dblclick()
    expect(await width()).toBe(280)
  })

  it('moves the edge the way the arrow points and resets on Enter', async () => {
    await mount()
    await edge().focus()
    await page.keyboard.press('ArrowRight')
    expect(await width()).toBe(300)
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    expect(await width()).toBe(260)
    for (let index = 0; index < 3; index++) await page.keyboard.press('ArrowLeft')
    expect([await width(), await edge().getAttribute('aria-valuenow')]).toEqual([240, '240'])
    await page.keyboard.press('Enter')
    expect(await width()).toBe(280)
    // The dock keeps its own direction on the opposite edge
    const dock = page.getByRole('separator', { name: 'Resize dock', exact: true })
    await dock.focus()
    await page.keyboard.press('ArrowLeft')
    expect(await dock.getAttribute('aria-valuenow')).toBe('420')
  })

  it.each([
    ['the window loses the focus', () => page.evaluate(() => { window.dispatchEvent(new Event('blur')) })],
    ['the system takes the pointer', () => edge().dispatchEvent('pointercancel', { pointerId: 1 })],
    ['the button came up unseen', () => edge().dispatchEvent('pointermove', { pointerId: 1, buttons: 0, clientX: 900 })],
  ])('ends a drag with its last width when %s', async (_, interrupt) => {
    await mount()
    await pull(60)
    await interrupt()
    await expect.poll(saves).toEqual([{ open: true, width: 340 }])
    expect(await page.locator('.is-resizing').count()).toBe(0)
    // Nothing follows the pointer any more, and the late release saves nothing
    await page.mouse.move(800, 420, { steps: 3 })
    await page.mouse.up()
    expect([await width(), (await saves()).length]).toEqual([340, 1])
  })

  it('ignores a second pointer until the pointer that took the edge finishes', async () => {
    await mount()
    await pull(60)
    const other = { pointerId: 7, pointerType: 'touch', button: 0, clientX: 600 }
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture']) {
      await edge().dispatchEvent(type, other)
    }
    expect(await saves()).toEqual([])
    expect(await width()).toBe(340)
    await page.mouse.move(390, 400)
    const finalWidth = await width()
    expect(finalWidth).toBeGreaterThan(340)
    await page.mouse.up()
    await expect.poll(saves).toEqual([{ open: true, width: finalWidth }])
  })

  it('ends a dock drag in the same three ways', async () => {
    await mount({ panels: 0 })
    const dock = page.getByRole('separator', { name: 'Resize dock', exact: true })
    const now = () => dock.getAttribute('aria-valuenow')
    let expected = 400, times = 0
    for (const interrupt of [() => page.evaluate(() => { window.dispatchEvent(new Event('blur')) }), () => dock.dispatchEvent('pointercancel', { pointerId: 1 }), () => dock.dispatchEvent('pointermove', { pointerId: 1, buttons: 0, clientX: 10 })]) {
      const box = (await dock.boundingBox())!
      await page.mouse.move(box.x + 4, 400)
      await page.mouse.down()
      await page.mouse.move(box.x + 4 - 30, 400, { steps: 3 })
      await interrupt()
      expected += 30
      await expect.poll(() => page.evaluate(() => (window as any).dockSaves)).toBe(++times)
      await page.mouse.move(300, 400)
      await page.mouse.up()
      expect([await now(), await page.evaluate(() => (window as any).dockSaves)]).toEqual([String(expected), times])
    }
  })

  it('drops a drag when another project opens or the sidebar closes', async () => {
    await mount()
    await pull(60)
    await set({ project: 'b' })
    expect(await width()).toBe(280)
    await page.mouse.move(700, 400)
    await page.mouse.up()
    expect([await width(), await saves()]).toEqual([280, []])
    await pull(60)
    await page.evaluate(() => (window as any).command())
    await page.mouse.up()
    expect(await saves()).toEqual([{ open: false, width: 280 }])
  })

  it('collapses to nothing, comes back from the header, and hands the focus over both ways', async () => {
    await mount()
    const canvas = () => page.locator('.app-stage').boundingBox().then(box => [box!.x, box!.width])
    expect(await canvas()).toEqual([280, 920])
    await collapse().click()
    expect([await width(), await canvas()]).toEqual([0, [0, 1200]])
    expect(await sidebar().getByRole('separator').count()).toBe(0)
    expect(await focused()).toContain('app-toolbar-button Plugin sidebar')
    expect(await header().getAttribute('aria-expanded')).toBe('false')
    // Nothing of it is left in the Tab order
    await page.keyboard.press('Shift+Tab')
    expect(await sidebar().evaluate(element => element.contains(document.activeElement))).toBe(false)
    await header().focus()
    await page.keyboard.press('Enter')
    expect(await width()).toBe(280)
    expect(await focused()).toContain('plugin-sidebar-collapse')
    expect(await saves()).toEqual([{ open: false, width: 280 }, { open: true, width: 280 }])
    // The command palette leaves the focus where it was unless that place goes away
    await page.getByRole('button', { name: 'Settings', exact: true }).focus()
    await page.evaluate(() => (window as any).command())
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('Settings')
    await page.evaluate(() => (window as any).command())
    await collapse().focus()
    await page.evaluate(() => (window as any).command())
    expect(await focused()).toContain('app-toolbar-button')
  })

  it('remembers its width and state, and exists only while a view is placed in it', async () => {
    await mount({}, '{"open":true,"width":320}')
    expect(await width()).toBe(320)
    await set({ panels: 0 })
    expect([await sidebar().count(), await header().count(), await popover().count()]).toEqual([0, 0, 0])
    await set({ panels: 4 })
    expect(await width()).toBe(320)
    expect(await sidebar().getByRole('region').allInnerTexts()).toEqual([1, 2, 3, 4].map(index => `View ${index}\n\n42`))
  })

  it.each([
    ['the open dock floats', { width: 1024, dock: {} }],
    ['the dock leaves less than 240px', { width: 1280, dock: {} }],
    ['the last step of the guide points at the header', { width: 1600, dock: {}, step4: true }],
  ])('opens the same panels in a popover when %s', async (_, { width: viewport, ...initial }) => {
    await page.setViewportSize({ width: viewport, height: 800 })
    await mount(initial, '{"open":true,"width":300}')
    expect(await sidebar().count()).toBe(0)
    expect(await header().getAttribute('aria-expanded')).toBe('false')
    await header().click()
    await popover().getByRole('region', { name: 'View 1' }).waitFor()
    await expect.poll(() => header().getAttribute('aria-expanded')).toBe('true')
    const box = (await popover().boundingBox())!, trigger = (await header().boundingBox())!
    expect([Math.round(box.width), Math.round(box.x + box.width)]).toEqual([280, Math.round(trigger.x + trigger.width)])
    expect(box.y).toBeGreaterThan(trigger.y + trigger.height)
    // Pressed again it closes, and Escape gives the focus back
    await header().click()
    await popover().waitFor({ state: 'hidden' })
    await expect.poll(() => header().getAttribute('aria-expanded')).toBe('false')
    await header().press('Enter')
    await popover().waitFor()
    await page.keyboard.press('Escape')
    await popover().waitFor({ state: 'hidden' })
    await expect.poll(focused).toContain('app-toolbar-button')
    // The saved layout waits untouched until there is room again
    expect(await saves()).toEqual([])
    await set({ step4: false })
    await page.setViewportSize({ width: 1600, height: 800 })
    await expect.poll(width).toBe(300)
  })

  it('takes what the dock leaves once a dock drag ends, and is limited by it', async () => {
    await page.setViewportSize({ width: 1440, height: 800 })
    await mount({}, '{"open":true,"width":420}')
    // 1440 - 400 - 720
    expect([await width(), await edge().getAttribute('aria-valuemax')]).toEqual([320, '320'])
    const dock = page.getByRole('separator', { name: 'Resize dock', exact: true })
    const box = (await dock.boundingBox())!
    await page.mouse.move(box.x + 4, 400)
    await page.mouse.down()
    await page.mouse.move(box.x + 4 - 120, 400, { steps: 4 })
    expect(await width()).toBe(320)
    await page.mouse.up()
    await expect.poll(() => sidebar().count()).toBe(0)
    await page.evaluate(() => (window as any).dock({ open: false }))
    await expect.poll(width).toBe(420)
    // The board and a work's page need less, a Team panel takes its share first
    await page.evaluate(() => (window as any).dock({ open: true, width: 560 }))
    expect(await sidebar().count()).toBe(0)
    await set({ contentMin: 480 })
    expect(await width()).toBe(400)
    // The dock gives way to the Team panel first: 1440 - 380 - 340 - 480
    await set({ reserved: 340 })
    expect(await width()).toBe(240)
    await set({ contentMin: undefined })
    expect(await sidebar().count()).toBe(0)
  })

  it('stands beside the writing page and stays reachable from its toolbar while the header is inert', async () => {
    await mount({ writing: true })
    const rect = (selector: string) => page.locator(selector).boundingBox().then(box => [box!.x, box!.y, box!.width])
    expect([await rect('.plugin-sidebar'), await rect('.vis-writing-editor')]).toEqual([[0, 0, 280], [280, 0, 920]])
    const toggle = page.getByRole('region', { name: 'Writing' }).or(page.locator('.vis-writing-editor')).first().getByRole('button', { name: 'Plugin sidebar', exact: true })
    expect(await collapse().evaluate(element => { const box = element.getBoundingClientRect(); return element.contains(document.elementFromPoint(box.x + 15, box.y + 15)) })).toBe(true)
    await collapse().click()
    expect(await rect('.vis-writing-editor')).toEqual([0, 0, 1200])
    expect(await focused()).toContain('plugin-sidebar-toggle')
    await toggle.click()
    expect(await width()).toBe(280)
    expect(await focused()).toContain('plugin-sidebar-collapse')
    // Without room the same button opens the popover, above the page
    await page.setViewportSize({ width: 1280, height: 800 })
    await toggle.click()
    await popover().getByRole('region', { name: 'View 1' }).waitFor()
  })

  it('lies under a full-screen editor, which also closes an open popover', async () => {
    await mount({ editor: true })
    const covered = (selector: string) => page.locator(selector).evaluate(element => { const box = element.getBoundingClientRect(); return !!document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('.vis-tl-editor') })
    expect([await covered('.plugin-sidebar-surface'), await covered('.plugin-sidebar-resize'), await covered('.plugin-sidebar-collapse')]).toEqual([true, true, true])
    await set({ editor: false })
    await page.setViewportSize({ width: 1280, height: 800 })
    await header().click()
    await popover().waitFor()
    await set({ editor: true })
    await popover().waitFor({ state: 'hidden' })
    await expect.poll(() => header().getAttribute('aria-expanded')).toBe('false')
  })
})
