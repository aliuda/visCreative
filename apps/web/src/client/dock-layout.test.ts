import { describe, expect, it } from 'vitest'
import { dockMetrics, PAGE_MIN_WIDTH, readDockLayout, writeDockLayout, type DockLayout } from './dock-layout'
import { dockShortcut } from './RightDock'

const auto: DockLayout = { open: true, tab: 'sessions', width: null, split: false }
const canvas = (layout: DockLayout, viewport: number, reserved = 0) => viewport - reserved - dockMetrics(layout, viewport, reserved).total
const store = (entries: Record<string, string> = {}) => {
  const values = new Map(Object.entries(entries))
  return { values, getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
}

describe('dock width', () => {
  it('defaults to 360 below a 1440 window and 400 from there on', () => {
    expect(dockMetrics(auto, 1280).total).toBe(360)
    expect(dockMetrics(auto, 1439).total).toBe(360)
    expect(dockMetrics(auto, 1440).total).toBe(400)
    expect(canvas(auto, 1280)).toBe(920)
    expect(canvas(auto, 1440)).toBe(1040)
  })

  it('keeps 720 for the canvas at every window width and custom width, side by side or not', () => {
    for (const width of [null, 320, 440, 560]) for (const split of [false, true]) for (let viewport = 1040; viewport <= 2000; viewport += 7) {
      const layout = { ...auto, width, split }
      expect(canvas(layout, viewport), `${viewport} ${width} ${split}`).toBeGreaterThanOrEqual(720)
      expect(dockMetrics(layout, viewport).pane).toBeGreaterThanOrEqual(320)
    }
  })

  it('floats over the canvas once 720 and the smallest dock no longer fit beside each other', () => {
    expect(dockMetrics(auto, 1040)).toMatchObject({ overlay: false, total: 320 })
    expect(dockMetrics(auto, 1039)).toMatchObject({ overlay: true, total: 360 })
    expect(dockMetrics(auto, 390)).toMatchObject({ overlay: true, total: 346 })
  })

  it('stays beside a page that reflows until a much smaller window, at the same width as over the canvas', () => {
    expect(dockMetrics(auto, 1024, 0, PAGE_MIN_WIDTH)).toMatchObject({ overlay: false, total: 320 })
    expect(dockMetrics(auto, 800, 0, PAGE_MIN_WIDTH)).toMatchObject({ overlay: false, total: 320 })
    expect(dockMetrics(auto, 799, 0, PAGE_MIN_WIDTH)).toMatchObject({ overlay: true })
    for (const width of [null, 320, 560]) for (let viewport = 1040; viewport <= 2000; viewport += 7) {
      expect(dockMetrics({ width, split: true }, viewport, 0, PAGE_MIN_WIDTH)).toEqual(dockMetrics({ width, split: true }, viewport))
    }
  })

  it('shows two panes only from 1520, counting room another side panel takes', () => {
    const split = { ...auto, split: true }
    expect(dockMetrics(split, 1519)).toMatchObject({ split: false, total: 400 })
    expect(dockMetrics(split, 1520)).toMatchObject({ split: true, pane: 400, total: 800 })
    expect(dockMetrics(split, 1600, 340)).toMatchObject({ split: false })
    // The team panel and a small window: the dock stops at its own minimum
    expect(dockMetrics(auto, 1280, 340).total).toBe(320)
  })
})

describe('dock layout storage', () => {
  it('keeps each project apart', () => {
    const storage = store()
    writeDockLayout('a', { open: false, tab: 'library', width: 480, split: true }, storage)
    expect(readDockLayout('a', storage)).toEqual({ open: false, tab: 'library', width: 480, split: true })
    expect(readDockLayout('b', storage)).toEqual(auto)
  })

  it('bounds and repairs what it reads, and works without storage', () => {
    expect(readDockLayout('a', store({ 'vis.dock.a': '{"open":"no","tab":"habits","width":99999,"split":1}' }))).toEqual({ ...auto, width: 560 })
    expect(readDockLayout('a', store({ 'vis.dock.a': '{"width":"480"}' }))).toEqual(auto)
    for (const broken of ['{', 'null', '7']) expect(readDockLayout('a', store({ 'vis.dock.a': broken }))).toEqual(auto)
    const unavailable = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') } }
    expect(readDockLayout('a', unavailable)).toEqual(auto)
    expect(() => writeDockLayout('a', auto, unavailable)).not.toThrow()
  })

  it('starts from the panels an author had before the dock', () => {
    expect(readDockLayout('a', store({ 'vis.library.a': '{"open":true,"tab":"memory"}', 'vis.session.collapsed': 'true' }))).toEqual({ ...auto, tab: 'library' })
    expect(readDockLayout('a', store({ 'vis.session.collapsed': 'true', 'vis.session.width': '480' }))).toEqual({ ...auto, open: false, width: 480 })
    // Written for everyone who never resized
    expect(readDockLayout('a', store({ 'vis.session.width': '400' }))).toEqual(auto)
  })
})

describe('dock shortcuts', () => {
  const press = (init: Partial<KeyboardEvent> & { altGraph?: boolean }) => dockShortcut({
    key: '', code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, getModifierState: key => key === 'AltGraph' && !!init.altGraph, ...init,
  })
  it('reads the toggle and Library keys on both platforms', () => {
    expect(press({ key: '\\', metaKey: true })).toBe('toggle')
    expect(press({ key: '\\', ctrlKey: true })).toBe('toggle')
    expect(press({ key: '¬', code: 'KeyL', metaKey: true, altKey: true })).toBe('library')
    expect(press({ key: 'l', code: 'KeyL', ctrlKey: true, altKey: true })).toBe('library')
  })
  it('leaves typing alone', () => {
    expect(press({ key: '\\' })).toBeNull()
    expect(press({ key: 'l', code: 'KeyL', metaKey: true })).toBeNull()
    expect(press({ key: '\\', metaKey: true, isComposing: true })).toBeNull()
    // AltGr+L types ł on a Polish keyboard
    expect(press({ key: 'ł', code: 'KeyL', ctrlKey: true, altKey: true, altGraph: true })).toBeNull()
    // Another letter sits on the L position in other layouts
    expect(press({ key: 'n', code: 'KeyL', ctrlKey: true, altKey: true })).toBeNull()
  })
})
