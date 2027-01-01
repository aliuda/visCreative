/// <reference types="node" />
import { existsSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

type Tab = 'media' | 'settings' | 'memory'
type Locale = 'en' | 'zh-CN'
/** The session is the picked one; readOnly is a cloud project for a viewer: no settings, no import. */
type Setup = { tab?: Tab; locale?: Locale; session?: 'none' | 'short' | 'long'; running?: boolean; runs?: boolean; readOnly?: boolean; bare?: boolean; fail?: string[] }
type Row = { name: string; height: number; controls: { name: string; slot: 'search' | 'add' | 'start' | 'other'; left: number; right: number; top: number; height: number; cut: boolean }[] }

const WIDTHS = [320, 400, 560]
const TABS: Tab[] = ['media', 'settings', 'memory']
const LOCALES: Locale[] = ['en', 'zh-CN']
const WORDS = {
  en: { media: ['Import media', 'Organize with Agent'], settings: ['New setting', 'Group into settings'], memory: ['New memory', 'Organize memory'], more: 'More memory actions', menu: ['Save as skill draft', 'Export MEMORY.md', 'Memory settings'], open: 'Open library session' },
  'zh-CN': { media: ['导入素材', '让 Agent 整理'], settings: ['新建设定', '整理成设定'], memory: ['新建记忆', '整理记忆'], more: '更多记忆操作', menu: ['存为 Skill 草稿', '导出 MEMORY.md', '记忆设置'], open: '打开资产库会话' },
} as const
const STATES: [string, Setup][] = [
  ['no session yet', {}],
  ['a short session title', { session: 'short' }],
  ['a long session title, running, with recent runs', { session: 'long', running: true, runs: true }],
]
let browser: Browser
let page: Page
let js: string
let css: string
const pageErrors: string[] = []

const mount = async (width: number, setup: Setup = {}) => {
  await page.setViewportSize({ width, height: 800 })
  await page.evaluate(async setup => {
    (window as any).mount(setup)
    await new Promise(resolve => setTimeout(resolve, 30))
    await document.fonts.ready
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  }, setup as any)
}
const tab = (name: string | RegExp) => page.getByRole('tab', { name, exact: typeof name === 'string' })
const button = (name: string) => page.getByRole('button', { name, exact: true })

/** The rows of controls above the list, read in one pass. */
const toolbar = () => page.evaluate(() => {
  const tools = document.querySelector<HTMLElement>('.library-panel-tools')!
  const rowsOf = (selector: string, root: ParentNode = document) => [...root.querySelectorAll<HTMLElement>(selector)]
  const rows = [...rowsOf('.library-search-row', tools), ...rowsOf('.library-run-actions', tools), ...rowsOf('.library-filter-toggles')].map((row): Row => ({
    name: row.className, height: row.getBoundingClientRect().height,
    controls: rowsOf('input, button', row).map(control => {
      const { left, right, top, height } = control.getBoundingClientRect()
      // A title that ends in an ellipsis is meant to be cut; nothing else is
      const words = [control, ...control.querySelectorAll<HTMLElement>('*')].filter(element => element instanceof HTMLElement && getComputedStyle(element).textOverflow !== 'ellipsis')
      return { name: control.getAttribute('aria-label') || control.textContent!.trim(), left, right, top, height, cut: words.some(element => element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1 && element instanceof HTMLButtonElement),
        slot: control.matches('input') ? 'search' : row.matches('.library-search-row') ? 'add' : control.matches('.library-run-start') ? 'start' : 'other' }
    }),
  }))
  return {
    rows, width: tools.getBoundingClientRect().width,
    overflowing: [document.documentElement, document.querySelector('.library-panel')!, document.querySelector('.library-panel-header')!, document.querySelector('.library-panel-body')!, tools, ...tools.querySelectorAll('div')]
      .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className || element.tagName),
    gaps: [...tools.querySelectorAll<HTMLElement>('.library-search-row + *, .library-run-actions + *')].map(element => element.getBoundingClientRect().top - element.previousElementSibling!.getBoundingClientRect().bottom),
  }
})
type Toolbar = Awaited<ReturnType<typeof toolbar>>
/** What is wrong with a toolbar at any width, in any language and state. */
const faults = ({ rows, width, overflowing, gaps }: Toolbar) => [
  ...overflowing.map(name => `${name} overflows`),
  ...gaps.filter(gap => Math.abs(gap - 8) > 0.5).map(gap => `${gap}px between lines`),
  ...rows.flatMap(({ name, height, controls }) => {
    const size = controls[0]!.slot === 'search' ? 32 : 28
    return [
      ...(Math.abs(height - size) > 0.5 ? [`${name} is ${height}px high`] : []),
      ...controls.flatMap((control, index) => [
        ...(Math.abs(control.top - controls[0]!.top) > 2 ? [`${control.name} wrapped`] : []),
        ...(Math.abs(control.height - size) > 0.5 ? [`${control.name} is ${control.height}px high`] : []),
        ...(control.left < 15.5 || control.right > width - 15.5 ? [`${control.name} leaves the margins: ${control.left} to ${control.right}`] : []),
        ...(index && control.left < controls[index - 1]!.right ? [`${control.name} covers ${controls[index - 1]!.name}`] : []),
        ...(control.cut ? [`${control.name} is cut`] : []),
      ]),
    ]
  }),
]
const slot = ({ rows }: Toolbar, name: Row['controls'][number]['slot']) => rows.flatMap(row => row.controls).filter(control => control.slot === name)

describe.skipIf(!existsSync(chromePath()))('Library toolbar', () => {
  beforeAll(async () => {
    const built = await build({
      stdin: { resolveDir: import.meta.dirname, loader: 'tsx', contents: `
        import { useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import '@vis/ui-kit/theme.css'
        import { LibraryPanel } from '@vis/library-ui'
        import { ActionMenu } from '../../../../packages/library/ui/src/memory/ActionMenu'
        import './app.css'
        import './right-dock.css'
        import '../../../../packages/library/ui/src/library.css'
        const TITLES = { short: 'Curator', long: 'Harbor storyboard, second pass with the night market 港口分镜第二轮整理与夜市场景' }
        let root
        window.mount = ({ tab = 'media', locale = 'en', session = 'none', running = false, runs = false, readOnly = false, bare = false, fail = [] }) => {
          window.calls = []
          const picked = session === 'none' ? null : 'session'
          const host = {
            call: async (method, params) => {
              window.calls.push(method)
              if (method === 'entity.create') throw { code: 'conflict', message: 'Taken', data: { reason: 'entity.name_taken', params: { entityId: 'taken' } } }
              if (fail.includes(method)) throw new Error('The library is busy')
              if (method === 'library.state') return { sessionId: picked, unlabeled: { total: 3, needsViewing: 2 }, pendingProposals: 0 }
              if (method === 'library.runList') return { runs: runs ? [{ runId: 'run', kind: params.kind, sessionId: 'session', startedAt: 1, changeCount: 3 }] : [] }
              if (method === 'memory.list') return { items: [], state: { confirmed: true, entries: 0, pendingProposals: 0, conflicts: 0, stale: 0, prefix: { tokens: 0, soft: 1200, hard: 1500, reserve: 300 }, demoted: [], organizer: { sessionId: null, autoOrganize: null } }, links: [] }
              if (method === 'memory.runList') return { runs: [] }
              if (method === 'memory.export') return { fileName: 'MEMORY.md', markdown: '' }
              if (method === 'series.entityList' || method === 'memory.seriesList') return { series: null, items: [] }
              if (method === 'asset.list') return { items: [], facets: { categories: [], tags: [] } }
              return { items: [] }
            },
            onEvent: () => () => {}, sessions: async () => picked ? [{ sessionId: 'session', title: TITLES[session], running, agentKind: 'codex', model: null }] : [],
            assetUrl: () => '', posterUrl: () => '', onClose() {}, focusNode() {}, nodeTitle() {}, versions: async () => [], showMedia() {}, openSession: id => window.calls.push('open ' + id), sendLibraryTask: async () => {},
            saveMemoryFile: name => window.calls.push('save ' + name),
            ...(readOnly ? { settings: false, labels: false } : { importFiles: async () => {} }),
            ...(bare ? {} : { sendMemoryTask: async () => {}, createSkillDraft: async () => {} }),
          }
          function App() {
            const [shown, setShown] = useState(tab)
            return <div className="right-dock" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%' }}>
              <div className="right-dock-panes"><div className="right-dock-pane"><LibraryPanel docked host={host} tab={shown} onTabChange={setShown} /></div></div></div>
          }
          draw(<App />, locale)
        }
        const draw = (children, locale = 'en') => {
          root?.unmount()
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<LocaleProvider locale={locale} setLocale={() => {}}>{children}</LocaleProvider>))
        }
        window.menu = refused => {
          window.calls = []
          function Menu() {
            const [disabled, setDisabled] = useState(false)
            window.disable = value => flushSync(() => setDisabled(value))
            return <aside className="library-panel" style={{ padding: 8 }} onPointerDown={event => event.stopPropagation()}><p id="outside">Outside</p><ActionMenu label="Actions" disabled={disabled} note={<p className="memory-menu-note">Locked</p>}
              items={['One', 'Two', 'Three'].map(label => ({ key: label, label, refused, onSelect: () => window.calls.push(label) }))} /></aside>
          }
          draw(<Menu />)
        }
      ` }, bundle: true, write: false, outdir: '/tmp/vis-library-toolbar-bundle', format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
    })
    js = built.outputFiles.find(file => file.path.endsWith('.js'))!.text
    css = built.outputFiles.find(file => file.path.endsWith('.css'))!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
    page = await browser.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror', error => pageErrors.push(error.message))
    // Served, because crypto.randomUUID needs a secure context
    await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }))
  }, 30_000)
  beforeEach(async () => {
    pageErrors.length = 0
    await page.goto('http://localhost/')
    await page.addStyleTag({ content: css })
    await page.addScriptTag({ content: js })
  })
  afterEach(() => { expect(pageErrors).toEqual([]) })
  afterAll(async () => { await browser?.close() }, 30_000)

  describe.each(WIDTHS)('%ipx wide', width => {
    it.each(LOCALES)('keeps every row on one line in every state (%s)', async locale => {
      const found: string[] = []
      for (const [state, setup] of STATES) {
        const adds: { left: number; right: number }[] = []
        for (const name of TABS) {
          await mount(width, { ...setup, tab: name, locale })
          const measured = await toolbar()
          found.push(...faults(measured).map(fault => `${name}, ${state}: ${fault}`))
          const [add, start] = WORDS[locale][name]
          expect(slot(measured, 'add').map(control => control.name)).toEqual([add])
          expect(slot(measured, 'start').map(control => control.name)).toEqual([start])
          expect(measured.rows.map(row => row.name)).toEqual(['library-search-row', 'library-run-actions', ...(name === 'media' ? ['library-filter-toggles'] : [])])
          if (name !== 'memory') expect(await button(WORDS[locale].open).count()).toBe(setup.session ? 1 : 0)
          const addBox = slot(measured, 'add')[0]!
          const row2Tail = measured.rows[1]!.controls.at(-1)!
          expect(Math.abs(row2Tail.right - addBox.right)).toBeLessThanOrEqual(1)
          adds.push(addBox)
        }
        // The same place and size in every tab, so the search keeps its width too
        for (const edge of ['left', 'right'] as const) expect(Math.max(...adds.map(add => add[edge])) - Math.min(...adds.map(add => add[edge]))).toBeLessThanOrEqual(1)
      }
      expect(found).toEqual([])
    })

    it.each(LOCALES)('holds in a wider font, as a Linux machine may fall back to (%s)', async locale => {
      await page.addStyleTag({ content: ':root { --vis-font: Verdana, "DejaVu Sans", sans-serif }' })
      const found: string[] = []
      const adds: { left: number; right: number }[] = []
      for (const name of TABS) {
        await mount(width, { session: 'long', tab: name, locale })
        const measured = await toolbar()
        found.push(...faults(measured).map(fault => `${name}: ${fault}`))
        adds.push(slot(measured, 'add')[0]!)
      }
      expect(found).toEqual([])
      for (const edge of ['left', 'right'] as const) expect(Math.max(...adds.map(add => add[edge])) - Math.min(...adds.map(add => add[edge]))).toBeLessThanOrEqual(1)
    })

    it.each(LOCALES)('leaves nothing empty for a viewer, or for a host without memory runs (%s)', async locale => {
      await mount(width, { readOnly: true, locale })
      const viewer = await toolbar()
      expect(faults(viewer)).toEqual([])
      expect(viewer.rows.map(row => row.controls.map(control => control.slot))).toEqual([['search'], ['other', 'other', 'other']])
      expect(Math.round(viewer.rows[0]!.controls[0]!.right)).toBe(width - 16)
      await mount(width, { tab: 'memory', bare: true, locale })
      const bare = await toolbar()
      expect(faults(bare)).toEqual([])
      expect(bare.rows[1]!.controls.map(control => control.name)).toEqual([WORDS[locale].more])
      await button(WORDS[locale].more).click()
      expect(await page.getByRole('menuitem').allTextContents()).toEqual(WORDS[locale].menu.slice(1))
    })

    it.each(LOCALES)('opens the whole memory menu inside the panel (%s)', async locale => {
      await mount(width, { tab: 'memory', locale })
      await button(WORDS[locale].more).click()
      const menu = page.getByRole('menu', { name: WORDS[locale].more, exact: true })
      expect(await menu.getByRole('menuitem').allTextContents()).toEqual(WORDS[locale].menu)
      const box = (await menu.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(width - 15.5)
      // Nothing of the list below paints over it
      expect(await menu.getByRole('menuitem').evaluateAll(items => items.every(item => {
        const { left, top, width, height } = item.getBoundingClientRect()
        return item.contains(document.elementFromPoint(left + width / 2, top + height / 2))
      }))).toBe(true)
    })
  })

  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent)

  it('reaches every control with Tab, in reading order', async () => {
    const order = { media: ['Search media', 'Import media', 'Organize with Agent', 'Choose library session', 'Open library session', 'Unused', 'Unlabeled', 'Archived'],
      settings: ['Search settings', 'New setting', 'Group into settings', 'Choose library session', 'Open library session'], memory: ['Search memory', 'New memory', 'Organize memory', 'More memory actions'] }
    for (const name of TABS) {
      await mount(320, { tab: name, session: 'long' })
      await page.locator('[role=tab][aria-selected=true]').focus()
      for (const expected of order[name]) {
        await page.keyboard.press('Tab')
        expect(await focused()).toBe(expected)
      }
    }
  })

  it('runs the memory menu from the keyboard and gives the focus back', async () => {
    await mount(320, { tab: 'memory' })
    const more = button('More memory actions')
    const menu = page.getByRole('menu')
    await more.focus()
    await page.keyboard.press('Enter')
    expect([await focused(), await more.getAttribute('aria-expanded')]).toEqual(['Save as skill draft', 'true'])
    for (const [key, item] of [['ArrowDown', 'Export MEMORY.md'], ['End', 'Memory settings'], ['ArrowDown', 'Save as skill draft'], ['ArrowUp', 'Memory settings'], ['Home', 'Save as skill draft']] as const) {
      await page.keyboard.press(key)
      expect(await focused()).toBe(item)
    }
    await page.keyboard.press('Escape')
    expect([await menu.count(), await focused(), await more.getAttribute('aria-expanded')]).toEqual([0, 'More memory actions', 'false'])
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    expect(await menu.count()).toBe(0)
    // A press elsewhere closes it as well
    await more.click()
    await page.getByRole('searchbox').click()
    expect(await menu.count()).toBe(0)
    // Each item does its own thing, and closing its dialog comes back to the button
    for (const name of ['Save as skill draft', 'Memory settings']) {
      await more.focus()
      await page.keyboard.press('Enter')
      await page.getByRole('menuitem', { name, exact: true }).press('Enter')
      await page.getByRole('dialog', { name, exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await expect.poll(focused).toBe('More memory actions')
    }
    await more.click()
    await page.getByRole('menuitem', { name: 'Export MEMORY.md', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).calls)).toContain('save MEMORY.md')
  })

  it('opens the new setting editor from beside the search', async () => {
    await mount(400, { tab: 'settings' })
    await button('New setting').click()
    await page.getByRole('dialog', { name: 'New setting', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(focused).toBe('New setting')
  })

  it('says inside the editor that the setting with a taken name could not be opened, and keeps the draft', async () => {
    await mount(400, { tab: 'settings', fail: ['entity.get'] })
    await button('New setting').click()
    const editor = page.getByRole('dialog', { name: 'New setting', exact: true })
    await editor.getByRole('textbox', { name: 'Setting name', exact: true }).fill('Lin')
    await editor.getByRole('button', { name: 'Save', exact: true }).click()
    await editor.getByRole('button', { name: 'Open existing setting', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).calls)).toContain('entity.get')
    await expect.poll(() => editor.getByRole('alert').textContent()).not.toMatch(/already/)
    expect(await editor.getByRole('alert').textContent()).not.toBe('')
    expect(await editor.getByRole('textbox', { name: 'Setting name', exact: true }).inputValue()).toBe('Lin')
    expect(await page.locator('.library-panel-tools [role=alert]').count()).toBe(0)
  })

  it('leaves an error behind with the tab it happened in, and when a new setting is started', async () => {
    await mount(400, { tab: 'memory', fail: ['memory.export'] })
    const alert = page.locator('.library-panel-tools > [role=alert]')
    await button('More memory actions').click()
    await page.getByRole('menuitem', { name: 'Export MEMORY.md', exact: true }).click()
    await alert.waitFor()
    await tab('Settings').click()
    expect(await alert.count()).toBe(0)
    await tab('Memory').click()
    expect(await alert.count()).toBe(0)
    // Files can be dropped in any tab
    await tab('Settings').click()
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['x'], 'notes.txt', { type: 'text/plain' }))
      document.querySelector('.library-panel')!.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }))
    })
    await alert.waitFor()
    await button('New setting').click()
    expect(await alert.count()).toBe(0)
  })

  const menu = () => page.getByRole('menu', { name: 'Actions', exact: true })
  const openMenu = async (refused: boolean) => {
    await page.evaluate(refused => (window as any).menu(refused), refused)
    await button('Actions').focus()
    await page.keyboard.press('Enter')
    await menu().waitFor()
  }

  it('closes a menu whose button is disabled, and keeps it closed', async () => {
    await openMenu(false)
    await page.evaluate(() => (window as any).disable(true))
    expect(await menu().count()).toBe(0)
    await page.evaluate(() => (window as any).disable(false))
    expect([await menu().count(), await button('Actions').getAttribute('aria-expanded')]).toEqual([0, 'false'])
  })

  it('answers the keys when every item is refused, from the note and from the button', async () => {
    await openMenu(true)
    expect(await focused()).toBe('One')
    await page.keyboard.press('Enter')
    expect(await page.evaluate(() => (window as any).calls)).toEqual([])
    await page.keyboard.press('Escape')
    expect([await menu().count(), await focused()]).toEqual([0, 'Actions'])
    await openMenu(false)
    await page.getByText('Locked', { exact: true }).click()
    await page.keyboard.press('ArrowUp')
    expect(await focused()).toBe('Three')
    await page.getByText('Locked', { exact: true }).click()
    await page.keyboard.press('Escape')
    expect([await menu().count(), await focused()]).toEqual([0, 'Actions'])
    await page.keyboard.press('Enter')
    await button('Actions').focus()
    await page.keyboard.press('Escape')
    expect(await menu().count()).toBe(0)
    // A press that its surroundings keep to themselves still closes it
    await page.keyboard.press('Enter')
    await menu().waitFor()
    await page.evaluate(() => document.body.addEventListener('pointerdown', event => event.stopPropagation()))
    await page.locator('#outside').click()
    expect(await menu().count()).toBe(0)
  })

  const ring = () => page.evaluate(() => { const style = getComputedStyle(document.activeElement!); return style.outlineStyle === 'none' ? 0 : parseFloat(style.outlineWidth) })

  it('rings the menu item the keyboard is on', async () => {
    await openMenu(false)
    await page.keyboard.press('ArrowDown')
    expect([await focused(), await ring()]).toEqual(['Two', 2])
  })

  it('rings a tab reached with the keyboard whatever was pressed on it before', async () => {
    await mount(400)
    const selected = async () => [await focused(), await ring()]
    for (const press of [
      () => tab('Settings').click({ button: 'right' }),
      // A press that does not move the focus, as in a browser that leaves it where it was
      () => tab('Settings').evaluate(element => { for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) element.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0 })) }),
    ]) {
      await press()
      await page.getByRole('searchbox').focus()
      await page.keyboard.press('Shift+Tab')
      expect(await selected()).toEqual(['Media', 2])
      await page.keyboard.press('ArrowRight')
      expect(await selected()).toEqual(['Settings', 2])
      await page.keyboard.press('ArrowLeft')
    }
    // Pressed, then dragged away: no click, but the press did move the focus there
    const box = (await tab('Memory').boundingBox())!
    await page.mouse.move(box.x + 5, box.y + 5)
    await page.mouse.down()
    await page.mouse.move(box.x + 5, box.y + 300)
    await page.mouse.up()
    // Media is still the selected tab, and the one before it is the last
    await tab('Media').focus()
    await page.keyboard.press('ArrowLeft')
    expect(await selected()).toEqual(['Memory', 2])
  })

  it('does not ring a clicked tab when the window is left and comes back', async () => {
    await mount(400)
    await tab('Settings').click()
    // The tab stays the active element while the window is away; a headless page never loses its focus, so the events are sent
    await tab('Settings').evaluate(element => { for (const type of ['focusout', 'focusin']) element.dispatchEvent(new FocusEvent(type, { bubbles: true })) })
    await page.keyboard.press('Shift')
    expect([await focused(), await ring()]).toEqual(['Settings', 0])
  })

  it('rings a tab for the keyboard only, also when a modifier follows a click', async () => {
    await mount(400)
    for (const name of ['Settings', 'Memory', 'Media']) {
      await tab(name).click()
      expect([await focused(), await ring()]).toEqual([name, 0])
      // As the first key of a screenshot shortcut does; Chromium now matches :focus-visible
      await page.keyboard.press('Shift')
      expect(await page.evaluate(() => document.activeElement!.matches(':focus-visible'))).toBe(true)
      expect(await ring()).toBe(0)
    }
    await page.keyboard.press('ArrowRight')
    expect([await focused(), await ring()]).toEqual(['Settings', 2])
    // Clicked, left and come back to with Tab
    await tab('Settings').click()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    expect([await focused(), await ring()]).toEqual(['Settings', 2])
    // Home on the first tab moves nowhere, but it is a key for the tabs
    await tab('Media').click()
    await page.keyboard.press('Home')
    expect([await focused(), await ring()]).toEqual(['Media', 2])
  })
})
