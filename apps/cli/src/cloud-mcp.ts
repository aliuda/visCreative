// `vis mcp --cloud`: a stdio MCP bridge from a delegated agent to one hosted project, through the request-scoped broker
// (RFC C019 §5.1). The bridge holds one grant token, talks only to its configured origin on fixed paths, and checks the
// server's view of the grant at startup and after any 401. Permission decisions stay on the server; the bridge only
// refuses malformed calls early so nothing malformed reaches the network.
import { createHash, randomUUID } from 'node:crypto'
import {
  CLOUD_MCP_PROTOCOL_VERSIONS, MCP_BROKER_PATHS, MCP_TOOL_NAMES, MCP_TOOLS, McpBrokerError, McpCallResponse, McpEffectiveGrant, McpRevokeRequest, McpRevokeResponse,
  isMcpExportErrorReason, isMcpExportToolName, isMcpToolName, isMcpUploadToolName, jsonByteLength, MCP_EXPORT_INVALID_MESSAGE, mcpExportAnswer,
  McpExportRequestId, MCP_EDIT_LIMITS, MCP_PREVIEW_RESPONSE_BYTES, MCP_UPLOAD_KINDS, MCP_UPLOAD_LIMITS, MCP_UPLOAD_PATHS, MCP_UPLOAD_ROUTE_BYTES,
  MCP_UPLOAD_TOOL_NAMES, MCP_UPLOAD_TOOLS, mcpPreviewDataBytes, mcpToolListing, McpUploadPartReceipt, McpUploadStartRequest, McpUploadStartResponse,
  McpUploadStatusResponse, McpUploadCompleteRequest, parseMcpCanvasEdit, RequestId, type McpEffectiveGrant as EffectiveGrant, type McpToolName,
  type McpExportToolName, type McpUploadStatus, type McpUploadToolName,
} from '@vis/protocol'
import {
  assertGrantId, assertToken, canonicalOrigin, CloudCredentialError, deleteCredential, loadCredential, saveCredential,
  type CloudCredential, type CredentialStoreOptions,
} from './cloud-credentials'
import { createMcpProtocolServer, serveMcpLines, toolError, type McpServer } from './mcp-core'
import { loadHandlePathProvider, openUploadSource, pinUploadRoots, UploadRefusal, type OpenOptions, type ProviderLookup, type UploadRoots } from './upload-containment'
import { createSnapshot, prepareSnapshotDir, snapshotDir, sweepStaleSnapshots, type Snapshot } from './upload-snapshot'

export type CloudFetch = (url: string, init: RequestInit) => Promise<Response>

const SERVER_INFO = { name: 'vis-cloud', version: '0.0.0' }
const TIMEOUT_MS = 30_000
// Body limits while streaming: the grant and revoke routes answer small objects; a tool answers its cap plus the envelope
const CONTROL_BYTES = 16 * 1024
const ENVELOPE_BYTES = 1024
const PART_RECEIPT_BYTES = 4096
const PART_TIMEOUT_MS = 300_000
const PART_RETRIES = 3
const PART_RETRY_MS = 1000
// Each local upload holds a snapshot of up to 200 MiB, and the server keeps at most two open per grant
const LOCAL_UPLOADS = 2

export class CloudBridgeError extends Error {
  constructor(
    readonly code: string, readonly reason: string, message: string, readonly status?: number, readonly params?: Record<string, string | number | boolean>,
    /** The message is the server's text rather than the bridge's own; export tools never pass it on (RFC C3b §4.6) */
    readonly fromServer = false,
  ) {
    super(message)
  }
}

/**
 * Last line of defense for every string the bridge emits: the active token never leaves it. Only that exact value is
 * scrubbed; author text or request IDs that merely look like a token are content and pass through unchanged (RFC §10.3).
 */
export function redact(text: string, ...secrets: (string | undefined)[]): string {
  for (const secret of secrets) if (secret) text = text.split(secret).join('[redacted]')
  return text
}

/** Scrubs every string in a value, object keys included, so a secret cannot ride out in an error code or param name. */
export function redactDeep<T>(value: T, ...secrets: (string | undefined)[]): T {
  if (typeof value === 'string') return redact(value, ...secrets) as T
  if (Array.isArray(value)) return value.map(item => redactDeep(item, ...secrets)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key, ...secrets), redactDeep(item, ...secrets)])) as T
  }
  return value
}

// Broker error codes the bridge passes on; anything else (an echoed secret, say) becomes a generic `unavailable`
const ERROR_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/

const tooLarge = (status: number) => new CloudBridgeError('content_too_large', 'cloud.response_too_large', 'The server response is too large', status)

/** Reads the decoded body, counting bytes as they arrive, and cancels the stream as soon as it passes the limit. */
async function readCapped(response: Response, limit: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw tooLarge(response.status)
    }
    chunks.push(value)
  }
  return new TextDecoder().decode(Buffer.concat(chunks))
}

export type CloudClient = {
  readonly origin: string
  grant(): Promise<EffectiveGrant>
  call(tool: McpToolName, args: Record<string, unknown>, requestId: string): Promise<unknown>
  /** Self-revokes the named grant; resolves only on a 204 or a strict `{ revoked: true }` JSON reply */
  revoke(grantId: string): Promise<void>
  /** C3a: opens (or replays) an upload op. The answer's data key must stay inside the bridge */
  uploadStart(start: McpUploadStartRequest): Promise<McpUploadStartResponse>
  /** Sends one part to the existing data route with the data key only: no token, no cookie */
  uploadPart(uploadId: string, partNo: number, dataKey: string, bytes: Buffer): Promise<void>
  uploadComplete(uploadId: string, sha256: string): Promise<McpUploadStatus>
  uploadStatus(uploadId: string): Promise<McpUploadStatus>
}

type RequestOptions = {
  body?: unknown
  /** Part PUTs authenticate with a data key instead of the grant token */
  dataKey?: string
  headers?: Record<string, string>
  timeoutMs?: number
}

export function createCloudClient(credential: CloudCredential, options: { fetch?: CloudFetch | undefined; timeoutMs?: number; partTimeoutMs?: number; retryDelayMs?: number } = {}): CloudClient {
  const fetchImpl: CloudFetch = options.fetch ?? ((url, init) => fetch(url, init))
  const { origin, token } = credential

  // Paths are built only from fixed route constants and validated IDs; the server never chooses where a request goes
  async function request(method: 'GET' | 'POST' | 'PUT', path: string, limit: number, opts: RequestOptions = {}): Promise<{ status: number; json: unknown; contentType: string }> {
    const { body, dataKey } = opts
    const binary = body instanceof Uint8Array
    let response: Response
    try {
      response = await fetchImpl(`${origin}${path}`, {
        method,
        // No cookie jar and no Cookie header: the grant token (or, for a part, the data key alone) is the only credential
        headers: {
          ...(dataKey ? { 'x-vis-data-key': dataKey } : { authorization: `Bearer ${token}` }),
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': binary ? 'application/octet-stream' : 'application/json' }),
          ...opts.headers,
        },
        ...(body === undefined ? {} : { body: binary ? body : JSON.stringify(body) }),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(opts.timeoutMs ?? options.timeoutMs ?? TIMEOUT_MS),
      })
    } catch (error) {
      const redirect = /redirect/i.test(String((error as { cause?: unknown }).cause ?? '')) || /redirect/i.test((error as Error).message ?? '')
      throw redirect
        ? new CloudBridgeError('unavailable', 'cloud.redirect_refused', `${origin} returned a redirect, which cloud MCP does not follow; check that --server is the exact server URL`)
        : new CloudBridgeError('unavailable', 'cloud.unavailable', `Cannot reach ${origin}`)
    }
    // A custom fetch could still hand back a redirect; never act on one
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new CloudBridgeError('unavailable', 'cloud.redirect_refused', `${origin} returned a redirect, which cloud MCP does not follow; check that --server is the exact server URL`, response.status)
    }
    let text: string
    try {
      // A declared length is only a hint (compression and chunking can exceed it); the streaming count below is the limit
      if (Number(response.headers.get('content-length') ?? 0) > limit) {
        await response.body?.cancel().catch(() => {})
        throw tooLarge(response.status)
      }
      text = response.status === 204 ? '' : await readCapped(response, limit)
    } catch (error) {
      // The status is known from the headers: a 401 whose body breaks or overflows is still a 401, so the post-401
      // grant check can never be skipped by a bad body
      if (response.status === 401) throw new CloudBridgeError('access_ended', 'cloud.access_ended', 'The grant is no longer valid', 401)
      if (error instanceof CloudBridgeError) throw error
      throw new CloudBridgeError('unavailable', 'cloud.unavailable', `Cannot read the response from ${origin}`, response.status)
    }
    let json: unknown
    try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
    const contentType = response.headers.get('content-type') ?? ''
    if (response.status >= 200 && response.status < 300) return { status: response.status, json, contentType }
    const parsed = McpBrokerError.safeParse(json)
    if (parsed.success) {
      const { code, message, reason, params } = parsed.data.error
      const clean = params && redactDeep(params, token, dataKey)
      const safeCode = redact(code, token, dataKey)
      throw new CloudBridgeError(ERROR_CODE_RE.test(safeCode) ? safeCode : 'unavailable', reason ?? (response.status === 401 ? 'cloud.access_ended' : 'cloud.unavailable'), redact(message, token, dataKey), response.status, clean, true)
    }
    throw response.status === 401
      ? new CloudBridgeError('access_ended', 'cloud.access_ended', 'The grant is no longer valid', 401)
      : new CloudBridgeError('unavailable', 'cloud.unavailable', `The server answered ${response.status}`, response.status)
  }

  const unexpected = (what: string) => new CloudBridgeError('unavailable', 'cloud.unavailable', `The server returned an unexpected ${what}`)
  const statusOf = (json: unknown, uploadId: string) => {
    const parsed = McpUploadStatusResponse.safeParse(json)
    if (!parsed.success || parsed.data.upload.uploadId !== uploadId) throw unexpected('upload status')
    return parsed.data.upload
  }

  return {
    origin,
    async grant() {
      const { json } = await request('GET', MCP_BROKER_PATHS.grant, CONTROL_BYTES)
      const parsed = McpEffectiveGrant.safeParse(json)
      if (!parsed.success) throw new CloudBridgeError('unavailable', 'cloud.unavailable', 'The server returned an unexpected grant')
      return parsed.data
    },
    async call(tool, args, requestId) {
      // A preview's limit is exact (the largest valid one, envelope included), so an oversized body stops while streaming
      const limit = tool === 'asset_preview' ? MCP_PREVIEW_RESPONSE_BYTES : MCP_TOOLS[tool].cap + ENVELOPE_BYTES
      const { json } = await request('POST', MCP_BROKER_PATHS.call, limit, { body: { tool, arguments: args, requestId } })
      const parsed = McpCallResponse.safeParse(json)
      if (!parsed.success || parsed.data.requestId !== requestId) throw new CloudBridgeError('unavailable', 'cloud.unavailable', 'The server returned an unexpected result')
      return parsed.data.result
    },
    async revoke(grantId) {
      const { status, json, contentType } = await request('POST', MCP_BROKER_PATHS.revoke, CONTROL_BYTES, { body: McpRevokeRequest.parse({ grantId }) })
      // Any other 2xx (an HTML page from a proxy, say) is not a confirmation, so the local credential must stay
      const confirmed = status === 204 || (status === 200 && /^application\/json\s*(;|$)/i.test(contentType) && McpRevokeResponse.safeParse(json).success)
      if (!confirmed) throw new CloudBridgeError('unavailable', 'cloud.revoke_unconfirmed', 'The server did not confirm the revocation; the local credential was kept', status)
    },
    async uploadStart(start) {
      const { json } = await request('POST', MCP_UPLOAD_PATHS.start, MCP_UPLOAD_ROUTE_BYTES, { body: McpUploadStartRequest.parse(start) })
      const parsed = McpUploadStartResponse.safeParse(json)
      if (!parsed.success || parsed.data.requestId !== start.requestId) throw unexpected('upload start')
      return parsed.data
    },
    async uploadPart(uploadId, partNo, dataKey, bytes) {
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      // The data plane throttles MCP parts (one per op, two per host); honour a short Retry-After a few times
      for (let attempt = 0; ; attempt++) {
        try {
          const { json } = await request('PUT', MCP_UPLOAD_PATHS.part(uploadId, partNo), PART_RECEIPT_BYTES, {
            body: bytes, dataKey, headers: { 'x-vis-part-sha256': sha256 }, timeoutMs: options.partTimeoutMs ?? PART_TIMEOUT_MS,
          })
          const receipt = McpUploadPartReceipt.safeParse(json)
          if (!receipt.success || receipt.data.partNo !== partNo || receipt.data.size !== bytes.byteLength) throw unexpected('part receipt')
          return
        } catch (error) {
          const busy = error instanceof CloudBridgeError && (error.status === 429 || error.status === 503)
          if (!busy || attempt >= PART_RETRIES) throw error
          await new Promise(done => setTimeout(done, options.retryDelayMs ?? PART_RETRY_MS))
        }
      }
    },
    async uploadComplete(uploadId, sha256) {
      const { json } = await request('POST', MCP_UPLOAD_PATHS.complete(uploadId), MCP_UPLOAD_ROUTE_BYTES, { body: McpUploadCompleteRequest.parse({ sha256 }) })
      return statusOf(json, uploadId)
    },
    async uploadStatus(uploadId) {
      const { json } = await request('GET', MCP_UPLOAD_PATHS.status(uploadId), MCP_UPLOAD_ROUTE_BYTES)
      return statusOf(json, uploadId)
    },
  }
}

/** Refuses unless the server's grant is the configured one, so a token can never act as some other grant. */
export async function verifyGrant(client: CloudClient, grantId: string): Promise<EffectiveGrant> {
  const grant = await client.grant()
  if (grant.grantId !== grantId) throw new CloudBridgeError('forbidden', 'cloud.grant_mismatch', 'The server reports a different grant than --grant; refusing to continue')
  return grant
}

/** Tool arguments the bridge lifts onto the call envelope instead of forwarding (RFC C019 §6.2). */
function splitRequestId(args: Record<string, unknown>): { args: Record<string, unknown>; requestId?: string } {
  if (typeof args.requestId !== 'string') return { args }
  const { requestId, ...rest } = args
  return { args: rest, requestId: requestId as string }
}

/** What `--upload-root` gave the bridge: the pinned roots and where snapshots go. */
export type UploadContext = { roots: UploadRoots; snapshotDir: string; openOptions?: OpenOptions }

const REFUSAL_CODES: Record<string, string> = {
  'cloud.upload_unavailable': 'unavailable',
  'cloud.upload_too_large': 'content_too_large',
  'cloud.upload_source_changed': 'conflict',
}

/**
 * The caller has already verified the grant once (at startup); `verified` starts true. `grant` is that verified view:
 * tools are listed by its abilities, refreshed by every later check. Without it every tool is listed.
 */
export function createCloudMcpServer(client: CloudClient, grantId: string, token: string, grant?: EffectiveGrant, uploads?: UploadContext): McpServer {
  // Listing is a convenience for the agent, never a permission: a call is still sent and the server decides
  let abilities: ReadonlySet<string> | undefined = grant && new Set(grant.abilities)
  // RFC §4.6: any 401 clears `verified`, and no call is sent until one GET /grant confirms this grant again. Concurrent
  // calls share a single check; a timeout or 503 leaves `verified` false, so the next call checks again.
  let verified = true
  let verifying: Promise<void> | undefined
  // Set when a check shows the token now belongs to another grant; from then on nothing is sent
  let halted = false
  // Data keys stay in bridge memory (RFC §9.2 step 6); every string the bridge emits is scrubbed of them as well
  const dataKeys = new Set<string>()
  const scrub = (text: string) => redact(text, token, ...dataKeys)
  let activeUploads = 0
  const uploadsEnabled = () => !!uploads && uploads.roots.roots.length > 0

  function ensureVerified(): Promise<void> {
    if (halted) return Promise.reject(new CloudBridgeError('forbidden', 'cloud.grant_mismatch', 'This token no longer matches the configured grant; restart the cloud MCP server'))
    if (verified) return Promise.resolve()
    verifying ??= verifyGrant(client, grantId).then(
      checked => { verified = true; abilities = new Set(checked.abilities) },
      error => {
        if (error instanceof CloudBridgeError && error.reason === 'cloud.grant_mismatch') halted = true
        throw error
      },
    ).finally(() => { verifying = undefined })
    return verifying
  }

  const isUnauthorized = (error: unknown) => error instanceof CloudBridgeError && error.status === 401

  /** Runs one token-authorized request; after a 401 it confirms the grant once and retries with the same requestId. */
  async function withGrant<T>(send: () => Promise<T>): Promise<T> {
    await ensureVerified()
    try {
      return await send()
    } catch (error) {
      if (!isUnauthorized(error)) throw error
      verified = false
      // Confirm who the token is before going on
      await ensureVerified()
      try { return await send() } catch (retry) {
        if (isUnauthorized(retry)) verified = false
        throw retry
      }
    }
  }

  const bridgeError = (error: unknown, requestId: string, extra?: Record<string, string | number | boolean>) => {
    if (error instanceof CloudBridgeError) {
      const params = { ...error.params, ...extra }
      return toolError(error.code, scrub(error.message), requestId, undefined, { reason: error.reason, ...(Object.keys(params).length ? { params } : {}) })
    }
    return toolError('unavailable', 'The cloud request failed', requestId, undefined, { reason: 'cloud.unavailable', ...(extra ? { params: extra } : {}) })
  }

  /**
   * RFC C3b §4.6: an export tool's error takes its code, reason, text and params from the protocol tables only. A server
   * reply outside them collapses to one fixed pair, so no code or reason the server chose reaches the agent (N35f). The
   * bridge's own refusals (a grant mismatch, a refused redirect) are written here and keep their wording.
   */
  const exportError = (error: unknown, requestId: string) => {
    const bridge = error instanceof CloudBridgeError ? error : undefined
    if (bridge && !bridge.fromServer && !isMcpExportErrorReason(bridge.reason)) {
      return toolError(bridge.code, scrub(bridge.message), requestId, undefined, { reason: bridge.reason })
    }
    const answer = bridge ? mcpExportAnswer(bridge.code, bridge.reason, bridge.params) : mcpExportAnswer(undefined, 'cloud.unavailable')
    return toolError(answer.code, answer.message, requestId, undefined, { reason: answer.reason, ...(answer.params ? { params: answer.params } : {}) })
  }

  async function callTool(name: string, args: unknown): Promise<object> {
    // A caller-chosen requestId (writes and comments) is echoed on errors too, so a retry can reuse it. An export's is
    // its admission key: one outside that alphabet is never echoed, and a fresh UUID names the refusal instead.
    const exporting = isMcpExportToolName(name)
    const offered = (exporting ? McpExportRequestId : RequestId).safeParse(args && typeof args === 'object' ? (args as { requestId?: unknown }).requestId : undefined)
    let requestId = offered.success ? offered.data : randomUUID()
    if (isMcpUploadToolName(name)) return runUploadTool(name, args, requestId)
    if (!isMcpToolName(name)) return toolError('invalid_params', `Unknown tool ${name}`, requestId, undefined, { reason: 'cloud.method_unknown' })
    // Forwarded whatever the listing shows, so a connected bridge keeps polling export_status through a drain (D10)
    if (exporting) return callExportTool(name, args, requestId)
    if (name === 'canvas_edit') {
      // Refused ops and Layer B batch rules answer as op_forbidden with the offending op, before anything is sent
      if (jsonByteLength(args ?? {}) > MCP_EDIT_LIMITS.requestBytes) {
        return toolError('content_too_large', 'The canvas_edit request is over its size limit', requestId, undefined, { reason: 'cloud.request_too_large' })
      }
      const edit = parseMcpCanvasEdit(args ?? {})
      if (!edit.ok) {
        const params = Object.fromEntries(Object.entries(edit.refusal).filter(([, value]) => value !== undefined)) as Record<string, string | number>
        return toolError('forbidden', `canvas_edit refused ${edit.refusal.op}${edit.refusal.field ? `.${edit.refusal.field}` : ''}`, requestId, undefined, { reason: 'cloud.op_forbidden', params })
      }
    }
    const checked = MCP_TOOLS[name].args.safeParse(args ?? {})
    if (!checked.success) {
      const fields = checked.error.issues.map(issue => issue.path.join('.') || (issue.code === 'unrecognized_keys' ? issue.keys.join(', ') : '(root)'))
      return toolError('invalid_params', `Invalid arguments for ${name}: ${[...new Set(fields)].join(', ')}`, requestId)
    }
    const split = splitRequestId(checked.data as Record<string, unknown>)
    requestId = split.requestId ?? requestId
    const forwarded = split.args
    // The cap is on the POST body the broker receives, envelope included, which can pass it when the arguments alone do not
    if (jsonByteLength({ tool: name, arguments: forwarded, requestId }) > MCP_EDIT_LIMITS.requestBytes) {
      return toolError('content_too_large', `The ${name} request is over its size limit`, requestId, undefined, { reason: 'cloud.request_too_large' })
    }
    try {
      const result = await withGrant(() => client.call(name, forwarded, requestId))
      // N33b: a preview over 160 KiB is refused as too large, whatever else it claims
      if (name === 'asset_preview' && previewTooLarge(result)) {
        return toolError('content_too_large', `The preview is over ${MCP_UPLOAD_LIMITS.previewBytes} bytes`, requestId, undefined, { reason: 'cloud.response_too_large' })
      }
      const shaped = MCP_TOOLS[name].result.safeParse(result)
      if (!shaped.success) {
        return toolError('unavailable', `The server returned an unexpected ${name} result`, requestId, undefined, { reason: 'cloud.unavailable' })
      }
      // Each tool's own cap, not the transport allowance: a schema-valid result past it is refused as too large (RFC §6.1)
      if (jsonByteLength(shaped.data) > MCP_TOOLS[name].cap) {
        return toolError('content_too_large', `The server returned a ${name} result over its size cap`, requestId, undefined, { reason: 'cloud.response_too_large' })
      }
      if (name === 'asset_preview') {
        const { data, ...meta } = shaped.data as { data: string; contentType: string }
        return { content: [{ type: 'image', data, mimeType: meta.contentType }, { type: 'text', text: scrub(JSON.stringify({ ...meta, requestId })) }] }
      }
      return { content: [{ type: 'text', text: scrub(JSON.stringify({ ...(shaped.data as object), requestId })) }] }
    } catch (error) {
      return bridgeError(error, requestId)
    }
  }

  async function callExportTool(name: McpExportToolName, args: unknown, offeredId: string): Promise<object> {
    // Fixed text: the names of unknown fields are whatever the agent sent
    const checked = MCP_TOOLS[name].args.safeParse(args ?? {})
    if (!checked.success) return toolError('invalid_params', MCP_EXPORT_INVALID_MESSAGE, offeredId)
    const split = splitRequestId(checked.data as Record<string, unknown>)
    const requestId = split.requestId ?? offeredId
    try {
      const result = await withGrant(() => client.call(name, split.args, requestId))
      // IDs and state only: a reply with anything else (a link, a path, upstream text) is refused whole
      const shaped = MCP_TOOLS[name].result.safeParse(result)
      if (!shaped.success) return exportError(undefined, requestId)
      if (jsonByteLength(shaped.data) > MCP_TOOLS[name].cap) {
        return toolError('content_too_large', `The server returned a ${name} result over its size cap`, requestId, undefined, { reason: 'cloud.response_too_large' })
      }
      return { content: [{ type: 'text', text: scrub(JSON.stringify({ ...shaped.data, requestId })) }] }
    } catch (error) {
      return exportError(error, requestId)
    }
  }

  async function runUploadTool(name: McpUploadToolName, args: unknown, requestId: string): Promise<object> {
    const checked = MCP_UPLOAD_TOOLS[name].args.safeParse(args ?? {})
    if (!checked.success) {
      const issue = checked.error.issues[0]!
      const rule = issue.code === 'custom' && issue.path[0] === 'path' ? (issue.params as { rule?: string } | undefined)?.rule : undefined
      // N32: URLs, network paths and the like are refused by name, before anything touches the disk or the network
      if (rule) return toolError('forbidden', `The upload path is refused (${rule})`, requestId, undefined, { reason: 'cloud.upload_path_refused', params: { rule } })
      const kind = (args as { kind?: unknown } | undefined)?.kind
      if (issue.path[0] === 'kind' && typeof kind === 'string' && !(MCP_UPLOAD_KINDS as readonly string[]).includes(kind)) {
        return toolError('forbidden', 'Delegates upload image, audio or video only', requestId, undefined, { reason: 'cloud.upload_kind_forbidden', params: { kind: kind.slice(0, 32) } })
      }
      const fields = checked.error.issues.map(i => i.path.join('.') || (i.code === 'unrecognized_keys' ? i.keys.join(', ') : '(root)'))
      return toolError('invalid_params', `Invalid arguments for ${name}: ${[...new Set(fields)].join(', ')}`, requestId)
    }
    if (name === 'upload_status') {
      const { uploadId } = checked.data as { uploadId: string }
      try {
        const status = await withGrant(() => client.uploadStatus(uploadId))
        return { content: [{ type: 'text', text: scrub(JSON.stringify({ ...status, requestId })) }] }
      } catch (error) {
        return bridgeError(error, requestId, { uploadId })
      }
    }
    const { path, kind } = checked.data as { path: string; kind: (typeof MCP_UPLOAD_KINDS)[number] }
    if (!uploads || !uploadsEnabled()) {
      return toolError('unavailable', 'Uploads are off: the bridge was started without a usable --upload-root', requestId, undefined, { reason: 'cloud.upload_unavailable', params: { rule: 'no_upload_root' } })
    }
    // A grant known to lack the ability never makes a local copy; the server would refuse the start anyway
    if (abilities && !abilities.has('canvas:upload')) {
      return toolError('forbidden', 'This grant cannot upload', requestId, undefined, { reason: 'cloud.role_forbidden', params: { needed: 'canvas:upload' } })
    }
    if (activeUploads >= LOCAL_UPLOADS) {
      return toolError('rate_limited', `At most ${LOCAL_UPLOADS} uploads run at once; wait for one to finish`, requestId, undefined, { reason: 'cloud.rate_limited', params: { scope: 'upload' } })
    }
    activeUploads++
    let snapshot: Snapshot | undefined
    let uploadId: string | undefined
    try {
      const source = await openUploadSource(path, kind, uploads.roots, uploads.openOptions)
      snapshot = await createSnapshot(source, uploads.snapshotDir)
      const snap = snapshot
      const start = await withGrant(() => client.uploadStart({ requestId, kind, size: snap.size, sha256: snap.sha256, mime: snap.mime, name: snap.name }))
      uploadId = start.upload.uploadId
      let status = start.upload
      if (status.status === 'open') {
        // The schema guarantees an open op has a plan, and a data grant exactly when parts are missing
        const { partSize, partCount, missingParts } = start.plan!
        if (partCount !== Math.ceil(snap.size / partSize)) throw new CloudBridgeError('unavailable', 'cloud.unavailable', 'The server planned a different number of parts')
        const missing = [...new Set(missingParts)].sort((a, b) => a - b)
        if (missing.length) {
          const { dataKey } = start.data!
          dataKeys.add(dataKey)
          // Parts come from the snapshot only, one at a time (the data plane allows one in flight per op)
          for (const partNo of missing) {
            if (partNo >= partCount) throw new CloudBridgeError('unavailable', 'cloud.unavailable', 'The server asked for a part outside the file')
            const bytes = await snap.readPart(partNo, partSize)
            try {
              await client.uploadPart(uploadId, partNo, dataKey, bytes)
            } catch (error) {
              // RFC §4.6 holds for the data route too: after a 401 no further call is sent until the grant is confirmed
              if (isUnauthorized(error)) verified = false
              throw error
            }
          }
        }
        // A replay whose parts all arrived before still has to be completed, or it would stay open for ever
        const id = uploadId
        status = await withGrant(() => client.uploadComplete(id, snap.sha256))
      }
      // The model sees exactly { uploadId, status } (RFC §9.2); the correlation requestId travels in _meta (RFC §6.1)
      return { content: [{ type: 'text', text: scrub(JSON.stringify(MCP_UPLOAD_TOOLS.asset_upload.result.parse({ uploadId: status.uploadId, status: status.status }))) }], _meta: { requestId } }
    } catch (error) {
      if (error instanceof UploadRefusal) {
        return toolError(REFUSAL_CODES[error.reason] ?? 'forbidden', error.message, requestId, undefined, { reason: error.reason, params: { rule: error.rule } })
      }
      return bridgeError(error, requestId, uploadId ? { uploadId } : undefined)
    } finally {
      activeUploads--
      await snapshot?.dispose()
    }
  }

  return createMcpProtocolServer({
    versions: CLOUD_MCP_PROTOCOL_VERSIONS,
    fallbackVersion: CLOUD_MCP_PROTOCOL_VERSIONS[0],
    serverInfo: SERVER_INFO,
    listTools: () => [
      ...MCP_TOOL_NAMES.filter(name => !abilities || abilities.has(MCP_TOOLS[name].ability)),
      // asset_upload needs both the ability and a root that passed the startup handle-path check
      ...MCP_UPLOAD_TOOL_NAMES.filter(name => (!abilities || abilities.has(MCP_UPLOAD_TOOLS[name].ability)) && (name !== 'asset_upload' || uploadsEnabled())),
    ].map(mcpToolListing),
    // Every tool result, errors included, is scrubbed of the token and every data key: codes, param names and values alike
    callTool: async (name, args) => redactDeep(await callTool(name, args), token, ...dataKeys),
    close: () => uploads?.roots.close(),
  })
}

function previewTooLarge(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const { bytes, data } = result as { bytes?: unknown; data?: unknown }
  return (typeof bytes === 'number' && bytes > MCP_UPLOAD_LIMITS.previewBytes)
    || (typeof data === 'string' && mcpPreviewDataBytes(data) > MCP_UPLOAD_LIMITS.previewBytes)
}

// -- Command line -------------------------------------------------------------------------

export type CloudMcpIo = {
  input: AsyncIterable<string>
  /** Reads the token for login: the whole of piped stdin, or one line typed without echo */
  readSecret(): Promise<string>
  stdout(text: string): void
  stderr(text: string): void
  fetch?: CloudFetch
  store?: Omit<CredentialStoreOptions, 'env'>
  /** Test seams for --upload-root: the handle-path facility, the snapshot directory and open hooks */
  uploads?: { lookup?: ProviderLookup; snapshotDir?: string; openOptions?: OpenOptions }
}

type CloudArgs = { action: 'serve' | 'login' | 'logout'; server: string; grant: string; dev: boolean; uploadRoots: string[] }

const USAGE = 'Usage: vis mcp --cloud [login|logout] --grant <mg_...> --server <https://origin> [--dev] [--upload-root <dir>]...\n'

function parseArgs(args: string[]): CloudArgs {
  let action: CloudArgs['action'] = 'serve'
  let server: string | undefined
  let grant: string | undefined
  let dev = false
  const uploadRoots: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '--cloud') continue
    if (arg === '--dev') dev = true
    else if (arg === '--server' || arg === '--grant') {
      const value = args[++i]
      if (value === undefined) throw new CloudCredentialError('cloud.usage', USAGE)
      if (arg === '--server') server = value
      else grant = value
    } else if (arg === '--upload-root') {
      const value = args[++i]
      if (value === undefined || value.startsWith('--')) throw new CloudCredentialError('cloud.usage', USAGE)
      uploadRoots.push(value)
    } else if ((arg === 'login' || arg === 'logout') && action === 'serve') action = arg
    // Never echo an unknown argument: it could be a token pasted in the wrong place
    else throw new CloudCredentialError('cloud.usage', USAGE)
  }
  // Upload roots belong to a serving bridge only
  if (!server || !grant || (uploadRoots.length && action !== 'serve')) throw new CloudCredentialError('cloud.usage', USAGE)
  return { action, server, grant, dev, uploadRoots }
}

/** Runs `vis mcp --cloud ...`; returns the process exit code. */
export async function runCloudMcp(args: string[], env: Record<string, string | undefined>, io: CloudMcpIo): Promise<number> {
  let token: string | undefined
  const fail = (error: unknown) => {
    const message = error instanceof CloudCredentialError || error instanceof CloudBridgeError ? error.message : 'Cloud MCP failed unexpectedly'
    io.stderr(`${redact(message.trimEnd(), token)}\n`)
    return error instanceof CloudCredentialError && error.reason === 'cloud.usage' ? 2 : 1
  }
  try {
    const parsed = parseArgs(args)
    const origin = canonicalOrigin(parsed.server, { dev: parsed.dev })
    const grantId = assertGrantId(parsed.grant)
    const store: CredentialStoreOptions = { env, ...io.store }

    if (parsed.action === 'login') {
      token = (await io.readSecret()).replace(/\r?\n$/, '')
      assertToken(token)
      // Store only a token the server confirms is this grant on this origin
      await verifyGrant(createCloudClient({ origin, grantId, token }, { fetch: io.fetch }), grantId)
      await saveCredential({ origin, grantId, token }, store)
      io.stderr(`Saved the credential for ${grantId} on ${origin}\n`)
      return 0
    }

    const loaded = await loadCredential(origin, grantId, { ...store, dev: parsed.dev })
    token = loaded.credential.token
    if (loaded.warning) io.stderr(`${loaded.warning}\n`)
    const client = createCloudClient(loaded.credential, { fetch: io.fetch })

    if (parsed.action === 'logout') {
      // A token labelled with the wrong grant must not revoke anything. A 403 means read access was narrowed away and
      // a 401 that the token already ended; neither proves a mismatch, and self-revoke still has to work after a 403.
      try { await verifyGrant(client, grantId) } catch (error) {
        if (!(error instanceof CloudBridgeError) || (error.status !== 403 && error.status !== 401)) throw error
      }
      try { await client.revoke(grantId) } catch (error) {
        // Already revoked or expired: the server side is done, so the local record can go
        if (!(error instanceof CloudBridgeError) || error.status !== 401) throw error
      }
      if (loaded.source === 'file') deleteCredential(origin, grantId, store)
      io.stderr(`Revoked ${grantId} on ${origin}\n`)
      return 0
    }

    const grant = await verifyGrant(client, grantId)
    const dir = io.uploads?.snapshotDir ?? snapshotDir(env)
    // Every serving bridge sweeps, roots or not, so media a crashed bridge left behind never outlives the next start.
    // The sweep itself refuses a missing, linked or foreign directory and never creates one.
    sweepStaleSnapshots(dir)
    const uploads = parsed.uploadRoots.length ? await startUploads(parsed.uploadRoots, dir, io) : undefined
    // stdout is reserved for MCP messages
    await serveMcpLines(createCloudMcpServer(client, grantId, token, grant, uploads), io.input, line => io.stdout(redact(line, token)))
    return 0
  } catch (error) {
    return fail(error)
  }
}

/**
 * Pins the upload roots and prepares the snapshot directory (RFC §9.2 steps 1, 5). Any failure disables every root: the
 * bridge still serves the other tools, lists no asset_upload, and says why on stderr.
 */
async function startUploads(supplied: string[], dir: string, io: CloudMcpIo): Promise<UploadContext> {
  let roots = await pinUploadRoots(supplied, io.uploads?.lookup ?? await loadHandlePathProvider())
  if (roots.roots.length) {
    try {
      prepareSnapshotDir(dir)
    } catch (error) {
      roots.close()
      roots = await pinUploadRoots(supplied, { unavailable: (error as Error).message })
    }
  }
  if (roots.disabled) io.stderr(`${roots.disabled}\n`)
  return { roots, snapshotDir: dir, ...(io.uploads?.openOptions ? { openOptions: io.uploads.openOptions } : {}) }
}
