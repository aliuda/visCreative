import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeView, TimelineClip, TimelineDoc } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import type { CanvasActions } from './CanvasView'

// Every React Flow subscription the card makes goes through these spies; the zoom they report is 2.5.
const flow = vi.hoisted(() => ({ useStore: vi.fn(), useViewport: vi.fn(), offset: vi.fn() }))
vi.mock('@xyflow/react', async original => {
  const actual = await original<typeof import('@xyflow/react')>()
  return {
    ...actual,
    useStore: (selector: (state: { transform: [number, number, number] }) => unknown) => { flow.useStore(selector); return selector({ transform: [0, 0, 2.5] }) },
    useViewport: () => { flow.useViewport(); return { x: 0, y: 0, zoom: 2.5 } },
  }
})
vi.mock('./FloatingNodeToolbar', () => ({ FloatingNodeToolbar: ({ children }: { children: ReactNode }) => children }))
vi.mock('./toolbar', async original => {
  const actual = await original<typeof import('./toolbar')>()
  return { ...actual, toolbarOffset: (...args: Parameters<typeof actual.toolbarOffset>) => { flow.offset(args[2]); return actual.toolbarOffset(...args) } }
})
const { TimelineNodeContent, timelineZoomSelector } = await import('./TimelineNode')
const { nodeIndex, timelineCardModel } = await import('./timeline-card')

const clip = (id: string, nodeId: string, startMs: number, outMs = 2000): TimelineClip => ({
  id, source: { nodeId, assetVersionId: `${nodeId}-asset` }, startMs, inMs: 0, outMs, volume: 1, fadeInMs: 0, fadeOutMs: 0,
})
const media = (nodeId: string, kind: 'image' | 'video', title: string): NodeView => ({
  nodeId, kind, title, x: 0, y: 0, w: 320, h: 160, z: 1, layoutRevision: 1,
  slots: [{ slotId: `${nodeId}-main`, slotKey: 'main', contentType: kind, revision: 1, content: { type: 'asset', assetVersionId: `${nodeId}-asset`, mime: kind === 'image' ? 'image/png' : 'video/mp4' } }],
})
const doc: TimelineDoc = { version: 1, tracks: [
  { id: 'v', kind: 'video', volume: 1, muted: false, clips: [clip('c1', 'still', 0), clip('c2', 'shot', 2000, 3000)] },
] }
const timeline: NodeView = { nodeId: 'timeline', kind: 'timeline', x: 0, y: 0, w: 480, h: 320, z: 2, layoutRevision: 1,
  slots: [{ slotId: 'timeline-main', slotKey: 'main', contentType: 'timeline', revision: 1, content: { type: 'timeline', doc } }] }
const nodes = [media('still', 'image', 'Opening still'), media('shot', 'video', 'Wide shot'), timeline]

const render = (selected: boolean) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: createElement(TimelineNodeContent, {
  view: timeline, slot: timeline.slots[0]!, doc, nodes, layoutNodes: nodes, actions: { onDownload: () => {}, onOpenTimeline: () => {} } as unknown as CanvasActions,
  assetUrl: id => `/assets/${id}`, posterUrl: id => `/previews/${id}/poster`, thumbnailUrl: id => `/previews/${id}/thumbnail`,
  selected, playerSelected: selected, processing: false, history: undefined,
}) }))

beforeEach(() => { flow.useStore.mockClear(); flow.useViewport.mockClear(); flow.offset.mockClear() })

describe('Timeline cards and the viewport', () => {
  it('subscribes to nothing in React Flow while unselected, so pan and zoom never render it', () => {
    const html = render(false)
    expect(flow.useStore).not.toHaveBeenCalled()
    expect(flow.useViewport).not.toHaveBeenCalled()
    expect(html).not.toContain('role="toolbar"')
    // Clip labels still read titles and timecodes, and an image first clip shows its preview.
    expect(html).toContain('aria-label="Opening still')
    expect(html).toContain('00:02')
    expect(html).toContain('src="/previews/still-asset/thumbnail"')
    expect(html).not.toContain('src="/assets/still-asset"')
  })

  it('follows zoom only in the selected toolbar', () => {
    const html = render(true)
    expect(html).toContain('role="toolbar"')
    expect(flow.useViewport).not.toHaveBeenCalled()
    expect(flow.useStore.mock.calls.map(([selector]) => selector)).toEqual([timelineZoomSelector])
    expect(flow.offset).toHaveBeenCalledWith(2.5)
    expect(timelineZoomSelector({ transform: [10, 20, 0.75] })).toBe(0.75)
  })
})

describe('Timeline card model', () => {
  it('is computed once per document and shared, with clip times for the labels', () => {
    const model = timelineCardModel(doc)
    expect(timelineCardModel(doc)).toBe(model)
    expect(model).toMatchObject({ durationMs: 5000, clipCount: 2 })
    expect(model.tracks[0]!.clips.map(({ startMs, endMs, left, width }) => ({ startMs, endMs, left, width }))).toEqual([
      { startMs: 0, endMs: 2000, left: 0, width: 40 },
      { startMs: 2000, endMs: 5000, left: 40, width: 60 },
    ])
    // An edited document is a new object and gets its own model.
    expect(timelineCardModel({ ...doc })).not.toBe(model)
  })

  it('indexes one canvas snapshot once for every card that reads it', () => {
    const index = nodeIndex(nodes)
    expect(nodeIndex(nodes)).toBe(index)
    expect(index.get('shot')?.title).toBe('Wide shot')
    expect(nodeIndex([...nodes])).not.toBe(index)
  })
})
