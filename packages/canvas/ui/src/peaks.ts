import type { MediaPreview } from '@vis/protocol'

export type PreviewLoader = (assetVersionId: string, kind: 'peaks' | 'filmstrip') => Promise<MediaPreview>
export type AudioPeaks = Extract<MediaPreview, { kind: 'peaks' }>

/**
 * Version ids are local to a project (a hosted project's ids can repeat in another one), so entries belong to the
 * loader that fetched them: each connection and project brings its own loader, a new one starts empty, and dropping
 * or releasing a loader drops its entries, pending ones included.
 */
export function createPeaksCache() {
  const caches = new WeakMap<PreviewLoader, Map<string, Promise<AudioPeaks | undefined>>>()
  const load = (assetVersionId: string, preview: PreviewLoader): Promise<AudioPeaks | undefined> => {
    let cache = caches.get(preview)
    if (!cache) caches.set(preview, cache = new Map())
    const entries = cache
    let pending = entries.get(assetVersionId)
    if (!pending) {
      // A failure is not cached: the slot may have been busy or the project reopening, so the next mount asks again.
      pending = preview(assetVersionId, 'peaks').then(result => result.kind === 'peaks' ? result : undefined).catch(() => {
        entries.delete(assetVersionId)
        return undefined
      })
      entries.set(assetVersionId, pending)
    }
    return pending
  }
  /** Forgets everything a loader fetched, such as when its project's access ends */
  const release = (preview: PreviewLoader | undefined) => { if (preview) caches.delete(preview) }
  return Object.assign(load, { release })
}

export const loadAudioPeaks = createPeaksCache()
export const releaseAudioPeaks = loadAudioPeaks.release
