import { createHash } from 'node:crypto'
import {
  CloudCanvasTicket, CloudPoll, CloudSignIn, CloudStatus, CloudUser, CloudProject, TeamInboxView, METHODS, parseCloudApiBase,
  TeamInboxItem, CloudKey, CloudTeam, CloudTeamStorage, parseVerificationUri, TEAM_INBOX_KINDS, isListingReviewKind, listingReviewUrl,
  type CloudMethodName, type MethodParams, type MethodResult,
} from '@vis/protocol'
import { VisError } from '@vis/domain'
import type { SecretStore } from './secret-store'

type Options = {
  apiBase?: string | undefined
  secrets: SecretStore
  fetch?: typeof fetch | undefined
  now?: () => number
  reconnectMs?: number
  onWarning?: (message: string) => void
}
type Device = { code: string; expiresAt: number; intervalMs: number; nextPollAt: number }
const unavailable = () => VisError.of('unavailable', 'cloud.unavailable', {}, 'The cloud connection is unavailable')
const failed = () => VisError.of('unavailable', 'cloud.request_failed', {}, 'The cloud request could not be completed')
const credentialsFailed = () => VisError.of('unavailable', 'cloud.credentials_unavailable', {}, 'Secure credential storage is unavailable')
/** Opts this device in to the listing-review kinds; a server that predates them ignores it. */
const INBOX_HEADERS = { 'X-Vis-Inbox-Listing-Reviews': '1' }
export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let body = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return body + decoder.decode()
      size += chunk.value.byteLength
      if (size > maxBytes) {
        void reader.cancel().catch(() => {})
        throw failed()
      }
      body += decoder.decode(chunk.value, { stream: true })
    }
  } finally { reader.releaseLock() }
}
const summary = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  return value.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 1000) || undefined
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw failed()
  return value as Record<string, unknown>
}
function teamStorage(value: unknown): CloudTeamStorage | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { storageBytes, storageReservedBytes, storageLimitBytes } = value as Record<string, unknown>
  return CloudTeamStorage.safeParse({ usedBytes: storageBytes, reservedBytes: storageReservedBytes, limitBytes: storageLimitBytes }).data
}
const text = (value: unknown, max = 2048): string => {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw failed()
  return value
}
const seconds = (value: unknown, fallback?: number): number => {
  if (value === undefined && fallback !== undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 86400) throw failed()
  return value
}
const timestamp = (value: unknown): number => {
  const date = text(value, 64)
  const at = Date.parse(date)
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(date) || !Number.isFinite(at) || at < 0) throw failed()
  return at
}

/** Device credentials never cross the RPC boundary or enter a project/database. */
export class CloudAccount {
  readonly #base: string | undefined
  readonly #key: string
  readonly #fetch: typeof fetch
  readonly #now: () => number
  readonly #listeners = new Set<(event: 'cloud.changed' | 'teamInbox.changed') => void>()
  #warning: 'cloud.invalid_base' | 'cloud.credentials_unavailable' | undefined
  #token: string | undefined
  #user?: MethodResult<'cloud.status'>['user']
  #device: Device | undefined
  #lastPoll: MethodResult<'cloud.signInPoll'>['status'] = 'cancelled'
  #epoch = 0
  #controller = new AbortController()
  #closed = false
  #polling: Promise<MethodResult<'cloud.signInPoll'>> | undefined
  #credentialQueue: Promise<void> = Promise.resolve()
  #initializing: Promise<void> | undefined
  #hydrating: Promise<void> | undefined
  #stream?: Promise<void>
  #retryTimer?: ReturnType<typeof setTimeout>
  #releaseRetry: (() => void) | undefined

  constructor(private readonly options: Options) {
    const parsed = parseCloudApiBase(options.apiBase)
    this.#base = parsed.base
    this.#warning = parsed.warning
    this.#key = createHash('sha256').update(this.#base ?? '').digest('hex')
    this.#fetch = options.fetch ?? fetch
    this.#now = options.now ?? Date.now
    if (parsed.warning) (options.onWarning ?? console.warn)('Cloud connection disabled: invalid VIS_CLOUD_API_BASE')
  }

  subscribe(listener: (event: 'cloud.changed' | 'teamInbox.changed') => void) {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  #emit(event: 'cloud.changed' | 'teamInbox.changed') {
    if (this.#closed) return
    for (const listener of this.#listeners) {
      try { listener(event) } catch { /* A disconnected UI must not break credential cleanup. */ }
    }
  }

  #credentials(operation: () => Promise<void>) {
    const result = this.#credentialQueue.then(operation)
    this.#credentialQueue = result.catch(() => {})
    return result
  }

  initialize(): Promise<void> {
    return this.#initializing ??= this.#initialize()
  }

  async #initialize() {
    if (!this.#base || this.#closed) return
    const epoch = this.#epoch
    try {
      const token = await this.options.secrets.get(this.#key)
      if (epoch !== this.#epoch || this.#closed || !token) return
      if (!/^[a-f0-9]{64}$/.test(token)) throw credentialsFailed()
      this.#token = token
      this.#hydrate()
    } catch {
      if (epoch === this.#epoch && !this.#closed) this.#warning = 'cloud.credentials_unavailable'
    }
  }

  #hydrate(): Promise<void> {
    if (!this.#token || this.#user || this.#closed) return Promise.resolve()
    if (this.#hydrating) return this.#hydrating
    const epoch = this.#epoch
    const pending = this.#loadUser(epoch).finally(() => { if (this.#hydrating === pending) this.#hydrating = undefined })
    this.#hydrating = pending
    // Offline hosts do not revoke a device credential; a later status refresh retries.
    void pending.catch(() => {})
    return pending
  }

  #reset() {
    this.#epoch++
    this.#controller.abort()
    this.#controller = new AbortController()
    clearTimeout(this.#retryTimer)
    this.#releaseRetry?.()
    this.#releaseRetry = undefined
    this.#token = undefined
    this.#user = undefined
    this.#device = undefined
    this.#polling = undefined
    this.#hydrating = undefined
    this.#lastPoll = 'cancelled'
    this.#emit('cloud.changed')
    this.#emit('teamInbox.changed')
  }

  async #clear() {
    this.#reset()
    try {
      await this.#credentials(() => this.options.secrets.delete(this.#key))
      this.#warning = undefined
    } catch {
      this.#warning = 'cloud.credentials_unavailable'
      throw credentialsFailed()
    }
  }

  #assertConfigured() {
    if (!this.#base || this.#closed) throw unavailable()
  }

  #safeUrl(value: unknown) {
    const uri = parseVerificationUri(text(value), this.#base)
    if (!uri) throw failed()
    return uri
  }

  async #request(path: string, init: RequestInit = {}, authenticated = true): Promise<{ response: Response; epoch: number }> {
    this.#assertConfigured()
    const epoch = this.#epoch
    const token = this.#token
    if (authenticated && !token) throw unavailable()
    try {
      const response = await this.#fetch(`${this.#base}/v1${path}`, {
        ...init, redirect: 'error', credentials: 'omit',
        headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(token && authenticated ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
        signal: AbortSignal.any([this.#controller.signal, AbortSignal.timeout(15000)]),
      })
      if (epoch !== this.#epoch || this.#closed) { void response.body?.cancel().catch(() => {}); throw unavailable() }
      if (response.status === 401 && authenticated) {
        await this.#clear()
        throw unavailable()
      }
      return { response, epoch }
    } catch (error) {
      if (error instanceof VisError) throw error
      throw failed()
    }
  }

  async #json(path: string, init: RequestInit = {}, authenticated = true): Promise<unknown> {
    const { response, epoch } = await this.#request(path, init, authenticated)
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw failed() }
    if (response.status === 204) return {}
    try {
      const body = await readBoundedText(response, 2 * 1024 * 1024)
      if (epoch !== this.#epoch || this.#closed) throw failed()
      // A server can echo credentials even in a successful payload; no reflected token reaches UI strings.
      const token = this.#token
      const forms = token ? [token, encodeURIComponent(token), encodeURIComponent(encodeURIComponent(token))] : []
      return JSON.parse(body, (_key, value: unknown) => typeof value === 'string'
        ? forms.reduce((safe, secret) => safe.split(secret).join('[redacted]'), value)
        : value)
    } catch { throw failed() }
  }

  async #loadUser(epoch: number) {
    const result = object(await this.#json('/me'))
    const user = CloudUser.parse({ id: result.id, name: result.displayName || result.handle })
    if (epoch !== this.#epoch || this.#closed) return
    this.#user = user
    this.#lastPoll = 'approved'
    this.#warning = undefined
    this.#emit('cloud.changed')
    this.#startStream()
  }

  async #inbox(view: 'open' | 'done') {
    const result = object(await this.#json(`/inbox?view=${view}&limit=50`, { headers: INBOX_HEADERS }))
    if (!Array.isArray(result.items) || result.items.length > 1000) throw failed()
    const items = result.items.flatMap(value => {
      const item = object(value)
      // Like the website, skip a kind from a newer server; a malformed row of a known kind still fails the page.
      if (typeof item.kind === 'string' && !(TEAM_INBOX_KINDS as readonly string[]).includes(item.kind)) return []
      const project = item.project ? object(item.project) : undefined
      const team = item.team ? object(item.team) : undefined
      const title = summary(item.threadSummary)
      if (item.readAt !== null) timestamp(item.readAt)
      if (item.doneAt !== null) timestamp(item.doneAt)
      // The server's deepLink is never used: listing notices open a fixed page on the configured origin.
      const listing = typeof item.kind === 'string' && isListingReviewKind(item.kind)
      const review = listing && item.listingReview != null ? object(item.listingReview) : undefined
      const name = review ? object(review.name) : undefined
      return [TeamInboxItem.parse({
        id: item.id, kind: item.kind,
        ...(project?.id || item.projectId ? { projectId: project?.id ?? item.projectId } : {}),
        ...(project?.name ? { projectName: project.name } : {}),
        ...(team?.name ? { teamName: team.name } : {}),
        ...(title ? { title } : {}),
        ...(review && name ? { listingReview: {
          listingId: review.listingId, contentHash: review.contentHash, listingKind: review.listingKind,
          name: { zh: name.zh, en: name.en }, versionLabel: review.versionLabel, reviewState: review.reviewState,
          ...(review.reason != null ? { reason: review.reason } : {}),
        } } : {}),
        ...(listing ? { url: listingReviewUrl(item.kind as string, this.#base) } : {}),
        createdAt: timestamp(item.createdAt), read: item.readAt !== null, done: item.doneAt !== null,
      })]
    })
    return TeamInboxView.parse({ items, unreadCount: result.unreadCount, mutedProjectIds: [] })
  }

  async #start() {
    this.#assertConfigured()
    if (this.#user) throw VisError.of('busy', 'cloud.already_signed_in', {}, 'The cloud account is already signed in')
    if (this.#token) {
      const clearing = this.#clear()
      const epoch = this.#epoch
      await clearing
      if (epoch !== this.#epoch || this.#closed) throw unavailable()
    }
    this.#reset()
    const epoch = this.#epoch
    const result = object(await this.#json('/auth/device/start', {
      method: 'POST', body: JSON.stringify({ deviceName: 'visCreative desktop', scopes: ['canvas:read', 'canvas:write', 'inbox:read'] }),
    }, false))
    if (epoch !== this.#epoch) throw unavailable()
    const expiresAt = this.#now() + seconds(result.expiresIn) * 1000
    const intervalMs = Math.max(1000, seconds(result.interval, 5) * 1000)
    const signIn = CloudSignIn.parse({ userCode: text(result.userCode, 128), verificationUri: this.#safeUrl(result.verificationUri), expiresAt, intervalMs })
    this.#device = { code: text(result.deviceCode), expiresAt, intervalMs, nextPollAt: this.#now() + intervalMs }
    this.#lastPoll = 'pending'
    return signIn
  }

  async #poll(): Promise<MethodResult<'cloud.signInPoll'>> {
    const device = this.#device
    if (!device) {
      if (this.#token && !this.#user) await this.#hydrate()
      return { status: this.#lastPoll }
    }
    if (this.#now() >= device.expiresAt) {
      this.#device = undefined
      this.#lastPoll = 'expired'
      return { status: 'expired' }
    }
    if (this.#now() < device.nextPollAt) return { status: 'pending', intervalMs: device.nextPollAt - this.#now() }
    device.nextPollAt = this.#now() + device.intervalMs
    const epoch = this.#epoch
    const { response } = await this.#request('/auth/device/poll', { method: 'POST', body: JSON.stringify({ deviceCode: device.code }) }, false)
    let result: Record<string, unknown>
    try { result = object(JSON.parse(await readBoundedText(response, 64 * 1024))) } catch { throw failed() }
    if (epoch !== this.#epoch || this.#closed || this.#device !== device) return { status: 'cancelled' }
    const errorCode = result.error === undefined ? undefined : object(result.error).code
    if (errorCode === 'authorization_pending') return { status: 'pending', intervalMs: device.intervalMs }
    if (errorCode === 'slow_down') {
      device.intervalMs += 5000
      device.nextPollAt = this.#now() + device.intervalMs
      return { status: 'slow_down', intervalMs: device.intervalMs }
    }
    if (errorCode === 'access_denied' || errorCode === 'expired_token' || errorCode === 'invalid_grant') {
      this.#device = undefined
      this.#lastPoll = errorCode === 'access_denied' ? 'denied' : 'expired'
      return { status: this.#lastPoll }
    }
    if (!response.ok) throw failed()
    const token = text(result.accessToken, 64)
    if (!/^[a-f0-9]{64}$/.test(token)) throw failed()
    try {
      await this.#credentials(async () => {
        if (epoch !== this.#epoch || this.#closed) return
        await this.options.secrets.set(this.#key, token)
        if (epoch !== this.#epoch || this.#closed) await this.options.secrets.delete(this.#key)
      })
    } catch {
      if (epoch !== this.#epoch || this.#closed) return { status: 'cancelled' }
      this.#device = undefined
      this.#lastPoll = 'cancelled'
      throw credentialsFailed()
    }
    if (epoch !== this.#epoch || this.#closed) return { status: 'cancelled' }
    this.#token = token
    this.#device = undefined
    try { await this.#hydrate() } catch {
      if (epoch !== this.#epoch || this.#closed) return { status: 'cancelled' }
      throw failed()
    }
    if (epoch !== this.#epoch) return { status: 'cancelled' }
    this.#lastPoll = 'approved'
    return { status: 'approved' }
  }

  #startStream() {
    const epoch = this.#epoch
    const token = this.#token
    const signal = this.#controller.signal
    if (!token || this.#closed) return
    this.#stream = (async () => {
      let backoff = this.options.reconnectMs ?? 1000
      while (epoch === this.#epoch && !this.#closed && this.#token) {
        try {
          const response = await this.#fetch(`${this.#base}/v1/inbox/stream`, {
            redirect: 'error', credentials: 'omit', headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}`, ...INBOX_HEADERS }, signal,
          })
          if (epoch !== this.#epoch || this.#closed) { void response.body?.cancel().catch(() => {}); return }
          if (response.status === 401) { await this.#clear(); return }
          if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream') || !response.body) {
            void response.body?.cancel().catch(() => {})
            throw failed()
          }
          this.#emit('teamInbox.changed')
          const reader = response.body.getReader()
          const cancel = () => { void reader.cancel().catch(() => {}) }
          signal.addEventListener('abort', cancel, { once: true })
          if (signal.aborted) cancel()
          const decoder = new TextDecoder()
          let buffer = ''
          try {
            while (epoch === this.#epoch && !this.#closed) {
              const chunk = await reader.read()
              if (chunk.done) break
              buffer += decoder.decode(chunk.value, { stream: true })
              buffer = buffer.replace(/\r\n/g, '\n')
              if (buffer.length > 65536) throw failed()
              let boundary: number
              while ((boundary = buffer.indexOf('\n\n')) >= 0) {
                const message = buffer.slice(0, boundary)
                buffer = buffer.slice(boundary + 2)
                if (/^event: *inbox$/m.test(message)) {
                  const data = object(JSON.parse(message.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')))
                  if (!Array.isArray(data.changedIds) || !data.changedIds.length) continue
                  if (!data.changedIds.every(id => CloudKey.safeParse(id).success) || !Number.isSafeInteger(data.unreadCount) || Number(data.unreadCount) < 0) throw failed()
                  this.#emit('teamInbox.changed')
                  backoff = this.options.reconnectMs ?? 1000
                }
              }
            }
          } finally {
            signal.removeEventListener('abort', cancel)
            // Aborted HTTP streams can defer cancellation settlement; the session epoch already fences their callbacks.
            void reader.cancel().catch(() => {})
            reader.releaseLock()
          }
        } catch { /* Stream errors carry no server text and never enter logs. */ }
        if (epoch !== this.#epoch || this.#closed) return
        await new Promise<void>(resolve => {
          this.#releaseRetry = resolve
          this.#retryTimer = setTimeout(resolve, backoff)
          this.#retryTimer.unref()
        })
        this.#releaseRetry = undefined
        backoff = Math.min(backoff * 2, 30000)
      }
    })().catch(() => {})
  }

  /** Daemon-only context, scoped to this account epoch. Sign-out aborts outstanding transfers. */
  async transferContext() {
    await this.initialize()
    await this.#hydrate()
    if (!this.#base || !this.#user || !this.#token || this.#closed) throw unavailable()
    return { base: this.#base, token: this.#token, owner: JSON.stringify([this.#base, this.#user.id]),
      fetch: this.#fetch, signal: this.#controller.signal }
  }

  async call<M extends CloudMethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>> {
    try {
      METHODS[method].params.parse(params)
      const result = await this.#call(method, params)
      return METHODS[method].result.parse(result) as MethodResult<M>
    } catch (error) {
      if (error instanceof VisError) throw error
      throw failed()
    }
  }

  async #call(method: CloudMethodName, params: unknown): Promise<unknown> {
    if (method === 'cloud.status') {
      await this.initialize()
      this.#hydrate()
      return CloudStatus.parse({
        configured: Boolean(this.#base), signedIn: Boolean(this.#user && this.#token),
        ...(this.#user ? { user: this.#user } : {}), ...(this.#warning ? { warning: this.#warning } : {}),
      })
    }
    this.#assertConfigured()
    switch (method) {
      case 'cloud.signInStart': return this.#start()
      case 'cloud.signInPoll': {
        if (!this.#polling) {
          const pending = this.#poll()
          this.#polling = pending
          void pending.finally(() => { if (this.#polling === pending) this.#polling = undefined }).catch(() => {})
        }
        return CloudPoll.parse(await this.#polling)
      }
      case 'cloud.signInCancel':
        if (!this.#user) await this.#clear()
        return {}
      case 'cloud.signOut': {
        const token = this.#token
        const base = this.#base
        let cleanupError: unknown
        try { await this.#clear() } catch (error) { cleanupError = error }
        if (token) {
          // Local logout is immediate even when the host cannot acknowledge device revocation.
          try {
            const response = await this.#fetch(`${base}/v1/auth/device/revoke`, {
              method: 'POST', body: '{}', redirect: 'error', credentials: 'omit',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
            })
            await response.body?.cancel()
          } catch { /* The local device credential has already been removed. */ }
        }
        if (cleanupError) throw cleanupError
        return {}
      }
      case 'cloud.listProjects': {
        const { includeTeams } = params as MethodParams<'cloud.listProjects'>
        const epoch = this.#epoch
        const memberships = object(await this.#json('/teams')).items
        if (!Array.isArray(memberships) || memberships.length > 1000) throw failed()
        const teams: CloudTeam[] | undefined = includeTeams ? [] : undefined
        const projects = []
        for (const value of memberships) {
          const team = object(value)
          const deleted = Boolean(team.deletedAt)
          if (deleted && !teams) continue
          const id = CloudKey.parse(team.id)
          const role = team.myRole
          // Owners can see restorable teams in memberships, but the server refuses their project list.
          const listing = deleted ? undefined : object(await this.#json(`/teams/${encodeURIComponent(id)}/projects`))
          if (epoch !== this.#epoch) throw failed()
          if (teams) {
            const storage = teamStorage(listing?.usage)
            const writable = !deleted && (role === 'owner' || role === 'admin' || role === 'editor')
            teams.push(CloudTeam.parse({ id, name: team.name, role, writable, ...(storage && { storage }) }))
          }
          if (!listing) continue
          const list = listing.items
          if (!Array.isArray(list)) throw failed()
          for (const entry of list) {
            const project = object(entry)
            if (project.deletedAt) continue
            projects.push(CloudProject.parse({ id: project.id, name: project.name, teamId: id, teamName: team.name, role }))
            if (projects.length > 10000) throw failed()
          }
        }
        return teams ? { projects, teams } : { projects }
      }
      case 'cloud.canvasTicket': {
        const p = params as MethodParams<'cloud.canvasTicket'>
        const result = object(await this.#json('/canvas/tickets', { method: 'POST', body: JSON.stringify({ projectId: p.projectId }) }))
        const webSocketUrl = new URL(`${this.#base}/v1/canvas/ws`)
        webSocketUrl.protocol = webSocketUrl.protocol === 'https:' ? 'wss:' : 'ws:'
        return CloudCanvasTicket.parse({ ticket: text(result.ticket, 4096), expiresAt: timestamp(result.expiresAt), webSocketUrl: webSocketUrl.href })
      }
      case 'teamInbox.list': {
        const filter = (params as MethodParams<'teamInbox.list'>).filter ?? 'open'
        const [open, done, muted] = await Promise.all([
          filter !== 'done' ? this.#inbox('open') : undefined,
          filter !== 'open' ? this.#inbox('done') : undefined,
          this.#json('/inbox/muted'),
        ])
        const targets = object(muted).items
        if (!Array.isArray(targets) || targets.length > 1000) throw failed()
        const mutedProjectIds = targets.map(object).filter(target => target.targetKind === 'project').map(target => CloudKey.parse(target.targetId))
        const items = [...new Map([...(open?.items ?? []), ...(done?.items ?? [])].map(item => [item.id, item])).values()]
        const view = TeamInboxView.parse({ items, unreadCount: (open ?? done)!.unreadCount, mutedProjectIds })
        // Review requests are actionable even when ordinary project notifications are muted.
        const visible = view.items.filter(item => item.kind === 'review.requested' || !item.projectId || !view.mutedProjectIds.includes(item.projectId))
        return { ...view, items: visible.filter(item => filter === 'all' || item.done === (filter === 'done')) }
      }
      default: {
        let path: string
        let body: string | undefined
        let httpMethod = 'POST'
        if (method === 'teamInbox.markAllRead') path = '/inbox/read-all'
        else if (method === 'teamInbox.setProjectMuted') {
          const p = params as MethodParams<'teamInbox.setProjectMuted'>
          path = p.muted ? '/inbox/muted' : `/inbox/muted/project/${encodeURIComponent(p.projectId)}`
          httpMethod = p.muted ? 'POST' : 'DELETE'
          if (p.muted) body = JSON.stringify({ targetKind: 'project', targetId: p.projectId })
        } else {
          const p = params as MethodParams<'teamInbox.setDone'>
          path = `/inbox/${encodeURIComponent(p.id)}/${method === 'teamInbox.markRead' ? 'read' : p.done ? 'done' : 'undone'}`
        }
        await this.#json(path, { method: httpMethod, headers: method === 'teamInbox.setProjectMuted' ? {} : INBOX_HEADERS, ...(body ? { body } : {}) })
        this.#emit('teamInbox.changed')
        return {}
      }
    }
  }

  async close() {
    this.#closed = true
    this.#reset()
    await this.#stream
    await this.#credentialQueue
    this.#listeners.clear()
  }
}
