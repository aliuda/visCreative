import { describe, expect, it, vi } from 'vitest'
import type { NodeKind, NodeView } from '@vis/protocol'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LocaleProvider } from '@vis/ui-kit'
import { downloadLink, Lightbox, readingOrder } from './Lightbox'

// The server renderer has no portals; the preview renders in place here.
vi.mock('react-dom', async original => ({ ...await original<typeof import('react-dom')>(), createPortal: (children: unknown) => children }))
import { mediaTime } from './VideoPlayer'

const node = (nodeId: string, x: number, y: number, kind: NodeKind = 'image'): NodeView => ({
  nodeId, kind, x, y, w: 100, h: 100, z: 0, layoutRevision: 1,
  slots: [{ slotId: nodeId, slotKey: 'main', contentType: kind, revision: 1, content: kind === 'text' ? { type: 'text', body: '' } : { type: 'asset', assetVersionId: nodeId, mime: 'image/png' } }],
})

describe('Preview reading order', () => {
  it('Group rows within an 80px tolerance from the row top, sort by x within rows, and exclude text and empty media', () => {
    const empty = { ...node('empty', 0, 0), slots: [] }
    const nodes = [node('right', 200, 0), node('next', -100, 81), node('left', 0, 80), node('text', -200, 0, 'text'), empty]
    expect(readingOrder(nodes).map(n => n.nodeId)).toEqual(['left', 'right', 'next'])
    expect(nodes[0]!.nodeId).toBe('right')
  })
})

describe('Media duration', () => {
  it('Timecodes retain minutes, seconds, and zero padding without digit grouping', () => {
    expect(mediaTime(0)).toBe('0:00')
    expect(mediaTime(61.9)).toBe('1:01')
    expect(mediaTime(3600)).toBe('60:00')
    expect(mediaTime(60000)).toBe('1000:00')
  })
})

describe('Preview download', () => {
  it('downloads through the canvas when it has a download action, so a host can answer with an attachment', () => {
    const shown = node('version_1', 0, 0)
    const onDownload = vi.fn()
    const event = { preventDefault: vi.fn() }
    const link = downloadLink('https://cloud.example.com/media?k=key', shown, onDownload)
    link.onClick!(event)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(onDownload).toHaveBeenCalledWith(shown)
    expect(downloadLink('/assets/a', shown)).toEqual({ href: '/assets/a', download: true })
    // A download the canvas refuses at once leaves the plain link to do its job.
    const native = { preventDefault: vi.fn() }
    downloadLink('/assets/a', shown, () => { throw new Error('reconnecting') }).onClick!(native)
    expect(native.preventDefault).not.toHaveBeenCalled()
  })
})

describe('Preview download link', () => {
  it('points the Download link itself at the attachment URL, keeping the inline one for the picture', () => {
    vi.stubGlobal('document', { body: {} })
    let html: string
    try {
      html = renderToStaticMarkup(createElement(LocaleProvider, {
        locale: 'en', setLocale: () => {}, children: createElement(Lightbox, {
          nodes: [node('version_1', 0, 0)], nodeId: 'version_1', assetUrl: id => `https://cloud.example.com/media/${id}?k=key`,
          downloadUrl: id => `https://cloud.example.com/media/${id}?k=key&download=1`, onSelect: () => {}, onClose: () => {},
        }),
      }))
    } finally { vi.unstubAllGlobals() }
    // Middle-click and Save Link As follow the href, not the click handler.
    const link = html.match(/<a [^>]*aria-label="Download"[^>]*>/)?.[0] ?? ''
    expect(link).toContain('href="https://cloud.example.com/media/version_1?k=key&amp;download=1"')
    expect(html).toContain('src="https://cloud.example.com/media/version_1?k=key"')
  })
})
