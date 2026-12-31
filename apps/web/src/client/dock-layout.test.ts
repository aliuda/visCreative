import { describe, expect, it } from 'vitest'
import { canvasUnderDock, changeDock, dockMetrics, openDock, PAGE_MIN_WIDTH, readDockLayout, sidebarRoom, startDock, writeDockLayout, type DockLayout } from './dock-layout'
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

describe('dock changes before the project is known', () => {
  const collapsed: DockLayout = { open: false, tab: 'library', width: 480, split: true }
  const saved = (...ids: string[]) => store(Object.fromEntries(ids.map(id => [`vis.dock.${id}`, JSON.stringify(collapsed)])))

  it('shows the expected project and keeps only what the author changed when it opens', () => {
    const storage = saved('a')
    const cold = startDock(undefined, 'a', storage)
    expect(cold).toMatchObject({ projectId: undefined, layout: collapsed })
    const early = changeDock(changeDock(cold, { open: true, tab: 'sessions' }), { width: 500 })
    expect(early.layout).toEqual({ open: true, tab: 'sessions', width: 500, split: true })
    // Another window changed something else in the meantime
    writeDockLayout('a', { ...collapsed, split: false }, storage)
    expect(openDock(early, 'a', storage)).toEqual({ projectId: 'a', layout: { open: true, tab: 'sessions', width: 500, split: false }, opening: null, unsaved: true })
  })

  it('has nothing to save when the author changed nothing', () => {
    const storage = saved('a')
    expect(openDock(startDock(undefined, 'a', storage), 'a', storage)).toEqual({ projectId: 'a', layout: collapsed, opening: null, unsaved: false })
  })

  it('does not carry them to a project that opens instead of the expected one', () => {
    const storage = saved('a', 'b')
    const early = changeDock(startDock(undefined, 'a', storage), { open: true, tab: 'sessions' })
    expect(openDock(early, 'b', storage)).toEqual({ projectId: 'b', layout: collapsed, opening: null, unsaved: false })
  })

  it('gives them to the first project when none was expected', () => {
    for (const expected of [undefined, '']) {
      const early = changeDock(startDock(undefined, expected, store()), { open: false })
      expect(openDock(early, 'a', store())).toMatchObject({ projectId: 'a', layout: { ...auto, open: false }, unsaved: true })
    }
  })

  it('spends them once: later changes and switches belong to the project that is open', () => {
    const storage = saved('b')
    const opened = openDock(changeDock(startDock(undefined, 'a', storage), { open: true, width: 500 }), 'a', storage)
    const resized = changeDock(opened, { width: 520 })
    expect(resized).toMatchObject({ layout: { width: 520 }, opening: null, unsaved: false })
    for (const from of [opened, resized]) {
      expect(openDock(from, 'b', storage)).toEqual({ projectId: 'b', layout: collapsed, opening: null, unsaved: false })
      // Nor does a gap without any project hand them on
      const closed = openDock(from, undefined, storage)
      expect(closed).toMatchObject({ projectId: undefined, layout: auto })
      expect(openDock(changeDock(closed, { open: false }), 'b', storage)).toEqual({ projectId: 'b', layout: collapsed, opening: null, unsaved: false })
    }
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

describe('canvas under a floating dock', () => {
  it('counts only what the dock covers past the Team inbox', () => {
    expect(canvasUnderDock(360, 1020)).toEqual({ inset: 316, room: 'compact' })
    // The dock lies over the inbox here and does not reach the canvas
    expect(canvasUnderDock(360, 1020, 340)).toEqual({ inset: 0, room: 'compact' })
    expect(canvasUnderDock(560, 1020, 340)).toEqual({ inset: 176, room: 'compact tight' })
  })
  it('steps down with the width in view', () => {
    expect([[360, 800], [560, 800], [360, 560], [516, 560]].map(([total, viewport]) => canvasUnderDock(total!, viewport!).room))
      .toEqual(['compact tight', 'compact tight slim', 'compact tight slim minimal', 'compact tight slim minimal none'])
  })
})

describe('room for the plugin sidebar', () => {
  const room = (layout: Partial<DockLayout>, viewport: number, contentMin?: number, reserved = 0) => sidebarRoom({ dock: { ...auto, ...layout }, reserved, contentMin }, viewport)

  it('gives what the dock leaves beside the content’s minimum', () => {
    expect(room({}, 1440)).toBe(320)
    expect(room({}, 1280)).toBe(200)
    expect(room({ open: false }, 1280)).toBe(516)
    expect(room({}, 1280, PAGE_MIN_WIDTH)).toBe(440)
    expect(room({}, 1440, undefined, 340)).toBe(0)
    // Side by side the dock takes two panes
    expect(room({ split: true }, 1760)).toBe(240)
  })

  it('gives nothing beside a dock that floats, whatever is left in view (RFC 0067 review)', () => {
    expect(dockMetrics(auto, 1024).overlay).toBe(true)
    expect(room({}, 1024)).toBe(0)
    // Collapsed, the same window has its rail only
    expect(room({ open: false }, 1024)).toBe(260)
    expect(room({}, 799, PAGE_MIN_WIDTH)).toBe(0)
  })
})
