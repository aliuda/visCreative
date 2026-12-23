// RFC 0058 2.4: reads what a file on the author's disk can be recognized by. Nothing here writes, stages or registers.
import { createHash } from 'node:crypto'
import { constants as fsConstants, createReadStream } from 'node:fs'
import { access, lstat, readdir, realpath } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { VisError } from '@vis/domain'
import type { MediaKind } from '@vis/protocol'
import { videoFrameRate } from './frame-rate'
import { abortError, mimeOf, tool, type MediaTools } from './media'
import { probeSvg } from './svg'
import { captureTool, probeAccess } from './tool-spawner'

export type SourceFacts = {
  kind: MediaKind
  /** Same value asset.import registers for this file, so stored and scanned durations compare */
  durationMs?: number
  fps?: number
  /** As the file states it: the video stream first, then a tmcd track, then the container. '' when it states none. */
  startTimecode: string
}

export type FoundFile = { path: string; name: string; size: number }

const IMAGE_FORMATS = new Set(['image2', 'apng', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif'])

function pathOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function fileAccessError(path: string, error: unknown): VisError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return VisError.of('not_found', 'asset.file_not_found', { path }, `File not found: ${path}`)
  }
  return VisError.of('invalid_params', 'asset.file_unreadable', { path }, `File is not readable: ${path}`)
}

function buildSkipMatcher(skip?: readonly string[]): (fullPath: string, name: string) => boolean {
  if (!skip?.length) return () => false
  const exactPaths = new Set<string>()
  const names = new Set<string>()
  for (const entry of skip) {
    if (isAbsolute(entry)) exactPaths.add(resolve(entry))
    else if (!entry.includes('/') && !entry.includes('\\')) names.add(entry)
    else exactPaths.add(resolve(entry))
  }
  return (fullPath, name) => exactPaths.has(fullPath) || names.has(name)
}

/**
 * Media files under the given files and folders. A start path that is a link is followed, since the author chose it; the
 * walk below it never follows links and skips dot entries, folders in `skip`
 * and files whose extension mimeOf does not know. Results are ordered by path so two scans agree. A start path that is
 * missing or unreadable rejects with asset.file_not_found or asset.file_unreadable; one found deeper is passed over.
 */
export async function findMediaFiles(paths: readonly string[], opts: { maxEntries: number; maxDepth: number; skip?: readonly string[]; signal: AbortSignal }): Promise<{ files: FoundFile[]; truncated: boolean }> {
  const { maxEntries, maxDepth, signal } = opts
  if (signal.aborted) throw abortError(signal)
  const isSkipped = buildSkipMatcher(opts.skip)
  const files: FoundFile[] = []
  const seen = new Set<string>()
  const queue: { dir: string; depth: number; isStart: boolean }[] = []
  let entries = 0
  let truncated = false

  const startPaths = paths.map(raw => ({ raw, resolved: resolve(raw) })).sort((a, b) => pathOrder(a.resolved, b.resolved))
  for (const { raw, resolved: chosen } of startPaths) {
    if (signal.aborted) throw abortError(signal)
    let stat
    let resolved = chosen
    try {
      stat = await lstat(resolved)
      if (stat.isSymbolicLink()) {
        resolved = await realpath(resolved)
        stat = await lstat(resolved)
      }
    } catch (error) {
      throw fileAccessError(raw, error)
    }
    if (stat.isDirectory()) {
      if (isSkipped(resolved, basename(resolved))) continue
      queue.push({ dir: resolved, depth: 0, isStart: true })
    } else if (stat.isFile()) {
      try {
        await access(resolved, fsConstants.R_OK)
      } catch (error) {
        throw fileAccessError(raw, error)
      }
      const name = basename(resolved)
      if (name.startsWith('.')) continue
      if (entries >= maxEntries) {
        truncated = true
        break
      }
      entries++
      if (!mimeOf(resolved) || seen.has(resolved)) continue
      seen.add(resolved)
      files.push({ path: resolved, name, size: stat.size })
    }
  }

  for (let i = 0; i < queue.length && !truncated; i++) {
    if (signal.aborted) throw abortError(signal)
    const current = queue[i]!
    let dirents
    try {
      dirents = await readdir(current.dir, { withFileTypes: true })
    } catch (error) {
      if (current.isStart) throw fileAccessError(current.dir, error)
      continue
    }
    dirents.sort((a, b) => pathOrder(a.name, b.name))
    for (const dirent of dirents) {
      if (signal.aborted) throw abortError(signal)
      if (dirent.name.startsWith('.') || dirent.isSymbolicLink()) continue
      const fullPath = join(current.dir, dirent.name)
      if (dirent.isDirectory()) {
        if (isSkipped(fullPath, dirent.name)) continue
        if (entries >= maxEntries) {
          truncated = true
          break
        }
        entries++
        if (current.depth >= maxDepth) {
          truncated = true
          continue
        }
        queue.push({ dir: fullPath, depth: current.depth + 1, isStart: false })
      } else if (dirent.isFile()) {
        if (entries >= maxEntries) {
          truncated = true
          break
        }
        entries++
        if (!mimeOf(fullPath) || seen.has(fullPath)) continue
        let stat
        try {
          stat = await lstat(fullPath)
        } catch {
          continue
        }
        if (stat.isSymbolicLink() || !stat.isFile()) continue
        seen.add(fullPath)
        files.push({ path: fullPath, name: dirent.name, size: stat.size })
      }
    }
  }

  if (signal.aborted) throw abortError(signal)
  files.sort((a, b) => pathOrder(a.path, b.path))
  return { files, truncated }
}

/** One ffprobe run; rejects like MediaTools.probe when the file is not media */
export async function readSourceFacts(path: string, opts: { tools?: MediaTools['paths']; signal: AbortSignal; expectedMime?: string }): Promise<SourceFacts> {
  const { signal } = opts
  if (signal.aborted) throw abortError(signal)
  const mime = mimeOf(path) ?? opts.expectedMime
  if (!mime) {
    throw VisError.of('invalid_params', 'asset.unsupported_extension', { extension: extname(path) }, `Unsupported file type: ${extname(path) || '(no extension)'}`)
  }
  if (mime === 'image/svg+xml') {
    await probeSvg(path)
    if (signal.aborted) throw abortError(signal)
    return { kind: 'image', startTimecode: '' }
  }
  const ffprobe = opts.tools?.ffprobePath ?? 'ffprobe'
  let out: string
  try {
    ;({ stdout: out } = await captureTool(
      'ffprobe',
      ffprobe,
      [
        '-v', 'error',
        '-show_entries',
        'stream=codec_type,codec_tag_string,width,height,duration,avg_frame_rate,r_frame_rate:stream_tags=timecode:stream_disposition=attached_pic:format=duration,format_name:format_tags=timecode',
        '-of', 'json',
        path,
      ],
      probeAccess(path, false),
      undefined,
      signal,
    ))
  } catch (error) {
    if (signal.aborted) throw abortError(signal)
    const detail = tool(error, ffprobe)
    throw VisError.of('invalid_params', (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'asset.media_probe_tool_missing' : 'asset.media_probe_failed', { tool: ffprobe, detail }, `Cannot read media file: ${detail}`)
  }
  type ProbeStream = {
    codec_type?: string
    codec_tag_string?: string
    width?: number
    height?: number
    duration?: string
    avg_frame_rate?: string
    r_frame_rate?: string
    disposition?: { attached_pic?: number }
    tags?: { timecode?: string }
  }
  const info = JSON.parse(out) as { streams?: ProbeStream[]; format?: { duration?: string; format_name?: string; tags?: { timecode?: string } } }
  const video = info.streams?.find(stream => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1)
  const audio = info.streams?.find(stream => stream.codec_type === 'audio')
  if (!video && !audio) throw VisError.of('invalid_params', 'asset.no_media_stream', {}, 'File contains no image, video or audio streams')
  if (video && (!video.width || !video.height)) throw VisError.of('invalid_params', 'asset.dimensions_unreadable', {}, 'Cannot read visual dimensions')
  const kind: MediaKind = video ? (IMAGE_FORMATS.has(info.format?.format_name ?? '') ? 'image' : 'video') : 'audio'
  if ((mime.startsWith('image/') && kind !== 'image') || (mime.startsWith('audio/') && kind !== 'audio') || (mime.startsWith('video/') && kind === 'image')) {
    throw VisError.of('invalid_params', 'asset.extension_mismatch', {}, 'File content does not match its extension')
  }
  // Keep duration precedence and rounding identical to MediaTools.probe so stored and scanned values match.
  const duration = [info.format?.duration, audio?.duration, video?.duration].map(Number).find(value => Number.isFinite(value) && value > 0)
  const durationMs = kind !== 'image' && duration !== undefined ? Math.round(duration * 1000) : undefined
  const fps = kind === 'video' ? videoFrameRate(video?.avg_frame_rate, video?.r_frame_rate) : undefined
  const tmcd = info.streams?.find(stream => stream.codec_tag_string === 'tmcd' && typeof stream.tags?.timecode === 'string' && stream.tags.timecode.trim() !== '')
  const rawTimecode = [(video ?? audio)?.tags?.timecode, tmcd?.tags?.timecode, info.format?.tags?.timecode]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '')
  return {
    kind,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(fps !== undefined ? { fps } : {}),
    startTimecode: rawTimecode ? rawTimecode.trim() : '',
  }
}

/** Lower-case SHA-256 of the file, read as a stream: the hash blobs are stored under */
export async function hashFile(path: string, signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw abortError(signal)
  const digest = createHash('sha256')
  const stream = createReadStream(path)
  const onAbort = () => stream.destroy(abortError(signal))
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for await (const chunk of stream) {
      if (signal.aborted) throw abortError(signal)
      digest.update(chunk)
    }
    if (signal.aborted) throw abortError(signal)
    return digest.digest('hex')
  } catch (error) {
    if (signal.aborted) throw abortError(signal)
    throw fileAccessError(path, error)
  } finally {
    signal.removeEventListener('abort', onAbort)
    stream.destroy()
  }
}
