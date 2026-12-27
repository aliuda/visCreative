/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

// The hook itself, with a project that arrives when the test says so: in the app that moment depends on the speed of the machine.
let browser: Browser
let page: Page
let js: string
let css: string
const pageErrors: string[] = []
const collapsed = { open: false, tab: 'sessions', width: 440, split: false }

describe.skipIf(!existsSync(chromePath()))('dock layout while the page finds its project', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import React, { StrictMode, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { useDockLayout } from './dock-layout'
        import { RightDock } from './RightDock'
        function App() {
          const [project, setProject] = useState(undefined)
          const [layout, update, owner] = useDockLayout(project)
          window.resolveProject = id => flushSync(() => setProject(id))
          window.change = patch => flushSync(() => update(patch))
          window.shown = layout
          ;(window.frames_ ??= []).push(project + ' ' + layout.open)
          return window.withDock ? <RightDock layout={layout} owner={owner} onLayoutChange={update} library={<p>Library</p>} sessions={<p>Sessions</p>} /> : null
        }
        window.mount = () => flushSync(() => createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>))
      ` }, bundle: true, write: false, outdir: '/tmp/vis-dock-layout-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"development"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  }, 30_000)
  beforeEach(async () => { pageErrors.length = 0; await page.goto('http://localhost/'); await page.evaluate(() => localStorage.clear()) })
  afterEach(() => { expect(pageErrors).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  const load = async (storage: Record<string, unknown>, search = '') => {
    await page.goto(`http://localhost/${search}`)
    await page.evaluate(entries => { for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value)) }, storage)
    await page.addScriptTag({ content: js })
    await page.evaluate(() => (window as any).mount())
  }
  const shown = () => page.evaluate(() => (window as any).shown)
  const change = (patch: object) => page.evaluate(value => (window as any).change(value), patch)
  const resolveProject = (id: string | undefined) => page.evaluate(value => (window as any).resolveProject(value), id)
  const stored = (id: string) => page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? 'null'), `vis.dock.${id}`)

  it('keeps a dock that was expanded early, saves it, and goes on from there', async () => {
    await load({ 'vis.project': 'a', 'vis.dock.a': collapsed })
    expect(await shown()).toEqual(collapsed)
    await change({ open: true })
    await page.evaluate(() => { (window as any).frames_ = [] })
    await resolveProject('a')
    expect(await shown()).toEqual({ ...collapsed, open: true })
    expect(await stored('a')).toEqual({ ...collapsed, open: true })
    // Not even one frame of the collapsed dock
    expect(await page.evaluate(() => (window as any).frames_)).not.toContain('a false')
    await change({ width: 500 })
    expect(await stored('a')).toEqual({ ...collapsed, open: true, width: 500 })
    // The next visit starts from what was saved
    await load({}, '?space=a')
    expect(await shown()).toEqual({ ...collapsed, open: true, width: 500 })
  })

  it('leaves every other project alone, when the page falls back to one and when the author switches', async () => {
    await load({ 'vis.project': 'gone', 'vis.dock.b': collapsed, 'vis.dock.c': collapsed })
    await change({ open: true, width: 500 })
    await resolveProject('b')
    expect(await shown()).toEqual(collapsed)
    expect([await stored('b'), await stored('gone')]).toEqual([collapsed, null])
    await change({ open: true })
    await resolveProject('c')
    expect(await shown()).toEqual(collapsed)
    expect([await stored('b'), await stored('c')]).toEqual([{ ...collapsed, open: true }, collapsed])
  })

  it('writes nothing for an author who only looked', async () => {
    await load({ 'vis.project': 'a' })
    await resolveProject('a')
    expect(await stored('a')).toBeNull()
  })

  describe('while the author drags its edge', () => {
    const open = { ...collapsed, open: true }
    const handle = () => page.getByRole('separator')
    const width = async () => (await page.locator('.right-dock').boundingBox())!.width
    /** Pressed and moved 60 px to the left, not yet let go. */
    async function drag(storage: Record<string, unknown>, project?: string) {
      await page.setViewportSize({ width: 1600, height: 900 })
      await load(storage)
      await page.addStyleTag({ content: `${css} body { margin: 0 } #root { display: flex; justify-content: flex-end; height: 100vh }` })
      await page.evaluate(() => { (window as any).withDock = true; (window as any).change({}) })
      if (project) await resolveProject(project)
      await expect.poll(width).toBe(440)
      const box = (await handle().boundingBox())!
      await page.mouse.move(box.x + box.width / 2, 300)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2 - 60, 300, { steps: 4 })
      await expect.poll(width).toBe(500)
    }

    it('saves the width for the project the drag began in', async () => {
      await drag({ 'vis.dock.a': open }, 'a')
      await page.mouse.up()
      await expect.poll(() => stored('a')).toEqual({ ...open, width: 500 })
    })

    it.each([['open', open], ['collapsed', collapsed]])('ends it when another project opens, whose dock is %s', async (_, other) => {
      await drag({ 'vis.dock.a': open, 'vis.dock.b': { ...other, width: 360 } }, 'a')
      await resolveProject('b')
      await expect.poll(width).toBe(other.open ? 360 : 44)
      await page.mouse.move(700, 300, { steps: 4 })
      await page.mouse.up()
      expect([await stored('a'), await stored('b')]).toEqual([open, { ...other, width: 360 }])
      // Nothing of it is left behind for the next time the dock opens
      await change({ open: true })
      await expect.poll(width).toBe(360)
      expect(await page.locator('.right-dock.is-resizing').count()).toBe(0)
    })

    it('goes on when the project the page expected arrives meanwhile', async () => {
      await drag({ 'vis.project': 'a', 'vis.dock.a': open })
      await resolveProject('a')
      expect(await width()).toBe(500)
      await page.mouse.up()
      await expect.poll(() => stored('a')).toEqual({ ...open, width: 500 })
    })
  })
})
