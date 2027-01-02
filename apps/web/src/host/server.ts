import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { open, readFile, rm, stat } from 'node:fs/promises'
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { basename, extname, join, normalize, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { BACKUP_LIMITS, CloudErrorEnvelope, LOCAL_IMAGE_LIMITS, WRITING_LIMITS, RequestId, sniffImageMime, type AssetVersionView, type ClientDeclaration, type ErrorData } from '@vis/protocol'
import { WebSocketServer } from 'ws'
import { HOST_ID_PREFIX, LinkError, openStudiodLink, type StudiodLink } from './studiod-link'
import { builtinFontFile } from './fonts'
import { makeTempDir } from './temp-dir'

export const MAX_UPLOAD_BYTES = 2 * 1024 ** 3

export type WebHostOptions = {
  socketPath: string
  tokenPath: string
  /** RFC 0063: passed on with every connection this host opens, the page's included */
  client?: ClientDeclaration | undefined
  /** Browser build output directory */
  staticDir: string
  /** Random port by default */
  port?: number
  maxUploadBytes?: number
  /** How long a cloud upload to studiod may go without any traffic before it is given up (W4 §6.2) */
  cloudUploadIdleMs?: number
}

/** studiod may hash and stage a large file after its last byte, so the idle limit is generous. */
const CLOUD_UPLOAD_IDLE_MS = 5 * 60_000

export type WebHost = {
  url: string
  port: number
  token: string
  /**
   * RFC 0065: refuses new uploads and downloads of exports from here on. When one is already running nothing changes, and the
   * answer says how many. The page keeps its connection, because it still has to save.
   */
  pause(): { paused: true } | { paused: false; transfers: number }
  /** Closes every connection to studiod, the cached ones included, and opens no other until resume. Resolves when none is left. */
  releaseLinks(): Promise<void>
  resume(): void
  close(): Promise<void>
}

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon',
}

const DOWNLOAD_EXTENSIONS: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'video/webm': '.webm', 'video/x-matroska': '.mkv',
  'model/gltf-binary': '.glb',
}

/**
 * Local web host (0006): listens only on 127.0.0.1. Pages and scripts are public; WebSocket, assets, and uploads require the startup-generated token,
 * with Host checks against DNS rebinding and Origin checks against cross-site access from other pages.
 */
export async function createWebHost(opts: WebHostOptions): Promise<WebHost> {
  const token = randomBytes(24).toString('base64url')
  const maxUpload = opts.maxUploadBytes ?? MAX_UPLOAD_BYTES
  let port = 0
  const origin = () => `http://127.0.0.1:${port}`
  const links = new Set<StudiodLink>()
  const opening = new Set<Promise<unknown>>()
  let paused = false
  let released = false
  let transfers = 0
  const updating = () => new LinkError('unavailable', 'The app is updating', { code: 'unavailable', reason: 'runtime.upgrading' })
  let linkGone = () => {}
  /** Ends connections that wait for a greeting; a daemon that hangs would otherwise hold up releaseLinks for good */
  let opened = new AbortController()

  /** The one way to studiod, so releaseLinks can account for connections that are still being opened. */
  function openLink(handlers: { onMessage?: (line: string) => void; onClose?: () => void } = {}): Promise<StudiodLink> {
    if (released) return Promise.reject(updating())
    let link: StudiodLink | undefined
    const pending = openStudiodLink({
      socketPath: opts.socketPath, tokenPath: opts.tokenPath, client: opts.client, signal: opened.signal, ...handlers,
      onClose: () => { if (link) links.delete(link); handlers.onClose?.(); linkGone() },
    }).then(ready => {
      if (!ready.closed) links.add(link = ready)
      if (released) { ready.close(); throw updating() }
      return ready
    })
    opening.add(pending)
    const settled = () => { opening.delete(pending) }
    pending.then(settled, settled)
    return pending
  }

  // Assets and uploads access studiod through one host-owned connection per space
  const services = new Map<string, Promise<StudiodLink>>()
  let seriesLink: Promise<StudiodLink> | undefined
  function seriesService() {
    seriesLink ??= openLink({ onClose: () => { seriesLink = undefined } })
    seriesLink.catch(() => { seriesLink = undefined })
    return seriesLink
  }
  function service(spaceId: string): Promise<StudiodLink> {
    let link = services.get(spaceId)
    if (!link) {
      link = openLink({ onClose: () => services.delete(spaceId) })
        .then(async l => {
          try {
            await l.call('events.subscribe', { spaceId })
          } catch (error) {
            // For missing spaces and similar cases, close the handshaken connection so repeated requests do not accumulate connections and delay studiod idle exit
            l.close()
            throw error
          }
          return l
        })
      link.catch(() => services.delete(spaceId))
      services.set(spaceId, link)
    }
    return link
  }

  const hostOk = (req: IncomingMessage) => req.headers.host === `127.0.0.1:${port}`
  const tokenOk = (url: URL) => {
    const given = Buffer.from(url.searchParams.get('t') ?? '')
    const expected = Buffer.from(token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      if (!res.headersSent) sendError(res, error instanceof LinkError && error.code === 'unavailable' ? 503 : error instanceof LinkError && error.code === 'forbidden' ? 403 : 500, errorCode(error), errorMessage(error), error instanceof LinkError ? error.data : undefined)
      else res.destroy()
    })
  })

  /** What an update must not cut: files on their way in, and exports on their way out. Previews and playback start again. */
  const isTransfer = ({ pathname, searchParams }: URL) => pathname === '/upload' || /^\/(?:cloud-uploads|exports|writing-exports)\//.test(pathname)
    || (pathname.startsWith('/assets/') && searchParams.get('download') === '1')

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!hostOk(req)) return sendError(res, 403, 'forbidden', 'Host mismatch', { reason: 'host.host_mismatch' })
    const url = new URL(req.url ?? '/', origin())
    // A request without the token is refused below and is nobody's transfer
    if (!isTransfer(url) || !tokenOk(url)) return route(req, res, url)
    if (paused) {
      if (url.pathname.startsWith('/cloud-uploads/')) return cloudFail(res, 503, 'unavailable', 'The app is updating')
      return sendError(res, 503, 'unavailable', 'The app is updating', { reason: 'runtime.upgrading' })
    }
    // Counted from the first byte: studiod hears of an upload only after all of it has arrived
    transfers++
    try { return await route(req, res, url) } finally { transfers-- }
  }

  async function route(req: IncomingMessage, res: ServerResponse, url: URL) {
    const font = url.pathname.match(/^\/fonts\/([^/]+)$/)
    if (font) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      const path = builtinFontFile(decodeURIComponent(font[1]!))
      const info = path ? await stat(path).catch(() => undefined) : undefined
      if (!path || !info?.isFile()) return sendError(res, 404, 'unavailable', 'Bundled font is missing; run pnpm fonts:fetch', { reason: 'media.font_missing' })
      res.writeHead(200, { 'Content-Type': extname(path).toLowerCase() === '.otf' ? 'font/otf' : 'font/ttf', 'Content-Length': info.size, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' })
      if (req.method === 'HEAD') return res.end()
      await pipeline(createReadStream(path), res).catch(() => {})
      return
    }
    const exported = url.pathname.match(/^\/exports\/([^/]+)\/([^/]+)$/)
    if (exported) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      let file
      try { file = await (await service(decodeURIComponent(exported[1]!))).call('media.exportDownload', { taskId: decodeURIComponent(exported[2]!) }) }
      catch (error) {
        if (error instanceof LinkError && error.code === 'not_found') return sendError(res, 404, error.code, error.message, error.data)
        if (error instanceof URIError || (error instanceof LinkError && error.code === 'invalid_params')) return sendError(res, 400, 'invalid_params', 'Invalid export task', { reason: 'media.task_not_found' })
        throw error
      }
      const info = await stat(file.path).catch(() => undefined)
      if (!info?.isFile()) return sendError(res, 404, 'not_found', 'The MOV export is unavailable or has expired; export it again', { reason: 'media.export_expired' })
      const range = parseRange(req.headers.range, info.size)
      if (range === 'invalid') { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end() }
      res.writeHead(range ? 206 : 200, {
        'Content-Type': 'video/quicktime', 'Content-Length': range ? range.end - range.start + 1 : info.size,
        'Content-Disposition': `attachment; filename="${file.filename.replace(/[^a-zA-Z0-9_.-]/g, '_')}"`,
        'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` } : {}),
      })
      if (req.method === 'HEAD') return res.end()
      await pipeline(createReadStream(file.path, range ?? {}), res).catch(() => {})
      return
    }
    // RFC 0059 1C: chapter exports and the print view. One-time IDs bound to their work; a GET without a range uses one of
    // the three downloads, HEAD and range requests do not
    const writingExport = url.pathname.match(/^\/writing-exports\/([^/]+)\/([^/]+)$/)
    if (writingExport) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      let file
      try {
        const consume = req.method === 'GET' && !req.headers.range
        file = await (await service(decodeURIComponent(writingExport[1]!))).call('writing.exportDownload', { exportId: decodeURIComponent(writingExport[2]!), consume })
      } catch (error) {
        if (error instanceof LinkError && (error.code === 'not_found' || error.code === 'forbidden')) return sendError(res, 404, 'not_found', 'This export has expired; export again', { reason: 'writing.export_expired' })
        if (error instanceof URIError || (error instanceof LinkError && error.code === 'invalid_params')) return sendError(res, 404, 'not_found', 'This export has expired; export again', { reason: 'writing.export_expired' })
        throw error
      }
      const info = await stat(file.path).catch(() => undefined)
      if (!info?.isFile()) return sendError(res, 404, 'not_found', 'This export has expired; export again', { reason: 'writing.export_expired' })
      const range = parseRange(req.headers.range, info.size)
      if (range === 'invalid') { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end() }
      const inline = file.disposition === 'inline'
      res.writeHead(range ? 206 : 200, {
        'Content-Type': file.mime, 'Content-Length': range ? range.end - range.start + 1 : info.size,
        'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', file.fileName),
        'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        // The print view is shown, so its own inline styles apply; nothing else may run or load
        'Content-Security-Policy': inline ? "default-src 'none'; style-src 'unsafe-inline'" : "sandbox; default-src 'none'",
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` } : {}),
      })
      if (req.method === 'HEAD') return res.end()
      await pipeline(createReadStream(file.path, range ?? {}), res).catch(() => {})
      return
    }
    const asset = url.pathname.match(/^\/assets\/([^/]+)\/([^/]+)$/)
    if (asset) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      return serveAsset(req, res, decodeURIComponent(asset[1]!), decodeURIComponent(asset[2]!), url.searchParams.get('download') === '1')
    }
    const seriesMedia = url.pathname.match(/^\/series-media\/([^/]+)\/([^/]+)$/)
    if (seriesMedia) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      const link = await seriesService()
      let media: { path: string; mime: string }
      try { media = await link.call('series.mediaGet', { seriesId: decodeURIComponent(seriesMedia[1]!), refId: decodeURIComponent(seriesMedia[2]!) }) }
      catch (error) {
        // A malformed URL is the client's fault, not a server failure.
        if (error instanceof URIError) return sendError(res, 404, 'not_found', 'Series reference does not exist', { reason: 'series.ref_not_found' })
        if (error instanceof LinkError && error.code === 'not_found') return sendError(res, 404, 'not_found', error.message, error.data)
        if (error instanceof LinkError && error.code === 'invalid_params') return sendError(res, 400, 'invalid_params', error.message, error.data)
        throw error
      }
      const info = await stat(media.path).catch(() => undefined)
      if (!info?.isFile()) return sendError(res, 404, 'not_found', 'Series reference file is missing', { reason: 'series.ref_not_found' })
      const headers = { 'Content-Type': media.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'" }
      const range = parseRange(req.headers.range, info.size)
      if (range === 'invalid') { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end() }
      res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': range ? range.end - range.start + 1 : info.size,
        ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` } : {}) })
      if (req.method === 'HEAD') return res.end()
      await pipeline(createReadStream(media.path, range ?? {}), res).catch(() => {})
      return
    }
    const preview = url.pathname.match(/^\/previews\/([^/]+)\/([^/]+)\/(filmstrip|poster|thumbnail)$/)
    if (preview) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      return servePreview(req, res, decodeURIComponent(preview[1]!), decodeURIComponent(preview[2]!), preview[3] as 'filmstrip' | 'poster' | 'thumbnail')
    }
    // edit-perf Phase 2 scrub proxies: local only (hosted projects have no route), resolved by studiod from the name
    const scrub = url.pathname.match(/^\/scrub\/([^/]+)\/([^/]+)\/([^/]+)$/)
    if (scrub) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      return serveScrub(req, res, scrub[1]!, scrub[2]!, scrub[3]!)
    }
    const localImage = url.pathname.match(/^\/local-images\/([^/]+)\/([^/]+)$/)
    if (localImage) {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
      if (req.headers.origin && req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      return serveLocalImage(req, res, localImage[1]!, localImage[2]!)
    }
    // studiod's local upload ids follow protocol LocalId (zod uuid(): version 1-8 with the RFC variant, or nil/max),
    // in the canonical lowercase studiod emits; nothing else is forwarded.
    const cloudUpload = url.pathname.match(/^\/cloud-uploads\/(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/)
    if (cloudUpload) {
      // Refused here, before anything reaches studiod: the page must be this host's own, with its startup token.
      if (!tokenOk(url)) return cloudFail(res, 403, 'forbidden', 'Invalid token')
      if (req.method !== 'POST') return cloudFail(res, 405, 'invalid_params', 'Only POST is supported')
      if (req.headers.origin !== origin()) return cloudFail(res, 403, 'forbidden', 'Origin mismatch')
      return proxyCloudUpload(req, res, cloudUpload[0])
    }
    if (url.pathname === '/upload') {
      if (!tokenOk(url)) return sendError(res, 403, 'forbidden', 'Invalid token', { reason: 'host.invalid_token' })
      if (req.method !== 'POST') return sendError(res, 405, 'invalid_params', 'Only POST is supported', { reason: 'host.method_not_allowed', params: { method: 'POST' } })
      if (req.headers.origin !== origin()) return sendError(res, 403, 'forbidden', 'Origin mismatch', { reason: 'host.origin_mismatch' })
      return upload(req, res, url)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'invalid_params', 'Only GET is supported', { reason: 'host.method_not_allowed', params: { method: 'GET' } })
    return serveStatic(res, url.pathname)
  }

  /**
   * RFC 0051 amendment: a read-only image from a session's project root or working directory, by an opaque handle.
   * studiod re-checks containment; the host then serves only the file it opened if that is the file studiod checked,
   * and only bytes that sniff as a raster image. Every refusal is the same 404, and nothing logs the path.
   */
  async function serveLocalImage(req: IncomingMessage, res: ServerResponse, spaceId: string, handle: string) {
    const missing = () => sendError(res, 404, 'not_found', 'Local image is not available', { reason: 'host.local_image_not_found' })
    if (!/^[A-Za-z0-9_-]{24}$/.test(handle)) return missing()
    // Every refusal is the same 404, a malformed escape in the space segment included
    try { spaceId = decodeURIComponent(spaceId) } catch { return missing() }
    let file: { path: string; dev: string; ino: string }
    try { file = await (await service(spaceId)).call('asset.localImage', { handle }) }
    catch (error) {
      if (error instanceof LinkError && (error.code === 'not_found' || error.code === 'invalid_params')) return missing()
      throw error
    }
    const fd = await open(file.path, 'r').catch(() => undefined)
    if (!fd) return missing()
    let bytes: Buffer
    try {
      const info = await fd.stat({ bigint: true })
      if (!info.isFile() || String(info.dev) !== file.dev || String(info.ino) !== file.ino || info.size > BigInt(LOCAL_IMAGE_LIMITS.bytes)) return missing()
      bytes = Buffer.alloc(Number(info.size))
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      bytes = bytes.subarray(0, offset)
    } catch {
      // A stat or read error names the file; the image is simply not available
      return missing()
    } finally { await fd.close() }
    const mime = sniffImageMime(bytes)
    if (!mime) return missing()
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': bytes.length,
      // The file can change in place; never reuse a cached copy
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'",
    })
    res.end(req.method === 'HEAD' ? undefined : bytes)
  }

  async function servePreview(req: IncomingMessage, res: ServerResponse, spaceId: string, assetVersionId: string, kind: 'filmstrip' | 'poster' | 'thumbnail') {
    let path: string | undefined
    try {
      const view = await (await service(spaceId)).call('media.preview', { assetVersionId, kind })
      if (view.kind === kind) path = view.path
    } catch (error) {
      if (error instanceof LinkError && error.code === 'not_found') return sendError(res, 404, 'not_found', 'Media preview does not exist', { reason: 'host.preview_not_found' })
      if (error instanceof LinkError && error.code === 'invalid_params') return sendError(res, 400, error.code, error.message, error.data)
      throw error
    }
    const info = path ? await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    }) : undefined
    if (!path || !info?.isFile()) return sendError(res, 404, 'not_found', 'Media preview has no local file', { reason: 'host.preview_file_missing' })
    res.writeHead(200, {
      // Thumbnails of transparent images are PNGs (packages/assets/src/preview.ts); everything else is a JPEG
      'Content-Type': extname(path).toLowerCase() === '.png' ? 'image/png' : 'image/jpeg',
      'Content-Length': info.size,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'",
    })
    if (req.method === 'HEAD') return res.end()
    await pipeline(createReadStream(path), res).catch(() => {})
  }

  async function serveScrub(req: IncomingMessage, res: ServerResponse, spaceId: string, assetVersionId: string, file: string) {
    const missing = () => sendError(res, 404, 'not_found', 'Scrub proxy does not exist', { reason: 'media.scrub_not_found' })
    let path: string
    try { path = (await (await service(decodeURIComponent(spaceId))).call('media.scrubFile', { assetVersionId: decodeURIComponent(assetVersionId), file: decodeURIComponent(file) })).path }
    catch (error) {
      // A malformed or unknown name is a missing file: the player falls back to the original
      if (error instanceof URIError || (error instanceof LinkError && (error.code === 'not_found' || error.code === 'invalid_params'))) return missing()
      throw error
    }
    const info = await stat(path).catch(() => undefined)
    if (!info?.isFile()) return missing()
    const range = parseRange(req.headers.range, info.size)
    if (range === 'invalid') { res.writeHead(416, { 'Content-Range': `bytes */${info.size}` }); return res.end() }
    // Every publication has a new name, so the bytes behind one URL never change
    res.writeHead(range ? 206 : 200, {
      'Content-Type': 'video/mp4', 'Content-Length': range ? range.end - range.start + 1 : info.size, 'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; media-src 'self'",
      ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` } : {}),
    })
    if (req.method === 'HEAD') return res.end()
    await pipeline(createReadStream(path, range ?? {}), res).catch(() => {})
  }

  async function serveAsset(req: IncomingMessage, res: ServerResponse, spaceId: string, assetVersionId: string, download: boolean) {
    let view: AssetVersionView
    try {
      view = await (await service(spaceId)).call('asset.get', { assetVersionId })
    } catch (error) {
      if (error instanceof LinkError && error.code === 'not_found') return sendError(res, 404, 'not_found', error.message, error.data)
      throw error
    }
    if (!view.path) return sendError(res, 404, 'not_found', 'Asset has no local file', { reason: 'host.asset_file_missing' })
    const { size } = await stat(view.path)
    const headers: Record<string, string | number> = {
      'Content-Type': view.mime,
      'Accept-Ranges': 'bytes',
      // Content-addressed; the same version never changes content
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'",
    }
    if (download) {
      let name = (view.displayName ?? '').replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, '_').trim().replace(/^\.+|\.+$/g, '')
      if (!name) name = `${view.kind}-${new Date().toISOString().slice(0, 10)}`
      if (!extname(name)) name += DOWNLOAD_EXTENSIONS[view.mime] ?? '.bin'
      const ascii = name.replace(/[^\x20-\x7e]/g, '_')
      const encoded = encodeURIComponent(name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
      headers['Content-Disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
    }
    const range = parseRange(req.headers.range, size)
    if (range === 'invalid') {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` })
      return res.end()
    }
    if (range) {
      res.writeHead(206, { ...headers, 'Content-Length': range.end - range.start + 1, 'Content-Range': `bytes ${range.start}-${range.end}/${size}` })
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': size })
    }
    if (req.method === 'HEAD') return res.end()
    await pipeline(createReadStream(view.path, range ?? {}), res).catch(() => {})
  }

  async function upload(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.searchParams.get('kind') === 'work-backup') return uploadWorkBackup(req, res, url)
    const spaceId = url.searchParams.get('space')
    const name = basename(url.searchParams.get('name') ?? '')
    if (!spaceId || !name) return sendError(res, 400, 'invalid_params', 'space and name are required', { reason: 'upload.missing_fields' })
    const requestId = url.searchParams.get('requestId') ?? undefined
    const contentHash = url.searchParams.get('contentHash') ?? undefined
    if (requestId && (!RequestId.safeParse(requestId).success || !contentHash?.match(/^[a-f0-9]{64}$/))) return sendError(res, 400, 'invalid_params', 'Content-addressed uploads require a valid requestId and SHA-256 hash', { reason: 'upload.invalid_identity' })
    const fontLimit = /\.[ot]tf$/i.test(name) && url.searchParams.get('kind') !== 'skill' && maxUpload >= 50 * 1024 ** 2
    const modelUpload = /\.glb$/i.test(name) && !['skill', 'writing'].includes(url.searchParams.get('kind') ?? '')
    const writingUpload = url.searchParams.get('kind') === 'writing'
    const modelLimit = modelUpload && maxUpload >= 32 * 1024 ** 2
    const limit = writingUpload ? Math.min(maxUpload, WRITING_LIMITS.uploadBytes) : modelUpload ? Math.min(maxUpload, 32 * 1024 ** 2) : fontLimit ? 50 * 1024 ** 2 : maxUpload
    const tooLarge = () => sendError(res, 413, 'invalid_params', 'File too large', modelLimit ? { reason: 'asset.model_too_large' } : fontLimit ? { reason: 'asset.font_too_large' } : { reason: 'upload.too_large', params: { maxBytes: limit } })
    if (Number(req.headers['content-length'] ?? 0) > limit) return tooLarge()
    const dir = await makeTempDir('vis-web-upload-')
    let view: unknown
    try {
      try {
        // Client names can be invalid or too long for the file system; asset imports keep them as displayName.
        const file = join(dir, writingUpload || url.searchParams.get('kind') === 'skill' ? name : `upload${extname(name)}`)
        let received = 0
        req.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > limit) req.destroy(new Error('File too large'))
        })
        try {
          await pipeline(req, createWriteStream(file))
        } catch {
          return received > limit
            ? tooLarge()
            : sendError(res, 400, 'invalid_params', 'Upload interrupted', { reason: 'upload.interrupted' })
        }
        const link = await service(spaceId)
        view = writingUpload
          ? await link.call('writing.importPreview', { path: file })
          : url.searchParams.get('kind') === 'skill'
          ? await link.call('skill.stage', { spaceId, path: file })
          : await link.call('asset.import', { requestId: requestId ?? `web-${randomUUID()}`, path: file, displayName: name, sourceFilename: name, ...(contentHash ? { contentHash } : {}) })
      } finally {
        // Staging or import has copied the source; clean uploaded files before both success and failure acknowledgments
        await rm(dir, { recursive: true, force: true })
      }
    } catch (error) {
      if (error instanceof LinkError && (error.code === 'invalid_params' || error.code === 'not_found')) return sendError(res, 400, error.code, error.message, error.data)
      // A source studiod cannot read (file mode, macOS privacy) is a permission failure, not a server fault.
      if (error instanceof LinkError && error.code === 'forbidden') return sendError(res, 403, error.code, error.message, error.data)
      throw error
    }
    sendJson(res, 200, view)
  }

  /**
   * RFC 0059 1C: a backup file picked in the browser restores as a new work. A restore belongs to no project, so it goes
   * over the global link; studiod copies the file into the new work, and the temporary copy goes before the answer.
   */
  async function uploadWorkBackup(req: IncomingMessage, res: ServerResponse, url: URL) {
    const requestId = url.searchParams.get('requestId') ?? ''
    if (!RequestId.safeParse(requestId).success) return sendError(res, 400, 'invalid_params', 'A valid requestId is required', { reason: 'upload.invalid_identity' })
    const limit = Math.min(maxUpload, BACKUP_LIMITS.maxBytes)
    const tooLarge = () => sendError(res, 413, 'invalid_params', 'File too large', { reason: 'upload.too_large', params: { maxBytes: limit } })
    if (Number(req.headers['content-length'] ?? 0) > limit) return tooLarge()
    const dir = await makeTempDir('vis-web-backup-')
    let summary: unknown
    try {
      try {
        // The client name is never used on disk: studiod reads the manifest, not the name
        const file = join(dir, 'restore.visworkbackup')
        let received = 0
        req.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > limit) req.destroy(new Error('File too large'))
        })
        try { await pipeline(req, createWriteStream(file)) }
        catch { return received > limit ? tooLarge() : sendError(res, 400, 'invalid_params', 'Upload interrupted', { reason: 'upload.interrupted' }) }
        summary = await (await seriesService()).call('writing.backupRestore', { requestId, path: file })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    } catch (error) {
      if (error instanceof LinkError && (error.code === 'invalid_params' || error.code === 'not_found')) return sendError(res, 400, error.code, error.message, error.data)
      if (error instanceof LinkError && error.code === 'forbidden') return sendError(res, 403, error.code, error.message, error.data)
      throw error
    }
    sendJson(res, 200, summary)
  }

  /**
   * W4 §6.2: streams a Desktop cloud upload to studiod's sibling upload endpoint, which holds the device bearer. The
   * body is piped, never buffered; the UI credential is attached here and the renderer never sees it. A browser that
   * disconnects aborts the upstream stream, and studiod's own status and error envelope come back unchanged.
   */
  async function proxyCloudUpload(req: IncomingMessage, res: ServerResponse, path: string) {
    let credential: string
    // studiod replaces its credential on every start, so it is read per upload.
    try { credential = await readFile(opts.tokenPath, 'utf8') }
    catch { return cloudFail(res, 503, 'unavailable', 'studiod is not running') }
    const length = req.headers['content-length']
    const upstream = request({
      socketPath: opts.socketPath + '.uploads', path, method: 'POST',
      headers: { 'Authorization': `Bearer ${credential}`, 'Content-Type': 'application/octet-stream', ...(length !== undefined ? { 'Content-Length': length } : {}) },
    })
    // The page went away mid-upload (abort, closed window): stop the upstream stream at once.
    res.on('close', () => { if (!res.writableFinished) upstream.destroy() })
    // A studiod that accepts the stream and then never answers must not hold the page forever: the error path below
    // answers 503, and the UploadClient retries or reads the status.
    upstream.setTimeout(opts.cloudUploadIdleMs ?? CLOUD_UPLOAD_IDLE_MS, () => upstream.destroy(new Error('Upload timed out')))
    await new Promise<void>(resolve => {
      upstream.on('response', response => {
        const status = response.statusCode ?? 502
        if (status >= 200 && status <= 299) {
          response.resume()
          res.writeHead(204, { 'Cache-Control': 'no-store' })
          res.end()
          return resolve()
        }
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', (chunk: Buffer) => { size += chunk.length; if (size <= MAX_ERROR_BYTES) chunks.push(chunk) })
        response.on('error', () => { res.destroy(); resolve() })
        response.on('end', () => {
          let body: unknown
          try { body = size <= MAX_ERROR_BYTES ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined } catch { body = undefined }
          const parsed = CloudErrorEnvelope.safeParse(body)
          const { code, message, reason, params } = parsed.success ? parsed.data.error : { code: 'unavailable', message: 'Upload interrupted', reason: 'cloud.request_failed', params: undefined }
          cloudFail(res, status >= 400 && status <= 599 ? status : 502, code, message, reason, params)
          resolve()
        })
      })
      upstream.on('error', () => {
        if (!res.headersSent && !res.destroyed) cloudFail(res, 503, 'unavailable', 'Upload interrupted')
        else res.destroy()
        resolve()
      })
      // A failed or aborted request body tears the upstream down with it.
      pipeline(req, upstream).catch(() => upstream.destroy())
    })
  }

  async function serveStatic(res: ServerResponse, pathname: string) {
    // resolve removes trailing separators, which would otherwise cause false out-of-bounds results
    const root = resolve(opts.staticDir)
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '')
    const target = join(root, rel)
    if (target !== root && !target.startsWith(root + sep)) return sendError(res, 403, 'forbidden', 'Path is outside the root', { reason: 'host.path_outside_root' })
    let file = target
    let info = await stat(file).catch(() => null)
    // Frontend routing: unknown paths fall back to index.html
    if (!info?.isFile()) {
      file = join(root, 'index.html')
      info = await stat(file).catch(() => null)
      if (!info?.isFile()) return sendError(res, 404, 'not_found', 'UI has not been built', { reason: 'host.ui_not_built' })
    }
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES[extname(file)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    await pipeline(createReadStream(file), res).catch(() => {})
  }

  // Each browser connection has a corresponding UI connection to studiod; forward JSON-RPC unchanged
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', origin())
    const reject = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    }
    if (!hostOk(req) || url.pathname !== '/ws' || !tokenOk(url) || req.headers.origin !== origin()) return reject(403, 'Forbidden')
    const buffered: string[] = []
    let ws: import('ws').WebSocket | undefined
    openLink({
      onMessage: line => { if (ws) ws.send(line); else buffered.push(line) },
      onClose: () => ws?.close(1011, 'studiod_closed'),
    }).then(
      link => {
        wss.handleUpgrade(req, socket, head, client => {
          ws = client
          const { capabilities, people, userId, runtimeEpoch } = link.server
          const collaboration = Boolean(capabilities?.collaboration || people || userId)
          if (collaboration || runtimeEpoch) {
            client.send(JSON.stringify({ jsonrpc: '2.0', method: 'runtime.hostChanged', params: {
              ...(collaboration ? {
                ...(capabilities ? { capabilities } : {}), ...(people ? { people } : {}), ...(userId ? { userId } : {}),
              } : {}),
              ...(runtimeEpoch ? { runtimeEpoch } : {}),
            } }))
          }
          for (const line of buffered.splice(0)) client.send(line)
          client.on('message', data => {
            const line = data.toString()
            const problem = checkClientMessage(line)
            if (problem) {
              client.send(JSON.stringify({ jsonrpc: '2.0', id: problem.id, error: { code: -32600, message: problem.message, data: { code: 'forbidden' } } }))
              return
            }
            link.send(line)
          })
          client.on('close', () => link.close())
        })
      },
      () => reject(503, 'Service Unavailable'),
    )
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve())
  })
  port = (server.address() as AddressInfo).port

  return {
    url: `${origin()}/#t=${token}`,
    port,
    token,
    pause() {
      if (transfers) return { paused: false, transfers }
      paused = true
      return { paused: true }
    },
    async releaseLinks() {
      released = true
      opened.abort(updating())
      for (const client of wss.clients) client.terminate()
      await Promise.allSettled(opening)
      const gone = new Promise<void>(resolve => { linkGone = () => { if (!links.size) resolve() } })
      for (const link of links) link.close()
      linkGone()
      await gone
    },
    resume() {
      if (released) opened = new AbortController()
      released = false
      paused = false
    },
    async close() {
      for (const client of wss.clients) client.terminate()
      for (const link of links) link.close()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

/** Browsers cannot perform their own handshake or impersonate host request IDs */
function checkClientMessage(line: string): { id: unknown; message: string } | null {
  let msg: { id?: unknown; method?: unknown }
  try {
    msg = JSON.parse(line)
  } catch {
    return { id: null, message: 'Invalid JSON' }
  }
  const id = msg?.id ?? null
  if (typeof msg !== 'object' || msg === null || typeof msg.method !== 'string') return { id, message: 'Missing method' }
  if (msg.method === 'runtime.hello') return { id, message: 'The host performs the handshake' }
  if (typeof id === 'string' && id.startsWith(HOST_ID_PREFIX)) return { id: null, message: `Request id cannot start with ${HOST_ID_PREFIX}` }
  return null
}

/** Supports only one range: bytes=a-b, bytes=a-, or bytes=-n */
/** An ASCII fallback for old clients plus the exact UTF-8 name (RFC 6266), so CJK chapter titles survive the download. */
export function contentDisposition(kind: 'attachment' | 'inline', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%;]/g, '_') || 'download'
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header) return null
  const m = header.match(/^bytes=(\d*)-(\d*)$/)
  if (!m || (m[1] === '' && m[2] === '')) return 'invalid'
  let start: number
  let end: number
  if (m[1] === '') {
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (start > end || start >= size) return 'invalid'
  return { start, end }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

/** An error body from studiod larger than this is not an envelope; it is replaced by the generic one. */
const MAX_ERROR_BYTES = 64 * 1024

/**
 * The cloud error envelope (W4 §3.3), which UploadClient parses. The connection closes, so a refused upload stops
 * sending its body instead of draining it into a request that is already answered.
 */
function cloudFail(res: ServerResponse, status: number, code: string, message: string, reason = 'cloud.request_failed', params?: unknown) {
  if (res.destroyed) return
  res.shouldKeepAlive = false
  const text = JSON.stringify({ error: { code, message, reason, ...(params !== undefined ? { params } : {}) } })
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', 'Connection': 'close' })
  res.end(text)
}

function sendError(res: ServerResponse, status: number, code: string, message: string, data?: Omit<ErrorData, 'code'>) {
  sendJson(res, status, { error: { code, message, data: { code, ...data } } })
}

function errorCode(error: unknown): string {
  return error instanceof LinkError ? error.code : 'internal'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
