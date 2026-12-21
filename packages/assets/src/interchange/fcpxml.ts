import type { Rational } from '../frame-grid'
import { REPORT_SEVERITY, type InterchangeIR, type InterchangeMedia, type IrClip, type IrItem, type IrTitle, type IrTrack, type ReportItem } from './ir'
import { el, serializeXml, type XmlAttrs, type XmlElement } from './xml'

// RFC 0058 1.4B: FCPXML 1.11 from the same IR as OTIO, so every cut sits on the frame the reference render cuts on.
// Version 1.11 (Final Cut Pro 10.6.6) is read by every later release. All times are exact rationals: spine items lie on
// the sequence grid, asset-clip starts on their asset's grid, and anchored items keep exact offsets in their parent's
// local time (its unmapped source time under a timeMap). Pure and byte-for-byte deterministic.

export type FcpxmlReferences = {
  /** media-rep@src: the absolute file URL of the copied file at its final bundle location */
  url(assetVersionId: string): string
  /** Asset name when the source has no display name */
  fileName(assetVersionId: string): string
}

const CROSS_DISSOLVE = { name: 'Cross Dissolve', uid: 'FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265' }
const AUDIO_CROSSFADE = { name: 'Audio Crossfade', uid: 'FFAudioTransition' }
const BASIC_TITLE = { name: 'Basic Title', uid: '.../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti' }

/** An exact non-negative rational number of seconds */
type Q = { n: bigint; d: bigint }
const gcd = (a: bigint, b: bigint): bigint => b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b)
function q(n: bigint, d: bigint = 1n): Q {
  const g = gcd(n, d) || 1n
  return { n: n / g, d: d / g }
}
const add = (a: Q, b: Q) => q(a.n * b.d + b.n * a.d, a.d * b.d)
const mul = (a: Q, b: Q) => q(a.n * b.n, a.d * b.d)
/** `frames` frames at `rate`, in seconds */
const frames = (count: number, rate: Rational) => q(BigInt(count) * BigInt(rate.den), BigInt(rate.num))
/** The protocol allows speeds in 0.01 steps, so the exact value is centi/100 */
const speedOf = (speed: number) => q(BigInt(Math.round(speed * 100)), 100n)

/**
 * A time string. On `grid` (a whole number k of its frames) it is written as FCP does, `k·den/num` over `num`
 * (`42042/24000s`), or whole seconds when that divides; otherwise as the reduced fraction.
 */
function time(value: Q, grid?: Rational): string {
  if (value.n === 0n) return '0s'
  if (grid) {
    const kn = value.n * BigInt(grid.num)
    const kd = value.d * BigInt(grid.den)
    if (kn % kd === 0n) {
      const numerator = (kn / kd) * BigInt(grid.den)
      const denominator = BigInt(grid.num)
      return numerator % denominator === 0n ? `${numerator / denominator}s` : `${numerator}/${denominator}s`
    }
  }
  return value.d === 1n ? `${value.n}s` : `${value.n}/${value.d}s`
}

/** Main-track transitions whose outgoing or incoming clip has sound; they carry an explicit Audio Crossfade (P0-01) */
function transitionsWithSound(ir: InterchangeIR): Set<IrItem> {
  const media = new Map(ir.media.map(m => [m.assetVersionId, m]))
  const items = ir.tracks.find(track => track.role === 'main')?.items ?? []
  const sounding = (item: IrItem | undefined) => item?.kind === 'clip' && !!media.get(item.assetVersionId)?.hasAudio
  return new Set(items.filter((item, index) => item.kind === 'transition' && (sounding(items[index - 1]) || sounding(items[index + 1]))))
}

/**
 * The report items for an FCPXML bundle. Embedded sound plays inside its asset-clip, so link_absent does not apply;
 * each transition with sound gets audio_crossfade_curve (FCP's default curve is not the render's linear fade); FCP
 * markers have no color, so any color the document set is reported.
 */
export function fcpxmlReport(ir: InterchangeIR): ReportItem[] {
  const items = ir.items.filter(item => item.code !== 'link_absent' && item.code !== 'marker_color')
  for (const transition of transitionsWithSound(ir)) {
    if (transition.kind === 'transition') items.push({ severity: REPORT_SEVERITY.audio_crossfade_curve, code: 'audio_crossfade_curve', detail: { cut: transition.cut } })
  }
  ir.markers.forEach((marker, markerIndex) => {
    if (marker.docColor) items.push({ severity: REPORT_SEVERITY.marker_color, code: 'marker_color', detail: { markerIndex, color: marker.docColor } })
  })
  return items
}

type SpineEntry = {
  node: XmlElement
  start: number
  end: number
  /** Time inside this item at record frame r, in the item's local (for a timeMap, unmapped source) time */
  local(r: number): Q
  /** The grid local times are written on */
  grid: Rational
  timeMap?: XmlElement
  anchored: XmlElement[]
  markers: XmlElement[]
}

export function writeFcpxml(ir: InterchangeIR, refs: FcpxmlReferences): string {
  const seq: Rational = { num: ir.rate.num, den: ir.rate.den }
  const media = new Map(ir.media.map(m => [m.assetVersionId, m]))
  let nextId = 0
  const newId = () => `r${++nextId}`

  // Resources: the sequence format, one format per distinct media rate and size, assets, then effects as first used
  const formats: XmlElement[] = []
  const formatIds = new Map<string, string>()
  const sequenceFormat = newId()
  formats.push(el('format', [['id', sequenceFormat], ['frameDuration', time(frames(1, seq), seq)], ['width', ir.width], ['height', ir.height]]))
  const formatOf = (m: InterchangeMedia): string | undefined => {
    if (m.kind === 'audio' || !m.hasVideo) return undefined
    const width = m.width ?? ir.width
    const height = m.height ?? ir.height
    const key = m.kind === 'image' || !m.rate ? `still:${width}x${height}` : `${m.rate.num}/${m.rate.den}:${width}x${height}`
    const known = formatIds.get(key)
    if (known) return known
    const id = newId()
    formatIds.set(key, id)
    formats.push(el('format', m.kind === 'image' || !m.rate
      ? [['id', id], ['name', 'FFVideoFormatRateUndefined'], ['width', width], ['height', height]]
      : [['id', id], ['frameDuration', time(frames(1, m.rate), m.rate)], ['width', width], ['height', height]]))
    return id
  }
  const assetStart = (m: InterchangeMedia): Q => m.kind === 'video' && m.rate ? frames(m.timecode.frames, m.rate) : q(0n)
  const assets: XmlElement[] = []
  const assetIds = new Map<string, string>()
  for (const m of ir.media) {
    const format = formatOf(m)
    const id = newId()
    assetIds.set(m.assetVersionId, id)
    const sampleRate = m.audioRate ?? 48000
    const duration = m.kind === 'image' ? '0s'
      : m.kind === 'video' && m.rate ? time(frames(m.frames ?? Math.floor(m.durationMs * m.rate.num / m.rate.den / 1000), m.rate), m.rate)
        : time(q(BigInt(Math.round(m.durationMs * sampleRate / 1000)), BigInt(sampleRate)))
    const sound: XmlAttrs = m.hasAudio ? [['audioSources', 1], ['audioChannels', m.audioChannels ?? 2], ['audioRate', sampleRate]] : []
    assets.push(el('asset', [
      ['id', id], ['name', m.displayName || refs.fileName(m.assetVersionId)],
      ['start', m.kind === 'video' && m.rate ? time(assetStart(m), m.rate) : '0s'], ['duration', duration], ['format', format],
      ['hasVideo', m.hasVideo ? 1 : 0], ...(m.hasVideo ? [['videoSources', 1] as const] : []), ['hasAudio', m.hasAudio ? 1 : 0], ...sound,
    ], [el('media-rep', [['kind', 'original-media'], ['src', refs.url(m.assetVersionId)]])]))
  }
  const effectIds = new Map<string, string>()
  const effects: XmlElement[] = []
  const effect = (spec: { name: string; uid: string }) => {
    const known = effectIds.get(spec.uid)
    if (known) return known
    const id = newId()
    effectIds.set(spec.uid, id)
    effects.push(el('effect', [['id', id], ['name', spec.name], ['uid', spec.uid]]))
    return id
  }

  const clipName = (item: IrClip) => item.name || refs.fileName(item.assetVersionId)
  const enabled = (on: boolean): XmlAttrs => on ? [] : [['enabled', 0]]
  const tcFormat = (m: InterchangeMedia): XmlAttrs => m.kind === 'video' && (m.timecode.frames > 0 || m.timecode.dropFrame) ? [['tcFormat', m.timecode.dropFrame ? 'DF' : 'NDF']] : []
  const span = (start: number, end: number): XmlAttrs => [['offset', time(frames(start, seq), seq)], ['duration', time(frames(end - start, seq), seq)]]
  const linear = (value0: Q, length: number, speed: number, grid: Rational) => el('timeMap', [], [
    el('timept', [['time', '0s'], ['value', time(value0, grid)], ['interp', 'linear']]),
    el('timept', [['time', time(frames(length, seq), seq)], ['value', time(add(value0, mul(frames(length, seq), speedOf(speed))), grid)], ['interp', 'linear']]),
  ])

  // The primary storyline: the main track, or one gap covering the program when there is none (audio only)
  const mainItems: IrItem[] = ir.tracks.find(track => track.role === 'main')?.items ?? [{ kind: 'gap', record: { start: 0, end: ir.durationFrames } }]
  const sounding = transitionsWithSound(ir)
  const spine: SpineEntry[] = []
  const spineNodes: XmlElement[] = []
  for (const item of mainItems) {
    if (item.kind === 'transition') {
      const filters = [el('filter-video', [['ref', effect(CROSS_DISSOLVE)], ['name', CROSS_DISSOLVE.name]])]
      if (sounding.has(item)) filters.push(el('filter-audio', [['ref', effect(AUDIO_CROSSFADE)], ['name', AUDIO_CROSSFADE.name]]))
      spineNodes.push(el('transition', [['name', CROSS_DISSOLVE.name], ...span(item.cut - item.inOffset, item.cut + item.outOffset)], filters))
      continue
    }
    if (item.kind === 'title') continue
    const { start, end } = item.record
    let entry: SpineEntry
    if (item.kind === 'gap') {
      entry = { node: el('gap', [['name', 'Gap'], ...span(start, end)]), start, end, local: r => frames(r - start, seq), grid: seq, anchored: [], markers: [] }
    } else {
      const m = media.get(item.assetVersionId)!
      if (m.kind === 'image') {
        entry = { node: el('video', [['ref', assetIds.get(m.assetVersionId)!], ['name', clipName(item)], ...span(start, end)]), start, end, local: r => frames(r - start, seq), grid: seq, anchored: [], markers: [] }
      } else if (item.speed !== 1 && item.origin && m.rate) {
        // Local time 0 is the clip's document start, so the handle before the cut lies at local time ≥ 0
        const origin = item.origin
        const value0 = frames(origin.source, m.rate)
        const length = item.handles.before + (end - start) + item.handles.after
        const node = el('asset-clip', [['ref', assetIds.get(m.assetVersionId)!], ['name', clipName(item)], ['offset', time(frames(start, seq), seq)],
          ['start', time(frames(item.handles.before, seq), seq)], ['duration', time(frames(end - start, seq), seq)], ...tcFormat(m)])
        entry = { node, start, end, local: r => add(value0, mul(frames(r - origin.frame, seq), speedOf(item.speed))), grid: m.rate, timeMap: linear(value0, length, item.speed, m.rate), anchored: [], markers: [] }
      } else {
        const grid = m.rate ?? seq
        const value0 = frames(item.sourceStart, item.sourceRate)
        const node = el('asset-clip', [['ref', assetIds.get(m.assetVersionId)!], ['name', clipName(item)], ['offset', time(frames(start, seq), seq)],
          ['start', time(value0, grid)], ['duration', time(frames(end - start, seq), seq)], ...tcFormat(m)])
        entry = { node, start, end, local: r => add(value0, frames(r - start, seq)), grid, anchored: [], markers: [] }
      }
    }
    spine.push(entry)
    spineNodes.push(entry.node)
  }
  const parentAt = (r: number) => spine.find(entry => r >= entry.start && r < entry.end) ?? spine.at(-1)!
  const anchor = (r: number, build: (offset: string) => XmlElement) => {
    const parent = parentAt(r)
    parent.anchored.push(build(time(parent.local(r), parent.grid)))
  }

  // Connected items: overlays on lanes 1.., titles above them, explicit sound on lanes −1.. (embedded sound plays inside
  // its own asset-clip, so the embedded-audio tracks of the IR need no items here)
  const overlays = ir.tracks.filter(track => track.role === 'overlay')
  const texts = ir.tracks.filter(track => track.role === 'text')
  const sounds = ir.tracks.filter(track => track.role === 'audio')
  const connected = (track: IrTrack, lane: number, audioLane: boolean) => {
    for (const item of track.items) {
      if (item.kind !== 'clip') continue
      const m = media.get(item.assetVersionId)!
      const { start, end } = item.record
      anchor(start, offset => {
        const common: XmlAttrs = [['ref', assetIds.get(m.assetVersionId)!], ['lane', lane], ['offset', offset], ['name', clipName(item)]]
        if (m.kind === 'image') return el('video', [...common, ['duration', time(frames(end - start, seq), seq)], ...enabled(item.enabled)])
        const grid = audioLane ? seq : item.sourceRate
        const value0 = audioLane ? add(assetStart(m), frames(item.sourceStart, seq)) : frames(item.sourceStart, item.sourceRate)
        const attrs: XmlAttrs = [...common, ['start', item.speed === 1 ? time(value0, grid) : '0s'], ['duration', time(frames(end - start, seq), seq)],
          ...(audioLane && m.hasVideo ? [['srcEnable', 'audio'] as const] : []), ...tcFormat(m), ...enabled(item.enabled)]
        return el('asset-clip', attrs, item.speed === 1 ? [] : [linear(value0, end - start, item.speed, grid)])
      })
    }
  }
  overlays.forEach((track, index) => connected(track, index + 1, false))
  let styles = 0
  texts.forEach((track, index) => {
    for (const item of track.items) {
      if (item.kind !== 'title') continue
      const title = item as IrTitle
      const styleId = `ts${++styles}`
      anchor(title.record.start, offset => el('title', [
        ['ref', effect(BASIC_TITLE)], ['lane', overlays.length + 1 + index], ['offset', offset], ['name', [...title.text.replace(/\s+/g, ' ')].slice(0, 60).join('')],
        ['duration', time(frames(title.record.end - title.record.start, seq), seq)], ...enabled(title.enabled),
      ], [
        el('text', [], [el('text-style', [['ref', styleId]], [title.text])]),
        // Plain white centered text; the document's styling is reported as text_style
        el('text-style-def', [['id', styleId]], [el('text-style', [['font', 'Helvetica'], ['fontSize', 63], ['fontColor', '1 1 1 1'], ['alignment', 'center']])]),
      ]))
    }
  })
  sounds.forEach((track, index) => connected(track, -(index + 1), true))

  // Markers, one frame long, on the spine item holding their frame (always < durationFrames)
  for (const marker of ir.markers) {
    const parent = parentAt(marker.frame)
    parent.markers.push(el('marker', [['start', time(parent.local(marker.frame), parent.grid)], ['duration', time(frames(1, seq), seq)], ['value', marker.label || (marker.kind === 'beat' ? 'Beat' : 'Marker')]]))
  }
  // Content order inside an item: timing (timeMap), anchored items, markers
  for (const entry of spine) entry.node.children.push(...(entry.timeMap ? [entry.timeMap] : []), ...entry.anchored, ...entry.markers)

  const sequence = el('sequence', [['format', sequenceFormat], ['duration', time(frames(ir.durationFrames, seq), seq)], ['tcStart', '0s'],
    ['tcFormat', ir.rate.dropFrame ? 'DF' : 'NDF'], ['audioLayout', 'stereo'], ['audioRate', '48k']], [el('spine', [], spineNodes)])
  const root = el('fcpxml', [['version', '1.11']], [
    el('resources', [], [...formats, ...assets, ...effects]),
    el('library', [], [el('event', [['name', 'visCreative']], [el('project', [['name', ir.name]], [sequence])])]),
  ])
  return serializeXml(root, '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>')
}
