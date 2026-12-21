import { captureTool, probeAccess, type ToolLaunch, type ToolSpawner } from './tool-spawner'
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { VisError } from '@vis/domain'
import { TimelineDoc, TimelineExportRange, TIMELINE_LIMITS, type TimelineExportQuality, FALLBACK_OUTPUT, FULL_CROP, colorCorrection, clipDurationMs, exportRangeFits, clipTransformAt, effectiveFades, evaluateAnimated, imageMaxMs, isAnimated, isOverlayTrack, overlayTracks, sourceTimeAt, timelineDurationMs, visibleTextTracks, type Animated, type CropRect } from '@vis/protocol'
import { abortError, runMedia, tool } from './media'
import { planCaptions, type CaptionFonts } from './timeline-captions'
import type { VideoEncoder } from './video-encoder'
import { streamHasAlpha, type AlphaStream } from './alpha'
import { videoFrameRate } from './frame-rate'
import { requireFfmpeg7 } from './ffmpeg-version'
import { detectVideoEncoder, type EncoderRunner } from './encoders'
import { makeTempDir } from './temp-dir'
import { audioPolishActive, planAudioMix, trackDucking, type MixStream } from './timeline-audio-polish'
import { encoderForQuality } from './encoder-quality'
import { fpsValue, frameAt, frameSeconds, frameSpan, overlayFirstFrame, programFrames, resolveOutputGrid } from './frame-grid'

// Keep the browser/container rounding allowance aligned with local media operations (0021).
const DURATION_SLACK_MS = 50
const seconds = (ms: number) => (ms / 1000).toFixed(3)
const assFilters = new Map<string, Promise<boolean>>()

// FFmpeg parses filtergraph separators first, then ASS option separators. Paths are never shell arguments here.
function filterPath(path: string) {
  return path.replace(/['\\:\s]/g, '\\$&').replace(/['\\[\],;\s]/g, '\\$&')
}

function captionFilter(script: string, fontsDir: string) {
  return `ass=${filterPath(script)}:fontsdir=${filterPath(fontsDir)}`
}
const localCaptionFilter = captionFilter('captions.ass', 'fonts')

/** Cache capabilities by executable, as encoder detection does. */
export function detectAssFilter(ffmpeg: string, spawn?: ToolSpawner): Promise<boolean> {
  let pending = spawn ? undefined : assFilters.get(ffmpeg)
  if (!pending) {
    pending = captureTool('ffmpeg', ffmpeg, ['-hide_banner', '-filters'], { inputs: [], timeoutMs: 30_000, maxOutputBytes: 4 * 1024 ** 2 }, spawn)
      .then(({ stdout }) => /^\s*\S+\s+ass\s+V->V\b/m.test(stdout), () => false)
    if (!spawn) assFilters.set(ffmpeg, pending)
  }
  return pending
}

export type TimelineSource = {
  kind: 'video' | 'image' | 'audio'
  path: string
  durationMs?: number
  width?: number
  height?: number
}

export type ProbedStreams = {
  /** frames: the container's frame count (nb_frames) when it records one */
  video?: { codec: string; width: number; height: number; pixelFormat: string; frameRate: string; timeBase: string; rotation?: number; hasAlpha?: boolean; frames?: number }
  audio?: { codec: string; sampleRate: number; channels: number; channelLayout: string; timeBase: string }
  probedDurationMs?: number
  /**
   * RFC 0058 1.4: frames is the stream's own count rather than an estimate: nb_frames is recorded and the average rate
   * equals the nominal one (a mismatch suggests variable frame rate)
   */
  frameCountExact?: boolean
  /** RFC 0058 1.4: every start timecode tag present, in precedence order: video stream, timecode track, container */
  timecodes?: { from: 'video' | 'tmcd' | 'format'; raw: string }[]
  /** The container's major brand (qt, isom, M4A…), a fallback for the interchange file extension */
  majorBrand?: string
}

export type TimelinePlan = {
  mode: 'copy' | 'encode'
  output: 'video' | 'audio'
  ext: 'mp4' | 'm4a'
  durationMs: number
  cwd?: string
  width?: number
  height?: number
  fps?: number
  args: string[]
  /** Arguments referring to these files are resolved inside the render's temporary directory. */
  files: { name: string; content: string }[]
  /** Files copied into the render's temporary directory under these relative names (caption fonts) */
  copies: { name: string; path: string }[]
}

type Source = TimelineSource & ProbedStreams
type Sources = ReadonlyMap<string, Source>
type Clip = TimelineDoc['tracks'][number]['clips'][number]

function invalid(reason: string, message: string, details: Record<string, string | number> = {}): never {
  throw VisError.of('invalid_params', `timeline.${reason}`, details, message)
}

function duration(source: Source) {
  const values = [source.durationMs, source.probedDurationMs].filter((value): value is number => value !== undefined && Number.isFinite(value) && value > 0)
  return values.length ? Math.min(...values) : undefined
}

function sourceFor(sources: Sources, clip: Clip) {
  const source = sources.get(clip.source.assetVersionId)
  if (!source) invalid('source_missing', 'A referenced asset version has no registered source', { assetVersionId: clip.source.assetVersionId })
  return source
}

function validateSources(doc: TimelineDoc, sources: Sources) {
  for (const track of doc.tracks) for (const clip of track.clips) {
    const source = sourceFor(sources, clip)
    if ((track.kind !== 'audio' && source.kind === 'audio') || (track.kind === 'audio' && source.kind === 'image')) {
      invalid('source_kind', 'The source kind does not match its timeline track', { clipId: clip.id })
    }
    if (source.kind === 'image') {
      if (clip.speed !== undefined) invalid('speed_image', 'Image clips cannot change speed', { clipId: clip.id })
      if (clip.inMs !== 0) invalid('image_in_point', 'An image clip must start at source time zero')
      if (clip.outMs < TIMELINE_LIMITS.imageMinMs || clip.outMs > imageMaxMs(track)) invalid('image_duration', 'The image display duration is outside the supported range')
    } else {
      const end = duration(source)
      if (!end) invalid('duration_missing', 'Cannot read the source duration')
      if (clip.inMs >= end || clip.outMs > end + DURATION_SLACK_MS) invalid('source_range', 'The clip range must fit within the source duration', { clipId: clip.id })
    }
    if (track.kind === 'audio' && !source.audio) invalid('audio_missing', 'The source has no audio stream')
    if (track.kind !== 'audio' && !source.video) invalid('video_missing', 'The source has no visual stream')
  }
}

function copyEligible(doc: TimelineDoc, sources: Sources) {
  const tracks = doc.tracks.filter(track => track.kind === 'video')
  const track = tracks[0]
  if (visibleTextTracks(doc).length || doc.tracks.some(track => isOverlayTrack(track) && track.clips.length)) return false
  // Pack C: ducking and loudness are filters, so they always encode
  if (audioPolishActive(doc)) return false
  if (tracks.length !== 1 || !track?.clips.length || track.muted || track.volume !== 1 || doc.tracks.some(t => t.kind === 'audio' && t.clips.length)) return false
  const last = track.clips.at(-1)!
  if (timelineDurationMs(doc) > last.startMs + clipDurationMs(last)) return false
  const first = sourceFor(sources, track.clips[0]!)
  if (!first.video || !first.audio) return false
  const signature = (source: Source) => {
    const v = source.video
    const a = source.audio
    return JSON.stringify([v?.codec, v?.width, v?.height, v?.pixelFormat, v?.frameRate, v?.timeBase, v?.rotation ?? 0, a?.codec, a?.sampleRate, a?.channels, a?.channelLayout, a?.timeBase])
  }
  for (const clip of track.clips) {
    const source = sourceFor(sources, clip)
    if (source.kind !== 'video' || source.video?.codec !== 'h264' || source.audio?.codec !== 'aac' || source.video.rotation) return false
    if (!source.video.pixelFormat || !source.video.timeBase || !source.audio.sampleRate || source.audio.channels !== 2 || !source.audio.timeBase || /[\r\n]/.test(source.path)) return false
    if (clip.inMs !== 0 || Math.abs(clip.outMs - (source.probedDurationMs ?? duration(source)!)) > DURATION_SLACK_MS || clip.volume !== 1 || clip.fadeInMs || clip.fadeOutMs || (clip.speed ?? 1) !== 1 || clip.transitionIn || clip.crop) return false
    if (colorCorrection(clip.color) || hasPlacement(clip) || (clip.opacity ?? 1) !== 1) return false
    if (signature(source) !== signature(first)) return false
    if (doc.output && (doc.output.width !== source.video.width || doc.output.height !== source.video.height || doc.output.fps !== fpsValue(source.video.frameRate))) return false
  }
  return first.video.width % 2 === 0 && first.video.height % 2 === 0
}

function commonDirectory(paths: string[]) {
  let dir = dirname(paths[0]!)
  for (const path of paths.slice(1)) {
    while (true) {
      const rel = relative(dir, path)
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) break
      const parent = dirname(dir)
      if (parent === dir) return process.cwd()
      dir = parent
    }
  }
  return dir
}

function checkCommandBudget(args: string[], executable = 'ffmpeg') {
  // Include Windows quoting expansion and reserve room for the executable and runtime file paths.
  const length = [executable, ...args].reduce((sum, arg) => sum + arg.length + 3 + (arg.match(/"/g)?.length ?? 0) + (arg.match(/\\*(?="|$)/g) ?? []).reduce((n, match) => n + match.length, 0), 0)
  if (length > 30_000) invalid('too_many_sources', 'The timeline sources exceed the command-line size limit')
}

function concatPath(path: string) {
  // The concat demuxer uses its own quoting rules, independent of the host shell.
  return `'${resolve(path).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`
}

const animatedOverlay = (clip: Clip) => isAnimated(clip.crop) || Object.values(clip.overlay ?? {}).some(value => isAnimated(value))

/** The same source-time segments as evaluateAnimated, expressed on this filter's output clock. */
function transformExpression<T>(value: Animated<T>, clip: Clip, clock: string, select: (value: T) => number): string {
  if (!isAnimated(value)) return String(select(value))
  if (value.keys.every(key => select(key.value) === select(value.keys[0]!.value))) return String(select(value.keys[0]!.value))
  let expression = String(select(value.keys.at(-1)!.value))
  for (let index = value.keys.length - 2; index >= 0; index--) {
    const from = value.keys[index]!
    const to = value.keys[index + 1]!
    const start = (from.t - clip.inMs) / (clip.speed ?? 1) / 1000
    const end = (to.t - clip.inMs) / (clip.speed ?? 1) / 1000
    const a = select(from.value)
    const b = select(to.value)
    const p = `clip((${clock}-(${start}))/(${end - start}),0,1)`
    const progress = from.ease === 'easeInOut' ? `(${p}*${p}*(3-2*${p}))` : p
    const segment = from.ease === 'hold' || a === b ? String(a) : `(${a}+(${b - a})*${progress})`
    // Frame clocks and source-time divisions can differ by one floating-point ULP at a key.
    expression = `if(lt(${clock}+1e-9,${end}),${segment},${expression})`
  }
  return expression
}

const scalarExpression = (value: Animated<number>, clip: Clip, clock: string) => transformExpression(value, clip, clock, n => n)
type CropExpressions = Record<keyof CropRect, string>
function cropExpressions(clip: Clip, clock: string): CropExpressions {
  const crop = clip.crop ?? FULL_CROP
  return { x: transformExpression(crop, clip, clock, rect => rect.x), y: transformExpression(crop, clip, clock, rect => rect.y),
    width: transformExpression(crop, clip, clock, rect => rect.width), height: transformExpression(crop, clip, clock, rect => rect.height) }
}

function staticCrop(clip: Clip, visual: NonNullable<Source['video']>) {
  if (!clip.crop || isAnimated(clip.crop)) return []
  const crop = clip.crop
  const x = Math.max(0, Math.min(visual.width - 1, Math.round(crop.x * visual.width)))
  const y = Math.max(0, Math.min(visual.height - 1, Math.round(crop.y * visual.height)))
  const right = Math.max(x + 1, Math.min(visual.width, Math.round((crop.x + crop.width) * visual.width)))
  const bottom = Math.max(y + 1, Math.min(visual.height, Math.round((crop.y + crop.height) * visual.height)))
  return [`crop=${right - x}:${bottom - y}:${x}:${y}:exact=1`]
}

/** Each slice owns its expression registers. Cache time-only curves once per frame, not per pixel. */
function cachedExpression(assignments: string[], sample: string) {
  return `if(eq(ld(0),N+1),0,st(0,N+1);${assignments.join(';')});${sample}`
}

function cropSampler(clip: Clip, visual: NonNullable<Source['video']>, expressions: CropExpressions, output?: { width: number; height: number }, opacity?: string) {
  const assignments = [
    `st(1,${expressions.width})`, `st(2,${expressions.height})`, `st(3,${expressions.x})`, `st(4,${expressions.y})`,
  ]
  const crops = isAnimated(clip.crop) ? clip.crop.keys.map(key => key.value) : [clip.crop ?? FULL_CROP]
  const sourceAspect = visual.width / visual.height
  const bars = output && crops.some(crop => Math.abs(sourceAspect * crop.width / crop.height - output.width / output.height) > 1e-9)
  if (bars) {
    // A fixed-size source canvas represents normalized output coordinates, including letterboxing.
    const ratio = sourceAspect / (output.width / output.height)
    assignments.push(`st(5,min(1,${ratio}*ld(1)/ld(2)))`, `st(6,min(1,ld(2)/(${ratio}*ld(1))))`,
      'st(7,W*(1-ld(5))/2)', 'st(8,H*(1-ld(6))/2)',
      'st(3,W*ld(3)+(0.5-ld(7))*ld(1)/ld(5)-0.5)', 'st(4,H*ld(4)+(0.5-ld(8))*ld(2)/ld(6)-0.5)',
      'st(1,ld(1)/ld(5))', 'st(2,ld(2)/ld(6))',
      'st(5,W-ld(7)-0.5)', 'st(6,H-ld(8)-0.5)', 'st(7,ld(7)-0.5)', 'st(8,ld(8)-0.5)')
  } else {
    assignments.push('st(3,W*ld(3)+(ld(1)-1)/2)', 'st(4,H*ld(4)+(ld(2)-1)/2)')
  }
  if (opacity) assignments.push(`st(9,${opacity})`)
  const coordinates = 'X*ld(1)+ld(3),Y*ld(2)+ld(4)'
  const planes = (['lum', 'cb', 'cr', ...(visual.hasAlpha || opacity ? ['alpha'] : [])] as const).map(plane => {
    let sample = `${plane}(${coordinates})${plane === 'alpha' && opacity ? '*ld(9)' : ''}`
    if (bars) sample = `if(between(X,ld(7),ld(5))*between(Y,ld(8),ld(6)),${sample},${plane === 'lum' ? 16 : plane === 'alpha' ? 255 : 128})`
    return `${plane === 'alpha' ? 'a' : plane}='${cachedExpression(assignments, sample)}'`
  })
  return `geq=${planes.join(':')}:interpolation=bilinear`
}

function colorFilters(clip: Clip) {
  const correction = colorCorrection(clip.color)
  if (!correction) return []
  // Correct straight RGB before sampling, so neither alpha nor fitted black bars receive a grade.
  const { gains, offset, matrix } = correction
  const filters = ['format=rgba']
  if (offset || gains.some(gain => gain !== 1)) {
    const channels = gains.map((gain, index) => `${'rgb'[index]}='val*${gain}+(${offset * 255})'`)
    filters.push(`lutrgb=${channels.join(':')}`)
  }
  if (clip.color?.saturation) filters.push(`colorchannelmixer=${matrix.map((value, i) => `${'rgb'[Math.floor(i / 3)]}${'rgb'[i % 3]}=${value}`).join(':')}`)
  return filters
}

function hasPlacement({ transform }: Clip) {
  return (transform?.scale ?? 1) !== 1 || !!transform?.x || !!transform?.y
}

function mainPictureFilters(clip: Clip, visual: NonNullable<Source['video']>, width: number, height: number, fps: number) {
  if (!hasPlacement(clip)) return fitPicture(clip, visual, width, height, fps)
  // Fit directly at the scaled size. Pad only where offset exposes black, then take the output window.
  const { scale = 1, x = 0, y = 0 } = clip.transform!
  const even = (n: number) => 2 * Math.round(n / 2)
  const w = even(width * scale)
  const h = even(height * scale)
  const left = even((width - w) / 2 + x * width)
  const top = even((height - h) / 2 + y * height)
  const dx = Math.max(0, -left)
  const dy = Math.max(0, -top)
  return [fitPicture(clip, visual, w, h, fps),
    `pad=${Math.max(w + left, width) + dx}:${Math.max(h + top, height) + dy}:${left + dx}:${top + dy}:color=black`,
    `crop=${width}:${height}:${dx}:${dy}`].join(',')
}

function fitPicture(clip: Clip, visual: NonNullable<Source['video']>, width: number, height: number, fps: number) {
  if (isAnimated(clip.crop)) {
    // The sampler's black/neutral/opaque constants use the export's eight-bit limited range.
    const format = visual.hasAlpha ? 'yuva444p' : /^yuvj?420p/.test(visual.pixelFormat) ? 'yuv420p' : 'yuv444p'
    return `scale=iw:ih:in_range=auto:out_range=tv,format=${format},${cropSampler(clip, visual, cropExpressions(clip, `(N/${fps})`), { width, height })},scale=${width}:${height}`
  }
  return [...staticCrop(clip, visual), `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`].join(',')
}

/**
 * Issue #35 I3/F1: the window a partial export renders, or undefined for the whole timeline. A range covering
 * [0, duration] is the whole timeline, so it keeps every full-export path (stream copy included).
 */
export function exportWindow(range: TimelineExportRange | undefined, durationMs: number): TimelineExportRange | undefined {
  if (!range) return undefined
  const parsed = TimelineExportRange.safeParse(range)
  if (!parsed.success || !exportRangeFits(parsed.data, durationMs)) {
    invalid('range_outside', 'The export range must lie within the timeline duration', { startMs: range.startMs, endMs: range.endMs, durationMs })
  }
  return parsed.data.startMs === 0 && parsed.data.endMs === durationMs ? undefined : parsed.data
}

/**
 * Issue #35 F3: cut the assembled picture (frames on the output grid at k/fps) by whole frames. It keeps the frame
 * shown at startMs and every frame starting before endMs, at least one, so a window shorter than a frame or between
 * two frame times (67–100 ms at 30 fps) still has a picture. Bounds sit half a frame before each kept frame time, so
 * timestamp rounding cannot drop or add one.
 */
export function frameTrim(range: TimelineExportRange, fps: number): string {
  const first = Math.floor(range.startMs * fps / 1000 + 1e-6)
  const end = Math.max(first + 1, Math.ceil(range.endMs * fps / 1000 - 1e-6))
  const at = (frame: number) => (Math.max(0, frame - 0.5) / fps).toFixed(6)
  return `trim=start=${at(first)}:end=${at(end)}`
}

/**
 * Main-track clips are counted in whole frames from absolute timeline boundaries. Rounding each clip's own length
 * up instead let every cut add up to a frame of picture, so many cuts pushed the picture far behind its sound.
 */
// Each clip clones its last frame without limit and trim=end_frame cuts it to its exact count: a fixed pad ran out
// when a low-rate source's last frame came early. concat estimates a one-frame input's duration as zero, so its
// output gets fresh frame-numbered timestamps, rounded like settb's so overlays at 24 fps still meet the same frames.
// frameAt, frameSpan and frameSeconds live in frame-grid.ts, shared with the interchange mapper (RFC 0058 1.4).
/** Options of one export (timeline.export params); omitted fields keep the original video export. */
export type TimelineRenderOptions = { audioOnly?: boolean | undefined; quality?: TimelineExportQuality | undefined }

/**
 * RFC 0058 1.1: what an inspection writes instead of an export file. frames are composite frame indices (the frame
 * shown at T is floor(T * fps / 1000)), at most maxSide pixels on the longer side. mix measures the export mix of an
 * optional window.
 */
export type TimelineInspectSink =
  | { kind: 'frames'; frames: readonly number[]; maxSide: number }
  | { kind: 'mix'; range?: TimelineExportRange | undefined }

/** Most composite frames one frames plan selects by index (the tail window comes on top) */
export const INSPECT_MAX_FRAMES = 64

export type TimelineInspectPlan = {
  /** frames: image2 files named by composite frame index; pcm: 48 kHz stereo f32le of the mix */
  output: 'frames' | 'pcm'
  /** The program length, or the window length for a mix window */
  durationMs: number
  width?: number
  height?: number
  fps?: number
  /** The same rate as a rational string, which frame indexing uses as its time base */
  frameRate?: string
  /** Near the end the emitted frame count is not known in advance, so every frame from here on is written too */
  tailFrom?: number
  cwd?: string
  /** Inputs, graph and output options; the caller appends the output (a file pattern for frames, pipe:1 for pcm) */
  args: string[]
  files: { name: string; content: string }[]
  copies: { name: string; path: string }[]
}

/** Compile a validated edit document without filesystem access or process execution. */
export function planTimelineRender(input: TimelineDoc, sources: Sources, opts: { encoder: VideoEncoder; fonts?: CaptionFonts; plan?: 'encode-only'; range?: TimelineExportRange } & TimelineRenderOptions): TimelinePlan {
  return compileTimeline(input, sources, opts) as TimelinePlan
}

/**
 * RFC 0058 1.1: compile the export graph for an inspection. It never takes stream copy. Frames burn captions on the
 * full timeline clock (no window cut, no audio, no encoder filter), so a frame matches the same frame of a full
 * export. A mix keeps the audio-only export graph up to its final [audio] and adds a loudness meter beside it.
 */
export function planTimelineInspect(input: TimelineDoc, sources: Sources, opts: { fonts?: CaptionFonts; sink: TimelineInspectSink }): TimelineInspectPlan {
  return compileTimeline(input, sources, { ...(opts.fonts ? { fonts: opts.fonts } : {}), ...(opts.sink.kind === 'mix' && opts.sink.range ? { range: opts.sink.range } : {}) }, opts.sink) as TimelineInspectPlan
}

const rationalRate = (rate: string) => /^\d+(\/\d+)?$/.test(rate) ? rate : undefined

function compileTimeline(input: TimelineDoc, sources: Sources, opts: { encoder?: VideoEncoder; fonts?: CaptionFonts; plan?: 'encode-only'; range?: TimelineExportRange } & TimelineRenderOptions, sink?: TimelineInspectSink): TimelinePlan | TimelineInspectPlan {
  const parsed = TimelineDoc.safeParse(input)
  if (!parsed.success) invalid('invalid_doc', 'The timeline document is invalid')
  const doc = parsed.data
  validateSources(doc, sources)
  const durationMs = timelineDurationMs(doc)
  if (!durationMs) invalid('empty', 'The timeline has no clips to export')
  const slice = exportWindow(opts.range, durationMs)
  const outputMs = slice ? slice.endMs - slice.startMs : durationMs
  // An audio-only export keeps every clip's sound but plans no picture: no main video, overlays or captions.
  const audioOnly = !!opts.audioOnly || sink?.kind === 'mix'
  // Frames need the picture alone: no audio inputs, mix or encoder.
  const pictureOnly = sink?.kind === 'frames'
  const encoder = sink ? undefined : encoderForQuality(opts.encoder!, opts.quality)
  const videoTrack = audioOnly ? undefined : doc.tracks.find(track => track.kind === 'video' && track.clips.length)
  const first = videoTrack ? sourceFor(sources, videoTrack.clips[0]!) : undefined
  const visual = first?.video
  // Overlays and text without main video clips draw on a black background.
  const overlays = audioOnly ? [] : overlayTracks(doc)
  const blackBase = !audioOnly && !videoTrack && (overlays.length > 0 || visibleTextTracks(doc).length > 0)
  const visualOutput = !!videoTrack || blackBase
  const fallback = blackBase ? FALLBACK_OUTPUT : undefined
  const { fps, width, height } = resolveOutputGrid(doc, sources, { audioOnly })
  if (visualOutput && (!width || !height || !fps || !Number.isFinite(fps))) invalid('output_invalid', 'Cannot determine the output size or frame rate')
  if (pictureOnly && !visualOutput) invalid('no_picture', 'The timeline has no picture to inspect')
  const base = { output: visualOutput ? 'video' as const : 'audio' as const, ext: visualOutput ? 'mp4' as const : 'm4a' as const, durationMs: outputMs, ...(visualOutput ? { width: width!, height: height!, fps: fps! } : {}) }
  // Stream copy concatenates whole files without changing the encoding, so only a default whole-timeline export may
  // take it: a window needs frame-exact cuts (F3), and audio only or another quality re-encodes. Inspection never copies.
  if (!sink && !slice && opts.plan !== 'encode-only' && !audioOnly && (opts.quality ?? 'standard') === 'standard' && copyEligible(doc, sources)) {
    return {
      ...base, mode: 'copy',
      args: ['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-movflags', '+faststart'],
      files: [{ name: 'list.txt', content: videoTrack!.clips.map(clip => `file ${concatPath(sourceFor(sources, clip).path)}`).join('\n') + '\n' }],
      copies: [],
    }
  }

  const graph: string[] = []
  const inputs: { path: string; decoder: string[]; video: string[]; audio: string[] }[] = []
  const byPath = new Map<string, number>()
  const use = (source: Source, kind: 'video' | 'audio') => {
    const path = resolve(source.path)
    let index = byPath.get(path)
    if (index === undefined) {
      index = inputs.length
      byPath.set(path, index)
      inputs.push({ path, decoder: source.video?.codec === 'vp9' && source.video.hasAlpha ? ['-c:v', 'libvpx-vp9'] : [], video: [], audio: [] })
    }
    const uses = inputs[index]![kind]
    const label = `i${index}${kind === 'video' ? 'v' : 'a'}${uses.length}`
    uses.push(label)
    return `[${label}]`
  }
  const videos: string[] = []
  const audios: MixStream[] = []
  for (const track of doc.tracks) for (const [index, clip] of track.clips.entries()) {
    const source = sourceFor(sources, clip)
    const length = clipDurationMs(clip)
    const speed = clip.speed ?? 1
    const start = sourceTimeAt(clip, clip.startMs)
    const fades = effectiveFades(track, index)
    const end = source.kind === 'image' ? clip.outMs : Math.min(clip.outMs, duration(source)!)
    if (track.kind === 'video' && videoTrack) {
      const label = `v${videos.length}`
      const opening = source.kind === 'image' ? `loop=loop=-1:size=1:start=0,setpts=N/(30*TB),trim=duration=${seconds(length)}` : `trim=start=${seconds(start)}:end=${seconds(end)},setpts=${speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${speed}`}`
      const animated = isAnimated(clip.crop)
      const clock = animated ? `,fps=${fps},tpad=stop_mode=clone:stop_duration=${seconds(DURATION_SLACK_MS / Math.min(1, speed))},trim=duration=${seconds(length)},settb=AVTB,setpts=N/(${fps}*TB)` : ''
      const filters = [...colorFilters(clip), mainPictureFilters(clip, source.video!, width!, height!, fps!)]
      // Multiplying straight RGB by opacity before source alpha is equivalent to compositing over black.
      const opacity = clip.opacity ?? 1
      if (opacity !== 1) filters.push(`colorchannelmixer=rr=${opacity}:gg=${opacity}:bb=${opacity}`)
      graph.push(`${use(source, 'video')}${opening}${clock},${filters.join(',')}${animated ? '' : `,fps=${fps}`},setsar=1,${source.video?.hasAlpha ? 'format=yuva420p,premultiply=inplace=1,' : ''}format=yuv420p,tpad=stop_mode=clone:stop=-1,trim=end_frame=${frameSpan(clip.startMs, clip.startMs + length, fps!)},settb=AVTB[${label}]`)
      videos.push(`[${label}]`)
    }
    if (!pictureOnly && (!isOverlayTrack(track) || source.kind === 'video') && !track.muted && track.volume && clip.volume && source.audio) {
      const label = `a${audios.length}`
      const filters = [
        `atrim=start=${seconds(start)}:end=${seconds(end)}`, 'asetpts=PTS-STARTPTS',
        ...(speed === 1 ? [] : speed < 0.5 ? ['atempo=0.5', `atempo=${speed / 0.5}`] : [`atempo=${speed}`]),
        'aresample=48000', 'aformat=sample_fmts=fltp:channel_layouts=stereo',
        ...(speed === 1 ? [] : ['apad', `atrim=duration=${seconds(length)}`]),
        `volume=${clip.volume * track.volume}`,
        ...(fades.fadeInMs ? [`afade=t=in:st=0:d=${seconds(fades.fadeInMs)}`] : []),
        ...(fades.fadeOutMs ? [`afade=t=out:st=${seconds(length - fades.fadeOutMs)}:d=${seconds(fades.fadeOutMs)}`] : []),
        `adelay=${clip.startMs}:all=1`,
      ]
      graph.push(`${use(source, 'audio')}${filters.join(',')}[${label}]`)
      const duck = trackDucking(track)
      audios.push(duck ? { label, duck } : { label })
    }
  }
  let folded: string | undefined
  if (videoTrack?.clips.some(clip => clip.transitionIn)) {
    folded = videos[0]!
    for (let index = 1; index < videos.length; index++) {
      const clip = videoTrack.clips[index]!
      const transition = clip.transitionIn
      // Frame-aligned like each clip's frame count, so the outgoing stream ends exactly where the fade does
      const from = frameAt(clip.startMs, fps!)
      const joiner = transition
        ? `xfade=transition=${transition.kind === 'dip' ? 'fadeblack' : transition.kind === 'crossfade' ? 'fade' : transition.kind}:duration=${frameSeconds(frameAt(clip.startMs + transition.durationMs, fps!) - from, fps!)}:offset=${frameSeconds(from, fps!)}`
        : `concat=n=2:v=1:a=0,setpts=round(N/(${fps}*TB))`
      // concat marks its output rate unknown; xfade requires a constant rate and matching timebases.
      graph.push(`${folded}${videos[index]}${joiner},fps=${fps},settb=AVTB[fold${index}]`)
      folded = `[fold${index}]`
    }
  }
  const picture = videos.length
    ? `${folded ?? `${videos.join('')}concat=n=${videos.length}:v=1:a=0,setpts=round(N/(${fps}*TB)),`}tpad=stop_mode=clone:stop_duration=${seconds(durationMs)},trim=duration=${seconds(durationMs)}`
    // color runs on a 1/fps timebase, where frameTrim's half-frame bounds would round onto one tick; a window moves it to AVTB like the clips
    : blackBase ? `color=c=black:s=${width}x${height}:r=${fps}${slice ? ',settb=AVTB' : ''},trim=duration=${seconds(durationMs)},format=yuv420p,setsar=1` : undefined
  let composite = picture
  if (picture && overlays.length) {
    const animatedComposition = overlays.some(track => track.clips.some(animatedOverlay))
    graph.push(`${picture}${animatedComposition ? ',format=yuv444p' : ''}[base]`)
    let base = '[base]'
    let index = 0
    for (const track of overlays) for (const clip of track.clips) {
      const source = sourceFor(sources, clip)
      const visual = source.video!
      const animated = animatedOverlay(clip)
      const length = clipDurationMs(clip)
      const firstFrame = overlayFirstFrame(clip.startMs, fps!)
      const speed = clip.speed ?? 1
      const opening = source.kind === 'image'
        ? ['loop=loop=-1:size=1:start=0', `fps=${fps}`, 'settb=AVTB', `trim=duration=${seconds(length)}`]
        : [
          `trim=start=${seconds(sourceTimeAt(clip, clip.startMs))}:end=${seconds(Math.min(clip.outMs, duration(source)!))}`,
          `setpts=${speed === 1 ? 'PTS-STARTPTS' : `(PTS-STARTPTS)/${speed}`}`, `fps=${fps}`, 'settb=AVTB',
          `tpad=stop_mode=clone:stop_duration=${seconds(DURATION_SLACK_MS / Math.min(1, speed))}`, `trim=duration=${seconds(length)}`,
        ]
      let transform: string[]
      let placement: string
      if (animated) {
        const frameClock = `((${firstFrame}+N)/${fps}-${seconds(clip.startMs)})`
        const crop = cropExpressions(clip, frameClock)
        const opacity = scalarExpression(clip.overlay!.opacity, clip, frameClock)
        const values = isAnimated(clip.crop) ? clip.crop.keys.map(key => key.value) : [clip.crop ?? FULL_CROP]
        const ratio = values[0]!.width / values[0]!.height
        // Each filter has its own counter; constant crop aspects need no repeated curves in scale.
        const scaleClock = (expression: string) => expression.replace(/\bN\b/g, 'n')
        const aspect = values.every(value => Math.abs(value.width / value.height / ratio - 1) < 1e-12)
          ? String(visual.width / visual.height * ratio)
          : `(${visual.width / visual.height}*(${scaleClock(crop.width)})/(${scaleClock(crop.height)}))`
        const scaling = `scale=w='max(2,2*round(${width}*(${scaleClock(scalarExpression(clip.overlay!.width, clip, frameClock))})/2))':h='max(2,2*round(ow/${aspect}/2))':eval=frame`
        transform = [
          ...staticCrop(clip, visual), 'format=yuva444p',
          ...(isAnimated(clip.crop) ? [cropSampler(clip, visual, crop, undefined, opacity)] : isAnimated(clip.overlay!.opacity)
            ? [`geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='${cachedExpression([`st(9,${opacity})`], 'alpha(X,Y)*ld(9)')}'`]
            : [`colorchannelmixer=aa=${evaluateAnimated(clip.overlay!.opacity, clip.inMs)}`]), scaling,
        ]
        const clock = `(round(t*${fps})/${fps}-${seconds(clip.startMs)})`
        placement = `x='round(${width}*(${scalarExpression(clip.overlay!.x, clip, clock)})-overlay_w/2)':y='round(${height}*(${scalarExpression(clip.overlay!.y, clip, clock)})-overlay_h/2)':eval=frame:format=yuv444`
      } else {
        // The probe already applies display rotation to these dimensions.
        const rect = clipTransformAt(clip, clip.inMs, { width: width!, height: height! }, visual).rect
        transform = [...staticCrop(clip, visual), `scale=${rect.width}:${rect.height}`, 'format=yuva420p', `colorchannelmixer=aa=${evaluateAnimated(clip.overlay!.opacity, clip.inMs)}`]
        placement = `x=${rect.x}:y=${rect.y}`
      }
      const filters = [
        ...opening,
        // Evaluate fades on the output frame clock, including starts between output frames.
        `setpts=round((N+${firstFrame})/(${fps}*TB))-${seconds(clip.startMs)}/TB`,
        ...colorFilters(clip), ...transform,
        // Framesync passes the base through just after the last overlay PTS, before trim's EOF time.
        // Hold one extra frame and let the half-open timeline interval control visibility.
        'tpad=stop_mode=clone:stop=1',
        ...(clip.fadeInMs ? [`fade=t=in:st=0:d=${seconds(clip.fadeInMs)}:alpha=1`] : []),
        ...(clip.fadeOutMs ? [`fade=t=out:st=${seconds(length - clip.fadeOutMs)}:d=${seconds(clip.fadeOutMs)}:alpha=1`] : []),
        `setpts=PTS+${seconds(clip.startMs)}/TB`,
      ]
      graph.push(`${use(source, 'video')}${filters.join(',')}[ov${index}]`)
      graph.push(`${base}[ov${index}]overlay=${placement}:eof_action=pass:enable='between(t,${seconds(clip.startMs)},${seconds(clip.startMs + length)})*lt(t,${seconds(clip.startMs + length)})'[over${index}]`)
      base = `[over${index++}]`
    }
    composite = `${base}format=yuv420p`
  }
  // A window cuts the assembled picture, so transitions, overlays and keyframes keep their full-timeline clock,
  // then restarts it at zero; captions are compiled on that output clock (shifted by -startMs).
  const cut = slice && fps ? `,${frameTrim(slice, fps)},setpts=PTS-STARTPTS` : ''
  // Text is burned in after the picture is assembled, on top of everything else.
  const captions = picture ? planCaptions(doc, { width: width!, height: height! }, opts.fonts, slice) : undefined
  const frameRate = sink?.kind === 'frames' ? rationalRate(String(doc.output?.fps ?? fallback?.fps ?? (first?.kind === 'image' ? 30 : visual!.frameRate))) : undefined
  // Indexing is only right on the composite's own clock, so the rational rate must be the one fps came from.
  if (sink?.kind === 'frames' && (!frameRate || fpsValue(frameRate) !== fps)) invalid('output_invalid', 'Cannot determine the output frame rate')
  const frames = sink?.kind === 'frames' ? frameSink(sink, durationMs, fps!, frameRate!) : undefined
  if (composite && frames) graph.push(`${composite}${captions ? ',' + localCaptionFilter : ''},${frames.filter}[frames]`)
  else if (composite) graph.push(`${composite}${cut}${captions ? ',' + localCaptionFilter : ''}${encoder!.filter ? `,${encoder!.filter}` : ''}[video]`)
  // A finite silent bed retains gaps and makes every video export concatenable downstream.
  if (!pictureOnly) graph.push(...planAudioMix(audios, { durationMs, loudnessTargetLufs: doc.loudnessTargetLufs, range: slice }))
  // The meter reads the same samples as the PCM output; ametadata prints its values to the log, and the branch must
  // end in a sink because the f32le muxer takes a single audio stream. 100 ms frames keep that log small.
  if (sink?.kind === 'mix') graph.push('[audio]asplit=2[pcm][meter]', '[meter]asetnsamples=n=4800:p=0,ebur128=peak=true:metadata=1,ametadata=mode=print,anullsink')
  const splits = inputs.flatMap((input, index) => (['video', 'audio'] as const).flatMap(kind => {
    const uses = input[kind]
    if (!uses.length) return []
    const stream = `${index}:${kind === 'video' ? 'v' : 'a'}:0`
    return [`[${stream}]${uses.length > 1 ? `${kind === 'video' ? 'split' : 'asplit'}=${uses.length}` : kind === 'video' ? 'null' : 'anull'}${uses.map(label => `[${label}]`).join('')}`]
  }))
  const cwd = inputs.length ? commonDirectory(inputs.map(input => input.path)) : process.cwd()
  const files = [{ name: 'filter.txt', content: [...splits, ...graph].join(';\n') + '\n' }, ...(captions ? [{ name: 'captions.ass', content: captions.ass }] : [])]
  const copies = captions ? captions.fonts.map(font => ({ name: `fonts/${font.name}`, path: font.path })) : []
  if (sink) {
    const inputArgs = [...inputs.flatMap(input => [...input.decoder, '-i', relative(cwd, input.path) || input.path]), '-/filter_complex', 'filter.txt']
    // Frames keep their own timestamps (frame indices), so the muxer names each file after the frame it holds.
    const args = frames
      ? [...inputArgs, '-map', '[frames]', '-an', '-fps_mode', 'passthrough', '-q:v', '3', '-f', 'image2', '-frame_pts', 'true']
      : [...inputArgs, '-map', '[pcm]', '-vn', '-c:a', 'pcm_f32le', '-ar', '48000', '-ac', '2', '-t', seconds(outputMs), '-f', 'f32le']
    checkCommandBudget(args)
    return {
      output: frames ? 'frames' : 'pcm', durationMs: outputMs,
      ...(frames ? { width: width!, height: height!, fps: fps!, frameRate: frameRate!, ...(frames.tailFrom !== undefined ? { tailFrom: frames.tailFrom } : {}) } : {}),
      cwd, args, files, copies,
    }
  }
  const args = [
    ...(visualOutput ? encoder!.inputArgs ?? [] : []),
    ...inputs.flatMap(input => [...input.decoder, '-i', relative(cwd, input.path) || input.path]),
    '-/filter_complex', 'filter.txt',
    ...(visualOutput ? ['-map', '[video]', '-c:v', encoder!.name, ...encoder!.args] : ['-vn']),
    '-map', '[audio]', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-t', seconds(outputMs), '-movflags', '+faststart',
  ]
  checkCommandBudget(args)
  return { ...base, mode: 'encode', cwd, args, files, copies }
}

/**
 * Select composite frames by index in one ordered pass. The composite runs on AV_TIME_BASE, where setpts=N would be
 * microseconds that image2 rounds away, so the time base becomes one frame first and each frame's pts is its index.
 * FFmpeg 9 would also name the frames by index without it, by choosing 1/fps as the encoder time base; the sink sets
 * the pts itself so file names never depend on that choice.
 * How many frames the last instant of a program yields is not known in advance (a short black base can end a frame
 * early), so when a requested frame lies within the last second, every frame from a second before it is written too
 * and the caller takes the last one that exists. The window reaches one frame further back than the planned count
 * says, because that count is exactly what can come out one short.
 */
function frameSink(sink: Extract<TimelineInspectSink, { kind: 'frames' }>, durationMs: number, fps: number, frameRate: string) {
  const program = programFrames(durationMs, fps)
  const wanted = [...new Set(sink.frames)].sort((a, b) => a - b)
  if (!wanted.length || wanted.length > INSPECT_MAX_FRAMES) invalid('inspect_frames', `Select between 1 and ${INSPECT_MAX_FRAMES} frames`)
  if (wanted.some(frame => !Number.isInteger(frame) || frame < 0 || frame >= program)) invalid('range_outside', 'A selected frame lies outside the timeline')
  if (!Number.isInteger(sink.maxSide) || sink.maxSide < 2) invalid('inspect_frames', 'The frame size bound must be an integer of at least 2')
  const last = wanted.at(-1)!
  const window = Math.ceil(fps)
  const tailFrom = last >= program - window - 1 ? Math.max(0, last - window) : undefined
  const terms = [...wanted.filter(frame => tailFrom === undefined || frame < tailFrom).map(frame => `eq(n\\,${frame})`), ...(tailFrom !== undefined ? [`gte(n\\,${tailFrom})`] : [])]
  const [num, den = '1'] = frameRate.split('/')
  const bound = `${sink.maxSide}`
  return {
    tailFrom,
    filter: `settb=${den}/${num},setpts=N,trim=end_frame=${last + 1},select='${terms.join('+')}',scale=w='min(iw\\,${bound})':h='min(ih\\,${bound})':force_original_aspect_ratio=decrease`,
  }
}

/** Probe only the first visual and audio streams, matching ffmpeg's explicit stream maps. */
export async function probeTimelineSource(path: string, opts: { ffprobePath?: string; signal?: AbortSignal; spawn?: ToolSpawner } = {}): Promise<ProbedStreams> {
  const ffprobe = opts.ffprobePath ?? 'ffprobe'
  if (opts.signal?.aborted) throw abortError(opts.signal)
  try {
    const { stdout } = await captureTool('ffprobe', ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path], probeAccess(path, !!opts.spawn), opts.spawn, opts.signal)
    type Stream = AlphaStream & { codec_type?: string; codec_name?: string; width?: number; height?: number; pix_fmt?: string; avg_frame_rate?: string; r_frame_rate?: string; nb_frames?: string; time_base?: string; sample_rate?: string; channels?: number; channel_layout?: string; duration?: string; disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[]; codec_tag_string?: string; tags?: { timecode?: string } }
    const info = JSON.parse(stdout) as { streams?: Stream[]; format?: { duration?: string; tags?: { timecode?: string; major_brand?: string } } }
    const v = info.streams?.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic)
    const a = info.streams?.find(stream => stream.codec_type === 'audio')
    const rotation = v?.side_data_list?.find(data => data.rotation !== undefined)?.rotation ?? 0
    const swapped = Math.abs(rotation % 180) === 90
    // -show_streams and -show_format already print every tags object, so no second probe is needed for timecode
    const tmcd = info.streams?.find(stream => stream.codec_tag_string === 'tmcd' && stream.tags?.timecode !== undefined)
    const timecodes = ([['video', v?.tags?.timecode], ['tmcd', tmcd?.tags?.timecode], ['format', info.format?.tags?.timecode]] as const)
      .filter((entry): entry is readonly ['video' | 'tmcd' | 'format', string] => typeof entry[1] === 'string' && entry[1].trim() !== '')
      .map(([from, raw]) => ({ from, raw }))
    const durations = [v?.duration, a?.duration, info.format?.duration].map(value => Number(value) * 1000).filter(value => Number.isFinite(value) && value > 0)
    return {
      ...(v ? { video: { codec: v.codec_name ?? '', width: (swapped ? v.height : v.width) ?? 0, height: (swapped ? v.width : v.height) ?? 0, pixelFormat: v.pix_fmt ?? '', hasAlpha: streamHasAlpha(v), frameRate: fpsValue(v.avg_frame_rate ?? '') > 0 ? v.avg_frame_rate! : v.r_frame_rate ?? '', timeBase: v.time_base ?? '', ...(rotation ? { rotation } : {}), ...(v.nb_frames !== undefined && /^\d+$/.test(v.nb_frames) ? { frames: Number(v.nb_frames) } : {}) } } : {}),
      ...(a ? { audio: { codec: a.codec_name ?? '', sampleRate: Number(a.sample_rate), channels: a.channels ?? 0, channelLayout: a.channel_layout ?? '', timeBase: a.time_base ?? '' } } : {}),
      ...(durations.length ? { probedDurationMs: durations[0]! } : {}),
      ...(v?.nb_frames !== undefined && /^\d+$/.test(v.nb_frames) && v.avg_frame_rate === v.r_frame_rate ? { frameCountExact: true } : {}),
      ...(timecodes.length ? { timecodes } : {}),
      ...(info.format?.tags?.major_brand ? { majorBrand: info.format.tags.major_brand.trim() } : {}),
    }
  } catch (error) {
    if (opts.signal?.aborted) throw abortError(opts.signal)
    throw VisError.of('unavailable', 'timeline.probe_failed', { tool: ffprobe }, `Cannot probe timeline source: ${tool(error, ffprobe)}`)
  }
}

/**
 * Everything a render needs before planning: ffmpeg 7+, the ASS filter when the picture has text, and one probe per
 * distinct source file. Export and inspection share it; probe lets a caller reuse results it already holds.
 */
export async function prepareTimelineRender(doc: TimelineDoc, sources: ReadonlyMap<string, TimelineSource>, opts: {
  audioOnly?: boolean | undefined
  spawn?: ToolSpawner | undefined
  ffmpegPath?: string | undefined
  ffprobePath?: string | undefined
  signal: AbortSignal
  probe?: typeof probeTimelineSource | undefined
}): Promise<{ ffmpeg: string; parsed: { data: TimelineDoc }; probed: Map<string, TimelineSource & ProbedStreams>; paths: string[] }> {
  const { signal } = opts
  const ffmpeg = opts.ffmpegPath && /[/\\]/.test(opts.ffmpegPath) ? resolve(opts.ffmpegPath) : opts.ffmpegPath ?? 'ffmpeg'
  if (signal.aborted) throw abortError(signal)
  await requireFfmpeg7(ffmpeg, opts.spawn)
  if (signal.aborted) throw abortError(signal)
  const parsed = TimelineDoc.safeParse(doc)
  if (!parsed.success) invalid('invalid_doc', 'The timeline document is invalid')
  if (!opts.audioOnly && visibleTextTracks(parsed.data).length && !(await detectAssFilter(ffmpeg, opts.spawn))) {
    throw VisError.of('unavailable', 'media.captions_unavailable', {}, 'This ffmpeg executable does not provide the ASS caption filter')
  }
  const probed = new Map<string, Source>()
  const paths = new Map<string, ProbedStreams>()
  for (const clip of parsed.data.tracks.flatMap(track => track.clips)) {
    const source = sources.get(clip.source.assetVersionId)
    if (!source) invalid('source_missing', 'A referenced asset version has no registered source')
    const path = resolve(source.path)
    let streams = paths.get(path)
    if (!streams) {
      streams = await (opts.probe ?? probeTimelineSource)(path, { ...(opts.ffprobePath ? { ffprobePath: opts.ffprobePath } : {}), ...(opts.spawn ? { spawn: opts.spawn } : {}), signal })
      paths.set(path, streams)
    }
    probed.set(clip.source.assetVersionId, { ...source, ...streams })
  }
  return { ffmpeg, parsed: { data: parsed.data }, probed, paths: [...paths.keys()] }
}

/**
 * Write a compiled plan into its temporary directory and resolve its arguments there, for export and inspection
 * alike. With a launcher, inputs, generated files and fonts are declared to it, and file operands embedded in the
 * graph (the caption script and fonts) get the same mapping as its argv. The caller adds the output and runs ffmpeg
 * in the returned cwd; outputDir declares where that output may be written when it is not the staging directory.
 */
export async function stageTimelinePlan(
  plan: { args: string[]; files: { name: string; content: string }[]; copies: { name: string; path: string }[]; cwd?: string | undefined; mode?: TimelinePlan['mode'] },
  dir: string,
  opts: { sourcePaths: string[]; spawn?: ToolSpawner; timeoutMs: number; maxOutputBytes: number; outputDir?: string },
): Promise<{ args: string[]; cwd: string | undefined; launch: ToolLaunch | undefined }> {
  const captions = plan.files.some(file => file.name === 'captions.ass')
  const launch = opts.spawn && { spawn: opts.spawn, access: {
    inputs: [...opts.sourcePaths, ...plan.files.map(f => join(dir, f.name)), ...plan.copies.map(f => join(dir, f.name))],
    ...(captions ? { fontsDir: join(dir, 'fonts') } : {}),
    outputDir: opts.outputDir ?? dir, timeoutMs: opts.timeoutMs, maxOutputBytes: opts.maxOutputBytes,
  } }
  for (const file of plan.files) {
    let content = file.content
    if (file.name === 'filter.txt' && launch?.access.fontsDir && launch.spawn.mapInputPath) {
      // File operands embedded in the generated graph need the same mapping as the launcher's argv.
      const script = launch.spawn.mapInputPath(join(dir, 'captions.ass'), launch.access)
      const fonts = launch.spawn.mapInputPath(launch.access.fontsDir, launch.access)
      content = content.replace(localCaptionFilter, () => captionFilter(script, fonts))
    }
    await writeFile(join(dir, file.name), content, 'utf8')
  }
  for (const copy of plan.copies) {
    await mkdir(dirname(join(dir, copy.name)), { recursive: true })
    await copyFile(copy.path, join(dir, copy.name))
  }
  const args = plan.args.map((arg, index) => {
    if (plan.args[index - 1] === '-/filter_complex' || (plan.mode === 'copy' && plan.args[index - 1] === '-i')) return join(dir, arg)
    if ((captions || opts.spawn) && plan.args[index - 1] === '-i') return resolve(plan.cwd ?? process.cwd(), arg)
    return arg
  })
  return { args, cwd: captions ? dir : plan.cwd, launch: launch || undefined }
}

export type RenderedTimeline = {
  path: string
  kind: 'video' | 'audio'
  mime: string
  width?: number
  height?: number
  durationMs: number
  fps?: number
  mode: TimelinePlan['mode']
  dispose(): Promise<void>
}

export async function renderTimeline(doc: TimelineDoc, sources: ReadonlyMap<string, TimelineSource>, opts: TimelineRenderOptions & {
  encoder: VideoEncoder
  fonts?: CaptionFonts
  spawn?: ToolSpawner
  plan?: 'encode-only'
  /** Issue #35: render only this window of the timeline; absent renders [0, duration] */
  range?: TimelineExportRange
  timeoutMs?: number
  ffmpegPath?: string
  ffprobePath?: string
  signal?: AbortSignal
  onProgress?: (progress: number) => void
  /** RFC 0058 1.4: reuse probe results the caller already holds (prepareTimelineRender), so no source is probed twice */
  probe?: typeof probeTimelineSource
}): Promise<RenderedTimeline> {
  const signal = opts.signal ?? new AbortController().signal
  const { ffmpeg, parsed, probed, paths } = await prepareTimelineRender(doc, sources, { ...opts, signal })
  let encoder = opts.encoder
  let plan = planTimelineRender(parsed.data, probed, opts)
  const softwareEncoders = ['libx264', 'libopenh264']
  const exec: EncoderRunner = (exe, args, { timeoutMs }) => captureTool('ffmpeg', exe, args, { inputs: [], timeoutMs, maxOutputBytes: 1024 ** 2 }, opts.spawn, signal)
  const runner = opts.spawn ? { exec } : {}
  const output = plan.output === 'video' ? { width: plan.width!, height: plan.height!, fps: plan.fps! } : undefined
  if (plan.mode === 'encode' && encoder.hardware && output) {
    // A generic capability probe cannot establish the minimum/maximum frame limits of this device.
    const compatible = await detectVideoEncoder({ ffmpegPath: ffmpeg, priority: [encoder.name, ...softwareEncoders], output, ...runner })
    if (signal.aborted) throw abortError(signal)
    if (compatible.name !== encoder.name) {
      encoder = compatible
      plan = planTimelineRender(parsed.data, probed, { ...opts, encoder })
    }
  }
  const dir = await makeTempDir('vis-timeline-')
  const dispose = () => rm(dir, { recursive: true, force: true })
  try {
    const path = join(dir, `output.${plan.ext}`)
    let progress = 0
    let attempts = 0
    const run = async () => {
      const { args, cwd, launch } = await stageTimelinePlan(plan, dir, { sourcePaths: paths, ...(opts.spawn ? { spawn: opts.spawn } : {}), timeoutMs: opts.timeoutMs ?? 600_000, maxOutputBytes: 2 ** 31 })
      checkCommandBudget([...args, path], ffmpeg)
      attempts++
      await runMedia(ffmpeg, ['-v', 'error', '-nostdin', '-progress', 'pipe:1', '-nostats', ...args, '-y', path], {
        signal,
        ...(launch ? { launch } : {}),
        ...(cwd ? { cwd } : {}),
        onTime(ms) {
          progress = Math.max(progress, Math.min(1, ms / plan.durationMs))
          opts.onProgress?.(progress)
        },
      })
    }
    opts.onProgress?.(0)
    try { await run() }
    catch (error) {
      if (signal.aborted || !encoder.hardware || plan.mode !== 'encode' || !output) throw error
      // runMedia waits for close: the failed output is unlocked before -y replaces it on Windows.
      console.warn(`[timeline.export] encoder=${encoder.name} failed; retrying with software at ${output.width}x${output.height}`)
      encoder = await detectVideoEncoder({ ffmpegPath: ffmpeg, priority: softwareEncoders, output, ...runner })
      if (signal.aborted) throw abortError(signal)
      plan = planTimelineRender(parsed.data, probed, { ...opts, encoder })
      await run()
    }
    if (signal.aborted) throw abortError(signal)
    // Copy mode preserves real source lengths, which can differ from the document within its rounding allowance.
    const rendered = await probeTimelineSource(path, { ...opts, signal })
    // A video export without a single picture frame is a broken file, never a result (issue #35 F3)
    if (plan.output === 'video' && (!rendered.video || rendered.video.frames === 0)) {
      throw VisError.of('unavailable', 'timeline.empty_output', {}, 'The export produced no video frames')
    }
    const fps = plan.output === 'video' ? videoFrameRate(rendered.video?.frameRate) : undefined
    console.info(`[timeline.export] mode=${plan.mode} encoder=${plan.mode === 'copy' ? 'copy' : plan.output === 'audio' ? 'aac' : encoder.name} quality=${opts.quality ?? 'standard'}${opts.audioOnly ? ' audioOnly' : ''} attempts=${attempts}`)
    opts.onProgress?.(1)
    return { path, kind: plan.output, mime: plan.output === 'video' ? 'video/mp4' : 'audio/mp4', ...(plan.width ? { width: plan.width, height: plan.height! } : {}), ...(fps !== undefined ? { fps } : {}), durationMs: Math.round(rendered.probedDurationMs ?? plan.durationMs), mode: plan.mode, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}
