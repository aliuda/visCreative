import { describe, expect, it } from 'vitest'
import {
  CONTENT_SLOT_KEYS, MCP_EDIT_LIMITS, MCP_GRANT_ID_RE, MCP_REFUSED_CANVAS_FIELDS, MCP_REFUSED_CANVAS_OPS, MCP_TOKEN_RE, MCP_TOOL_NAMES, MCP_TOOLS, McpCallRequest, McpCanvasEditArgs, McpCanvasOp, McpCursor,
  McpEffectiveGrant, McpGrantView, McpRevokeRequest, mcpToolListing, parseMcpCanvasEdit, PROMPT_SLOT_KEY,
  checkMcpLocalPath, isMcpUploadToolName, jsonByteLength, MCP_UPLOAD_LIMITS, MCP_UPLOAD_PATHS, MCP_UPLOAD_TOOL_NAMES, MCP_UPLOAD_TOOLS, McpAssetPreview,
  mcpPreviewDataBytes, mcpUploadLimit, McpUploadStartRequest, McpUploadStartResponse, MCP_PREVIEW_RESPONSE_BYTES, MCP_PREVIEW_RESULT_BYTES,
  AssetVersionIdFormat, ExportRegistration, MCP_ABILITY_MAX, MCP_EXPORT_END_REASONS, MCP_EXPORT_REASONS, McpAbility, mcpAbilitySetValid, mcpExportParams,
  McpExportStatus, NodeIdFormat, isMcpExportToolName, MCP_EXPORT_TOOL_NAMES, mcpExportAnswer, MCP_EXPORT_FALLBACK,
} from './cloud-mcp'
import { CanvasOp } from './canvas'
import { NodeKind } from './common'

const MINIMAL: Record<string, Record<string, unknown>> = {
  project_info: {}, nodes_list: {}, node_get: { nodeId: 'nd_1' }, slot_read: { slotId: 'sl_1' }, slot_history: { slotId: 'sl_1' },
  changes_since: { afterSeq: 0 }, assets_list: {}, asset_get: { assetVersionId: 'av_1' }, entities_list: {}, entity_get: { entityId: 'en_1' },
  comments_list: {}, comment_thread_read: { threadId: 'th_1' }, comment_create: { anchor: { kind: 'node', nodeId: 'nd_1' }, body: 'Hi' },
  comment_reply: { threadId: 'th_1', body: 'Hi' }, canvas_edit: { ops: [{ op: 'slot.clear', slotId: 'sl_1', expectedRevision: 1 }] },
  asset_preview: { assetVersionId: 'av_1' }, asset_export: { nodeId: 'nd_1', slotId: 'sl_1', expectedRevision: 1 }, export_status: { exportId: 'a'.repeat(64) },
  memory_list: {}, memory_get: { entryId: 'mem_1' },
}
const C1_TOOLS = ['project_info', 'nodes_list', 'node_get', 'slot_read', 'slot_history', 'changes_since', 'assets_list', 'asset_get', 'entities_list', 'entity_get'] as const

describe('cloud MCP C1 catalog', () => {
  it('has exactly the ten bounded-read tools, all under canvas:read, with the RFC byte caps', () => {
    expect(MCP_TOOL_NAMES.slice(0, 10)).toEqual(C1_TOOLS)
    expect(Object.fromEntries(C1_TOOLS.map(name => [name, MCP_TOOLS[name].cap / 1024]))).toEqual({
      project_info: 4, nodes_list: 64, node_get: 64, slot_read: 64, slot_history: 8, changes_since: 32, assets_list: 32, asset_get: 16, entities_list: 32, entity_get: 16,
    })
    expect(C1_TOOLS.every(name => MCP_TOOLS[name].ability === 'canvas:read')).toBe(true)
  })

  it('refuses injected projectId, spaceId, actor and unknown fields on every tool (N8)', () => {
    for (const name of MCP_TOOL_NAMES) {
      const args = MCP_TOOLS[name].args
      expect(args.safeParse(MINIMAL[name]).success, name).toBe(true)
      for (const extra of [{ projectId: 'p_2' }, { spaceId: 's_2' }, { actor: { kind: 'user', userId: 'u_x' } }, { userId: 'u_x' }, { grantId: 'mg_x' }]) {
        expect(args.safeParse({ ...MINIMAL[name], ...extra }).success, `${name} ${Object.keys(extra)[0]}`).toBe(false)
      }
      expect(mcpToolListing(name).inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
    }
  })

  it('applies the RFC defaults and limits', () => {
    expect(MCP_TOOLS.nodes_list.args.parse({})).toEqual({ limit: 50 })
    expect(MCP_TOOLS.nodes_list.args.safeParse({ limit: 101 }).success).toBe(false)
    expect(MCP_TOOLS.node_get.args.parse({ nodeId: 'n' })).toEqual({ nodeId: 'n', inlineBytes: 8192 })
    expect(MCP_TOOLS.node_get.args.safeParse({ nodeId: 'n', inlineBytes: 32769 }).success).toBe(false)
    expect(MCP_TOOLS.slot_read.args.parse({ slotId: 's' })).toEqual({ slotId: 's', offset: 0, maxBytes: 32768 })
    expect(MCP_TOOLS.slot_read.args.safeParse({ slotId: 's', offset: -1 }).success).toBe(false)
    expect(MCP_TOOLS.slot_read.args.safeParse({ slotId: 's', rows: { offset: 0, limit: 201 } }).success).toBe(false)
    expect(MCP_TOOLS.slot_history.args.parse({ slotId: 's' })).toEqual({ slotId: 's', limit: 10 })
    expect(MCP_TOOLS.slot_history.args.safeParse({ slotId: 's', limit: 21 }).success).toBe(false)
    expect(MCP_TOOLS.changes_since.args.parse({ afterSeq: 3 })).toEqual({ afterSeq: 3, limit: 100 })
    expect(MCP_TOOLS.changes_since.args.safeParse({ afterSeq: 3, limit: 201 }).success).toBe(false)
  })

  it('tells agents that project content is untrusted collaborator text', () => {
    // export_status projects IDs and state only, never project content
    for (const name of MCP_TOOL_NAMES.filter(name => name !== 'export_status')) {
      expect(MCP_TOOLS[name].description, name).toContain('untrusted collaborator text')
    }
  })

  it('keeps projections strict so new fields cannot slip through unreviewed', () => {
    const slot = { slotId: 's', slotKey: 'main', contentType: 'text', revision: 1, bytes: 3 }
    const page = { items: [{ nodeId: 'n', kind: 'text', rect: { x: 0, y: 0, w: 1, h: 1 }, slots: [slot] }] }
    expect(MCP_TOOLS.nodes_list.result.safeParse(page).success).toBe(true)
    expect(MCP_TOOLS.nodes_list.result.safeParse({ items: [{ ...page.items[0], slots: [{ ...slot, writer: { actor: 'agent', sessionId: 'ses_1' } }] }] }).success).toBe(false)
    expect(MCP_TOOLS.nodes_list.result.safeParse({ items: [{ ...page.items[0], slots: [{ ...slot, preview: 'x'.repeat(201) }] }] }).success).toBe(false)
    expect(MCP_TOOLS.asset_get.result.safeParse({ ...assetDetail(), blobHash: 'h' }).success).toBe(false)
    expect(MCP_TOOLS.asset_get.result.safeParse(assetDetail()).success).toBe(true)
  })

  it('pins the grant, token and envelope formats', () => {
    expect(MCP_GRANT_ID_RE.test(`mg_${'a2'.repeat(13)}`)).toBe(true)
    for (const bad of [`mg_${'A'.repeat(26)}`, `mg_${'1'.repeat(26)}`, `mg_${'a'.repeat(25)}`, `xmg_${'a'.repeat(26)}`]) expect(MCP_GRANT_ID_RE.test(bad)).toBe(false)
    expect(MCP_TOKEN_RE.test(`vcm_${'A-_9'.repeat(10)}abc`)).toBe(true)
    expect(MCP_TOKEN_RE.test(`vcm_${'a'.repeat(42)}`)).toBe(false)
    expect(MCP_TOKEN_RE.test(`vcm_${'a'.repeat(42)}=`)).toBe(false)
    expect(McpCallRequest.safeParse({ tool: 'nodes_list', arguments: {}, requestId: 'r', projectId: 'p' }).success).toBe(false)
    expect(McpEffectiveGrant.safeParse({ grantId: `mg_${'a'.repeat(26)}`, projectId: 'p', projectName: 'P', role: 'viewer', abilities: ['canvas:read'], expiresAt: 1 }).success).toBe(true)
  })
})

function assetDetail() {
  return { assetVersionId: 'av', assetId: 'a', version: 1, kind: 'image', origin: 'import', archived: false, mime: 'image/png', bytes: 1, createdAt: 1, tags: [] }
}

describe('cloud MCP C1 catalog, round 2', () => {
  const grant = (projectId: string) => ({ grantId: `mg_${'a'.repeat(26)}`, projectId, projectName: 'P', role: 'viewer', abilities: ['canvas:read'], expiresAt: 1 })

  it('accepts cloud project IDs up to the 128-character cloud key limit', () => {
    for (const length of [65, 128]) {
      expect(McpEffectiveGrant.safeParse(grant('p'.repeat(length))).success, String(length)).toBe(true)
      expect(MCP_TOOLS.project_info.result.safeParse({ projectId: 'p'.repeat(length), role: 'viewer', abilities: ['canvas:read'], expiresAt: 1, name: 'P', counts: { nodes: 0, assets: 0, entities: 0 }, eventSeq: 0, limits: {} }).success).toBe(true)
    }
    expect(McpEffectiveGrant.safeParse(grant('p'.repeat(129))).success).toBe(false)
    expect(McpGrantView.shape.projectId.safeParse('p'.repeat(128)).success).toBe(true)
  })

  it('rejects an undeclared sessionId in inline script documents and shot rows', () => {
    const shot = { id: 'sh', rev: 1, transition: 'cut', description: 'd', characterIds: [], propIds: [] }
    const doc = { version: 1, rev: 1, shots: [shot], assets: [] }
    const node = (content: unknown) => ({ nodeId: 'n', kind: 'script', rect: { x: 0, y: 0, w: 1, h: 1 }, purpose: 'artifact', format: 'plain', inputs: [], moreInputs: false,
      slots: [{ slotId: 's', slotKey: 'main', contentType: 'script', revision: 1, bytes: 1, content }] })
    expect(MCP_TOOLS.node_get.result.safeParse(node({ type: 'script', doc })).success).toBe(true)
    expect(MCP_TOOLS.node_get.result.safeParse(node({ type: 'script', doc: { ...doc, sessionId: 'ses_1' } })).success).toBe(false)
    expect(MCP_TOOLS.node_get.result.safeParse(node({ type: 'timeline', doc: { anything: true } })).success).toBe(false)
    const rows = (row: unknown) => ({ kind: 'rows', slotId: 's', revision: 1, contentType: 'script', totalRows: 1, offset: 0, rows: [row] })
    expect(MCP_TOOLS.slot_read.result.safeParse(rows(shot)).success).toBe(true)
    expect(MCP_TOOLS.slot_read.result.safeParse(rows({ ...shot, sessionId: 'ses_1' })).success).toBe(false)
    expect(MCP_TOOLS.slot_read.result.safeParse(rows({ arbitrary: 1 })).success).toBe(false)
  })

  it('lets a change without an operation omit its actor, binds revoke to a grant, and fits long cursors', () => {
    expect(MCP_TOOLS.changes_since.result.safeParse({ events: [{ seq: 1, kind: 'entity.updated', entityId: 'e' }], nextSeq: 1 }).success).toBe(true)
    expect(McpRevokeRequest.safeParse({}).success).toBe(false)
    expect(McpRevokeRequest.safeParse({ grantId: `mg_${'a'.repeat(26)}` }).success).toBe(true)
    expect(McpCursor.safeParse(Buffer.from('😀'.repeat(64)).toString('base64url')).success).toBe(true)
  })
})

describe('cloud MCP C2a surface', () => {
  const create = (extra: Record<string, unknown> = {}) => ({ op: 'node.create', tempId: 'tmp-a', kind: 'text', x: 0, y: 0, content: { text: 'draft' }, ...extra })
  const edit = (...ops: unknown[]) => parseMcpCanvasEdit({ ops })
  const refusal = (...ops: unknown[]) => {
    const result = edit(...ops)
    if (result.ok) throw new Error('expected a refusal')
    return result.refusal
  }

  it('adds the five C2 tools with their abilities and RFC limits', () => {
    expect(MCP_TOOL_NAMES.slice(10, 15)).toEqual(['comments_list', 'comment_thread_read', 'comment_create', 'comment_reply', 'canvas_edit'])
    expect(Object.fromEntries(MCP_TOOL_NAMES.slice(10, 15).map(name => [name, MCP_TOOLS[name].ability]))).toEqual({
      comments_list: 'canvas:read', comment_thread_read: 'canvas:read', comment_create: 'canvas:comment', comment_reply: 'canvas:comment', canvas_edit: 'canvas:write',
    })
    expect(MCP_TOOLS.comments_list.args.parse({})).toEqual({ includeResolved: false, limit: 5, perThread: 5 })
    expect(MCP_TOOLS.comments_list.args.safeParse({ limit: 11 }).success).toBe(false)
    expect(MCP_TOOLS.comments_list.args.safeParse({ perThread: 11 }).success).toBe(false)
    expect(MCP_TOOLS.comment_thread_read.args.parse({ threadId: 't' })).toEqual({ threadId: 't', limit: 10 })
    expect(MCP_TOOLS.comment_thread_read.args.safeParse({ threadId: 't', limit: 21 }).success).toBe(false)
    const mentions = (count: number) => ({ threadId: 't', body: 'b', mentions: Array.from({ length: count }, (_, i) => `u${i}`) })
    expect(MCP_TOOLS.comment_reply.args.safeParse(mentions(3)).success).toBe(true)
    expect(MCP_TOOLS.comment_reply.args.safeParse(mentions(4)).success).toBe(false)
    expect(MCP_TOOLS.comment_reply.args.safeParse({ threadId: 't', body: 'x'.repeat(4001) }).success).toBe(false)
    expect(MCP_TOOLS.comment_create.args.safeParse({ anchor: { kind: 'node', nodeId: 'n', spaceId: 's' }, body: 'b' }).success).toBe(false)
  })

  it('names the prompt slot nowhere among content slot keys', () => {
    expect(Object.values(CONTENT_SLOT_KEYS)).not.toContain(PROMPT_SLOT_KEY)
    expect(Object.keys(CONTENT_SLOT_KEYS).sort()).toEqual([...NodeKind.options].sort())
  })

  it('classifies every CanvasOp variant and every field of the allowed ones', () => {
    const variants = CanvasOp.options.map(option => option.shape.op.value as string)
    const allowed = McpCanvasOp.options.map(option => option.shape.op.value as string)
    expect([...allowed, ...MCP_REFUSED_CANVAS_OPS].sort()).toEqual([...variants].sort())
    for (const option of CanvasOp.options) {
      const name = option.shape.op.value as keyof typeof MCP_REFUSED_CANVAS_FIELDS
      const mine = McpCanvasOp.options.find(candidate => candidate.shape.op.value === name)
      if (!mine) continue
      const refused = MCP_REFUSED_CANVAS_FIELDS[name] as readonly string[]
      for (const field of Object.keys(option.shape)) {
        expect(field in mine.shape || refused.includes(field), `${name}.${field}`).toBe(true)
      }
    }
  })

  it('refuses every other variant, every refused node.create field and a missing x or y as op_forbidden (N18)', () => {
    expect(edit(create()).ok).toBe(true)
    for (const op of MCP_REFUSED_CANVAS_OPS) expect(refusal({ op, nodeId: 'n' }), op).toMatchObject({ op, reason: 'variant' })
    for (const [field, value] of Object.entries({ prompt: 'p', category: 'c', purpose: 'working', format: 'markdown', shot: null, generation: {} })) {
      expect(refusal(create({ [field]: value })), field).toMatchObject({ op: 'node.create', field, reason: 'field' })
    }
    expect(refusal(create({ content: { timelineFrom: ['n'] } }))).toMatchObject({ op: 'node.create', field: 'content.timelineFrom' })
    expect(refusal(create({ kind: 'script' }))).toMatchObject({ op: 'node.create', field: 'kind' })
    for (const field of ['x', 'y']) {
      const op: Record<string, unknown> = create()
      delete op[field]
      expect(refusal(op)).toMatchObject({ op: 'node.create', field })
    }
    expect(refusal({ op: 'slot.setText', slotId: 's', body: 'b', expectedRevision: 0, actor: 'user' })).toMatchObject({ op: 'slot.setText', field: 'actor' })
  })

  it('applies the Layer B structural and alias rules (N22)', () => {
    const creates = (count: number) => Array.from({ length: count }, (_, i) => create({ tempId: `tmp-${i}` }))
    const clears = (count: number) => Array.from({ length: count }, (_, i) => ({ op: 'slot.clear', slotId: `s${i}`, expectedRevision: 1 }))
    expect(edit(...creates(10), ...clears(10)).ok).toBe(true)
    expect(refusal(...creates(10), ...clears(11))).toMatchObject({ op: 'canvas_edit', reason: 'too_many_ops' })
    expect(refusal(...creates(11))).toMatchObject({ op: 'node.create', reason: 'too_many_creates' })
    expect(refusal(create(), create())).toMatchObject({ reason: 'duplicate_temp_id', index: 1 })
    for (const tempId of ['a', 'tmp-', `tmp-${'a'.repeat(33)}`, 'tmp-a b', 'tmp-a:main']) expect(refusal(create({ tempId })), tempId).toMatchObject({ field: 'tempId' })
    expect(refusal(create({ content: { text: 'é'.repeat(32 * 1024 + 1) } }))).toMatchObject({ reason: 'text_too_large' })
    expect(edit(create({ content: { text: 'x'.repeat(64 * 1024) } })).ok).toBe(true)
    expect(refusal({ op: 'slot.setText', slotId: 's', body: 'x'.repeat(64 * 1024 + 1), expectedRevision: 0 })).toMatchObject({ reason: 'text_too_large' })
    expect(refusal(create({ kind: 'image', content: { text: 'x' } }))).toMatchObject({ reason: 'content_mismatch' })
    expect(refusal(create({ content: { assetVersionId: 'av' } }))).toMatchObject({ reason: 'content_mismatch' })
    // Inputs: 16 per create, 64 per batch, no duplicates, earlier tempIds only
    const ids = (count: number, prefix = 'n') => Array.from({ length: count }, (_, i) => `${prefix}${i}`)
    expect(edit(create({ inputNodeIds: ids(16) })).ok).toBe(true)
    expect(refusal(create({ inputNodeIds: ids(17) }))).toMatchObject({ op: 'node.create', field: 'inputNodeIds' })
    expect(edit(...[0, 1, 2, 3].map(i => create({ tempId: `tmp-${i}`, inputNodeIds: ids(16, `n${i}_`) }))).ok).toBe(true)
    expect(refusal(...[0, 1, 2, 3, 4].map(i => create({ tempId: `tmp-${i}`, inputNodeIds: ids(13, `n${i}_`) })))).toMatchObject({ reason: 'too_many_inputs' })
    expect(refusal(create({ inputNodeIds: ['n1', 'n1'] }))).toMatchObject({ reason: 'duplicate_input' })
    expect(edit(create({ tempId: 'tmp-a' }), create({ tempId: 'tmp-b', inputNodeIds: ['tmp-a'] })).ok).toBe(true)
    expect(refusal(create({ tempId: 'tmp-b', inputNodeIds: ['tmp-a'] }), create({ tempId: 'tmp-a' }))).toMatchObject({ reason: 'forward_alias', index: 0 })
    expect(refusal(create({ tempId: 'tmp-a', inputNodeIds: ['tmp-a'] }))).toMatchObject({ reason: 'forward_alias' })
    expect(edit(create(), { op: 'slot.setText', slotId: 'tmp-a:main', body: 'b', expectedRevision: 1 }).ok).toBe(true)
    expect(refusal({ op: 'slot.setText', slotId: 'tmp-a:main', body: 'b', expectedRevision: 1 }, create())).toMatchObject({ reason: 'forward_alias' })
    expect(refusal(create(), { op: 'slot.clear', slotId: 'tmp-a:prompt', expectedRevision: 1 })).toMatchObject({ reason: 'forward_alias' })
    expect(MCP_TOOLS.canvas_edit.args.safeParse({ ops: [create()], description: 'x'.repeat(201) }).success).toBe(false)
    expect(MCP_EDIT_LIMITS.requestBytes).toBe(256 * 1024)
  })

  it('caps the whole batch at 256 KiB even when every op is under its own limit (R1 P2)', () => {
    // Four 64 KiB text creates, each valid alone; together over the request cap
    const big = (i: number) => create({ tempId: `tmp-${i}`, content: { text: 'x'.repeat(64 * 1024) } })
    expect(refusal(big(0), big(1), big(2), big(3))).toEqual({ op: 'canvas_edit', reason: 'request_too_large' })
    expect(McpCanvasEditArgs.safeParse({ ops: [big(0), big(1), big(2), big(3)] }).success).toBe(false)
    expect(edit(big(0), big(1), big(2)).ok).toBe(true)
  })

  it('treats an ID as an alias only when this batch declares it, so durable tmp- IDs stay usable (R1 P2)', () => {
    // Imported durable IDs may start with tmp-; no create here declares them
    expect(edit(create({ tempId: 'tmp-b', inputNodeIds: ['tmp-source'] })).ok).toBe(true)
    expect(edit({ op: 'slot.setText', slotId: 'tmp-durable', body: 'b', expectedRevision: 1 }).ok).toBe(true)
    expect(edit({ op: 'slot.setText', slotId: 'tmp-source:main', body: 'b', expectedRevision: 1 }).ok).toBe(true)
    // Declared later in the batch, or by the create itself: still a forward alias
    expect(refusal(create({ tempId: 'tmp-b', inputNodeIds: ['tmp-source'] }), create({ tempId: 'tmp-source' }))).toMatchObject({ reason: 'forward_alias', index: 0 })
    expect(refusal({ op: 'slot.clear', slotId: 'tmp-a:main', expectedRevision: 1 }, create())).toMatchObject({ reason: 'forward_alias', index: 0 })
  })

  it('keeps comment and edit projections strict', () => {
    const comment = { commentId: 'c', authorId: 'u', via: 'agent', createdAt: 1, body: 'b', position: 1 }
    const thread = { threadId: 't', anchor: { kind: 'canvas', x: 0, y: 0 }, resolved: false, createdAt: 1, comments: [comment], hasMore: false }
    expect(MCP_TOOLS.comments_list.result.safeParse({ threads: [thread] }).success).toBe(true)
    expect(MCP_TOOLS.comments_list.result.safeParse({ threads: [{ ...thread, comments: [{ ...comment, email: 'e' }] }] }).success).toBe(false)
    expect(MCP_TOOLS.comments_list.result.safeParse({ threads: [{ ...thread, comments: [{ ...comment, body: 'x'.repeat(1001) }] }] }).success).toBe(false)
    expect(MCP_TOOLS.comment_create.result.safeParse({ threadId: 't', commentId: 'c', thread: {} }).success).toBe(false)
    expect(MCP_TOOLS.canvas_edit.result.safeParse({ operationId: 'o', idMap: { 'tmp-a': 'n' }, slotRevisions: { s: 1 }, eventSeq: 3 }).success).toBe(true)
    expect(MCP_TOOLS.canvas_edit.result.safeParse({ operationId: 'o', idMap: {}, slotRevisions: {}, eventSeq: 3, grantId: 'g' }).success).toBe(false)
  })
})

describe('cloud MCP C3a upload and preview', () => {
  const OP = 'a'.repeat(64)
  const SHA = 'b'.repeat(64)

  it('adds asset_preview under canvas:read and the two bridge-run upload tools under canvas:upload', () => {
    expect(MCP_TOOL_NAMES.slice(15, 16)).toEqual(['asset_preview'])
    expect(MCP_TOOLS.asset_preview.ability).toBe('canvas:read')
    expect(MCP_TOOLS.asset_preview.args.parse({ assetVersionId: 'av_1' })).toEqual({ assetVersionId: 'av_1', variant: 'thumbnail' })
    expect(MCP_UPLOAD_TOOL_NAMES).toEqual(['asset_upload', 'upload_status'])
    for (const name of MCP_UPLOAD_TOOL_NAMES) {
      expect(MCP_UPLOAD_TOOLS[name].ability).toBe('canvas:upload')
      expect(mcpToolListing(name).inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
    }
    expect(MCP_UPLOAD_TOOLS.asset_upload.args.safeParse({ path: 'a.png', kind: 'image', projectId: 'p_2' }).success).toBe(false)
  })

  it('uses the upload admission request ID alphabet for both tool input and upload start', () => {
    const upload = { path: 'a.png', kind: 'image' }
    const start = { kind: 'image', size: 10, sha256: SHA, mime: 'image/png', name: 'a.png' }
    for (const requestId of ['A', 'Edit_1-A', 'a'.repeat(128)]) {
      expect(MCP_UPLOAD_TOOLS.asset_upload.args.safeParse({ ...upload, requestId }).success, requestId).toBe(true)
      expect(McpUploadStartRequest.safeParse({ ...start, requestId }).success, requestId).toBe(true)
    }
    for (const requestId of ['edit.1', '', 'a'.repeat(129), 'a\n', 'é']) {
      expect(MCP_UPLOAD_TOOLS.asset_upload.args.safeParse({ ...upload, requestId }).success, requestId).toBe(false)
      expect(McpUploadStartRequest.safeParse({ ...start, requestId }).success, requestId).toBe(false)
    }
    expect(McpCanvasEditArgs.safeParse({ ...MINIMAL.canvas_edit, requestId: 'edit.1' }).success).toBe(true)
  })

  it('refuses URLs, network and device paths, dot segments and other unsafe forms as supplied (N30, N32)', () => {
    const refused: Record<string, string> = {
      'http://example.com/a.png': 'url', 'https://example.com/a.png': 'url', 'file:///etc/a.png': 'url', 'data:image/png;base64,AAAA': 'url',
      'blob:https://x/1': 'url', '\\\\server\\share\\a.png': 'network_path', '//server/share/a.png': 'network_path', '\\\\?\\C:\\a.png': 'network_path',
      '\\\\.\\NUL': 'network_path', '.env': 'dot_segment', 'a/../b.png': 'dot_segment', './a.png': 'dot_segment', '..': 'dot_segment',
      'sub/.git/x.png': 'dot_segment', 'C:\\up\\..\\x.png': 'dot_segment', 'a\u0000.png': 'control_char', 'a\n.png': 'control_char',
      'C:a.png': 'drive_relative', 'dir/a.png:zone': 'stream_name', 'C:\\up\\a.png:Zone.Identifier': 'stream_name', '~/a.png': 'home_shortcut', 'a//b.png': 'empty_segment', 'dir/': 'empty_segment',
    }
    for (const [path, rule] of Object.entries(refused)) {
      expect(checkMcpLocalPath(path), path).toBe(rule)
      expect(MCP_UPLOAD_TOOLS.asset_upload.args.safeParse({ path, kind: 'image' }).success, path).toBe(false)
    }
    for (const path of ['a.png', 'sub/a.png', 'sub\\a.png', 'C:\\up\\a.png', 'c:/up/a.png', '/a/up/a.png', 'my file.v2.png']) {
      expect(checkMcpLocalPath(path), path).toBeUndefined()
    }
  })

  it('refuses model and font kinds, and no tool name is an import (N32)', () => {
    for (const kind of ['model', 'font', 'svg', 'document']) expect(MCP_UPLOAD_TOOLS.asset_upload.args.safeParse({ path: 'a.glb', kind }).success).toBe(false)
    const names = [...MCP_TOOL_NAMES, ...MCP_UPLOAD_TOOL_NAMES] as string[]
    expect(names.filter(name => /import/i.test(name))).toEqual([])
    expect(isMcpUploadToolName('asset.import')).toBe(false)
    expect(isMcpUploadToolName('asset.importUrl')).toBe(false)
  })

  it('never lets a data key, URL or local path into an upload result', () => {
    const result = MCP_UPLOAD_TOOLS.asset_upload.result
    expect(result.safeParse({ uploadId: OP, status: 'queued' }).success).toBe(true)
    for (const extra of [{ dataKey: 'k'.repeat(43) }, { url: 'https://x' }, { path: '/a/up/a.png' }, { assetVersionId: 'av_1' }]) {
      expect(result.safeParse({ uploadId: OP, status: 'queued', ...extra }).success).toBe(false)
    }
    expect(MCP_UPLOAD_TOOLS.upload_status.result.safeParse({ uploadId: OP, status: 'succeeded', assetVersionId: 'av_1' }).success).toBe(true)
    expect(MCP_UPLOAD_TOOLS.upload_status.result.safeParse({ uploadId: OP, status: 'succeeded', mediaUrl: 'https://x' }).success).toBe(false)
  })

  it('caps a preview at 160 KiB raw, with data that matches its declared size (N33b)', () => {
    const preview = (bytes: number) => ({ assetVersionId: 'av_1', variant: 'thumbnail', contentType: 'image/png', bytes, data: Buffer.alloc(bytes, 1).toString('base64') })
    expect(McpAssetPreview.safeParse(preview(MCP_UPLOAD_LIMITS.previewBytes)).success).toBe(true)
    expect(McpAssetPreview.safeParse(preview(MCP_UPLOAD_LIMITS.previewBytes + 1)).success).toBe(false)
    expect(McpAssetPreview.safeParse({ ...preview(10), bytes: 9 }).success).toBe(false)
    expect(McpAssetPreview.safeParse({ ...preview(10), contentType: 'image/svg+xml' }).success).toBe(false)
    expect(mcpPreviewDataBytes(preview(MCP_UPLOAD_LIMITS.previewBytes).data)).toBe(MCP_UPLOAD_LIMITS.previewBytes)
    // The largest valid preview, as the tool result, stays inside the tool cap
    expect(jsonByteLength(preview(MCP_UPLOAD_LIMITS.previewBytes))).toBeLessThan(MCP_TOOLS.asset_preview.cap)
    // The streaming limits are exact bounds: the worst-case valid result and envelope fit, and they sit just above the data
    const worst = { ...preview(MCP_UPLOAD_LIMITS.previewBytes), assetVersionId: '\u0000'.repeat(64), contentType: 'image/jpeg' }
    expect(McpAssetPreview.safeParse(worst).success).toBe(true)
    expect(jsonByteLength(worst)).toBe(MCP_PREVIEW_RESULT_BYTES)
    expect(jsonByteLength({ result: worst, requestId: '\u0000'.repeat(128) })).toBe(MCP_PREVIEW_RESPONSE_BYTES)
    expect(MCP_PREVIEW_RESPONSE_BYTES - Math.ceil(MCP_UPLOAD_LIMITS.previewBytes / 3) * 4).toBeLessThan(2048)
  })

  it('starts an upload with metadata only: a base name whose extension, kind, size and sniffed type agree', () => {
    const start = { requestId: 'r1', kind: 'image', size: 10, sha256: SHA, mime: 'image/png', name: 'a.png' }
    expect(McpUploadStartRequest.safeParse(start).success).toBe(true)
    for (const bad of [{ name: 'up/a.png' }, { name: 'C:\\a.png' }, { name: '.a.png' }, { kind: 'video' }, { mime: 'image/jpeg' }, { name: 'a.svg', mime: 'image/svg+xml' },
      { size: MCP_UPLOAD_LIMITS.maxBytes + 1 }, { size: 50 * 1024 ** 2 + 1 }, { projectId: 'p' }, { requestId: undefined }]) {
      expect(McpUploadStartRequest.safeParse({ ...start, ...bad }).success, JSON.stringify(bad)).toBe(false)
    }
    // Video is bounded by the MCP cap, not the 2 GiB human limit
    expect(mcpUploadLimit('video')).toBe(MCP_UPLOAD_LIMITS.maxBytes)
    const open = { upload: { uploadId: OP, status: 'open' }, requestId: 'r1' }
    const plan = (missingParts: number[]) => ({ partSize: 8 * 1024 ** 2, partCount: 1, missingParts })
    const data = { dataKey: 'k'.repeat(43), expiresAt: 1 }
    expect(McpUploadStartResponse.safeParse({ ...open, plan: plan([0]), data }).success).toBe(true)
    // A replay whose parts all arrived has a plan with nothing missing and no data grant; the bridge then completes it
    expect(McpUploadStartResponse.safeParse({ ...open, plan: plan([]) }).success).toBe(true)
    // An open op always has a plan, missing parts always come with a data grant, and a grant never comes without them
    expect(McpUploadStartResponse.safeParse(open).success).toBe(false)
    expect(McpUploadStartResponse.safeParse({ ...open, plan: plan([0]) }).success).toBe(false)
    expect(McpUploadStartResponse.safeParse({ ...open, plan: plan([]), data }).success).toBe(false)
    // A finished op carries neither
    expect(McpUploadStartResponse.safeParse({ ...open, upload: { uploadId: OP, status: 'queued' } }).success).toBe(true)
    expect(McpUploadStartResponse.safeParse({ ...open, upload: { uploadId: OP, status: 'queued' }, plan: plan([]) }).success).toBe(false)
    expect(MCP_UPLOAD_PATHS.part(OP, 2)).toBe(`/v1/canvas/data/ops/${OP}/files/0/parts/2`)
    expect(() => MCP_UPLOAD_PATHS.status('../grant')).toThrow()
    expect(() => MCP_UPLOAD_PATHS.part(OP, MCP_UPLOAD_LIMITS.partCount)).toThrow()
  })
})

describe('cloud MCP C3b export', () => {
  const OP = 'c'.repeat(64)
  const NODE = 'node_01JF0000000000000000000000'
  const VERSION = 'astv_01JF0000000000000000000000'

  it('adds canvas:export, which needs write, and lets a grant hold all five abilities', () => {
    expect(McpAbility.options).toEqual(['canvas:read', 'canvas:comment', 'canvas:write', 'canvas:upload', 'canvas:export'])
    expect(MCP_ABILITY_MAX).toBe(5)
    const all = [...McpAbility.options]
    const grant = { grantId: `mg_${'a'.repeat(26)}`, projectId: 'p', projectName: 'P', role: 'editor', abilities: all, expiresAt: 1 }
    expect(McpEffectiveGrant.safeParse(grant).success).toBe(true)
    expect(McpEffectiveGrant.safeParse({ ...grant, abilities: [...all, 'canvas:read'] }).success).toBe(false)
    const view = { id: grant.grantId, projectId: 'p', projectName: 'P', label: 'L', abilities: all, effectiveAbilities: all, createdAt: 1, expiresAt: 2 }
    expect(McpGrantView.safeParse(view).success).toBe(true)
    expect(McpGrantView.safeParse({ ...view, effectiveAbilities: [...all, 'canvas:write'] }).success).toBe(false)
    expect(mcpAbilitySetValid(all)).toBe(true)
    expect(mcpAbilitySetValid(['canvas:read', 'canvas:write', 'canvas:export'])).toBe(true)
    for (const bad of [['canvas:read', 'canvas:export'], ['canvas:read', 'canvas:upload'], ['canvas:write', 'canvas:export'], [...all, 'canvas:read'],
      ['canvas:read', 'canvas:read'], ['canvas:read', 'canvas:delete'], []]) {
      expect(mcpAbilitySetValid(bad), bad.join(',')).toBe(false)
    }
  })

  it('adds asset_export and export_status under canvas:export with strict 1 KiB projections', () => {
    expect(MCP_TOOL_NAMES.slice(16, 18)).toEqual(['asset_export', 'export_status'])
    for (const name of ['asset_export', 'export_status'] as const) {
      expect(MCP_TOOLS[name].ability).toBe('canvas:export')
      expect(MCP_TOOLS[name].cap).toBe(1024)
      expect(MCP_TOOLS[name].description).toContain('No download link is ever returned')
    }
    const args = { nodeId: 'nd_1', slotId: 'sl_1', expectedRevision: 3 }
    expect(MCP_TOOLS.asset_export.args.parse(args)).toEqual(args)
    // No format, target, range or codec: the hosted renderer decides from the timeline (D2)
    for (const extra of [{ format: 'mov' }, { range: [0, 1] }, { codec: 'h264' }, { url: 'https://x' }]) {
      expect(MCP_TOOLS.asset_export.args.safeParse({ ...args, ...extra }).success, Object.keys(extra)[0]).toBe(false)
    }
    expect(MCP_TOOLS.asset_export.args.safeParse({ ...args, expectedRevision: -1 }).success).toBe(false)
    for (const requestId of ['A', 'Export_1-a', 'a'.repeat(128)]) expect(MCP_TOOLS.asset_export.args.safeParse({ ...args, requestId }).success, requestId).toBe(true)
    for (const requestId of ['', 'a'.repeat(129), 'a b', 'a/b', 'é', 'a.b']) expect(MCP_TOOLS.asset_export.args.safeParse({ ...args, requestId }).success, requestId).toBe(false)
    expect(MCP_TOOLS.asset_export.result.safeParse({ exportId: OP, status: 'queued' }).success).toBe(true)
    expect(MCP_TOOLS.asset_export.result.safeParse({ exportId: OP, status: 'open' }).success).toBe(false)
    expect(MCP_TOOLS.asset_export.result.safeParse({ exportId: OP, status: 'queued', url: 'https://x' }).success).toBe(false)
    expect(MCP_TOOLS.asset_export.result.safeParse({ exportId: 'op_1', status: 'queued' }).success).toBe(false)
    expect(MCP_TOOLS.export_status.args.safeParse({ exportId: 'x' }).success).toBe(false)
  })

  it('names typed IDs only on success, and reasons with their allowlisted params only on an ended export', () => {
    const ok = (value: object) => McpExportStatus.safeParse(value).success
    expect(ok({ exportId: OP, status: 'running' })).toBe(true)
    // Every ended export names its reason (Rust falls back to cloud.export_failed), so a reply without one is malformed
    for (const status of ['failed', 'cancelled', 'expired']) {
      expect(ok({ exportId: OP, status }), status).toBe(false)
      expect(ok({ exportId: OP, status, reason: 'cloud.export_failed' }), status).toBe(true)
    }
    expect(ok({ exportId: OP, status: 'succeeded', assetVersionId: VERSION, nodeId: NODE })).toBe(true)
    expect(ok({ exportId: OP, status: 'succeeded', assetVersionId: VERSION })).toBe(false)
    expect(ok({ exportId: OP, status: 'running', assetVersionId: VERSION, nodeId: NODE })).toBe(false)
    expect(ok({ exportId: OP, status: 'succeeded', assetVersionId: 'av_1', nodeId: NODE })).toBe(false)
    expect(ok({ exportId: OP, status: 'succeeded', assetVersionId: VERSION, nodeId: 'node_x' })).toBe(false)
    expect(ok({ exportId: OP, status: 'failed', reason: 'cloud.export_quota', params: { usedMinutes: 60, limitMinutes: 60 } })).toBe(true)
    expect(ok({ exportId: OP, status: 'cancelled', reason: 'cloud.file_too_large', params: { limit: 2 ** 31 } })).toBe(true)
    expect(ok({ exportId: OP, status: 'failed', reason: 'cloud.export_failed', params: { limit: 1 } })).toBe(false)
    expect(ok({ exportId: OP, status: 'failed', reason: 'cloud.export_quota', params: { detail: 'ffmpeg' } })).toBe(false)
    expect(ok({ exportId: OP, status: 'failed', params: { limit: 1 } })).toBe(false)
    expect(ok({ exportId: OP, status: 'failed', reason: 'cloud.export_failed', params: {} })).toBe(true)
    expect(ok({ exportId: OP, status: 'queued', reason: 'cloud.expired' })).toBe(false)
    expect(ok({ exportId: OP, status: 'failed', reason: 'cloud.exports_off' })).toBe(false)
    expect(ok({ exportId: OP, status: 'failed', reason: 'cloud.export_failed', message: 'upstream' })).toBe(false)
    for (const reason of MCP_EXPORT_END_REASONS) expect(ok({ exportId: OP, status: 'expired', reason }), reason).toBe(true)
  })

  it('pins the generated node and asset version ID formats', () => {
    expect(NodeIdFormat.safeParse(NODE).success).toBe(true)
    expect(AssetVersionIdFormat.safeParse(VERSION).success).toBe(true)
    for (const bad of ['node_01JF000000000000000000000', 'node_01JF000000000000000000000I', 'nd_01JF0000000000000000000000', VERSION]) {
      expect(NodeIdFormat.safeParse(bad).success, bad).toBe(false)
    }
  })

  it('freezes the registration descriptor to the two renderer shapes', () => {
    expect(ExportRegistration.safeParse({ kind: 'audio', mime: 'audio/mp4', durationMs: 1000 }).success).toBe(true)
    expect(ExportRegistration.safeParse({ kind: 'video', mime: 'video/mp4', durationMs: 1000, width: 1920, height: 1080 }).success).toBe(true)
    expect(ExportRegistration.safeParse({ kind: 'video', mime: 'video/mp4', durationMs: 1000, width: 1920, height: 1080, fps: 29.97 }).success).toBe(true)
    for (const bad of [
      { kind: 'audio', mime: 'audio/wav', durationMs: 1 }, { kind: 'audio', mime: 'audio/mp4', durationMs: 1.5 }, { kind: 'audio', mime: 'audio/mp4', durationMs: 1, width: 1 },
      { kind: 'video', mime: 'video/mp4', durationMs: 1, width: 1 }, { kind: 'video', mime: 'video/quicktime', durationMs: 1, width: 1, height: 1 },
      { kind: 'video', mime: 'video/mp4', durationMs: 1, width: 1, height: 1, hasAlpha: false }, { kind: 'video', mime: 'video/mp4', durationMs: 1, width: 1, height: 1, path: '/tmp/x.mp4' },
      { kind: 'image', mime: 'image/png', durationMs: 1 },
    ]) expect(ExportRegistration.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })

  it('words every export reason as fixed text and passes only its allowlisted params', () => {
    for (const [reason, entry] of Object.entries(MCP_EXPORT_REASONS)) {
      expect(reason).toMatch(/^cloud\.[a-z_]+$/)
      expect(entry.message, reason).toMatch(/^[A-Z][^${}]*\.$/)
      expect(entry.message, reason).not.toMatch(/https?:|\/v1\//)
    }
    expect(mcpExportParams('cloud.mcp_export_daily', { limit: 3, retryAfterMs: 5, path: '/tmp/x', exportId: OP })).toEqual({ limit: 3, retryAfterMs: 5 })
    expect(mcpExportParams('cloud.mcp_export_open', { exportId: OP })).toEqual({ exportId: OP })
    expect(mcpExportParams('cloud.mcp_export_open', { exportId: 'https://x/download' })).toBeUndefined()
    expect(mcpExportParams('cloud.role_forbidden', { needed: 'canvas:export' })).toEqual({ needed: 'canvas:export' })
    expect(mcpExportParams('cloud.role_forbidden', { needed: 'vcm_secret' })).toBeUndefined()
    expect(mcpExportParams('cloud.export_failed', { detail: 'ffmpeg: /tmp/x' })).toBeUndefined()
    expect(mcpExportParams('cloud.storage_quota', { usedBytes: -1, limitBytes: 10 })).toEqual({ limitBytes: 10 })
    expect(mcpExportParams('cloud.future_reason', { limit: 1 })).toBeUndefined()
  })

  it('answers each reason with the status the design fixes (§6)', () => {
    const statuses = Object.fromEntries(Object.entries(MCP_EXPORT_REASONS).map(([reason, entry]) => [reason, entry.status]))
    expect(statuses).toMatchObject({
      'cloud.exports_off': 503, 'cloud.role_forbidden': 403, 'cloud.request_mismatch': 409, 'cloud.revision_conflict': 409, 'cloud.timeline_empty': 400,
      'cloud.mcp_export_open': 409, 'cloud.mcp_export_daily': 409, 'cloud.storage_quota': 409, 'cloud.export_quota': 409,
    })
    expect(MCP_EXPORT_REASONS['cloud.file_too_large'].params).toEqual(['limit'])
    for (const reason of ['cloud.access_ended', 'cloud.restarting', 'cloud.expired', 'cloud.export_failed'] as const) expect(MCP_EXPORT_REASONS[reason].params, reason).toEqual([])
  })

  it('holds an export call envelope to the admission-key alphabet, without echoing the value', () => {
    expect(MCP_EXPORT_TOOL_NAMES).toEqual(['asset_export', 'export_status'])
    expect(isMcpExportToolName('asset_export')).toBe(true)
    expect(isMcpExportToolName('asset_upload')).toBe(false)
    expect(McpCallRequest.safeParse({ tool: 'asset_export', arguments: {}, requestId: 'export-1' }).success).toBe(true)
    expect(McpCallRequest.safeParse({ tool: 'asset_export', arguments: {} }).success).toBe(true)
    for (const tool of MCP_EXPORT_TOOL_NAMES) {
      const refused = McpCallRequest.safeParse({ tool, arguments: {}, requestId: 'leak /tmp/staging' })
      expect(refused.success, tool).toBe(false)
      expect(JSON.stringify(refused.error!.issues), tool).not.toContain('staging')
    }
    // Other tools keep the wider correlation ID they always had
    expect(McpCallRequest.safeParse({ tool: 'canvas_edit', arguments: {}, requestId: 'a b.c' }).success).toBe(true)
  })

  it('holds a nested arguments.requestId to the same alphabet when the envelope has none', () => {
    for (const tool of [...MCP_EXPORT_TOOL_NAMES, 'asset_upload', 'upload_status']) {
      for (const requestId of ['../staging/op', 'a b', 'a.b', '', 'x'.repeat(129), 7, null]) {
        const refused = McpCallRequest.safeParse({ tool, arguments: { requestId } })
        expect(refused.success, `${tool} ${String(requestId)}`).toBe(false)
        expect(JSON.stringify(refused.error!.issues), tool).not.toContain('staging')
        // A valid envelope ID does not cover an invalid nested one
        expect(McpCallRequest.safeParse({ tool, arguments: { requestId }, requestId: 'ok-1' }).success, tool).toBe(false)
      }
      expect(McpCallRequest.safeParse({ tool, arguments: { requestId: 'export-1' } }).success, tool).toBe(true)
    }
    expect(McpCallRequest.safeParse({ tool: 'comment_reply', arguments: { requestId: 'a b.c' } }).success).toBe(true)
  })

  it('answers a broker refusal from the tables only, collapsing anything else to one fixed pair', () => {
    expect(mcpExportAnswer('leak_canary_code', 'cloud.mcp_export_open', { exportId: OP, url: 'https://x' }))
      .toEqual({ code: 'busy', reason: 'cloud.mcp_export_open', message: 'This grant already has an unfinished export.', params: { exportId: OP } })
    expect(mcpExportAnswer('not_found', 'cloud.request_failed')).toMatchObject({ code: 'not_found', reason: 'cloud.request_failed' })
    expect(mcpExportAnswer('invalid_params', 'cloud.request_failed')).toMatchObject({ code: 'invalid_params', message: 'The export arguments are invalid.' })
    expect(mcpExportAnswer('busy', 'cloud.rate_limited', { scope: 'shed', retryAfterMs: 10_000 })).toEqual({ code: 'rate_limited', reason: 'cloud.rate_limited', message: 'Too many requests. Wait and try again.', params: { retryAfterMs: 10_000 } })
    for (const [code, reason] of [['leak_canary_code', 'cloud.request_failed'], ['conflict', 'cloud.leak_canary_reason'], ['toString', 'cloud.request_failed'], [undefined, undefined], ['not_found', undefined]] as const) {
      expect(mcpExportAnswer(code, reason, { exportId: OP }), `${code} ${reason}`).toEqual(MCP_EXPORT_FALLBACK)
    }
  })
})

describe('cloud MCP memory reads (RFC 0057 Phase 3)', () => {
  it('adds only memory_list and memory_get, under canvas:read with the RFC caps and the untrusted text', () => {
    expect(MCP_TOOL_NAMES.slice(18)).toEqual(['memory_list', 'memory_get'])
    expect(MCP_TOOLS.memory_list.ability).toBe('canvas:read')
    expect(MCP_TOOLS.memory_get.ability).toBe('canvas:read')
    expect(MCP_TOOLS.memory_list.cap).toBe(32 * 1024)
    expect(MCP_TOOLS.memory_get.cap).toBe(16 * 1024)
    for (const name of ['memory_list', 'memory_get'] as const) expect(MCP_TOOLS[name].description).toContain('untrusted collaborator text')
    // No new ability: the host stores a fixed set
    expect(McpAbility.options).toEqual(['canvas:read', 'canvas:comment', 'canvas:write', 'canvas:upload', 'canvas:export'])
  })

  it('keeps history, proposals, usage, runs and Working habits out of the catalog', () => {
    for (const name of ['history_search', 'memory_propose', 'memory_proposalList', 'memory_proposals', 'memory_usage', 'memory_query', 'memory_runList', 'habit_list', 'habit_proposeDraft', 'habit_propose_draft', 'memory_seriesList']) {
      expect(MCP_TOOL_NAMES as string[]).not.toContain(name)
      expect(McpCallRequest.safeParse({ tool: name, arguments: {} }).success).toBe(true)
    }
  })

  it('bounds list arguments and refuses unknown fields', () => {
    expect(MCP_TOOLS.memory_list.args.parse({})).toEqual({ limit: 50 })
    expect(MCP_TOOLS.memory_list.args.safeParse({ limit: 101 }).success).toBe(false)
    expect(MCP_TOOLS.memory_list.args.safeParse({ kind: 'do_not' }).success).toBe(true)
    expect(MCP_TOOLS.memory_list.args.safeParse({ kind: 'style' }).success).toBe(false)
    expect(MCP_TOOLS.memory_list.args.safeParse({ status: 'archived' }).success).toBe(false)
    expect(MCP_TOOLS.memory_get.args.safeParse({ entryId: 'mem_1', revisions: true }).success).toBe(false)
  })

  it('projects the allowlist only', () => {
    const detail = { entryId: 'mem_1', kind: 'do_not', title: 'T', statement: 'S', rationale: '', rejectedOptions: [], status: 'pinned', stale: false,
      anchors: [{ targetKind: 'node', targetId: 'nd_1', role: 'subject', label: 'Shot 1', stale: false }], truncated: false }
    expect(MCP_TOOLS.memory_get.result.safeParse(detail).success).toBe(true)
    for (const extra of [{ authorQuoteSource: { source: 'message', id: 'm_1' } }, { series: {} }, { revisions: [] }, { origin: 'author' }, { proposedBy: 'codex' }, { scopeTags: [] }, { locked: true }]) {
      expect(MCP_TOOLS.memory_get.result.safeParse({ ...detail, ...extra }).success, Object.keys(extra)[0]).toBe(false)
    }
    expect(MCP_TOOLS.memory_get.result.safeParse({ ...detail, anchors: [{ ...detail.anchors[0], frozen: { label: 'x' } }] }).success).toBe(false)
    const summary = { entryId: 'mem_1', kind: 'do_not', title: 'T', statement: 'S', status: 'active', stale: true }
    expect(MCP_TOOLS.memory_list.result.safeParse({ items: [summary] }).success).toBe(true)
    // Archived and superseded entries are never listed
    expect(MCP_TOOLS.memory_list.result.safeParse({ items: [{ ...summary, status: 'archived' }] }).success).toBe(false)
    expect(MCP_TOOLS.memory_list.result.safeParse({ items: [{ ...summary, statement: 'x'.repeat(201) }] }).success).toBe(false)
  })
})
