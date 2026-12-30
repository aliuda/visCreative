import { createHash } from 'node:crypto'
import { open, rename, rm, stat } from 'node:fs/promises'
import { UpdateManifest, type UpdateArtifact, type UpdateErrorCode, type UpdatePlatform } from '@vis/protocol'

// RFC 0065: everything the updater reads from the network. Two origins have to agree about a package: the website's feed and
// SHA256SUMS on GitHub. Addresses are built here and never taken from what was read.

const REPOSITORY = 'https://github.com/aliuda/visCreative'
/** Where GitHub keeps release files; the only place a download may be sent on to */
const ASSET_HOST = 'release-assets.githubusercontent.com'
const MAX_REDIRECTS = 3
const MANIFEST_BYTES = 64 * 1024
const CHECKSUMS_BYTES = 4 * 1024
const READ_TIMEOUT_MS = 15_000
const IDLE_TIMEOUT_MS = 60_000
/** The same for every author: no version, platform, language or identifier */
const HEADERS = { 'User-Agent': 'visCreative-Updater', 'Accept-Language': 'en' }

/** One request and its answer. A redirect is an answer like any other: following it is decided here. */
export type Reply = { status: number; headers: Readonly<Record<string, string | undefined>>; body: AsyncIterable<Uint8Array>; discard(): void }
export type Transport = (url: string, options: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Reply>
export type UpdateOffer = { version: string; platform: UpdatePlatform; sha256: string; size: number; publishedAt: string; notes?: UpdateManifest['notes'] }
export type CachedManifest = { etag: string; manifest: UpdateManifest }

export class UpdateError extends Error {
  constructor(readonly code: UpdateErrorCode, message: string = code) { super(message) }
}

export const assetName = (version: string, platform: UpdatePlatform) => `visCreative-${version}-${platform === 'darwin-arm64' ? 'arm64.dmg' : 'win-x64-setup.exe'}`
const releaseFile = (version: string, name: string) => `${REPOSITORY}/releases/download/v${version}/${name}`
/** The page of one version, or the list of all when none can be recommended */
export const releasePage = (version: string | undefined) => `${REPOSITORY}/releases${version === undefined ? '' : `/tag/v${version}`}`

/** Fails with timed_out when `restart` is not called for this long, and passes the author's own cancel on. */
function deadline(signal: AbortSignal, ms: number) {
  const late = new AbortController()
  const expire = () => late.abort(new UpdateError('timed_out'))
  let timer = setTimeout(expire, ms)
  return { signal: AbortSignal.any([signal, late.signal]), restart() { clearTimeout(timer); timer = setTimeout(expire, ms) }, end() { clearTimeout(timer) } }
}

/** What stopped it, in this order: the cancel or the deadline, a decision made here, and only then the network. */
function failure(error: unknown, signal: AbortSignal): unknown {
  if (signal.aborted) return signal.reason
  return error instanceof UpdateError ? error : new UpdateError('offline')
}

async function request(transport: Transport, url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Reply> {
  try { return await transport(url, { headers: { ...HEADERS, ...headers }, signal }) } catch (error) { throw failure(error, signal) }
}

/** A release file, through GitHub's redirect to its storage and nowhere else. */
async function releaseReply(transport: Transport, url: string, signal: AbortSignal): Promise<Reply> {
  for (let hop = 0; ; hop++) {
    const reply = await request(transport, url, { Accept: '*/*' }, signal)
    if (![301, 302, 303, 307, 308].includes(reply.status)) return reply
    reply.discard()
    let next: URL | undefined
    try { next = new URL(reply.headers.location ?? '') } catch { /* Refused below */ }
    if (hop >= MAX_REDIRECTS || next?.protocol !== 'https:' || next.hostname !== ASSET_HOST || next.port || next.username || next.password) throw new UpdateError('redirect_blocked')
    url = next.href
  }
}

async function readText(reply: Reply, limit: number, code: UpdateErrorCode, signal: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of reply.body) {
      size += chunk.length
      if (size > limit) throw new UpdateError(code)
      chunks.push(chunk)
    }
  } catch (error) { reply.discard(); throw failure(error, signal) }
  return Buffer.concat(chunks).toString('utf8')
}

/** The feed. Without `cached` only a complete new answer counts, as an install needs; a 304 stands for the manifest it was asked with. */
export async function readManifest(transport: Transport, url: string, { cached, signal }: { cached?: CachedManifest | undefined; signal: AbortSignal }): Promise<{ manifest: UpdateManifest; etag?: string }> {
  const limit = deadline(signal, READ_TIMEOUT_MS)
  try {
    const reply = await request(transport, url, { 'Accept': 'application/json', ...(cached ? { 'If-None-Match': cached.etag } : { 'Cache-Control': 'no-cache' }) }, limit.signal)
    if (reply.status === 304 && cached) { reply.discard(); return { manifest: cached.manifest, etag: cached.etag } }
    // The website answers an unknown path with its own page, so the type is checked as well as the status
    if (reply.status !== 200 || reply.headers['content-type']?.split(';')[0]!.trim().toLowerCase() !== 'application/json') {
      reply.discard()
      throw new UpdateError(reply.status >= 500 ? 'offline' : 'manifest_invalid')
    }
    let content: unknown
    const text = await readText(reply, MANIFEST_BYTES, 'manifest_invalid', limit.signal)
    try { content = JSON.parse(text) } catch { throw new UpdateError('manifest_invalid') }
    const parsed = UpdateManifest.safeParse(content)
    if (!parsed.success) throw new UpdateError('manifest_invalid')
    const { manifest, etag } = { manifest: parsed.data, etag: reply.headers.etag }
    for (const [platform, artifact] of Object.entries(manifest.artifacts) as [UpdatePlatform, UpdateArtifact | undefined][]) {
      if (artifact && artifact.url !== releaseFile(manifest.version, assetName(manifest.version, platform))) throw new UpdateError('manifest_invalid')
    }
    return { manifest, ...(etag ? { etag } : {}) }
  } finally { limit.end() }
}

/** The second origin: SHA256SUMS has exactly one line for the file, with the hash the feed gave. */
export async function confirmChecksum(transport: Transport, offer: UpdateOffer, signal: AbortSignal): Promise<void> {
  const limit = deadline(signal, READ_TIMEOUT_MS)
  try {
    const reply = await releaseReply(transport, releaseFile(offer.version, 'SHA256SUMS'), limit.signal)
    if (reply.status !== 200) { reply.discard(); throw new UpdateError('checksums_unavailable') }
    const text = await readText(reply, CHECKSUMS_BYTES, 'checksums_unavailable', limit.signal)
    const name = assetName(offer.version, offer.platform)
    const lines = text.split('\n').filter(line => line.includes(name))
    const match = lines.length === 1 ? /^([a-f0-9]{64}) [ *](\S+)$/.exec(lines[0]!) : null
    if (!match || match[2] !== name) throw new UpdateError('checksums_unavailable')
    if (match[1] !== offer.sha256) throw new UpdateError('checksum_mismatch')
  } catch (error) {
    // For the author it is one thing: the second origin could not confirm the file
    throw error instanceof UpdateError && error.code === 'offline' ? new UpdateError('checksums_unavailable') : error
  } finally { limit.end() }
}

/** Streams the package beside its final name, which it gets only with the right size and hash. Nothing is left after a failure. */
export async function downloadPackage(transport: Transport, offer: UpdateOffer, file: string, { signal, onProgress }: { signal: AbortSignal; onProgress(received: number): void }): Promise<void> {
  const part = `${file}.part`
  const idle = deadline(signal, IDLE_TIMEOUT_MS)
  const disk = async <T>(operation: Promise<T>) => operation.catch(() => { throw new UpdateError('disk_error') })
  let reply: Reply | undefined
  try {
    await disk(rm(part, { force: true }))
    reply = await releaseReply(transport, releaseFile(offer.version, assetName(offer.version, offer.platform)), idle.signal)
    if (reply.status !== 200) throw new UpdateError('offline')
    const target = await disk(open(part, 'wx', 0o600))
    const hash = createHash('sha256')
    let received = 0
    try {
      for await (const chunk of reply.body) {
        idle.signal.throwIfAborted()
        idle.restart()
        received += chunk.length
        if (received > offer.size) throw new UpdateError('size_mismatch')
        hash.update(chunk)
        await disk(target.writeFile(chunk))
        onProgress(received)
      }
      idle.signal.throwIfAborted()
      if (received !== offer.size) throw new UpdateError('size_mismatch')
      if (hash.digest('hex') !== offer.sha256) throw new UpdateError('checksum_mismatch')
      await disk(target.sync())
    } finally { await target.close() }
    await disk(rename(part, file))
  } catch (error) {
    reply?.discard()
    await rm(part, { force: true }).catch(() => {})
    throw failure(error, idle.signal)
  } finally { idle.end() }
}

/** Whether the file on disk is exactly the offered one. */
export async function matchesOffer(file: string, offer: UpdateOffer, signal?: AbortSignal): Promise<boolean> {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile() || info.size !== offer.size) return false
  const hash = createHash('sha256')
  const source = await open(file, 'r').catch(() => undefined)
  if (!source) return false
  try {
    for await (const chunk of source.createReadStream({ autoClose: false, highWaterMark: 1024 * 1024 })) { signal?.throwIfAborted(); hash.update(chunk) }
  } catch (error) { if (signal?.aborted) throw error; return false } finally { await source.close() }
  return hash.digest('hex') === offer.sha256
}
