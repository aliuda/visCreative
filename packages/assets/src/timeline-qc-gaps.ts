import {
  clipEndMs,
  textClipEndMs,
  type QcGap,
  type TimelineDoc,
  type TimelineExportRange,
} from '@vis/protocol'

type ScanTimelineGapsOpts = {
  range?: TimelineExportRange
  audioOnly: boolean
  maxMs: number
}

function collectTrackGaps(
  gaps: QcGap[],
  trackId: string,
  trackKind: QcGap['trackKind'],
  spans: readonly { id: string; startMs: number; endMs: number }[],
  maxMs: number,
  range?: TimelineExportRange,
): void {
  const offsetMs = range?.startMs ?? 0
  for (let i = 1; i < spans.length; i += 1) {
    const previous = spans[i - 1]!
    const next = spans[i]!
    const startMs = previous.endMs
    const endMs = next.startMs
    const gapMs = endMs - startMs
    if (gapMs <= 0 || gapMs > maxMs) continue
    // A gap belongs to a range export only when both neighbouring clips fall inside the window.
    if (range && (startMs <= range.startMs || endMs >= range.endMs)) continue
    gaps.push({
      startMs: startMs - offsetMs,
      endMs: endMs - offsetMs,
      trackId,
      trackKind,
      previousClipId: previous.id,
      nextClipId: next.id,
    })
  }
}

/**
 * Finds short gaps between consecutive clips on active secondary lanes
 * (visible overlays, unmuted audio, visible text), mapped onto the exported file's clock.
 */
export function scanTimelineGaps(doc: TimelineDoc, opts: ScanTimelineGapsOpts): QcGap[] {
  if (opts.maxMs <= 0) return []
  const gaps: QcGap[] = []

  for (const track of doc.tracks) {
    if (track.kind === 'overlay') {
      if (opts.audioOnly || track.hidden) continue
      collectTrackGaps(
        gaps,
        track.id,
        'overlay',
        track.clips.map(clip => ({ id: clip.id, startMs: clip.startMs, endMs: clipEndMs(clip) })),
        opts.maxMs,
        opts.range,
      )
    } else if (track.kind === 'audio') {
      if (track.muted) continue
      collectTrackGaps(
        gaps,
        track.id,
        'audio',
        track.clips.map(clip => ({ id: clip.id, startMs: clip.startMs, endMs: clipEndMs(clip) })),
        opts.maxMs,
        opts.range,
      )
    }
  }

  if (!opts.audioOnly) {
    for (const track of doc.textTracks ?? []) {
      if (track.hidden) continue
      collectTrackGaps(
        gaps,
        track.id,
        'text',
        track.clips.map(clip => ({ id: clip.id, startMs: clip.startMs, endMs: textClipEndMs(clip) })),
        opts.maxMs,
        opts.range,
      )
    }
  }

  gaps.sort((a, b) => a.startMs - b.startMs || (a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0))
  return gaps
}
