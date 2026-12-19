import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import type { TimelineDoc } from '@vis/protocol'
import { readAssFontFamily } from './font-name'
import { abortError, runMedia } from './media'
import { makeTempDir } from './temp-dir'
import type { CaptionFonts } from './timeline-captions'
import { detectAssFilter, planTimelineInspect, prepareTimelineRender, stageTimelinePlan, type probeTimelineSource, type TimelineSource } from './timeline-render'
import type { ToolSpawner } from './tool-spawner'

// RFC 0058 1.1: the export compiler owns the picture and its clock. Sheets consume those same JPEGs.

export type TimelineFramesOptions = {
  fonts?: CaptionFonts
  /** Composite frame indices as planned (floor(T * fps / 1000)); duplicates are allowed */
  nominalIndices: readonly number[]
  /** Longer side bound, without upscaling (960 for inspection frames) */
  maxSide: number
  /** Directory the JPEG files are written to, named by composite frame index */
  outDir: string
  signal: AbortSignal
  timeoutMs: number
  ffmpegPath?: string
  ffprobePath?: string
  spawn?: ToolSpawner
  /** Reuse probe results the caller already holds, keyed by content */
  probe?: typeof probeTimelineSource
  onProgress?: (progress: number) => void
}

export type TimelineFrames = {
  fps: number
  width: number
  height: number
  /** Every written frame by its real composite index */
  emitted: Map<number, string>
  /** The last frame the program emitted, which a nominal index past the end resolves to */
  lastEmitted: number
}

export type TimelineSheetOptions = {
  columns: number
  /** Longer side bound including the timecode strip (320 for inspection sheets) */
  tileMaxSide: number
  /** Font file for the tile labels */
  uiFontPath: string
  /** Output JPEG path */
  out: string
  signal: AbortSignal
  timeoutMs: number
  ffmpegPath?: string
  spawn?: ToolSpawner
}

const failed = (message: string) => VisError.of('unavailable', 'media.inspect_failed', {}, message)
const executable = (path = 'ffmpeg') => /[/\\]/.test(path) ? resolve(path) : path

/** Read the actual scale result from our baseline MJPEG encoder, without launching a probe per image. */
async function jpegSize(path: string) {
  const bytes = await readFile(path)
  // Skip length-prefixed segments between SOI and the baseline start-of-frame marker.
  for (let i = 2; i + 9 <= bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1]
    if (marker === 0xc0) return { width: bytes.readUInt16BE(i + 7), height: bytes.readUInt16BE(i + 5) }
    if (marker === 0xda) break
    i += 2 + bytes.readUInt16BE(i + 2)
  }
  throw failed('Cannot read the inspection frame size')
}

async function runPicture(plan: Parameters<typeof stageTimelinePlan>[0], sourcePaths: string[], output: string,
  opts: { ffmpeg: string; signal: AbortSignal; timeoutMs: number; spawn?: ToolSpawner; onTime?: (ms: number) => void }) {
  const dir = await makeTempDir('vis-inspect-picture-')
  try {
    const { args, cwd, launch } = await stageTimelinePlan(plan, dir, {
      sourcePaths, outputDir: dirname(output), ...(opts.spawn ? { spawn: opts.spawn } : {}), timeoutMs: opts.timeoutMs, maxOutputBytes: 2 ** 31,
    })
    await runMedia(opts.ffmpeg, ['-v', 'error', '-nostdin', '-progress', 'pipe:1', '-nostats', ...args, '-y', output], {
      signal: opts.signal, ...(launch ? { launch } : {}), ...(cwd ? { cwd } : {}), ...(opts.onTime ? { onTime: opts.onTime } : {}),
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Render the composite frames of a timeline document by index in one ffmpeg pass. */
export async function renderTimelineFrames(doc: TimelineDoc, sources: ReadonlyMap<string, TimelineSource>, opts: TimelineFramesOptions): Promise<TimelineFrames> {
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)])
  if (signal.aborted) throw abortError(signal)
  // Studiod has already checked the tools and supplied the probed streams. Repeating preparation with a custom
  // launcher would spawn fresh capability probes in the render slot. Standalone callers can supply raw sources.
  const inputs = [...sources.values()]
  const prepared = !opts.probe && inputs.every(source => 'video' in source || 'audio' in source)
  const { ffmpeg, probed, paths } = prepared
    ? { ffmpeg: executable(opts.ffmpegPath), probed: sources, paths: [...new Set(inputs.map(source => resolve(source.path)))] }
    : await prepareTimelineRender(doc, sources, { ...opts, signal })
  const plan = planTimelineInspect(doc, probed, {
    ...(opts.fonts ? { fonts: opts.fonts } : {}), sink: { kind: 'frames', frames: opts.nominalIndices, maxSide: opts.maxSide },
  })
  const outDir = resolve(opts.outDir)
  await mkdir(outDir, { recursive: true })
  opts.onProgress?.(0)
  await runPicture(plan, paths, join(outDir, '%d.jpg'), {
    ...opts, ffmpeg, signal,
    onTime: ms => opts.onProgress?.(Math.min(1, ms / plan.durationMs)),
  })
  if (signal.aborted) throw abortError(signal)
  const emitted = new Map<number, string>()
  for (const name of await readdir(outDir)) {
    const match = /^(\d+)\.jpg$/.exec(name)
    if (match) emitted.set(Number(match[1]), join(outDir, name))
  }
  if (!emitted.size) throw failed('The timeline produced no inspection frames')
  const lastEmitted = Math.max(...emitted.keys())
  const size = await jpegSize(emitted.get(lastEmitted)!)
  opts.onProgress?.(1)
  return { fps: plan.fps!, ...size, emitted, lastEmitted }
}

/** Lay frame files out row-major (repeats allowed, never padded with black) and burn one label per tile. */
export async function composeTimelineSheet(frames: readonly { file: string; label: string }[], opts: TimelineSheetOptions): Promise<{ width: number; height: number }> {
  const signal = AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)])
  if (signal.aborted) throw abortError(signal)
  const ffmpeg = executable(opts.ffmpegPath)
  if (!(await detectAssFilter(ffmpeg, opts.spawn))) throw VisError.of('unavailable', 'media.captions_unavailable', {}, 'This ffmpeg executable does not provide the ASS caption filter')
  if (signal.aborted) throw abortError(signal)
  const { columns, tileMaxSide } = opts
  const size = await jpegSize(frames[0]!.file)
  // Reserve the strip before scaling so portrait tiles stay within the same bound.
  const strip = 24
  const scale = Math.min(1, tileMaxSide / size.width, (tileMaxSide - strip) / size.height)
  const w = Math.max(1, Math.round(size.width * scale))
  const h = Math.max(1, Math.round(size.height * scale))
  const width = columns * w
  const tileHeight = h + strip
  const height = Math.ceil(frames.length / columns) * tileHeight

  const inputs = new Map<string, number[]>()
  frames.forEach(({ file }, i) => {
    const path = resolve(file)
    const uses = inputs.get(path) ?? []
    uses.push(i)
    inputs.set(path, uses)
  })
  const tile = (i: number) => `[tile${i}]`
  // Scale once per distinct frame. Full chroma keeps odd-sized tiles aligned on their pixel boundaries.
  const graph = [...inputs.values()].map((uses, i) =>
    `[${i}:v]scale=${w}:${h},setsar=1,format=yuv444p,pad=iw:${tileHeight}:0:0:black${uses.length > 1 ? ',split=' + uses.length : ''}${uses.map(tile).join('')}`)
  const x = (i: number) => i % columns * w
  const y = (i: number) => Math.floor(i / columns) * tileHeight
  const layout = frames.map((_, i) => `${x(i)}_${y(i)}`).join('|')
  graph.push(`${frames.map((_, i) => tile(i)).join('')}xstack=inputs=${frames.length}:layout=${layout}:fill=black,ass=captions.ass:fontsdir=fonts[sheet]`)

  const font = await readFile(opts.uiFontPath).catch(() => {
    throw VisError.of('unavailable', 'media.font_missing', {}, 'The bundled contact sheet font is missing')
  })
  const family = readAssFontFamily(font)
  const fontSize = Math.max(1, Math.min(18, Math.floor(w / 8)))
  const labels = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, 'WrapStyle: 2', 'ScaledBorderAndShadow: yes',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Time,${family},${fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,5,0,0,0,1`,
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...frames.map(({ label }, i) => `Dialogue: 0,0:00:00.00,0:00:01.00,Time,,0,0,0,,{\\pos(${x(i) + Math.floor(w / 2)},${y(i) + h + strip / 2})}${label}`), '',
  ].join('\n')
  const paths = [...inputs.keys()]
  await runPicture({
    args: [...paths.flatMap(path => ['-i', path]), '-/filter_complex', 'filter.txt', '-map', '[sheet]', '-frames:v', '1', '-q:v', '3', '-update', '1'],
    files: [{ name: 'filter.txt', content: graph.join(';\n') }, { name: 'captions.ass', content: labels }],
    copies: [{ name: `fonts/ui${extname(opts.uiFontPath)}`, path: opts.uiFontPath }],
  }, paths, resolve(opts.out), { ...opts, ffmpeg, signal })
  return { width, height }
}
