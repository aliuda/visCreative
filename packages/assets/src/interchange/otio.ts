import type { Rational } from '../frame-grid'
import type { InterchangeIR, InterchangeMedia, IrClip, IrItem, IrTitle, IrTrack } from './ir'

// RFC 0058 1.4: OpenTimelineIO JSON from the IR. Schema versions are locked (Clip.1, not Clip.2): every reader from
// OTIO 0.15 on upgrades Clip.1 on load, and older readers cannot parse Clip.2. Key order is fixed and every value is
// an integer frame, so the output is byte-for-byte deterministic.

export type OtioReferences = {
  /** target_url of a media file: relative `media/…` with Copy media, otherwise an absolute file URL */
  url(assetVersionId: string): string
  /** The file name shown as the reference's name */
  fileName(assetVersionId: string): string
}

export type OtioMeta = { timelineNodeId: string; revision: number }

const rationalTime = (value: number, rate: number) => ({ OTIO_SCHEMA: 'RationalTime.1', rate, value })
const timeRange = (start: number, duration: number, rate: number, durationRate = rate) =>
  ({ OTIO_SCHEMA: 'TimeRange.1', duration: rationalTime(duration, durationRate), start_time: rationalTime(start, rate) })
const rateOf = (rate: Rational) => rate.num / rate.den

export function writeOtio(ir: InterchangeIR, refs: OtioReferences, meta: OtioMeta): string {
  const fps = ir.fps
  const media = new Map(ir.media.map(m => [m.assetVersionId, m]))

  const reference = (m: InterchangeMedia) => ({
    OTIO_SCHEMA: 'ExternalReference.1',
    name: refs.fileName(m.assetVersionId),
    available_range: m.kind === 'image' ? null
      : m.kind === 'video' && m.rate && m.frames !== undefined ? timeRange(m.timecode.frames, m.frames, rateOf(m.rate))
        : timeRange(0, Math.floor(m.durationMs * fps / 1000), fps),
    metadata: {},
    target_url: refs.url(m.assetVersionId),
  })

  const clip = (item: IrClip) => {
    const m = media.get(item.assetVersionId)!
    return {
      OTIO_SCHEMA: 'Clip.1',
      name: item.name,
      source_range: timeRange(item.sourceStart, item.record.end - item.record.start, rateOf(item.sourceRate), fps),
      effects: item.speed === 1 ? [] : [{ OTIO_SCHEMA: 'LinearTimeWarp.1', name: '', effect_name: 'LinearTimeWarp', time_scalar: item.speed, metadata: {} }],
      markers: [],
      enabled: item.enabled,
      media_reference: reference(m),
      metadata: { visCreative: { clipId: item.clipId, assetVersionId: item.assetVersionId } },
    }
  }

  const title = (item: IrTitle) => ({
    OTIO_SCHEMA: 'Clip.1',
    name: [...item.text.replace(/\s+/g, ' ')].slice(0, 60).join(''),
    source_range: timeRange(0, item.record.end - item.record.start, fps),
    effects: [],
    markers: [],
    enabled: item.enabled,
    media_reference: { OTIO_SCHEMA: 'GeneratorReference.1', name: '', available_range: null, generator_kind: 'visCreative.Text', metadata: {}, parameters: { preset: item.preset, text: item.text } },
    metadata: { visCreative: { textClipId: item.textClipId } },
  })

  const child = (item: IrItem) => {
    if (item.kind === 'clip') return clip(item)
    if (item.kind === 'title') return title(item)
    if (item.kind === 'gap') return { OTIO_SCHEMA: 'Gap.1', name: '', source_range: timeRange(0, item.record.end - item.record.start, fps), effects: [], markers: [], enabled: true, metadata: {} }
    return {
      OTIO_SCHEMA: 'Transition.1', name: item.docKind === 'crossfade' ? 'Cross Dissolve' : 'Dissolve', transition_type: 'SMPTE_Dissolve',
      in_offset: rationalTime(item.inOffset, fps), out_offset: rationalTime(item.outOffset, fps),
      metadata: { visCreative: { kind: item.docKind } },
    }
  }

  const track = (t: IrTrack) => ({
    OTIO_SCHEMA: 'Track.1', name: t.name, kind: t.kind === 'video' ? 'Video' : 'Audio', enabled: t.enabled, source_range: null,
    effects: [], markers: [], metadata: { visCreative: { trackId: t.docTrackId, role: t.role } },
    children: t.items.map(child),
  })

  const document = {
    OTIO_SCHEMA: 'Timeline.1',
    name: ir.name,
    global_start_time: rationalTime(0, fps),
    metadata: { visCreative: { formatVersion: 1, timelineNodeId: meta.timelineNodeId, revision: meta.revision, rate: { num: ir.rate.num, den: ir.rate.den } } },
    tracks: {
      OTIO_SCHEMA: 'Stack.1', name: 'tracks', source_range: null, effects: [], metadata: {},
      markers: ir.markers.map(marker => ({
        OTIO_SCHEMA: 'Marker.1', name: marker.label, color: marker.color,
        marked_range: timeRange(marker.frame, 0, fps), metadata: { visCreative: { kind: marker.kind } },
      })),
      children: ir.tracks.map(track),
    },
  }
  return `${JSON.stringify(document, null, 2)}\n`
}
