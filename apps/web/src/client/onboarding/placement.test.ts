import type { NodeView, SlotContent } from '@vis/protocol'
import { describe, expect, it } from 'vitest'
import { placedNode, showsAsset } from './placement'

const node = (slots: [string, SlotContent][]): NodeView => ({
  nodeId: 'n', kind: 'image', x: 0, y: 0, w: 1, h: 1, z: 1, layoutRevision: 1,
  slots: slots.map(([slotKey, content], index) => ({ slotId: `s${index}`, slotKey, contentType: 'image', revision: 1, content })),
})
const asset = (assetVersionId: string): SlotContent => ({ type: 'asset', assetVersionId, mime: 'image/svg+xml' })

describe('the umbrella on the canvas (RFC 0064)', () => {
  it('counts only the exact version in the main slot', () => {
    expect(showsAsset(node([['main', asset('umbrella')]]), 'umbrella')).toBe(true)
    expect(showsAsset(node([['main', asset('other')]]), 'umbrella')).toBe(false)
    expect(showsAsset(node([['prompt', asset('umbrella')], ['main', { type: 'empty' }]]), 'umbrella')).toBe(false)
    expect(showsAsset(node([['main', { type: 'text', body: 'umbrella' }]]), 'umbrella')).toBe(false)
    // Before the sample is known nothing can match, an unset version included
    for (const id of [null, undefined]) expect(showsAsset(node([['main', asset('umbrella')]]), id)).toBe(false)
  })

  it('reads a live event only when it creates a card', () => {
    const payload = node([['main', asset('umbrella')]])
    expect(placedNode({ type: 'node.created', payload }, 'umbrella')).toBe(payload)
    expect(placedNode({ type: 'node.updated', payload }, 'umbrella')).toBeUndefined()
    expect(placedNode({ type: 'node.created', payload: node([]) }, 'umbrella')).toBeUndefined()
  })
})
