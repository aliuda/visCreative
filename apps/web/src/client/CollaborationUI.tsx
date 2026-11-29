import type { CanvasCollaboration, CollaboratorIdentity, CommentPinView } from '@vis/canvas-ui'
import type { CommentAnchor, NodeView, PresenceState } from '@vis/protocol'
import { useFormat, useMessages } from '@vis/ui-kit'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { collabMessages } from './collab-messages'
import { useJoinOrder, useThreadState } from './collab-store'
import { assignColors, initials, personInfo } from './collaboration'
import { CommentsPanel } from './CommentsPanel'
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

export function useCollaborationUI({ conn, view, selected, editing, nodeLabel, onFocusNode, onError }: {
  conn: SpaceConnection
  view: SpaceView
  selected: readonly string[]
  /** A full-screen editor's node, which the canvas cannot see; null when none is open. */
  editing: { nodeId: string; slotId?: string } | null
  nodeLabel(node: NodeView): string
  onFocusNode(nodeId: string): void
  onError(text: string): void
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
  // Tagged with the space it was made in, so a jump requested just before a project switch never lands in the next one.
  const [taggedViewRequest, setViewRequest] = useState<TaggedViewRequest>()
  const lastViewport = useRef<{ x: number; y: number } | null>(null)
  const spaceId = view.space?.spaceId
  const viewRequest = viewRequestFor(taggedViewRequest, spaceId)
  useEffect(() => {
    setPlacing(false); setActiveThreadId(null); setDraftAnchor(null); setViewRequest(undefined); setOpenRequest(undefined); setCommentsOpen(false)
    lastViewport.current = null
  }, [spaceId, enabled])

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
  const onOpenThread = useCallback((threadId: string) => {
    setActiveThreadId(threadId)
    setOpenRequest(previous => ({ threadId, seq: (previous?.seq ?? 0) + 1 }))
    setCommentsOpen(true)
  }, [])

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

  // Attribution comes from the main slot's writer; local writes have no userId and get no label.
  const attribution = useMemo(() => {
    const labels = new Map<string, string>()
    if (!enabled) return labels
    for (const node of view.state.nodes.values()) {
      const slot = node.slots.find(candidate => candidate.slotKey === 'main') ?? node.slots[0]
      const userId = slot?.writer?.actor === 'user' ? slot.writer.userId : undefined
      if (!slot || !userId) continue
      const version = view.state.histories.get(slot.slotId)?.find(candidate => candidate.revision === slot.revision)
      const name = person(userId).name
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
    placing, onTogglePlacing: setPlacing, onPlace, onOpenThread, onPresence, editing, viewRequest,
    ...(meView ? { me: meView } : {}),
  } : undefined, [enabled, joinOrder, conn, identify, pins, attribution, showCursors, onToggleCursors, openCount, commentsOpen, onToggleComments, placing, onPlace, onOpenThread, onPresence, editing, viewRequest, meView])

  const versionAuthor = useMemo(() => enabled ? (userId: string) => person(userId).name : undefined, [enabled, person])

  const onJump = useCallback((anchor: CommentAnchor) => {
    if (anchor.kind === 'node') onFocusNode(anchor.nodeId)
    else setViewRequest(previous => ({ spaceId, request: { x: anchor.x, y: anchor.y, seq: (previous?.request.seq ?? 0) + 1 } }))
  }, [onFocusNode, spaceId])

  const selectedNodeId = selected.length === 1 ? selected[0]! : null
  const panel = enabled && commentsOpen ? <CommentsPanel key={spaceId} threads={snapshot.threads} loaded={snapshot.threadsLoaded} loadError={snapshot.threadsError}
    people={people} me={me} colors={colors} nodes={view.state.nodes} nodeLabel={nodeLabel} selectedNodeId={selectedNodeId}
    activeThreadId={activeThreadId} openRequest={openRequest} onActiveThread={setActiveThreadId} draftAnchor={draftAnchor} onDraftAnchor={setDraftAnchor}
    viewCenter={() => lastViewport.current ?? { x: 0, y: 0 }} actions={conn.collaboration} onJump={onJump} onError={onError}
    onClose={onClosePanel} /> : null

  return { canvas, versionAuthor, panel }
}
