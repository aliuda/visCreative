// Upload roots for `vis mcp --cloud --upload-root` (RFC C019 §9.2 steps 1–3). Pathname checks are only early filters.
// On POSIX the file is looked up beneath the held root descriptor, one component at a time and never through a link,
// so swapping the root (or anything under it) for a moment cannot supply a file from elsewhere. Every platform then reads
// the kernel's path for the open handle and compares its components, exact case, with the root handle's path read right
// after the open. A platform without that facility gets no upload roots at all: there is no realpath-plus-stat fallback.
import { closeSync, constants, fstat, open, readlink, type Stats, type BigIntStats } from 'node:fs'
import { realpath, stat, statfs } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, posix, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { checkMcpLocalPath, classifyUploadName, MCP_UPLOAD_MIME, type McpUploadKind } from '@vis/protocol'

const openFd = promisify(open) as (path: string, flags: number) => Promise<number>
const fstatBig = (fd: number) => new Promise<BigIntStats>((done, fail) => fstat(fd, { bigint: true }, (error, stats) => error ? fail(error) : done(stats)))
const readlinkBytes = (path: string) => new Promise<Buffer>((done, fail) => readlink(path, { encoding: 'buffer' }, (error, link) => error ? fail(error) : done(link)))
// Invalid UTF-8 must never decode to U+FFFD, where it could equal an authorized name that contains U+FFFD literally
const strictUtf8 = new TextDecoder('utf-8', { fatal: true })

/** The open-handle facility of one platform. Every descriptor is a libuv one, so Node's fs reads and closes it. */
export type HandlePathProvider = {
  readonly name: string
  /** How many leading components name a file system itself (0 for POSIX `/`, 1 for a Windows drive); such a path is never a root */
  readonly fsRootParts: number
  /** Opens a directory to hold for the bridge's lifetime as an upload root */
  openRoot(path: string): Promise<number>
  /**
   * Opens `parts` beneath a held root without following a link or reparse point in the final component (and, on POSIX,
   * in any intermediate one) and without blocking on a FIFO or device.
   */
  openBeneath(root: { fd: number; real: string }, parts: readonly string[]): Promise<number>
  /** The kernel's path for an open descriptor, in its canonical on-disk spelling */
  handlePath(fd: number): Promise<string>
  /** Splits a handle (or realpath) result into comparable components; undefined when the form is ambiguous */
  components(path: string): string[] | undefined
}

export type ProviderLookup = { provider: HandlePathProvider } | { unavailable: string }

// statfs magic for procfs: a /proc that is anything else cannot vouch for /proc/self/fd
const PROC_SUPER_MAGIC = 0x9fa0

function posixComponents(path: string): string[] | undefined {
  if (!path.startsWith('/')) return undefined
  const parts = path.split('/').slice(1)
  if (parts.length === 1 && parts[0] === '') return []
  return parts.some(part => part === '' || part === '.' || part === '..') ? undefined : parts
}

/** `\\?\C:\a\b` → [C:, a, b]; `\\?\UNC\srv\share\a` → [\\srv, share, a]. Spelling is kept exactly as the kernel gave it. */
export function windowsComponents(path: string): string[] | undefined {
  let rest = path
  let head: string
  if (rest.startsWith('\\\\?\\UNC\\')) {
    rest = rest.slice(8)
    const [server, ...tail] = rest.split('\\')
    if (!server) return undefined
    head = `\\\\${server}`
    rest = tail.join('\\')
  } else {
    if (rest.startsWith('\\\\?\\')) rest = rest.slice(4)
    const drive = /^([A-Za-z]:)(\\|$)/.exec(rest)
    if (!drive) return undefined
    head = drive[1]!
    rest = rest.slice(drive[0].length)
  }
  if (rest.includes('/')) return undefined
  const parts = rest === '' ? [] : rest.replace(/\\$/, '').split('\\')
  return parts.some(part => part === '' || part === '.' || part === '..') ? undefined : [head, ...parts]
}

const coded = (code: string, message: string) => Object.assign(new Error(message), { code })

/** The kernel path of an open descriptor on Linux, as strict UTF-8; anything else is refused rather than guessed. */
export function decodeProcLink(link: Buffer): string {
  let path: string
  try { path = strictUtf8.decode(link) } catch { throw coded('EILSEQ', 'The open file path is not valid UTF-8') }
  // An unlinked file, a socket or a pipe has no path a root could contain
  if (path.endsWith(' (deleted)') || !path.startsWith('/')) throw coded('ENOENT', 'The open file has no path')
  return path
}

/**
 * Linux: pure Node. /proc/self/fd/<dirfd>/<name> is resolved from the held directory itself (a magic link, not its
 * pathname), so each step is an openat beneath the previous descriptor. O_NOFOLLOW applies to the component being
 * opened; libuv adds O_CLOEXEC.
 */
export async function linuxProvider(): Promise<ProviderLookup> {
  try {
    if ((await statfs('/proc')).type !== PROC_SUPER_MAGIC) return { unavailable: '/proc is not procfs, so open file paths cannot be verified' }
  } catch {
    return { unavailable: '/proc is not available, so open file paths cannot be verified' }
  }
  return {
    provider: {
      name: 'linux-procfs',
      fsRootParts: 0,
      openRoot: path => openFd(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
      async openBeneath(root, parts) {
        const owned: number[] = []
        try {
          let dir = root.fd
          for (const part of parts.slice(0, -1)) {
            dir = await openFd(`/proc/self/fd/${dir}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
            owned.push(dir)
          }
          return await openFd(`/proc/self/fd/${dir}/${parts[parts.length - 1]}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        } finally {
          for (const fd of owned) closeQuietly(fd)
        }
      },
      handlePath: async fd => decodeProcLink(await readlinkBytes(`/proc/self/fd/${fd}`)),
      components: posixComponents,
    },
  }
}

type NativeHelper = {
  openFile?(path: string): number
  openDirectory?(path: string): number
  openBeneath?(rootFd: number, parts: string[]): number
  handlePath(fd: number): string
}

/** Where the fs-handle-path helper is looked for: beside the bundled CLI, then the local build (see scripts/build-fs-handle-path.mjs). */
export function nativeHelperCandidates(base = import.meta.url): string[] {
  return [new URL('./fs-handle-path.node', base), new URL('../native/fs-handle-path/build/Release/fs_handle_path.node', base)].map(url => fileURLToPath(url))
}

function loadNative(candidates: string[]): NativeHelper | undefined {
  const require = createRequire(import.meta.url)
  for (const candidate of candidates) {
    try {
      const helper = require(candidate) as NativeHelper
      if (typeof helper?.handlePath === 'function') return helper
    } catch { /* try the next candidate */ }
  }
  return undefined
}

/** Windows and macOS need the small N-API helper; without it upload roots are refused (§9.2 step 3.5). */
export function nativeProvider(platform: NodeJS.Platform, helper: NativeHelper | undefined): ProviderLookup {
  const missing = { unavailable: 'The fs-handle-path helper is not installed, so open file paths cannot be verified; build it with apps/cli/scripts/build-fs-handle-path.mjs' }
  if (!helper) return missing
  if (platform === 'win32') {
    if (typeof helper.openFile !== 'function' || typeof helper.openDirectory !== 'function') return missing
    const { openFile, openDirectory, handlePath } = helper
    return {
      provider: {
        name: 'win32-final-path',
        fsRootParts: 1,
        // The root is held without delete sharing, so it cannot be renamed or replaced while the bridge runs
        openRoot: async path => openDirectory(path),
        openBeneath: async (root, parts) => openFile(win32.join(root.real, ...parts)),
        handlePath: async fd => handlePath(fd),
        components: windowsComponents,
      },
    }
  }
  if (platform === 'darwin') {
    if (typeof helper.openBeneath !== 'function') return missing
    const { openBeneath, handlePath } = helper
    return {
      provider: {
        name: 'darwin-f-getpath',
        fsRootParts: 0,
        openRoot: path => openFd(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
        openBeneath: async (root, parts) => openBeneath(root.fd, [...parts]),
        handlePath: async fd => handlePath(fd),
        components: posixComponents,
      },
    }
  }
  return { unavailable: `No open-handle path facility on ${platform}` }
}

export async function loadHandlePathProvider(platform: NodeJS.Platform = process.platform, candidates = nativeHelperCandidates()): Promise<ProviderLookup> {
  if (platform === 'linux') return linuxProvider()
  if (platform === 'win32' || platform === 'darwin') return nativeProvider(platform, loadNative(candidates))
  return { unavailable: `No open-handle path facility on ${platform}` }
}

// -- Roots --------------------------------------------------------------------------------

export type PinnedRoot = {
  /** As given on the command line, resolved against the working directory */
  supplied: string
  real: string
  dev: bigint
  ino: bigint
  fd: number
  /** The root handle's kernel path at startup: the comparison base for every upload */
  handlePath: string
  handleParts: string[]
}

export type UploadRoots = {
  readonly provider: HandlePathProvider | undefined
  readonly roots: readonly PinnedRoot[]
  /** Why no root is enabled, for stderr; undefined when roots are enabled or none were asked for */
  readonly disabled?: string
  close(): void
}

const isPrefix = (base: readonly string[], parts: readonly string[]) => base.length <= parts.length && base.every((part, i) => part === parts[i])

// Synchronous, so a directory is no longer held once close() returns (Windows refuses to delete a held directory)
function closeQuietly(fd: number) {
  try { closeSync(fd) } catch { /* already closed */ }
}

/**
 * Pins every --upload-root at startup (§9.2 step 1). Any root that fails, or a facility that cannot vouch for a root's
 * file system, disables all of them: the bridge then lists no asset_upload, and says why on stderr.
 */
export async function pinUploadRoots(supplied: readonly string[], lookup: ProviderLookup, cwd = process.cwd()): Promise<UploadRoots> {
  const none = (disabled?: string): UploadRoots => ({ provider: undefined, roots: [], ...(disabled ? { disabled } : {}), close() {} })
  if (!supplied.length) return none()
  if ('unavailable' in lookup) return none(`Upload roots are disabled: ${lookup.unavailable}`)
  const { provider } = lookup
  const roots: PinnedRoot[] = []
  const fail = (message: string) => {
    for (const root of roots) closeQuietly(root.fd)
    return none(`Upload roots are disabled: ${message}`)
  }
  for (const raw of supplied) {
    if (checkMcpLocalPath(raw) === 'url' || checkMcpLocalPath(raw) === 'control_char') return fail(`${JSON.stringify(raw)} is not a local directory`)
    const resolved = resolve(cwd, raw)
    let real: string
    let fd: number | undefined
    try {
      real = await realpath(resolved)
      const before = await stat(real, { bigint: true })
      if (!before.isDirectory()) return fail(`${resolved} is not a directory`)
      fd = await provider.openRoot(real)
      const held = await fstatBig(fd)
      if (held.dev !== before.dev || held.ino !== before.ino) throw new Error('changed while opening')
      const handlePath = await provider.handlePath(fd)
      const handleParts = provider.components(handlePath)
      const realParts = provider.components(real)
      // The facility must agree with the file system's own view of the root, or it cannot be trusted for files inside it
      // `/` or `C:\` is a whole file system; a top-level directory such as /media is a valid root
      if (handleParts && handleParts.length <= provider.fsRootParts) throw new Error('a whole drive or file system cannot be an upload root')
      if (!handleParts || !realParts || handleParts.length !== realParts.length || !isPrefix(handleParts, realParts)) {
        throw new Error('the open-handle path does not match the directory')
      }
      roots.push({ supplied: resolved, real, dev: before.dev, ino: before.ino, fd, handlePath, handleParts })
    } catch (error) {
      if (fd !== undefined) closeQuietly(fd)
      const code = (error as { code?: string }).code
      return fail(`${resolved} cannot be used as an upload root (${code ?? (error as Error).message})`)
    }
  }
  for (const [i, a] of roots.entries()) {
    for (const b of roots.slice(i + 1)) {
      if (isPrefix(a.handleParts, b.handleParts) || isPrefix(b.handleParts, a.handleParts)) return fail(`${a.supplied} and ${b.supplied} overlap; upload roots must not be inside one another`)
    }
  }
  return {
    provider, roots,
    close() { for (const root of roots) closeQuietly(root.fd) },
  }
}

// -- Opening a supplied path --------------------------------------------------------------

/** A local refusal: nothing was sent. `rule` is the stable name agents and tests see. */
export class UploadRefusal extends Error {
  constructor(readonly reason: string, readonly rule: string, message: string) {
    super(message)
  }
}

export type OpenedSource = {
  fd: number
  /** The base name from the handle path, so the extension is the one on disk */
  name: string
  extension: string
  kind: McpUploadKind
  mime: string
  root: PinnedRoot
}

const refusePath = (rule: string, message: string) => new UploadRefusal('cloud.upload_path_refused', rule, message)

/** Lexical containment by components (never string prefixes); Windows drive letters compare without case. */
function lexicalRelative(base: string, candidate: string, platform: NodeJS.Platform): string[] | undefined {
  const lib = platform === 'win32' ? win32 : posix
  const rel = lib.relative(base, candidate)
  if (rel === '' || lib.isAbsolute(rel)) return undefined
  const parts = rel.split(platform === 'win32' ? /[\\/]/ : '/')
  if (parts[0] === '..') return undefined
  // relative() folds case on Windows; components must still match exactly, apart from the drive letter
  const exact = lib.join(base, ...parts)
  const fold = (p: string) => platform === 'win32' ? p.replace(/^[a-z]:/, d => d.toUpperCase()) : p
  return fold(exact) === fold(lib.normalize(candidate)) ? parts : undefined
}

export type OpenOptions = {
  platform?: NodeJS.Platform
  /** Test seam: runs between the advisory checks and the open, where a swap would have to land */
  beforeOpen?: () => Promise<void> | void
}

/**
 * Opens the supplied path for an upload of `kind` (§9.2 steps 2–3) and returns the open descriptor, or throws an
 * UploadRefusal. The caller owns the descriptor and must close it.
 */
export async function openUploadSource(path: string, kind: McpUploadKind, uploads: UploadRoots, options: OpenOptions = {}): Promise<OpenedSource> {
  const platform = options.platform ?? process.platform
  const { provider, roots } = uploads
  if (!provider || !roots.length) throw new UploadRefusal('cloud.upload_unavailable', 'no_upload_root', 'Uploads are off: the bridge was started without a usable --upload-root')
  // Step 2: the path as supplied, before anything resolves it
  const rule = checkMcpLocalPath(path)
  if (rule) throw refusePath(rule, `The path is refused (${rule})`)

  let root: PinnedRoot | undefined
  let parts: string[] | undefined
  const lib = platform === 'win32' ? win32 : posix
  if (lib.isAbsolute(path) && (platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(path))) {
    for (const candidate of roots) {
      parts = lexicalRelative(candidate.supplied, path, platform) ?? lexicalRelative(candidate.real, path, platform)
      if (parts) { root = candidate; break }
    }
    if (!root) throw refusePath('outside_root', 'The path is not inside an upload root')
  } else if (isAbsolute(path) || /^[\\/]/.test(path)) {
    throw refusePath('outside_root', 'The path is not inside an upload root')
  } else {
    if (roots.length !== 1) throw refusePath('ambiguous_root', 'There are several upload roots; pass an absolute path inside one of them')
    root = roots[0]!
    parts = path.split(platform === 'win32' ? /[\\/]/ : '/')
  }
  if (!parts?.length || parts.some(part => part === '' || part.startsWith('.'))) throw refusePath('dot_segment', 'The path is refused (dot_segment)')
  const candidate = lib.join(root.real, ...parts)

  // Step 3.1, advisory only: the resolved path must sit inside the root
  let resolved: string
  try {
    resolved = await realpath(candidate)
  } catch (error) {
    throw (error as { code?: string }).code === 'ENOENT' ? refusePath('not_found', 'The file does not exist') : refusePath('unreadable', 'The file cannot be read')
  }
  const realParts = provider.components(resolved)
  const rootRealParts = provider.components(root.real)
  if (!realParts || !rootRealParts || realParts.length <= rootRealParts.length || !isPrefix(rootRealParts, realParts)) {
    throw refusePath('outside_root', 'The path leads outside its upload root')
  }
  await verifyRoot(root, provider)
  await options.beforeOpen?.()

  // Step 3.2: open beneath the held root, without following a link and without blocking
  let fd: number
  try {
    fd = await provider.openBeneath(root, parts)
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === 'ELOOP' || code === 'EMLINK') throw refusePath('link', 'The path is a link or reparse point')
    if (code === 'ENOENT' || code === 'ENOTDIR') throw refusePath('not_found', 'The file does not exist')
    if (code === 'EBUSY') throw refusePath('busy', 'Another program has the file open for writing')
    if (code === 'ENOTREG' || code === 'EISDIR' || code === 'ENXIO') throw refusePath('not_regular', 'The path is not a regular file')
    throw refusePath('unreadable', 'The file cannot be opened')
  }
  try {
    // Step 3.3: a FIFO or device never blocked the open; it is refused here
    let stats: BigIntStats | Stats
    try { stats = await fstatBig(fd) } catch { throw refusePath('unreadable', 'The file cannot be read') }
    if (!stats.isFile()) throw refusePath('not_regular', 'The path is not a regular file')
    // Step 3.4: the deciding check, from the open handle itself, against the root handle's path read just after it.
    // The two reads are one observation: a root that moved, or was swapped and restored, shows in the second one.
    let handlePath: string
    try { handlePath = await provider.handlePath(fd) } catch { throw refusePath('outside_root', 'The open file has no verifiable path') }
    const rootNow = await verifyRoot(root, provider)
    const handleParts = provider.components(handlePath)
    if (!handleParts || handleParts.length <= rootNow.length || !isPrefix(rootNow, handleParts)) {
      throw refusePath('outside_root', 'The opened file is outside its upload root')
    }
    if (handleParts.slice(rootNow.length).some(part => part.startsWith('.'))) throw refusePath('dot_segment', 'The opened file is under a hidden directory')
    const name = handleParts[handleParts.length - 1]!
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 ? name.slice(dot).toLowerCase() : ''
    const mime = MCP_UPLOAD_MIME[extension]
    if (classifyUploadName(name) !== kind || !mime) throw new UploadRefusal('cloud.upload_kind_mismatch', 'kind', `The file is not an uploadable ${kind}`)
    return { fd, name, extension, kind, mime, root }
  } catch (error) {
    closeQuietly(fd)
    throw error
  }
}

/**
 * Reads the held root handle's kernel path now: it must still be its startup path, and that path must still name the
 * pinned directory. Returns the components just read.
 */
async function verifyRoot(root: PinnedRoot, provider: HandlePathProvider): Promise<string[]> {
  const replaced = refusePath('root_changed', 'The upload root was moved or replaced since the bridge started; restart it')
  let now: string
  try { now = await provider.handlePath(root.fd) } catch { throw replaced }
  const parts = provider.components(now)
  if (now !== root.handlePath || !parts) throw replaced
  try {
    const current = await stat(root.real, { bigint: true })
    if (current.dev !== root.dev || current.ino !== root.ino) throw replaced
  } catch {
    throw replaced
  }
  return parts
}
