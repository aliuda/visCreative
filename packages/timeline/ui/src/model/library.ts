import type { NodeView } from '@vis/protocol'
import type { LibraryAudioItem } from '../types'

/** Issue #29: drag payload of a library audio card; lanes also see `${MEDIA_DRAG_TYPE}-audio` and accept it like audio */
export const LIBRARY_AUDIO_DRAG_TYPE = 'application/x-vis-timeline-library-audio'

export function libraryDragData(item: LibraryAudioItem): string {
  return JSON.stringify(item)
}

/** The dragged item, or null for anything that is not a well-formed library payload */
export function readLibraryDrag(data: string): LibraryAudioItem | null {
  if (!data) return null
  try {
    const value = JSON.parse(data) as Partial<LibraryAudioItem>
    if (typeof value.assetId !== 'string' || typeof value.assetVersionId !== 'string' || typeof value.title !== 'string') return null
    return {
      assetId: value.assetId, assetVersionId: value.assetVersionId, title: value.title,
      tags: Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      ...(typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) ? { durationMs: value.durationMs } : {}),
      onCanvas: value.onCanvas === true,
    }
  } catch { return null }
}

/** Search over title and tags, case-insensitive, like the canvas media search over titles */
export function matchLibrary(items: readonly LibraryAudioItem[], query: string): LibraryAudioItem[] {
  const search = query.trim().toLocaleLowerCase()
  if (!search) return [...items]
  return items.filter(item => item.title.toLocaleLowerCase().includes(search) || item.tags.some(tag => tag.toLocaleLowerCase().includes(search)))
}

/**
 * The On canvas badge: a live audio node holding this version, or a node from the library's usage that is still live.
 * Usage is read once, so when the host listed every using node a removal clears the badge; otherwise its answer stands.
 */
export function libraryOnCanvas(nodes: readonly NodeView[]) {
  const live = new Set(nodes.map(node => node.nodeId))
  const shown = new Set(nodes.flatMap(node => node.kind === 'audio' ? node.slots.flatMap(slot => slot.slotKey === 'main' && slot.content.type === 'asset' ? [slot.content.assetVersionId] : []) : []))
  return (item: LibraryAudioItem) => shown.has(item.assetVersionId) || (item.usageNodeIds ? item.usageNodeIds.some(id => live.has(id)) : item.onCanvas)
}
