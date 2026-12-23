import type { CanvasCollaboration, CollaboratorIdentity, CommentPinView } from '@vis/canvas-ui'
import { anchorStartMs, type CommentAnchor, type NodeView, type PresenceState } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { collabMessages } from './collab-messages'
import { useJoinOrder, useThreadState } from './collab-store'
import { assignColors, initials, personInfo } from './collaboration'
import { AgentChanges } from './AgentChanges'
import { CommentsPanel, type CommentActions } from './CommentsPanel'
import type { SpaceConnection, SpaceView } from './space'

// RFC 0053 glue between the connection, the canvas layer and the comments panel. Returns nothing to render unless
// the host announced collaboration, so App mounts the same tree for local projects as before.

export type CollaborationUI = {
  canvas: CanvasCollaboration | undefined
  versionAuthor: ((userId: string) => string) | undefined
  panel: ReactNode
}

const cursorKey = (userId: string | undefined) => `vis.collab.cursors.${userId ?? 'me'}`

function readCursorPreference(userId: string | undefined): boolean {
  try { return localStorage.getItem(cursorKey(userId)) !== 'hidden' } catch { return true }
}

type TaggedViewRequest = { spaceId: string | undefined; request: NonNullable<CanvasCollaboration['viewRequest']> }

/** A jump request applies only in the space it was made in, and never when no space is open. */
export function viewRequestFor(tagged: TaggedViewRequest | undefined, spaceId: string | undefined): CanvasCollaboration['viewRequest'] {
  return spaceId !== undefined && tagged?.spaceId === spaceId ? tagged.request : undefined
}

/** The timeline moment a jump to this anchor opens, or undefined when the jump only shows the node on the canvas */
export function timelineJump(anchor: CommentAnchor, nodes: ReadonlyMap<string, NodeView>): { nodeId: string; ms: number } | undefined {
  const ms = anchorStartMs(anchor)
  if (anchor.kind !== 'node' || ms === undefined) return undefined
  // The editor opens the main slot; a time on any other slot belongs to another clock
  const slot = nodes.get(anchor.nodeId)?.slots.find(slot => slot.slotId === anchor.slotId)
  return slot?.slotKey === 'main' && slot.contentType === 'timeline' ? { nodeId: anchor.nodeId, ms } : undefined
}

/** A deep link into the comments: one thread, or the review list when threadId is null and review is set. */
export type CommentTarget = { threadId: string | null; review: boolean; seq: number }

/** Comment writes refused before they reach the host when the matrix (W4 §6.6) withholds them; the host refuses them too. */
export function gatedCommentActions(actions: CommentActions, permissions: { comment: boolean; reviewRequest: boolean }, refused: () => Error): CommentActions {
  const refuse = () => Promise.reject(refused())
  return {
    ...actions,
    ...(permissions.comment ? {} : { createThread: refuse, reply: refuse, edit: refuse, remove: refuse, resolve: refuse, reopen: refuse, answerReview: refuse, withdrawReview: refuse }),
    ...(permissions.reviewRequest ? {} : { requestReview: refuse }),
  }
}

export function useCollaborationUI({ conn, view, selected, editing, nodeLabel, onFocusNode, onOpenTimeline, onError, permissions, refused, target, onTargetChange }: {
  conn: SpaceConnection
  view: SpaceView
  selected: readonly string[]
  /** A full-screen editor's node, which the canvas cannot see; null when none is open. */
  editing: { nodeId: string; slotId?: string } | null
  nodeLabel(node: NodeView): string
  onFocusNode(nodeId: string): void
  /** RFC 0058 2.6: opens the timeline editor at a moment; without it a timed comment jumps to its node */
  onOpenTimeline?: ((nodeId: string, ms: number) => void) | undefined
  onError(text: string): void
  /**
   * Hosted projects only (W4 §6.6); local projects and older hosts leave every comment action to the host. `revert`
   * shows the C019 agent changes list; local projects have no MCP agents, so they never set it.
   */
  permissions?: { comment: boolean; reviewRequest: boolean; revert?: boolean } | undefined
  /** The error a withheld comment action fails with */
  refused?: (() => Error) | undefined
  /** A deep link from the embedding page; each new seq applies once */
  target?: CommentTarget | undefined
  /** The thread the author has open now, for the embedding page's address */
  onTargetChange?: ((target: { threadId: string | null; review: boolean }) => void) | undefined
}): CollaborationUI {
  const m = useMessages(collabMessages)
  const format = useFormat()
  const enabled = view.collaboration === true
  // Threads and the join order only: presence ticks reach the canvas overlay directly and never re-render this hook.
  const snapshot = useThreadState(conn.collaboration)
  const joinOrder = useJoinOrder(conn.collaboration)
  const me = view.userId
  const people = view.people
  const [showCursors, setShowCursors] = useState(() => readCursorPreference(me))
  useEffect(() => setShowCursors(readCursorPreference(me)), [me])
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [placing, setPlacing] = useState(false)
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null)
  const [openRequest, setOpenRequest] = useState<{ threadId: string; seq: number }>()
  const [draftAnchor, setDraftAnchor] = useState<CommentAnchor | null>(null)
  // The review flag of the address, independent of the thread: the panel shows the reviews waiting for me while set.
  const [review, setReview] = useState(false)
  const [reviewRequest, setReviewRequest] = useState<{ assignedToMe: boolean; seq: number }>()
  // Tagged with the space it was made in, so a jump requested just before a project switch never lands in the next one.
  const [taggedViewRequest, setViewRequest] = useState<TaggedViewRequest>()
  const lastViewport = useRef<{ x: number; y: number } | null>(null)
  const spaceId = view.space?.spaceId
  const viewRequest = viewRequestFor(taggedViewRequest, spaceId)
  useEffect(() => {
    setPlacing(false); setActiveThreadId(null); setDraftAnchor(null); setViewRequest(undefined); setOpenRequest(undefined); setCommentsOpen(false); setReview(false); setReviewRequest(undefined)
    lastViewport.current = null
    // The embedding page's latest target applies again once the project is back, as after a reconnect.
    appliedTarget.current = undefined
  }, [spaceId, enabled])
  const canComment = permissions?.comment ?? true
  const canRequestReview = permissions?.reviewRequest ?? true
  const onTogglePlacing = useCallback((next: boolean) => setPlacing(next && canComment), [canComment])
  useEffect(() => { if (!canComment) setPlacing(false) }, [canComment])
  const actions = useMemo(() => permissions ? gatedCommentActions(conn.collaboration, permissions, refused ?? (() => new Error('Not allowed'))) : conn.collaboration,
    [conn, permissions?.comment, permissions?.reviewRequest, refused])

  const colors = useMemo(() => assignColors([...(me ? [me] : []), ...joinOrder], people), [me, joinOrder, people])
  const person = useCallback((userId: string) => personInfo(userId, people, colors, m.formerMember), [people, colors, m.formerMember])

  const onPresence = useCallback((patch: PresenceState) => {
    if (patch.viewport) lastViewport.current = { x: patch.viewport.x, y: patch.viewport.y }
    conn.collaboration.updatePresence(patch)
  }, [conn])
  const onToggleCursors = useCallback(() => setShowCursors(current => {
    try { localStorage.setItem(cursorKey(me), current ? 'hidden' : 'shown') } catch { /* Preference storage unavailable */ }
    return !current
  }), [me])
  // A pin opened before closing must not reopen its thread the next time the panel mounts; pins open it directly.
  const onToggleComments = useCallback(() => { setCommentsOpen(open => !open); setOpenRequest(undefined) }, [])
  const onClosePanel = useCallback(() => { setCommentsOpen(false); setOpenRequest(undefined) }, [])
  const onPlace = useCallback((anchor: CommentAnchor) => {
    setPlacing(false)
    setDraftAnchor(anchor)
    setCommentsOpen(true)
  }, [])
  // Never reused, even after the request is cleared: the panel applies each number once, so a repeat would be skipped.
  const openSeq = useRef(0)
  const onOpenThread = useCallback((threadId: string) => {
    setActiveThreadId(threadId)
    setOpenRequest({ threadId, seq: ++openSeq.current })
    setCommentsOpen(true)
  }, [])
  // Each deep link applies once, after collaboration is on. Its thread and its review flag are separate: a thread opens
  // that thread, the flag filters the panel to the reviews waiting for me, and a link may carry both.
  const appliedTarget = useRef<number>(undefined)
  // The commit that applies a deep link still renders the state from before it; reporting that would undo the link.
  const applying = useRef(false)
  useEffect(() => {
    if (!enabled || !target || appliedTarget.current === target.seq) return
    appliedTarget.current = target.seq
    applying.current = true
    setReview(target.review)
    setReviewRequest({ assignedToMe: target.review, seq: target.seq })
    if (target.threadId) onOpenThread(target.threadId)
    else {
      setActiveThreadId(null)
      setOpenRequest(undefined)
      if (target.review) setCommentsOpen(true)
    }
  }, [enabled, target, onOpenThread])
  // The author's own chip choice, kept under the same seq so a panel reopened later starts from it and nothing reapplies.
  const onAssignedToMe = useCallback((on: boolean) => {
    setReview(on)
    setReviewRequest(previous => ({ assignedToMe: on, seq: previous?.seq ?? 0 }))
  }, [])
  const reportTarget = useRef(onTargetChange)
  reportTarget.current = onTargetChange
  useEffect(() => {
    if (!enabled) return
    if (!applying.current) reportTarget.current?.({ threadId: commentsOpen ? activeThreadId : null, review: commentsOpen && review })
  }, [enabled, commentsOpen, activeThreadId, review])
  // Only that one commit is skipped; the next one renders the link and reports it.
  useEffect(() => { applying.current = false })

  const identify = useCallback((userId: string): CollaboratorIdentity => {
    const info = person(userId)
    return { name: info.name, color: info.color, initials: initials(info.name), former: info.former, ...(info.avatar ? { avatar: info.avatar } : {}) }
  }, [person])

  const pins = useMemo((): CommentPinView[] => [...snapshot.threads.values()].filter(thread => thread.resolvedAt === undefined).map(thread => {
    const author = person(thread.review?.requestedBy ?? thread.comments[0]?.authorId ?? '')
    return {
      threadId: thread.threadId, authorName: author.name, color: author.color,
      count: thread.comments.filter(comment => comment.deletedAt === undefined).length,
      active: thread.threadId === activeThreadId,
      ...(thread.anchor.kind === 'node' ? { nodeId: thread.anchor.nodeId } : { point: { x: thread.anchor.x, y: thread.anchor.y } }),
      ...(thread.review ? { review: thread.review.status } : {}),
    }
  }), [snapshot.threads, person, activeThreadId])

  // Attribution comes from the main slot's writer; local writes have no userId and get no label. A delegated agent
  // (agent writer with a userId and no session, C019) names the member it acts for, marked as via agent.
  const attribution = useMemo(() => {
    const labels = new Map<string, string>()
    if (!enabled) return labels
    for (const node of view.state.nodes.values()) {
      const slot = node.slots.find(candidate => candidate.slotKey === 'main') ?? node.slots[0]
      const writer = slot?.writer
      const delegated = writer?.actor === 'agent' && !writer.sessionId
      const userId = writer?.actor === 'user' || delegated ? writer?.userId : undefined
      if (!slot || !userId) continue
      const version = view.state.histories.get(slot.slotId)?.find(candidate => candidate.revision === slot.revision)
      const name = delegated ? m.byViaAgent(person(userId).name) : person(userId).name
      labels.set(node.nodeId, version ? m.lastChangedByAt(name, format.relativeTime(Math.min(version.createdAt, Date.now()), Date.now())) : m.lastChangedBy(name))
    }
    return labels
  }, [enabled, view.state.nodes, view.state.histories, person, m, format])

  const openCount = useMemo(() => [...snapshot.threads.values()].filter(thread => thread.resolvedAt === undefined).length, [snapshot.threads])
  const meView = useMemo(() => {
    if (!me) return undefined
    const info = person(me)
    return { name: info.name, color: info.color, initials: initials(info.name), ...(info.avatar ? { avatar: info.avatar } : {}) }
  }, [me, person])
  const canvas = useMemo((): CanvasCollaboration | undefined => enabled ? {
    joinOrder, presence: conn.collaboration.presence, identify, pins, attribution, showCursors, onToggleCursors, openCount, commentsOpen, onToggleComments,
    placing, onTogglePlacing, onPlace, onOpenThread, onPresence, editing, viewRequest,
    ...(meView ? { me: meView } : {}),
  } : undefined, [enabled, joinOrder, conn, identify, pins, attribution, showCursors, onToggleCursors, openCount, commentsOpen, onToggleComments, placing, onTogglePlacing, onPlace, onOpenThread, onPresence, editing, viewRequest, meView])

  const versionAuthor = useMemo(() => enabled ? (userId: string) => person(userId).name : undefined, [enabled, person])

  const nodes = view.state.nodes
  const onJump = useCallback((anchor: CommentAnchor) => {
    const moment = onOpenTimeline && timelineJump(anchor, nodes)
    if (moment) onOpenTimeline(moment.nodeId, moment.ms)
    else if (anchor.kind === 'node') onFocusNode(anchor.nodeId)
    else setViewRequest(previous => ({ spaceId, request: { x: anchor.x, y: anchor.y, seq: (previous?.request.seq ?? 0) + 1 } }))
  }, [onFocusNode, onOpenTimeline, nodes, spaceId])

  const selectedNodeId = selected.length === 1 ? selected[0]! : null
  const changeNodeLabel = useCallback((nodeId: string) => {
    const node = nodes.get(nodeId)
    return node ? nodeLabel(node) : undefined
  }, [nodes, nodeLabel])
  const ownerName = useCallback((userId: string | undefined) => userId ? person(userId).name : m.formerMember, [person, m.formerMember])
  const agentChanges = permissions?.revert ? <AgentChanges actions={conn.collaboration} ownerName={ownerName} nodeLabel={changeNodeLabel} onError={onError} /> : null
  const panel = enabled && commentsOpen ? <CommentsPanel key={spaceId} agentChanges={agentChanges} reviewRequest={reviewRequest} onAssignedToMe={onAssignedToMe} canComment={canComment} canRequestReview={canRequestReview} threads={snapshot.threads} loaded={snapshot.threadsLoaded} loadError={snapshot.threadsError}
    people={people} me={me} colors={colors} nodes={view.state.nodes} nodeLabel={nodeLabel} selectedNodeId={selectedNodeId}
    activeThreadId={activeThreadId} openRequest={openRequest} onActiveThread={setActiveThreadId} draftAnchor={draftAnchor} onDraftAnchor={setDraftAnchor}
    viewCenter={() => lastViewport.current ?? { x: 0, y: 0 }} actions={actions} onJump={onJump} onError={onError}
    onClose={onClosePanel} /> : null

  return { canvas, versionAuthor, panel }
}
