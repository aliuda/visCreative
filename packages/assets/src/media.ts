import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { open, readFile, rm } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { VisError } from '@vis/domain'
import { AUDIO_NORMALIZE_DEFAULT_LUFS, LOCAL_OPERATION_PARAMS, MEDIA_TOOL_REQUIREMENTS, operationKind, type LocalOperation, type MediaKind } from '@vis/protocol'
import { probeSvg } from './svg'
import { alphaDecoder, streamHasAlpha, type AlphaStream } from './alpha'
import { videoFrameRate } from './frame-rate'
import { detectVideoEncoder, SOFTWARE_FIRST_H264_ENCODERS, type EncoderRunner } from './encoders'
import { captureTool, killMediaProcess, probeAccess, type ToolLaunch, type ToolSpawner } from './tool-spawner'
import { makeTempDir } from './temp-dir'

const MIME_BY_EXT: Record<string, string> = {
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
}

export type MediaInfo = { kind: MediaKind; mime: string; width?: number; height?: number; durationMs?: number; fps?: number; hasAlpha?: boolean }
type VideoStream = AlphaStream & { width: number; height: number }
type StreamInfo = { kind: MediaKind; video?: VideoStream; durationMs?: number; fps?: number; hasAudio: boolean; format: string; brand: string }
export type ExtractedFrame = { atMs: number; data: Uint8Array; mime: string; width: number; height: number }
export type MediaRunOptions = { signal?: AbortSignal; onProgress?: (progress: number) => void }
export type ProcessedMedia = { outputs: (MediaInfo & { path: string })[]; dispose(): Promise<void> }
// intervals is optional on the port like in the protocol; the ffmpeg implementation always reports it
export type SilenceAnalysis = { durationMs: number; pointsMs: number[]; intervals?: { startMs: number; endMs: number }[] }

/** Local media processing (ffmpeg / ffprobe); the caller registers the output assets. */
export interface MediaTools {
  readonly paths?: { ffmpegPath?: string; ffprobePath?: string }
  /** expectedMime supplies the known type of an extensionless asset blob. */
  probe(path: string, expectedMime?: string, signal?: AbortSignal): Promise<MediaInfo>
  /** Extract segment midpoints for a count, or explicit millisecond timestamps, with the long side no larger than maxSide. */
  extractFrames(path: string, selection: number | readonly number[], maxSide?: number): Promise<ExtractedFrame[]>
  process(path: string, operation: LocalOperation, params: Record<string, unknown>, opts?: MediaRunOptions): Promise<ProcessedMedia>
  /** firstStream reads the first soundtrack padded to the media length (timeline clips); videos always do. */
  analyzeSilence(path: string, params?: { minSilenceMs?: number; thresholdDb?: number; firstStream?: boolean }, opts?: MediaRunOptions): Promise<SilenceAnalysis>
}

export function mimeOf(path: string): string | undefined {
  return MIME_BY_EXT[extname(path).toLowerCase()]
}

/** Distinguish visuals and audio by streams, not extension; also works for asset blobs. */
async function readStreams(path: string, ffprobe: string, spawn?: ToolSpawner, signal?: AbortSignal): Promise<StreamInfo> {
  let out: string
  try {
    ;({ stdout: out } = await captureTool('ffprobe', ffprobe, ['-v', 'error', '-read_intervals', '%+#1', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,duration,avg_frame_rate,r_frame_rate:stream_tags=alpha_mode:stream_disposition=attached_pic:stream_side_data=rotation:frame_side_data=rotation:format=duration,format_name:format_tags=major_brand', '-of', 'json', path], probeAccess(path, !!spawn), spawn, signal))
  } catch (error) {
    if (signal?.aborted) throw abortError(signal)
    const detail = tool(error, ffprobe)
    throw VisError.of('invalid_params', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'asset.media_probe_tool_missing' : 'asset.media_probe_failed', { tool: ffprobe, detail }, `Cannot read media file: ${detail}`)
  }
  const info = JSON.parse(out) as { streams?: (AlphaStream & { codec_type?: string; width?: number; height?: number; duration?: string; avg_frame_rate?: string; r_frame_rate?: string; disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[] })[]; frames?: { side_data_list?: { rotation?: number }[] }[]; format?: { duration?: string; format_name?: string; tags?: { major_brand?: string } } }
  const video = info.streams?.find(stream => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1)
  const audio = info.streams?.find(stream => stream.codec_type === 'audio')
  if (!video && !audio) throw VisError.of('invalid_params', 'asset.no_media_stream', {}, 'File contains no image, video or audio streams')
  if (video && (!video.width || !video.height)) throw VisError.of('invalid_params', 'asset.dimensions_unreadable', {}, 'Cannot read visual dimensions')
  const duration = [info.format?.duration, audio?.duration, video?.duration].map(Number).find(value => Number.isFinite(value) && value > 0)
  // ffmpeg autorotates before filters; bounds must use the same orientation as browser pixels.
  const rotation = [...(video?.side_data_list ?? []), ...(info.frames?.flatMap(frame => frame.side_data_list ?? []) ?? [])].find(data => data.rotation !== undefined)?.rotation ?? 0
  const swapped = Math.abs(rotation % 180) === 90
  const fps = videoFrameRate(video?.avg_frame_rate, video?.r_frame_rate)
  return {
    kind: video ? (['image2', 'apng', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif'].includes(info.format?.format_name ?? '') ? 'image' : 'video') : 'audio',
    format: info.format?.format_name ?? '', brand: info.format?.tags?.major_brand?.trim() ?? '',
    hasAudio: !!audio,
    ...(video ? { video: { ...video, width: (swapped ? video.height : video.width)!, height: (swapped ? video.width : video.height)! } } : {}),
    ...(duration !== undefined ? { durationMs: Math.round(duration * 1000) } : {}),
    ...(fps !== undefined ? { fps } : {}),
  }
}

function mediaInfo({ kind, video, durationMs, fps }: StreamInfo, mime: string): MediaInfo {
  if (!video) return { kind: 'audio', mime: mime.replace(/^video\//, 'audio/'), ...(durationMs !== undefined ? { durationMs } : {}) }
  return { kind, mime, width: video.width, height: video.height, ...(kind === 'video' ? { hasAlpha: streamHasAlpha(video) } : {}), ...(kind === 'video' && durationMs !== undefined ? { durationMs } : {}), ...(kind === 'video' && fps !== undefined ? { fps } : {}) }
}

async function fileHeader(path: string) {
  const file = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(4096)
    const { bytesRead } = await file.read(buffer)
    return buffer.subarray(0, bytesRead)
  } finally { await file.close() }
}

/** Determine the MIME from the bytes, including files stored under a content hash. */
export async function probeMedia(path: string, kind: MediaKind, opts: { spawn?: ToolSpawner; signal?: AbortSignal } = {}): Promise<MediaInfo> {
  if (kind === 'image' && /^\s*(?:<|$)/u.test((await fileHeader(path)).toString('utf8'))) return probeSvg(path)
  const info = await readStreams(path, 'ffprobe', opts.spawn, opts.signal)
  if (info.kind !== kind) throw mediaError('invalid_params', 'asset.extension_mismatch', 'File content does not match its media kind')
  let mime: string | undefined
  if (kind === 'image') {
    // Hosted inspection accepts only the image demuxers in the shared media-tool fixture.
    const images: Record<string, string> = { png: 'image/png', mjpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
    if (MEDIA_TOOL_REQUIREMENTS.demuxers.includes(info.format)) mime = images[info.video?.codec_name ?? '']
  } else if (info.format.split(',').includes('mov')) {
    mime = kind + (info.brand === 'qt' ? '/quicktime' : '/mp4')
  } else if (kind === 'video' && info.format.split(',').includes('matroska')) {
    // The shared demuxer reports both names. EBML's DocType element identifies WebM.
    const webm = (await fileHeader(path)).includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))
    mime = kind + (webm ? '/webm' : '/x-matroska')
  } else if (kind === 'audio') mime = MIME_BY_EXT['.' + info.format]
  if (typeof mime !== 'string' || !mime.startsWith(kind + '/')) throw mediaError('invalid_params', 'asset.extension_mismatch', 'Unsupported media container or codec')
  return mediaInfo(info, mime)
}

export function createFfmpegMedia(opts: { ffmpegPath?: string; ffprobePath?: string; encoderRunner?: EncoderRunner; spawn?: ToolSpawner } = {}): MediaTools {
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg'
  const ffprobe = opts.ffprobePath ?? 'ffprobe'
  const inspectEncoder: EncoderRunner = (exe, args, { timeoutMs }) => captureTool('ffmpeg', exe, args, { inputs: [], timeoutMs, maxOutputBytes: 1024 ** 2 }, opts.spawn)
  const encoderRunner = opts.spawn ? inspectEncoder : opts.encoderRunner
  const launch = (path: string, output?: string) => ({
    ...(opts.spawn ? { launch: { spawn: opts.spawn, access: { inputs: [path], ...(output ? { outputDir: dirname(output) } : {}), timeoutMs: 600_000, maxOutputBytes: 2 ** 31 } } } : {}),
  })

  const streams = (path: string, signal?: AbortSignal) => readStreams(path, ffprobe, opts.spawn, signal)
  async function probe(path: string, expectedMime?: string, signal?: AbortSignal): Promise<MediaInfo> {
    const mime = mimeOf(path) ?? expectedMime
    if (!mime) throw VisError.of('invalid_params', 'asset.unsupported_extension', { extension: extname(path) }, `Unsupported file type: ${extname(path) || '(no extension)'}`)
    if (mime === 'image/svg+xml') return probeSvg(path)
    const info = await streams(path, signal)
    const { kind } = info
    if ((mime.startsWith('image/') && kind !== 'image') || (mime.startsWith('audio/') && kind !== 'audio') || (mime.startsWith('video/') && kind === 'image')) throw VisError.of('invalid_params', 'asset.extension_mismatch', {}, 'File content does not match its extension')
    return mediaInfo(info, mime)
  }

  return {
    paths: { ffmpegPath: ffmpeg, ffprobePath: ffprobe },
    probe,
    async process(path, operation, params, options = {}) {
      const parsed = LOCAL_OPERATION_PARAMS[operation].safeParse(params)
      if (!parsed.success) throw mediaError('invalid_params', 'media.invalid_params', 'Invalid local operation parameters')
      const signal = options.signal ?? new AbortController().signal
      const info = await streams(path, signal)
      if (info.kind !== operationKind(operation)) throw mediaError('invalid_params', 'media.kind_mismatch', 'The source media kind does not match the operation')
      const decoder = info.video ? alphaDecoder(info.video) : []
      const durationMs = info.durationMs ?? 0
      const p = parsed.data as Record<string, any>
      const range = (start: number, end: number) => {
        if (!durationMs || start < 0 || end > durationMs || start >= end) throw mediaError('invalid_params', 'media.time_out_of_bounds', 'The time range must be within the source duration')
      }
      const plans: { args: string[]; ext: string; durationMs?: number }[] = []
      const seconds = (ms: number) => (ms / 1000).toFixed(3)
      const crop = (x: number, y: number, w: number, h: number) => plans.push({ args: [...decoder, '-i', path, '-vf', `crop=${w}:${h}:${x}:${y}:exact=1`, '-frames:v', '1'], ext: 'png' })
      const trim = async (start: number, end: number, video: boolean) => {
        range(start, end)
        const encoder = video ? await detectVideoEncoder({ ffmpegPath: ffmpeg, priority: SOFTWARE_FIRST_H264_ENCODERS, ...(encoderRunner ? { exec: encoderRunner } : {}) }) : undefined
        plans.push({ args: [...(encoder?.inputArgs ?? []), ...decoder, '-i', path, '-ss', seconds(start), '-t', seconds(end - start), ...(video ? ['-map', '0:v:0', '-map', '0:a?', ...(encoder!.filter ? ['-vf', encoder!.filter] : []), '-c:v', encoder!.name, ...encoder!.args, '-c:a', 'aac'] : ['-vn', '-c:a', 'pcm_s16le'])], ext: video ? 'mp4' : 'wav', durationMs: end - start })
      }
      const clampEnd = (end: number) => end > durationMs && end <= durationMs + 50 ? durationMs : end
      switch (operation) {
        case 'image.crop': {
          if (p.x + p.w > info.video!.width || p.y + p.h > info.video!.height) throw mediaError('invalid_params', 'media.crop_out_of_bounds', 'The crop rectangle must fit within the source image')
          crop(p.x, p.y, p.w, p.h)
          break
        }
        case 'image.gridSplit': {
          const { width, height } = info.video!
          if (width < p.cols || height < p.rows) throw mediaError('invalid_params', 'media.grid_too_small', 'The image must have at least one pixel per grid cell')
          for (let row = 0; row < p.rows; row++) for (let col = 0; col < p.cols; col++) {
            const x = Math.floor(col * width / p.cols)
            const y = Math.floor(row * height / p.rows)
            crop(x, y, Math.floor((col + 1) * width / p.cols) - x, Math.floor((row + 1) * height / p.rows) - y)
          }
          break
        }
        case 'video.trim': await trim(p.startMs, clampEnd(p.endMs), true); break
        case 'audio.trim': await trim(p.startMs, clampEnd(p.endMs), false); break
        case 'video.frame': {
          const atMs = clampEnd(p.atMs)
          if (!durationMs || atMs > durationMs) throw mediaError('invalid_params', 'media.time_out_of_bounds', 'The frame time must be within the source duration')
          // End-of-clip seeks may land after the final frame PTS. Decode the final segment and retain its last frame.
          plans.push({ args: atMs === durationMs
            ? ['-sseof', seconds(-Math.min(durationMs, 2000)), ...decoder, '-i', path, '-an', '-update', '1', '-fps_mode', 'passthrough']
            : ['-ss', seconds(atMs), ...decoder, '-i', path, '-frames:v', '1'], ext: 'png' })
          break
        }
        case 'video.exportMov': {
          let encoders: string
          try { ({ stdout: encoders } = await captureTool('ffmpeg', ffmpeg, ['-hide_banner', '-encoders'], { inputs: [], timeoutMs: 30_000, maxOutputBytes: 1024 ** 2 }, opts.spawn, signal)) }
          catch (error) {
            if (signal.aborted) throw abortError(signal)
            throw mediaError('unavailable', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'media.tool_missing' : 'media.process_failed', 'Cannot inspect local media encoders')
          }
          if (!/\bprores_ks\b/.test(encoders)) throw mediaError('unavailable', 'media.prores_encoder_missing', 'This ffmpeg lacks prores_ks; MOV ProRes 4444 export is unavailable')
          plans.push({ args: [...decoder, '-i', path, '-map', '0:v:0', '-map', '0:a?', '-c:v', 'prores_ks', '-profile:v', '4', '-pix_fmt', 'yuva444p10le', '-alpha_bits', '16', '-c:a', 'pcm_s24le'], ext: 'mov', durationMs })
          break
        }
        case 'video.extractAudio':
          if (!info.hasAudio) throw mediaError('invalid_params', 'media.no_audio', 'The video contains no audio stream')
          plans.push({ args: [...decoder, '-i', path, '-vn', '-map', '0:a:0', '-c:a', 'pcm_s16le'], ext: 'wav', durationMs })
          break
        case 'audio.split': {
          const points = [0, ...p.pointsMs as number[], durationMs]
          for (let i = 1; i < points.length; i++) await trim(points[i - 1]!, points[i]!, false)
          break
        }
        case 'audio.speed':
          if (!durationMs) throw mediaError('invalid_params', 'media.duration_missing', 'Cannot read the source duration')
          plans.push({ args: [...decoder, '-i', path, '-vn', '-af', `atempo=${p.rate}`, '-c:a', 'pcm_s16le'], ext: 'wav', durationMs: durationMs / p.rate })
          break
        case 'audio.fade': {
          if (!durationMs) throw mediaError('invalid_params', 'media.duration_missing', 'Cannot read the source duration')
          const fadeInMs = (p.fadeInMs as number | undefined) ?? 0
          const fadeOutMs = (p.fadeOutMs as number | undefined) ?? 0
          if (fadeInMs + fadeOutMs > durationMs) throw mediaError('invalid_params', 'media.time_out_of_bounds', 'The fade durations must fit within the source duration')
          const filters = [
            'asetpts=PTS-STARTPTS',
            ...(fadeInMs > 0 ? [`afade=t=in:st=0:d=${seconds(fadeInMs)}`] : []),
            ...(fadeOutMs > 0 ? [`afade=t=out:st=${seconds(durationMs - fadeOutMs)}:d=${seconds(fadeOutMs)}`] : []),
          ]
          plans.push({ args: [...decoder, '-i', path, '-vn', '-af', filters.join(','), '-c:a', 'pcm_s16le'], ext: 'wav', durationMs })
          break
        }
        case 'audio.gain': {
          if (!durationMs) throw mediaError('invalid_params', 'media.duration_missing', 'Cannot read the source duration')
          const gainDb = Number((p.gainDb as number).toFixed(3))
          plans.push({ args: [...decoder, '-i', path, '-vn', '-af', `volume=${gainDb}dB`, '-c:a', 'pcm_s16le'], ext: 'wav', durationMs })
          break
        }
        case 'audio.normalize': {
          if (!durationMs) throw mediaError('invalid_params', 'media.duration_missing', 'Cannot read the source duration')
          const targetLufs = Number(((p.targetLufs as number | undefined) ?? AUDIO_NORMALIZE_DEFAULT_LUFS).toFixed(2))
          // loudnorm measures 100 ms blocks over a 3 s window and upsamples to 192 kHz; pad, resample back and trim to original length
          const padded = Math.max(3000, Math.ceil(durationMs / 100) * 100)
          const filter = `asetpts=PTS-STARTPTS,apad=whole_dur=${seconds(padded)},loudnorm=I=${targetLufs}:TP=-1.5:LRA=11,aresample=48000,apad,atrim=duration=${seconds(durationMs)}`
          plans.push({ args: [...decoder, '-i', path, '-vn', '-af', filter, '-c:a', 'pcm_s16le'], ext: 'wav', durationMs })
          break
        }
      }
      const dir = await makeTempDir('vis-process-')
      const dispose = () => rm(dir, { recursive: true, force: true })
      try {
        const outputs: ProcessedMedia['outputs'] = []
        for (const [i, plan] of plans.entries()) {
          const file = join(dir, `${i}.${plan.ext}`)
          await runMedia(ffmpeg, ['-v', 'error', '-nostdin', '-progress', 'pipe:1', '-nostats', ...plan.args, '-y', file], {
            signal, ...launch(path, file),
            onTime: ms => options.onProgress?.((i + Math.min(1, ms / (plan.durationMs || 1))) / plans.length),
          })
          // A timestamp after the final frame but before container EOF still refers to the last displayed frame.
          if (operation === 'video.frame' && !existsSync(file)) {
            await runMedia(ffmpeg, ['-v', 'error', '-nostdin', '-sseof', '-1', ...decoder, '-i', path, '-an', '-update', '1', '-fps_mode', 'passthrough', '-y', file], { signal, ...launch(path, file) })
          }
          const outputInfo = await probe(file, undefined, signal)
          outputs.push({ ...outputInfo, path: file })
          options.onProgress?.((i + 1) / plans.length)
        }
        return { outputs, dispose }
      } catch (error) {
        await dispose()
        if (signal.aborted) throw abortError(signal)
        throw error
      }
    },
    async analyzeSilence(path, params = {}, options = {}) {
      const signal = options.signal ?? new AbortController().signal
      const info = await streams(path, signal)
      // Pack C: a video's soundtrack is analyzed like an audio file; image and silent video have nothing to read.
      if (info.kind === 'image' || (info.kind === 'video' && !info.hasAudio)) {
        throw mediaError('invalid_params', info.kind === 'video' ? 'media.no_audio' : 'media.kind_mismatch', info.kind === 'video' ? 'The video contains no audio stream' : 'Silence analysis requires an audio source')
      }
      if (!info.durationMs) throw mediaError('invalid_params', 'media.duration_missing', 'Cannot read the source duration')
      const min = params.minSilenceMs ?? 500
      const threshold = params.thresholdDb ?? -35
      if (!Number.isInteger(min) || min < 100 || min > 5000 || !Number.isFinite(threshold) || threshold < -90 || threshold > -10) throw mediaError('invalid_params', 'media.invalid_params', 'Invalid silence detection parameters')
      const durationMs = info.durationMs
      const detect = `silencedetect=noise=${threshold}dB:d=${min / 1000}`
      // Timeline clips and videos read the first soundtrack, the one export and preview play, padded with silence to
      // the media's length: a soundtrack that ends early is silent for the rest of the picture. An unpinned audio
      // node keeps the original call, FFmpeg's default stream choice and midpoint arithmetic, so audio.split points
      // stay exactly as they were.
      const first = params.firstStream === true || info.kind === 'video'
      const args = first
        ? ['-v', 'info', '-nostdin', '-i', path, '-map', '0:a:0', '-af', `apad=whole_dur=${(durationMs / 1000).toFixed(3)},${detect}`, '-f', 'null', '-']
        : ['-v', 'info', '-nostdin', '-i', path, '-af', detect, '-f', 'null', '-']
      const spans: { start: number; end: number }[] = []
      let start: number | undefined
      const legacyPoints: number[] = []
      let legacyStart: number | undefined
      await runMedia(ffmpeg, args, {
        signal, ...launch(path),
        onLine(line) {
          // silencedetect can print a slightly negative start for silence at the very beginning
          const opening = /silence_start: (-?[\d.]+)/.exec(line)
          if (opening) start = Math.max(0, Number(opening[1]) * 1000)
          const closing = /silence_end: ([\d.]+)/.exec(line)
          if (closing && start !== undefined) {
            spans.push({ start, end: Number(closing[1]) * 1000 })
            start = undefined
          }
          // The original parser, kept verbatim for pointsMs of unpinned audio
          const legacyOpening = /silence_start: ([\d.]+)/.exec(line)
          if (legacyOpening) legacyStart = Number(legacyOpening[1]) * 1000
          if (closing && legacyStart !== undefined) {
            legacyPoints.push(Math.round((legacyStart + Number(closing[1]) * 1000) / 2))
            legacyStart = undefined
          }
        },
      })
      if (start !== undefined) spans.push({ start, end: durationMs })
      if (legacyStart !== undefined) legacyPoints.push(Math.round((legacyStart + durationMs) / 2))
      const pointsMs = first ? spans.map(span => Math.round((span.start + Math.min(span.end, durationMs)) / 2)) : legacyPoints
      const intervals: { startMs: number; endMs: number }[] = []
      for (const span of spans) {
        const startMs = Math.max(0, Math.min(durationMs, Math.round(span.start)))
        const endMs = Math.max(0, Math.min(durationMs, Math.round(span.end)))
        const previous = intervals.at(-1)
        if (endMs <= startMs) continue
        if (previous && startMs <= previous.endMs) previous.endMs = Math.max(previous.endMs, endMs)
        else intervals.push({ startMs, endMs })
      }
      return { durationMs, pointsMs: [...new Set(pointsMs)].filter(ms => ms > 0 && ms < durationMs), intervals }
    },
    async extractFrames(path, selection, maxSide = 1024) {
      const info = await streams(path)
      if (!info.video || !info.durationMs) throw VisError.of('invalid_params', 'asset.frame_source_invalid', {}, 'Frames can only be extracted from videos with a duration')
      const times = typeof selection === 'number'
        ? Array.from({ length: selection }, (_, i) => Math.floor(((i + 0.5) * info.durationMs!) / selection))
        : selection
      if (times.some(atMs => !Number.isInteger(atMs) || atMs < 0 || atMs >= info.durationMs!)) {
        throw VisError.of('invalid_params', 'asset.frame_time_invalid', {}, 'Frame timestamps must be nonnegative milliseconds before the video end')
      }
      const dir = await makeTempDir('vis-frames-')
      try {
        const frames: ExtractedFrame[] = []
        const scale = info.video.width >= info.video.height ? `scale='min(${maxSide},iw)':-2` : `scale=-2:'min(${maxSide},ih)'`
        for (const [i, atMs] of times.entries()) {
          const file = join(dir, `${i}.jpg`)
          try {
            await captureTool('ffmpeg', ffmpeg, ['-v', 'error', '-ss', (atMs / 1000).toFixed(3), ...alphaDecoder(info.video), '-i', path, '-frames:v', '1', '-vf', scale, '-q:v', '3', '-y', file], { inputs: [path], outputDir: dir, timeoutMs: opts.spawn ? 60_000 : 0, maxOutputBytes: 50 * 1024 ** 2 }, opts.spawn)
          } catch (error) {
            const detail = tool(error, ffmpeg)
            throw VisError.of('unavailable', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'asset.frame_tool_missing' : 'asset.frame_extraction_failed', { tool: ffmpeg, detail }, `Frame extraction failed: ${detail}`)
          }
          const data = await readFile(file)
          const size = await streams(file)
          if (!size.video) throw VisError.of('unavailable', 'asset.frame_image_missing', {}, 'Extracted frame has no visual content')
          frames.push({ atMs, data, mime: 'image/jpeg', width: size.video.width, height: size.video.height })
        }
        return frames
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}

export function tool(error: unknown, name: string): string {
  if ((error as { code?: string }).code === 'ENOENT') return `${name} not found; install ffmpeg first`
  const stderr = (error as { stderr?: string }).stderr?.trim()
  return stderr || (error instanceof Error ? error.message : String(error))
}

export function mediaError(code: 'invalid_params' | 'unavailable', reason: string, message: string) {
  return VisError.of(code, reason, {}, message)
}

export function abortError(signal: AbortSignal) {
  if (signal.reason instanceof VisError) return signal.reason
  return mediaError('unavailable', signal.reason?.name === 'TimeoutError' ? 'media.timeout' : 'media.interrupted', 'Local media processing stopped')
}

/** Read both pipes continuously; retain a bounded diagnostic tail and wait for exit before deleting temporary files. */
export function runMedia(executable: string, args: string[], opts: { signal: AbortSignal; cwd?: string; launch?: ToolLaunch; onTime?: (ms: number) => void; onLine?: (line: string) => void; onSpawn?: (child: ChildProcess) => void }): Promise<void> {
  if (opts.signal.aborted) return Promise.reject(abortError(opts.signal))
  return new Promise((resolve, reject) => {
    const child = opts.launch ? opts.launch.spawn('ffmpeg', args, opts.launch.access)
      : spawn(executable, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(opts.cwd ? { cwd: opts.cwd } : {}) })
    opts.onSpawn?.(child)
    let stderr = ''
    let pendingOut = ''
    let pendingErr = ''
    const stop = () => killMediaProcess(child)
    opts.signal.addEventListener('abort', stop, { once: true })
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      pendingOut += chunk
      const lines = pendingOut.split(/\r?\n/)
      pendingOut = lines.pop()!.slice(-65536)
      for (const line of lines) {
        const time = /^out_time_us=(\d+)$/.exec(line)
        if (time) opts.onTime?.(Number(time[1]) / 1000)
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-65536)
      pendingErr += chunk
      const lines = pendingErr.split(/\r?\n/)
      pendingErr = lines.pop()!.slice(-65536)
      for (const line of lines) opts.onLine?.(line)
    })
    child.once('error', error => {
      opts.signal.removeEventListener('abort', stop)
      reject(mediaError('unavailable', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'media.tool_missing' : 'media.process_failed', 'Cannot start local media processing'))
    })
    child.once('close', code => {
      opts.signal.removeEventListener('abort', stop)
      if (opts.signal.aborted) reject(abortError(opts.signal))
      else if (code !== 0) reject(mediaError('unavailable', 'media.process_failed', `Local media processing failed: ${stderr.trim()}`))
      else {
        if (pendingErr) opts.onLine?.(pendingErr)
        resolve()
      }
    })
    if (opts.signal.aborted) stop()
  })
}
