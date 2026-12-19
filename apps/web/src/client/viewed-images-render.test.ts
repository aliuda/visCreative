import { existsSync, readFileSync } from 'node:fs'
import { build } from 'esbuild'
import { chromium, type Browser, type Page } from 'playwright-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { chromePath } from '../../e2e/platform'

let browser: Browser
let page: Page
let bundle: string
const cacheEntries = async (): Promise<[string, { status: string; asset?: unknown }][]> => page.evaluate('window.cacheEntries()')
const settled = () => expect.poll(async () => {
  const entries = await cacheEntries()
  return entries.length === await page.evaluate('window.expected') && entries.every(([, entry]) => entry.status !== 'pending')
}, { timeout: 8000 }).toBe(true)

describe.skipIf(!existsSync(chromePath()))('Viewed image disclosures and session cache', () => {
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { LocaleProvider } from '@vis/ui-kit'
        import { WorkBlock } from '../../../../packages/workbench/ui/src/WorkBlock'
        import { workTranscript } from '../../../../packages/workbench/ui/src/workBlocks'
        import { useViewedImagePaths } from '../../../../packages/workbench/ui/src/ViewedImages'
        const root = createRoot(document.getElementById('root'))
        const noop = () => {}
        let mode = 'blocks', expanded = true, count = 1, images = true, sessionId = 'a', items = []
        const listeners = new Set()
        window.calls = []
        window.reads = 0
        window.toggles = 0
        window.pending = []
        const asset = path => ({ assetId: 'asset:' + path, assetVersionId: 'version:' + path, kind: 'image', displayName: path })
        const record = (id, kind, payload) => ({ itemId: id, turnId: 'turn', kind, payload, createdSeq: 1, revision: 1, createdAt: 1000, updatedAt: 2000 })
        const records = (paths, viewed = true) => paths.flatMap((path, index) => [
          record('call-' + index, 'tool_call', { toolUseId: '' + index, name: 'read', input: { path }, ...(viewed ? { viewedImages: [{ path }] } : {}) }),
          record('result-' + index, 'tool_result', { toolUseId: '' + index, text: '{}' }),
        ])
        const host = {
          onAssetVersionsChanged: listener => { listeners.add(listener); return () => listeners.delete(listener) },
          resolveViewedPaths: async paths => {
            window.calls.push(paths)
            if (window.fail) throw new Error('Resolution failed')
            if (window.hold) await new Promise(resolve => window.pending.push(resolve))
            return {
              results: paths.map(path => path.includes('scratch') || path.includes('local') ? null : asset(path)),
              local: paths.map(path => path.includes('local') ? { handle: 'handle-' + window.calls.length, displayName: path } : null),
            }
          },
        }
        window.emit = ids => { for (const listener of listeners) listener(ids) }
        function Cache() {
          const { resolutions, reissueLocal } = useViewedImagePaths(sessionId, items, host)
          window.reissueLocal = reissueLocal
          window.cacheEntries = () => [...resolutions]
          return createElement('output', { 'aria-label': 'Cache entries' }, JSON.stringify([...resolutions]))
        }
        function Blocks() {
          const paths = Array.from({ length: count }, (_, index) => '/image-' + index + '.png')
          const entries = records(paths, images)
          const block = workTranscript(entries)[0]
          const resolutions = new Map(paths.map(path => [path, { status: 'ready', asset: asset(path) }]))
          return createElement('section', { 'aria-label': 'Transcript test' }, createElement(WorkBlock, { block, items: entries, expanded,
            onToggle: () => window.toggles++, viewedImages: { resolutions, assetUrl: () => 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="16" height="9"/%3E', onOpenAsset: noop } }))
        }
        window.configure = (next = {}) => {
          if (next.mode) mode = next.mode
          if (next.expanded !== undefined) expanded = next.expanded
          if (next.count !== undefined) count = next.count
          if (next.images !== undefined) images = next.images
          if (next.sessionId !== undefined) sessionId = next.sessionId
          if (next.paths) items = next.paths.map((path, index) => record('cache-' + index, 'tool_call', { get viewedImages() { window.reads++; return [{ path }] } }))
          window.expected = sessionId ? items.length : 0
          flushSync(() => root.render(createElement(LocaleProvider, { locale: 'en', setLocale: noop }, createElement(mode === 'cache' ? Cache : Blocks))))
        }
      `, resolveDir: import.meta.dirname, loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    })
    bundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  beforeEach(async () => {
    page = await browser.newPage()
    page.setDefaultTimeout(8000)
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle })
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)

  it('keeps ordinary work blocks native after the browser opens their details', async () => {
    await page.evaluate('window.configure({ images: false, expanded: false })')
    const block = page.getByRole('region', { name: 'Transcript test' }).locator('details').first()
    expect(await block.evaluate((element: HTMLDetailsElement) => element.open)).toBe(false)
    await block.evaluate((element: HTMLDetailsElement) => { element.open = true })
    await expect.poll(() => page.evaluate('window.toggles')).toBeGreaterThan(0)
    await page.evaluate('window.configure()')
    await block.locator('summary').first().click()
    expect(await block.evaluate((element: HTMLDetailsElement) => element.open)).toBe(false)
    await block.locator('summary').first().click()
    expect(await block.evaluate((element: HTMLDetailsElement) => element.open)).toBe(true)
  })

  it('only auto-opens image disclosures and preserves native and author choices across later turns', async () => {
    await page.evaluate('window.configure()')
    const work = page.getByRole('region', { name: 'Transcript test' }).locator('details').first()
    const images = page.getByRole('group', { name: 'Viewed 1 images', exact: true })
    expect(await images.evaluate((element: HTMLDetailsElement) => element.open)).toBe(true)
    await page.evaluate('window.configure({ expanded: false })')
    expect(await work.evaluate((element: HTMLDetailsElement) => element.open)).toBe(true)
    expect(await images.evaluate((element: HTMLDetailsElement) => element.open)).toBe(true)
    await images.getByText('Viewed 1 images', { exact: true }).click()
    await expect.poll(() => images.evaluate((element: HTMLDetailsElement) => element.open)).toBe(false)
    await page.evaluate('window.configure({ expanded: true })')
    expect(await images.evaluate((element: HTMLDetailsElement) => element.open)).toBe(false)
    await images.evaluate((element: HTMLDetailsElement) => { element.open = true })
    await expect.poll(() => images.evaluate((element: HTMLDetailsElement) => element.open)).toBe(true)
    await page.evaluate('window.configure()')
    await images.getByText('Viewed 1 images', { exact: true }).click()
    expect(await images.evaluate((element: HTMLDetailsElement) => element.open)).toBe(false)
    await work.locator('summary').first().click()
    await page.evaluate('window.configure({ expanded: false }); window.configure({ expanded: true })')
    expect(await work.evaluate((element: HTMLDetailsElement) => element.open)).toBe(false)
  })

  it('shows all twelve tiles and starts overflow only at thirteen', async () => {
    await page.evaluate('window.configure({ count: 12 })')
    const twelve = page.getByRole('group', { name: 'Viewed 12 images', exact: true })
    expect(await twelve.locator('img').count()).toBe(12)
    expect(await twelve.getByRole('button', { name: /more images/ }).count()).toBe(0)
    await page.evaluate('window.configure({ count: 13 })')
    const thirteen = page.getByRole('group', { name: 'Viewed 13 images', exact: true })
    expect(await thirteen.locator('img').count()).toBe(11)
    await thirteen.getByRole('button', { name: 'Show 2 more images', exact: true }).click()
    expect(await thirteen.locator('img').count()).toBe(13)
  })

  it('memoizes path validation by transcript identity and batches uncached paths at sixty-four', async () => {
    await page.evaluate('window.configure({ mode: "cache", paths: Array.from({ length: 130 }, (_, index) => "/" + index + ".png") })')
    await settled()
    expect(await page.evaluate('window.calls.map(paths => paths.length)')).toEqual([64, 64, 2])
    const reads = await page.evaluate('window.reads')
    expect(reads).toBeGreaterThan(0)
    await page.evaluate('for (let index = 0; index < 5; index++) window.configure()')
    expect(await page.evaluate('window.reads')).toBe(reads)
    expect(await page.evaluate('window.calls.length')).toBe(3)
  })

  it('resolves a path again for a new handle when its local handle fails, once per handle', async () => {
    await page.evaluate('window.configure({ mode: "cache", paths: ["/local.png", "/frame.png"] })')
    await settled()
    expect((await cacheEntries())[0]?.[1]).toMatchObject({ status: 'ready', local: { handle: 'handle-1' } })
    // studiod restarted: the old handle 404s, so only that path is resolved again
    await page.evaluate('window.reissueLocal("handle-1")')
    await expect.poll(() => page.evaluate('window.calls')).toEqual([['/local.png', '/frame.png'], ['/local.png']])
    await settled()
    expect((await cacheEntries()).find(([path]) => path === '/local.png')?.[1]).toMatchObject({ local: { handle: 'handle-2' } })
    // The new handle can fail too (an import 12 hours later); an already reissued or unknown handle never resolves again
    await page.evaluate('window.reissueLocal("handle-2")')
    await expect.poll(() => page.evaluate('window.calls.length')).toBe(3)
    await settled()
    await page.evaluate('window.reissueLocal("handle-1"); window.reissueLocal("handle-2"); window.reissueLocal("unknown")')
    expect(await page.evaluate('window.calls.length')).toBe(3)
  })

  it('bounds error retries per open and never retries errors or null entries on asset events', async () => {
    await page.evaluate('window.configure({ mode: "cache", paths: ["/scratch.png"] })')
    await settled()
    await page.evaluate('window.fail = true; window.configure({ paths: ["/scratch.png", "/frame.png"] })')
    await expect.poll(() => page.evaluate('window.calls.length')).toBe(3)
    await settled()
    expect((await cacheEntries())[1]?.[1].status).toBe('error')
    await page.evaluate('window.fail = false; for (let index = 0; index < 20; index++) window.emit(["unrelated", "asset:/frame.png"])')
    expect(await page.evaluate('window.calls')).toEqual([['/scratch.png'], ['/frame.png'], ['/frame.png']])
    expect((await cacheEntries())[1]?.[1].status).toBe('error')
    await page.evaluate('window.configure({ sessionId: null }); window.configure({ sessionId: "a" })')
    await settled()
    expect(await page.evaluate('window.calls[3]')).toEqual(['/frame.png'])
    await page.evaluate('window.emit(["unrelated"])')
    expect(await page.evaluate('window.calls.length')).toBe(4)
    await page.evaluate('window.emit(["asset:/frame.png"])')
    await settled()
    expect(await page.evaluate('window.calls[4]')).toEqual(['/frame.png'])
  })

  it('retains four sessions in opening order, invalidates inactive assets, and evicts the least recent session', async () => {
    for (const sessionId of ['a', 'b', 'c', 'd']) {
      await page.evaluate(`window.configure({ mode: 'cache', sessionId: '${sessionId}', paths: ['/${sessionId}.png'] })`)
      await settled()
    }
    expect(await page.evaluate('window.calls.length')).toBe(4)
    await page.evaluate('window.emit(["asset:/a.png"])')
    expect(await page.evaluate('window.calls.length')).toBe(4)
    await page.evaluate('window.configure({ sessionId: "a", paths: ["/a.png"] })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(5)
    await page.evaluate('window.configure({ sessionId: "e", paths: ["/e.png"] })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(6)
    await page.evaluate('window.configure({ sessionId: "a", paths: ["/a.png"] })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(6)
    await page.evaluate('window.configure({ sessionId: "b", paths: ["/b.png"] })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(7)
    await page.evaluate('window.configure({ sessionId: null })')
    expect(await cacheEntries()).toEqual([])
    await page.evaluate('window.configure({ sessionId: "b" })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(7)
  })

  it('retries a cached failure only once on reopening without an asset-event retry storm', async () => {
    await page.evaluate('window.fail = true; window.configure({ mode: "cache", paths: ["/bad.png"] })')
    await expect.poll(() => page.evaluate('window.calls.length')).toBe(2)
    await settled()
    await page.evaluate('window.fail = false; window.configure({ sessionId: "b", paths: ["/other.png"] })')
    await settled()
    expect((await cacheEntries()).map(([path]) => path)).toEqual(['/other.png'])
    await page.evaluate('window.fail = true; window.configure({ sessionId: "a", paths: ["/bad.png"] })')
    await settled()
    await page.evaluate('window.configure(); window.configure()')
    expect(await page.evaluate('window.calls.length')).toBe(4)
    await page.evaluate('for (let index = 0; index < 20; index++) window.emit(["asset:/bad.png"])')
    expect(await page.evaluate('window.calls.length')).toBe(4)
    await page.evaluate('window.configure({ sessionId: null })')
    expect(await cacheEntries()).toEqual([])
    expect(await page.evaluate('window.calls.length')).toBe(4)
    await page.evaluate('window.fail = false; window.configure({ sessionId: "a" })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(5)
    expect((await cacheEntries())[0]?.[1].status).toBe('ready')
  })

  it('retains inactive replies without changing the current view and retries invalidated pending metadata', async () => {
    await page.evaluate('window.hold = true; window.configure({ mode: "cache", paths: ["/old.png"] })')
    await expect.poll(() => page.evaluate('window.pending.length')).toBe(1)
    await page.evaluate('window.configure({ sessionId: "b", paths: ["/new.png"] })')
    await expect.poll(() => page.evaluate('window.pending.length')).toBe(2)
    await page.evaluate('window.pending.shift()()')
    expect((await cacheEntries()).map(([path]) => path)).toEqual(['/new.png'])
    await page.evaluate('window.emit(["asset:/new.png"]); window.hold = false; window.pending.shift()()')
    await settled()
    expect(await page.evaluate('window.calls')).toEqual([['/old.png'], ['/new.png'], ['/new.png']])
    expect((await cacheEntries())[0]?.[1].status).toBe('ready')
    await page.evaluate('window.configure({ sessionId: "a", paths: ["/old.png"] })')
    await settled()
    expect(await page.evaluate('window.calls.length')).toBe(3)
  })
})

describe.skipIf(!existsSync(chromePath()))('Local images and Markdown images (RFC 0051 amendment)', () => {
  let localBundle: string
  beforeAll(async () => {
    const result = await build({
      stdin: { contents: `
        import { createElement, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { LocaleProvider } from '@vis/ui-kit'
        import { WorkBlock } from '../../../../packages/workbench/ui/src/WorkBlock'
        import { workTranscript } from '../../../../packages/workbench/ui/src/workBlocks'
        import { AgentMarkdown } from '../../../../packages/workbench/ui/src/AgentMarkdown'
        import { MarkdownImageContext, useLocalImageImport, useViewedImagePaths } from '../../../../packages/workbench/ui/src/ViewedImages'
        const pixel = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" width="16" height="9"/%3E'
        const noop = () => {}
        window.imports = []
        window.opened = []
        window.openedLocal = []
        const record = (id, kind, payload) => ({ itemId: id, turnId: 'turn', kind, payload, createdSeq: 1, revision: 1, createdAt: 1000, updatedAt: 2000 })
        const items = [
          record('call', 'tool_call', { toolUseId: '1', name: 'read', input: { path: '/work/draft.png' }, viewedImages: [{ path: '/work/draft.png' }] }),
          record('result', 'tool_result', { toolUseId: '1', text: '{}' }),
        ]
        const resolutions = new Map([
          ['/work/draft.png', { status: 'ready', asset: null, local: { handle: 'h-draft', displayName: 'draft.png' } }],
          ['C:/my proj/board.png', { status: 'ready', asset: null, local: { handle: 'h-board', displayName: 'board.png' } }],
          ['file:///C:/proj/registered.png', { status: 'ready', asset: { assetId: 'a', assetVersionId: 'v-registered', kind: 'image', displayName: 'registered.png' } }],
          ['/etc/elsewhere.png', { status: 'ready', asset: null, local: null }],
        ])
        function Harness() {
          const [imported, setImported] = useState(new Map())
          const [gone, setGone] = useState(false)
          window.deleteDraft = () => setGone(true)
          const host = { resolutions: gone ? new Map(resolutions).set('/work/draft.png', { status: 'ready', asset: null, local: null }) : resolutions, imported, assetUrl: id => pixel + '#asset=' + id, localImageUrl: handle => pixel + '#local=' + handle, onOpenAsset: id => window.opened.push(id), onOpenLocal: (handle, name) => window.openedLocal.push([handle, name]),
            onImportLocal: async handle => {
              window.imports.push(handle)
              if (window.failImport) throw new Error('Import failed')
              setImported(current => new Map(current).set(handle, { assetId: 'imported', assetVersionId: 'v-' + handle, kind: 'image' }))
            } }
          const markdown = '![board](<C:/my proj/board.png>) ![reg](file:///C:/proj/registered.png) ![remote](https://example.com/r.png) ![other](/etc/elsewhere.png)'
          return createElement('div', null,
            createElement('section', { 'aria-label': 'Tiles' }, createElement(WorkBlock, { block: workTranscript(items)[0], items, expanded: true, onToggle: noop, viewedImages: host })),
            createElement('section', { 'aria-label': 'Markdown' }, createElement(MarkdownImageContext.Provider, { value: host }, createElement(AgentMarkdown, null, markdown))),
            createElement('section', { 'aria-label': 'Plain markdown' }, createElement(AgentMarkdown, null, markdown)),
            createElement(Live))
        }
        // The real hook, parser and import state against a resolver that grants what studiod would: these native paths,
        // plus whatever the Agent views later
        const granted = new Set(['C:/art/frame(2).png', 'C:/refs/ref.png', 'C:/art/my file.png', 'C:/art/100%.png'])
        let issued = 0
        window.resolved = []
        window.liveImports = []
        const live = {
          resolveViewedPaths: async paths => {
            window.resolved.push(...paths)
            return { results: paths.map(() => null), local: paths.map(path => granted.has(path) ? { handle: 'h' + ++issued, displayName: path.split('/').pop() } : null) }
          },
          importLocalImage: async handle => {
            window.liveImports.push(handle)
            await new Promise(resolve => setTimeout(resolve, window.importDelay ?? 0))
            if (window.expireNext) { window.expireNext = false; throw Object.assign(new Error('The local image is not available'), { code: 'not_found', data: { reason: 'asset.local_image_not_found' } }) }
            return { assetId: 'asset-' + handle, assetVersionId: 'v-' + handle, displayName: 'imported' }
          },
        }
        const liveMarkdown = [
          '![frame](C:/art/frame(2).png) ![frame again](C:/art/frame(2).png)',
          '![ref][r]',
          '![spaced](C:/art/my%20file.png) ![percent](C:/art/100%.png)',
          '![later](/tmp/later.png)',
          '[r]: C:/refs/ref.png',
          '',
          'Still streaming ![partial](C:/art/partial',
        ].join('\\n\\n')
        function Live() {
          const [items, setItems] = useState([])
          window.addView = path => {
            granted.add(path)
            setItems(current => [...current, record('view-call', 'tool_call', { toolUseId: '9', name: 'read', input: { path }, viewedImages: [{ path }] }), record('view-result', 'tool_result', { toolUseId: '9', text: '{}' })])
          }
          const { resolutions, reissueLocal, requestMarkdown } = useViewedImagePaths('live', items, live)
          const local = useLocalImageImport(live.importLocalImage, reissueLocal)
          const host = { resolutions, assetUrl: id => pixel + '#asset=' + id, localImageUrl: handle => pixel + '#local=' + handle, onOpenAsset: noop,
            imported: local.imported, importing: local.importing, onImportLocal: local.onImportLocal, onLocalImageError: reissueLocal, onMarkdownImages: requestMarkdown }
          return createElement('section', { 'aria-label': 'Live' }, createElement(MarkdownImageContext.Provider, { value: host }, createElement(AgentMarkdown, null, liveMarkdown)))
        }
        createRoot(document.getElementById('root')).render(createElement(LocaleProvider, { locale: 'en', setLocale: noop }, createElement(Harness)))
      `, resolveDir: import.meta.dirname, loader: 'tsx' },
      bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'empty' },
    })
    localBundle = result.outputFiles[0]!.text
    browser = await chromium.launch({ executablePath: chromePath(), headless: true })
  })
  afterEach(async () => { await page?.close() })
  afterAll(async () => { await browser?.close() }, 30_000)
  beforeEach(async () => {
    page = await browser.newPage()
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: localBundle })
  })

  it('shows a local tile read-only with an import button, then the registered version after import', async () => {
    const tiles = page.getByRole('region', { name: 'Tiles' })
    const img = tiles.getByRole('img', { name: 'draft.png' })
    await expect.poll(() => img.getAttribute('src')).toContain('#local=h-draft')
    expect(await tiles.getByText('Not a project asset').count()).toBe(0)
    await page.evaluate('window.failImport = true')
    await tiles.getByRole('button', { name: 'Import draft.png to the library' }).click()
    await expect.poll(() => tiles.getByRole('button', { name: 'Import draft.png to the library' }).textContent()).toBe('Import failed · Retry')
    await page.evaluate('window.failImport = false')
    await tiles.getByRole('button', { name: 'Import draft.png to the library' }).click()
    await expect.poll(() => tiles.getByRole('button', { name: 'draft.png' }).locator('img').getAttribute('src')).toContain('#asset=v-h-draft')
    expect(await page.evaluate('window.imports')).toEqual(['h-draft', 'h-draft'])
  })

  it('opens a local tile or Markdown image larger from a button that is not the import button', async () => {
    const tiles = page.getByRole('region', { name: 'Tiles' })
    await tiles.getByRole('button', { name: 'draft.png', exact: true }).click()
    const markdown = page.getByRole('region', { name: 'Markdown', exact: true })
    await markdown.getByRole('button', { name: 'board', exact: true }).click()
    expect(await page.evaluate('window.openedLocal')).toEqual([['h-draft', 'draft.png'], ['h-board', 'board']])
    // Opening is not importing, and the import button is a sibling, never nested inside the open button
    expect(await page.evaluate('window.imports')).toEqual([])
    expect(await page.locator('.vis-local-open .vis-local-import').count()).toBe(0)
  })

  it('says a local image it showed is no longer available once it stops resolving, not that it is outside the project', async () => {
    const tiles = page.getByRole('region', { name: 'Tiles' })
    await expect.poll(() => tiles.getByRole('img', { name: 'draft.png' }).count()).toBe(1)
    await page.evaluate('window.deleteDraft()')
    await expect.poll(() => tiles.getByRole('img', { name: 'Image no longer available' }).count()).toBe(1)
    expect(await tiles.getByText('Not a project asset').count()).toBe(0)
  })

  it('keeps the import pill off the image until the tile is hovered or focused, and in view after a failure', async () => {
    // Without transitions, so each read is the settled state rather than a frame of the fade
    await page.addStyleTag({ content: readFileSync(new URL('../../../../packages/workbench/ui/src/session.css', import.meta.url), 'utf8') + '* { transition: none !important }' })
    const tiles = page.getByRole('region', { name: 'Tiles' })
    const pill = tiles.getByRole('button', { name: 'Import draft.png to the library' })
    const opacity = () => pill.evaluate(element => getComputedStyle(element).opacity)
    await expect.poll(opacity).toBe('0')
    await tiles.getByRole('button', { name: 'draft.png', exact: true }).hover()
    await expect.poll(opacity).toBe('1')
    await page.mouse.move(790, 590)
    await expect.poll(opacity).toBe('0')
    // Keyboard: focusing the image's open button reveals the pill, and Tab reaches it
    await tiles.getByRole('button', { name: 'draft.png', exact: true }).focus()
    await expect.poll(opacity).toBe('1')
    await page.keyboard.press('Tab')
    expect(await pill.evaluate(element => element === document.activeElement)).toBe(true)
    await page.evaluate('window.failImport = true')
    await page.keyboard.press('Enter')
    await expect.poll(() => pill.textContent()).toBe('Import failed · Retry')
    await page.evaluate('document.activeElement.blur()')
    await expect.poll(opacity).toBe('1')
  })

  it('renders Markdown images only for resolved destinations; remote stays a link and others stay text', async () => {
    const markdown = page.getByRole('region', { name: 'Markdown', exact: true })
    await expect.poll(() => markdown.locator('img').evaluateAll(images => images.map(image => image.getAttribute('src')!.split('#')[1]))).toEqual(['local=h-board', 'asset=v-registered'])
    expect(await markdown.getByRole('link', { name: 'remote' }).getAttribute('href')).toBe('https://example.com/r.png')
    expect(await markdown.textContent()).toContain('other')
    await markdown.getByRole('button', { name: 'reg' }).click()
    expect(await page.evaluate('window.opened')).toEqual(['v-registered'])
    await markdown.getByRole('button', { name: 'Import board.png to the library' }).click()
    await expect.poll(() => markdown.locator('img').first().getAttribute('src')).toContain('#asset=v-h-board')
    // Outside a session panel nothing resolves, so no image is ever fetched
    const plain = page.getByRole('region', { name: 'Plain markdown' })
    expect(await plain.locator('img').count()).toBe(0)
    expect(await plain.getByRole('link').count()).toBe(1)
  })

  const liveImages = () => page.getByRole('region', { name: 'Live' }).locator('img')
  const liveSources = () => liveImages().evaluateAll(images => images.map(image => image.getAttribute('alt')))

  it('collects destinations from the rendering parser: parentheses, reference images, encoded spaces and literal percents', async () => {
    await expect.poll(liveSources).toEqual(['frame', 'frame again', 'ref', 'spaced', 'percent'])
    const resolved: string[] = await page.evaluate('window.resolved')
    expect(resolved).toEqual(expect.arrayContaining(['C:/art/frame(2).png', 'C:/refs/ref.png', 'C:/art/my file.png', 'C:/art/100%.png', '/tmp/later.png']))
    // An unterminated destination of a reply still streaming is never resolved, not even as a prefix
    expect(resolved.filter(path => path.includes('partial'))).toEqual([])
    expect(await page.getByRole('region', { name: 'Live' }).textContent()).toContain('later')
  })

  it('shows an image named before the Agent viewed it once the view arrives, without remounting', async () => {
    await expect.poll(liveSources).toHaveLength(5)
    await expect.poll(() => page.evaluate(`window.resolved.filter(path => path === '/tmp/later.png').length`)).toBe(1)
    await page.evaluate(`window.addView('/tmp/later.png')`)
    await expect.poll(liveSources).toContain('later')
    expect(await page.evaluate(`window.resolved.filter(path => path === '/tmp/later.png').length`)).toBe(2)
  })

  it('disables every button for an image while one import runs, and resolves an expired handle again for the next click', async () => {
    const live = page.getByRole('region', { name: 'Live' })
    const frameButtons = live.getByRole('button', { name: 'Import frame(2).png to the library' })
    await expect.poll(() => frameButtons.count()).toBe(2)
    await page.evaluate('window.importDelay = 300')
    await frameButtons.first().click()
    await expect.poll(() => frameButtons.evaluateAll(buttons => buttons.map(button => (button as HTMLButtonElement).disabled))).toEqual([true, true])
    await expect.poll(() => live.getByRole('img', { name: 'frame again' }).getAttribute('src')).toContain('#asset=')
    expect(await page.evaluate('window.liveImports.length')).toBe(1)
    await page.evaluate('window.importDelay = 0; window.expireNext = true')
    const spaced = live.getByRole('img', { name: 'spaced' })
    const before = (await spaced.getAttribute('src'))!.split('#local=')[1]
    await live.getByRole('button', { name: 'Import my file.png to the library' }).click()
    // The expired handle is replaced before the author clicks again
    await expect.poll(async () => (await spaced.getAttribute('src'))?.split('#local=')[1]).not.toBe(before)
    await live.getByRole('button', { name: 'Import my file.png to the library' }).click()
    await expect.poll(() => spaced.getAttribute('src')).toContain('#asset=')
    const imports: string[] = await page.evaluate('window.liveImports')
    expect(imports.slice(1)).toEqual([before, expect.not.stringMatching(`^${before}$`)])
  })
})
