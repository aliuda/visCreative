/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

type Setup = { monitors?: boolean; width?: number; height?: number; nodes?: ('image' | 'sourced' | 'audio' | 'script' | 'neighbor' | 'far' | 'frame')[]; locale?: 'en' | 'zh-CN'; dock?: { width: number | null; reserved?: number }; libraryOpen?: boolean; hud?: string }
type Box = { left: number; top: number; right: number; bottom: number }
const BREAKPOINTS = [400, 485, 486, 724, 725, 950, 951, 992, 993, 1200]
let browser: Browser
let page: Page
let js: string
let css: string
const mount = async (setup: Setup) => {
  // Until React has committed, the page still shows the canvas mounted before
  await page.evaluate(async setup => {
    (window as any).mount(setup)
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }, setup as any)
  await page.locator('.vis-canvas-toolbar').waitFor({ state: 'attached' })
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
        import { CanvasView, GenerationSettingsContext, openPreview } from '@vis/canvas-ui'
        import { MonitorChip } from '@vis/workbench-ui'
        import { PluginSidebar, PluginSidebarButton, usePluginSidebar } from './PluginSidebar'
        import { RightDock } from './RightDock'
        const root = createRoot(document.getElementById('root'))
        const picture = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3" fill="teal"/></svg>')
        const asset = { type: 'asset', assetVersionId: 'asset', kind: 'image', mime: 'image/svg+xml', width: 400, height: 300 }
        const doc = { rev: 1, sessionId: 'director', assets: [], shots: [{ id: 'shot', rev: 1, description: 'Dawn', characterIds: [], sceneId: null, propIds: [], durationSec: 5 }] }
        const node = (nodeId, kind, x, y, content, extra = {}) => ({ nodeId, kind, title: nodeId, x, y, w: 360, h: 240, z: 0, layoutRevision: 1, createdAt: 1, updatedAt: 1,
          slots: [{ slotId: nodeId + '-main', slotKey: 'main', revision: 1, content }, ...(kind === 'frame' ? [] : [{ slotId: nodeId + '-prompt', slotKey: 'prompt', revision: 1, content: { type: 'text', body: 'A quiet harbour at dawn' } }])], ...extra })
        const all = {
          image: node('image', 'image', 0, 0, { type: 'empty' }),
          sourced: node('sourced', 'image', 0, 0, asset),
          audio: node('audio', 'audio', 0, 0, { type: 'asset', assetVersionId: 'sound', kind: 'audio', mime: 'audio/wav' }),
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
        // A host's display that may have nothing to say, as a chip without a value
        const slot = hud => hud === undefined ? undefined : <Hud key="hud" text={hud} />
        const Hud = ({ text }) => { const [shown, setShown] = React.useState(text); window.setHud = setShown; return shown ? <button type="button">{shown}</button> : null }
        const canvas = (nodes, hud) => <CanvasView hudSlot={slot(hud)} nodes={nodes.map(name => all[name])} {...actions} history={{ undo() {}, redo() {} }} assetUrl={() => picture} posterUrl={() => picture} histories={histories} />
        // The page around a dock, as App.tsx lays it out: the Team inbox stands between the canvas and the dock
        const Docked = ({ nodes, dock: { width, reserved }, hud }) => {
          const [layout, setLayout] = React.useState({ open: true, tab: 'sessions', width, split: false })
          return <main className="app-main" style={{ height: '100vh' }}>
            <div className="app-stage"><div className="app-stage-content">
              <div className="app-workspace" data-canvas-surface>
                <div className="app-view-switch" data-canvas-obstacle="top"><div role="tablist"><button role="tab" aria-selected>Canvas</button><button role="tab">Board</button></div></div>
                {canvas(nodes, hud)}
              </div>
              {reserved ? <aside className="app-team-panel">Team</aside> : null}
            </div></div>
            <RightDock layout={layout} owner="project" onLayoutChange={patch => setLayout(current => ({ ...current, ...patch }))} reserved={reserved} library={<p>Library</p>} sessions={<input aria-label="Session search" style={{ margin: 200 }} />} />
          </main>
        }
        // Use actual top-layer controls alongside the canvas, with the same preview signal as the app.
        const model = { id: 'mock-image', kind: 'image', paramsSchema: {}, operations: ['image.outpaint'], operationSpecs: { 'image.outpaint': { prompt: 'optional', paramsSchema: {} } } }
        const catalog = { defaults: {}, providerTypes: [], providers: [{ id: 'mock', available: true, models: [model] }] }
        const Monitors = ({ nodes }) => {
          const [preview, setPreview] = React.useState(false)
          const space = { dock: { open: true, split: false, width: 400 }, reserved: 0 }
          const sidebar = usePluginSidebar({ space, stepAside: true })
          const chip = (label, placement) => <MonitorChip label={label} placement={placement} value={{ amount: '42', unit: 'tok/s' }} suspended={preview}>Details</MonitorChip>
          return <GenerationSettingsContext.Provider value={{ spaceId: 'test', catalog, onManage() {} }}>
            <header>{chip('Chat speed', 'below-end')}<PluginSidebarButton sidebar={sidebar} className="app-toolbar-button" /></header>
            <PluginSidebar sidebar={sidebar} space={space} owner="project" suspended={preview}>Panel</PluginSidebar>
            <div data-canvas-surface style={{ position: 'relative', display: 'flex', width: 1200, height: 700 }}>
              <CanvasView nodes={nodes.map(name => all[name])} {...actions} histories={histories} assetUrl={id => id === 'sound' ? 'data:audio/wav;base64,' : picture} posterUrl={() => picture}
                generationOperations={{ image: model.operations }} onSubmitOperation={nothing}
                onMediaAnalyze={async () => ({ durationMs: 5000, pointsMs: [1000, 2500] })}
                onPreviewOpenChange={setPreview} hudSlot={chip('Canvas speed', 'above-start')} />
            </div>
          </GenerationSettingsContext.Provider>
        }
        window.openPreview = openPreview
        window.mount = ({ monitors, width = 1200, height = 720, nodes = [], locale = 'en', dock, libraryOpen = false, hud }) => root.render(<LocaleProvider key={++mounts} locale={locale} setLocale={() => {}}>
          {monitors ? <Monitors nodes={nodes} /> : dock ? <Docked nodes={nodes} dock={dock} hud={hud} /> : <div data-canvas-surface style={{ position: 'relative', display: 'flex', width, height, marginLeft: 80 }}>
            <CanvasView nodes={nodes.map(name => all[name])} {...actions} library={{ ...actions.library, open: libraryOpen }} hudSlot={slot(hud)} assetUrl={() => picture} posterUrl={() => picture} histories={histories} />
          </div>}</LocaleProvider>)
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
    await page.setViewportSize({ width: 1360, height: 760 })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
  })
  afterAll(async () => { await browser?.close() }, 30_000)

  const dismissChatPopover = async () => {
    const trigger = page.getByRole('button', { name: 'Chat speed: 42 tok/s' })
    await trigger.press('Enter')
    const popover = page.getByRole('dialog', { name: 'Chat speed' })
    await expect.poll(() => popover.evaluate(el => el === document.activeElement)).toBe(true)
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
    await expect.poll(() => trigger.evaluate(el => el === document.activeElement)).toBe(true)
  }

  it('keeps the typed operation prompt until the second Escape dismisses its panel', async () => {
    await mount({ monitors: true, nodes: ['sourced'] })
    await select('sourced')
    await page.getByRole('button', { name: 'More operations', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Outpaint', exact: true }).click()
    const panel = page.getByRole('region', { name: 'Outpaint', exact: true })
    const prompt = panel.getByRole('textbox', { name: 'Prompt', exact: true })
    await prompt.fill('Extend the sky')
    await dismissChatPopover()
    expect(await prompt.isVisible()).toBe(true)
    expect(await prompt.textContent()).toBe('Extend the sky')
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'detached' })
  })

  it('gives Escape to the chat popover and preserves unsaved audio split edits behind it', async () => {
    await mount({ monitors: true, nodes: ['audio'] })
    await select('audio')
    await page.getByRole('button', { name: 'Smart split', exact: true }).click()
    const point = page.getByRole('slider', { name: 'Split point 1', exact: true })
    await point.press('ArrowRight')
    expect(await point.getAttribute('aria-valuenow')).toBe('1100')

    await dismissChatPopover()
    expect(await point.getAttribute('aria-valuenow')).toBe('1100')
    await page.keyboard.press('Escape')
    await point.waitFor({ state: 'detached' })
  })

  it.each(['Chat speed: 42 tok/s', 'Canvas speed: 42 tok/s', 'Plugin sidebar'])('keeps Space inside %s and suspends the popover for a separate media preview', async name => {
    await mount({ monitors: true, nodes: ['sourced'] })
    await select('sourced')
    const trigger = page.getByRole('button', { name, exact: true })
    await trigger.click()
    const popover = page.locator('.vis-monitor-popover:popover-open')
    await expect.poll(() => popover.evaluate(el => el === document.activeElement)).toBe(true)
    const preview = page.getByRole('dialog', { name: 'Media preview' })
    await page.keyboard.press('Space')
    expect(await popover.isVisible()).toBe(true)
    expect(await preview.count()).toBe(0)

    // Another command can open the preview without clicking outside the popover first.
    await page.evaluate(() => (window as any).openPreview('sourced'))
    await preview.waitFor()
    await popover.waitFor({ state: 'hidden' })
    await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false')
    await trigger.evaluate(el => (el as HTMLButtonElement).click())
    expect(await popover.count()).toBe(0)
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await trigger.click()
    await popover.waitFor()
  })

  it('keeps the toolbar and zoom bar at least 12px apart from 400 to 1200px', async () => {
    await mount({ nodes: ['image'] })
    const failures: string[] = []
    for (const width of new Set([...BREAKPOINTS, ...Array.from({ length: 81 }, (_, index) => 400 + index * 10)])) {
      await resize(width)
      const { canvas, toolbar, navigation, upload, fit } = await hud()
      const gap = navigation.left - toolbar.right
      if (gap < 12 || toolbar.left < canvas.left || navigation.right > canvas.right || !upload || !fit) failures.push(`${width}: gap ${gap}, upload ${upload}, fit ${fit}`)
      if (width < 725 && toolbar.right - toolbar.left > 230) failures.push(`${width}: toolbar ${toolbar.right - toolbar.left}`)
      if (width < 486 && navigation.right - navigation.left > 96) failures.push(`${width}: zoom bar ${navigation.right - navigation.left}`)
      if (width >= 951 && Math.abs((toolbar.left + toolbar.right - canvas.left - canvas.right) / 2) > 1) failures.push(`${width}: off center`)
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

  it('opens the extend menu over the next card, not behind it', async () => {
    await mount({ nodes: ['sourced', 'neighbor'] })
    await page.getByRole('button', { name: 'Reset zoom', exact: true }).click()
    await select('sourced')
    await page.getByRole('button', { name: 'Extend node', exact: true }).click()
    const reached = await page.locator('.vis-node-extend-menu').evaluate(menu => {
      const box = menu.getBoundingClientRect(), next = document.querySelector('.react-flow__node[data-id="neighbor"]')!.getBoundingClientRect()
      return { over: box.right > next.left + 20, buttons: [...menu.querySelectorAll('button')].map(button => {
        const { left, top, width, height } = button.getBoundingClientRect()
        return [0.1, 0.5, 0.9].every(part => button.contains(document.elementFromPoint(left + width * part, top + height / 2)))
      }) }
    })
    expect(reached).toEqual({ over: true, buttons: [true, true, true] })
  })

  it('puts the card toolbar away during a drag and under a context menu, and keeps it for its own menu', async () => {
    await mount({ nodes: ['sourced'] })
    await select('sourced')
    const toolbar = page.locator('.vis-operations-toolbar')
    await expect.poll(() => toolbar.isVisible()).toBe(true)
    await page.getByRole('button', { name: 'More operations', exact: true }).click()
    await page.getByRole('menu', { name: 'More operations', exact: true }).waitFor()
    expect(await toolbar.isVisible()).toBe(true)
    await page.keyboard.press('Escape')
    const card = (await page.locator('.react-flow__node[data-id="sourced"]').boundingBox())!
    const at = { x: card.x + card.width / 2, y: card.y + card.height / 2 }
    await page.mouse.move(at.x, at.y)
    await page.mouse.down()
    await page.mouse.move(at.x - 60, at.y - 40, { steps: 5 })
    await expect.poll(() => toolbar.isVisible()).toBe(false)
    await page.mouse.up()
    await expect.poll(() => toolbar.isVisible()).toBe(true)
    await page.mouse.click(at.x - 60, at.y - 40, { button: 'right' })
    await page.locator('.vis-context-menu').waitFor()
    expect(await toolbar.isVisible()).toBe(false)
    await page.keyboard.press('Escape')
    await expect.poll(() => toolbar.isVisible()).toBe(true)
  })

  it('keeps card labels and handles at their size when zoomed in', async () => {
    await mount({ nodes: ['sourced'] })
    await page.getByRole('button', { name: 'Reset zoom', exact: true }).click()
    await select('sourced')
    const sizes = () => page.evaluate(() => {
      const card = document.querySelector('.react-flow__node[data-id="sourced"]')!
      const label = card.querySelector<HTMLElement>('.vis-node-label')!
      const handle = card.querySelector('.vis-node-extension > button')!.getBoundingClientRect()
      const { right } = card.getBoundingClientRect()
      return { zoom: new DOMMatrix(getComputedStyle(document.querySelector('.react-flow__viewport')!).transform).a,
        text: Math.round(11 * label.getBoundingClientRect().height / label.offsetHeight), handle: Math.round(handle.width), gap: Math.round(handle.left - right) }
    })
    expect(await sizes()).toEqual({ zoom: 1, text: 11, handle: 22, gap: 16 })
    for (let step = 0; step < 4; step++) await page.getByRole('button', { name: 'Zoom in on canvas', exact: true }).click()
    await expect.poll(async () => (await sizes()).zoom).toBeGreaterThan(1.7)
    const { text, handle } = await sizes()
    expect(text).toBeLessThanOrEqual(12)
    expect(handle).toBeLessThanOrEqual(24)
  })

  const openExtend = async () => {
    const trigger = page.getByRole('button', { name: 'Extend node', exact: true })
    await trigger.focus()
    await page.keyboard.press('Enter')
    await page.locator('.vis-node-extend-menu').waitFor()
    return trigger
  }
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName)

  it('moves the focus through the extend menu and back to its button', async () => {
    await mount({ nodes: ['sourced', 'neighbor'] })
    await select('sourced')
    await openExtend()
    expect(await focused()).toBe('Extend with image generation')
    await page.keyboard.press('Tab')
    expect(await focused()).toBe('Extend with audio generation')
    await page.keyboard.press('ArrowDown')
    expect(await focused()).toBe('Extend with video generation')
    await page.keyboard.press('Escape')
    const menu = page.locator('.vis-node-extend-menu')
    await expect.poll(() => menu.count()).toBe(0)
    expect(await focused()).toBe('Extend node')
    // Escape closed the menu and left the card selected
    expect(await page.locator('.react-flow__node.selected').count()).toBe(1)
    await page.keyboard.press('Enter')
    await menu.waitFor()
    await page.keyboard.press('Shift+Tab')
    await expect.poll(() => menu.count()).toBe(0)
    expect(await focused()).toBe('Extend node')
    await page.keyboard.press('Enter')
    await menu.waitFor()
    await page.keyboard.press('End')
    await page.keyboard.press('Tab')
    await expect.poll(() => menu.count()).toBe(0)
    expect(await focused()).not.toMatch(/^Extend with/)
  })

  it('closes the extend menu on a press on the canvas or the dock, and when the focus leaves', async () => {
    await page.setViewportSize({ width: 1000, height: 760 })
    await mount({ nodes: ['sourced'], dock: { width: null } })
    await select('sourced')
    const menu = page.locator('.vis-node-extend-menu')
    const field = page.getByRole('textbox', { name: 'Session search', exact: true })
    for (const leave of [() => field.click({ force: true }), () => page.getByRole('tab', { name: 'Sessions', exact: true }).click(), () => field.focus()]) {
      await openExtend()
      await leave()
      await expect.poll(() => menu.count()).toBe(0)
    }
    await openExtend()
    await page.mouse.click(30, 300)
    await expect.poll(() => menu.count()).toBe(0)
  })

  it('opens the extend menu where it can be reached when its button is beside a floating dock', async () => {
    for (const viewport of [1020, 800]) {
      await page.setViewportSize({ width: viewport, height: 760 })
      await mount({ nodes: ['sourced'], dock: { width: null } })
      await select('sourced')
      const place = () => page.evaluate(() => ({ button: document.querySelector('.vis-node-extension > button')!.getBoundingClientRect().right, dock: document.querySelector('.right-dock-surface')!.getBoundingClientRect().left }))
      // Pan until the button ends 4px before the dock
      await page.mouse.move(12, 300)
      let last: number | undefined
      await expect.poll(async () => {
        const { button, dock } = await place()
        const off = button - (dock - 4)
        // The opening fit or the last wheel may still be moving the canvas
        const held = off === last
        last = off
        if (!held) return Infinity
        // React Flow pans by half of what the wheel turns, so turning by `off` would only halve the distance on each poll
        if (Math.abs(off) > 1) { last = undefined; await page.mouse.wheel(off * 2, 0) }
        return Math.abs(off)
      }, { timeout: 5000 }).toBeLessThanOrEqual(1)
      await page.locator('.vis-node-extension > button').click()
      await page.locator('.vis-node-extend-menu').waitFor()
      const hit = await page.evaluate(() => {
        const reaches = (element: Element) => { const { left, top, width, height } = element.getBoundingClientRect(); return [0.05, 0.5, 0.95].every(part => element.contains(document.elementFromPoint(left + width * part, top + height / 2))) }
        return [document.querySelector('.vis-node-extension > button')!, ...document.querySelectorAll('.vis-node-extend-menu button')].map(reaches)
      })
      expect(hit, `${viewport}px`).toEqual([true, true, true, true])
    }
  })

  it('lays every control out inside what a floating dock leaves in view', async () => {
    const failures: string[] = []
    // width: null is the default 360px, 320 the smallest and 560 the largest the author can set; 340 is the Team inbox
    for (const viewport of [1020, 860, 800, 700, 560]) for (const width of [null, 320, 560]) for (const reserved of [0, 340]) {
      if (viewport - reserved - 44 < 160) continue
      await page.setViewportSize({ width: viewport, height: 760 })
      await mount({ nodes: ['image', 'far'], dock: { width, reserved } })
      const state = await page.evaluate(() => {
        const shown = (element: Element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && element.getClientRects().length > 0
        const canvas = document.querySelector('.react-flow')!.getBoundingClientRect(), dock = document.querySelector('.right-dock-surface')!.getBoundingClientRect()
        const edge = Math.min(canvas.right, dock.left)
        const controls = [...document.querySelectorAll('.app-view-switch [role=tab], .vis-canvas-history button, .vis-canvas-toolbar button, .vis-canvas-navigation button')].filter(shown)
        const buried = controls.filter(control => {
          const { left, right, top, width, height } = control.getBoundingClientRect()
          return left < canvas.left || right > edge || ![0.1, 0.5, 0.9].every(part => control.contains(document.elementFromPoint(left + width * part, top + height / 2)))
        })
        const panels = [...document.querySelectorAll('.app-view-switch, .react-flow__panel')].filter(shown).map(panel => ({ name: panel.className, box: panel.getBoundingClientRect() }))
        const crossed = panels.flatMap(({ name, box }, index) => panels.slice(index + 1).filter(other => box.left < other.box.right && box.right > other.box.left && box.top < other.box.bottom && box.bottom > other.box.top).map(other => `${name} x ${other.name}`))
        return { room: edge - canvas.left, inset: getComputedStyle(document.querySelector('.app-main')!).getPropertyValue('--vis-dock-inset'), overlap: Math.max(0, canvas.right - dock.left), count: controls.length, buried: buried.map(control => control.getAttribute('aria-label') ?? control.textContent), crossed }
      })
      const at = `${viewport}/${width}/${reserved}, ${state.room}px in view`
      if (parseFloat(state.inset) !== state.overlap) failures.push(`${at}: inset ${state.inset} for ${state.overlap}px covered`)
      if (state.buried.length) failures.push(`${at}: buried ${state.buried}`)
      if (state.crossed.length) failures.push(`${at}: ${state.crossed}`)
      if (state.room >= 160 ? state.count < 6 : state.count) failures.push(`${at}: ${state.count} controls`)
      if (state.room < 160) continue
      await page.getByRole('button', { name: 'More tools', exact: true }).click()
      const menu = await page.evaluate(() => {
        const edge = Math.min(document.querySelector('.react-flow')!.getBoundingClientRect().right, document.querySelector('.right-dock-surface')!.getBoundingClientRect().left)
        const { left, right } = document.querySelector('.vis-toolbar-menu')!.getBoundingClientRect()
        const names = [...document.querySelectorAll('.vis-canvas-toolbar > button, .vis-toolbar-menu button')].filter(button => button.getClientRects().length).map(button => button.getAttribute('aria-label') ?? button.textContent)
        // Scrolled into view one by one, each item has to be the thing under the pointer
        const buried = [...document.querySelectorAll('.vis-toolbar-menu button')].filter(button => button.getClientRects().length).filter(button => {
          button.scrollIntoView({ block: 'nearest' })
          const { left, top, width, height } = button.getBoundingClientRect()
          return ![0.05, 0.5, 0.95].every(part => button.contains(document.elementFromPoint(left + width * part, top + height / 2)))
        }).map(button => button.textContent)
        return { buried, inside: left >= 0 && right <= edge, tools: ['Text', 'Generate image', 'Generate audio', 'Generate video', 'Upload', 'Library'].filter(name => !names.includes(name)) }
      })
      if (!menu.inside) failures.push(`${at}: the menu leaves the view`)
      if (menu.buried.length) failures.push(`${at}: covered in the menu ${menu.buried}`)
      if (menu.tools.length) failures.push(`${at}: nowhere to find ${menu.tools}`)
    }
    expect(failures).toEqual([])
  }, 60_000)

  it('closes More when another layout takes it away, so a card gets its toolbar back', async () => {
    await page.setViewportSize({ width: 1020, height: 760 })
    await mount({ nodes: ['sourced'], dock: { width: null } })
    await select('sourced')
    const toolbar = page.getByRole('toolbar', { name: 'Node operations', exact: true })
    await expect.poll(() => toolbar.isVisible()).toBe(true)
    await page.getByRole('button', { name: 'More tools', exact: true }).click()
    await expect.poll(() => toolbar.isVisible()).toBe(false)
    await page.setViewportSize({ width: 1280, height: 760 })
    await expect.poll(() => page.locator('.vis-toolbar-menu').count()).toBe(0)
    await expect.poll(() => toolbar.isVisible()).toBe(true)
  })

  it('centers the empty canvas legend in what is in view, in both languages', async () => {
    for (const locale of ['en', 'zh-CN'] as const) for (const viewport of [1020, 860, 800, 560]) {
      await page.setViewportSize({ width: viewport, height: 760 })
      await mount({ locale, dock: { width: null } })
      const { left, right, edge } = await page.locator('.vis-empty-shortcuts').evaluate(section => {
        const boxes = [...section.querySelectorAll('h2, p, dt, dd')].filter(element => element.getClientRects().length).map(element => element.getBoundingClientRect())
        return { left: Math.min(...boxes.map(box => box.left)), right: Math.max(...boxes.map(box => box.right)), edge: document.querySelector('.right-dock-surface')!.getBoundingClientRect().left }
      })
      expect(left, `${locale} ${viewport}`).toBeGreaterThanOrEqual(0)
      expect(right, `${locale} ${viewport}`).toBeLessThanOrEqual(edge)
      expect(Math.abs(left - (edge - right)), `${locale} ${viewport}`).toBeLessThanOrEqual(2)
    }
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

  it('keeps accent fill and border on open or pressed canvas tools while hovered', async () => {
    await mount({ nodes: ['image'], libraryOpen: true })
    const library = page.locator('.vis-canvas-toolbar > button[aria-expanded="true"]')
    const working = page.locator('.vis-canvas-toolbar > button.vis-working-toggle')
    const plain = page.locator('.vis-canvas-toolbar > button[aria-label="Text"]')
    await working.click()
    await expect.poll(() => working.getAttribute('aria-pressed')).toBe('true')
    // Confirm hover styles apply on a resting tool before checking selected ones
    expect(await plain.evaluate(el => getComputedStyle(el).backgroundImage)).toBe('none')
    await plain.hover()
    await expect.poll(() => plain.evaluate(el => getComputedStyle(el).backgroundImage)).toContain('linear-gradient')
    for (const button of [library, working]) {
      await button.hover()
      const state = await button.evaluate(el => {
        const style = getComputedStyle(el)
        return { bg: style.backgroundColor, bgImage: style.backgroundImage, border: style.borderTopColor, shadow: style.boxShadow }
      })
      expect(state).toEqual({ bg: 'rgba(123, 127, 255, 0.18)', bgImage: 'none', border: 'rgb(123, 127, 255)', shadow: 'none' })
    }
  })

  describe('the display of the host at the lower left', () => {
    const chip = () => page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>('.vis-canvas-hud'), content = panel?.firstElementChild
      if (!panel || !content) return null
      const { width, height } = panel.getBoundingClientRect(), { left, top, right, bottom } = content.getBoundingClientRect()
      return { obstacle: panel.dataset.canvasObstacle, size: [width, height], shown: content.getClientRects().length > 0 && getComputedStyle(content).visibility === 'visible', box: { left, top, right, bottom } }
    })
    const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    /** A fixed control of the host, as the first-run card is */
    const obstruct = (style: string) => page.evaluate(async style => {
      document.querySelector('#obstacle')?.remove()
      if (style) {
        const card = Object.assign(document.createElement('div'), { id: 'obstacle' })
        card.dataset.canvasObstacle = 'bottom'
        card.style.cssText = `position: absolute; width: 300px; height: 120px; left: 16px; ${style}`
        document.querySelector('[data-canvas-surface]')!.append(card)
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, style)

    it('shows from 951px in at most 160px, clear of the tools, and keeps an empty obstacle below that', async () => {
      await mount({ width: 951, nodes: ['image'], hud: 'A display with far more words than fit' })
      const { canvas, toolbar, navigation } = await hud()
      const wide = (await chip())!
      expect(wide).toMatchObject({ obstacle: 'bottom', shown: true })
      expect(wide.size[0]).toBe(160)
      expect(wide.box.left - canvas.left).toBe(15)
      expect(toolbar.left - wide.box.right).toBeGreaterThanOrEqual(12)
      // As high as the zoom bar, on the same line
      expect([wide.box.top, wide.box.bottom]).toEqual([navigation.top, navigation.bottom])
      await resize(950)
      expect(await chip()).toMatchObject({ obstacle: 'bottom', shown: false, size: [0, 0] })
      expect((await hud()).toolbar.left - (await hud()).canvas.left).toBe(15)
      await resize(1200)
      expect(await chip()).toMatchObject({ shown: true })
    })

    it('has no box without a value and none without a host display', async () => {
      await mount({ hud: '' })
      expect(await chip()).toMatchObject({ obstacle: 'bottom', shown: false, size: [0, 0] })
      await page.evaluate(() => (window as any).setHud('≈ 42 tok/s'))
      await frames()
      expect(await chip()).toMatchObject({ shown: true })
      await mount({})
      expect(await chip()).toBeNull()
    })

    it('gives way to a control that comes, moves or goes, and to nothing else', async () => {
      await mount({ nodes: ['image'], hud: '≈ 42 tok/s' })
      await obstruct('bottom: 16px')
      expect(await chip()).toMatchObject({ obstacle: 'bottom', shown: false, size: [0, 0] })
      // Moved without a new size
      await page.evaluate(() => { document.querySelector<HTMLElement>('#obstacle')!.style.bottom = '72px' })
      await frames()
      expect(await chip()).toMatchObject({ shown: true })
      await page.evaluate(() => { document.querySelector<HTMLElement>('#obstacle')!.style.bottom = '20px' })
      await frames()
      expect(await chip()).toMatchObject({ shown: false })
      await obstruct('')
      expect(await chip()).toMatchObject({ shown: true })
      // Hidden controls have empty boxes, and a selected card is the author's work
      await obstruct('bottom: 16px; display: none')
      expect(await chip()).toMatchObject({ shown: true })
      await page.evaluate(() => { const card = document.querySelector<HTMLElement>('#obstacle')!; card.dataset.canvasObstacle = 'selection'; card.style.display = 'block' })
      await frames()
      expect(await chip()).toMatchObject({ shown: true })
    })

    it('leaves while a floating dock covers part of the canvas', async () => {
      await page.setViewportSize({ width: 1030, height: 760 })
      await mount({ nodes: ['image'], dock: { width: 320 }, hud: '≈ 42 tok/s' })
      expect(await page.locator('.app-main').getAttribute('data-canvas-room')).not.toBeNull()
      expect(await chip()).toMatchObject({ obstacle: 'bottom', shown: false, size: [0, 0] })
      await page.setViewportSize({ width: 1360, height: 760 })
      await frames()
      expect(await chip()).toMatchObject({ shown: true })
    })

    it('stays clear of a prompt panel', async () => {
      await mount({ width: 1000, height: 420, nodes: ['image'], hud: '≈ 42 tok/s' })
      await select('image')
      await page.locator('.vis-prompt-panel').waitFor()
      await expect.poll(async () => { const { panel } = await hud(); return !!panel && overlaps(panel, (await chip())!.box) }).toBe(false)
    })
  })
})
