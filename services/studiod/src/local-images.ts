import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync, type BigIntStats } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOCAL_IMAGE_LIMITS, ViewedImages, sniffImageMime, type LocalImageMime, type LocalImageRef, type MethodParams, type MethodResult, type ResolvedAssetPath } from '@vis/protocol'
import { VisError } from '@vis/domain'
import type { MediaTools } from '@vis/assets'
import { importAsset } from './media'
import { and, desc, eq, inArray, isNull, spaceSchema as s, sql, type SpaceTx } from '@vis/storage'
import type { SpaceHost } from './space-host'

/**
 * RFC 0051 amendment: unregistered images can be shown read-only when they are images the Agent viewed in this session
 * (recorded as viewedImages on its transcript), wherever they live, or when they lie in the session's project root or
 * working directory. The UI gets an opaque handle, never a path in a URL, and every use re-checks the grant: the
 * recorded path must still be on the transcript and resolve to the same file, and a root grant must still contain it.
 */
type Host = Pick<SpaceHost, 'rootPath' | 'workDir' | 'db'> & { inspectDir?: string }
// recorded: the viewed path the grant comes from, or null for a file inside the session's roots
type Entry = { kind: 'session' | 'evidence'; sessionId: string; path: string; recorded: string | null; expiresAt: number; dev: bigint; ino: bigint; size: bigint }
type Store = { handles: Map<string, Entry>; byFile: Map<string, string> }

const TTL_MS = 12 * 60 * 60 * 1000
const MAX_HANDLES = 4096
const stores = new WeakMap<object, Store>()
const EXTENSIONS: Record<LocalImageMime, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }

const notFound = () => VisError.of('not_found', 'asset.local_image_not_found', {}, 'The local image is not available')

/**
 * An absolute local path from an Agent's text or tool call, or null. file:// URLs become native paths. UNC and device
 * paths are refused before any filesystem call, because merely resolving one can make Windows contact a remote host.
 */
export function nativePath(input: string): string | null {
  let path = input
  if (/^file:/i.test(input)) {
    try { path = fileURLToPath(input) } catch { return null }
  }
  if (/^[\\/]{2}/.test(path) || !isAbsolute(path)) return null
  return path
}

function inside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * The project root and the session's working directory, both as given and canonical; empty for an unknown session. A
 * working directory that is gone or moved drops only itself, so project-root images keep showing.
 */
function roots(host: Host, sessionId: string): { lexical: string[]; canonical: string[] } {
  if (!host.db.select({ id: s.sessions.id }).from(s.sessions).where(eq(s.sessions.id, sessionId)).get()) return { lexical: [], canonical: [] }
  const dirs = [host.rootPath]
  try { dirs.push(host.workDir(sessionId)) } catch { /* the project root still applies */ }
  const lexical = dirs.map(root => resolve(root))
  const canonical = lexical.flatMap(root => { try { return [realpathSync.native(root)] } catch { return [] } })
  return { lexical, canonical }
}

/**
 * Lexical identity of a path for comparing what an Agent wrote with what it viewed. Windows paths compare without ASCII
 * case only: toLowerCase folds more than NTFS does (the Kelvin sign U+212A becomes k), which would let a view of one
 * file grant a different one.
 */
function pathKey(path: string): string {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.replace(/[A-Z]/g, letter => String.fromCharCode(letter.charCodeAt(0) + 32)) : resolved
}

/** Paths the adapters recorded as viewed images in this session, read from its transcript rather than from the caller. */
function viewedKeys(host: Host, sessionId: string): Set<string> {
  const rows = host.db.select({ payload: s.transcriptEntries.payload }).from(s.transcriptEntries)
    .where(and(eq(s.transcriptEntries.sessionId, sessionId), inArray(s.transcriptEntries.kind, ['tool_call', 'tool_result']), sql`instr(${s.transcriptEntries.payload}, '"viewedImages"') > 0`)).all()
  const keys = new Set<string>()
  for (const row of rows) {
    const parsed = ViewedImages.safeParse((row.payload as { viewedImages?: unknown } | null)?.viewedImages)
    if (parsed.success) for (const image of parsed.data) { const path = nativePath(image.path); if (path) keys.add(pathKey(path)) }
  }
  return keys
}

type Grant = { roots: ReturnType<typeof roots>; viewed: Set<string> }

/**
 * The canonical file and the grant it came from when the input is a viewed path or lies inside the roots, and is a
 * small enough regular file. Eligibility is decided lexically first, so other paths (another drive, a temp folder the
 * Agent never viewed) are never touched.
 */
function grantedFile(input: string, grant: Grant): { path: string; stat: BigIntStats; recorded: string | null } | null {
  const path = nativePath(input)
  if (!path) return null
  const viewed = grant.viewed.has(pathKey(path))
  if (!viewed && ![...grant.roots.lexical, ...grant.roots.canonical].some(root => inside(resolve(path), root))) return null
  let canonical: string
  try { canonical = realpathSync.native(path) } catch { return null }
  if (!viewed && !grant.roots.canonical.some(root => inside(canonical, root))) return null
  // throwIfNoEntry covers only ENOENT; EPERM, EACCES or EBUSY would carry the path into a logged, returned error
  let stat: BigIntStats | undefined
  try { stat = statSync(canonical, { bigint: true, throwIfNoEntry: false }) } catch { return null }
  if (!stat?.isFile() || stat.size === 0n || stat.size > BigInt(LOCAL_IMAGE_LIMITS.bytes)) return null
  return { path: canonical, stat, recorded: viewed ? resolve(path) : null }
}

/** Read the whole file through one descriptor, refusing it unless it is still the file that was checked. */
function readChecked(file: { path: string; stat: BigIntStats }): Uint8Array | null {
  let fd: number
  try { fd = openSync(file.path, 'r') } catch { return null }
  try {
    const opened = fstatSync(fd, { bigint: true })
    if (opened.dev !== file.stat.dev || opened.ino !== file.stat.ino || !opened.isFile() || opened.size > BigInt(LOCAL_IMAGE_LIMITS.bytes)) return null
    const bytes = Buffer.alloc(Number(opened.size))
    let offset = 0
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!read) break
      offset += read
    }
    return bytes.subarray(0, offset)
  } catch { return null // A read error names the path; the caller answers a plain not_found
  } finally { closeSync(fd) }
}

function evidenceFile(host: Host, input: string): { path: string; stat: BigIntStats } | null {
  if (!host.inspectDir) return null
  let canonical: string
  try { canonical = realpathSync.native(input) } catch { return null }
  let root: string
  try { root = realpathSync.native(host.inspectDir) } catch { return null }
  if (!inside(canonical, root)) return null
  let stat: BigIntStats | undefined
  try { stat = statSync(canonical, { bigint: true, throwIfNoEntry: false }) } catch { return null }
  if (!stat?.isFile() || stat.size === 0n || stat.size > BigInt(LOCAL_IMAGE_LIMITS.bytes)) return null
  return { path: canonical, stat }
}

function sniffFile(path: string): LocalImageMime | null {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const head = Buffer.alloc(16)
    return sniffImageMime(head.subarray(0, readSync(fd, head, 0, head.length, 0)))
  } catch { return null
  } finally { closeSync(fd) }
}

function storeOf(host: Host): Store {
  let store = stores.get(host)
  if (!store) stores.set(host, store = { handles: new Map(), byFile: new Map() })
  return store
}

const entryKey = (entry: Pick<Entry, 'kind' | 'sessionId' | 'path' | 'recorded'>) => `${entry.kind}\n${entry.sessionId}\n${entry.recorded ?? ''}\n${entry.path}`

/** Handles for unregistered images this session may show (viewed by its Agent, or inside its roots), in input order. */
export function issueLocalImages(host: Host, sessionId: string, paths: readonly string[], registered: readonly (ResolvedAssetPath | null)[], now = Date.now()): (LocalImageRef | null)[] {
  if (registered.every(Boolean)) return paths.map(() => null)
  const grant = { roots: roots(host, sessionId), viewed: viewedKeys(host, sessionId) }
  const store = storeOf(host)
  return paths.map((input, index) => {
    if (registered[index]) return null
    const file = grantedFile(input, grant)
    if (!file || !sniffFile(file.path)) return null
    const key = entryKey({ kind: 'session', sessionId, ...file })
    let handle = store.byFile.get(key)
    if (!handle || !store.handles.has(handle)) {
      handle = randomBytes(18).toString('base64url')
      store.byFile.set(key, handle)
    } else store.handles.delete(handle)
    // Map order doubles as recency, so the oldest handles go first when the store is full
    store.handles.set(handle, { kind: 'session', sessionId, path: file.path, recorded: file.recorded, expiresAt: now + TTL_MS, dev: file.stat.dev, ino: file.stat.ino, size: file.stat.size })
    while (store.handles.size > MAX_HANDLES) {
      const [oldest, entry] = store.handles.entries().next().value!
      store.handles.delete(oldest)
      store.byFile.delete(entryKey(entry))
    }
    return { handle, displayName: basename(file.path) }
  })
}

/**
 * Re-check a handle: unexpired, still granted (its recorded path is still on the session's transcript, or the file is
 * still inside the session's roots), resolving to the same canonical file, a regular file within the cap.
 */
function lookup(host: Host, handle: string, now: number, mode: 'localImage' | 'import'): { path: string; stat: BigIntStats } {
  const store = storeOf(host)
  const entry = store.handles.get(handle)
  if (!entry || entry.expiresAt <= now) {
    if (entry) { store.handles.delete(handle); store.byFile.delete(entryKey(entry)) }
    throw notFound()
  }
  if (entry.kind === 'evidence' && mode !== 'localImage') throw notFound()
  const file = entry.kind === 'evidence'
    ? evidenceFile(host, entry.path)
    : entry.recorded
    ? grantedFile(entry.recorded, { roots: { lexical: [], canonical: [] }, viewed: viewedKeys(host, entry.sessionId) })
    : grantedFile(entry.path, { roots: roots(host, entry.sessionId), viewed: new Set() })
  if (!file || file.path !== entry.path || file.stat.dev !== entry.dev || file.stat.ino !== entry.ino || file.stat.size !== entry.size) throw notFound()
  entry.expiresAt = now + TTL_MS
  return file
}

export function localImage(host: Host, p: MethodParams<'asset.localImage'>, now = Date.now()): MethodResult<'asset.localImage'> {
  const file = lookup(host, p.handle, now, 'localImage')
  return { path: file.path, size: Number(file.stat.size), dev: String(file.stat.dev), ino: String(file.stat.ino) }
}

/** Issue UI-only handles for rendered review artifacts. They are independent from every session grant. */
export function issueEvidenceImages(host: Host, files: readonly { path: string; mime: LocalImageMime; atMs: number[] }[], now = Date.now()): { handle: string; mime: LocalImageMime; atMs: number[] }[] {
  const store = storeOf(host)
  return files.map(file => {
    const checked = evidenceFile(host, file.path)
    if (!checked) throw notFound()
    const key = entryKey({ kind: 'evidence', sessionId: '', path: checked.path, recorded: null })
    let handle = store.byFile.get(key)
    if (!handle || !store.handles.has(handle)) {
      handle = randomBytes(18).toString('base64url')
      store.byFile.set(key, handle)
    } else store.handles.delete(handle)
    store.handles.set(handle, { kind: 'evidence', sessionId: '', path: checked.path, recorded: null, expiresAt: now + TTL_MS, dev: checked.stat.dev, ino: checked.stat.ino, size: checked.stat.size })
    while (store.handles.size > MAX_HANDLES) {
      const [oldest, entry] = store.handles.entries().next().value!
      store.handles.delete(oldest)
      store.byFile.delete(entryKey(entry))
    }
    return { handle, mime: file.mime, atMs: file.atMs }
  })
}

/** Import the snapshot that passed the checks, so a file swapped after the check cannot be registered instead. */
export async function importLocalImage(host: Host & Parameters<typeof importAsset>[0], media: MediaTools, p: MethodParams<'asset.importLocal'>, now = Date.now()): Promise<MethodResult<'asset.importLocal'>> {
  const file = lookup(host, p.handle, now, 'import')
  const bytes = readChecked(file)
  const mime = bytes && sniffImageMime(bytes)
  if (!bytes || !mime) throw notFound()
  const contentHash = createHash('sha256').update(bytes).digest('hex')
  // A local file keeps resolving as local after import, so a second click (another button, a reload) returns the live
  // asset already holding these bytes as its current version instead of adding a copy. Looked up in the registering
  // transaction, so two concurrent imports cannot both miss it.
  const reuse = (tx: SpaceTx) => tx.select({ id: s.assetVersions.id }).from(s.assetVersions)
    .innerJoin(s.assets, eq(s.assets.id, s.assetVersions.assetId))
    .where(and(eq(s.assetVersions.blobHash, contentHash), isNull(s.assets.archivedAt),
      sql`${s.assetVersions.version} = (select max(av.version) from asset_versions av where av.asset_id = ${s.assets.id})`))
    .orderBy(desc(s.assetVersions.createdAt), desc(s.assetVersions.id)).limit(1).get()?.id
  const dir = mkdtempSync(join(tmpdir(), 'vis-local-image-'))
  try {
    const path = join(dir, `image${EXTENSIONS[mime]}`)
    writeFileSync(path, bytes)
    return await importAsset(host, media, { requestId: p.requestId, path, contentHash, displayName: basename(file.path), sourceFilename: basename(file.path) }, 'asset.importLocal', 'author', reuse)
  } finally { rmSync(dir, { recursive: true, force: true }) }
}
