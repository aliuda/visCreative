import { describe, expect, it, vi } from 'vitest'
import { NodeTitle } from '@vis/protocol'
import { LIBRARY_ASSET_MIME } from '@vis/library-ui'
import { cloudDraftScope, endCloudDrafts } from './cloud-drafts'
import { cardTitle, libraryCanvasDrop } from './library-host'

describe('card titles from asset names', () => {
  it('keeps whole characters within the title limit', () => {
    expect(cardTitle('  黎明定稿 ')).toBe('黎明定稿')
    expect(cardTitle('a'.repeat(60))).toBe('a'.repeat(60))
    expect(cardTitle('a'.repeat(61))).toBe('a'.repeat(60))
    expect(cardTitle('a'.repeat(200))).toBe('a'.repeat(60))
    // 59 letters and a two-unit emoji are 61 units: half an emoji is not a character
    expect(cardTitle(`${'a'.repeat(59)}😀`)).toBe('a'.repeat(59))
    expect(cardTitle(`${'a'.repeat(58)}😀b`)).toBe(`${'a'.repeat(58)}😀`)
    expect(cardTitle(`${'a'.repeat(59)}e\u0301x`)).toBe('a'.repeat(59))
    expect(cardTitle(`${'a'.repeat(55)}👩‍👩‍👧`)).toBe('a'.repeat(55))
    for (const blank of ['', '   ', undefined, 7]) expect(cardTitle(blank)).toBeUndefined()
    expect(cardTitle(`e${'\u0301'.repeat(80)}`)).toBeUndefined()
  })

  it('falls back to code points where the browser cannot segment text', () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined })
    try { expect(cardTitle(`${'a'.repeat(59)}😀`)).toBe('a'.repeat(59)) } finally { vi.unstubAllGlobals() }
  })

  it('creates a card the canvas contract accepts, and leaves out a blank title', async () => {
    const drop = async (title: string) => {
      const conn = { getView: () => ({ ready: true, space: { spaceId: 'p' } }), rpc: { call: async () => ({ kind: 'image', assetVersionId: 'v', width: 10, height: 10 }) } }
      const data = { types: [LIBRARY_ASSET_MIME], getData: () => JSON.stringify({ assetVersionId: 'v', kind: 'image', title }) }
      const apply = vi.fn(async (_ops: unknown[]) => {})
      expect(libraryCanvasDrop(conn as any, data as any, { x: 0, y: 0 }, apply as any, error => { throw error })).toBe(true)
      await vi.waitFor(() => expect(apply).toHaveBeenCalled())
      return (apply.mock.calls[0]![0] as any[])[0]
    }
    expect(NodeTitle.safeParse((await drop('长'.repeat(200))).title).success).toBe(true)
    expect(await drop('  ')).not.toHaveProperty('title')
  })
})

describe('cloud label draft scope', () => {
  it('is stable for one person and project, and new after signing out', () => {
    const scope = cloudDraftScope('p', 'alice')
    expect(cloudDraftScope('p', 'alice')).toBe(scope)
    expect(new Set([scope, cloudDraftScope('p', 'bob'), cloudDraftScope('q', 'alice'), cloudDraftScope('p', undefined)]).size).toBe(4)
    const legacy = cloudDraftScope('p', undefined)
    endCloudDrafts()
    expect(cloudDraftScope('p', undefined)).not.toBe(legacy)
  })
})
