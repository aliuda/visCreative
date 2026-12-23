import { useCallback, useEffect, useRef, useState } from 'react'
import type { CanvasOp, NodeView } from '@vis/protocol'
import { describeError, useFormat, useLocale, useMessages } from '@vis/ui-kit'
import { useZoomTrackers } from './canvas-detail'
import { useNodeState } from './node-state'
import { Icon } from './Icon'
import { toolbarMessages } from './toolbar-messages'
import { nodeTitleNumber } from './node-title'

type NodeMetadata = { w: number; h: number; duration: number }
type MetadataListener = (metadata: NodeMetadata) => void
type PendingMetadata = {
  media: HTMLImageElement | HTMLMediaElement
  callbacks: Set<MetadataListener>
  subscribers: number
  finished: boolean
  event: string
  release: () => void
}

const METADATA_CACHE_LIMIT = 500
const metadataCache = new Map<string, NodeMetadata>()
const pendingMetadata = new Map<string, PendingMetadata>()

function metadataKey(kind: string, src: string | undefined) {
  if (!src || kind === 'text' || kind === 'frame' || kind === 'script' || kind === 'timeline' || kind === 'previz' || kind === 'scene') return null
  return `${kind}:${src}`
}

/** Reading also refreshes LRU order. */
export function readNodeTitleMetadata(kind: string, src: string | undefined) {
  const key = metadataKey(kind, src)
  if (!key) return undefined
  const cached = metadataCache.get(key)
  if (!cached) return undefined
  metadataCache.delete(key)
  metadataCache.set(key, cached)
  return cached
}

export function clearNodeTitleMetadataCache() {
  metadataCache.clear()
}

function cacheMetadata(key: string, metadata: NodeMetadata) {
  metadataCache.delete(key)
  metadataCache.set(key, metadata)
  while (metadataCache.size > METADATA_CACHE_LIMIT) {
    const oldest = metadataCache.keys().next().value
    if (oldest === undefined) break
    metadataCache.delete(oldest)
  }
}

function finishPending(key: string, pending: PendingMetadata, metadata: NodeMetadata | null) {
  if (pending.finished) return
  pending.finished = true
  pendingMetadata.delete(key)
  pending.release()
  if (metadata) {
    cacheMetadata(key, metadata)
    for (const callback of [...pending.callbacks]) callback(metadata)
  }
  pending.callbacks.clear()
}

/** Deduplicate in-flight media probes and cancel the element when its last subscriber leaves. */
export function requestNodeTitleMetadata(kind: string, src: string | undefined, callback: MetadataListener) {
  const cached = readNodeTitleMetadata(kind, src)
  if (cached) {
    callback(cached)
    return () => {}
  }
  const key = metadataKey(kind, src)
  if (!key || !src) return () => {}

  let activePending: PendingMetadata
  let isNew = false
  const existing = pendingMetadata.get(key)
  if (existing) {
    activePending = existing
  } else {
    isNew = true
    const media = (kind === 'image' ? new Image() : document.createElement(kind)) as HTMLImageElement | HTMLMediaElement
    const event = kind === 'image' ? 'load' : 'loadedmetadata'
    const pending: PendingMetadata = {
      media, event, callbacks: new Set(), subscribers: 0, finished: false, release: () => {},
    }
    const loaded = () => {
      if (pending.finished) return
      const value = kind === 'image'
        ? { w: (media as HTMLImageElement).naturalWidth, h: (media as HTMLImageElement).naturalHeight, duration: 0 }
        : {
            w: kind === 'video' ? (media as HTMLVideoElement).videoWidth : 0,
            h: kind === 'video' ? (media as HTMLVideoElement).videoHeight : 0,
            duration: Number.isFinite((media as HTMLMediaElement).duration) ? (media as HTMLMediaElement).duration : 0,
          }
      finishPending(key, pending, value)
    }
    const failed = () => finishPending(key, pending, null)
    // A detached media element keeps its decoder until its source is cleared, about 3 MiB per video
    // (RFC 0024e memory notes), so release it as soon as metadata has been copied or no subscriber remains.
    pending.release = () => {
      media.removeEventListener(event, loaded)
      media.removeEventListener('error', failed)
      media.removeAttribute('src')
      if (kind !== 'image') (media as HTMLMediaElement).load()
    }
    media.addEventListener(event, loaded)
    media.addEventListener('error', failed)
    if (kind !== 'image') (media as HTMLMediaElement).preload = 'metadata'
    pendingMetadata.set(key, pending)
    activePending = pending
  }

  activePending.subscribers++
  activePending.callbacks.add(callback)
  if (isNew) activePending.media.src = src
  let active = true
  return () => {
    if (!active) return
    active = false
    if (activePending.finished) return
    activePending.callbacks.delete(callback)
    activePending.subscribers--
    if (activePending.subscribers === 0) finishPending(key, activePending, null)
  }
}

export function NodeTitle({ view, nodes = [], ordinal, src, onApply }: {
  view: NodeView
  nodes?: NodeView[]
  ordinal?: number
  src?: string | undefined
  onApply?: ((ops: CanvasOp[], description?: string) => Promise<void>) | undefined
}) {
  const m = useMessages(toolbarMessages)
  const format = useFormat()
  const { locale } = useLocale()
  // A rename in progress outlives the card leaving the viewport and is back, unfocused, when the card is.
  const [draft, setDraft, restored] = useNodeState<string | null>('title', null)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const editing = useRef(draft !== null)
  const [error, setError] = useState<unknown>(null)
  const [resolved, setResolved] = useState<{ key: string; metadata: NodeMetadata } | null>(null)
  const title = view.title ?? m.fallback(m[view.kind], format.number(ordinal ?? nodeTitleNumber(view, nodes)))
  const key = metadataKey(view.kind, src)
  const cached = key ? readNodeTitleMetadata(view.kind, src) : undefined
  const metadata = cached ?? (key && resolved?.key === key ? resolved.metadata : null)
  useEffect(() => {
    if (!key || readNodeTitleMetadata(view.kind, src)) return
    let active = true
    const stop = requestNodeTitleMetadata(view.kind, src, value => {
      if (active) setResolved({ key, metadata: value })
    })
    return () => { active = false; stop() }
  }, [key])
  const { metadata: gate } = useZoomTrackers()
  const trackMetadata = useCallback((element: HTMLSpanElement | null) => gate(element, view.w), [gate, view.w])
  const save = async () => {
    if (draft === null || saving.current || !editing.current || !onApply) return
    const value = draft.trim() || null
    if (value === (view.title ?? null)) { editing.current = false; setDraft(null); return }
    saving.current = true
    setBusy(true)
    try { await onApply([{ op: 'node.setMeta', nodeId: view.nodeId, title: value }], m.renameDescription); editing.current = false; setDraft(null); setError(null) }
    catch (cause) { setError(cause) }
    finally { saving.current = false; setBusy(false) }
  }
  return <>
    <span className="vis-node-title vis-node-kind" onKeyDown={event => event.stopPropagation()}>
      <Icon kind={view.kind} size={14} />
      {draft !== null ? <input autoFocus={!restored} className="nodrag nopan" onPointerDown={event => event.stopPropagation()} aria-label={m.rename} maxLength={60} value={draft} disabled={busy}
        onChange={event => setDraft(event.target.value)} onBlur={() => void save()}
        onKeyDown={event => { if (event.key === 'Escape') { event.preventDefault(); editing.current = false; setDraft(null); setError(null) } if (event.key === 'Enter') { event.preventDefault(); void save() } }} />
        : <span title={title} onDoubleClick={event => { if (!onApply) return; event.stopPropagation(); editing.current = true; setDraft(view.title ?? '') }}>{title}</span>}
      {error ? <span role="alert">{describeError(error, locale)}</span> : null}
    </span>
    {metadata ? <span ref={trackMetadata} className="vis-node-metadata">{view.kind === 'audio' ? m.duration(format.number(Math.round(metadata.duration * 10) / 10)) : m.dimensions(format.number(metadata.w), format.number(metadata.h))}</span> : null}
  </>
}
