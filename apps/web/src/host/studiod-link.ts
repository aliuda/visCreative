import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { normalizeHelloMetadata, PROTOCOL_VERSION, type ClientDeclaration, type ErrorData, type HelloResult } from '@vis/protocol'

/** Host-initiated calls use string IDs with this prefix; browser requests must not use it */
export const HOST_ID_PREFIX = 'host:'

export class LinkError extends Error {
  constructor(readonly code: string, message: string, readonly data?: ErrorData, options?: ErrorOptions) {
    super(message, options)
  }
}

/** The endpoint itself could not be reached. A missing token is never this: studiod listens before it writes one. */
class EndpointError extends LinkError {}

const ABSENT = new Set(['ENOENT', 'ECONNREFUSED'])
/**
 * Whether this failure shows that no studiod is there. Only the endpoint can show that. Anything else proves nothing: a token
 * that cannot be read, a connection that was accepted and stayed silent, a refused greeting, or a socket this app may not open
 * (RFC 0065).
 */
export const studiodAbsent = (error: unknown): boolean =>
  error instanceof EndpointError && ABSENT.has((error.cause as NodeJS.ErrnoException | undefined)?.code ?? '')
/** Connecting to a local endpoint takes no time; this only keeps a caller without a signal from waiting on one that is stuck. */
const PROBE_MS = 2000

export type StudiodLink = {
  /** Forwards one JSON-RPC line unchanged */
  send(line: string): void
  call(method: string, params?: unknown): Promise<any>
  close(): void
  readonly closed: boolean
  /** What studiod answered to the handshake; a different protocolVersion means it only accepts runtime.shutdown (RFC 0004) */
  readonly server: HelloResult
}

/**
 * Connects to studiod as the UI and handshakes. For subsequent studiod messages,
 * handles host-call acknowledgments locally and passes the rest (browser acknowledgments and event notifications) unchanged to onMessage.
 * Rereads the token on each connection because studiod replaces it after restarting.
 */
export async function openStudiodLink(opts: {
  socketPath: string
  tokenPath: string
  /** RFC 0063: which app this is and whether it opted out. Without it the daemon keeps telemetry off for everyone it serves. */
  client?: ClientDeclaration | undefined
  onMessage?: (line: string) => void
  onClose?: () => void
  /** Ends an attempt that has not finished its handshake: the socket is destroyed and the call rejects with the signal's reason. */
  signal?: AbortSignal | undefined
}): Promise<StudiodLink> {
  opts.signal?.throwIfAborted()
  const unavailable = { code: 'unavailable', reason: 'host.studiod_unavailable' } as const
  let token: string | undefined
  let unreadable: unknown
  try { token = readFileSync(opts.tokenPath, 'utf8') } catch (error) { unreadable = error }
  const socket = createConnection(opts.socketPath)
  // A daemon that hangs still accepts connections, so nothing but this ends the wait for its greeting
  const abandon = () => { socket.destroy() }
  opts.signal?.addEventListener('abort', abandon, { once: true })
  // Without a token the connection only finds out whether anybody is there
  const probe = token === undefined ? setTimeout(abandon, PROBE_MS) : undefined
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', cause => reject(new EndpointError('unavailable', 'studiod is not running', unavailable, { cause })))
      socket.once('close', () => reject(new LinkError('unavailable', 'Connection to studiod closed', { code: 'unavailable', reason: 'host.studiod_disconnected' })))
    })
    if (token === undefined) {
      socket.destroy()
      // For whoever asked it is the same as before; only studiodAbsent tells the two apart
      throw new LinkError('unavailable', 'studiod is not running', unavailable, { cause: unreadable })
    }
  } catch (error) {
    opts.signal?.removeEventListener('abort', abandon)
    opts.signal?.throwIfAborted()
    throw error
  } finally { clearTimeout(probe) }
  socket.setEncoding('utf8')
  const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void }>()
  let closed = false
  let buffer = ''
  let nextId = 0
  socket.on('data', (chunk: string) => {
    buffer += chunk
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      let id: unknown
      try {
        id = JSON.parse(line).id
      } catch {
        continue
      }
      const entry = typeof id === 'string' ? pending.get(id) : undefined
      if (!entry) {
        opts.onMessage?.(line)
        continue
      }
      pending.delete(id as string)
      const msg = JSON.parse(line)
      if (msg.error) entry.reject(new LinkError(msg.error.data?.code ?? 'rpc_error', msg.error.message, msg.error.data))
      else entry.resolve(msg.result)
    }
  })
  socket.on('error', () => socket.destroy())
  socket.on('close', () => {
    closed = true
    for (const entry of pending.values()) entry.reject(new LinkError('unavailable', 'Connection to studiod closed', { code: 'unavailable', reason: 'host.studiod_disconnected' }))
    pending.clear()
    opts.onClose?.()
  })
  const write = (line: string) => { if (!closed) socket.write(`${line}\n`) }
  const call = (method: string, params: unknown = {}) => new Promise<any>((resolve, reject) => {
    if (closed) return reject(new LinkError('unavailable', 'Connection to studiod closed', { code: 'unavailable', reason: 'host.studiod_disconnected' }))
    const id = `${HOST_ID_PREFIX}${++nextId}`
    pending.set(id, { resolve, reject })
    write(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  })
  let server: StudiodLink['server']
  try {
    server = normalizeHelloMetadata(await call('runtime.hello', { protocolVersion: PROTOCOL_VERSION, credential: { kind: 'ui', token }, ...(opts.client ? { client: opts.client } : {}) }))
    opts.signal?.throwIfAborted()
  } catch (error) {
    socket.destroy()
    opts.signal?.throwIfAborted()
    throw error
  } finally { opts.signal?.removeEventListener('abort', abandon) }
  return {
    send: write,
    call,
    close: () => socket.destroy(),
    get closed() { return closed },
    server,
  }
}
