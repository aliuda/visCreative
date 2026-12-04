import type { AgentOperationView, CommentAnchor, CommentChanged, CommentThreadView, PresenceChanged, PresenceState, ReviewAnswer } from '@vis/protocol'
import { useSyncExternalStore } from 'react'
import { applyCommentChanged, applyPresence, createPresenceSender, emptyPresence, upsertThread, type Presence, type PresenceSender, type Threads } from './collaboration'
import type { RpcClient } from './rpc'

// RFC 0053 live state for one connection: other people's presence and the project's comment threads. Kept apart from
// SpaceView because presence changes up to ten times a second per person and only the canvas overlay needs it.

export type CollaborationSnapshot = {
  presence: Presence
  threads: Threads
  /** True once comment.list answered for the current project. */
  threadsLoaded: boolean
  threadsError: unknown
}

export type ThreadState = Pick<CollaborationSnapshot, 'threads' | 'threadsLoaded' | 'threadsError'>

type ThreadResult = { thread: CommentThreadView }
export type AgentOperationsPage = { items: AgentOperationView[]; nextCursor?: string }

export type CollaborationStore = {
  getSnapshot(): CollaborationSnapshot
  /** The thread part of the snapshot; the same object until a thread field changes, so presence ticks skip it. */
  getThreadState(): ThreadState
  /** Other people's presence states for the canvas overlay, which subscribes on its own. */
  presence: { subscribe(listener: () => void): () => void; getStates(): ReadonlyMap<string, PresenceState> }
  subscribe(listener: () => void): () => void
  /** Called by the connection: a new project, a reconnect, or collaboration switched off. */
  reset(spaceId: string | undefined): void
  /** Other people's presence is rebuilt from scratch after reconnecting (RFC 0053 §4); our own is kept for resendPresence. */
  clearPresence(): void
  /** After a reconnect the host has forgotten us: send our viewport, selection and editing again. */
  resendPresence(): void
  onPresenceChanged(changed: PresenceChanged, me: string | undefined): void
  onCommentChanged(changed: CommentChanged): void
  loadThreads(): Promise<void>
  /** Our own presence, throttled to ten updates per second. */
  updatePresence(patch: PresenceState): void
  createThread(requestId: string, anchor: CommentAnchor, body: string, mentions: string[]): Promise<CommentThreadView>
  reply(requestId: string, threadId: string, body: string, mentions: string[]): Promise<CommentThreadView>
  edit(requestId: string, commentId: string, body: string, mentions: string[], expectedRevision: number): Promise<CommentThreadView>
  remove(requestId: string, commentId: string, expectedRevision: number): Promise<CommentThreadView>
  resolve(requestId: string, threadId: string, expectedRevision: number): Promise<CommentThreadView>
  reopen(requestId: string, threadId: string, expectedRevision: number): Promise<CommentThreadView>
  requestReview(requestId: string, nodeId: string, reviewerIds: string[], message: string): Promise<CommentThreadView>
  answerReview(requestId: string, threadId: string, answer: ReviewAnswer, message: string): Promise<CommentThreadView>
  withdrawReview(requestId: string, threadId: string, expectedRevision: number): Promise<CommentThreadView>
  /** C019: revertable canvas changes by delegated MCP agents, newest first; a local host always answers none. */
  agentOperations(params: { cursor?: string; limit?: number }): Promise<AgentOperationsPage>
  /** Reverts one agent change onto my own Undo stack; `nothing` when it was already reverted or retired. */
  revertOperation(requestId: string, operationId: string): Promise<{ nothing: true } | { operationId: string }>
  dispose(): void
}

export function createCollaborationStore(rpc: Pick<RpcClient, 'call'>, opts: { intervalMs?: number } = {}): CollaborationStore {
  const listeners = new Set<() => void>()
  let spaceId: string | undefined
  let epoch = 0
  // Threads changed live while a comment.list is in flight; only those override the list, so a thread removed
  // while we were disconnected does not linger.
  let touched: Set<string> | null = null
  // Only the newest comment.list may land, so a slow first response cannot overwrite a later retry.
  let loadSeq = 0
  let snapshot: CollaborationSnapshot = { presence: emptyPresence(), threads: new Map(), threadsLoaded: false, threadsError: null }
  let threadState: ThreadState = { threads: snapshot.threads, threadsLoaded: false, threadsError: null }
  const set = (patch: Partial<CollaborationSnapshot>) => {
    snapshot = { ...snapshot, ...patch }
    if (snapshot.threads !== threadState.threads || snapshot.threadsLoaded !== threadState.threadsLoaded || snapshot.threadsError !== threadState.threadsError) {
      threadState = { threads: snapshot.threads, threadsLoaded: snapshot.threadsLoaded, threadsError: snapshot.threadsError }
    }
    for (const listener of listeners) listener()
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const sender: PresenceSender = createPresenceSender(state => {
    if (spaceId) void rpc.call('presence.update', state).catch(() => {})
  }, opts.intervalMs)

  // Every write returns the whole thread; keep it unless a newer revision already arrived through comment.changed.
  async function write(method: string, params: Record<string, unknown>): Promise<CommentThreadView> {
    const at = epoch
    const { thread } = await rpc.call<ThreadResult>(method, params)
    if (at === epoch) {
      touched?.add(thread.threadId)
      set({ threads: upsertThread(snapshot.threads, thread) })
    }
    return thread
  }
  const withMentions = (mentions: string[]) => mentions.length ? { mentions } : {}

  // ID-only comment.changed notifications reread the list. A burst coalesces into one follow-up reread instead of
  // restarting it each time, because only the newest comment.list may land and constant restarts would never land.
  let refreshing = false
  let refreshAgain = false
  function refreshThreads() {
    if (refreshing) { refreshAgain = true; return }
    refreshing = true
    void (async () => {
      try {
        do {
          refreshAgain = false
          if (spaceId) await store.loadThreads()
        } while (refreshAgain)
      } finally {
        refreshing = false
      }
    })()
  }

  const store: CollaborationStore = {
    getSnapshot: () => snapshot,
    getThreadState: () => threadState,
    presence: { subscribe, getStates: () => snapshot.presence.states },
    subscribe,
    reset(next) {
      epoch++
      spaceId = next
      sender.reset()
      set({ presence: emptyPresence(), threads: new Map(), threadsLoaded: false, threadsError: null })
    },
    clearPresence() {
      if (snapshot.presence.states.size) set({ presence: emptyPresence() })
    },
    resendPresence() {
      // The pointer may have moved anywhere while we were away; the next pointermove shares it again.
      sender.resend({ cursor: null })
    },
    onPresenceChanged(changed, me) {
      const presence = applyPresence(snapshot.presence, changed, spaceId, me)
      if (presence !== snapshot.presence) set({ presence })
    },
    onCommentChanged(changed) {
      if (changed.spaceId !== spaceId) return
      if (!changed.thread) {
        // Not marked as touched: the thread we hold must not override the fresh list, or a deleted one would linger.
        refreshThreads()
        return
      }
      touched?.add(changed.threadId)
      const threads = applyCommentChanged(snapshot.threads, changed, spaceId)
      if (threads !== snapshot.threads) set({ threads })
    },
    async loadThreads() {
      const at = epoch
      const seq = ++loadSeq
      const live = new Set<string>()
      touched = live
      try {
        const { threads } = await rpc.call<{ threads: CommentThreadView[] }>('comment.list', { includeResolved: true })
        if (at !== epoch || seq !== loadSeq) return
        let merged: Threads = new Map(threads.map(thread => [thread.threadId, thread]))
        for (const threadId of live) {
          const current = snapshot.threads.get(threadId)
          if (current) merged = upsertThread(merged, current)
          else if (merged.has(threadId)) { const next = new Map(merged); next.delete(threadId); merged = next }
        }
        set({ threads: merged, threadsLoaded: true, threadsError: null })
      } catch (error) {
        if (at === epoch && seq === loadSeq) set({ threadsError: error })
      } finally {
        if (touched === live) touched = null
      }
    },
    updatePresence: patch => sender.update(patch),
    createThread: (requestId, anchor, body, mentions) => write('comment.create', { requestId, anchor, body, ...withMentions(mentions) }),
    reply: (requestId, threadId, body, mentions) => write('comment.reply', { requestId, threadId, body, ...withMentions(mentions) }),
    // An edit replaces the mention list, so an empty list is sent explicitly and clears mentions the old body had.
    edit: (requestId, commentId, body, mentions, expectedRevision) => write('comment.edit', { requestId, commentId, body, mentions, expectedRevision }),
    remove: (requestId, commentId, expectedRevision) => write('comment.delete', { requestId, commentId, expectedRevision }),
    resolve: (requestId, threadId, expectedRevision) => write('comment.resolve', { requestId, threadId, expectedRevision }),
    reopen: (requestId, threadId, expectedRevision) => write('comment.reopen', { requestId, threadId, expectedRevision }),
    requestReview: (requestId, nodeId, reviewerIds, message) => write('review.request', { requestId, nodeId, reviewerIds, ...(message.trim() ? { message } : {}) }),
    answerReview: (requestId, threadId, answer, message) => write('review.answer', { requestId, threadId, answer, ...(message.trim() ? { message } : {}) }),
    withdrawReview: (requestId, threadId, expectedRevision) => write('review.withdraw', { requestId, threadId, expectedRevision }),
    agentOperations: params => rpc.call<AgentOperationsPage>('canvas.agentOperations', params),
    revertOperation: (requestId, operationId) => rpc.call<{ nothing: true } | { operationId: string }>('canvas.revertOperation', { requestId, operationId }),
    dispose() {
      sender.dispose()
      listeners.clear()
    },
  }
  return store
}

/** Threads only: presence ticks return the same object, so the comments panel and the app do not re-render. */
export function useThreadState(store: CollaborationStore): ThreadState {
  return useSyncExternalStore(store.subscribe, store.getThreadState)
}

/** Changes only when someone joins or leaves, not when they move. */
export function useJoinOrder(store: CollaborationStore): readonly string[] {
  return useSyncExternalStore(store.subscribe, () => store.getSnapshot().presence.joinOrder)
}
