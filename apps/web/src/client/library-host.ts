import { LIBRARY_ASSET_MIME, type LibraryCoreHost, type MediaHost, type MemoryHost } from '@vis/library-ui'
import { isMediaKind, memoryOrganizeTaskText, type AssetVersionView, type CanvasOp, type MethodResult, type SpaceEvent } from '@vis/protocol'
import type { SpaceConnection } from './space'
import { RpcError } from './rpc'
import { libraryTaskText } from './library-prompt'

/** NodeTitle in the canvas contract */
const CARD_TITLE_LIMIT = 60

export function libraryHost(options: {
  conn: SpaceConnection
  close(): void
  focus(nodeId: string): void
  openSession(sessionId: string): void
  showMedia(entityId?: string): void
  entityId?: string | undefined
  agentLabel?(agentKind: string): string
}): LibraryCoreHost & MediaHost & MemoryHost {
  const { conn } = options
  const spaceId = conn.getView().space!.spaceId
  const assertProject = () => {
    if (!conn.getView().ready || conn.getView().space?.spaceId !== spaceId) throw new Error('The library project is no longer open')
  }
  const prefix = (id: string) => `${encodeURIComponent(spaceId)}/${encodeURIComponent(id)}`
  const token = encodeURIComponent(conn.token)
  return {
    async call(method, params) {
      assertProject()
      const result = await conn.rpc.call(method, params)
      assertProject()
      return result
    },
    onEvent(listener) {
      const deliver = (event: SpaceEvent) => { if (conn.getView().space?.spaceId === spaceId) listener(event) }
      return conn.onEvent?.(deliver) ?? (() => {})
    },
    onClose: options.close,
    async sessions() {
      assertProject()
      const { sessions } = await conn.rpc.call<MethodResult<'session.list'>>('session.list', { includeArchived: false })
      assertProject()
      const { deletedIds, items } = conn.getView().work
      // Mirrors requireAgentWriteSession: the work item must exist, be unarchived and in progress.
      const usable = (id: string) => { const item = items.get(id); return !deletedIds.has(id) && !!item && !item.archivedAt && item.status === 'in_progress' }
      return sessions.filter(session => session.workItemId && usable(session.workItemId)).map(session => ({
        sessionId: session.sessionId, title: session.title, running: !!session.activeTurnId || (session.queuedMessageCount ?? 0) > 0,
        agentKind: session.agentKind, model: session.agentConfig?.model ?? null,
      }))
    },
    async sendLibraryTask(task) {
      assertProject()
      await conn.rpc.call('session.sendMessage', { requestId: `library-message-${task.runId}`, sessionId: task.sessionId, text: libraryTaskText(task), refs: [], source: 'task' })
      assertProject()
    },
    // RFC 0057 Phase 2: the run's task message; source 'task' so it never counts as the author's own words for a quote
    async sendMemoryTask(run) {
      assertProject()
      await conn.rpc.call('session.sendMessage', { requestId: `memory-message-${run.runId}`, sessionId: run.sessionId, text: memoryOrganizeTaskText(run), refs: [], source: 'task' })
      assertProject()
    },
    memoryWorkItems() {
      const { deletedIds, items } = conn.getView().work
      return [...items.values()].filter(item => !deletedIds.has(item.workItemId) && !item.archivedAt)
        .sort((a, b) => a.title.localeCompare(b.title)).map(item => ({ workItemId: item.workItemId, title: item.title }))
    },
    openSession: options.openSession,
    assetUrl: id => `/assets/${prefix(id)}?t=${token}`,
    posterUrl: id => `/previews/${prefix(id)}/poster?t=${token}`,
    thumbnailUrl: id => `/previews/${prefix(id)}/thumbnail?t=${token}`,
    async importFiles(files) {
      for (const file of files) {
        assertProject()
        const response = await fetch(`/upload?t=${token}&space=${encodeURIComponent(spaceId)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file })
        const json = await response.json()
        if (!response.ok) throw new RpcError(json.error?.code ?? 'unavailable', json.error?.message ?? `HTTP ${response.status}`, json.error?.data ?? json.error)
        assertProject()
      }
    },
    focusNode: options.focus,
    nodeTitle: id => conn.getView().state.nodes.get(id)?.title ?? undefined,
    async versions(asset): Promise<AssetVersionView[]> {
      assertProject()
      return (await conn.rpc.call<MethodResult<'asset.versions'>>('asset.versions', { assetId: asset.assetId })).versions
    },
    entityId: options.entityId,
    showMedia: options.showMedia,
    // RFC 0057: a live node chip focuses it; a slot or quote chip focuses the node that holds the slot
    focusMemoryAnchor(anchor) {
      const nodes = conn.getView().state.nodes
      const nodeId = anchor.targetKind === 'node' ? (nodes.has(anchor.targetId) ? anchor.targetId : undefined)
        : anchor.targetKind === 'slot' || anchor.targetKind === 'quote' ? [...nodes.values()].find(node => node.slots.some(slot => slot.slotId === anchor.targetId))?.nodeId : undefined
      if (!nodeId) return false
      options.focus(nodeId)
      return true
    },
    memorySession(sessionId) {
      const session = conn.getView().state.sessions.get(sessionId)
      return session ? { title: session.title, agentKind: session.agentKind } : undefined
    },
    ...(options.agentLabel ? { agentLabel: options.agentLabel } : {}),
    draftScope: spaceId,
    memoryScope: spaceId,
  }
}

/**
 * A card title from an asset name, which may be longer: the longest run of whole characters that fits. Lengths count
 * UTF-16 units like the contract does, and a character of several code points is kept or dropped as one.
 */
export function cardTitle(name: unknown): string | undefined {
  const text = typeof name === 'string' ? name.trim() : ''
  if (text.length <= CARD_TITLE_LIMIT) return text || undefined
  const characters = typeof Intl.Segmenter === 'function' ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), part => part.segment) : Array.from(text)
  let title = ''
  for (const character of characters) {
    if (title.length + character.length > CARD_TITLE_LIMIT) break
    title += character
  }
  return title.trim() || undefined
}

const below = (others: readonly { x: number; y: number; w: number; h: number }[], w: number) => others.length
  ? { x: Math.max(...others.map(node => node.x + node.w)) - w, y: Math.max(...others.map(node => node.y + node.h)) + 32 } : { x: 0, y: 0 }

/**
 * Puts a library asset on the canvas as a card of its own; nothing that is there changes. Dropped, it lies where the author let
 * go. Without a place it goes below the other cards, at their right edge.
 */
export async function placeLibraryAsset(conn: SpaceConnection, item: { assetVersionId: string; title?: unknown }, at: { x: number; y: number } | undefined, apply: (ops: CanvasOp[]) => Promise<void>): Promise<void> {
  const projectId = conn.getView().space?.spaceId
  const asset = await conn.rpc.call<MethodResult<'asset.get'>>('asset.get', { assetVersionId: item.assetVersionId })
  if (!conn.getView().ready || conn.getView().space?.spaceId !== projectId) return
  const kind = asset.kind
  if (!isMediaKind(kind)) return
  const w = kind === 'audio' ? 320 : 280
  const h = kind === 'audio' ? 100 : asset.width && asset.height ? Math.max(100, Math.min(420, w * asset.height / asset.width)) : 180
  const title = cardTitle(item.title)
  await apply([{ op: 'node.create', tempId: 'library-media', kind, ...(title ? { title } : {}), ...(at ?? below([...conn.getView().state.nodes.values()], w)), w, h, content: { assetVersionId: asset.assetVersionId } }])
}

export function libraryCanvasDrop(conn: SpaceConnection, data: DataTransfer, at: { x: number; y: number }, apply: (ops: CanvasOp[]) => Promise<void>, onError: (error: unknown) => void): boolean {
  if (!data.types.includes(LIBRARY_ASSET_MIME)) return false
  try {
    const value = JSON.parse(data.getData(LIBRARY_ASSET_MIME))
    if (!['image', 'video', 'audio'].includes(value.kind) || typeof value.assetVersionId !== 'string') return true
    void placeLibraryAsset(conn, value, at, apply).catch(onError)
  } catch (error) { onError(error) }
  return true
}
