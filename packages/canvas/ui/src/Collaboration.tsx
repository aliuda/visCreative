import { useMessages, useFormat } from '@vis/ui-kit'
import { Panel, useOnSelectionChange, useOnViewportChange, useReactFlow, useStore, useStoreApi, ViewportPortal, type Viewport } from '@xyflow/react'
import type { PresenceState } from '@vis/protocol'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { collaborationMessages } from './collaboration-messages'
import { isCanvasEscape } from './shortcuts'
import './collaboration.css'

// RFC 0053 canvas layer. Rendered only when the host announced collaboration, so a local canvas mounts none of it.
// It reads node geometry from React Flow's store, which keeps pins and outlines on a node while it moves.

export type CollaboratorIdentity = {
  name: string
  /** A CSS color the host or the client palette chose; already checked by the host app. */
  color: string
  initials: string
  avatar?: string | undefined
  former?: boolean | undefined
}

export type CollaboratorView = CollaboratorIdentity & { userId: string; state: PresenceState }

/**
 * Other people's presence. The layer subscribes itself, so cursor updates (up to ten a second per person)
 * re-render only this overlay and never the app or the canvas around it.
 */
export type PresenceSource = {
  subscribe(listener: () => void): () => void
  getStates(): ReadonlyMap<string, PresenceState>
}

export type CommentPinView = {
  threadId: string
  /** Node anchor; the pin follows the node and disappears while the node is deleted. */
  nodeId?: string
  /** Canvas point anchor. */
  point?: { x: number; y: number }
  authorName: string
  color: string
  count: number
  review?: 'open' | 'complete' | 'withdrawn'
  active?: boolean
}

export type CommentPlacement = { kind: 'node'; nodeId: string } | { kind: 'canvas'; x: number; y: number }

export type CanvasCollaboration = {
  me?: { name: string; color: string; initials: string; avatar?: string }
  /** People present, in the order they joined; it changes only when someone joins or leaves. */
  joinOrder: readonly string[]
  presence: PresenceSource
  /** Must be stable while names and colors stay the same, or the layer recomputes on every render. */
  identify(userId: string): CollaboratorIdentity
  pins: readonly CommentPinView[]
  /** nodeId -> "Last changed by …" for nodes whose current content a host user wrote; local nodes have none. */
  attribution?: ReadonlyMap<string, string> | undefined
  showCursors: boolean
  onToggleCursors(): void
  openCount: number
  commentsOpen: boolean
  onToggleComments(): void
  placing: boolean
  onTogglePlacing(placing: boolean): void
  onPlace(placement: CommentPlacement): void
  onOpenThread(threadId: string): void
  /** Our own presence; the host app throttles it. */
  onPresence(patch: PresenceState): void
  /** A full-screen editor the host app opened; otherwise the canvas reports the node whose editor has focus. */
  editing?: { nodeId: string; slotId?: string } | null | undefined
  /** Pan to a canvas point, e.g. a comment on an open spot. */
  viewRequest?: { x: number; y: number; zoom?: number; seq: number } | undefined
}

type Box = { x: number; y: number; w: number; h: number }
const nodesSelector = (state: { nodes: unknown[] }) => state.nodes
const zoomSelector = (state: { transform: [number, number, number] }) => state.transform[2]
const domSelector = (state: { domNode: HTMLDivElement | null }) => state.domNode
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

// React Flow updates nodeLookup in place, so subscribe to the nodes array (a new array on every move or resize) and
// read the lookup through the store when it changes.
function useNodeBoxes(): (nodeId: string) => Box | undefined {
  const nodes = useStore(nodesSelector)
  const store = useStoreApi()
  return useCallback((nodeId: string) => {
    const node = store.getState().nodeLookup.get(nodeId)
    if (!node) return undefined
    return { x: node.internals.positionAbsolute.x, y: node.internals.positionAbsolute.y, w: node.measured?.width ?? node.width ?? 0, h: node.measured?.height ?? node.height ?? 0 }
  }, [store, nodes]) // nodes is the change signal for the lookup
}

function editableTarget(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof HTMLElement)) return null
  return target.matches('textarea, input, select, [contenteditable=""], [contenteditable="true"]') ? target : null
}

// A node's own editors live in the node; its prompt panel lives in the node toolbar, which carries the same data-id.
function editedNodeId(target: EventTarget | null): string | null {
  return editableTarget(target)?.closest('.react-flow__node, .react-flow__node-toolbar')?.getAttribute('data-id') ?? null
}

export const CollaborationLayer = memo(function CollaborationLayer(props: CanvasCollaboration) {
  const m = useMessages(collaborationMessages)
  const format = useFormat()
  const flow = useReactFlow()
  const dom = useStore(domSelector)
  const zoom = useStore(zoomSelector)
  const boxOf = useNodeBoxes()
  const { onPresence, onPlace, onTogglePlacing } = props
  const presenceRef = useRef(onPresence)
  presenceRef.current = onPresence
  const [hovered, setHovered] = useState<string | null>(null)
  const [focusEditing, setFocusEditing] = useState<{ nodeId: string } | null>(null)
  const states = useSyncExternalStore(props.presence.subscribe, props.presence.getStates)
  const { identify, joinOrder } = props
  const collaborators = useMemo((): CollaboratorView[] => joinOrder.flatMap(userId => {
    const state = states.get(userId)
    return state ? [{ ...identify(userId), userId, state }] : []
  }), [joinOrder, states, identify])

  // Outbound presence: cursor in canvas coordinates, null when the pointer leaves the canvas.
  useEffect(() => {
    if (!dom) return
    const move = (event: PointerEvent) => {
      const at = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      presenceRef.current({ cursor: { x: Math.round(at.x), y: Math.round(at.y) } })
      const node = event.target instanceof Element ? event.target.closest('.react-flow__node') : null
      setHovered(node?.getAttribute('data-id') ?? null)
    }
    const leave = () => {
      presenceRef.current({ cursor: null })
      setHovered(null)
    }
    const focusIn = (event: FocusEvent) => {
      const node = editedNodeId(event.target)
      setFocusEditing(current => node ? (current?.nodeId === node ? current : { nodeId: node }) : null)
    }
    const focusOut = (event: FocusEvent) => {
      const next = editedNodeId(event.relatedTarget)
      setFocusEditing(current => next ? (current?.nodeId === next ? current : { nodeId: next }) : null)
    }
    // An editor removed while focused (Escape discards a text draft) fires no focusout in Chromium; recheck after
    // keys and clicks anywhere (the key lands on the body once the editor is gone) so the mark does not outlive it.
    const recheck = () => {
      const node = editedNodeId(document.activeElement)
      setFocusEditing(current => node ? (current?.nodeId === node ? current : { nodeId: node }) : null)
    }
    // Capture: node drag handlers may stop pointer events before they bubble to the canvas.
    dom.addEventListener('pointermove', move, true)
    dom.addEventListener('pointerleave', leave)
    dom.addEventListener('focusin', focusIn)
    dom.addEventListener('focusout', focusOut)
    document.addEventListener('keyup', recheck, true)
    document.addEventListener('pointerup', recheck, true)
    return () => {
      dom.removeEventListener('pointermove', move, true)
      dom.removeEventListener('pointerleave', leave)
      dom.removeEventListener('focusin', focusIn)
      dom.removeEventListener('focusout', focusOut)
      document.removeEventListener('keyup', recheck, true)
      document.removeEventListener('pointerup', recheck, true)
    }
  }, [dom, flow])

  const editing = props.editing ?? focusEditing
  const editingKey = JSON.stringify(editing ?? null)
  useEffect(() => { presenceRef.current({ editing: editing ?? null }) }, [editingKey])

  // Viewport as the canvas point at the center of our view plus zoom, so a jump works on any screen size.
  const shareViewport = useCallback((viewport: Viewport) => {
    const width = dom?.clientWidth ?? 0
    const height = dom?.clientHeight ?? 0
    presenceRef.current({ viewport: { x: Math.round((width / 2 - viewport.x) / viewport.zoom), y: Math.round((height / 2 - viewport.y) / viewport.zoom), zoom: viewport.zoom } })
  }, [dom])
  useOnViewportChange({ onEnd: shareViewport })
  useEffect(() => { if (dom) shareViewport(flow.getViewport()) }, [dom, flow, shareViewport])
  useOnSelectionChange({ onChange: useCallback(({ nodes }: { nodes: { id: string }[] }) => presenceRef.current({ selection: nodes.map(node => node.id) }), []) })
  useEffect(() => () => presenceRef.current({ cursor: null, editing: null }), [])

  const jump = useCallback((viewport: { x: number; y: number; zoom?: number }) => {
    void flow.setCenter(viewport.x, viewport.y, { zoom: viewport.zoom ?? flow.getZoom(), duration: reducedMotion() ? 0 : 400 })
  }, [flow])
  const viewSeq = props.viewRequest?.seq
  useEffect(() => { if (props.viewRequest) jump(props.viewRequest) }, [viewSeq])

  useEffect(() => {
    if (!props.placing) return
    const key = (event: KeyboardEvent) => { if (isCanvasEscape(event)) { event.stopPropagation(); onTogglePlacing(false) } }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [props.placing, onTogglePlacing])

  const place = (event: ReactMouseEvent<HTMLDivElement>) => {
    const node = document.elementsFromPoint(event.clientX, event.clientY).map(element => element.closest('.react-flow__node')).find(Boolean)
    const nodeId = node?.getAttribute('data-id')
    if (nodeId) onPlace({ kind: 'node', nodeId })
    else {
      const at = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      onPlace({ kind: 'canvas', x: Math.round(at.x), y: Math.round(at.y) })
    }
  }

  const inverse = 1 / Math.max(zoom, 0.05)
  const scaled: CSSProperties = { transform: `scale(${inverse})` }
  // nodeId -> people who selected it or are editing it, in join order.
  const marks = useMemo(() => {
    const byNode = new Map<string, { person: CollaboratorView; editing: boolean }[]>()
    for (const person of collaborators) {
      const editingNode = person.state.editing?.nodeId
      for (const nodeId of new Set([...(person.state.selection ?? []), ...(editingNode ? [editingNode] : [])])) {
        const list = byNode.get(nodeId) ?? []
        list.push({ person, editing: nodeId === editingNode })
        byNode.set(nodeId, list)
      }
    }
    return byNode
  }, [collaborators])
  // Pins on the same node line up along its top edge instead of stacking.
  const pinOffsets = useMemo(() => {
    const seen = new Map<string, number>()
    return props.pins.map(pin => {
      const key = pin.nodeId ?? `${pin.point?.x},${pin.point?.y}`
      const index = seen.get(key) ?? 0
      seen.set(key, index + 1)
      return index
    })
  }, [props.pins])

  return (
    <>
      <Panel position="top-right" className="vis-collab-strip" aria-label={m.strip} role="toolbar" data-canvas-obstacle="top">
        {props.me ? <span className="vis-collab-avatar is-me" style={{ '--vis-person': props.me.color } as CSSProperties} title={m.you(props.me.name)} aria-label={m.you(props.me.name)} role="img">
          {props.me.avatar ? <img src={props.me.avatar} alt="" referrerPolicy="no-referrer" /> : props.me.initials}
        </span> : null}
        {collaborators.map(person => {
          const viewport = person.state.viewport
          const label = viewport ? m.jumpTo(person.name) : m.noViewport(person.name)
          return <button key={person.userId} className="vis-collab-avatar" style={{ '--vis-person': person.color } as CSSProperties} aria-label={label} title={person.state.editing ? `${label} · ${m.editing(person.name)}` : label} disabled={!viewport} onClick={() => viewport && jump(viewport)}>
            {person.avatar ? <img src={person.avatar} alt="" referrerPolicy="no-referrer" /> : person.initials}
          </button>
        })}
        <span className="vis-toolbar-divider" />
        <button className="vis-collab-tool" aria-label={m.showCursors} title={m.showCursors} aria-pressed={props.showCursors} onClick={props.onToggleCursors}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M5 3l14 7-6 2-2 6L5 3Z" /></svg>
        </button>
        <button className="vis-collab-tool" aria-label={m.addComment} title={m.addComment} aria-pressed={props.placing} onClick={() => onTogglePlacing(!props.placing)}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M10 21s-6-5.2-6-10.5a6 6 0 0 1 12 0c0 1-.2 2-.6 3" /><circle cx="10" cy="10.5" r="2" /><path d="M18.5 15.5v6M15.5 18.5h6" /></svg>
        </button>
        <button className="vis-collab-tool vis-collab-comments" aria-label={m.commentsCount(format.number(props.openCount))} title={m.comments} aria-expanded={props.commentsOpen} onClick={props.onToggleComments}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true"><path d="M4 5h16v11H9l-5 4V5Z" /></svg>
          {props.openCount ? <span className="vis-collab-count" aria-hidden="true">{format.number(props.openCount)}</span> : null}
        </button>
      </Panel>
      {props.placing ? <>
        <div className="vis-collab-placing" onClick={place} onContextMenu={event => { event.preventDefault(); onTogglePlacing(false) }} />
        <Panel position="top-center" className="vis-reference-hint" role="status">{m.placeHint}</Panel>
      </> : null}
      <ViewportPortal>
        <div className="vis-collab-layer" style={{ '--vis-collab-inverse': inverse } as CSSProperties}>
          {[...marks].flatMap(([nodeId, entries]) => {
            const box = boxOf(nodeId)
            if (!box) return []
            // Several people on one node get nested rings and one row of name tags instead of identical overlapping outlines.
            return [
              ...entries.map(({ person, editing: isEditing }, ring) => <div key={`${person.userId}:${nodeId}`} className={`vis-collab-outline${isEditing ? ' is-editing' : ''}`}
                style={{ '--vis-person': person.color, '--vis-collab-ring': ring, left: box.x, top: box.y, width: box.w, height: box.h } as CSSProperties} />),
              <div key={`tags:${nodeId}`} className="vis-collab-tags" style={{ '--vis-collab-ring': entries.length - 1, left: box.x, top: box.y } as CSSProperties}>
                <div style={scaled}>{entries.map(({ person, editing: isEditing }) => <span key={person.userId} className="vis-collab-tag" style={{ '--vis-person': person.color } as CSSProperties}>{isEditing ? m.editing(person.name) : m.selecting(person.name)}</span>)}</div>
              </div>,
            ]
          })}
          {props.pins.map((pin, index) => {
            const box = pin.nodeId ? boxOf(pin.nodeId) : undefined
            const at = box ? { x: box.x + box.w, y: box.y } : pin.point
            if (!at) return null
            const label = pin.review ? m.reviewPin(pin.authorName, m.reviewStatus(pin.review)) : m.pin(pin.authorName, format.number(pin.count))
            return <button key={pin.threadId} className={`vis-collab-pin${pin.active ? ' is-active' : ''}${pin.review ? ` is-review is-${pin.review}` : ''}`} aria-label={label} title={label}
              style={{ '--vis-person': pin.color, left: at.x, top: at.y, transform: `translate(${pinOffsets[index]! * 30 * inverse}px, -100%) scale(${inverse})` } as CSSProperties}
              onClick={event => { event.stopPropagation(); props.onOpenThread(pin.threadId) }} onPointerDown={event => event.stopPropagation()}>
              {/* An open review shows an eye (waiting to be looked at), not a question mark that reads as help. */}
              <span aria-hidden="true">{pin.review === 'open' ? <ReviewEye /> : pin.review ? (pin.review === 'complete' ? '✓' : '–') : format.number(pin.count)}</span>
            </button>
          })}
          {hovered && props.attribution?.get(hovered) ? (() => {
            const box = boxOf(hovered)
            return box ? <div className="vis-collab-attribution" style={{ left: box.x, top: box.y + box.h }}><span style={scaled}>{props.attribution!.get(hovered)}</span></div> : null
          })() : null}
          {props.showCursors ? collaborators.map(person => person.state.cursor ? (
            <div key={person.userId} className="vis-collab-cursor" style={{ '--vis-person': person.color, left: person.state.cursor.x, top: person.state.cursor.y } as CSSProperties}>
              <div style={scaled} className="vis-collab-cursor-body">
                <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M1 1l13 6-5.5 1.5L7 14 1 1Z" fill="var(--vis-person)" stroke="var(--vis-person-ink)" strokeWidth="1" /></svg>
                <span className="vis-collab-tag">{person.name}</span>
              </div>
            </div>
          ) : null) : null}
        </div>
      </ViewportPortal>
    </>
  )
})

function ReviewEye() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" /><circle cx="12" cy="12" r="2.6" /></svg>
}
