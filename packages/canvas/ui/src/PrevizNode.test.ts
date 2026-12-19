import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { emptyPrevizPanel, type NodeView, type PrevizDoc } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import type { CanvasActions } from './CanvasView'
import { PrevizNodeContent, settledRequestId } from './PrevizNode'

const doc: PrevizDoc = { version: 1, rev: 1, aspectRatio: '16:9', panels: [emptyPrevizPanel('p1')] }
const previz: NodeView = {
  nodeId: 'previz', kind: 'previz', x: 0, y: 0, w: 480, h: 320, z: 0, layoutRevision: 1,
  slots: [{ slotId: 'previz-main', slotKey: 'main', contentType: 'previz', revision: 1, content: { type: 'previz', doc } }],
}
// A rendered blockout of this previz, so the card shows its blockout row.
const blockout: NodeView = {
  nodeId: 'video-0000000001', kind: 'video', x: 0, y: 400, w: 320, h: 180, z: 0, layoutRevision: 1, inputs: ['previz'],
  slots: [{ slotId: 'blockout-main', slotKey: 'main', contentType: 'video', revision: 1, content: { type: 'asset', assetVersionId: 'av1', mime: 'video/mp4' } }],
}

const render = (actions: Partial<CanvasActions>) => renderToStaticMarkup(createElement(LocaleProvider, {
  locale: 'en', setLocale: () => {},
  children: createElement(PrevizNodeContent, {
    node: previz, doc, actions: actions as CanvasActions, thumbnailUrl: id => `/t/${id}`, assetUrl: id => `/a/${id}`, posterUrl: id => `/p/${id}`,
    nodes: [previz, blockout], references: [previz, blockout], selected: false, panelId: null, onSelect: () => {},
  }),
}))
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(match => match[1])

describe('Previz card controls follow the host callbacks (W4 §6.6)', () => {
  it('hides blockout extraction, batch generation and the render draft when the host offers none of them', () => {
    const html = render({ onOpenPreviz: () => {} })
    expect(html).toContain('Blockout · Previz only')
    expect(buttons(html)).not.toContain('Use blockout frames')
    expect(buttons(html)).not.toContain('Batch generate')
    expect(buttons(html)).not.toContain('Render previz')
    expect(buttons(html)).toContain('Link in order')
  })

  it('offers each control once its callbacks are there', () => {
    const html = render({
      onOpenPreviz: () => {}, onPrevizExtract: async () => {}, onPrevizDraft: () => {},
      onPlanScriptBatch: async () => { throw new Error('unused') }, onStartScriptBatch: async () => { throw new Error('unused') },
    })
    expect(buttons(html)).toEqual(expect.arrayContaining(['Use blockout frames', 'Batch generate', 'Render previz']))
  })

  it('still hides batch generation when only one of its two callbacks is there', () => {
    expect(buttons(render({ onOpenPreviz: () => {}, onPlanScriptBatch: async () => { throw new Error('unused') } }))).not.toContain('Batch generate')
  })
})

describe('Previz panel request ids', () => {
  const renew = () => 'previz-panel-next'
  it('renews the id a settled submission was sent with, for the next prompt', () => {
    expect(settledRequestId('previz-panel-sent', 'previz-panel-sent', renew)).toBe('previz-panel-next')
  })

  it('keeps an id that an edit or a newer submission set while an older one was in flight', () => {
    // The newer submission may still fail, and its retry must reuse its own id so the server deduplicates it.
    expect(settledRequestId('previz-panel-newer', 'previz-panel-older', renew)).toBe('previz-panel-newer')
  })
})
