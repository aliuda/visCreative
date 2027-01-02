import { createPreviewCache, type AssetStore, type MediaTools, type PreviewKind } from '@vis/assets'
import { VisError } from '@vis/domain'
import type { MethodParams, MethodResult } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'
import { createMediaLimiter, MediaScheduler } from './media-tasks'

const scheduler = new MediaScheduler(1)
const interrupted = () => VisError.of('unavailable', 'media.interrupted', {}, 'Media preview generation was interrupted')
// Canvas video/image cards keep a fallback element mounted until their poster or thumbnail arrives, so give them priority over timeline filmstrips, peaks and beats.
const previewPriority = (kind: PreviewKind) => kind === 'poster' || kind === 'thumbnail' ? 1 : 0

export function createMediaPreviewService(deps: { db: SpaceDb; assets: AssetStore; dir: string; paths?: MediaTools['paths'] }) {
  const owner = {}
  let closed = false
  const limiter = createMediaLimiter(scheduler, owner, () => closed, interrupted)
  const cache = createPreviewCache({ dir: deps.dir, ...deps.paths, limit: (task, kind) => limiter.limit(task, previewPriority(kind)) })
  const service = {
    /**
     * Makes the picture the canvas asks for first, as soon as a result is there. They are made one at a time, so after a
     * long absence the author would wait for all of them. Nobody waits here; a failure shows when the picture is asked for.
     */
    async prepare(assetVersionId: string): Promise<void> {
      try {
        const kind = closed ? undefined : deps.assets.getVersion(deps.db, assetVersionId)?.kind
        if (kind === 'video' || kind === 'image') await service.get({ assetVersionId, kind: kind === 'video' ? 'poster' : 'thumbnail' })
      } catch { /* Made on request instead */ }
    },
    async get(p: MethodParams<'media.preview'>): Promise<MethodResult<'media.preview'>> {
      if (closed) throw VisError.of('unavailable', 'media.interrupted', {}, 'Media previews are stopping')
      const version = deps.assets.getVersion(deps.db, p.assetVersionId)
      if (!version) throw VisError.of('not_found', 'asset.version_not_found', { assetVersionId: p.assetVersionId }, `Asset version ${p.assetVersionId} does not exist`)
      const path = deps.assets.blobPath(version.blobHash)
      if (p.kind === 'peaks' && (version.kind === 'audio' || version.kind === 'video')) {
        return { kind: 'peaks', ...await cache.peaks(version.id, path) }
      }
      // Issue #28: same decode and cache as peaks, so a second request is a file read
      if (p.kind === 'beats' && (version.kind === 'audio' || version.kind === 'video')) {
        return { kind: 'beats', ...await cache.beats(version.id, path) }
      }
      if (p.kind === 'filmstrip' && version.kind === 'video') {
        return { kind: 'filmstrip', ...await cache.filmstrip(version.id, path) }
      }
      if (p.kind === 'poster' && version.kind === 'video') {
        const { width, height, path: file } = await cache.poster(version.id, path)
        return { kind: 'poster', width, height, path: file }
      }
      // A transparent image's thumbnail is a PNG; the web host serves it by its extension
      if (p.kind === 'thumbnail' && version.kind === 'image') {
        const { width, height, path: file } = await cache.thumbnail(version.id, path)
        return { kind: 'thumbnail', width, height, path: file }
      }
      throw VisError.of('invalid_params', 'media.kind_mismatch', {}, 'The source media kind does not support this preview')
    },
    clear: () => cache.clear(),
    async close() {
      closed = true
      const drained = limiter.drain()
      await cache.close()
      await drained
    },
  }
  return service
}

export type MediaPreviewService = ReturnType<typeof createMediaPreviewService>
