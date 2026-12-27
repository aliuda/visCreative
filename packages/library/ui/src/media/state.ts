import { isMediaKind, type LibraryAsset, type MediaKind, type MethodParams, type MethodResult, type SpaceEvent } from '@vis/protocol'
import type { LibraryCoreHost } from '../host'
import type { LibraryTab } from '../types'
import type { MediaHost } from './host'

export type MediaFilters = { query: string; tag?: string | undefined; unused: boolean; unlabeled: boolean; archived: boolean; entityId?: string | undefined }
export type AssetPage = MethodResult<'asset.list'>
export const emptyFilters: MediaFilters = { query: '', unused: false, unlabeled: false, archived: false }

export function listParams(filters: MediaFilters, kind: MediaKind, category?: string | null): MethodParams<'asset.list'> {
  return {
    kind, limit: 100, usage: filters.unused ? 'unused' : 'all', archived: filters.archived,
    ...(filters.query.trim() ? { query: filters.query.trim() } : {}),
    ...(filters.tag ? { tag: filters.tag } : {}),
    ...(filters.entityId ? { entityId: filters.entityId } : {}),
    ...(filters.unlabeled ? { labeled: false } : {}),
    ...(category !== undefined ? { category } : {}),
  }
}

// Fonts and other files are accepted by the upload route but never shown in the library, so only media is imported.
export function libraryMediaFiles<T extends { type: string }>(files: T[]): T[] {
  return files.filter(file => /^(image|video|audio)\//.test(file.type))
}

export function mergePage(previous: AssetPage, page: AssetPage): AssetPage {
  const byId = new Map(previous.items.map(asset => [asset.assetId, asset]))
  for (const asset of page.items) byId.set(asset.assetId, asset)
  return { items: [...byId.values()], ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}), ...(page.facets ?? previous.facets ? { facets: page.facets ?? previous.facets } : {}) }
}

export function refreshesMedia(event: SpaceEvent): boolean {
  return ['asset.updated', 'asset.versionAdded', 'library.changed', 'node.created', 'node.deleted', 'slot.revised', 'node.updated'].includes(event.type) || event.type.startsWith('entity.')
}

export function refreshesAsset(event: SpaceEvent, assetId: string): boolean {
  return event.type === 'library.changed' || ((event.type === 'asset.updated' || event.type === 'asset.versionAdded') && event.entityId === assetId)
}

export type LibraryPreference = { open: boolean; tab: LibraryTab }
type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>
export function readLibraryPreference(projectId: string, storage?: PreferenceStorage): LibraryPreference {
  try {
    const value = JSON.parse((storage ?? globalThis.localStorage).getItem(`vis.library.${projectId}`) ?? '{}')
    return { open: value.open === true, tab: value.tab === 'settings' || value.tab === 'memory' ? value.tab : 'media' }
  } catch { return { open: false, tab: 'media' } }
}
export function writeLibraryPreference(projectId: string, value: LibraryPreference, storage?: PreferenceStorage): void {
  try { (storage ?? globalThis.localStorage).setItem(`vis.library.${projectId}`, JSON.stringify(value)) } catch { /* Preferences are optional in private browser sessions. */ }
}

type AssetLookupHost = Pick<LibraryCoreHost, 'call'>

// Remembers remote/cloud hosts that rejected or ignored asset.list's assetId filter so fallback does not repeat it.
const assetIdUnsupported = new WeakSet<object>()

export function isErrorCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === code)
}

async function scanAssetList(
  host: AssetLookupHost,
  assetId: string,
  params: MethodParams<'asset.list'>,
  cancelled?: () => boolean,
): Promise<LibraryAsset | undefined> {
  let cursor = params.cursor
  const read = new Set<string>()
  do {
    if (cancelled?.()) return undefined
    const page = await host.call('asset.list', { ...params, ...(cursor ? { cursor } : {}) })
    if (cancelled?.()) return undefined
    const match = page.items.find(item => item.assetId === assetId)
    if (match) return match
    // A host that repeats a cursor would be read forever
    if (page.nextCursor && read.has(page.nextCursor)) return undefined
    cursor = page.nextCursor
    if (cursor) read.add(cursor)
  } while (cursor)
  return undefined
}

/**
 * Finds one media asset's library metadata by assetId. Uses the O(1) `assetId` filter when the host supports it,
 * and falls back to paging `asset.list` (across archived and unused-derived visibility) for older or cloud hosts
 * that ignore or reject `assetId`. Stops early whenever `cancelled()` returns true.
 */
export async function findLibraryAsset(
  host: AssetLookupHost,
  options: { assetId: string; kind?: MediaKind | undefined; archivedHint?: boolean | undefined; cancelled?: (() => boolean) | undefined },
): Promise<LibraryAsset | undefined> {
  const { assetId, kind, cancelled } = options
  if (cancelled?.()) return undefined
  const firstArchived = options.archivedHint ?? false
  const base = { ...(kind ? { kind } : {}), limit: 200 } as const
  let initial: AssetPage | undefined
  if (!assetIdUnsupported.has(host)) {
    try {
      initial = await host.call('asset.list', { ...base, assetId, archived: firstArchived, usage: 'all' })
    } catch (error) {
      if (cancelled?.()) return undefined
      if (!isErrorCode(error, 'invalid_params')) throw error
      assetIdUnsupported.add(host)
    }
    if (cancelled?.()) return undefined
  }
  if (initial) {
    const match = initial.items.find(item => item.assetId === assetId)
    if (match) return match
    if (initial.items.some(item => item.assetId !== assetId)) assetIdUnsupported.add(host)
    if (initial.nextCursor) {
      const hit = await scanAssetList(host, assetId, { ...base, archived: firstArchived, usage: 'all', cursor: initial.nextCursor }, cancelled)
      if (hit || cancelled?.()) return hit
    }
  } else {
    const hit = await scanAssetList(host, assetId, { ...base, archived: firstArchived, usage: 'all' }, cancelled)
    if (hit || cancelled?.()) return hit
  }
  // Older hosts without assetId support hide archived assets and unused derived assets unless explicitly requested.
  const otherArchived = await scanAssetList(host, assetId, { ...base, archived: !firstArchived, usage: 'all' }, cancelled)
  if (otherArchived || cancelled?.()) return otherArchived
  for (const archived of [firstArchived, !firstArchived]) {
    const unused = await scanAssetList(host, assetId, { ...base, archived, usage: 'unused' }, cancelled)
    if (unused || cancelled?.()) return unused
  }
  return undefined
}

export async function findLibraryAssetByVersion(
  host: AssetLookupHost,
  assetVersionId: string,
  kind?: MediaKind,
  options?: { cancelled?: (() => boolean) | undefined },
): Promise<LibraryAsset | undefined> {
  const cancelled = options?.cancelled
  if (cancelled?.()) return undefined
  const version = await host.call('asset.get', { assetVersionId })
  if (cancelled?.()) return undefined
  const resolvedKind = isMediaKind(version.kind) ? version.kind : kind
  if (!resolvedKind) return undefined
  return findLibraryAsset(host, { assetId: version.assetId, kind: resolvedKind, cancelled })
}

export type LabelsHost = AssetLookupHost & Pick<MediaHost, 'labels' | 'labelsEditable' | 'labelsGeneration'>

/** Whether this author may change labels right now. A host object outlives a role change, so its live check counts too. */
export const labelsEditable = (host: LabelsHost) => host.labels !== false && host.labelsEditable?.() !== false

/** Permission to edit as of now, or null. Take it when the author acts and send only while it is still the same one. */
export type LabelsPermit = number | null
export const labelsPermit = (host: LabelsHost): LabelsPermit => labelsEditable(host) ? host.labelsGeneration?.() ?? 0 : null

/** Editing was withdrawn before the request was sent. The editors show it by turning read-only, not as an error. */
export class LabelsWithdrawn extends Error {
  constructor() { super('Labels can no longer be edited here') }
}

type AssetEdit = Omit<MethodParams<'asset.update'>, 'assetId' | 'expectedRevision'>
/** Every label, confirm and archive request goes through here, so none leaves without a permission check of its own. */
export async function sendAssetUpdate(host: LabelsHost, permit: LabelsPermit, asset: LibraryAsset, fields: AssetEdit): Promise<LibraryAsset> {
  if (permit === null || labelsPermit(host) !== permit) throw new LabelsWithdrawn()
  return host.call('asset.update', { assetId: asset.assetId, expectedRevision: asset.revision, ...fields })
}

/** Replaces the given fields whatever they are now, as bulk edit says it does. The single-asset editors merge instead (asset-session.ts). */
export async function replaceAssetLabels(host: () => LabelsHost, permit: LabelsPermit, asset: LibraryAsset, fields: AssetEdit, cancelled: () => boolean = () => false): Promise<LibraryAsset> {
  if (cancelled()) throw new LabelsWithdrawn()
  try { return await sendAssetUpdate(host(), permit, asset, fields) }
  catch (error) {
    if (!isErrorCode(error, 'revision_conflict')) throw error
    const fresh = await findLibraryAsset(host(), { assetId: asset.assetId, kind: asset.kind, archivedHint: asset.archived, cancelled })
    if (cancelled()) throw new LabelsWithdrawn()
    if (fresh) return sendAssetUpdate(host(), permit, fresh, fields)
    throw error
  }
}
