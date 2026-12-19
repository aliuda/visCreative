import { clipDurationMs, timelineDurationMs, type NodeView, type SlotView, type TimelineDoc } from '@vis/protocol'
import { formatter, messagesFor, type Locale } from '@vis/ui-kit'
import { timelineMessages } from './timeline-messages'

export function timelineClipCount(doc: TimelineDoc): number {
  return [...doc.tracks, ...(doc.textTracks ?? [])].reduce((count, track) => count + track.clips.length, 0)
}

export function timelineTimecode(ms: number, number: (value: number) => string): string {
  const seconds = Math.floor(ms / 1000)
  return [Math.floor(seconds / 60), seconds % 60].map(value => number(value).padStart(2, number(0))).join(':')
}

export function timelineSummary(doc: TimelineDoc, locale: Locale): string {
  const format = formatter(locale)
  return messagesFor(timelineMessages, locale).summary(format.number(timelineClipCount(doc)), timelineTimecode(timelineDurationMs(doc), value => format.number(value)))
}

/**
 * The export that stands for the timeline: the newest revision, and within one revision a video over an audio-only
 * export (an M4A of the same cut is a by-product, not the picture), then the topmost node. In/Out excerpts
 * (exportOf.range, issue #35) never stand in for it.
 */
export function latestTimelineExport(nodeId: string, nodes: readonly NodeView[]): NodeView | undefined {
  const rank = (node: NodeView) => [node.exportOf!.timelineRevision, node.kind === 'video' ? 1 : 0, node.z] as const
  return nodes.filter(node => node.exportOf?.timelineNodeId === nodeId && !node.exportOf.range && (node.kind === 'video' || node.kind === 'audio')
    && node.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset'))
    .reduce<NodeView | undefined>((latest, node) => {
      if (!latest) return node
      const [a, b] = [rank(node), rank(latest)]
      return a[0] !== b[0] ? (a[0] > b[0] ? node : latest) : a[1] !== b[1] ? (a[1] > b[1] ? node : latest) : a[2] >= b[2] ? node : latest
    }, undefined)
}

export function timelineOutOfDate(revision: number, exported: NodeView | undefined): boolean {
  return exported?.exportOf !== undefined && exported.exportOf !== null && exported.exportOf.timelineRevision < revision
}

export function canCreateTimeline(nodes: readonly NodeView[]): boolean {
  return nodes.length > 0 && nodes.length <= 200 && nodes.every(node => ['video', 'image', 'audio'].includes(node.kind)
    && node.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset'))
}

/** Anchor each row to its first center so a staggered column cannot chain into one row. */
export function timelineReadingOrder<T extends Pick<NodeView, 'nodeId' | 'x' | 'y' | 'h'>>(nodes: readonly T[]): T[] {
  if (!nodes.length) return []
  const heights = nodes.map(node => node.h).sort((a, b) => a - b)
  const middle = Math.floor(heights.length / 2)
  const tolerance = (heights.length % 2 ? heights[middle]! : (heights[middle - 1]! + heights[middle]!) / 2) / 2
  const sorted = [...nodes].sort((a, b) => a.y + a.h / 2 - b.y - b.h / 2 || a.x - b.x || a.nodeId.localeCompare(b.nodeId))
  const rows: { center: number; nodes: T[] }[] = []
  for (const node of sorted) {
    const center = node.y + node.h / 2
    const row = rows.at(-1)
    if (row && center - row.center <= tolerance) row.nodes.push(node)
    else rows.push({ center, nodes: [node] })
  }
  return rows.flatMap(row => row.nodes.sort((a, b) => a.x - b.x || a.y - b.y || a.nodeId.localeCompare(b.nodeId)))
}

export function miniTimelineTracks(doc: TimelineDoc) {
  const duration = timelineDurationMs(doc)
  let audio = 0
  const colors = ['teal', 'amber', 'violet', 'blue'] as const
  return doc.tracks.map(track => ({
    id: track.id,
    kind: track.kind,
    // Overlays share one color; audio colors follow the audio track's position
    color: track.kind === 'video' ? 'var(--vis-text-faint)' : track.kind === 'overlay' ? 'var(--vis-frame-orange)' : `var(--vis-frame-${colors[audio++ % colors.length]})`,
    opacity: track.muted && track.kind === 'audio' || track.hidden ? 0.4 : 1,
    clips: track.clips.map(clip => ({
      id: clip.id,
      nodeId: clip.source.nodeId,
      startMs: clip.startMs,
      endMs: clip.startMs + clipDurationMs(clip),
      left: duration ? clip.startMs / duration * 100 : 0,
      width: duration ? clipDurationMs(clip) / duration * 100 : 0,
    })),
  }))
}

export type TimelineCardModel = { durationMs: number; clipCount: number; tracks: ReturnType<typeof miniTimelineTracks> }
const cardModels = new WeakMap<TimelineDoc, TimelineCardModel>()
/**
 * What a timeline card draws from its document, computed once per document. Documents are immutable snapshots (an
 * edit or a new revision is a new object), so the result is shared by every render and by a card culling remounts.
 */
export function timelineCardModel(doc: TimelineDoc): TimelineCardModel {
  let model = cardModels.get(doc)
  if (!model) cardModels.set(doc, model = { durationMs: timelineDurationMs(doc), clipCount: timelineClipCount(doc), tracks: miniTimelineTracks(doc) })
  return model
}

const nodeIndexes = new WeakMap<readonly NodeView[], ReadonlyMap<string, NodeView>>()
/** Nodes by id for one canvas snapshot, shared by every card that reads the same array. */
export function nodeIndex(nodes: readonly NodeView[]): ReadonlyMap<string, NodeView> {
  let index = nodeIndexes.get(nodes)
  if (!index) nodeIndexes.set(nodes, index = new Map(nodes.map(node => [node.nodeId, node])))
  return index
}

export function timelineExportRequest(nodeId: string, slot: Pick<SlotView, 'slotId' | 'revision'>) {
  return { operation: 'timeline.export' as const, nodeId, slotId: slot.slotId, expectedRevision: slot.revision, params: {} }
}
