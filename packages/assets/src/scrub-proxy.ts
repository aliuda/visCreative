import { basename, dirname, resolve } from 'node:path'
import { scrubSourceMs } from '@vis/protocol'
import { captureTool } from './tool-spawner'
import { streamHasAlpha, type AlphaStream } from './alpha'
import { abortError, mediaError, tool } from './media'
import { intraArgs } from './encoders'
import type { VideoEncoder } from './video-encoder'

/**
 * Scrub proxies (edit-perf Phase 2): silent all-intra H.264 files the timeline preview seeks while the author drags the
 * playhead. They are a local cache, never assets. Thresholds and reservations come from the Windows measurements of
 * 2026-12-19 (packaged NVENC and OpenH264, 14 real and synthetic sources).
 */
export const SCRUB_RECIPE = 1
/** No reservation was measured above 1080, so larger pictures scrub at 1080 */
export const SCRUB_BUCKETS = [540, 720, 1080] as const
/** Longest keyframe gap that still seeks fast: the slowest fast phone measured 1.067 s, the fastest slow GOP 2 s */
export const SCRUB_MAX_FAST_GOP_S = 1.1
export const SCRUB_SLOW_MBPS = 30
export const SCRUB_SLOW_CODED_HEIGHT = 1440
/** Reserved MB per minute of output: measured maxima plus about 20%, per encoder family and bucket */
const RESERVE_MB_PER_MIN: Record<'nvenc' | 'other', Record<number, number>> = {
  nvenc: { 540: 150, 720: 150, 1080: 375 },
  other: { 540: 325, 720: 375, 1080: 375 },
}
/** Stage threads requested per job (decode, filters, encode); a starting configuration, not a process cap */
const STAGE_THREADS = '4'

type Probed = AlphaStream & {
  index: number; codec_type?: string; width?: number; height?: number; sample_aspect_ratio?: string; duration?: string; start_time?: string
  color_transfer?: string; color_primaries?: string; color_space?: string; color_range?: string
  disposition?: { attached_pic?: number }; side_data_list?: { rotation?: number }[]
}

export type ScrubStream = {
  index: number
  /** Coded size, before autorotation */
  width: number
  height: number
  /** Upright display size, SAR applied */
  displayWidth: number
  displayHeight: number
  durationMs: number
  /** Where the video stream ends in source time (its start plus duration), never past the original's end: a delayed or
   * shorter video stream ends before the container */
  endMs: number
  /** Format start time; ffmpeg's -ss counts from it, while packet times and the preview's currentTime do not */
  startS: number
  pixFmt: string
  transfer?: string
  primaries?: string
  matrix?: string
  range?: string
  alpha: boolean
}

/** Packet times are presentation seconds as ffprobe reports them, which is what the preview's frame callbacks report */
export type ScrubPacket = { pts: number; duration: number; size: number; key: boolean }

type ProbeOptions = { ffmpegPath?: string; ffprobePath?: string; signal?: AbortSignal }

function ffprobePath(opts: ProbeOptions) {
  const ffmpeg = opts.ffmpegPath ?? 'ffmpeg'
  const name = /\.exe$/i.test(ffmpeg) ? 'ffprobe.exe' : 'ffprobe'
  return opts.ffprobePath ?? (basename(ffmpeg) === ffmpeg ? name : resolve(dirname(ffmpeg), name))
}

async function capture(path: string, args: string[], opts: ProbeOptions, maxOutputBytes: number) {
  if (opts.signal?.aborted) throw abortError(opts.signal)
  const ffprobe = ffprobePath(opts)
  try {
    return (await captureTool('ffprobe', ffprobe, ['-v', 'error', ...args, path], { inputs: [path], timeoutMs: 120_000, maxOutputBytes }, undefined, opts.signal)).stdout
  } catch (error) {
    if (opts.signal?.aborted) throw abortError(opts.signal)
    throw mediaError('unavailable', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'media.tool_missing' : 'media.process_failed', `Cannot probe local media: ${tool(error, ffprobe)}`)
  }
}

/** The first non-cover video stream, or undefined when there is none */
export async function probeScrubStream(path: string, opts: ProbeOptions = {}): Promise<ScrubStream | undefined> {
  const stdout = await capture(path, [
    '-show_entries', 'stream=index,codec_type,codec_name,pix_fmt,width,height,sample_aspect_ratio,duration,start_time,color_transfer,color_primaries,color_space,color_range:stream_tags=alpha_mode:stream_disposition=attached_pic:stream_side_data=rotation:format=duration,start_time',
    '-of', 'json',
  ], opts, 4 * 1024 ** 2)
  const info = JSON.parse(stdout) as { streams?: Probed[]; format?: { duration?: string; start_time?: string } }
  const video = info.streams?.find(stream => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1)
  if (!video?.width || !video.height) return undefined
  const seconds = [video.duration, info.format?.duration].map(Number).find(value => Number.isFinite(value) && value > 0)
  const rotation = video.side_data_list?.find(data => data.rotation !== undefined)?.rotation ?? 0
  const [sarWidth = 1, sarHeight = 1] = (video.sample_aspect_ratio ?? '1:1').split(':').map(Number)
  const sar = sarWidth > 0 && sarHeight > 0 && Number.isFinite(sarWidth / sarHeight) ? sarWidth / sarHeight : 1
  const swapped = Math.abs(rotation % 180) === 90
  const tag = (value?: string) => value && value !== 'unknown' ? value : undefined
  const start = Number(info.format?.start_time)
  const formatStart = Number.isFinite(start) ? start : 0
  const formatEnd = Number(info.format?.duration) > 0 ? formatStart + Number(info.format!.duration) : undefined
  const videoStart = Number(video.start_time)
  const videoEnd = Number(video.duration) > 0 ? (Number.isFinite(videoStart) ? videoStart : formatStart) + Number(video.duration) : undefined
  const end = videoEnd === undefined ? formatEnd : formatEnd === undefined ? videoEnd : Math.min(videoEnd, formatEnd)
  return {
    index: video.index, width: video.width, height: video.height,
    displayWidth: swapped ? video.height : video.width * sar, displayHeight: swapped ? video.width * sar : video.height,
    durationMs: seconds ? seconds * 1000 : 0, endMs: end ? end * 1000 : 0, startS: formatStart, pixFmt: video.pix_fmt ?? '',
    ...(tag(video.color_transfer) ? { transfer: video.color_transfer } : {}),
    ...(tag(video.color_primaries) ? { primaries: video.color_primaries } : {}),
    ...(tag(video.color_space) ? { matrix: video.color_space } : {}),
    ...(tag(video.color_range) ? { range: video.color_range } : {}),
    alpha: streamHasAlpha(video),
  }
}

/**
 * Video packets from the key at or before `fromS` up to `toS`, sorted by presentation time. Reads packets only and
 * decodes nothing.
 */
export async function probeScrubPackets(path: string, stream: Pick<ScrubStream, 'index'>, fromS: number, toS: number, opts: ProbeOptions = {}): Promise<ScrubPacket[]> {
  const stdout = await capture(path, [
    '-select_streams', String(stream.index), '-read_intervals', `${Math.max(0, fromS).toFixed(6)}%${toS.toFixed(6)}`,
    '-show_entries', 'packet=pts_time,duration_time,size,flags', '-of', 'compact=p=0',
  ], opts, 64 * 1024 ** 2)
  const packets: ScrubPacket[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const fields = Object.fromEntries(line.split('|').map(field => field.split('=') as [string, string]))
    const pts = Number(fields.pts_time)
    if (!line || !Number.isFinite(pts)) continue
    const duration = Number(fields.duration_time)
    packets.push({ pts, duration: Number.isFinite(duration) ? duration : 0, size: Number(fields.size) || 0, key: (fields.flags ?? '').startsWith('K') })
  }
  return packets.sort((a, b) => a.pts - b.pts)
}

/** Seconds past the used range read to find the next key; a gap longer than this is slow anyway */
export const SCRUB_KEY_LOOKAHEAD_S = 2

/**
 * Whether native seeking of these packets is predicted slow. Keys are bracketed: from the key at or before `fromS` to
 * the first key at or after `toS`. Without a later key in the read, the last key to the end of what was read (EOF or
 * the lookahead) is a lower bound, so one key in a short trim is never taken as a short GOP. All-key streams seek a
 * single frame and are not classified.
 */
export function classifyScrub(packets: readonly ScrubPacket[], fromS: number, toS: number, codedHeight: number): 'fast' | 'slow' {
  if (packets.length && packets.every(packet => packet.key)) return 'fast'
  if (codedHeight > SCRUB_SLOW_CODED_HEIGHT) return 'slow'
  if (!packets.length) return 'fast'
  const keys = packets.filter(packet => packet.key)
  const before = keys.findLast(key => key.pts <= fromS + 1e-6) ?? keys[0]
  const after = keys.find(key => key.pts >= toS - 1e-6)
  const last = packets.at(-1)!
  const end = after ? after.pts : last.pts + last.duration
  const inside = before ? keys.filter(key => key.pts >= before.pts && key.pts <= end) : []
  // Whole microseconds, the precision ffprobe prints: float subtraction would put an exact 1.10 s gap just over the limit
  const micros = (a: number, b: number) => Math.round(a * 1e6) - Math.round(b * 1e6)
  let gap = before ? 0 : micros(end, packets[0]!.pts)
  for (let i = 1; i < inside.length; i++) gap = Math.max(gap, micros(inside[i]!.pts, inside[i - 1]!.pts))
  if (!after && inside.length) gap = Math.max(gap, micros(end, inside.at(-1)!.pts))
  const start = before?.pts ?? packets[0]!.pts
  const span = end - start
  const bytes = packets.filter(packet => packet.pts >= start && packet.pts < end).reduce((sum, packet) => sum + packet.size, 0)
  const mbps = span > 0 ? bytes * 8 / span / 1e6 : 0
  return gap > Math.round(SCRUB_MAX_FAST_GOP_S * 1e6) || mbps >= SCRUB_SLOW_MBPS ? 'slow' : 'fast'
}

const SDR_TRANSFERS = new Set(['bt709', 'smpte170m', 'bt470m', 'bt470bg', 'gamma22', 'gamma28', 'iec61966-2-1', 'bt2020-10', 'bt2020-12'])
const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67'])
const PRIMARIES = new Set(['bt709', 'smpte170m', 'bt470bg', 'bt470m', 'bt2020'])
const MATRICES = new Set(['bt709', 'smpte170m', 'bt470bg', 'bt2020nc'])

export const isHdr = (stream: Pick<ScrubStream, 'transfer'>) => HDR_TRANSFERS.has(stream.transfer ?? '')

/**
 * Whether the recipe can convert this stream to an 8-bit BT.709 picture. 8- and 10-bit SDR can. PQ and HLG go through
 * the LUT, which is off by default until it is validated on real HLG footage (native scale clips highlights). Alpha,
 * unknown durations and colour signalling the recipe does not know stay on the original.
 */
export function proxyable(stream: ScrubStream, opts: { hdr?: boolean } = {}): boolean {
  if (stream.alpha || !(stream.durationMs > 0)) return false
  if (stream.transfer && !SDR_TRANSFERS.has(stream.transfer) && !(opts.hdr && HDR_TRANSFERS.has(stream.transfer))) return false
  if (stream.primaries && !PRIMARIES.has(stream.primaries)) return false
  if (stream.matrix && !MATRICES.has(stream.matrix)) return false
  return true
}

/**
 * Output size: the smallest bucket at least as tall as the requested device pixels (1080 at most), never taller than
 * the upright source, even on both sides, with the width from the SAR-applied display aspect rather than scale=-2.
 */
export function scrubSize(stream: Pick<ScrubStream, 'displayWidth' | 'displayHeight'>, requestedHeight: number) {
  const bucket = SCRUB_BUCKETS.find(bucket => bucket >= requestedHeight) ?? SCRUB_BUCKETS.at(-1)!
  const height = Math.max(2, Math.floor(Math.min(bucket, stream.displayHeight) / 2) * 2)
  const width = Math.max(2, Math.round(stream.displayWidth * height / stream.displayHeight / 2) * 2)
  return { width, height }
}

/** Bytes to reserve for `durationMs` of output at this height, by the measured reservations */
export function scrubEstimateBytes(encoder: string, height: number, durationMs: number) {
  const table = RESERVE_MB_PER_MIN[encoder === 'h264_nvenc' ? 'nvenc' : 'other']
  const perMinute = table[SCRUB_BUCKETS.find(bucket => bucket >= height) ?? 1080]!
  return Math.ceil(perMinute * 1e6 * Math.max(1, durationMs) / 60_000)
}

/**
 * A BT.2020 PQ or HLG to BT.709 33-point cube, as measured: inverse transfer (HLG at 1000 nits with system gamma 1.2),
 * linear BT.2020 to BT.709, peak-channel compression with a 130-nit knee normalized at the peak, Rec.709 encoding. A
 * test curve for a scrub picture, not an approved rendering transform.
 */
export function scrubLut(transfer: 'smpte2084' | 'arib-std-b67'): string {
  const hlg = transfer === 'arib-std-b67'
  const eotf = (v: number) => {
    if (hlg) {
      const scene = v <= 0.5 ? v * v / 3 : (Math.exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12
      return 1000 * scene ** 1.2
    }
    const p = v ** (32 / 2523)
    return 10000 * (Math.max(p - 3424 / 4096, 0) / (2413 / 128 - 2392 / 128 * p)) ** (16384 / 2610)
  }
  const encode = (x: number) => { const c = Math.max(0, Math.min(1, x)); return c < 0.018 ? 4.5 * c : 1.099 * c ** 0.45 - 0.099 }
  const axis = Array.from({ length: 33 }, (_, i) => eotf(i / 32))
  const peakNits = axis.at(-1)!
  const lines = ['LUT_3D_SIZE 33']
  for (const b of axis) for (const g of axis) for (const r of axis) {
    const rgb = [1.660491 * r - 0.587641 * g - 0.07285 * b, -0.12455 * r + 1.1329 * g - 0.00835 * b, -0.01815 * r - 0.10058 * g + 1.11873 * b]
    const scale = (1 + 130 / peakNits) / (130 + Math.max(...rgb))
    lines.push(rgb.map(value => encode(value * scale).toFixed(7)).join(' '))
  }
  return `${lines.join('\n')}\n`
}

export const scrubLutName = (transfer: 'smpte2084' | 'arib-std-b67') => `${transfer === 'arib-std-b67' ? 'hlg' : 'pq'}-r${SCRUB_RECIPE}.cube`

/**
 * ffmpeg arguments for one proxy. Accurate input seek, the demux time base and passthrough keep every frame start
 * exact (passthrough alone moved them by up to 8.33 ms); the input is tagged from the probe so untagged media is not
 * guessed differently; HDR goes through the LUT file named relative to the working directory (`cwd`), which keeps
 * Windows drive letters out of the filter string.
 */
export function scrubEncodeArgs(input: { path: string; stream: ScrubStream; rangeStartMs: number; rangeEndMs: number }, output: { path: string; width: number; height: number; maxBytes: number }, encoder: VideoEncoder): string[] {
  const { stream } = input
  const hdr = isHdr(stream)
  const tags = `setparams=color_trc=${stream.transfer ?? 'bt709'}:color_primaries=${stream.primaries ?? (hdr ? 'bt2020' : 'bt709')}:colorspace=${stream.matrix ?? (hdr ? 'bt2020nc' : 'bt709')}:range=${stream.range === 'pc' ? 'pc' : 'tv'}`
  const size = `scale=${output.width}:${output.height}`
  const seek = Math.max(0, input.rangeStartMs / 1000 - stream.startS)
  const filter = hdr
    ? `${tags},${size}:out_range=pc,format=gbrp16le,lut3d=file=${scrubLutName(stream.transfer as 'smpte2084')}:interp=tetrahedral,setparams=color_trc=bt709:color_primaries=bt709:colorspace=gbr:range=pc,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1`
    : `${tags},${size}:out_transfer=bt709:out_primaries=bt709:out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1`
  return [
    '-hide_banner', '-v', 'error', '-nostdin', ...(encoder.inputArgs ?? []), '-threads', STAGE_THREADS,
    '-ss', seek.toFixed(6), '-i', input.path, '-map', `0:${stream.index}`, '-an', '-sn', '-dn',
    '-t', (input.rangeEndMs / 1000 - stream.startS - seek).toFixed(6), '-fps_mode', 'passthrough', '-enc_time_base:v', 'demux',
    '-filter_threads', STAGE_THREADS, '-vf', encoder.filter ? `${filter},${encoder.filter}` : filter,
    '-c:v', encoder.name, ...encoder.args, ...(encoder.args.includes('-bf') ? [] : intraArgs(encoder.name)), '-threads', STAGE_THREADS,
    '-fs', String(output.maxBytes), '-f', 'mp4', '-y', output.path,
  ]
}

/**
 * The proxy's packets checked against the original's frames in the range: every packet a key, one proxy frame for each
 * original frame at or after rangeStart and before rangeEnd, each starting where the original's does (within half a
 * millisecond, through the same map the player uses). Returns where the proxy starts, or undefined if it is incomplete
 * or moved a frame, which covers a stop at the byte guard.
 */
export function checkScrubProxy(proxy: readonly ScrubPacket[], original: readonly ScrubPacket[], rangeStartMs: number, rangeEndMs: number): { firstMs: number; offsetMs: number } | undefined {
  const expected = original.map(packet => packet.pts * 1000).filter(ms => ms >= rangeStartMs - 1e-3 && ms < rangeEndMs - 1e-3)
  if (!expected.length || proxy.length !== expected.length || !proxy.every(packet => packet.key)) return undefined
  const firstMs = expected[0]!
  const offsetMs = proxy[0]!.pts * 1000 - (firstMs - rangeStartMs)
  const map = { rangeStartMs, offsetMs }
  return proxy.every((packet, i) => Math.abs(scrubSourceMs(map, packet.pts) - expected[i]!) <= 0.5) ? { firstMs, offsetMs } : undefined
}
