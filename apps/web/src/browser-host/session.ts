import { CloudErrorEnvelope, type ConnectStage } from '@vis/protocol'
import type { Locale } from '@vis/ui-kit'
import { openSpace, type CloudCanvasTarget, type SpaceConnection } from '../client/space'
import type { ConnectionState } from './bridge'

// W4 §6.4 session: an R17 ticket from the site session cookie, spent only inside runtime.hello on a same-origin
// socket. Every reconnect takes a fresh ticket and a fresh snapshot; losing access drops everything held in memory.

/** pending: a ticket request is in flight, so Reconnect waits for it; a backoff wait is not pending. */
export type BrowserSessionState = { conn: SpaceConnection | null; connection: ConnectionState; pending: boolean; reason?: string }

export type BrowserSessionOptions = {
  projectId: string
  getLocale(): Locale
  /** This build's commit when known; a host running another product commit asks the parent to reload */
  buildCommit?: string | undefined
  onConnection?(state: ConnectionState, reason?: string): void
  onReloadRequired?(): void
  /** Once per page load: the first connection went live, or ended before it did (RFC 0063) */
  onFirstConnection?(result: { outcome: 'succeeded' | 'failed'; stage: ConnectStage; durationMs: number; errorCode?: string }): void
  now?(): number
  fetch?: typeof fetch
  open?: typeof openSpace
  setTimeout?(callback: () => void, ms: number): unknown
  clearTimeout?(timer: unknown): void
  online?(): boolean
  location?: Pick<Location, 'protocol' | 'host'>
}

const ACCESS_ENDED = 'cloud.access_ended'
/** Site refusals that mean this person can no longer open the project; anything else is worth another try. */
const ENDED_STATUSES = new Set([401, 403, 404, 410])
const MAX_BACKOFF_MS = 30_000

class TicketRefused extends Error {}

export function createBrowserSession(options: BrowserSessionOptions) {
  const http = options.fetch ?? ((input, init) => fetch(input, init))
  const open = options.open ?? openSpace
  const schedule = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms))
  const cancel = options.clearTimeout ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const online = options.online ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false)
  const where = options.location ?? location
  const listeners = new Set<() => void>()
  let state: BrowserSessionState = { conn: null, connection: 'connecting', pending: false }
  let disposed = false
  let attempt = 0
  let generation = 0
  let timer: unknown
  let offConn: (() => void) | undefined
  let reloadAsked = false
  const now = options.now ?? (() => performance.now())
  let began: number | undefined
  let stage: ConnectStage = 'ticket'
  let settled = false
  // A refusal has no listed code of its own; everything else is a connection that could not be made
  const settle = (outcome: 'succeeded' | 'failed', errorCode?: 'unavailable' | 'other') => {
    if (settled || began === undefined) return
    settled = true
    options.onFirstConnection?.({ outcome, stage, durationMs: Math.max(0, now() - began), ...(errorCode ? { errorCode } : {}) })
  }

  // A patch that leaves reason out keeps the current one; reason: undefined clears it.
  const set = (next: Partial<Omit<BrowserSessionState, 'reason'>> & { reason?: string | undefined }) => {
    const previous = state
    const { reason, ...rest } = { ...state, ...next }
    state = reason === undefined ? rest : { ...rest, reason }
    if (previous.connection !== state.connection || previous.reason !== state.reason) options.onConnection?.(state.connection, state.reason)
    for (const listener of listeners) listener()
  }

  async function ticket(): Promise<CloudCanvasTarget> {
    const response = await http('/v1/canvas/tickets', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: options.projectId }),
    })
    if (!response.ok) {
      const envelope = CloudErrorEnvelope.safeParse(await response.json().catch(() => undefined))
      if (ENDED_STATUSES.has(response.status) || (envelope.success && envelope.data.error.reason === ACCESS_ENDED)) throw new TicketRefused()
      throw new Error(`HTTP ${response.status}`)
    }
    const body = await response.json() as { ticket?: unknown; expiresAt?: unknown }
    const expiresAt = typeof body.expiresAt === 'string' ? Date.parse(body.expiresAt) : typeof body.expiresAt === 'number' ? body.expiresAt : NaN
    if (typeof body.ticket !== 'string' || !body.ticket || body.ticket.length > 4096 || !Number.isFinite(expiresAt)) throw new Error('Invalid ticket')
    return {
      ticket: body.ticket, expiresAt,
      webSocketUrl: `${where.protocol === 'https:' ? 'wss' : 'ws'}://${where.host}/v1/canvas/ws`,
      project: { spaceId: options.projectId, name: '', rootPath: '' },
    }
  }

  /** Access is over: close the socket and forget the connection, its snapshot, people, threads and media key. */
  function end() {
    cancel(timer)
    offConn?.()
    offConn = undefined
    state.conn?.end?.('access_ended')
    state.conn?.close?.()
    set({ conn: null, connection: 'ended', pending: false, reason: ACCESS_ENDED })
  }

  function retry() {
    if (disposed || state.connection === 'ended') return
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++)
    set({ connection: online() ? 'reconnecting' : 'offline', reason: undefined })
    timer = schedule(() => { void connect() }, delay)
  }

  function watch(conn: SpaceConnection, current: number) {
    let live = false
    const check = () => {
      if (current !== generation || disposed) return
      const view = conn.getView()
      // Only a refusal ends access. Anything else, a sign-out included, asks for a fresh ticket, which the site refuses
      // when the session is really gone.
      if (view.cloudEnded) settle('failed', view.cloudEnded === 'access_ended' ? 'other' : 'unavailable')
      // The handshake announces collaboration either way, and only the snapshot is left after it
      else if (view.collaboration !== undefined) stage = 'snapshot'
      if (view.cloudEnded === 'access_ended') return end()
      if (view.cloudEnded) {
        offConn?.()
        offConn = undefined
        return retry()
      }
      if (!live && view.ready) {
        live = true
        attempt = 0
        stage = 'snapshot'
        settle('succeeded')
        set({ connection: 'live', reason: undefined })
      }
      if (!reloadAsked && options.buildCommit && view.productCommit && view.productCommit !== options.buildCommit) {
        reloadAsked = true
        options.onReloadRequired?.()
      }
    }
    offConn = conn.subscribe(check)
    check()
  }

  async function connect() {
    if (disposed || state.connection === 'ended') return
    const current = ++generation
    set({ pending: true })
    let target: CloudCanvasTarget
    try { target = await ticket() }
    catch (error) {
      if (current !== generation || disposed) return
      set({ pending: false })
      settle('failed', error instanceof TicketRefused ? 'other' : 'unavailable')
      return error instanceof TicketRefused ? end() : retry()
    }
    if (current !== generation || disposed) return
    // The previous connection's dimmed snapshot stays until this one replaces it. Only the workspace's open editors and
    // their drafts carry over, and they save through this connection once it is live.
    state.conn?.close?.()
    if (!settled) stage = 'socket'
    const conn = open('', options.getLocale, target)
    set({ conn, pending: false })
    watch(conn, current)
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() { began ??= now(); void connect() },
    /** The author asked to reconnect now instead of waiting for the backoff */
    reconnect() {
      if (disposed || state.pending || state.connection === 'ended' || state.connection === 'live' || state.connection === 'connecting') return
      cancel(timer)
      set({ connection: 'reconnecting', reason: undefined })
      void connect()
    },
    dispose() {
      disposed = true
      cancel(timer)
      offConn?.()
      state.conn?.close?.()
      state = { conn: null, connection: 'ended', pending: false }
      listeners.clear()
    },
  }
}

export type BrowserSession = ReturnType<typeof createBrowserSession>
