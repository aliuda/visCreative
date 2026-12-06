// C019 C1: bounded reads of one project's space.db for delegated cloud agents. Every query limits rows and text in SQLite
// (LIMIT, substr, byte lengths) before anything is serialized, and every result is checked against its tool's byte cap.
// Projections carry IDs and author content only: no session IDs, blob hashes, file paths, media URLs or provider params.
import { VisError } from '@vis/domain'
import { jsonByteLength, MCP_LIMITS, MCP_TOOLS, MEMORY_LIMITS, type ScriptDoc, type McpProjectStats, type McpSlotContent, type McpSlotSummary, type McpToolArgs, type McpToolName, type McpToolResult } from '@vis/protocol'
import type { SpaceDb } from '@vis/storage'

// project_info needs the grant; comments live with the host (PostgreSQL) and canvas_edit is a write (delegate.ts)
export type BoundedReadTool = Exclude<McpToolName, 'project_info' | 'comments_list' | 'comment_thread_read' | 'comment_create' | 'comment_reply' | 'canvas_edit' | 'asset_preview'
  // C3b: the broker serves exports from the cloud op, never from the project database
  | 'asset_export' | 'export_status'>
type Db = SpaceDb['$client']
type Actor = 'user' | 'agent' | 'system'

// Room left under a tool's cap for the envelope the broker adds (requestId) and the list cursor
const HEADROOM = 1024
const PAGE_EVENT_TYPES = new Set(['node', 'slot', 'asset', 'entity'])

/** Parse strict arguments, read inside one SQLite read transaction, and refuse a result over the tool's cap. */
export function runBoundedRead<T extends BoundedReadTool>(db: SpaceDb, tool: T, rawArgs: unknown): McpToolResult<T> {
  const parsed = MCP_TOOLS[tool].args.safeParse(rawArgs ?? {})
  if (!parsed.success) throw VisError.of('invalid_params', 'mcp.invalid_arguments', { tool }, `Invalid arguments for ${tool}`)
  const client = db.$client
  const read = READERS[tool] as (client: Db, args: unknown) => McpToolResult<T>
  const result = client.transaction(() => read(client, parsed.data))()
  return capped(tool, result)
}

/** The space.db half of project_info; the broker adds the grant, role and limits it alone knows. */
export function readProjectStats(db: SpaceDb): McpProjectStats {
  const row = db.$client.prepare(`SELECT
      (SELECT count(*) FROM nodes WHERE deleted_at IS NULL) AS nodes,
      (SELECT count(*) FROM assets) AS assets,
      (SELECT count(*) FROM entities WHERE deleted_at IS NULL) AS entities,
      (SELECT COALESCE(max(seq), 0) FROM events) AS eventSeq`).get() as { nodes: number; assets: number; entities: number; eventSeq: number }
  return { counts: { nodes: row.nodes, assets: row.assets, entities: row.entities }, eventSeq: row.eventSeq }
}

function capped<T>(tool: McpToolName, result: T): T {
  const limitBytes = MCP_TOOLS[tool].cap
  if (jsonByteLength(result) > limitBytes) throw VisError.of('content_too_large', 'cloud.response_too_large', { limitBytes }, `The ${tool} result is larger than ${limitBytes} bytes; request a smaller page`)
  return result
}

const budgetOf = (tool: McpToolName) => MCP_TOOLS[tool].cap - HEADROOM

// -- Cursors: keyset on the primary key, which every listed table indexes ----------------------

function encodeCursor(id: string): string {
  return Buffer.from(id, 'utf8').toString('base64url')
}

function decodeCursor(cursor: string | undefined): string {
  if (cursor === undefined) return ''
  const id = Buffer.from(cursor, 'base64url').toString('utf8')
  // Count code points, as the Id schema does, so a valid 64-character ID of astral characters round-trips
  if (!id || [...id].length > 64 || encodeCursor(id) !== cursor) throw VisError.of('invalid_params', 'mcp.cursor_invalid', {}, 'The cursor is not valid')
  return id
}

// -- Shared slot projection -----------------------------------------------------------------

// Size of the current content without loading it: media size from the blob row, otherwise octet_length on the column
// itself, which SQLite answers from the record header (a CAST or an expression around the column would load the value)
const SLOT_BYTES = `CASE WHEN r.asset_version_id IS NOT NULL THEN COALESCE(b.byte_size, 0)
  ELSE COALESCE(octet_length(r.text_body), octet_length(r.script_doc), octet_length(r.timeline_doc), octet_length(r.previz_doc), octet_length(r.scene_doc), 0) END`
const SLOT_JOINS = `LEFT JOIN slot_revisions r ON r.slot_id = s.id AND r.revision = s.current_revision
  LEFT JOIN operations o ON o.id = r.operation_id
  LEFT JOIN asset_versions v ON v.id = r.asset_version_id
  LEFT JOIN blobs b ON b.hash = v.blob_hash`

type SlotRow = { id: string; nodeId: string; slotKey: string; contentType: McpSlotSummary['contentType']; revision: number; actor: Actor | null; userId: string | null; bytes: number; preview: string | null }

/** Slots per node, at most slotsPerNode each; `more` names the nodes that have further slots. */
function readSlotRows(client: Db, nodeIds: string[], withPreview: boolean): { byNode: Map<string, SlotRow[]>; more: Set<string> } {
  const byNode = new Map<string, SlotRow[]>()
  const more = new Set<string>()
  if (!nodeIds.length) return { byNode, more }
  // substr loads the whole value, so only modest texts get a preview
  const preview = withPreview ? `CASE WHEN octet_length(r.text_body) <= ${MCP_LIMITS.previewSourceBytes} THEN substr(r.text_body, 1, ${MCP_LIMITS.previewChars}) END` : 'NULL'
  // Rank slot IDs first and join details only for the first slotsPerNode + 1 of each node
  const rows = client.prepare(`SELECT s.id, s.node_id AS nodeId, s.slot_key AS slotKey, s.content_type AS contentType, s.current_revision AS revision,
      o.actor_kind AS actor, r.actor_user_id AS userId, ${SLOT_BYTES} AS bytes, ${preview} AS preview
    FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY node_id ORDER BY slot_key = 'main' DESC, slot_key) AS rank
          FROM slots WHERE deleted_at IS NULL AND node_id IN (${nodeIds.map(() => '?').join(', ')})) k
      JOIN slots s ON s.id = k.id ${SLOT_JOINS}
    WHERE k.rank <= ? ORDER BY s.node_id, k.rank`).all(...nodeIds, MCP_LIMITS.slotsPerNode + 1) as SlotRow[]
  for (const row of rows) {
    let list = byNode.get(row.nodeId)
    if (!list) byNode.set(row.nodeId, list = [])
    if (list.length < MCP_LIMITS.slotsPerNode) list.push(row)
    else more.add(row.nodeId)
  }
  return { byNode, more }
}

function slotSummary(row: SlotRow): McpSlotSummary {
  return {
    slotId: row.id, slotKey: row.slotKey, contentType: row.contentType, revision: row.revision, bytes: row.bytes,
    ...(row.actor ? { writer: { actor: row.actor, ...(row.userId ? { userId: row.userId } : {}) } } : {}),
    ...(row.preview !== null ? { preview: row.preview } : {}),
  }
}

type NodeRow = { id: string; kind: McpToolResult<'node_get'>['kind']; x: number; y: number; w: number; h: number; frameId: string | null; title: string | null }
const NODE_COLUMNS = `n.id, n.kind, n.x, n.y, n.w, n.h, n.frame_id AS frameId,
  substr(COALESCE(n.title, json_extract(n.frame, '$.title')), 1, ${MCP_LIMITS.labelChars}) AS title`

function nodeBase(row: NodeRow) {
  return {
    nodeId: row.id, kind: row.kind,
    ...(row.title ? { title: row.title } : {}), ...(row.frameId ? { frameId: row.frameId } : {}),
    rect: { x: row.x, y: row.y, w: row.w, h: row.h },
  }
}

function liveSlot(client: Db, slotId: string): { contentType: McpSlotSummary['contentType']; currentRevision: number } {
  const slot = client.prepare(`SELECT s.content_type AS contentType, s.current_revision AS currentRevision FROM slots s
    JOIN nodes n ON n.id = s.node_id WHERE s.id = ? AND s.deleted_at IS NULL AND n.deleted_at IS NULL`).get(slotId) as { contentType: McpSlotSummary['contentType']; currentRevision: number } | undefined
  if (!slot) throw VisError.of('not_found', 'canvas.slot_not_found', { slotId }, `Slot ${slotId} does not exist or has been deleted`)
  return slot
}

// -- Readers --------------------------------------------------------------------------------

function nodesList(client: Db, args: McpToolArgs<'nodes_list'>): McpToolResult<'nodes_list'> {
  const filters: string[] = []
  const params: unknown[] = [decodeCursor(args.cursor)]
  if (args.kinds) { filters.push(`AND n.kind IN (${args.kinds.map(() => '?').join(', ')})`); params.push(...args.kinds) }
  if (args.frameId) { filters.push('AND n.frame_id = ?'); params.push(args.frameId) }
  const rows = client.prepare(`SELECT ${NODE_COLUMNS} FROM nodes n
    WHERE n.deleted_at IS NULL AND n.id > ? ${filters.join(' ')} ORDER BY n.id LIMIT ?`).all(...params, args.limit + 1) as NodeRow[]
  const page = rows.slice(0, args.limit)
  const slots = readSlotRows(client, page.map(row => row.id), true)
  const items: McpToolResult<'nodes_list'>['items'] = []
  let used = 0
  for (const row of page) {
    const item = { ...nodeBase(row), slots: (slots.byNode.get(row.id) ?? []).map(slotSummary), ...(slots.more.has(row.id) ? { moreSlots: true as const } : {}) }
    const size = jsonByteLength(item) + 1
    // Stop early rather than fail: the next page starts at the first node that did not fit
    if (items.length && used + size > budgetOf('nodes_list')) break
    items.push(item)
    used += size
  }
  const more = items.length < rows.length
  return { items, ...(more ? { nextCursor: encodeCursor(items.at(-1)!.nodeId) } : {}) }
}

function nodeGet(client: Db, args: McpToolArgs<'node_get'>): McpToolResult<'node_get'> {
  const row = client.prepare(`SELECT ${NODE_COLUMNS},
      substr(n.category, 1, ${MCP_LIMITS.labelChars}) AS category, n.purpose, n.format,
      substr(json_extract(n.frame, '$.title'), 1, ${MCP_LIMITS.labelChars}) AS frameTitle, substr(json_extract(n.frame, '$.color'), 1, 32) AS frameColor,
      n.generation IS NOT NULL AS hasGeneration,
      substr(json_extract(n.generation, '$.provider'), 1, ${MCP_LIMITS.labelChars}) AS provider,
      substr(json_extract(n.generation, '$.model'), 1, ${MCP_LIMITS.labelChars}) AS model
    FROM nodes n WHERE n.id = ? AND n.deleted_at IS NULL`).get(args.nodeId) as (NodeRow & {
      category: string | null; purpose: 'artifact' | 'working'; format: 'plain' | 'markdown' | 'code'
      frameTitle: string | null; frameColor: string | null; hasGeneration: number; provider: unknown; model: unknown
    }) | undefined
  if (!row) throw VisError.of('not_found', 'canvas.node_not_found', { nodeId: args.nodeId }, `Node ${args.nodeId} does not exist or has been deleted`)

  const inputs = (client.prepare(`SELECT ni.input_node_id AS id FROM node_inputs ni JOIN nodes i ON i.id = ni.input_node_id AND i.deleted_at IS NULL
    WHERE ni.node_id = ? ORDER BY ni.ordinal LIMIT ?`).all(args.nodeId, MCP_LIMITS.inputs + 1) as { id: string }[]).map(input => input.id)

  // Decide what to inline from sizes alone, so oversized content is never loaded
  let inlineBudget = budgetOf('node_get') - 16 * 1024
  const slotRead = readSlotRows(client, [args.nodeId], false)
  const slotRows = slotRead.byNode.get(args.nodeId) ?? []
  const contentOf = client.prepare(`SELECT r.text_body AS text, r.script_doc AS script, r.timeline_doc AS timeline, r.previz_doc AS previz,
      r.scene_doc AS scene, r.asset_version_id AS assetVersionId, v.mime
    FROM slot_revisions r LEFT JOIN asset_versions v ON v.id = r.asset_version_id WHERE r.slot_id = ? AND r.revision = ?`)
  const slots = slotRows.map(slot => {
    const { preview: _preview, ...summary } = slotSummary(slot)
    let content: McpSlotContent
    if (slot.revision === 0) content = { type: 'empty' }
    else {
      const isMedia = slot.contentType === 'image' || slot.contentType === 'video' || slot.contentType === 'audio'
      if (!isMedia && (slot.bytes > args.inlineBytes || slot.bytes > inlineBudget)) content = { truncated: true, bytes: slot.bytes }
      else {
        if (!isMedia) inlineBudget -= slot.bytes
        content = inlineContent(contentOf.get(slot.id, slot.revision) as ContentRow | undefined)
      }
    }
    return { ...summary, content }
  })

  const provider = typeof row.provider === 'string' ? row.provider : undefined
  const model = typeof row.model === 'string' ? row.model : undefined
  return {
    ...nodeBase(row),
    ...(row.category ? { category: row.category } : {}),
    purpose: row.purpose, format: row.format,
    ...(row.kind === 'frame' && row.frameTitle !== null ? { frame: { title: row.frameTitle, color: row.frameColor ?? '' } } : {}),
    inputs: inputs.slice(0, MCP_LIMITS.inputs), moreInputs: inputs.length > MCP_LIMITS.inputs,
    // Provider params can hold prompts, seeds and endpoint settings; only the names leave the project
    ...(row.hasGeneration ? { generation: { ...(provider ? { provider } : {}), ...(model ? { model } : {}) } } : {}),
    slots,
    ...(slotRead.more.size ? { moreSlots: true as const } : {}),
  }
}

type ContentRow = { text: string | null; script: string | null; timeline: string | null; previz: string | null; scene: string | null; assetVersionId: string | null; mime: string | null }

function inlineContent(row: ContentRow | undefined): McpSlotContent {
  if (!row) return { type: 'empty' }
  if (row.text !== null) return { type: 'text', body: row.text }
  if (row.assetVersionId !== null) return { type: 'asset', assetVersionId: row.assetVersionId, mime: row.mime ?? '' }
  if (row.script !== null) {
    // The owning session is a local identifier and stays in the project
    const { sessionId: _sessionId, ...doc } = JSON.parse(row.script) as ScriptDoc
    return { type: 'script', doc }
  }
  for (const type of ['timeline', 'previz', 'scene'] as const) {
    const value = row[type]
    if (value !== null) return { type, doc: JSON.parse(value) }
  }
  return { type: 'empty' }
}

type ContentColumn = 'text_body' | 'script_doc' | 'timeline_doc' | 'previz_doc' | 'scene_doc'
const CONTENT_COLUMNS: readonly ContentColumn[] = ['text_body', 'script_doc', 'timeline_doc', 'previz_doc', 'scene_doc']
type SlotBase = { slotId: string; revision: number; contentType: McpSlotSummary['contentType'] }
type ShotRows = Extract<McpToolResult<'slot_read'>, { kind: 'rows' }>['rows']

function slotRead(client: Db, args: McpToolArgs<'slot_read'>): McpToolResult<'slot_read'> {
  const slot = liveSlot(client, args.slotId)
  const revision = args.revision ?? slot.currentRevision
  const base = { slotId: args.slotId, revision, contentType: slot.contentType }
  if (revision === 0) return { kind: 'empty', ...base }
  // Sizes only: octet_length on a bare column reads the record header and never loads the value
  const row = client.prepare(`SELECT r.asset_version_id AS assetVersionId, v.mime, ${CONTENT_COLUMNS.map(c => `octet_length(r.${c}) AS ${c}`).join(', ')}
    FROM slot_revisions r LEFT JOIN asset_versions v ON v.id = r.asset_version_id WHERE r.slot_id = ? AND r.revision = ?`)
    .get(args.slotId, revision) as ({ assetVersionId: string | null; mime: string | null } & Record<ContentColumn, number | null>) | undefined
  if (!row) throw VisError.of('not_found', 'canvas.revision_not_found', { slotId: args.slotId, revision }, `Slot ${args.slotId} has no revision ${revision}`)
  if (args.rows && row.script_doc === null) throw VisError.of('invalid_params', 'mcp.rows_unsupported', { slotId: args.slotId }, 'Only script slots can be read by rows')
  if (row.assetVersionId !== null) return { kind: 'asset', ...base, assetVersionId: row.assetVersionId, mime: row.mime ?? '' }
  const column = CONTENT_COLUMNS.find(name => row[name] !== null)
  if (!column) return { kind: 'empty', ...base }
  const total = row[column]!
  // Slicing or walking a value makes SQLite load it whole, so values past a fixed ceiling are refused before they are touched
  if (total > MCP_LIMITS.slotReadBytes) {
    throw VisError.of('content_too_large', 'mcp.slot_too_large', { slotId: args.slotId, limitBytes: MCP_LIMITS.slotReadBytes }, `Slot ${args.slotId} is larger than ${MCP_LIMITS.slotReadBytes} bytes and cannot be read through cloud MCP`)
  }
  if (column === 'script_doc') return scriptRows(client, base, args.rows ?? { offset: 0, limit: 50 })
  return textChunk(client, base, column, total, args.offset, args.maxBytes)
}

function scriptRows(client: Db, base: SlotBase, window: { offset: number; limit: number }): McpToolResult<'slot_read'> {
  const where = 'r.slot_id = ? AND r.revision = ?'
  const budget = budgetOf('slot_read')
  const { total } = client.prepare(`SELECT COALESCE(json_array_length(r.script_doc, '$.shots'), 0) AS total FROM slot_revisions r WHERE ${where}`)
    .get(base.slotId, base.revision) as { total: number }
  // A row over the budget comes back as its size alone, and iteration stops at the budget, so JS holds at most one page
  const values = client.prepare(`SELECT octet_length(j.value) AS bytes, CASE WHEN octet_length(j.value) <= ? THEN j.value END AS value
    FROM slot_revisions r, json_each(r.script_doc, '$.shots') j WHERE ${where}
    ORDER BY j.key LIMIT ? OFFSET ?`).iterate(budget, base.slotId, base.revision, window.limit, window.offset) as IterableIterator<{ bytes: number; value: string | null }>
  const rows: ShotRows = []
  let used = 0
  for (const { bytes, value } of values) {
    if (value === null || used + bytes + 1 > budget) {
      if (!rows.length) throw VisError.of('content_too_large', 'cloud.response_too_large', { limitBytes: MCP_TOOLS.slot_read.cap }, `Shot ${window.offset} is larger than ${MCP_TOOLS.slot_read.cap} bytes`)
      break
    }
    rows.push(JSON.parse(value))
    used += bytes + 1
  }
  const next = window.offset + rows.length
  return { kind: 'rows', ...base, totalRows: total, offset: window.offset, rows, ...(next < total ? { nextOffset: next } : {}) }
}

const isContinuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80
// ignoreBOM keeps a U+FEFF that starts a window: here it is content, not a byte order mark
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** A byte window of stored text or document JSON, moved inward to UTF-8 character boundaries. */
function textChunk(client: Db, base: SlotBase, column: Exclude<ContentColumn, 'script_doc'>, total: number, offset: number, maxBytes: number): McpToolResult<'slot_read'> {
  // One extra byte shows whether the window ends inside a character; the column name comes from the fixed list above
  const row = offset >= total ? { chunk: null } : client.prepare(`SELECT substr(CAST(r.${column} AS BLOB), ? + 1, ? + 1) AS chunk
    FROM slot_revisions r WHERE r.slot_id = ? AND r.revision = ?`).get(offset, maxBytes, base.slotId, base.revision) as { chunk: Buffer | null }
  const bytes = row.chunk ?? Buffer.alloc(0)
  let start = 0
  while (start < 3 && isContinuation(bytes[start])) start++
  let end = Math.min(bytes.length, maxBytes)
  const cut = (limit: number) => {
    let at = Math.max(start, limit)
    while (at > start && at < bytes.length && isContinuation(bytes[at])) at--
    return at
  }
  end = cut(end)
  let text = strictUtf8.decode(bytes.subarray(start, end))
  // JSON escaping can grow text past the cap; shrink the window until the escaped text fits
  const budget = budgetOf('slot_read')
  for (let escaped = jsonByteLength(text); escaped > budget && end > start; escaped = jsonByteLength(text)) {
    // Scale the window by how much escaping grew it, and always shrink so the loop ends
    end = cut(Math.min(end - 1, start + Math.floor((end - start) * budget / escaped)))
    text = strictUtf8.decode(bytes.subarray(start, end))
  }
  const from = Math.min(offset + start, total)
  const nextOffset = offset + end
  return { kind: 'text', ...base, totalBytes: total, offset: from, text, ...(nextOffset < total ? { nextOffset } : {}) }
}

function slotHistory(client: Db, args: McpToolArgs<'slot_history'>): McpToolResult<'slot_history'> {
  liveSlot(client, args.slotId)
  const rows = client.prepare(`SELECT r.revision, r.created_at AS createdAt, o.actor_kind AS actor, r.actor_user_id AS userId, ${SLOT_BYTES} AS bytes
    FROM slot_revisions r LEFT JOIN operations o ON o.id = r.operation_id
      LEFT JOIN asset_versions v ON v.id = r.asset_version_id LEFT JOIN blobs b ON b.hash = v.blob_hash
    WHERE r.slot_id = ? AND r.revision < ? ORDER BY r.revision DESC LIMIT ?`)
    .all(args.slotId, args.before ?? Number.MAX_SAFE_INTEGER, args.limit + 1) as { revision: number; createdAt: number; actor: Actor | null; userId: string | null; bytes: number }[]
  return {
    versions: rows.slice(0, args.limit).map(row => ({ revision: row.revision, createdAt: row.createdAt, actor: row.actor ?? 'system', ...(row.userId ? { userId: row.userId } : {}), bytes: row.bytes })),
    hasMore: rows.length > args.limit,
  }
}

function changesSince(client: Db, args: McpToolArgs<'changes_since'>): McpToolResult<'changes_since'> {
  const { current } = client.prepare('SELECT COALESCE(max(seq), 0) AS current FROM events').get() as { current: number }
  if (args.afterSeq > current) return { events: [], nextSeq: current, reset: true }
  // Scan a bounded window of every event and keep only canvas, asset and entity changes; payloads never leave SQLite
  const rows = client.prepare(`SELECT e.seq, substr(e.type, 1, 64) AS type, e.entity_type AS entityType, e.entity_id AS entityId,
      e.operation_id AS operationId, o.actor_kind AS actor, s.node_id AS slotNodeId
    FROM events e LEFT JOIN operations o ON o.id = e.operation_id
      LEFT JOIN slots s ON e.entity_type = 'slot' AND s.id = e.entity_id
    WHERE e.seq > ? ORDER BY e.seq LIMIT ?`).all(args.afterSeq, args.limit) as { seq: number; type: string; entityType: string; entityId: string; operationId: string | null; actor: Actor | null; slotNodeId: string | null }[]
  const events: McpToolResult<'changes_since'>['events'] = []
  let nextSeq = args.afterSeq
  let used = 0
  for (const row of rows) {
    if (PAGE_EVENT_TYPES.has(row.entityType)) {
      const event = {
        seq: row.seq, kind: row.type,
        ...(row.entityType === 'node' ? { nodeId: row.entityId } : {}),
        ...(row.entityType === 'slot' ? { slotId: row.entityId, ...(row.slotNodeId ? { nodeId: row.slotNodeId } : {}) } : {}),
        ...(row.entityType === 'asset' ? { assetId: row.entityId } : {}),
        ...(row.entityType === 'entity' ? { entityId: row.entityId } : {}),
        ...(row.operationId ? { operationId: row.operationId } : {}),
        // Entity and library writers record no operation; their author is unknown, not the system
        ...(row.actor ? { actor: row.actor } : {}),
      }
      const size = jsonByteLength(event) + 1
      if (used + size > budgetOf('changes_since')) break
      events.push(event)
      used += size
    }
    nextSeq = row.seq
  }
  return { events, nextSeq }
}

type AssetRow = { id: string; kind: McpToolResult<'asset_get'>['kind']; origin: McpToolResult<'asset_get'>['origin']; displayName: string | null; category: string | null; archived: number; revision: number; createdAt: number }
const ASSET_COLUMNS = `a.kind, a.origin, substr(a.display_name, 1, ${MCP_LIMITS.labelChars}) AS displayName,
  substr(a.category, 1, ${MCP_LIMITS.labelChars}) AS category, a.archived_at IS NOT NULL AS archived`
const assetLabels = (row: Pick<AssetRow, 'displayName' | 'category' | 'archived'>) => ({
  ...(row.displayName ? { displayName: row.displayName } : {}), ...(row.category ? { category: row.category } : {}), archived: !!row.archived,
})

function assetsList(client: Db, args: McpToolArgs<'assets_list'>): McpToolResult<'assets_list'> {
  const rows = client.prepare(`SELECT a.id, ${ASSET_COLUMNS}, a.revision, a.created_at AS createdAt,
      (SELECT v.id FROM asset_versions v WHERE v.asset_id = a.id ORDER BY v.version DESC LIMIT 1) AS latestVersionId
    FROM assets a WHERE a.id > ? ${args.kind ? 'AND a.kind = ?' : ''} ORDER BY a.id LIMIT ?`)
    .all(...[decodeCursor(args.cursor), ...(args.kind ? [args.kind] : []), args.limit + 1]) as (AssetRow & { latestVersionId: string | null })[]
  return page('assets_list', rows, args.limit, row => ({
    assetId: row.id, kind: row.kind, origin: row.origin, ...assetLabels(row), revision: row.revision,
    ...(row.latestVersionId ? { latestVersionId: row.latestVersionId } : {}), createdAt: row.createdAt,
  }), item => item.assetId)
}

function assetGet(client: Db, args: McpToolArgs<'asset_get'>): McpToolResult<'asset_get'> {
  const row = client.prepare(`SELECT v.id, v.asset_id AS assetId, v.version, ${ASSET_COLUMNS}, substr(v.mime, 1, 200) AS mime,
      v.width, v.height, v.duration_ms AS durationMs, v.fps, v.has_alpha AS hasAlpha, substr(v.font_family, 1, ${MCP_LIMITS.labelChars}) AS fontFamily,
      COALESCE(b.byte_size, 0) AS bytes, v.created_at AS createdAt
    FROM asset_versions v JOIN assets a ON a.id = v.asset_id LEFT JOIN blobs b ON b.hash = v.blob_hash WHERE v.id = ?`).get(args.assetVersionId) as (AssetRow & {
      assetId: string; version: number; mime: string; width: number | null; height: number | null; durationMs: number | null
      fps: number | null; hasAlpha: number | null; fontFamily: string | null; bytes: number
    }) | undefined
  if (!row) throw VisError.of('not_found', 'canvas.asset_version_not_found', { assetVersionId: args.assetVersionId }, `Asset version ${args.assetVersionId} does not exist`)
  const tags = (client.prepare(`SELECT substr(tag, 1, ${MCP_LIMITS.labelChars}) AS tag FROM asset_tags WHERE asset_id = ? ORDER BY tag LIMIT ?`)
    .all(row.assetId, MCP_LIMITS.tags) as { tag: string }[]).map(t => t.tag)
  const optional = <K extends string, V>(key: K, value: V | null) => (value === null ? {} : { [key]: value }) as Partial<Record<K, V>>
  return {
    assetVersionId: row.id, assetId: row.assetId, version: row.version, kind: row.kind, origin: row.origin, ...assetLabels(row), mime: row.mime,
    ...optional('width', row.width), ...optional('height', row.height), ...optional('durationMs', row.durationMs), ...optional('fps', row.fps),
    ...optional('hasAlpha', row.hasAlpha === null ? null : !!row.hasAlpha), ...optional('fontFamily', row.fontFamily),
    bytes: row.bytes, createdAt: row.createdAt, tags,
  }
}

function entitiesList(client: Db, args: McpToolArgs<'entities_list'>): McpToolResult<'entities_list'> {
  const rows = client.prepare(`SELECT id, kind, substr(name, 1, ${MCP_LIMITS.labelChars}) AS name, substr(description, 1, ${MCP_LIMITS.previewChars}) AS description,
      revision, updated_at AS updatedAt
    FROM entities WHERE deleted_at IS NULL AND id > ? ${args.kind ? 'AND kind = ?' : ''} ORDER BY id LIMIT ?`)
    .all(...[decodeCursor(args.cursor), ...(args.kind ? [args.kind] : []), args.limit + 1]) as { id: string; kind: McpToolResult<'entity_get'>['kind']; name: string; description: string; revision: number; updatedAt: number }[]
  return page('entities_list', rows, args.limit, row => ({
    entityId: row.id, kind: row.kind, name: row.name, description: row.description, revision: row.revision, updatedAt: row.updatedAt,
  }), item => item.entityId)
}

function entityGet(client: Db, args: McpToolArgs<'entity_get'>): McpToolResult<'entity_get'> {
  const row = client.prepare(`SELECT id, kind, substr(name, 1, ${MCP_LIMITS.labelChars}) AS name, substr(description, 1, ${MCP_LIMITS.descriptionChars}) AS description,
      revision, created_at AS createdAt, updated_at AS updatedAt
    FROM entities WHERE id = ? AND deleted_at IS NULL`).get(args.entityId) as { id: string; kind: McpToolResult<'entity_get'>['kind']; name: string; description: string; revision: number; createdAt: number; updatedAt: number } | undefined
  if (!row) throw VisError.of('not_found', 'entity.not_found', { entityId: args.entityId }, `Entity ${args.entityId} does not exist`)
  // ENTITY_LIMITS caps refs at four, but imported packages do not bound the array, so take one extra ref in SQL as the overflow flag
  const refRows = client.prepare(`SELECT substr(json_extract(j.value, '$.assetVersionId'), 1, 64) AS assetVersionId, substr(json_extract(j.value, '$.sourceNodeId'), 1, 64) AS sourceNodeId
    FROM entities e, json_each(e.refs) j WHERE e.id = ? ORDER BY j.key LIMIT ?`).all(args.entityId, MCP_LIMITS.refs + 1) as { assetVersionId: unknown; sourceNodeId: unknown }[]
  const refs = refRows.slice(0, MCP_LIMITS.refs).flatMap(ref => typeof ref.assetVersionId === 'string'
    ? [{ assetVersionId: ref.assetVersionId, ...(typeof ref.sourceNodeId === 'string' && ref.sourceNodeId ? { sourceNodeId: ref.sourceNodeId } : {}) }] : [])
  const memberRows = client.prepare('SELECT asset_id AS assetId, role FROM entity_assets WHERE entity_id = ? ORDER BY asset_id LIMIT ?')
    .all(args.entityId, MCP_LIMITS.members + 1) as McpToolResult<'entity_get'>['members']
  const result = {
    entityId: row.id, kind: row.kind, name: row.name, description: row.description, revision: row.revision,
    createdAt: row.createdAt, updatedAt: row.updatedAt, refs, members: [] as McpToolResult<'entity_get'>['members'], moreMembers: false, moreRefs: refRows.length > MCP_LIMITS.refs,
  }
  let used = jsonByteLength(result)
  for (const member of memberRows.slice(0, MCP_LIMITS.members)) {
    const size = jsonByteLength(member) + 1
    if (used + size > budgetOf('entity_get')) break
    result.members.push(member)
    used += size
  }
  result.moreMembers = result.members.length < memberRows.length
  return result
}

// -- RFC 0057 Phase 3: confirmed project memory ----------------------------------------------

/** Imported memory stays invisible to every agent until the author confirms it; a project without entries has nothing to hide. */
function memoryConfirmed(client: Db): boolean {
  const row = client.prepare(`SELECT (SELECT confirmed_at FROM memory_state WHERE id = 1) AS confirmedAt, EXISTS (SELECT 1 FROM memory_entries) AS hasEntries`)
    .get() as { confirmedAt: number | null; hasEntries: number }
  return row.confirmedAt !== null || !row.hasEntries
}

type MemoryKindValue = McpToolResult<'memory_get'>['kind']

function memoryList(client: Db, args: McpToolArgs<'memory_list'>): McpToolResult<'memory_list'> {
  if (!memoryConfirmed(client)) return { items: [] }
  // Only allowlisted columns, cut in SQL; author_quote_source and every local table stay unread
  const rows = client.prepare(`SELECT id, kind, substr(title, 1, ${MEMORY_LIMITS.title}) AS title, substr(statement, 1, ${MCP_LIMITS.previewChars}) AS statement,
      status, stale_reason IS NOT NULL AS stale
    FROM memory_entries WHERE status IN ('active', 'pinned', 'cold') AND id > ? ${args.kind ? 'AND kind = ?' : ''} ORDER BY id LIMIT ?`)
    .all(...[decodeCursor(args.cursor), ...(args.kind ? [args.kind] : []), args.limit + 1]) as { id: string; kind: MemoryKindValue; title: string; statement: string; status: 'active' | 'pinned' | 'cold'; stale: number }[]
  return page('memory_list', rows, args.limit, row => ({
    entryId: row.id, kind: row.kind, title: row.title, statement: row.statement, status: row.status, stale: !!row.stale,
  }), item => item.entryId)
}

/** The longest prefix of text, in whole code points, whose JSON string fits room bytes. */
function fitText(text: string, room: number): string {
  if (jsonByteLength(text) <= room) return text
  const chars = [...text]
  let low = 0
  let high = chars.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (jsonByteLength(chars.slice(0, mid).join('')) <= room) low = mid
    else high = mid - 1
  }
  return chars.slice(0, low).join('')
}

function memoryGet(client: Db, args: McpToolArgs<'memory_get'>): McpToolResult<'memory_get'> {
  const notFound = () => VisError.of('not_found', 'memory.entry_not_found', { entryId: args.entryId }, 'The memory entry does not exist')
  if (!memoryConfirmed(client)) throw notFound()
  const row = client.prepare(`SELECT id, kind, substr(title, 1, ${MEMORY_LIMITS.title}) AS title, substr(statement, 1, ${MEMORY_LIMITS.statement}) AS statement,
      substr(rationale, 1, ${MEMORY_LIMITS.rationale}) AS rationale, substr(author_quote, 1, ${MEMORY_LIMITS.quote}) AS authorQuote, rejected_options AS rejectedOptions,
      status, stale_reason IS NOT NULL AS stale
    FROM memory_entries WHERE id = ?`).get(args.entryId) as { id: string; kind: MemoryKindValue; title: string; statement: string; rationale: string; authorQuote: string | null;
      rejectedOptions: string; status: McpToolResult<'memory_get'>['status']; stale: number } | undefined
  if (!row) throw notFound()
  const anchorRows = client.prepare(`SELECT target_kind AS targetKind, substr(target_id, 1, 64) AS targetId, role,
      substr(json_extract(frozen, '$.label'), 1, ${MCP_LIMITS.labelChars}) AS label, stale_reason IS NOT NULL AS stale
    FROM memory_anchors WHERE entry_id = ? ORDER BY ordinal LIMIT ?`).all(args.entryId, MEMORY_LIMITS.anchors + 1) as
    { targetKind: McpToolResult<'memory_get'>['anchors'][number]['targetKind']; targetId: string; role: McpToolResult<'memory_get'>['anchors'][number]['role']; label: unknown; stale: number }[]
  let options: { label: string; reason: string }[] = []
  try {
    const parsed = JSON.parse(row.rejectedOptions) as unknown
    if (Array.isArray(parsed)) options = parsed.flatMap(option => option && typeof option.label === 'string' && typeof option.reason === 'string'
      ? [{ label: [...option.label].slice(0, MEMORY_LIMITS.optionLabel).join(''), reason: [...option.reason].slice(0, MEMORY_LIMITS.optionReason).join('') }] : [])
  } catch {
    // A stored value that is not JSON projects as no options; the package importer validates real ones
  }
  // Fixed fields first, then text in reading order, then whole options and anchors while they fit the budget
  const result: McpToolResult<'memory_get'> = {
    entryId: row.id, kind: row.kind, title: row.title, statement: '', rationale: '', rejectedOptions: [], status: row.status, stale: !!row.stale, anchors: [], truncated: false,
  }
  let used = jsonByteLength(result)
  const room = () => budgetOf('memory_get') - used
  for (const field of ['statement', 'rationale'] as const) {
    const text = fitText(row[field], room())
    if (text !== row[field]) result.truncated = true
    result[field] = text
    used += jsonByteLength(text) - 2
  }
  if (row.authorQuote !== null) {
    const quote = fitText(row.authorQuote, room() - jsonByteLength({ authorQuote: '' }))
    if (quote !== row.authorQuote) result.truncated = true
    if (quote) {
      result.authorQuote = quote
      used += jsonByteLength({ authorQuote: quote }) - 1
    }
  }
  for (const option of options.slice(0, MEMORY_LIMITS.rejectedOptions)) {
    const size = jsonByteLength(option) + 1
    if (size > room()) { result.truncated = true; break }
    result.rejectedOptions.push(option)
    used += size
  }
  if (options.length > result.rejectedOptions.length) result.truncated = true
  for (const anchor of anchorRows.slice(0, MEMORY_LIMITS.anchors)) {
    const item = { targetKind: anchor.targetKind, targetId: anchor.targetId, role: anchor.role, label: typeof anchor.label === 'string' ? anchor.label : '', stale: !!anchor.stale }
    const size = jsonByteLength(item) + 1
    if (size > room()) { result.truncated = true; break }
    result.anchors.push(item)
    used += size
  }
  if (anchorRows.length > result.anchors.length) result.truncated = true
  return result
}

/** A keyset page that also stops before the byte budget; the cursor is the last item that was returned. */
function page<R, T>(tool: McpToolName, rows: R[], limit: number, project: (row: R) => T, idOf: (item: T) => string): { items: T[]; nextCursor?: string } {
  const items: T[] = []
  let used = 0
  for (const row of rows.slice(0, limit)) {
    const item = project(row)
    const size = jsonByteLength(item) + 1
    if (items.length && used + size > budgetOf(tool)) break
    items.push(item)
    used += size
  }
  return { items, ...(items.length < rows.length ? { nextCursor: encodeCursor(idOf(items.at(-1)!)) } : {}) }
}

const READERS: { [T in BoundedReadTool]: (client: Db, args: McpToolArgs<T>) => McpToolResult<T> } = {
  nodes_list: nodesList,
  node_get: nodeGet,
  slot_read: slotRead,
  slot_history: slotHistory,
  changes_since: changesSince,
  assets_list: assetsList,
  asset_get: assetGet,
  entities_list: entitiesList,
  entity_get: entityGet,
  memory_list: memoryList,
  memory_get: memoryGet,
}
