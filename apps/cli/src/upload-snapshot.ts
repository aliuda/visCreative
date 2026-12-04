// The one local copy an MCP upload is made from (RFC C019 §9.2 steps 4–5). The source is read once, from the descriptor
// the containment check opened; the same pass sniffs the magic bytes, counts and hashes. Every part and the declared
// hash then come from this private copy, never from the source path again. A source that changes size or mtime during
// the copy is refused as a best effort; an in-place rewrite that keeps both is not promised to be caught, but whatever
// was copied is consistent with the hash that is sent.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, close, fstat, lstatSync, mkdirSync, read, readdirSync, unlinkSync, type BigIntStats } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { mcpUploadLimit, type McpUploadKind } from '@vis/protocol'
import { UploadRefusal, type OpenedSource } from './upload-containment'

const readFd = (fd: number, buffer: Buffer, length: number, position: number) => new Promise<number>((done, fail) => read(fd, buffer, 0, length, position, (error, count) => error ? fail(error) : done(count)))
const closeFd = promisify(close)
const fstatBig = (fd: number) => new Promise<BigIntStats>((done, fail) => fstat(fd, { bigint: true }, (error, stats) => error ? fail(error) : done(stats)))

const CHUNK = 1024 * 1024
// Enough for an ISO BMFF ftyp box with its major brand and several compatible brands
const HEAD = 64
// A snapshot whose bridge is gone, or that is older than any upload could take, is swept at startup
const STALE_MS = 24 * 60 * 60 * 1000
const SNAPSHOT_RE = /^(\d+)-[0-9a-f]{32}\.snap$/

const startsWith = (head: Buffer, bytes: readonly number[], at = 0) => head.length >= at + bytes.length && bytes.every((byte, i) => head[at + i] === byte)
const ascii = (text: string) => [...text].map(char => char.charCodeAt(0))
const ftyp = (head: Buffer) => startsWith(head, ascii('ftyp'), 4)

// ISO BMFF brands by what they hold. An ftyp box alone says nothing about the media: an AVIF or HEIC still image is
// ISO BMFF too, so the brand has to agree with the declared kind.
const IMAGE_BRANDS = new Set(['avif', 'avis', 'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'miaf', 'jpgs', 'jpeg', 'avci'])
const AUDIO_BRANDS = new Set(['M4A ', 'M4B ', 'M4P ', 'F4A ', 'F4B '])
const VIDEO_BRANDS = new Set(['M4V ', 'M4VH', 'M4VP', 'qt  ', 'avc1', 'f4v ', 'f4p ', 'XAVC', 'MSNV', 'mp71', 'dash', 'mmp4', '3gp4', '3gp5', '3gp6', '3gp7', '3g2a', 'iso4', 'iso5', 'iso6'])
// Plain MPEG-4 containers carry either video or audio
const GENERIC_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso7', 'iso8', 'iso9', 'mp41', 'mp42'])
type BrandClass = 'image' | 'audio' | 'video' | 'generic'
const brandClass = (brand: string): BrandClass | undefined =>
  IMAGE_BRANDS.has(brand) ? 'image' : AUDIO_BRANDS.has(brand) ? 'audio' : VIDEO_BRANDS.has(brand) ? 'video' : GENERIC_BRANDS.has(brand) ? 'generic' : undefined

/** The major brand, then the compatible brands that fit in `head`, of a leading ftyp box. */
export function ftypBrands(head: Buffer): string[] | undefined {
  if (!ftyp(head) || head.length < 12) return undefined
  const size = head.readUInt32BE(0)
  if (size < 16 && size !== 0) return undefined
  const end = Math.min(head.length, size === 0 ? head.length : size)
  const brands = [head.toString('latin1', 8, 12)]
  for (let at = 16; at + 4 <= end; at += 4) brands.push(head.toString('latin1', at, at + 4))
  return brands
}

/**
 * Whether an ISO BMFF file is the declared kind. The major brand decides; an unknown major brand falls back to the first
 * known compatible one. An image brand never passes for audio or video, and a file with no known brand is refused.
 */
function bmffIs(kind: 'audio' | 'video', head: Buffer): boolean {
  const brands = ftypBrands(head)
  if (!brands) return false
  const major = brandClass(brands[0]!)
  const decided = major ?? brands.slice(1).map(brandClass).find(found => found !== undefined)
  if (!decided || decided === 'image') return false
  // A generic major brand still cannot hide an image: an image compatible brand with no audio or video one is refused
  if (decided === 'generic') {
    const classes = brands.slice(1).map(brandClass)
    if (classes.includes('image') && !classes.some(found => found === 'audio' || found === 'video')) return false
    return !classes.includes(kind === 'video' ? 'audio' : 'video') || classes.includes(kind)
  }
  return decided === kind
}

const id3 = (head: Buffer) => startsWith(head, ascii('ID3'))
const ebml = (head: Buffer) => startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])
const riff = (head: Buffer, form: string) => startsWith(head, ascii('RIFF')) && startsWith(head, ascii(form), 8)
// MPEG audio frame sync (11 set bits); ADTS is the same sync with layer bits 00
const mpegFrame = (head: Buffer) => head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0
const adts = (head: Buffer) => head.length >= 2 && head[0] === 0xff && (head[1]! & 0xf6) === 0xf0

const MAGIC: Readonly<Record<string, (head: Buffer) => boolean>> = {
  '.png': head => startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  '.jpg': head => startsWith(head, [0xff, 0xd8, 0xff]),
  '.jpeg': head => startsWith(head, [0xff, 0xd8, 0xff]),
  '.gif': head => startsWith(head, ascii('GIF87a')) || startsWith(head, ascii('GIF89a')),
  '.webp': head => riff(head, 'WEBP'),
  '.mp4': head => bmffIs('video', head),
  '.m4v': head => bmffIs('video', head),
  // QuickTime files may open with a movie, data or padding atom instead of ftyp
  '.mov': head => ftyp(head) ? bmffIs('video', head) : ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].some(atom => startsWith(head, ascii(atom), 4)),
  '.webm': ebml,
  '.mkv': ebml,
  '.mp3': head => id3(head) || mpegFrame(head),
  '.wav': head => riff(head, 'WAVE'),
  '.m4a': head => bmffIs('audio', head),
  '.aac': head => id3(head) || adts(head),
  '.ogg': head => startsWith(head, ascii('OggS')),
  '.flac': head => startsWith(head, ascii('fLaC')) || id3(head),
}

/** True when the first bytes are what the extension claims (image, audio and video only). */
export function magicMatches(extension: string, head: Buffer): boolean {
  return MAGIC[extension.toLowerCase()]?.(head) ?? false
}

/** `$XDG_CACHE_HOME/vis/mcp-upload`, `~/.cache/vis/mcp-upload`, or `%LOCALAPPDATA%\vis\mcp-upload` on Windows. */
export function snapshotDir(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string {
  const base = env.XDG_CACHE_HOME || (platform === 'win32' ? env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local') : join(homedir(), '.cache'))
  return join(base, 'vis', 'mcp-upload')
}

/** Creates the snapshot directory 0700 and refuses one that is a link or (on POSIX) belongs to someone else. */
export function prepareSnapshotDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stats = lstatSync(dir)
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('The upload snapshot directory is not a plain directory')
  if (platform !== 'win32') {
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw new Error('The upload snapshot directory belongs to another user')
    chmodSync(dir, 0o700)
  }
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as { code?: string }).code === 'EPERM' }
}

/**
 * Removes snapshots left by bridges that exited without cleaning up. Live bridges' snapshots are left alone. Runs at
 * every start, with or without upload roots, so it never creates the directory and never sweeps through a link, a
 * non-directory or (on POSIX) a directory that belongs to someone else.
 */
export function sweepStaleSnapshots(dir: string, now = Date.now(), platform: NodeJS.Platform = process.platform): number {
  let removed = 0
  let names: string[]
  try {
    const stats = lstatSync(dir)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return 0
    if (platform !== 'win32' && typeof process.getuid === 'function' && stats.uid !== process.getuid()) return 0
    names = readdirSync(dir)
  } catch { return 0 }
  for (const name of names) {
    const match = SNAPSHOT_RE.exec(name)
    if (!match) continue
    const path = join(dir, name)
    try {
      const stats = lstatSync(path)
      if (!stats.isFile()) continue
      const pid = Number(match[1])
      if (pid !== process.pid && alive(pid) && now - stats.mtimeMs < STALE_MS) continue
      if (pid === process.pid && live.has(path)) continue
      unlinkSync(path)
      removed++
    } catch { /* gone already */ }
  }
  return removed
}

// Snapshots this process holds; removed on dispose, and on exit if anything is left
const live = new Set<string>()
let exitHook = false
function track(path: string) {
  live.add(path)
  if (!exitHook) {
    exitHook = true
    process.once('exit', () => {
      for (const leftover of live) { try { unlinkSync(leftover) } catch { /* already gone */ } }
    })
  }
}

export type Snapshot = {
  readonly path: string
  readonly size: number
  readonly sha256: string
  readonly mime: string
  readonly name: string
  readonly kind: McpUploadKind
  /** Reads one part of the snapshot (never the source) */
  readPart(partNo: number, partSize: number): Promise<Buffer>
  dispose(): Promise<void>
}

const refuse = (reason: string, rule: string, message: string) => new UploadRefusal(reason, rule, message)

/**
 * Copies the opened source into a fresh private snapshot and closes the source. Throws an UploadRefusal (and leaves no
 * snapshot behind) when the file is empty, too large, not what its extension says, or changed during the copy.
 */
export async function createSnapshot(source: OpenedSource, dir: string, options: { onChunk?: (copied: number) => Promise<void> | void } = {}): Promise<Snapshot> {
  const limit = mcpUploadLimit(source.kind)
  const path = join(dir, `${process.pid}-${randomBytes(16).toString('hex')}.snap`)
  let out: FileHandle | undefined
  try {
    const before = await fstatBig(source.fd)
    if (!before.isFile()) throw refuse('cloud.upload_path_refused', 'not_regular', 'The path is not a regular file')
    if (before.size === 0n) throw refuse('cloud.upload_kind_mismatch', 'empty', 'The file is empty')
    if (before.size > BigInt(limit)) throw refuse('cloud.upload_too_large', 'too_large', `The file is over the ${limit}-byte limit for ${source.kind}`)
    track(path)
    // Read and write: this one exclusive descriptor serves every part read, so replacing the file by name changes nothing
    out = await open(path, 'wx+', 0o600)
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(CHUNK)
    let total = 0
    let head = Buffer.alloc(0)
    let sniffed = false
    for (;;) {
      const count = await readFd(source.fd, buffer, CHUNK, total)
      if (count === 0) break
      total += count
      // Counted on the bytes actually read, whatever the size said at the start
      if (total > limit) throw refuse('cloud.upload_too_large', 'too_large', `The file is over the ${limit}-byte limit for ${source.kind}`)
      const chunk = buffer.subarray(0, count)
      if (!sniffed) {
        head = Buffer.concat([head, chunk.subarray(0, HEAD - head.length)])
        if (head.length >= HEAD) {
          sniffed = true
          if (!magicMatches(source.extension, head)) throw refuse('cloud.upload_kind_mismatch', 'magic', `The file content is not ${source.extension}`)
        }
      }
      hash.update(chunk)
      await writeFully(out, chunk, total - count)
      // Test seam: where a concurrent writer would land
      await options.onChunk?.(total)
    }
    if (!sniffed && !magicMatches(source.extension, head)) throw refuse('cloud.upload_kind_mismatch', 'magic', `The file content is not ${source.extension}`)
    const after = await fstatBig(source.fd)
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || BigInt(total) !== before.size) {
      throw refuse('cloud.upload_source_changed', 'source_changed', 'The file changed while it was being copied; try again when it is no longer being written')
    }
    const handle = out
    const sha256 = hash.digest('hex')
    const { name, kind, mime } = source
    let disposed = false
    return {
      path, size: total, sha256, mime, name, kind,
      async readPart(partNo, partSize) {
        if (disposed) throw new Error('The snapshot is gone')
        const start = partNo * partSize
        const length = Math.min(partSize, total - start)
        if (length <= 0) throw new Error('The part is outside the snapshot')
        const part = Buffer.alloc(length)
        let filled = 0
        while (filled < length) {
          const { bytesRead } = await handle.read(part, filled, length - filled, start + filled)
          if (bytesRead === 0) throw new Error('The snapshot is shorter than its size')
          filled += bytesRead
        }
        return part
      },
      async dispose() {
        if (disposed) return
        disposed = true
        await handle.close().catch(() => {})
        await removeSnapshot(path)
      },
    }
  } catch (error) {
    await out?.close().catch(() => {})
    await removeSnapshot(path)
    throw error
  } finally {
    await closeFd(source.fd).catch(() => {})
  }
}

/** Writes all of `chunk` at `position`; a short write continues, and a write that makes no progress fails the copy. */
export async function writeFully(handle: Pick<FileHandle, 'write'>, chunk: Buffer, position: number): Promise<void> {
  let written = 0
  while (written < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, written, chunk.length - written, position + written)
    if (bytesWritten <= 0) throw new Error('The snapshot could not be written')
    written += bytesWritten
  }
}

async function removeSnapshot(path: string) {
  try { unlinkSync(path) } catch { /* never created or already gone */ }
  live.delete(path)
}

/** Snapshots this process still holds; for tests. */
export function liveSnapshots(): readonly string[] {
  return [...live]
}
