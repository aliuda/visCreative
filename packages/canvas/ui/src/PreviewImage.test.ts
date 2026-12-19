import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { ReactFlowProvider, useStoreApi } from '@xyflow/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NodeView, SlotVersionView } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import { ORIGINAL_ABOVE, PREVIEW_BELOW, previewDensity, showOriginal, useTieredSource } from './PreviewImage'
import { VersionMedia, VersionStrip } from './VersionStrip'
import { Lightbox } from './Lightbox'

// The server renderer has no portals; the preview renders in place here.
vi.mock('react-dom', async original => ({ ...await original<typeof import('react-dom')>(), createPortal: (children: unknown) => children }))

describe('Preview tiers', () => {
  it('upgrades only once a preview pixel covers more than one device pixel and drops back only below 0.8', () => {
    expect(ORIGINAL_ABOVE).toBeGreaterThan(PREVIEW_BELOW)
    expect(showOriginal(1, false)).toBe(false)
    expect(showOriginal(1.01, false)).toBe(true)
    expect(showOriginal(0.9, true)).toBe(true)
    expect(showOriginal(0.8, true)).toBe(true)
    expect(showOriginal(0.79, true)).toBe(false)
  })

  it('never flips back and forth while a pinch wobbles inside the band', () => {
    let original = false
    const flips: number[] = []
    // A pinch that overshoots the upgrade, then wobbles between 0.82 and 1.08 before settling low.
    for (const density of [0.5, 0.9, 1.05, 0.95, 1.08, 0.82, 1.02, 0.85, 0.81, 0.79, 0.9, 0.99, 0.6]) {
      const next = showOriginal(density, original)
      if (next !== original) flips.push(density)
      original = next
    }
    expect(flips).toEqual([1.05, 0.79])
  })

  it('measures the preview against the card size, zoom and device pixel ratio for an object-fit: cover image', () => {
    // A 320×160 card of a 2:1 image whose preview is 960×480: crisp up to 1.5× zoom on a 2× display.
    expect(previewDensity({ w: 320, h: 160 }, { width: 960, height: 480 }, 1, 2)).toBeCloseTo(2 / 3)
    expect(previewDensity({ w: 320, h: 160 }, { width: 960, height: 480 }, 1.5, 2)).toBeCloseTo(1)
    // Cover crops: a square card of a 2:1 preview scales by its height.
    expect(previewDensity({ w: 320, h: 320 }, { width: 960, height: 480 }, 1, 1)).toBeCloseTo(2 / 3)
    // A small original's preview is the original's size, so any magnification asks for it.
    expect(previewDensity({ w: 320, h: 160 }, { width: 200, height: 100 }, 1, 1)).toBeCloseTo(1.6)
    expect(previewDensity({ w: 320, h: 160 }, { width: 0, height: 0 }, 1, 1)).toBe(0)
  })
})

// react-dom/client in Node: the probe renders no host elements, so a container with event hooks is enough.
type Registry = Map<string, Set<EventListener>>
const listeners = (registry: Registry) => ({
  addEventListener: (type: string, listener: EventListener) => { registry.set(type, (registry.get(type) ?? new Set()).add(listener)) },
  removeEventListener: (type: string, listener: EventListener) => { registry.get(type)?.delete(listener) },
})
const saved: Record<string, PropertyDescriptor | undefined> = {}
const roots: Root[] = []

describe('Tiered card images', () => {
  beforeAll(() => {
    const document = { ...listeners(new Map()), hidden: false, activeElement: null, createElement: () => ({}), createTextNode: () => ({ nodeType: 3 }) } as Record<string, unknown>
    const window = { ...listeners(new Map()), document, devicePixelRatio: 2, HTMLIFrameElement: class {} } as Record<string, unknown>
    document.defaultView = window
    for (const [key, value] of Object.entries({ window, document, IS_REACT_ACT_ENVIRONMENT: true })) {
      saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    }
  })
  afterEach(async () => { for (const root of roots.splice(0)) await act(async () => root.unmount()) })
  afterAll(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete (globalThis as Record<string, unknown>)[key]
    }
  })
  async function mount(element: ReactNode) {
    const document = globalThis.document as unknown as Record<string, unknown>
    const container = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', namespaceURI: 'http://www.w3.org/1999/xhtml', ownerDocument: document,
      ...listeners(new Map()), appendChild() {}, insertBefore() {}, removeChild() {}, textContent: '' }
    const root = createRoot(container as unknown as Element)
    roots.push(root)
    await act(async () => root.render(element))
  }

  type Source = ReturnType<typeof useTieredSource>
  async function probe(props: { preview: string; original: string; w: number; h: number }) {
    const seen: Source[] = []
    let api: ReturnType<typeof useStoreApi> | undefined
    let update: ((next: typeof props) => Promise<void>) | undefined
    function Probe(current: typeof props) {
      seen.push(useTieredSource(current))
      api = useStoreApi()
      return null
    }
    function Host({ initial }: { initial: typeof props }) { return createElement(Probe, initial) }
    const element = (next: typeof props) => createElement(ReactFlowProvider, null, createElement(Host, { initial: next }))
    await mount(element(props))
    const root = roots.at(-1)!
    update = next => act(async () => root.render(element(next)))
    const latest = () => seen.at(-1)!
    return {
      seen, latest, update: update!,
      zoom: (zoom: number, x = 0) => act(async () => api!.setState({ transform: [x, 0, zoom] })),
      load: (width: number, height: number) => act(async () => latest().onLoad({ currentTarget: { naturalWidth: width, naturalHeight: height } } as never)),
      fail: () => act(async () => latest().onError()),
    }
  }

  it('shows the preview, upgrades past the threshold with hysteresis and renders only when the tier changes', async () => {
    // 320×160 card, 960×480 preview, 2× display: density = zoom × 2/3.
    const image = await probe({ preview: '/t/a', original: '/a/a', w: 320, h: 160 })
    expect(image.latest().src).toBe('/t/a')
    // Before the preview has loaded nothing follows zoom.
    const before = image.seen.length
    await image.zoom(3)
    expect(image.seen.length).toBe(before)
    await image.zoom(1)
    await image.load(960, 480)
    expect(image.latest().src).toBe('/t/a')
    const loaded = image.seen.length
    for (const zoom of [1.2, 1.4, 1.5]) await image.zoom(zoom)
    for (const x of [10, 200, -40]) await image.zoom(1.5, x)
    expect(image.seen.length).toBe(loaded)
    await image.zoom(1.6)
    expect(image.latest()).toMatchObject({ src: '/a/a', original: true })
    const upgraded = image.seen.length
    // The original's own load must not move the threshold; zooming out inside the band keeps the original.
    await image.load(13500, 6750)
    for (const zoom of [1.4, 1.3, 1.25, 1.21]) await image.zoom(zoom)
    expect(image.seen.length).toBe(upgraded)
    expect(image.latest().src).toBe('/a/a')
    await image.zoom(1.1)
    expect(image.latest()).toMatchObject({ src: '/t/a', original: false })
    expect(image.seen.length).toBe(upgraded + 1)
  })

  it('falls back to the original once when the preview fails and never retries it in a loop', async () => {
    const image = await probe({ preview: '/t/b', original: '/a/b', w: 320, h: 160 })
    await image.fail()
    expect(image.latest().src).toBe('/a/b')
    const settled = image.seen.length
    // A failing original is left alone: no swap back, no further renders.
    await image.fail()
    await image.fail()
    await image.zoom(0.2)
    expect(image.seen.length).toBe(settled)
    expect(image.latest().src).toBe('/a/b')
    // A new version gets its own preview attempt.
    await image.update({ preview: '/t/c', original: '/a/c', w: 320, h: 160 })
    expect(image.latest().src).toBe('/t/c')
  })

  it('returns to the loaded preview when an upgraded original fails and stops upgrading for that pair', async () => {
    const image = await probe({ preview: '/t/e', original: '/a/e', w: 320, h: 160 })
    await image.load(960, 480)
    await image.zoom(1.6)
    expect(image.latest()).toMatchObject({ src: '/a/e', original: true })
    await image.fail()
    expect(image.latest()).toMatchObject({ src: '/t/e', original: false })
    const settled = image.seen.length
    // Deeper zoom and back out never try the broken original again, and render nothing.
    for (const zoom of [2, 4, 1.6, 1, 0.5]) await image.zoom(zoom)
    expect(image.seen.length).toBe(settled)
    expect(image.latest().src).toBe('/t/e')
    // A new version upgrades again once its preview has loaded.
    await image.update({ preview: '/t/f', original: '/a/f', w: 320, h: 160 })
    expect(image.latest().src).toBe('/t/f')
    await image.load(960, 480)
    await image.zoom(1.6)
    expect(image.latest()).toMatchObject({ src: '/a/f', original: true })
  })

  it('uses the original directly on hosts without previews', async () => {
    const image = await probe({ preview: '/a/d', original: '/a/d', w: 320, h: 160 })
    expect(image.latest().src).toBe('/a/d')
    await image.load(4080, 2296)
    const settled = image.seen.length
    for (const zoom of [0.1, 4, 1]) await image.zoom(zoom)
    expect(image.seen.length).toBe(settled)
  })
})

describe('Card and strip sources', () => {
  const html = (element: ReactNode) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: createElement(ReactFlowProvider, null, element) }))
  const urls = { assetUrl: (id: string) => `/assets/${id}`, posterUrl: (id: string) => `/previews/${id}/poster`, thumbnailUrl: (id: string) => `/previews/${id}/thumbnail` }

  it('draws image cards and version thumbnails from previews and keeps video posters and players', () => {
    const image = html(createElement(VersionMedia, { ...urls, assetId: 'img', kind: 'image', w: 320, h: 160, selected: false, previewing: false }))
    expect(image).toContain('src="/previews/img/thumbnail"')
    expect(image).not.toContain('/assets/img')
    const version = (revision: number, assetVersionId: string, mime: string): SlotVersionView => ({ revision, content: { type: 'asset', assetVersionId, mime }, actor: 'user', createdAt: 0 } as SlotVersionView)
    const strip = html(createElement(VersionStrip, { ...urls, versions: [version(1, 'v1', 'image/png'), version(2, 'v2', 'video/mp4')], currentRevision: 2, onHover: () => {}, onSelect: () => {}, size: 'sm' }))
    expect(strip).toContain('src="/previews/v1/thumbnail"')
    expect(strip).not.toContain('src="/assets/v1"')
    expect(strip).toContain('src="/previews/v2/poster"')
    // Without a preview route the strip and the card keep the original.
    const { thumbnailUrl: _, ...originals } = urls
    expect(html(createElement(VersionStrip, { ...originals, versions: [version(1, 'v1', 'image/png')], currentRevision: 1, onHover: () => {}, onSelect: () => {}, size: 'sm' }))).toContain('src="/assets/v1"')
    expect(html(createElement(VersionMedia, { ...originals, assetId: 'img', kind: 'image', w: 320, h: 160, selected: false, previewing: false }))).toContain('src="/assets/img"')
  })

  it('keeps the full preview and its download on the original', () => {
    vi.stubGlobal('document', { body: {} })
    let markup: string
    const shown: NodeView = { nodeId: 'n', kind: 'image', x: 0, y: 0, w: 320, h: 160, z: 0, layoutRevision: 1,
      slots: [{ slotId: 's', slotKey: 'main', contentType: 'image', revision: 1, content: { type: 'asset', assetVersionId: 'big', mime: 'image/png' } }] }
    try {
      markup = renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: createElement(Lightbox, {
        nodes: [shown], nodeId: 'n', assetUrl: urls.assetUrl, downloadUrl: id => `/assets/${id}?download=1`, onSelect: () => {}, onClose: () => {},
      }) }))
    } finally { vi.unstubAllGlobals() }
    expect(markup).toContain('src="/assets/big"')
    expect(markup).toContain('href="/assets/big?download=1"')
    expect(markup).not.toContain('thumbnail')
  })
})
