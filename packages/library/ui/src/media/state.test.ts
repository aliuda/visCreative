import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { LibraryAsset, SpaceEvent } from '@vis/protocol'
import { LocaleProvider } from '@vis/ui-kit'
import { emptyFilters, findLibraryAsset, findLibraryAssetByVersion, libraryMediaFiles, listParams, mergePage, readLibraryPreference, refreshesAsset, refreshesMedia, replaceAssetLabels, LabelsWithdrawn, type LabelsHost, writeLibraryPreference } from './state'
import { formatTags, parseTags } from './tags'
import { AssetTagsField } from './AssetTagsField'
import { PreviewAssetMetadata, type PreviewAssetMetadataHost } from './PreviewAssetMetadata'
import { mediaDuration, virtualWindow } from './VirtualMedia'
import type { LibraryCoreHost } from '../host'

describe('media library state', () => {
  it('imports only images, video and audio', () => {
    const files = ['image/png', 'video/mp4', 'audio/mpeg', 'font/ttf', ''].map(type => ({ type }))
    expect(libraryMediaFiles(files).map(file => file.type)).toEqual(['image/png', 'video/mp4', 'audio/mpeg'])
  })
  it('maps global filters and uncategorized selection to protocol parameters without blank queries', () => {
    expect(listParams(emptyFilters, 'image')).toEqual({ kind: 'image', limit: 100, usage: 'all', archived: false })
    expect(listParams({ query: '  hero  ', unused: true, unlabeled: true, archived: true, entityId: 'hero', tag: 'closeup' }, 'video', null))
      .toEqual({ kind: 'video', limit: 100, query: 'hero', usage: 'unused', labeled: false, archived: true, entityId: 'hero', tag: 'closeup', category: null })
    expect(listParams({ ...emptyFilters, query: '   ' }, 'audio')).not.toHaveProperty('query')
  })

  it('merges overlapping cursor pages by asset id, preserves facets and removes the exhausted cursor', () => {
    const a = { assetId: 'a', revision: 1 } as LibraryAsset
    const b = { assetId: 'b', revision: 1 } as LibraryAsset
    const facets = { categories: [{ name: null, count: 3 }], tags: [] }
    const page = mergePage({ items: [a, b], facets, nextCursor: 'second' }, { items: [{ ...b, revision: 2 }, { assetId: 'c' } as LibraryAsset] })
    expect(page.items.map(asset => [asset.assetId, asset.revision])).toEqual([['a', 1], ['b', 2], ['c', undefined]])
    expect(page.facets).toBe(facets)
    expect(page).not.toHaveProperty('nextCursor')
  })

  it('refreshes metadata, usage and setting changes while ignoring transcript churn', () => {
    const event = (type: SpaceEvent['type']) => ({ type } as SpaceEvent)
    for (const type of ['asset.updated', 'asset.versionAdded', 'library.changed', 'entity.updated', 'slot.revised', 'node.deleted'] as const) expect(refreshesMedia(event(type))).toBe(true)
    expect(refreshesMedia(event('transcript.itemUpserted'))).toBe(false)
    expect(refreshesMedia(event('message.stateChanged'))).toBe(false)
  })

  it('persists open state and selected tab separately for each project and recovers from invalid storage', () => {
    const values = new Map<string, string>()
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) } }
    writeLibraryPreference('a', { open: true, tab: 'settings' }, storage)
    expect(readLibraryPreference('a', storage)).toEqual({ open: true, tab: 'settings' })
    expect(readLibraryPreference('b', storage)).toEqual({ open: false, tab: 'media' })
    // RFC 0057: the third tab persists too; anything unknown falls back to media
    writeLibraryPreference('b', { open: true, tab: 'memory' }, storage)
    expect(readLibraryPreference('b', storage)).toEqual({ open: true, tab: 'memory' })
    values.set('vis.library.b', '{"open":true,"tab":"habits"}')
    expect(readLibraryPreference('b', storage)).toEqual({ open: true, tab: 'media' })
    values.set('vis.library.a', '{')
    expect(readLibraryPreference('a', storage)).toEqual({ open: false, tab: 'media' })
    const unavailable = { getItem() { throw new Error('Unavailable storage') }, setItem() { throw new Error('Unavailable storage') } }
    expect(readLibraryPreference('a', unavailable)).toEqual({ open: false, tab: 'media' })
    expect(() => writeLibraryPreference('a', { open: true, tab: 'media' }, unavailable)).not.toThrow()
  })

  it('rereads the revision and retries a bulk replacement only once after a conflict', async () => {
    const calls: [string, unknown][] = []
    const asset = { assetId: 'a', kind: 'image', archived: false, revision: 1 } as LibraryAsset
    const host = { async call(method: string, params: unknown) {
      calls.push([method, params])
      if (calls.length === 1) throw { code: 'revision_conflict' }
      if (method === 'asset.list') return { items: [{ ...asset, revision: 3 }] }
      return { ...asset, revision: 4 }
    } } as unknown as LibraryCoreHost
    expect((await replaceAssetLabels(() => host, 0, asset, { displayName: 'My hero' })).revision).toBe(4)
    expect(calls.map(([method]) => method)).toEqual(['asset.update', 'asset.list', 'asset.update'])
    expect(calls[2]?.[1]).toMatchObject({ expectedRevision: 3, displayName: 'My hero' })
  })

  it('finds a conflicting asset that another client archived meanwhile', async () => {
    const calls: [string, { archived?: boolean }][] = []
    const asset = { assetId: 'a', kind: 'image', archived: false, revision: 1 } as LibraryAsset
    const host = { async call(method: string, params: { archived?: boolean }) {
      calls.push([method, params])
      if (calls.length === 1) throw { code: 'revision_conflict' }
      if (method === 'asset.list') return { items: params.archived ? [{ ...asset, archived: true, revision: 2 }] : [] }
      return { ...asset, archived: true, revision: 3 }
    } } as unknown as LibraryCoreHost
    expect((await replaceAssetLabels(() => host, 0, asset, { displayName: 'My hero' })).revision).toBe(3)
    expect(calls.filter(([method]) => method === 'asset.list').map(([, params]) => params.archived)).toEqual([false, true])
    expect(calls.at(-1)?.[1]).toMatchObject({ expectedRevision: 2 })
  })

  it('keeps the rendered window bounded for one thousand assets and includes the final row', () => {
    const first = virtualWindow(1000, 3, 178, 0, 330)
    const middle = virtualWindow(1000, 3, 178, 20_000, 330)
    const last = virtualWindow(1000, 3, 178, 59_200, 330)
    expect(first.end - first.start).toBeLessThanOrEqual(15)
    expect(middle.end - middle.start).toBeLessThanOrEqual(15)
    expect(last.end).toBe(1000)
    expect(last.total).toBe(334 * 178)
    const resized = virtualWindow(1000, 5, 144, 59_200, 330)
    expect(resized.end).toBe(1000)
    expect(resized.start).toBeLessThan(1000)
  })

  it('formats short audio and video durations consistently as minutes and seconds', () => {
    expect(mediaDuration(2000, String)).toBe('00:02')
    expect(mediaDuration(65000, String)).toBe('01:05')
  })

  it('parses and formats tags', () => {
    expect(parseTags(' hero, dawn，Hero ,  ,  night  ')).toEqual(['hero', 'dawn', 'night'])
    expect(parseTags(' , ， ')).toEqual([])
    expect(formatTags(['hero', 'dawn'])).toBe('hero, dawn')
  })

  it('checks permission again before the retry of a bulk item and stops when the run was cancelled', async () => {
    const asset = { assetId: 'a', kind: 'image', archived: false, revision: 1 } as LibraryAsset
    const run = async (after: { labels: boolean; cancelled: boolean }) => {
      const updates: unknown[] = []
      let host: LabelsHost
      let cancelled = false
      const make = (labels: boolean) => ({ labels, async call(method: string, params: unknown) {
        if (method === 'asset.update') { updates.push(params); throw { code: 'revision_conflict' } }
        // The role changes while the reread is out
        host = make(after.labels); cancelled = after.cancelled
        return { items: [{ ...asset, revision: 2 }] }
      } }) as unknown as LabelsHost
      host = make(true)
      const error = await replaceAssetLabels(() => host, 0, asset, { category: 'X' }, () => cancelled).catch(error => error)
      return { error, updates }
    }
    for (const after of [{ labels: false, cancelled: false }, { labels: true, cancelled: true }]) {
      const { error, updates } = await run(after)
      expect(error).toBeInstanceOf(LabelsWithdrawn)
      expect(updates).toHaveLength(1)
    }
  })

  it('stops paging a host that repeats its cursor', async () => {
    let calls = 0
    const host = { async call() { calls++; return { items: [], nextCursor: calls % 2 ? 'p1' : 'p2' } } } as unknown as LibraryCoreHost
    expect(await findLibraryAsset(host, { assetId: 'gone', kind: 'image' })).toBeUndefined()
    expect(calls).toBeLessThan(20)
  })

  it('matches asset refresh events only for the current asset or a library-wide change', () => {
    expect(refreshesAsset({ type: 'asset.updated', entityId: 'a' } as SpaceEvent, 'a')).toBe(true)
    expect(refreshesAsset({ type: 'asset.updated', entityId: 'b' } as SpaceEvent, 'a')).toBe(false)
    expect(refreshesAsset({ type: 'library.changed', entityId: 'space' } as SpaceEvent, 'a')).toBe(true)
    expect(refreshesAsset({ type: 'node.updated', entityId: 'a' } as SpaceEvent, 'a')).toBe(false)
    expect(refreshesAsset({ type: 'asset.versionAdded', entityId: 'a' } as SpaceEvent, 'a')).toBe(true)
  })

  it('looks up one asset directly via assetId and falls back cleanly for hosts that ignore or reject assetId', async () => {
    const target = { assetId: 'target', kind: 'image', archived: true, revision: 2, tags: ['dawn'] } as unknown as LibraryAsset
    const other = { assetId: 'other', kind: 'image', archived: false, revision: 1, tags: [] } as unknown as LibraryAsset

    // Direct O(1) lookup when the host supports assetId (including archived assets).
    const directCalls: unknown[] = []
    const directHost = {
      async call(method: string, params: Record<string, unknown>) {
        directCalls.push([method, params])
        return { items: params.assetId === 'target' ? [target] : [] }
      },
    } as unknown as LibraryCoreHost
    expect(await findLibraryAsset(directHost, { assetId: 'target', kind: 'image' })).toEqual(target)
    expect(directCalls).toEqual([['asset.list', { kind: 'image', limit: 200, assetId: 'target', archived: false, usage: 'all' }]])

    // Fallback when an older host ignores assetId, pages across cursors, or hides unused derived assets.
    const ignoreCalls: Record<string, unknown>[] = []
    const derived = { assetId: 'derived', kind: 'image', archived: false, revision: 1, tags: [] } as unknown as LibraryAsset
    const ignoreHost = {
      async call(_method: string, params: Record<string, unknown>) {
        ignoreCalls.push(params)
        if (params.usage === 'unused' && !params.archived) return { items: [derived] }
        if (!params.archived && !params.cursor) return { items: [other], nextCursor: 'p2' }
        return { items: [] }
      },
    } as unknown as LibraryCoreHost
    expect(await findLibraryAsset(ignoreHost, { assetId: 'derived', kind: 'image' })).toEqual(derived)
    expect(ignoreCalls.map(p => [p.archived, p.usage, p.cursor])).toEqual([
      [false, 'all', undefined],
      [false, 'all', 'p2'],
      [true, 'all', undefined],
      [false, 'unused', undefined],
    ])

    // Fallback when a strict remote host rejects unknown assetId with invalid_params, and cache unsupported host.
    const strictCalls: Record<string, unknown>[] = []
    const strictHost = {
      async call(_method: string, params: Record<string, unknown>) {
        strictCalls.push(params)
        if ('assetId' in params) throw { code: 'invalid_params' }
        return { items: params.archived ? [target] : [] }
      },
    } as unknown as LibraryCoreHost
    expect(await findLibraryAsset(strictHost, { assetId: 'target', kind: 'image' })).toEqual(target)
    expect(strictCalls.filter(p => 'assetId' in p)).toHaveLength(1)
    expect(strictCalls.at(-1)).not.toHaveProperty('assetId')
    // Second lookup on the same host skips the unsupported assetId probe immediately.
    const beforeSecond = strictCalls.length
    expect(await findLibraryAsset(strictHost, { assetId: 'target', kind: 'image' })).toEqual(target)
    expect(strictCalls.slice(beforeSecond).some(p => 'assetId' in p)).toBe(false)

    // Cancellation stops fallback scanning early without issuing further pages.
    let cancelNow = false
    const cancelledCalls: Record<string, unknown>[] = []
    const cancellingHost = {
      async call(_method: string, params: Record<string, unknown>) {
        cancelledCalls.push(params)
        cancelNow = true
        return { items: [other], nextCursor: 'p2' }
      },
    } as unknown as LibraryCoreHost
    expect(await findLibraryAsset(cancellingHost, { assetId: 'target', kind: 'image', cancelled: () => cancelNow })).toBeUndefined()
    expect(cancelledCalls).toHaveLength(1)

    // Non-invalid_params errors propagate instead of being swallowed.
    const offlineHost = { async call() { throw { code: 'unavailable' } } } as unknown as LibraryCoreHost
    await expect(findLibraryAsset(offlineHost, { assetId: 'target', kind: 'image' })).rejects.toEqual({ code: 'unavailable' })
  })

  it('resolves assetVersionId via asset.get and skips non-media kinds', async () => {
    const asset = { assetId: 'ast_1', kind: 'video', archived: false, revision: 1, tags: ['cut'] } as LibraryAsset
    const host = {
      async call(method: string, params: Record<string, unknown>) {
        if (method === 'asset.get') return { assetId: 'ast_1', assetVersionId: params.assetVersionId, kind: params.assetVersionId === 'v_font' ? 'font' : 'video' }
        return { items: params.assetId === 'ast_1' && params.kind === 'video' ? [asset] : [] }
      },
    } as unknown as LibraryCoreHost
    expect(await findLibraryAssetByVersion(host, 'v_1', 'video')).toEqual(asset)
    expect(await findLibraryAssetByVersion(host, 'v_font')).toBeUndefined()
  })

  it('renders shared AssetTagsField and PreviewAssetMetadata in editable and read-only modes', () => {
    const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'en', setLocale: () => {}, children: element }))
    const editableField = render(createElement(AssetTagsField, { value: 'hero, dawn', onChange: () => {}, editable: true, busy: false }))
    expect(editableField).toContain('aria-label="Tags"')
    expect(editableField).toContain('value="hero, dawn"')
    expect(editableField).toContain('Separate with commas.')
    expect(editableField).not.toMatch(/readonly/i)

    const readOnlyField = render(createElement(AssetTagsField, { value: 'hero', onChange: () => {}, editable: false, busy: false }))
    expect(readOnlyField).toMatch(/readonly=""/i)
    expect(readOnlyField).not.toContain('Separate with commas.')

    const host = (labels?: boolean): PreviewAssetMetadataHost => ({ call: async () => ({ items: [] }) as never, onEvent: () => () => {}, labels })
    const previewEditable = render(createElement(PreviewAssetMetadata, { host: host(true), assetVersionId: 'v1', kind: 'image' }))
    expect(previewEditable).toContain('class="library-preview-tags"')
    expect(previewEditable).toContain('Save changes')
    const previewReadOnly = render(createElement(PreviewAssetMetadata, { host: host(false), assetVersionId: 'v1', kind: 'image' }))
    expect(previewReadOnly).toMatch(/readonly=""/i)
    expect(previewReadOnly).not.toContain('Save changes')
    expect(previewReadOnly).not.toContain('Separate with commas.')
  })
})
