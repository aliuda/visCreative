import type { SlotVersionView } from '@vis/protocol'
import type { MemoryLibraryHost } from './host'

// A pinned slot revision never changes, so its lookup is cached per project for every chip and compare that shows it
const pinned = new Map<string, Promise<SlotVersionView | null>>()

/** The slot revision an anchor pinned, or null when it is gone; deleted nodes are read too, so a stale chip keeps its image. */
export function pinnedSlotVersion(host: MemoryLibraryHost, slotId: string, revision: number): Promise<SlotVersionView | null> {
  const key = `${host.memoryScope ?? ''}\n${slotId}\n${revision}`
  let found = pinned.get(key)
  if (!found) {
    found = host.call('slot.history', { slotId, beforeRevision: revision + 1, limit: 1, includeDeleted: true })
      .then(({ versions }) => versions[0]?.revision === revision ? versions[0] : null, () => null)
    // A failed read is not remembered as missing, so the next look tries again
    void found.then(version => { if (!version) pinned.delete(key) })
    pinned.set(key, found)
  }
  return found
}

/** The slot's current revision, read fresh every time. */
export async function currentSlotVersion(host: MemoryLibraryHost, slotId: string): Promise<SlotVersionView | null> {
  const { versions } = await host.call('slot.history', { slotId, limit: 1, includeDeleted: true })
  return versions[0] ?? null
}

/** The asset version id a slot revision shows, when it is an image or a video. */
export function slotMedia(version: SlotVersionView | null): { kind: 'image' | 'video'; assetVersionId: string } | null {
  if (version?.content.type !== 'asset') return null
  const kind = version.content.mime.startsWith('video/') ? 'video' : version.content.mime.startsWith('image/') ? 'image' : null
  return kind ? { kind, assetVersionId: version.content.assetVersionId } : null
}
