import { clipDurationMs, colorCorrection, isAnimated, isAudioTrack, isMainVideoTrack, isOverlayTrack, textClipEndMs, timelineDurationMs, serializeSubtitles, type TimelineDoc, type TimelineTransition } from '@vis/protocol'
import { frameAt, frameSpan, overlayFirstFrame, parseRate, programFrames, resolveOutputGrid, type Rational } from '../frame-grid'
import type { ProbedStreams } from '../timeline-render'
import { formatTimecode, parseTimecode } from './timecode'
import { mediaExtension } from './names'

// RFC 0058 1.4: the pure intermediate representation both interchange writers read. It replays the reference
// render's frame arithmetic (timeline-render.ts) lane by lane, so every cut lands on the frame the render cuts on.
// Deterministic: no clock, randomness or I/O.

export type SequenceRate = Rational & { dropFrame: boolean; origin: 'output' | 'auto' | 'fallback' | 'image' }

/** What the export knows about one pinned asset version before mapping */
export type InterchangeSource = {
  assetVersionId: string
  displayName: string
  kind: 'video' | 'image' | 'audio'
  mime: string
  /** Registered duration; the probe's duration wins where both exist, as in the render */
  durationMs?: number | undefined
  probe: ProbedStreams
}

export type InterchangeMedia = {
  assetVersionId: string
  displayName: string
  kind: 'video' | 'image' | 'audio'
  /** video: the exact rational of the probe rate */
  rate?: Rational
  /** video: available length in media frames */
  frames?: number
  frameCountSource?: 'stream' | 'estimated'
  durationMs: number
  /** Start timecode in media frames (counted at the timecode base) */
  timecode: { frames: number; dropFrame: boolean }
  hasVideo: boolean
  hasAudio: boolean
  ext: string
  /** Picture size of video and image media, from the probe */
  width?: number
  height?: number
  /** Sound layout of media with audio, from the probe */
  audioChannels?: number
  audioRate?: number
}

export type FrameRange = { start: number; end: number }

export type IrClip = {
  kind: 'clip'
  clipId: string
  assetVersionId: string
  name: string
  record: FrameRange
  /** First source frame shown at record.start, timecode included; media rate for video, sequence rate otherwise */
  sourceStart: number
  sourceRate: Rational
  speed: number
  enabled: boolean
  handles: { before: number; after: number }
  /**
   * Main-track video only: the clip's document start `a` (record frame) and the exact media frame shown there, timecode
   * included. A retimed clip's FCPXML timeMap is anchored here (local time 0 is `a`, not the cut).
   */
  origin?: { frame: number; source: number }
}
export type IrGap = { kind: 'gap'; record: FrameRange }
export type IrTransition = {
  kind: 'transition'
  docKind: TimelineTransition['kind']
  /** Absolute sequence frame of the edit point */
  cut: number
  /** Frames before the cut (outgoing handle) and after it (incoming); their sum is the render's xfade length */
  inOffset: number
  outOffset: number
}
export type IrTitle = { kind: 'title'; textClipId: string; text: string; preset: string; enabled: boolean; record: FrameRange }
export type IrItem = IrClip | IrGap | IrTransition | IrTitle

export type IrTrack = {
  id: string
  name: string
  kind: 'video' | 'audio'
  role: 'main' | 'overlay' | 'text' | 'embedded-audio' | 'audio'
  docTrackId: string
  enabled: boolean
  /** Contiguous from frame 0; transitions take no time */
  items: IrItem[]
}

export type ReportSeverity = 'lost' | 'approximated' | 'warning' | 'info'
export type ReportCode =
  | 'color' | 'crop' | 'crop_keys' | 'transform' | 'overlay_placement' | 'overlay_placement_keys' | 'opacity'
  | 'ducking' | 'loudness_target' | 'clip_volume' | 'track_volume' | 'audio_fade' | 'text_style' | 'text_position'
  | 'transition_kind' | 'tail_hold' | 'frame_clamp' | 'marker_endpoint' | 'marker_color' | 'link_absent' | 'title_placeholder'
  | 'source_short' | 'handle_tail_clone' | 'frame_count_estimated' | 'timecode_negative' | 'timecode_malformed'
  | 'timecode_drop_frame_mismatch' | 'rate_nonstandard' | 'rate_unsupported_target' | 'mixed_rate' | 'library_reference'
  | 'extension_guessed' | 'drift_exceeds_half_frame'
  | 'timecode_missing' | 'timecode_conflict' | 'audio_retime_pitch' | 'muted_or_hidden' | 'audio_crossfade_curve'

export const REPORT_SEVERITY: Record<ReportCode, ReportSeverity> = {
  color: 'lost', crop: 'lost', crop_keys: 'lost', transform: 'lost', overlay_placement: 'lost', overlay_placement_keys: 'lost', opacity: 'lost',
  ducking: 'lost', loudness_target: 'lost', clip_volume: 'lost', track_volume: 'lost', audio_fade: 'lost', text_style: 'lost', text_position: 'lost',
  transition_kind: 'approximated', tail_hold: 'approximated', frame_clamp: 'approximated', marker_endpoint: 'approximated', marker_color: 'approximated',
  link_absent: 'approximated', title_placeholder: 'approximated', audio_crossfade_curve: 'approximated',
  source_short: 'warning', handle_tail_clone: 'warning', frame_count_estimated: 'warning', timecode_negative: 'warning', timecode_malformed: 'warning',
  timecode_drop_frame_mismatch: 'warning', rate_nonstandard: 'warning', rate_unsupported_target: 'warning', mixed_rate: 'warning',
  library_reference: 'warning', extension_guessed: 'warning', drift_exceeds_half_frame: 'warning',
  timecode_missing: 'info', timecode_conflict: 'info', audio_retime_pitch: 'info', muted_or_hidden: 'info',
}

export type ReportItem = {
  severity: ReportSeverity
  code: ReportCode
  trackId?: string
  clipId?: string
  textClipId?: string
  detail?: Record<string, string | number>
}

export type ClipDrift = {
  clipId: string
  trackId: string
  lane: IrTrack['role']
  record: FrameRange
  /** Frame time of the record start minus the document's start, and the same at the end */
  startMs: number
  endMs: number
  /** round(m) − m at the written source start, in source frames */
  sourceFrames: number
  speed: number
}

export type InterchangeCut = { index: number; frame: number; timecode: string; kind: 'cut' | 'transition' }

export type InterchangeIR = {
  name: string
  rate: SequenceRate
  /** The double the render uses: num/den */
  fps: number
  width: number
  height: number
  /** The reference render's frame count */
  durationFrames: number
  durationMs: number
  /** Video bottom-up (main, overlays in render order, text), then audio */
  tracks: IrTrack[]
  /** docColor is the document's own color when it set one */
  markers: { frame: number; label: string; kind: 'cue' | 'beat'; color: string; docColor?: string }[]
  /** One per distinct assetVersionId, in first-use order */
  media: InterchangeMedia[]
  subtitles: { docTrackId: string; name: string; srt: string }[]
  cuts: InterchangeCut[]
  items: ReportItem[]
  clips: ClipDrift[]
}

/** OTIO MarkerColor values with their nominal sRGB, for nearest-color mapping */
export const MARKER_COLORS: Record<string, [number, number, number]> = {
  RED: [255, 0, 0], PINK: [255, 192, 203], ORANGE: [255, 165, 0], YELLOW: [255, 255, 0], GREEN: [0, 255, 0], CYAN: [0, 255, 255],
  BLUE: [0, 0, 255], PURPLE: [128, 0, 128], MAGENTA: [255, 0, 255], BLACK: [0, 0, 0], WHITE: [255, 255, 255],
}

/** Rates every NLE we target lists: integer rates and their NTSC variants */
const NTSC = (n: number): Rational => ({ num: n * 1000, den: 1001 })
const RESOLVE_RATES: Rational[] = [16, 18, 24, 25, 30, 48, 50, 60, 72, 96, 100, 120].map(num => ({ num, den: 1 }))
  .concat([24, 30, 48, 60, 120].map(NTSC))
const sameRate = (a: Rational, b: Rational) => a.num * b.den === b.num * a.den

export function markerColor(hex: string | undefined, kind: 'cue' | 'beat'): { color: string; exact: boolean } {
  if (!hex) return { color: kind === 'beat' ? 'GREEN' : 'RED', exact: true }
  const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))
  let best = 'RED', distance = Infinity
  for (const [name, value] of Object.entries(MARKER_COLORS)) {
    const d = value.reduce((sum, channel, i) => sum + (channel - rgb[i]!) ** 2, 0)
    if (d < distance) { best = name; distance = d }
  }
  return { color: best, exact: distance === 0 }
}

type Clip = TimelineDoc['tracks'][number]['clips'][number]

/** Integer microseconds of output frame k, as settb=AVTB stamps it */
const framePts = (k: number, rate: Rational) => Math.round(k * 1e6 * rate.den / rate.num)
/** First output frame whose timestamp is at or after `ms` (the render's half-open visibility interval) */
function firstFrameAtOrAfter(ms: number, rate: Rational, fps: number) {
  let k = Math.max(0, Math.floor(ms * fps / 1000) - 1)
  while (framePts(k, rate) < ms * 1000) k++
  return k
}
/** ASS rounds text times to centiseconds; a frame shows the text when its time is inside the interval */
const textFrame = (ms: number, fps: number) => Math.max(0, Math.ceil(Math.round(ms / 10) * fps / 100 - 1e-6))

export type BuildOptions = {
  name: string
  copyMedia: boolean
}

/**
 * Map a validated, pinned document to the IR. `sources` holds every clip's asset version with its probe (the same
 * probe the reference render uses). Throws only on documents the render would also refuse.
 */
export function buildInterchange(doc: TimelineDoc, sources: ReadonlyMap<string, InterchangeSource>, opts: BuildOptions): InterchangeIR {
  const items: ReportItem[] = []
  const report = (code: ReportCode, fields: Omit<ReportItem, 'severity' | 'code'> = {}) => items.push({ severity: REPORT_SEVERITY[code], code, ...fields })
  const source = (id: string) => {
    const found = sources.get(id)
    if (!found) throw new Error(`Interchange source ${id} is missing`)
    return found
  }
  const gridSources = new Map([...sources].map(([id, s]) => [id, { kind: s.kind, video: s.probe.video }] as const))
  const grid = resolveOutputGrid(doc, gridSources)
  const durationMs = timelineDurationMs(doc)
  // An audio-only timeline has no picture grid; these values only frame the NLE sequence (output fps or 30).
  const rateString = grid.visual ? grid.rate : String(doc.output?.fps ?? 30)
  const rational = parseRate(rateString)
  if (!rational) throw new Error('The output frame rate is not a rational number')
  const fps = rational.num / rational.den
  const width = grid.visual ? grid.width! : doc.output?.width ?? 1920
  const height = grid.visual ? grid.height! : doc.output?.height ?? 1080
  const origin = grid.visual ? grid.origin! : 'fallback'
  const durationFrames = programFrames(durationMs, fps)
  const halfFrameMs = 500 / fps
  const frameMs = (frame: number) => frame * 1000 / fps

  // Media, in first-use order: main, overlays, audio
  const media = new Map<string, InterchangeMedia>()
  const estimatedChecked = new Set<string>()
  let timecodeMissing = 0
  const mediaFor = (id: string): InterchangeMedia => {
    const existing = media.get(id)
    if (existing) return existing
    const s = source(id)
    const probeMs = s.probe.probedDurationMs
    const durations = [s.durationMs, probeMs].filter((v): v is number => v !== undefined && Number.isFinite(v) && v > 0)
    const mediaDurationMs = durations.length ? Math.min(...durations) : 0
    const extension = mediaExtension(s.kind, s.mime, s.probe.majorBrand)
    if (extension.guessed) report('extension_guessed', { detail: { assetVersionId: id, mime: s.mime } })
    const entry: InterchangeMedia = {
      assetVersionId: id, displayName: s.displayName, kind: s.kind, durationMs: mediaDurationMs,
      timecode: { frames: 0, dropFrame: false }, hasVideo: s.kind !== 'audio' && !!s.probe.video, hasAudio: !!s.probe.audio, ext: extension.ext,
      ...(s.kind !== 'audio' && s.probe.video ? { width: s.probe.video.width, height: s.probe.video.height } : {}),
      ...(s.probe.audio ? { audioChannels: s.probe.audio.channels, audioRate: s.probe.audio.sampleRate } : {}),
    }
    if (s.kind === 'video' && s.probe.video) {
      const rate = parseRate(s.probe.video.frameRate)
      if (!rate) throw new Error(`Source ${id} has no rational frame rate`)
      entry.rate = rate
      const exact = s.probe.frameCountExact && s.probe.video.frames !== undefined
      entry.frames = exact ? s.probe.video.frames! : Math.floor(mediaDurationMs * rate.num / rate.den / 1000)
      entry.frameCountSource = exact ? 'stream' : 'estimated'
      if (!sameRate(rate, rational)) report('mixed_rate', { detail: { assetVersionId: id, rate: `${rate.num}/${rate.den}` } })
      const tags = s.probe.timecodes ?? []
      if (!tags.length) timecodeMissing++
      else {
        const chosen = tags[0]!
        const parsed = parseTimecode(chosen.raw, rate)
        entry.timecode = { frames: parsed.frames, dropFrame: parsed.dropFrame }
        if (parsed.issue) report(parsed.issue, { detail: { assetVersionId: id, raw: chosen.raw } })
        for (const later of tags.slice(1)) {
          if (later.raw.trim() !== chosen.raw.trim()) report('timecode_conflict', { detail: { assetVersionId: id, source: later.from, chosen: chosen.raw, chosenFrom: chosen.from, discarded: later.raw } })
        }
      }
    } else if (s.kind === 'audio') timecodeMissing++
    media.set(id, entry)
    return entry
  }

  /** Media frame of a video source at its first kept frame: what trim=start=inMs keeps after the stream starts at 0 */
  const mediaIn = (clip: Clip, rate: Rational) => Math.ceil(clip.inMs * rate.num / rate.den / 1000 - 1e-6)
  /** Shortfall checks against the media's real length; the render clones the last frame past it (50 ms slack) */
  const checkTail = (clip: Clip, m: InterchangeMedia, trackId: string, neededEnd: number, recordEnd: number) => {
    if (m.frames === undefined) return
    if (m.frameCountSource === 'estimated' && !estimatedChecked.has(m.assetVersionId)) {
      estimatedChecked.add(m.assetVersionId)
      report('frame_count_estimated', { detail: { assetVersionId: m.assetVersionId } })
    }
    if (recordEnd > m.frames) report('source_short', { trackId, clipId: clip.id, detail: { frames: recordEnd - m.frames } })
    else if (neededEnd > m.frames) report('handle_tail_clone', { trackId, clipId: clip.id, detail: { frames: neededEnd - m.frames } })
  }
  const lostFields = (clip: Clip, trackId: string, overlay: boolean) => {
    if (colorCorrection(clip.color)) report('color', { trackId, clipId: clip.id })
    if (clip.crop) report(isAnimated(clip.crop) ? 'crop_keys' : 'crop', { trackId, clipId: clip.id })
    if (clip.transform && ((clip.transform.scale ?? 1) !== 1 || clip.transform.x || clip.transform.y)) report('transform', { trackId, clipId: clip.id })
    if (overlay && clip.overlay) report(Object.values(clip.overlay).some(value => isAnimated(value)) ? 'overlay_placement_keys' : 'overlay_placement', { trackId, clipId: clip.id })
    if ((clip.opacity ?? 1) !== 1) report('opacity', { trackId, clipId: clip.id })
  }
  const soundFields = (clip: Clip, trackId: string, transitionFades: { fadeInMs: number; fadeOutMs: number }) => {
    if (clip.volume !== 1) report('clip_volume', { trackId, clipId: clip.id })
    // Fades a transition implies are carried by the transition itself
    if (clip.fadeInMs > transitionFades.fadeInMs || clip.fadeOutMs > transitionFades.fadeOutMs) report('audio_fade', { trackId, clipId: clip.id })
    if ((clip.speed ?? 1) !== 1) report('audio_retime_pitch', { trackId, clipId: clip.id })
  }

  const tracks: IrTrack[] = []
  const drifts: ClipDrift[] = []
  const cuts: InterchangeCut[] = []
  const counters = { video: 0, audio: 0 }
  const trackName = (kind: 'video' | 'audio', name: string | undefined) => {
    const n = ++counters[kind]
    return name?.trim() || `${kind === 'video' ? 'V' : 'A'}${n}`
  }
  const sourceName = (id: string) => source(id).displayName

  // Main video track: replay the render's fold (concat or absolute xfade offsets)
  const main = doc.tracks.find(track => isMainVideoTrack(track) && track.clips.length)
  type MainEntry = { clip: Clip; a: number; b: number; cut: number; transition?: IrTransition; m: InterchangeMedia; m0?: number; mRate?: Rational }
  const mainEntries: MainEntry[] = []
  if (main) {
    let previousEnd = 0
    main.clips.forEach((clip, index) => {
      const length = clipDurationMs(clip)
      const span = frameSpan(clip.startMs, clip.startMs + length, fps)
      if (frameAt(clip.startMs + length, fps) - frameAt(clip.startMs, fps) < 1) report('frame_clamp', { trackId: main.id, clipId: clip.id })
      const a = index === 0 ? 0 : clip.transitionIn ? frameAt(clip.startMs, fps) : previousEnd
      const b = a + span
      const m = mediaFor(clip.source.assetVersionId)
      const entry: MainEntry = { clip, a, b, cut: a, m, ...(m.rate ? { mRate: m.rate, m0: mediaIn(clip, m.rate) } : {}) }
      if (index > 0 && clip.transitionIn) {
        const t = previousEnd - a
        const inOffset = Math.floor(t / 2)
        entry.cut = a + inOffset
        entry.transition = { kind: 'transition', docKind: clip.transitionIn.kind, cut: entry.cut, inOffset, outOffset: t - inOffset }
        if (clip.transitionIn.kind !== 'crossfade') report('transition_kind', { trackId: main.id, clipId: clip.id, detail: { kind: clip.transitionIn.kind } })
      }
      previousEnd = b
      mainEntries.push(entry)
    })
  }
  // The sequence is drop-frame only when the first main source carries a valid drop-frame timecode at an NTSC rate
  const dropFrame = !!mainEntries[0]?.m.timecode.dropFrame && (sameRate(rational, NTSC(30)) || sameRate(rational, NTSC(60)))
  const mainEnd = Math.min(mainEntries.at(-1)?.b ?? 0, durationFrames)
  const mainRecords = mainEntries.map((entry, index) => ({ start: Math.min(entry.cut, mainEnd), end: Math.min(mainEntries[index + 1]?.cut ?? mainEnd, mainEnd) }))
  /** Source frame of a main video clip at record frame k */
  const mainSourceAt = (entry: MainEntry, k: number) => entry.m0! + (k - entry.a) * (entry.clip.speed ?? 1) * (entry.mRate!.num / entry.mRate!.den) / fps

  const mainItems = (role: 'main' | 'embedded-audio', trackId: string, enabled: boolean): IrItem[] => {
    const out: IrItem[] = []
    mainEntries.forEach((entry, index) => {
      const record = mainRecords[index]!
      const clip = entry.clip
      const audible = role === 'main' || (entry.m.hasAudio && entry.m.kind === 'video')
      // A transition joins two clips; beside a gap (a silent neighbour) its fade has nothing to blend
      if (entry.transition && audible && record.end > record.start && out.at(-1)?.kind === 'clip') out.push(entry.transition)
      // Only very low rates collapse a clip between two cuts; the NLE cannot hold a zero-length clip
      if (record.end <= record.start) { if (role === 'main') report('frame_clamp', { trackId, clipId: clip.id }); return }
      if (!audible) { out.push({ kind: 'gap', record }); return }
      const isVideo = entry.m.kind === 'video' && entry.mRate
      const exact = isVideo ? mainSourceAt(entry, record.start) : 0
      const rounded = Math.round(exact)
      out.push({
        kind: 'clip', clipId: clip.id, assetVersionId: clip.source.assetVersionId, name: sourceName(clip.source.assetVersionId), record,
        sourceStart: isVideo ? entry.m.timecode.frames + rounded : 0, sourceRate: isVideo ? entry.mRate! : rational,
        speed: clip.speed ?? 1, enabled: enabled && (role === 'main' || clip.volume > 0),
        handles: { before: record.start - entry.a, after: entry.b - record.end },
        ...(isVideo ? { origin: { frame: entry.a, source: entry.m.timecode.frames + entry.m0! } } : {}),
      })
      const startMs = frameMs(entry.a) - clip.startMs
      const endMs = frameMs(entry.b) - (clip.startMs + clipDurationMs(clip))
      drifts.push({ clipId: clip.id, trackId, lane: role, record, startMs: round3(startMs), endMs: round3(endMs), sourceFrames: round3(rounded - exact), speed: clip.speed ?? 1 })
      if (role === 'main' && (Math.abs(startMs) > halfFrameMs + 1e-6 || Math.abs(endMs) > halfFrameMs + 1e-6) && !items.some(item => item.code === 'frame_clamp')) {
        report('drift_exceeds_half_frame', { trackId, clipId: clip.id })
      }
    })
    if (mainEnd < durationFrames) out.push({ kind: 'gap', record: { start: mainEnd, end: durationFrames } })
    return out
  }

  if (main) {
    const id = main.id
    tracks.push({ id, name: trackName('video', main.name), kind: 'video', role: 'main', docTrackId: id, enabled: true, items: mainItems('main', id, true) })
    if (mainEnd < durationFrames) report('tail_hold', { trackId: id, detail: { frames: durationFrames - mainEnd } })
    mainEntries.forEach((entry, index) => {
      lostFields(entry.clip, id, false)
      if (entry.mRate) {
        const nextCut = mainRecords[index]!.end
        checkTail(entry.clip, entry.m, id, Math.round(mainSourceAt(entry, entry.b)), Math.round(mainSourceAt(entry, nextCut)))
      }
      if (index > 0) cuts.push({ index, frame: entry.cut, timecode: formatTimecode(entry.cut, rational, dropFrame), kind: entry.transition ? 'transition' : 'cut' })
    })
  } else if (grid.visual) {
    // Text or overlays without main video draw on the render's black base: one gap covering the program
    tracks.push({ id: 'base', name: trackName('video', undefined), kind: 'video', role: 'main', docTrackId: '', enabled: true, items: [{ kind: 'gap', record: { start: 0, end: durationFrames } }] })
  }

  // Overlays, bottom to top in document order; hidden tracks are written disabled
  const overlayRecords = new Map<string, { clip: Clip; record: FrameRange; m: InterchangeMedia }[]>()
  for (const track of doc.tracks.filter(track => isOverlayTrack(track) && track.clips.length)) {
    const placed: { clip: Clip; record: FrameRange; m: InterchangeMedia }[] = []
    const out: IrItem[] = []
    let cursor = 0
    for (const clip of track.clips) {
      const length = clipDurationMs(clip)
      const start = Math.max(cursor, overlayFirstFrame(clip.startMs, fps))
      const end = Math.min(durationFrames, Math.max(start + 1, firstFrameAtOrAfter(clip.startMs + length, rational, fps)))
      if (start >= durationFrames) continue
      if (start > cursor) out.push({ kind: 'gap', record: { start: cursor, end: start } })
      const m = mediaFor(clip.source.assetVersionId)
      const record = { start, end }
      const isVideo = m.kind === 'video' && m.rate
      const m0 = isVideo ? mediaIn(clip, m.rate!) : 0
      out.push({
        kind: 'clip', clipId: clip.id, assetVersionId: clip.source.assetVersionId, name: sourceName(clip.source.assetVersionId), record,
        sourceStart: isVideo ? m.timecode.frames + m0 : 0, sourceRate: isVideo ? m.rate! : rational, speed: clip.speed ?? 1, enabled: !track.hidden, handles: { before: 0, after: 0 },
      })
      drifts.push({ clipId: clip.id, trackId: track.id, lane: 'overlay', record, startMs: round3(frameMs(start) - clip.startMs), endMs: round3(frameMs(end) - clip.startMs - length), sourceFrames: 0, speed: clip.speed ?? 1 })
      lostFields(clip, track.id, true)
      if (isVideo) {
        const sourceEnd = Math.round(m0 + (end - start) * (clip.speed ?? 1) * (m.rate!.num / m.rate!.den) / fps)
        checkTail(clip, m, track.id, sourceEnd, sourceEnd)
      }
      placed.push({ clip, record, m })
      cursor = end
    }
    if (cursor < durationFrames) out.push({ kind: 'gap', record: { start: cursor, end: durationFrames } })
    overlayRecords.set(track.id, placed)
    tracks.push({ id: track.id, name: trackName('video', track.name), kind: 'video', role: 'overlay', docTrackId: track.id, enabled: !track.hidden, items: out })
    if (track.hidden) report('muted_or_hidden', { trackId: track.id })
  }

  // Text tracks become title placeholders on their own video track; styling stays behind
  const subtitles: InterchangeIR['subtitles'] = []
  for (const track of (doc.textTracks ?? []).filter(track => track.clips.length)) {
    const out: IrItem[] = []
    let cursor = 0
    for (const clip of [...track.clips].sort((a, b) => a.startMs - b.startMs)) {
      const start = Math.max(cursor, textFrame(clip.startMs, fps))
      const end = Math.min(durationFrames, Math.max(start + 1, textFrame(textClipEndMs(clip), fps)))
      if (start >= durationFrames) continue
      if (start > cursor) out.push({ kind: 'gap', record: { start: cursor, end: start } })
      out.push({ kind: 'title', textClipId: clip.id, text: clip.text, preset: clip.style.preset, enabled: !track.hidden, record: { start, end } })
      if (clip.style.position) report('text_position', { trackId: track.id, textClipId: clip.id })
      cursor = end
    }
    if (cursor < durationFrames) out.push({ kind: 'gap', record: { start: cursor, end: durationFrames } })
    const name = trackName('video', track.name)
    tracks.push({ id: track.id, name, kind: 'video', role: 'text', docTrackId: track.id, enabled: !track.hidden, items: out })
    report('title_placeholder', { trackId: track.id, detail: { clips: track.clips.length } })
    report('text_style', { trackId: track.id })
    if (track.hidden) report('muted_or_hidden', { trackId: track.id })
    subtitles.push({ docTrackId: track.id, name, srt: serializeSubtitles(track.clips.map(clip => ({ startMs: clip.startMs, endMs: textClipEndMs(clip), text: clip.text })), 'srt') })
  }

  // Sound: the main track's own soundtrack, then each overlay's, then the explicit audio tracks
  const audioDrift = (clip: Clip, trackId: string, lane: 'embedded-audio' | 'audio', record: FrameRange, sourceFrames = 0) => {
    const startMs = frameMs(record.start) - clip.startMs
    const endMs = frameMs(record.end) - clip.startMs - clipDurationMs(clip)
    drifts.push({ clipId: clip.id, trackId, lane, record, startMs: round3(startMs), endMs: round3(endMs), sourceFrames: round3(sourceFrames), speed: clip.speed ?? 1 })
  }
  const trackAudible = (track: { muted: boolean; volume: number }) => !track.muted && track.volume > 0
  const trackSound = (track: TimelineDoc['tracks'][number], audible: boolean) => {
    if (!audible) report('muted_or_hidden', { trackId: `${track.id}${track.kind === 'audio' ? '' : ':audio'}` })
    if (track.volume !== 1) report('track_volume', { trackId: track.id })
  }
  let embedded = false
  if (main && mainEntries.some(entry => entry.m.hasAudio && entry.m.kind === 'video')) {
    embedded = true
    const id = `${main.id}:audio`
    const audible = trackAudible(main)
    const itemsOut = mainItems('embedded-audio', id, audible)
    tracks.push({ id, name: trackName('audio', main.name), kind: 'audio', role: 'embedded-audio', docTrackId: main.id, enabled: audible, items: itemsOut })
    trackSound(main, audible)
    main.clips.forEach((clip, index) => {
      if (!sources.get(clip.source.assetVersionId)?.probe.audio) return
      soundFields(clip, main.id, { fadeInMs: clip.transitionIn?.durationMs ?? 0, fadeOutMs: main.clips[index + 1]?.transitionIn?.durationMs ?? 0 })
    })
  }
  for (const track of doc.tracks.filter(track => isOverlayTrack(track) && track.clips.length)) {
    const placed = (overlayRecords.get(track.id) ?? []).filter(entry => entry.m.kind === 'video' && entry.m.hasAudio)
    if (!placed.length) continue
    embedded = true
    const id = `${track.id}:audio`
    const audible = trackAudible(track)
    const out: IrItem[] = []
    let cursor = 0
    for (const { clip, record, m } of placed) {
      if (record.start > cursor) out.push({ kind: 'gap', record: { start: cursor, end: record.start } })
      out.push({ kind: 'clip', clipId: clip.id, assetVersionId: clip.source.assetVersionId, name: sourceName(clip.source.assetVersionId), record,
        sourceStart: m.timecode.frames + mediaIn(clip, m.rate!), sourceRate: m.rate!, speed: clip.speed ?? 1, enabled: audible && clip.volume > 0, handles: { before: 0, after: 0 } })
      audioDrift(clip, id, 'embedded-audio', record)
      soundFields(clip, track.id, { fadeInMs: 0, fadeOutMs: 0 })
      cursor = record.end
    }
    if (cursor < durationFrames) out.push({ kind: 'gap', record: { start: cursor, end: durationFrames } })
    tracks.push({ id, name: trackName('audio', track.name), kind: 'audio', role: 'embedded-audio', docTrackId: track.id, enabled: audible, items: out })
    trackSound(track, audible)
  }
  if (embedded) report('link_absent')
  for (const track of doc.tracks.filter(track => isAudioTrack(track) && track.clips.length)) {
    const audible = trackAudible(track)
    const out: IrItem[] = []
    let cursor = 0
    for (const clip of track.clips) {
      const length = clipDurationMs(clip)
      const start = Math.max(cursor, frameAt(clip.startMs, fps))
      const end = Math.min(durationFrames, Math.max(start + 1, frameAt(clip.startMs + length, fps)))
      if (start >= durationFrames) continue
      if (start > cursor) out.push({ kind: 'gap', record: { start: cursor, end: start } })
      mediaFor(clip.source.assetVersionId)
      // Audio sources are counted at the sequence rate; the record start's own source time, rounded to a frame
      const exact = (clip.inMs + (frameMs(start) - clip.startMs) * (clip.speed ?? 1)) * fps / 1000
      const rounded = Math.max(0, Math.round(exact))
      const record = { start, end }
      out.push({ kind: 'clip', clipId: clip.id, assetVersionId: clip.source.assetVersionId, name: sourceName(clip.source.assetVersionId), record,
        sourceStart: rounded, sourceRate: rational, speed: clip.speed ?? 1, enabled: audible && clip.volume > 0, handles: { before: 0, after: 0 } })
      audioDrift(clip, track.id, 'audio', record, rounded - exact)
      soundFields(clip, track.id, { fadeInMs: 0, fadeOutMs: 0 })
      cursor = end
    }
    if (cursor < durationFrames) out.push({ kind: 'gap', record: { start: cursor, end: durationFrames } })
    tracks.push({ id: track.id, name: trackName('audio', track.name), kind: 'audio', role: 'audio', docTrackId: track.id, enabled: audible, items: out })
    trackSound(track, audible)
    if (track.ducking?.enabled) report('ducking', { trackId: track.id })
  }
  if (doc.loudnessTargetLufs !== undefined) report('loudness_target', { detail: { lufs: doc.loudnessTargetLufs } })
  if (timecodeMissing) report('timecode_missing', { detail: { media: timecodeMissing } })
  if (!opts.copyMedia) report('library_reference')

  // Markers: zero length, kept inside the half-open sequence range
  const markers = (doc.markers ?? []).map((marker, index) => {
    const at = frameAt(marker.timeMs, fps)
    const frame = Math.max(0, Math.min(at, durationFrames - 1))
    if (frame !== at) report('marker_endpoint', { detail: { markerIndex: index, fromFrame: at, toFrame: frame } })
    const color = markerColor(marker.color, marker.kind)
    if (!color.exact) report('marker_color', { detail: { markerIndex: index, color: marker.color ?? '', mapped: color.color } })
    return { frame, label: marker.label ?? '', kind: marker.kind, color: color.color, ...(marker.color ? { docColor: marker.color } : {}) }
  })

  // Rates: never resampled, because the cuts must match the reference render
  if (!RESOLVE_RATES.some(rate => sameRate(rate, rational))) {
    report(origin === 'auto' ? 'rate_nonstandard' : 'rate_unsupported_target', { detail: { rate: `${rational.num}/${rational.den}` } })
  }

  return {
    name: opts.name, rate: { ...rational, dropFrame, origin }, fps, width, height, durationFrames, durationMs,
    tracks, markers, media: [...media.values()], subtitles, cuts, items, clips: drifts,
  }
}

const round3 = (value: number) => Math.round(value * 1000) / 1000 || 0

/** Largest sound drift in milliseconds over embedded and explicit audio lanes */
export function maxAudioDriftMs(ir: Pick<InterchangeIR, 'clips'>): number {
  return Math.max(0, ...ir.clips.filter(c => c.lane === 'embedded-audio' || c.lane === 'audio').map(c => Math.max(Math.abs(c.startMs), Math.abs(c.endMs))))
}
