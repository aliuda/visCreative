import { extensionPosition, type CanvasActions } from '@vis/canvas-ui'
import type { CanvasOp, LibraryAsset, MediaPreview, MethodResult, NodeView } from '@vis/protocol'
import type { LibraryAudioItem, LibraryAudioSource, TimelineEditorHost, TimelineExportRequest, TimelineReviewRequest, TimelineSnapshotsHost } from '@vis/timeline-ui'
import { messagesFor, type Locale } from '@vis/ui-kit'
import { useMemo, useRef } from 'react'
import type { SpaceConnection } from './space'
import { mainWriterName } from './writers'
import type { Notice } from './actions'
import { historyNotice } from './canvas-history'
import { actionMessages } from './messages'
import { RpcError } from './rpc'
import { timelineReviewHost } from './timeline-review'
import { timelineInterchangeHost } from './timeline-interchange'
import { timelineShotsHost } from './timeline-shots'
import { timelineRelinkHost } from './timeline-relink'
import { timelineCommentsHost } from './timeline-comments'

type AssetInfo = Awaited<ReturnType<TimelineEditorHost['assetInfo']>>
const metadata = new WeakMap<SpaceConnection, Map<string, Promise<AssetInfo>>>()
// One seam per project, timeline slot and locale, so the editor keeps the same object while canvas events rebuild the host
const snapshotSeams = new WeakMap<SpaceConnection, Map<string, TimelineSnapshotsHost>>()

/** RFC 0024 named snapshots (#45) of one timeline slot, kept current by timeline.snapshotChanged events */
export function timelineSnapshotsHost(conn: SpaceConnection, spaceId: string, slotId: string, assertProject: () => void, key: string): TimelineSnapshotsHost {
  const seams = snapshotSeams.get(conn) ?? new Map<string, TimelineSnapshotsHost>()
  snapshotSeams.set(conn, seams)
  const cacheKey = `${spaceId}:${slotId}:${key}`
  const cached = seams.get(cacheKey)
  if (cached) return cached
  // Async, so a project switch rejects like any RPC failure instead of throwing into the caller's effect
  const call = async <T>(method: string, params: Record<string, unknown>) => { assertProject(); return conn.rpc.call<T>(method, params) }
  const seam: TimelineSnapshotsHost = {
    list: () => call<MethodResult<'timeline.snapshotList'>>('timeline.snapshotList', { slotId }),
    get: snapshotId => call<MethodResult<'timeline.snapshotGet'>>('timeline.snapshotGet', { snapshotId }),
    create: ({ name, note, doc }) => call<MethodResult<'timeline.snapshotCreate'>>('timeline.snapshotCreate', { requestId: `web-${crypto.randomUUID()}`, slotId, name, ...(note ? { note } : {}), doc }),
    rename: (snapshotId, { name, note }) => call<MethodResult<'timeline.snapshotRename'>>('timeline.snapshotRename', { snapshotId, name, ...(note !== undefined ? { note } : {}) }),
    delete: async snapshotId => { await call<MethodResult<'timeline.snapshotDelete'>>('timeline.snapshotDelete', { snapshotId }) },
    subscribe(listener) {
      return conn.onEvent?.(event => {
        if (event.type !== 'timeline.snapshotChanged' || conn.getView().space?.spaceId !== spaceId) return
        if ((event.payload as { slotId?: string } | undefined)?.slotId === slotId) listener()
      }) ?? (() => {})
    },
  }
  seams.set(cacheKey, seam)
  return seam
}

/** Retain the host's node selection when a canvas event only changes an unrelated node. */
export function useTimelineEditorNodes(node: NodeView | undefined, nodes: readonly NodeView[]): readonly NodeView[] {
  const previous = useRef<readonly NodeView[]>([])
  const sources = useRef({ nodeId: node?.nodeId, ids: new Set<string>() })
  return useMemo(() => {
    if (sources.current.nodeId !== node?.nodeId) sources.current = { nodeId: node?.nodeId, ids: new Set() }
    const content = node?.slots.find(slot => slot.slotKey === 'main')?.content
    // A retained local draft or its undo history can still reference sources removed by a remote edit.
    if (content?.type === 'timeline') for (const track of content.doc.tracks) for (const clip of track.clips) sources.current.ids.add(clip.source.nodeId)
    const selected = node ? nodes.filter(candidate => candidate.nodeId === node.nodeId || sources.current.ids.has(candidate.nodeId) ||
      ['video', 'audio', 'image'].includes(candidate.kind) || candidate.exportOf?.timelineNodeId === node.nodeId) : []
    if (selected.length === previous.current.length && selected.every((candidate, index) => candidate === previous.current[index])) return previous.current
    previous.current = selected
    return selected
  }, [node, nodes])
}

/** The params of a timeline.export request: only non-default options, so a default export stays exactly `{}`. */
export function timelineExportRequest(options: TimelineExportRequest | undefined): TimelineExportRequest {
  return {
    // Issue #35: an In/Out export adds range; it composes with audioOnly and quality
    ...(options?.range ? { range: { startMs: options.range.startMs, endMs: options.range.endMs } } : {}),
    ...(options?.audioOnly ? { audioOnly: true } : {}),
    // Quality only changes video encoding; an audio-only export leaves it out.
    ...(!options?.audioOnly && options?.quality && options.quality !== 'standard' ? { quality: options.quality } : {}),
  }
}

/** scrubUrl (edit-perf Phase 2) exists only locally: a hosted project has no scrub route, no classification and no RPC */
type TimelineMedia = Pick<TimelineEditorHost, 'assetUrl' | 'filmstripUrl' | 'fontUrl'> & { hosted: boolean; scrubUrl?: (assetVersionId: string, file: string) => string }

/**
 * Where the timeline editor reads media. A hosted project's connection carries its own keyed URLs (W4 R11 media, R12
 * filmstrips); a local one uses studiod's routes with the session token. Peaks come over the socket either way.
 */
export function timelineMedia(conn: SpaceConnection, spaceId: string): TimelineMedia {
  if (conn.mediaUrl) {
    const media = conn.mediaUrl
    return {
      hosted: true,
      assetUrl: id => media(id),
      filmstripUrl: id => conn.previewUrl?.(id, 'filmstrip') ?? '',
      // Built-in fonts are served by the local host only; a hosted preview falls back to the default face.
      fontUrl: font => 'builtin' in font ? '' : media(font.assetVersionId),
    }
  }
  const prefix = (assetVersionId: string) => `${encodeURIComponent(spaceId)}/${encodeURIComponent(assetVersionId)}`
  const token = encodeURIComponent(conn.token)
  return {
    hosted: false,
    assetUrl: id => `/assets/${prefix(id)}?t=${token}`,
    filmstripUrl: id => `/previews/${prefix(id)}/filmstrip?t=${token}`,
    scrubUrl: (id, file) => `/scrub/${prefix(id)}/${encodeURIComponent(file)}?t=${token}`,
    fontUrl: font => 'builtin' in font ? `/fonts/${encodeURIComponent(font.builtin)}?t=${token}` : `/assets/${prefix(font.assetVersionId)}?t=${token}`,
  }
}

/** Issue #29: the library request the media bin makes; the newest version of each live audio asset, used or not */
export const LIBRARY_AUDIO_QUERY = { kind: 'audio', archived: false, usage: 'all', limit: 200 } as const

export function libraryAudioItem(asset: LibraryAsset, fallbackTitle: string): LibraryAudioItem {
  return {
    assetId: asset.assetId,
    assetVersionId: asset.latest.assetVersionId,
    title: asset.displayName ?? asset.latest.displayName ?? fallbackTitle,
    tags: asset.tags,
    ...(asset.latest.durationMs !== undefined ? { durationMs: asset.latest.durationMs } : {}),
    onCanvas: asset.usage.count > 0,
    // The usage list is capped; only a complete one can tell that every using node is gone
    ...(asset.usage.nodeIds.length === asset.usage.count ? { usageNodeIds: asset.usage.nodeIds } : {}),
  }
}

/**
 * A live audio node whose main slot holds exactly this version, newest first, so adding the same library asset twice
 * reuses one node instead of piling copies on the canvas.
 */
export function findAudioNode(nodes: Iterable<NodeView>, assetVersionId: string): NodeView | undefined {
  return [...nodes].filter(node => node.kind === 'audio' && node.slots.some(slot => slot.slotKey === 'main' && slot.content.type === 'asset' && slot.content.assetVersionId === assetVersionId))
    .sort((a, b) => b.z - a.z || (a.nodeId < b.nodeId ? 1 : -1))[0]
}

/**
 * A library node exactly as node.create made it, taken from that call's response rather than from a later read, so an
 * edit made before the editor first sees the node still counts as an edit. A new node starts at layout revision 1.
 */
export type CreatedAudioNode = { nodeId: string; title: string; placement?: { x: number; y: number; w: number; h: number }; slotRevisions: Record<string, number> }

type AudioFlight = { node: Promise<{ nodeId: string; created?: CreatedAudioNode }>; holders: number; used: boolean; cleanup?: Promise<void> }
/** Issue #29: library node creations in progress, per connection and keyed by project and version, across host rebuilds */
const audioFlights = new WeakMap<SpaceConnection, Map<string, AudioFlight>>()
/** Nodes this connection discarded; the canvas view may still list one until its delete event arrives */
const discardedNodes = new WeakMap<SpaceConnection, Set<string>>()

/**
 * Resolve the canvas node a library add pins its clip to. While one creation for a version is in flight, every other
 * call for it (a drop and a click, or a host rebuilt by a canvas event) joins it instead of creating a second node.
 * Each resolved call must release once, saying whether it placed a clip. When the last holder releases a node this
 * flight created and none placed a clip, discard may remove it again. The flight stays registered until that cleanup
 * settles, so a retry waits for it and then reuses the kept node or creates a fresh one, never a node being deleted.
 */
export async function ensureLibraryAudioNode(conn: SpaceConnection, spaceId: string, item: Pick<LibraryAudioItem, 'assetVersionId'>, ops: {
  create(): Promise<CreatedAudioNode>
  /** Resolves true when it deleted the node */
  discard(created: CreatedAudioNode): Promise<boolean>
}): Promise<LibraryAudioSource> {
  const flights = audioFlights.get(conn) ?? new Map<string, AudioFlight>()
  audioFlights.set(conn, flights)
  const discarded = discardedNodes.get(conn) ?? new Set<string>()
  discardedNodes.set(conn, discarded)
  const key = `${spaceId}:${item.assetVersionId}`
  let flight = flights.get(key)
  while (flight?.cleanup) {
    await flight.cleanup
    flight = flights.get(key)
  }
  if (!flight) {
    const live = [...conn.getView().state.nodes.values()].filter(candidate => !discarded.has(candidate.nodeId))
    const existing = findAudioNode(live, item.assetVersionId)
    if (existing) return { nodeId: existing.nodeId, assetVersionId: item.assetVersionId }
    const started: AudioFlight = { holders: 0, used: false, node: ops.create().then(created => ({ nodeId: created.nodeId, created })) }
    // A failed creation is forgotten at once, so the next add tries again
    started.node.catch(() => { if (flights.get(key) === started) flights.delete(key) })
    flights.set(key, started)
    flight = started
  }
  const current = flight
  current.holders++
  let node: { nodeId: string; created?: CreatedAudioNode }
  try { node = await current.node } catch (error) { current.holders--; throw error }
  let released = false
  return {
    nodeId: node.nodeId, assetVersionId: item.assetVersionId,
    release(placed) {
      if (released) return
      released = true
      current.used ||= placed
      if (--current.holders > 0) return
      const forget = () => { if (flights.get(key) === current) flights.delete(key) }
      if (current.used || !node.created) { forget(); return }
      const created = node.created
      current.cleanup = ops.discard(created).then(deleted => { if (deleted) discarded.add(created.nodeId) }, () => {}).finally(forget)
    },
  }
}

/**
 * True when a node created for a library add is still exactly as node.create made it (layout revision 1, same title,
 * placement and slot revisions, no other slots) and no node pins it as an input or a timeline clip source. Callers pass
 * a fresh server read: any doubt keeps the node.
 */
export function unusedLibraryNode(nodes: Iterable<NodeView>, created: CreatedAudioNode): boolean {
  const all = [...nodes]
  const live = all.find(candidate => candidate.nodeId === created.nodeId)
  if (!live || live.layoutRevision !== 1 || (live.title ?? '') !== created.title) return false
  if (created.placement && (['x', 'y', 'w', 'h'] as const).some(side => live[side] !== created.placement![side])) return false
  if (!live.slots.length || live.slots.some(slot => created.slotRevisions[slot.slotId] !== slot.revision)) return false
  return !all.some(candidate => candidate.inputs?.includes(created.nodeId) || candidate.slots.some(entry => entry.content.type === 'timeline' &&
    entry.content.doc.tracks.some(track => track.clips.some(clip => clip.source.nodeId === created.nodeId))))
}

export function timelineEditorHost(options: {
  conn: SpaceConnection
  node: NodeView
  nodes: readonly NodeView[]
  actions: CanvasActions
  locale: Locale
  close(): void
  focus(nodeId: string): void
  upload(): void
  /** Shows an undo or redo of the timeline draft; never touches the canvas history */
  notify?(notice: Omit<Notice, 'id'>): void
  reviewRequest?: TimelineReviewRequest | undefined
  /** RFC 0058 2.6: from a timed comment, local or hosted */
  seekRequest?: TimelineEditorHost['seekRequest']
}): TimelineEditorHost {
  const { conn, node, nodes, actions, locale, notify } = options
  const spaceId = conn.getView().space!.spaceId
  const token = encodeURIComponent(conn.token)
  const { hosted, scrubUrl, ...media } = timelineMedia(conn, spaceId)
  const info = metadata.get(conn) ?? new Map<string, Promise<AssetInfo>>()
  metadata.set(conn, info)
  const assertProject = () => {
    if (!conn.getView().ready || conn.getView().space?.spaceId !== spaceId) throw new Error(messagesFor(actionMessages, locale).projectChanged)
  }
  // Newest first; the editor follows the author's own task among them, so an Agent's export never drives its state
  const timelineSlot = node.slots.find(slot => slot.slotKey === 'main' && slot.contentType === 'timeline')
  const exportTasks = [...conn.getView().state.mediaTasks.values()].filter(task => task.nodeId === node.nodeId && task.operation === 'timeline.export').sort((a, b) => b.createdAt - a.createdAt)
  return {
    node, nodes, exportTask: exportTasks[0], exportTasks,
    ...media,
    ...(notify ? { onHistory: (direction: 'undo' | 'redo', reverse: () => void) => notify(historyNotice(direction, reverse, locale)) } : {}),
    listFonts: async () => {
      assertProject()
      return (await conn.rpc.call<MethodResult<'font.list'>>('font.list', {})).fonts
    },
    // A hosted project takes files only through its UploadClient, never through the local import route.
    uploadFont: () => hosted ? Promise.reject(new Error(messagesFor(actionMessages, locale).cloudFontUpload)) : new Promise((resolve, reject) => {
      const picker = document.createElement('input')
      picker.type = 'file'
      picker.accept = '.ttf,.otf'
      picker.hidden = true
      document.body.append(picker)
      const clean = () => picker.remove()
      picker.addEventListener('cancel', () => { clean(); resolve(undefined) }, { once: true })
      picker.addEventListener('change', () => {
        const file = picker.files?.[0]
        clean()
        if (!file) { resolve(undefined); return }
        void (async () => {
          assertProject()
          const response = await fetch(`/upload?t=${token}&space=${encodeURIComponent(spaceId)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file })
          const data = await response.json()
          if (!response.ok) throw new RpcError(data.error?.code ?? 'unavailable', data.error?.message ?? `HTTP ${response.status}`, data.error?.data ?? data.error)
          assertProject()
          const asset = data as MethodResult<'asset.import'>
          if (asset.kind !== 'font' || !asset.fontFamily) throw new Error('The uploaded file is not a font')
          resolve({ font: { assetVersionId: asset.assetVersionId }, family: asset.fontFamily, label: asset.displayName ?? file.name })
        })().catch(reject)
      }, { once: true })
      picker.click()
    }),
    preview: async (assetVersionId, kind) => {
      assertProject()
      return conn.rpc.call<MediaPreview>('media.preview', { assetVersionId, kind })
    },
    ...(scrubUrl ? {
      async scrub(clips: Parameters<NonNullable<TimelineEditorHost['scrub']>>[0]) {
        assertProject()
        const result = await conn.rpc.call<MethodResult<'media.scrub'>>('media.scrub', { clips })
        return result.clips.map(({ state, proxy }, i) => proxy ? { state, proxy: { ...proxy, url: scrubUrl(clips[i]!.assetVersionId, proxy.file) } } : { state })
      },
    } : {}),
    // Issues #28/#29: beats need studiod's local analysis and the library its asset.list; hosted projects offer neither yet
    ...(hosted ? {} : {
      async detectBeats(assetVersionId: string) {
        assertProject()
        const result = await conn.rpc.call<MediaPreview>('media.preview', { assetVersionId, kind: 'beats' })
        if (result.kind !== 'beats') throw new Error('Unexpected beats preview')
        return result
      },
      async libraryAudio() {
        assertProject()
        const result = await conn.rpc.call<MethodResult<'asset.list'>>('asset.list', LIBRARY_AUDIO_QUERY)
        return result.items.filter(asset => asset.kind === 'audio').map(asset => libraryAudioItem(asset, messagesFor(actionMessages, locale).audio))
      },
      ensureAudioNode(item: LibraryAudioItem) {
        assertProject()
        return ensureLibraryAudioNode(conn, spaceId, item, {
          async create() {
            // The backend accepts a clip only when its source node exists, so the asset is placed beside the timeline first
            const all = [...conn.getView().state.nodes.values()]
            const timeline = conn.getView().state.nodes.get(node.nodeId) ?? node
            const at = extensionPosition(timeline, 'audio', all)
            const title = item.title.slice(0, 60)
            const ops: CanvasOp[] = [{ op: 'node.create', tempId: 'library-audio', kind: 'audio', title, ...at, w: 360, h: 140, content: { assetVersionId: item.assetVersionId } }]
            const result = await conn.rpc.call<MethodResult<'canvas.apply'>>('canvas.apply', { requestId: crypto.randomUUID(), ops, description: messagesFor(actionMessages, locale).addLibraryAudio })
            const nodeId = result.idMap['library-audio']
            if (!nodeId) throw new Error('The audio node was not created')
            // The baseline for a later discard comes from this response, before anything else can touch the node
            const placement = result.placements?.['library-audio']
            const created: CreatedAudioNode = { nodeId, title, slotRevisions: { ...result.slotRevisions }, ...(placement ? { placement } : {}) }
            await conn.refreshNodes([nodeId])
            assertProject()
            return created
          },
          async discard(created) {
            // Only in the same project, and only after a fresh read shows the node untouched and pinned by nothing.
            // node.delete takes no revision, so this read is the guard; the flight keeps retries out until it settles.
            const sameProject = () => conn.getView().ready && conn.getView().space?.spaceId === spaceId
            if (!sameProject()) return false
            const fresh = await conn.rpc.call<MethodResult<'canvas.get'>>('canvas.get', {})
            if (!sameProject() || !unusedLibraryNode(fresh.nodes, created)) return false
            await conn.rpc.call<MethodResult<'canvas.apply'>>('canvas.apply', { requestId: crypto.randomUUID(), ops: [{ op: 'node.delete', nodeId: created.nodeId }], description: messagesFor(actionMessages, locale).discardLibraryAudio })
            return true
          },
        })
      },
    }),
    async analyzeSilence(source, params) {
      assertProject()
      const slot = conn.getView().state.nodes.get(source.nodeId)?.slots.find(slot => slot.slotKey === 'main')
      if (!slot) throw new Error(messagesFor(actionMessages, locale).nodeDeleted)
      const result = await conn.rpc.call<Extract<MethodResult<'media.analyze'>, { pointsMs: number[] }>>('media.analyze', { operation: 'audio.silence', nodeId: source.nodeId, slotId: slot.slotId, assetVersionId: source.assetVersionId, params })
      return { durationMs: result.durationMs, intervals: result.intervals ?? null }
    },
    // #44 Part B: transcription runs on the local studiod only (its OpenAI key or the author's whisper CLI)
    ...(hosted ? {} : {
      async transcribe(source: { nodeId: string; assetVersionId: string }, options: Parameters<NonNullable<TimelineEditorHost['transcribe']>>[1]) {
        assertProject()
        const slot = conn.getView().state.nodes.get(source.nodeId)?.slots.find(slot => slot.slotKey === 'main')
        if (!slot) throw new Error(messagesFor(actionMessages, locale).nodeDeleted)
        return conn.rpc.call<MethodResult<'media.transcribe'>>('media.transcribe', { ...options, nodeId: source.nodeId, slotId: slot.slotId, assetVersionId: source.assetVersionId })
      },
      async transcribeEngines() {
        assertProject()
        return conn.rpc.call<MethodResult<'media.transcribeEngines'>>('media.transcribeEngines', {})
      },
    }),
    // RFC 0058 2.2: shot detection, labels and footage search run in the local studiod; a hosted relay serves none of them
    ...(hosted ? {} : { shots: timelineShotsHost(conn, spaceId, assertProject, locale) }),
    // RFC 0058 2.4: sources and proxies are files on the machine running studiod
    ...(hosted ? {} : { relink: timelineRelinkHost(conn, spaceId, node, assertProject, locale) }),
    assetInfo(assetVersionId) {
      assertProject()
      const key = `${spaceId}:${assetVersionId}`
      let pending = info.get(key)
      if (!pending) {
        pending = conn.rpc.call<MethodResult<'asset.get'>>('asset.get', { assetVersionId }).then(asset => ({
          kind: asset.kind, version: asset.version,
          ...(asset.durationMs !== undefined ? { durationMs: asset.durationMs } : {}),
          ...(asset.width !== undefined ? { width: asset.width } : {}),
          ...(asset.height !== undefined ? { height: asset.height } : {}),
          ...(asset.fps !== undefined ? { fps: asset.fps } : {}),
        })).catch(error => { info.delete(key); throw error })
        info.set(key, pending)
      }
      return pending
    },
    async commit(doc, expectedRevision) {
      assertProject()
      const slot = conn.getView().state.nodes.get(node.nodeId)?.slots.find(slot => slot.slotKey === 'main')
      if (!slot) throw new Error(messagesFor(actionMessages, locale).nodeDeleted)
      try {
        await actions.onApply!([{ op: 'timeline.set', slotId: slot.slotId, expectedRevision, doc }], messagesFor(actionMessages, locale).editTimeline)
        return 'ok'
      } catch (error) {
        if (error instanceof RpcError && error.code === 'revision_conflict') {
          await conn.refreshNodes([node.nodeId])
          return 'conflict'
        }
        throw error
      }
    },
    async export(expectedRevision, options, onStarted) {
      assertProject()
      const slot = conn.getView().state.nodes.get(node.nodeId)?.slots.find(slot => slot.slotKey === 'main')
      if (!slot) throw new Error(messagesFor(actionMessages, locale).nodeDeleted)
      // Default exports keep sending `{}`; only a range (issue #35) and the options the author changed travel with it.
      const request = { operation: 'timeline.export' as const, nodeId: node.nodeId, slotId: slot.slotId, expectedRevision, params: timelineExportRequest(options) }
      // The submitted task's ID is what the editor's Cancel, progress, error and Retry follow.
      await (onStarted ? actions.onMediaProcess!(request, task => onStarted(task.taskId)) : actions.onMediaProcess!(request))
    },
    // studiod honours audioOnly and quality and can stop a render; a hosted project's export runner does neither yet.
    ...(hosted ? {} : { exportOptions: true }),
    ...(!hosted && actions.onMediaCancel ? {
      async cancelExport(taskId: string) {
        assertProject()
        await actions.onMediaCancel!(taskId)
      },
    } : {}),
    async rename(title) {
      assertProject()
      await actions.onApply!([{ op: 'node.setMeta', nodeId: node.nodeId, title }], messagesFor(actionMessages, locale).renameTimeline)
    },
    download: node => actions.onDownload([node]),
    lastWriter() {
      const view = conn.getView()
      if (view.space?.spaceId !== spaceId) return undefined
      return mainWriterName(view, node.nodeId, locale)
    },
    // A hosted project's relay does not serve snapshots yet, so the editor hides them there.
    ...(!hosted && timelineSlot ? { snapshots: timelineSnapshotsHost(conn, spaceId, timelineSlot.slotId, assertProject, locale) } : {}),
    // RFC 0058 1.3 review runs against the local studiod; a hosted relay has no proposals or Agent edit history
    ...(!hosted && timelineSlot ? { review: timelineReviewHost(conn, spaceId, node.nodeId, timelineSlot.slotId, assertProject), reviewRequest: options.reviewRequest } : {}),
    // RFC 0058 2.6: a hosted project keeps its comments with the collaboration host
    ...(!hosted && timelineSlot ? { comments: timelineCommentsHost(conn, spaceId, timelineSlot.slotId, assertProject) } : {}),
    seekRequest: options.seekRequest,
    // RFC 0058 1.4: the bundle is written to a folder on the machine running studiod, so a hosted project has none
    ...(!hosted && timelineSlot ? { interchange: timelineInterchangeHost(conn, node.nodeId, locale, assertProject) } : {}),
    showOnCanvas(nodeId) { options.close(); options.focus(nodeId) },
    upload: options.upload,
    onClose: options.close,
  }
}
