/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

type Setup = { width?: number; height?: number; nodes?: ('image' | 'sourced' | 'script' | 'neighbor' | 'far' | 'frame')[] }
type Box = { left: number; top: number; right: number; bottom: number }
const BREAKPOINTS = [400, 485, 486, 708, 709, 934, 935, 970, 971, 1200]
let browser: Browser
let page: Page
let js: string
let css: string
const mount = async (setup: Setup) => {
  await page.evaluate(setup => (window as any).mount(setup), setup as any)
  await page.locator('.vis-canvas-toolbar').waitFor()
}
const resize = (width: number) => page.evaluate(async width => {
  document.querySelector<HTMLElement>('[data-canvas-surface]')!.style.width = `${width}px`
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}, width)
const select = (id: string) => page.locator(`.react-flow__node[data-id="${id}"] .vis-node-label`).click()
/** Everything is read in one pass, so a layout change between two reads cannot invent or hide a collision. */
const hud = () => page.evaluate(() => {
  const box = (selector: string) => {
    const element = document.querySelector(selector)
    if (!element) return null
    const { left, top, right, bottom } = element.getBoundingClientRect()
    return { left, top, right, bottom }
  }
  const slot = document.querySelector('.vis-minimap-slot')
  const reaches = (element: Element | null | undefined) => {
    if (!element) return false
    const { left, top, width, height } = element.getBoundingClientRect()
    return width > 0 && element.contains(document.elementFromPoint(left + width / 2, top + height / 2))
  }
  return {
    canvas: box('.react-flow')!, toolbar: box('.vis-canvas-toolbar')!, navigation: box('.vis-canvas-navigation')!,
    panel: box('.vis-prompt-panel'), minimap: slot && getComputedStyle(slot).opacity !== '0' ? box('.vis-minimap-slot') : null,
    upload: reaches(document.querySelector('.vis-canvas-toolbar [aria-label="Upload"]')), fit: reaches(document.querySelector('[aria-label="Fit canvas"]')),
    send: reaches(document.querySelector('.vis-prompt-panel [aria-label="Generate"], .vis-prompt-panel .vis-prompt-actions .vis-script-agent-tasks button')),
  }
})
const overlaps = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

describe.skipIf(!existsSync(chromePath()))('canvas controls', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import './app.css'
        import { CanvasView } from '@vis/canvas-ui'
        const root = createRoot(document.getElementById('root'))
        const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3" fill="teal"/></svg>')
        const asset = { type: 'asset', assetVersionId: 'asset', kind: 'image', mime: 'image/svg+xml', width: 400, height: 300 }
        const doc = { rev: 1, sessionId: 'director', assets: [], shots: [{ id: 'shot', rev: 1, description: 'Dawn', characterIds: [], sceneId: null, propIds: [], durationSec: 5 }] }
        const node = (nodeId, kind, x, y, content, extra = {}) => ({ nodeId, kind, title: nodeId, x, y, w: 360, h: 240, z: 0, layoutRevision: 1, createdAt: 1, updatedAt: 1,
          slots: [{ slotId: nodeId + '-main', slotKey: 'main', revision: 1, content }, ...(kind === 'frame' ? [] : [{ slotId: nodeId + '-prompt', slotKey: 'prompt', revision: 1, content: { type: 'text', body: 'A quiet harbour at dawn' } }])], ...extra })
        const all = {
          image: node('image', 'image', 0, 0, { type: 'empty' }),
          sourced: node('sourced', 'image', 0, 0, asset),
          script: node('script', 'script', 0, 0, { type: 'script', doc }),
          neighbor: node('neighbor', 'image', 420, 0, { type: 'empty' }),
          far: node('far', 'image', 4000, 3000, { type: 'empty' }),
          frame: node('frame', 'frame', -60, -60, { type: 'empty' }, { w: 900, h: 600, z: -1, frame: { title: 'Act one', color: 'blue' } }),
        }
        const histories = new Map([['sourced-main', [{ revision: 1, content: asset, createdAt: 1, actor: 'agent', isCurrent: true, source: { jobId: 'job', prompt: 'A harbour', usedPrompt: 'A harbour, soft light', usedPromptKind: 'revised', provider: 'mock', model: 'mock-image', params: {}, inputNodeIds: [] } }]]])
        const nothing = async () => {}
        const actions = { renderScriptSettingPicker: () => null, onLayout: nothing, onMove: nothing, onDelete() {}, onTextCommit: async () => 'ok', onCreateText() { window.ran = 'text' }, onCreateGenNode(kind) { window.ran = kind }, onSetInputs: nothing, onExtend: async () => '', onGenerate: nothing,
          onDownload() {}, onOpenSession() {}, onScriptAgent: nothing, scriptSessions: [{ sessionId: 'director', title: 'Director', agentKind: 'codex', archived: false }], onApply: nothing, onOrganize: nothing, onDropFiles() {},
          onImportWriting() {}, onCreateScript: nothing, onCreatePreviz: nothing, onCreateScene: nothing, onCreateTimeline: nothing, library: { label: 'Library', open: false, toggle() { window.ran = 'library' } } }
        let mounts = 0
        // The offset stands in for the project sidebar: fixed popovers must still land at the pointer.
        window.mount = ({ width = 1200, height = 720, nodes = [] }) => root.render(<LocaleProvider key={++mounts} locale="en" setLocale={() => {}}>
          <div data-canvas-surface style={{ position: 'relative', display: 'flex', width, height, marginLeft: 80 }}>
            <CanvasView nodes={nodes.map(name => all[name])} {...actions} assetUrl={() => picture} posterUrl={() => picture} histories={histories} />
          </div></LocaleProvider>)
      ` }, bundle: true, write: false, outdir: '/tmp/vis-hud-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage({ viewport: { width: 1360, height: 760 } })
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => console.error(error.message))
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  }, 30_000)
  beforeEach(async () => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
  })
  afterAll(async () => { await browser?.close() }, 30_000)

  it('keeps the toolbar and zoom bar at least 12px apart from 400 to 1200px', async () => {
    await mount({ nodes: ['image'] })
    const failures: string[] = []
    for (const width of new Set([...BREAKPOINTS, ...Array.from({ length: 81 }, (_, index) => 400 + index * 10)])) {
      await resize(width)
      const { canvas, toolbar, navigation, upload, fit } = await hud()
      const gap = navigation.left - toolbar.right
      if (gap < 12 || toolbar.left < canvas.left || navigation.right > canvas.right || !upload || !fit) failures.push(`${width}: gap ${gap}, upload ${upload}, fit ${fit}`)
      if (width < 709 && toolbar.right - toolbar.left > 230) failures.push(`${width}: toolbar ${toolbar.right - toolbar.left}`)
      if (width < 486 && navigation.right - navigation.left > 96) failures.push(`${width}: zoom bar ${navigation.right - navigation.left}`)
      if (width >= 935 && Math.abs((toolbar.left + toolbar.right - canvas.left - canvas.right) / 2) > 1) failures.push(`${width}: off center`)
    }
    expect(failures).toEqual([])
  }, 30_000)

  it('keeps every action reachable through More on a narrow canvas', async () => {
    await mount({ width: 1200, nodes: ['image'] })
    const names = () => page.locator('.vis-canvas-toolbar > button, .vis-canvas-navigation > button').evaluateAll(buttons => buttons.filter(button => button.getClientRects().length).map(button => button.getAttribute('aria-label')))
    const full = await names()
    expect(full).toHaveLength(19)
    await resize(420)
    const more = page.getByRole('button', { name: 'More tools', exact: true })
    await more.click()
    const menu = page.getByRole('menu', { name: 'More tools', exact: true })
    const items = await menu.locator('button').evaluateAll(buttons => buttons.map(button => ({ name: button.textContent, shown: button.getClientRects().length > 0 })))
    expect(items.every(item => item.shown)).toBe(true)
    expect([...await names(), ...items.map(item => item.name)].sort()).toEqual([...full].sort())
    await page.keyboard.press('End')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(items.at(-1)!.name)
    await page.keyboard.press('Escape')
    expect(await menu.count()).toBe(0)
    expect(await more.evaluate(element => element === document.activeElement)).toBe(true)
    await more.click()
    await menu.getByRole('menuitem', { name: 'Library', exact: true }).click()
    expect(await page.evaluate(() => (window as any).ran)).toBe('library')
    expect(await menu.count()).toBe(0)
  })

  it('opens the fixed context menu at the pointer inside the container-query canvas', async () => {
    await mount({ nodes: ['image'] })
    await page.mouse.click(300, 90, { button: 'right' })
    const box = (await page.locator('.vis-context-menu').boundingBox())!
    expect(Math.abs(box.x - 300)).toBeLessThanOrEqual(8)
    expect(Math.abs(box.y - 90)).toBeLessThanOrEqual(8)
  })

  it.each(['image', 'sourced', 'script'] as const)('keeps the %s prompt panel and its action clear of every control', async kind => {
    const failures: string[] = []
    for (const height of [720, 560]) for (const width of [...BREAKPOINTS, 560, 640, 800, 1050]) {
      await mount({ width, height, nodes: [kind, 'neighbor', 'far'] })
      await select(kind)
      await page.locator('.vis-prompt-panel').waitFor()
      await expect.poll(async () => (await hud()).send, { message: `${width}x${height} action` }).toBe(true)
      // Past the 120ms fade, so a minimap that stepped aside is really gone.
      await page.waitForTimeout(160)
      const state = await hud()
      const panel = state.panel!
      const spare = await page.locator('.vis-prompt-panel').evaluate(element => element.getBoundingClientRect().bottom - element.querySelector('.vis-prompt-footer, .vis-prompt-actions')!.getBoundingClientRect().bottom)
      if (Math.abs(spare) > 1.5) failures.push(`${width}x${height}: action row ${spare}px off the panel edge`)
      for (const name of ['toolbar', 'navigation', 'minimap'] as const) if (state[name] && overlaps(panel, state[name])) failures.push(`${width}x${height}: ${name}`)
      if (!state.upload || !state.send) failures.push(`${width}x${height}: upload ${state.upload}, send ${state.send}`)
      if (panel.left < state.canvas.left || panel.right > state.canvas.right || panel.top < state.canvas.top || panel.bottom > state.canvas.bottom) failures.push(`${width}x${height}: outside`)
      if (panel.right - panel.left > 480.5 || panel.bottom - panel.top > 360.5) failures.push(`${width}x${height}: ${panel.right - panel.left}x${panel.bottom - panel.top}`)
    }
    expect(failures).toEqual([])
  }, 60_000)

  it('draws the minimap at the size of its box with restrained colours', async () => {
    await mount({ nodes: ['frame', 'image', 'far'] })
    const map = await page.locator('.vis-minimap').evaluate(element => {
      const svg = element.querySelector('svg')!
      const mask = getComputedStyle(svg.querySelector('.react-flow__minimap-mask')!)
      const outer = element.getBoundingClientRect(), inner = svg.getBoundingClientRect()
      return { outer: [outer.width, outer.height], edges: [inner.left - outer.left, inner.top - outer.top, inner.right - outer.right, inner.bottom - outer.bottom],
        mask: [mask.fill, mask.stroke, mask.strokeWidth], nodes: [...svg.querySelectorAll('.react-flow__minimap-node')].map(node => [getComputedStyle(node).fill, getComputedStyle(node).stroke]) }
    })
    expect(map.outer).toEqual([164, 110])
    for (const edge of map.edges) expect(Math.abs(edge)).toBeLessThanOrEqual(2)
    expect(map.mask).toEqual(['rgba(20, 20, 20, 0.65)', 'rgb(165, 168, 255)', '1px'])
    expect(map.nodes.some(([fill, stroke]) => /0\.18\)$/.test(fill!) && /0\.6\)$/.test(stroke!))).toBe(true)
    expect(map.nodes.filter(([fill]) => fill === 'rgb(150, 150, 150)')).toHaveLength(2)
  })

  it('fades the minimap out when it has nothing to add', async () => {
    const slot = page.locator('.vis-minimap-slot')
    const opacity = () => slot.evaluate(element => getComputedStyle(element).opacity)
    await mount({ nodes: [] })
    await expect.poll(opacity).toBe('0')
    expect(await slot.evaluate(element => getComputedStyle(element).transitionDuration)).toBe('0.12s')
    await mount({ nodes: ['image'] })
    await expect.poll(opacity).toBe('0')
    await mount({ nodes: ['image', 'far'] })
    await page.getByRole('button', { name: 'Reset zoom', exact: true }).click()
    await expect.poll(opacity).toBe('1')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    expect(await slot.evaluate(element => getComputedStyle(element).transitionDuration)).toBe('0s')
  })
})
