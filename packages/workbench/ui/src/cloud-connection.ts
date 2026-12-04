import { useSyncExternalStore } from 'react'
import {
  CloudStatus, CloudSignIn, CloudPoll, cloud, TeamInboxView, parseVerificationUri, listingReviewUrl,
  type CloudMethodName, type CloudProject, type TeamInboxItem, type CloudCanvasTicket, type MethodParams, type MethodResult,
} from '@vis/protocol'

export type CloudHost = {
  call<M extends CloudMethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>>
  openExternal(url: string): void
  /** Opens the cloud canvas for projectId; the ticket is single use, so a dropped connection needs a new one */
  openCanvas(ticket: CloudCanvasTicket, projectId: string): void
  /** A ticket request for projectId failed; the host shows it, since the switcher has already closed */
  openCanvasFailed?(projectId: string, error: unknown): void
}
export type OpenProjectOutcome = 'opened' | 'failed' | 'cancelled' | 'busy'
export type CloudConnectionState = {
  status: CloudStatus
  projects: CloudProject[]
  inbox: TeamInboxView
  signIn?: CloudSignIn | undefined
  pollStatus?: CloudPoll['status'] | undefined
  busy: boolean
  failed: boolean
  /** The author pressed Sign out; cleared once signed in again. Losing the account any other way leaves it unset. */
  signOutRequested?: boolean | undefined
}
/** studiod reads one page of open notifications, so a count derived from the list is only complete below it. */
export const TEAM_INBOX_PAGE = 50
/** Review requests stay actionable when a project is muted; anything else from a muted project is hidden. */
export const teamInboxVisible = (item: TeamInboxItem, mutedProjectIds: readonly string[]) =>
  item.kind === 'review.requested' || !item.projectId || !mutedProjectIds.includes(item.projectId)
/**
 * The unread count the author can act on. With no muted project the host's count is authoritative (it also covers
 * notifications past the first page). With muted projects it may still count hidden notifications, so the count comes
 * from the visible open list, which is complete below one page.
 */
export function teamUnreadCount(inbox: TeamInboxView): number {
  if (!inbox.mutedProjectIds.length) return inbox.unreadCount
  const open = inbox.items.filter(item => !item.done && teamInboxVisible(item, inbox.mutedProjectIds))
  const unread = open.filter(item => !item.read).length
  return open.length < TEAM_INBOX_PAGE ? unread : Math.max(unread, inbox.unreadCount)
}
const emptyInbox = (): TeamInboxView => ({ items: [], unreadCount: 0, mutedProjectIds: [] })

/** The App forwards notifications/reconnects here; all account and inbox data stays separate from local work. */
export class CloudConnection {
  #state: CloudConnectionState = { status: { configured: false, signedIn: false }, projects: [], inbox: emptyInbox(), busy: false, failed: false }
  #listeners = new Set<() => void>()
  #refreshing: Promise<void> | undefined
  #dirty = false
  #disposed = false
  #pollTimer: ReturnType<typeof setTimeout> | undefined
  #signInEpoch = 0
  // Bumped on sign-out, on observing a signed-out status and on dispose: a ticket that arrives afterwards opens nothing.
  #sessionEpoch = 0
  // Bumped when the author leaves for local work, so a ticket still in flight cannot pull them back into the cloud.
  #openEpoch = 0
  constructor(private readonly host: CloudHost) {}
  getSnapshot = () => this.#state
  subscribe = (listener: () => void) => { this.#listeners.add(listener); return () => { this.#listeners.delete(listener) } }
  #set(patch: Partial<CloudConnectionState>) {
    if (this.#disposed) return
    this.#state = { ...this.#state, ...patch }
    for (const listener of this.#listeners) listener()
  }
  notify(method: string) {
    if (method === 'cloud.changed' || method === 'teamInbox.changed') void this.refresh()
  }
  refresh = (): Promise<void> => {
    if (this.#disposed) return Promise.resolve()
    this.#dirty = true
    if (this.#refreshing) return this.#refreshing
    this.#refreshing = (async () => {
      while (this.#dirty && !this.#disposed) {
        this.#dirty = false
        try {
          const status = CloudStatus.parse(await this.host.call('cloud.status', {}))
          if (!status.signedIn) {
            ++this.#sessionEpoch
            this.#set({ status, projects: [], inbox: emptyInbox(), failed: false })
            continue
          }
          // A different account must never see the previous one's projects or notices, even while its own lists load or fail.
          const switched = this.#state.status.user !== undefined && this.#state.status.user.id !== status.user?.id
          if (switched) ++this.#sessionEpoch
          this.#set({ status, signOutRequested: false, ...(switched ? { projects: [], inbox: emptyInbox() } : {}) })
          const [projects, inbox] = await Promise.all([
            this.host.call('cloud.listProjects', {}).then(value => cloud.listProjects.result.parse(value).projects),
            this.host.call('teamInbox.list', { filter: 'all' }).then(value => TeamInboxView.parse(value)),
          ])
          this.#set({ projects, inbox, failed: false })
        } catch { this.#set({ failed: true }) }
      }
    })().finally(() => { this.#refreshing = undefined })
    return this.#refreshing
  }
  async #run(action: () => Promise<void>) {
    if (this.#state.busy || this.#disposed) return
    this.#set({ busy: true, failed: false })
    try { await action() } catch { this.#set({ failed: true }) }
    finally { this.#set({ busy: false }) }
  }
  signIn = () => this.#run(async () => {
    const epoch = ++this.#signInEpoch
    clearTimeout(this.#pollTimer)
    const signIn = CloudSignIn.parse(await this.host.call('cloud.signInStart', {}))
    if (epoch !== this.#signInEpoch || this.#disposed) return
    this.#set({ signIn, pollStatus: 'pending' })
    this.#schedulePoll(epoch, signIn.intervalMs)
  })
  #schedulePoll(epoch: number, delay: number) {
    const signIn = this.#state.signIn
    if (!signIn || epoch !== this.#signInEpoch || this.#disposed) return
    const expire = () => this.#set({ signIn: undefined, pollStatus: 'expired', failed: false })
    const remaining = signIn.expiresAt - Date.now()
    if (remaining <= 0) { expire(); return }
    this.#pollTimer = setTimeout(() => {
      if (epoch !== this.#signInEpoch || this.#disposed) return
      if (Date.now() >= signIn.expiresAt) { expire(); return }
      void (async () => {
        try {
          const result = CloudPoll.parse(await this.host.call('cloud.signInPoll', {}))
          if (epoch !== this.#signInEpoch || this.#disposed) return
          this.#set({ pollStatus: result.status, failed: false })
          if (result.status === 'pending' || result.status === 'slow_down') this.#schedulePoll(epoch, result.intervalMs ?? signIn.intervalMs)
          else {
            this.#set({ signIn: undefined })
            await this.refresh()
          }
        } catch (error) {
          if (epoch !== this.#signInEpoch || this.#disposed) return
          if (error && typeof error === 'object' && 'data' in error && error.data && typeof error.data === 'object' && 'reason' in error.data && error.data.reason === 'cloud.credentials_unavailable') {
            this.#set({ signIn: undefined, pollStatus: 'cancelled', failed: true })
            return
          }
          this.#set({ failed: true })
          this.#schedulePoll(epoch, 5000)
        }
      })()
    }, Math.min(delay, remaining))
  }
  cancelSignIn = () => this.#run(async () => {
    ++this.#signInEpoch
    clearTimeout(this.#pollTimer)
    this.#set({ signIn: undefined, pollStatus: 'cancelled' })
    await this.host.call('cloud.signInCancel', {})
  })
  signOut = () => this.#run(async () => {
    ++this.#signInEpoch
    ++this.#sessionEpoch
    clearTimeout(this.#pollTimer)
    this.#set({ projects: [], inbox: emptyInbox(), signIn: undefined, pollStatus: undefined, signOutRequested: true })
    try { await this.host.call('cloud.signOut', {}) } finally { await this.refresh() }
  })
  openVerification = () => {
    const uri = this.#state.signIn && parseVerificationUri(this.#state.signIn.verificationUri)
    if (uri) this.host.openExternal(uri)
  }
  openProject = async (projectId: string): Promise<OpenProjectOutcome> => {
    let outcome: OpenProjectOutcome = 'busy'
    await this.#run(async () => {
      const session = this.#sessionEpoch
      const open = ++this.#openEpoch
      let ticket: CloudCanvasTicket
      try { ticket = cloud.canvasTicket.result.parse(await this.host.call('cloud.canvasTicket', { projectId })) }
      catch (error) {
        outcome = 'failed'
        if (!this.#disposed && open === this.#openEpoch) this.host.openCanvasFailed?.(projectId, error)
        throw error
      }
      if (this.#disposed || session !== this.#sessionEpoch || open !== this.#openEpoch || !this.#state.status.signedIn) { outcome = 'cancelled'; return }
      this.host.openCanvas(ticket, projectId)
      outcome = 'opened'
    })
    return outcome
  }
  /** Drops any ticket still in flight; called when the author goes back to local work. */
  cancelOpen = () => { ++this.#openEpoch }
  /**
   * Opens a listing-review notice's website page. It runs inside the click so the browser keeps the user gesture, reads
   * the notice from the current account's list rather than a stale row, and opens only the fixed page for its kind.
   */
  openListingReview = (id: string) => {
    const item = this.#state.status.signedIn && !this.#disposed ? this.#state.inbox.items.find(candidate => candidate.id === id) : undefined
    const url = item?.url && listingReviewUrl(item.kind, item.url)
    if (!item || !url || url !== item.url) return
    this.host.openExternal(url)
    if (!item.read) void this.markRead(item.id)
  }
  markRead = (id: string) => this.#action('teamInbox.markRead', { id })
  setDone = (id: string, done: boolean) => this.#action('teamInbox.setDone', { id, done })
  markAllRead = () => this.#action('teamInbox.markAllRead', {})
  setProjectMuted = (projectId: string, muted: boolean) => this.#action('teamInbox.setProjectMuted', { projectId, muted })
  #action<M extends CloudMethodName>(method: M, params: MethodParams<M>) {
    return this.#run(async () => { await this.host.call(method, params); await this.refresh() })
  }
  dispose() {
    this.#disposed = true
    ++this.#sessionEpoch
    ++this.#openEpoch
    ++this.#signInEpoch
    clearTimeout(this.#pollTimer)
    this.#listeners.clear()
  }
}
export const useCloudConnection = (connection: CloudConnection) => useSyncExternalStore(connection.subscribe, connection.getSnapshot, connection.getSnapshot)
