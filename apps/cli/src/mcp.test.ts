import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  agentInputSchema, CanvasOp, describeCapability, GuideTopic, listCapabilities, MCP_CORE_METHODS, MCP_META_TOOLS, mcpCatalog, METHODS, PROTOCOL_VERSION,
  toolNameOf, toolsForMode, type MethodName, type RpcRequest, type SpaceKind,
} from '@vis/protocol'
import { createMcpServer, parseMcpCliArgs, serveMcp } from './mcp'
import { NODE_CREATE_EXAMPLE } from './param-errors'
import { createCanvasService } from '../../../packages/canvas/core/src/service'
import { openSpaceDb } from '../../../packages/storage/src/index'
import { getGuide } from '../../../packages/workbench/core/src/instructions/index'

const cleanup: (() => void)[] = []
afterEach(() => { for (const c of cleanup.splice(0)) c() })

/** Fake studiod: passes requests to handler after the handshake */
async function studiod(handler: (r: RpcRequest) => object) {
  const dir = mkdtempSync(join(tmpdir(), 'vis-mcp-'))
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\vis-test-${randomUUID()}` : join(dir, 's.sock')
  const requests: RpcRequest[] = []
  const server: Server = createServer(socket => {
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
        const req = JSON.parse(buffer.slice(0, nl)) as RpcRequest
        buffer = buffer.slice(nl + 1)
        requests.push(req)
        const res = req.method === 'runtime.hello'
          ? { result: { protocolVersion: PROTOCOL_VERSION, studiodVersion: 't', runtimeEpoch: 'e' } }
          : handler(req)
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, ...res })}\n`)
      }
    })
  })
  await new Promise<void>(r => server.listen(socketPath, r))
  cleanup.push(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })
  return { requests, env: { VIS_SOCKET: socketPath, VIS_AGENT_TOKEN: 'tok' } }
}

const call = (name: string, args: unknown, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
const textOf = (res: any) => JSON.parse(res.result.content[0].text)

describe('vis mcp', () => {
  it('initialize negotiates the version; tools/list comes from the capability table, omits the capability catalog, and makes requestId optional', async () => {
    const server = createMcpServer({})
    expect(await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }))
      .toMatchObject({ result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'vis' } } })
    expect(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined()

    const { result } = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as any
    const names = result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(expect.arrayContaining(['canvas_get', 'canvas_apply', 'gen_submit', 'gen_get', 'asset_get', 'slot_history', 'session_set_title']))
    expect(names).not.toContain('session_rename')
    expect(names).not.toContain('session_reset_title')
    expect(names).toContain('asset_import_file')
    expect(names).toEqual(expect.arrayContaining(['canvas_organize_propose', 'canvas_organize_proposals']))
    expect(names).not.toContain('canvas_organize_resolve')
    expect(names).toEqual(expect.arrayContaining(['asset_list', 'asset_label', 'library_state']))
    expect(names).not.toContain('asset_update')
    expect(names).not.toContain('library_runRevert')
    expect(names).not.toContain('space_create')
    expect(names.some((name: string) => name.startsWith('fs_'))).toBe(false)
    const setTitle = result.tools.find((t: { name: string }) => t.name === 'session_set_title')
    expect(setTitle.inputSchema.required).toEqual(['title'])
    expect(setTitle.inputSchema.properties).not.toHaveProperty('sessionId')
    expect(names.some((n: string) => n.startsWith('capabilities'))).toBe(false)
    expect(names.every((n: string) => /^[a-zA-Z0-9_]+$/.test(n))).toBe(true)
    const apply = result.tools.find((t: { name: string }) => t.name === 'canvas_apply')
    expect(apply.inputSchema.properties).toHaveProperty('ops')
    expect(apply.inputSchema.required).not.toContain('requestId')
    expect(apply.description).toContain('expectedRevision')
    const submit = result.tools.find((t: { name: string }) => t.name === 'gen_submit')
    expect(submit.inputSchema.properties.kind.enum).toEqual(['image', 'video', 'audio'])
    expect(submit.inputSchema.properties).not.toHaveProperty('overrideQuota')
  })

  it('tools/call forwards to studiod, generating and returning requestId automatically', async () => {
    const fake = await studiod(r => ({ result: { jobId: 'job_1', status: 'queued', bindings: [], echo: r.params } }))
    const server = createMcpServer(fake.env)
    const out = textOf(await server.handle(call('gen_submit', { kind: 'image', prompt: '屋顶花园' })))
    expect(fake.requests.map(r => r.method)).toEqual(['runtime.hello', 'generation.submit'])
    expect(out).toMatchObject({ jobId: 'job_1', requestId: expect.any(String) })
    expect(out.echo.requestId).toBe(out.requestId)
    server.close()
  })

  it('guide is listed and forwards the index and each topic without an idempotency ID', async () => {
    const topics = GuideTopic.options.map(topic => ({ topic, title: `${topic} guide`, when: `Read before ${topic} work.` }))
    const fake = await studiod(request => {
      if (request.method === 'capabilities.list') return { result: { capabilities: listCapabilities('agent') } }
      const { topic } = request.params as { topic?: string }
      return { result: { topics, ...(topic ? { guide: { topic, title: `${topic} guide`, body: `# ${topic}` } } : {}) } }
    })
    const server = createMcpServer(fake.env)
    cleanup.push(() => server.close())
    const listed = await server.handle({ id: 1, method: 'tools/list' }) as any
    const guide = listed.result.tools.find((tool: { name: string }) => tool.name === 'guide')
    expect(guide).toMatchObject({ name: 'guide', inputSchema: { properties: { topic: { enum: GuideTopic.options } } } })
    expect(guide.inputSchema.required ?? []).not.toContain('topic')
    expect(textOf(await server.handle(call('guide', {})))).toEqual({ topics })
    for (const topic of GuideTopic.options) {
      expect(textOf(await server.handle(call('guide', { topic })))).toEqual({ topics, guide: { topic, title: `${topic} guide`, body: `# ${topic}` } })
    }
    expect(fake.requests.slice(2).map(request => ({ method: request.method, params: request.params }))).toEqual([
      { method: 'guide.get', params: {} },
      ...GuideTopic.options.map(topic => ({ method: 'guide.get', params: { topic } })),
    ])
    const requestsBeforeInvalid = fake.requests.length
    const invalid = await server.handle(call('guide', { topic: 'unknown' })) as any
    expect(invalid.result.isError).toBe(true)
    expect(textOf(invalid)).toMatchObject({ error: { code: 'invalid_params' } })
    expect(fake.requests).toHaveLength(requestsBeforeInvalid)
  })

  it('work tools are available to all agents; the gateway checks workspace hierarchy and UI capabilities are not exposed', async () => {
    const fake = await studiod(() => ({ result: { capabilities: listCapabilities('agent') } }))
    const server = createMcpServer(fake.env)
    const result = await server.handle({ id: 1, method: 'tools/list' }) as any
    const names = result.result.tools.map((tool: { name: string }) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['work_list', 'work_get', 'work_report', 'work_dispatch', 'work_review', 'work_reply', 'work_recall', 'work_activate']))
    for (const tool of ['work_delete', 'work_deletePlan', 'work_create', 'work_update', 'work_move', 'work_reopen', 'work_submitReview', 'work_inbox']) expect(names).not.toContain(tool)
    server.close()
  })

  it('local stdio lists memory reads, history search and the habit draft, never habit or series writes (RFC 0057 Phase 3)', async () => {
    const fake = await studiod(request => request.method === 'capabilities.list'
      ? { result: { capabilities: listCapabilities('agent') } }
      : { result: { draft: { draftId: 'habitDraft_1', category: 'language', text: 'Report in English', revision: 1, spaceId: 's', sessionId: 'x', createdAt: 1 }, location: 'Settings > Working habits', echo: request.params } })
    const server = createMcpServer(fake.env)
    cleanup.push(() => server.close())
    const listed = await server.handle({ id: 1, method: 'tools/list' }) as any
    const names = listed.result.tools.map((tool: { name: string }) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['memory_query', 'memory_get', 'memory_propose', 'history_search', 'habit_proposeDraft']))
    for (const tool of ['habit_list', 'habit_create', 'habit_update', 'habit_delete', 'habit_discardDraft', 'memory_seriesList', 'memory_linkSeries', 'memory_publish', 'memory_resetToSeries', 'memory_updateFromSeries']) {
      expect(names).not.toContain(tool)
    }
    const out = textOf(await server.handle(call('habit_proposeDraft', { category: 'language', text: 'Report in English' })))
    expect(fake.requests.at(-1)!.method).toBe('habit.proposeDraft')
    expect(out).toMatchObject({ location: 'Settings > Working habits', requestId: expect.any(String) })
    expect(out.echo.requestId).toBe(out.requestId)
  })

  it('work_report forwards output references and returns an idempotency ID; gateway rejection preserves forbidden', async () => {
    const fake = await studiod(request => request.method === 'work.report'
      ? { result: { messageId: 'wmsg_done' } }
      : { error: { code: -32000, message: 'Only root workspaces can dispatch', data: { code: 'forbidden' } } })
    const server = createMcpServer(fake.env)
    const refs = { nodeIds: ['node_1'], assetVersionIds: ['asset_1'] }
    const result = textOf(await server.handle(call('work_report', { kind: 'done', body: '已完成并验证', refs })))
    expect(result).toEqual({ messageId: 'wmsg_done', requestId: expect.any(String) })
    expect(fake.requests[1]).toMatchObject({ method: 'work.report', params: { requestId: result.requestId, kind: 'done', body: '已完成并验证', refs } })
    const rejected = await server.handle(call('work_dispatch', { title: '分镜', brief: '完成三张分镜', agentKind: 'codex' })) as any
    expect(rejected.result.isError).toBe(true)
    expect(textOf(rejected)).toMatchObject({ error: { code: 'forbidden' }, requestId: expect.any(String) })
    server.close()
  })

  it('slot_history forwards a read-only call, preserving the cursor and providing a default page size', async () => {
    const fake = await studiod(() => ({ result: { versions: [], hasMore: false } }))
    const server = createMcpServer(fake.env)
    expect(textOf(await server.handle(call('slot_history', { slotId: 's', beforeRevision: 3 })))).toEqual({ versions: [], hasMore: false })
    expect(fake.requests[1]).toMatchObject({ method: 'slot.history', params: { slotId: 's', limit: 50, beforeRevision: 3 } })
    expect(fake.requests[1]!.params).not.toHaveProperty('requestId')
    server.close()
  })

  it('asset_import_file preserves local paths and automatically provides an idempotency request ID', async () => {
    const fake = await studiod(() => ({ result: { assetVersionId: 'version_1' } }))
    const server = createMcpServer(fake.env)
    const result = textOf(await server.handle(call('asset_import_file', { path: '/project/workspaces/shot/成片.mp4' })))
    expect(result).toEqual({ assetVersionId: 'version_1', requestId: expect.any(String) })
    expect(fake.requests[1]).toMatchObject({ method: 'asset.importFile', params: { path: '/project/workspaces/shot/成片.mp4', requestId: result.requestId } })
    server.close()
  })

  it('audio generation accepts reference slots; import and reads preserve duration, MIME, and generation source', async () => {
    const asset = { assetVersionId: 'audio_1', assetId: 'asset_1', version: 1, kind: 'audio', mime: 'audio/wav', durationMs: 2000, url: 'file:///audio.wav' }
    const source = { jobId: 'job_1', prompt: '雨滴音效', provider: 'mock', model: 'mock-sfx-1', params: { duration: 2 }, inputNodeIds: [] }
    const history = { versions: [{ revision: 1, content: { type: 'asset', assetVersionId: 'audio_1', mime: 'audio/wav' }, createdAt: 1, actor: 'agent', isCurrent: true, source }], hasMore: false }
    const fake = await studiod(request => ({ result: request.method === 'generation.submit'
      ? { jobId: 'job_1', status: 'queued', bindings: [] }
      : request.method === 'slot.history' ? history : asset }))
    const server = createMcpServer(fake.env)
    const inputs = [{ slotId: 'audio_slot', revision: 1 }]
    expect(textOf(await server.handle(call('gen_submit', { kind: 'audio', prompt: '雨滴音效', inputs, params: { duration: 2 } })))).toMatchObject({ jobId: 'job_1' })
    expect(fake.requests[1]).toMatchObject({ method: 'generation.submit', params: { kind: 'audio', inputs, params: { duration: 2 } } })
    expect(textOf(await server.handle(call('asset_import_file', { path: '/project/audio.wav' })))).toMatchObject(asset)
    expect(textOf(await server.handle(call('asset_get', { assetVersionId: 'audio_1' })))).toEqual(asset)
    expect(textOf(await server.handle(call('slot_history', { slotId: 'audio_slot' })))).toEqual(history)
    server.close()
  })

  it('local validation failures send no request; business errors return isError and preserve conflicts', async () => {
    const conflicts = [{ slotId: 'slot_1', expectedRevision: 0, currentRevision: 2 }]
    const fake = await studiod(() => ({ error: { code: -32000, message: 'Revision conflict', data: { code: 'revision_conflict', conflicts } } }))
    const server = createMcpServer(fake.env)
    const bad = await server.handle(call('canvas_apply', { ops: [] })) as any
    expect(bad.result.isError).toBe(true)
    expect(textOf(bad).error.code).toBe('invalid_params')
    expect(fake.requests).toHaveLength(0)

    const res = await server.handle(call('canvas_apply', { requestId: 'r1', ops: [{ op: 'slot.clear', slotId: 'slot_1', expectedRevision: 0 }] })) as any
    expect(res.result.isError).toBe(true)
    expect(textOf(res)).toEqual({ error: { code: 'revision_conflict', message: 'Revision conflict', conflicts }, requestId: 'r1' })
    server.close()
  })

  it('returns unavailable when studiod is unavailable; unknown methods return -32601', async () => {
    const server = createMcpServer({ VIS_SOCKET: '/nonexistent/vis.sock', VIS_AGENT_TOKEN: 't' })
    expect(textOf(await server.handle(call('canvas_get', {}))).error.code).toBe('unavailable')
    expect(await server.handle({ jsonrpc: '2.0', id: 9, method: 'resources/list' })).toMatchObject({ error: { code: -32601 } })
  })

  it('preserves Agent-facing gateway hints on refused tool calls without forwarding unrelated error data', async () => {
    const hint = 'Use scene.propose to propose this change for the author to review'
    const fake = await studiod(() => ({ error: { code: -32000, message: 'Only the author can change or delete Bench', data: {
      code: 'forbidden', reason: 'scene.object_protected', params: { name: 'Bench' }, hint, internal: 'not-agent-visible',
    } } }))
    const server = createMcpServer(fake.env)
    cleanup.push(() => server.close())
    const result = await server.handle(call('canvas_apply', { requestId: 'protected-write', ops: [{ op: 'node.delete', nodeId: 'stage' }] })) as any
    expect(result.result.isError).toBe(true)
    expect(textOf(result)).toEqual({ requestId: 'protected-write', error: {
      code: 'forbidden', message: 'Only the author can change or delete Bench', reason: 'scene.object_protected', params: { name: 'Bench' }, hint,
    } })
  })

  it('stdio: reads line by line and returns -32700 on parse failure', async () => {
    const lines: string[] = []
    async function* input() {
      yield '{"jsonrpc":"2.0","id":1,"method":"ping"}\n{oops\n'
      yield '{"jsonrpc":"2.0","id":2,"meth'
      yield 'od":"ping"}'
    }
    await serveMcp({}, input(), l => lines.push(l))
    const msgs = lines.map(l => JSON.parse(l))
    expect(msgs).toEqual(expect.arrayContaining([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 2, result: {} },
      expect.objectContaining({ id: null, error: expect.objectContaining({ code: -32700 }) }),
    ]))
  })
})

it('node tools expose metadata, omitted coordinates, and inputs shorthand; validation follows mapping', async () => {
  const fake = await studiod(r => ({ result: { echo: r.params } }))
  const server = createMcpServer(fake.env)
  const ops = [{ op: 'node.create', tempId: 'n', kind: 'text', category: ' 文案 ', purpose: 'working', format: 'code', inputs: ['source'] }, { op: 'node.setMeta', nodeId: 'n', category: null }]
  const out = textOf(await server.handle(call('canvas_apply', { ops })))
  expect(out.echo.ops).toEqual([{ op: 'node.create', tempId: 'n', kind: 'text', category: '文案', purpose: 'working', format: 'code', inputNodeIds: ['source'] }, ops[1]])
  expect(textOf(await server.handle(call('canvas_apply', { ops: [{ ...ops[0], inputs: 'bad' }] }))).error.code).toBe('invalid_params')
  expect(textOf(await server.handle(call('canvas_apply', { ops: [{ ...ops[0], inputNodeIds: [] }] }))).error.code).toBe('invalid_params')
  const listed = await createMcpServer({}).handle({ id: 1, method: 'tools/list' }) as any
  const variants = listed.result.tools.find((t: any) => t.name === 'canvas_apply').inputSchema.properties.ops.items.oneOf
  const create = variants.find((v: any) => v.properties.op.const === 'node.create')
  expect(create.required).not.toContain('x')
  for (const key of ['inputs', 'inputNodeIds', 'category', 'purpose', 'format']) expect(create.properties).toHaveProperty(key)
  expect(variants.some((v: any) => v.properties.op.const === 'node.setMeta')).toBe(true)
  server.close()
})

it('a malformed node.create gets a readable error with the accepted shapes and an example', async () => {
  const fake = await studiod(r => ({ result: { echo: r.params } }))
  const server = createMcpServer(fake.env)
  // The shape a Codex session sent: no tempId and a text body under the slot.setText field name
  const error = textOf(await server.handle(call('canvas_apply', { ops: [{ op: 'node.create', kind: 'text', format: 'code', content: { body: '<html></html>' } }] }))).error
  expect(error.code).toBe('invalid_params')
  expect(error.message).not.toContain('invalid_type')
  expect(error.message).toContain('ops[0].tempId: ')
  expect(error.message).toMatch(/ops\[0\]\.content: must match one of: \(text: .+\) or \(assetVersionId: .+\)/)
  expect(error.message).toContain('"content":{"text":')
  expect(fake.requests).toHaveLength(0)
  server.close()
})

it('an unknown op names the accepted ops; unrelated node.create mistakes get no example', async () => {
  const fake = await studiod(r => ({ result: { echo: r.params } }))
  const server = createMcpServer(fake.env)
  const unknown = textOf(await server.handle(call('canvas_apply', { ops: [{ op: 'node.add', kind: 'text' }] }))).error.message
  // The list follows CanvasOp, so new ops appear without touching this test
  expect(unknown.split('\n')[0]).toBe(`ops[0].op: must be one of ${CanvasOp.options.map(o => o.shape.op.value).join(', ')}`)
  expect(unknown).toContain('node.create, ')
  expect(unknown).toContain('Example: ')
  const title = textOf(await server.handle(call('canvas_apply', { ops: [{ op: 'node.create', tempId: 'n', kind: 'text', title: 'x'.repeat(61) }] }))).error.message
  expect(title.startsWith('ops[0].title: ')).toBe(true)
  expect(title).not.toContain('Example: ')
  expect(fake.requests).toHaveLength(0)
  server.close()
})

it('invalid script and timeline operations point to their guides through MCP', async () => {
  const fake = await studiod(() => ({ result: {} }))
  const server = createMcpServer(fake.env)
  cleanup.push(() => server.close())
  for (const [op, topic] of [['script.replace', 'script'], ['script.patch', 'script'], ['timeline.set', 'timeline'], ['timeline.patch', 'timeline']]) {
    const result = await server.handle(call('canvas_apply', { ops: [{ op, slotId: 'slot' }] })) as any
    expect(result.result.isError).toBe(true)
    expect(textOf(result).error).toMatchObject({ code: 'invalid_params', message: expect.stringContaining(`See guide "${topic}".`) })
  }
  const unrelated = textOf(await server.handle(call('canvas_apply', { requestId: 42, ops: [
    { op: 'script.replace', slotId: 'slot', expectedRevision: 1, doc: { shots: [], assets: [] } },
  ] })))
  expect(unrelated.error.message).not.toContain('See guide')
  expect(fake.requests).toEqual([])
})

it('keeps evidence tools compact while validating full candidates locally', async () => {
  const server = createMcpServer({})
  cleanup.push(() => server.close())
  const { result } = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as any
  for (const [name, limit, baseline] of [['media_analyze', 2400, 960], ['timeline_inspect', 3000, 0]] as const) {
    const tool = result.tools.find((t: { name: string }) => t.name === name)
    expect(tool.inputSchema.type).toBe('object')
    const size = JSON.stringify(tool).length
    console.log(name, size, 'characters, delta', size - baseline)
    expect(size).toBeLessThanOrEqual(limit)
    if (name === 'timeline_inspect') expect(tool.inputSchema.properties.doc).toMatchObject({ type: 'object', description: expect.stringContaining('canvas_apply') })
    else expect(tool.inputSchema.properties.operation.enum).toContain('speech.transcript')
  }
  const invalid = await server.handle(call('timeline_inspect', { mode: 'audio', doc: {} })) as any
  expect(invalid.result.isError).toBe(true)
  expect(invalid.result.content[0].text).toContain('tracks')
})

it('exposes timeline_validate and forwards timeline.patch errors with their op index (0024f)', async () => {
  const fake = await studiod(r => r.method === 'capabilities.list' ? { result: { capabilities: listCapabilities('agent') } } : r.method === 'canvas.apply'
    ? { error: { code: -32000, message: 'Op 1 (clip.trim): bad range', data: { code: 'invalid_params', reason: 'timeline.source_range', params: { opIndex: 1, opKind: 'clip.trim', clipId: 'c' } } } }
    : { result: { valid: true, writable: true, revision: 3, issues: [], summary: { durationMs: 1000, clipCount: 1, trackCount: 2, textCount: 0 } } })
  const server = createMcpServer(fake.env)
  cleanup.push(() => server.close())
  const { result } = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) as any
  const tool = result.tools.find((t: { name: string }) => t.name === 'timeline_validate')
  expect(tool.inputSchema).toMatchObject({ type: 'object', properties: { slotId: {}, doc: {}, ops: {}, expectedRevision: {} } })
  expect(tool.inputSchema.properties).not.toHaveProperty('requestId')
  const ops = [{ kind: 'clip.trim', clipId: 'c', outMs: 900 }]
  expect(textOf(await server.handle(call('timeline_validate', { slotId: 'slot', expectedRevision: 3, ops })))).toMatchObject({ valid: true, revision: 3 })
  expect(fake.requests.at(-1)).toMatchObject({ method: 'timeline.validate', params: { slotId: 'slot', expectedRevision: 3, ops } })
  const missing = await server.handle(call('timeline_validate', { ops })) as any
  expect(missing.result.isError).toBe(true)
  expect(textOf(missing).error.message).toContain('ops need the timeline slotId')
  const failed = textOf(await server.handle(call('canvas_apply', { ops: [{ op: 'timeline.patch', slotId: 'slot', expectedRevision: 3, ops: [{ kind: 'output.set', output: null }, ...ops] }] })))
  expect(failed.error).toMatchObject({ code: 'invalid_params', reason: 'timeline.source_range', params: { opIndex: 1, opKind: 'clip.trim', clipId: 'c' } })
})

it('forwards the refused ops of timeline.review_required intact through MCP (0058 1.3)', async () => {
  const refused = [
    { index: 0, op: 'timeline.patch', slotId: 'slot_a', revision: 4, reason: 'author_edited' },
    { index: 2, op: 'node.delete', nodeId: 'node_b', slotId: 'slot_b', revision: 1, reason: 'history_missing' },
  ]
  const fake = await studiod(r => r.method === 'canvas.apply'
    ? { error: { code: -32000, message: 'This timeline has author edits', data: { code: 'forbidden', reason: 'timeline.review_required', params: { more: 0 }, refused } } }
    : { result: {} })
  const server = createMcpServer(fake.env)
  cleanup.push(() => server.close())
  const failed = await server.handle(call('canvas_apply', { ops: [{ op: 'node.delete', nodeId: 'node_b' }] })) as any
  expect(failed.result.isError).toBe(true)
  expect(textOf(failed).error).toMatchObject({ code: 'forbidden', reason: 'timeline.review_required', params: { more: 0 } })
  expect(textOf(failed).error.refused).toEqual(refused)
})

it('the node.create example in validation errors is valid against the contract', () => {
  expect(METHODS['canvas.apply'].params.safeParse({ requestId: 'r', ops: [JSON.parse(NODE_CREATE_EXAMPLE)] }).success).toBe(true)
})

it('script tools preserve row edits, shot links, and structured row conflict details', async () => {
  const rows = JSON.stringify([{ kind: 'shot', id: 'shot_1', current: { id: 'shot_1', rev: 2, description: 'Current' } }])
  const fake = await studiod(r => (r.params as { requestId?: string }).requestId === 'conflict'
    ? { error: { code: -32000, message: 'Script rows changed', data: { code: 'revision_conflict', reason: 'script.revision_conflict', params: { currentRows: rows } } } }
    : { result: { echo: r.params } })
  const server = createMcpServer(fake.env)
  const ops = [
    { op: 'node.create', tempId: 'script', kind: 'script', prompt: 'Break this down' },
    { op: 'script.replace', slotId: 'script:main', expectedRevision: 1, doc: { shots: [{ tempId: 'one', description: 'A still' }], assets: [] } },
    { op: 'script.patch', slotId: 'script:main', ops: [{ kind: 'shot.update', shotId: 'one', rev: 1, fields: { framePrompt: 'Still platform' } }] },
    { op: 'node.setMeta', nodeId: 'image', shot: { scriptNodeId: 'script', shotId: 'one', role: 'first' } },
  ]
  expect(textOf(await server.handle(call('canvas_apply', { ops }))).echo.ops).toEqual(ops)
  const result = textOf(await server.handle(call('canvas_apply', { requestId: 'conflict', ops: [ops[2]] })))
  expect(result.error).toMatchObject({ code: 'revision_conflict', reason: 'script.revision_conflict', params: { currentRows: rows } })
  server.close()
})

it('resolves script and shot tempIds in created and updated links through MCP', async () => {
  const db = openSpaceDb(':memory:')
  cleanup.push(() => db.$client.close())
  const canvas = createCanvasService({ db, role: { spaceKind: 'project' } })
  const fake = await studiod(request => ({ result: request.method === 'canvas.apply'
    ? canvas.apply({ kind: 'user' }, request.params as Parameters<typeof canvas.apply>[1])
    : canvas.get(request.params as Parameters<typeof canvas.get>[0]) }))
  const server = createMcpServer(fake.env)
  cleanup.push(() => server.close())
  const result = textOf(await server.handle(call('canvas_apply', { ops: [
    { op: 'node.create', tempId: 'script', kind: 'script' },
    { op: 'script.replace', slotId: 'script:main', expectedRevision: 1, doc: { shots: [{ tempId: 'one', description: 'A still' }], assets: [] } },
    { op: 'node.create', tempId: 'image', kind: 'image', shot: { scriptNodeId: 'script', shotId: 'one', role: 'first' } },
    { op: 'node.create', tempId: 'video', kind: 'video' },
    { op: 'node.setMeta', nodeId: 'video', shot: { scriptNodeId: 'script', shotId: 'one', role: 'video' } },
  ] })))
  const { nodes } = textOf(await server.handle(call('canvas_get', { nodeIds: [result.idMap.image, result.idMap.video] })))
  expect(nodes.map((node: any) => node.shot)).toEqual([
    { scriptNodeId: result.idMap.script, shotId: result.idMap.one, role: 'first' },
    { scriptNodeId: result.idMap.script, shotId: result.idMap.one, role: 'video' },
  ])
})

describe('vis mcp arguments', () => {
  it.each(['progressive', 'flat', 'c1-terse', 'c2', 'wide'])('reads --mode %s in both forms', mode => {
    expect(parseMcpCliArgs([`--mode=${mode}`])).toEqual({ mode })
    expect(parseMcpCliArgs(['--mode', mode])).toEqual({ mode })
  })

  it('reads the c1 alias as progressive', () => {
    expect(parseMcpCliArgs(['--mode=c1'])).toEqual({ mode: 'progressive' })
    expect(parseMcpCliArgs(['--mode', 'c1'])).toEqual({ mode: 'progressive' })
  })

  it('leaves the mode to the environment without the flag', () => {
    expect(parseMcpCliArgs([])).toEqual({})
  })

  it.each([
    [['--mode='], '--mode must be progressive, c1, c1-terse, c2, wide or flat'],
    [['--mode'], '--mode must be progressive, c1, c1-terse, c2, wide or flat'],
    [['--mode', ''], '--mode must be progressive, c1, c1-terse, c2, wide or flat'],
    [['--mode=full'], '--mode must be progressive, c1, c1-terse, c2, wide or flat'],
    [['--mode=flat', '--mode=flat'], '--mode may be given only once'],
    [['--mode', 'flat', '--mode=progressive'], '--mode may be given only once'],
    [['--mcp-mode=flat'], 'Unknown option for vis mcp: --mcp-mode'],
    [['--unknown'], 'Unknown option for vis mcp: --unknown'],
    [['--mode', 'flat', 'secret-value'], 'vis mcp takes no arguments other than --mode'],
  ])('refuses %j', (args, message) => {
    expect(() => parseMcpCliArgs(args)).toThrow(new Error(message))
  })
})

describe('vis mcp progressive mode (RFC 0066)', () => {
  /** Admits what the gateway admits for this kind of space; other methods go to the handler. */
  async function progressive(kind: SpaceKind = 'project', handler: (r: RpcRequest) => object = r => ({ result: { echo: r.params } })) {
    const fake = await studiod(r => r.method === 'capabilities.list' ? { result: { capabilities: listCapabilities('agent', kind) } } : handler(r))
    const server = createMcpServer({ ...fake.env, VIS_MCP_MODE: 'progressive' })
    cleanup.push(() => server.close())
    const sent = () => fake.requests.filter(r => r.method !== 'runtime.hello' && r.method !== 'capabilities.list')
    return { ...fake, server, sent }
  }
  const listOf = async (server: ReturnType<typeof createMcpServer>) => (await server.handle({ id: 1, method: 'tools/list' }) as any).result.tools as { name: string; inputSchema: any }[]
  const failure = (res: any) => {
    expect(res.result.isError).toBe(true)
    return textOf(res)
  }
  const gatewayError = (data: object, message = 'Refused') => () => ({ error: { code: -32000, message, data } })

  it('stays flat unless asked, and refuses an unknown mode', async () => {
    for (const env of [{}, { VIS_MCP_MODE: 'flat' }]) {
      const server = createMcpServer(env)
      cleanup.push(() => server.close())
      expect((await listOf(server)).map(tool => tool.name)).not.toContain('vis_call')
      for (const name of MCP_META_TOOLS) expect(failure(await server.handle(call(name, {}))).error.message).toBe(`Unknown tool ${name}`)
    }
    expect(() => createMcpServer({ VIS_MCP_MODE: 'both' })).toThrow('VIS_MCP_MODE must be progressive, c1, c1-terse, c2, wide or flat')
  })

  it.each([['project', 24_000], ['work', 12_000]] as const)('lists the core of a %s and the two meta tools within the budget', async (kind, budget) => {
    const { server } = await progressive(kind)
    const tools = await listOf(server)
    expect(tools.map(tool => tool.name)).toEqual([...MCP_CORE_METHODS[kind].map(toolNameOf), ...MCP_META_TOOLS])
    expect(tools).toHaveLength(kind === 'project' ? 20 : 14)
    expect(JSON.stringify({ tools }).length).toBeLessThanOrEqual(budget)
    expect(JSON.stringify(tools)).not.toContain('$defs')
    for (const tool of tools) expect(Buffer.byteLength(JSON.stringify(tool.inputSchema)), tool.name).toBeLessThanOrEqual(5000)
    if (kind === 'work') {
      for (const tool of tools) expect(tool.name).not.toMatch(/^(providers|font|timeline|scene|script|previz)_/)
      const apply = tools.find(tool => tool.name === 'canvas_apply')!
      expect(apply.inputSchema.properties.ops.items.oneOf.map((op: any) => op.properties.op.const)).toEqual(['node.create', 'node.setMeta', 'node.delete', 'slot.setText'])
    }
  })

  it('lists the project core without a session, as the flat mode lists everything', async () => {
    const server = createMcpServer({ VIS_MCP_MODE: 'progressive' })
    cleanup.push(() => server.close())
    expect((await listOf(server)).map(tool => tool.name)).toEqual([...MCP_CORE_METHODS.project.map(toolNameOf), ...MCP_META_TOOLS])
    expect(textOf(await server.handle(call('vis_describe', { domain: 'timeline' }))).tools).toHaveProperty(['timeline.validate'])
  })

  it('vis_describe lists the areas, then answers by domain or by method, tool and operation names', async () => {
    const { server } = await progressive()
    for (const args of [{}, undefined]) {
      const index = textOf(await server.handle(call('vis_describe', args)))
      expect(index.domains.timeline).toEqual(expect.arrayContaining(['timeline.validate', 'canvas.apply timeline.patch']))
      expect(index).not.toHaveProperty('tools')
    }

    const media = textOf(await server.handle(call('vis_describe', { domain: 'media' })))
    expect(media.tools['media.process']).toMatchObject({ tool: 'media_process', inputSchema: { type: 'object' } })

    const named = textOf(await server.handle(call('vis_describe', { methods: ['timeline_validate', 'mcp__vis__media_get', 'timeline.patch'] })))
    expect(Object.keys(named.tools)).toEqual(['timeline.validate', 'media.get'])
    expect(Object.keys(named.canvasOps)).toEqual(['timeline.patch'])
    expect(named).not.toHaveProperty('unavailable')
    expect(named.usage).toContain('vis_call')
  })

  it('vis_describe names what is unavailable, answers not_found when nothing is, and refuses bad arguments', async () => {
    const { server, sent } = await progressive()
    const partly = textOf(await server.handle(call('vis_describe', { methods: ['media.get', 'space.create', 'nonsense'] })))
    expect(Object.keys(partly.tools)).toEqual(['media.get'])
    expect(partly.unavailable).toEqual(['space.create', 'nonsense'])
    expect(failure(await server.handle(call('vis_describe', { methods: ['space.create'] }))).error).toEqual({ code: 'not_found', message: 'None of these tools are available here' })
    for (const args of [{ domain: 'nope' }, { methods: [] }, { method: 'media.get' }]) {
      expect(failure(await server.handle(call('vis_describe', args))).error.code).toBe('invalid_params')
    }
    expect(sent()).toEqual([])
  })

  it('vis_describe shows a work nothing of a project', async () => {
    const { server } = await progressive('work')
    const index = textOf(await server.handle(call('vis_describe', {})))
    expect(index.domains).not.toHaveProperty('timeline')
    expect(index.domains).not.toHaveProperty('script')
    for (const methods of [['timeline.validate'], ['timeline.patch'], ['providers.list'], ['font_list']]) {
      expect(failure(await server.handle(call('vis_describe', { methods }))).error.code).toBe('not_found')
    }
    expect(failure(await server.handle(call('vis_describe', { domain: 'timeline' }))).error.code).toBe('not_found')
  })

  it('vis_describe maps gateway errors like any other call', async () => {
    const fake = await studiod(gatewayError({ code: 'forbidden', reason: 'runtime.token_revoked' }, 'Session ended'))
    const server = createMcpServer({ ...fake.env, VIS_MCP_MODE: 'progressive' })
    cleanup.push(() => server.close())
    expect(failure(await server.handle(call('vis_describe', { domain: 'media' })))).toEqual({ error: { code: 'forbidden', message: 'Session ended', reason: 'runtime.token_revoked' } })
    const unreachable = createMcpServer({ VIS_SOCKET: '/nonexistent/vis.sock', VIS_AGENT_TOKEN: 't', VIS_MCP_MODE: 'progressive' })
    cleanup.push(() => unreachable.close())
    expect(failure(await unreachable.handle(call('vis_describe', {}))).error.code).toBe('unavailable')
  })

  it('vis_call runs the method behind it, generating a requestId or keeping the one inside params', async () => {
    const { server, sent } = await progressive()
    const first = textOf(await server.handle(call('vis_call', { method: 'work_dispatch', params: { title: 'Shots', brief: 'Draw three shots', agentKind: 'codex' } })))
    expect(sent()[0]).toMatchObject({ method: 'work.dispatch', params: { requestId: first.requestId, title: 'Shots' } })
    expect(first.requestId).toEqual(expect.any(String))

    const retry = textOf(await server.handle(call('vis_call', { method: 'mcp__vis__work_dispatch', params: { requestId: first.requestId, title: 'Shots', brief: 'Draw three shots', agentKind: 'codex' } })))
    expect(retry.requestId).toBe(first.requestId)
    expect(sent()[1]!.params).toMatchObject({ requestId: first.requestId })

    // A read has no requestId, and params may be left out
    expect(textOf(await server.handle(call('vis_call', { method: 'work.agentOptions', params: { agentKind: 'codex' } })))).toEqual({ echo: { agentKind: 'codex' } })
    textOf(await server.handle(call('vis_call', { method: 'canvas_get' })))
    expect(sent().at(-1)!.method).toBe('canvas.get')

    textOf(await server.handle(call('vis_call', { method: 'canvas.apply', params: { ops: [{ op: 'node.create', tempId: 'n', kind: 'text', inputs: ['source'] }] } })))
    expect(sent().at(-1)).toMatchObject({ method: 'canvas.apply', params: { requestId: expect.any(String), ops: [{ inputNodeIds: ['source'] }] } })
  })

  it('vis_call refuses a requestId beside params instead of sending a new one', async () => {
    const { server, sent } = await progressive()
    const error = failure(await server.handle(call('vis_call', { method: 'work_dispatch', requestId: 'r1', params: { title: 'Shots', brief: 'b', agentKind: 'codex' } }))).error
    expect(error.code).toBe('invalid_params')
    expect(error.message).toContain('requestId')
    expect(sent()).toEqual([])
  })

  it.each(['space.create', 'capabilities.list', 'capabilities_describe', 'vis_call', 'vis_describe', 'nonsense'])('vis_call refuses %s without sending it', async method => {
    const { server, requests } = await progressive()
    expect(failure(await server.handle(call('vis_call', { method })))).toEqual({ error: { code: 'invalid_params', message: `Unknown method ${method}; vis_describe lists what is available` } })
    expect(requests).toEqual([])
  })

  it('vis_call passes gateway refusals through whole, and leaves admission to the gateway', async () => {
    const data = { code: 'forbidden', reason: 'timeline.review_required', params: { more: 0 }, hint: 'Propose it instead',
      conflicts: [{ slotId: 's', expectedRevision: 1, currentRevision: 2 }], refused: [{ index: 0, op: 'node.delete', nodeId: 'n', slotId: 's', revision: 1, reason: 'history_missing' }] }
    const { server, sent } = await progressive('work', gatewayError(data))
    const { code, ...rest } = data
    expect(failure(await server.handle(call('vis_call', { method: 'gen_submit', params: { requestId: 'r1', kind: 'image', prompt: 'x' } })))).toEqual({
      requestId: 'r1', error: { code, message: 'Refused', ...rest },
    })
    expect(sent().map(r => r.method)).toEqual(['generation.submit'])
  })

  it('a local validation error says where to read parameters that are not listed', async () => {
    const { server, sent } = await progressive()
    const hintOf = async (name: string, args: unknown) => failure(await server.handle(call(name, args))).error.hint
    const read = (methods: string[]) => `Read the exact parameters with vis_describe ${JSON.stringify({ methods })}`
    expect(await hintOf('vis_call', { method: 'media_get', params: {} })).toBe(read(['media.get']))
    expect(await hintOf('vis_call', { method: 'canvas.apply', params: { ops: [{ op: 'timeline.patch' }, { op: 'timeline.patch' }, { op: 'scene.set' }, { op: 'slot.clear' }] } })).toBe(read(['timeline.patch', 'scene.set']))
    expect(await hintOf('canvas_apply', { ops: [{ op: 'script.patch' }] })).toBe(read(['script.patch']))
    // The listing already carries these
    expect(await hintOf('canvas_apply', { ops: [{ op: 'slot.clear' }] })).toBeUndefined()
    expect(await hintOf('vis_call', { method: 'canvas.get', params: { nodeIds: 'x' } })).toBeUndefined()
    expect(sent()).toEqual([])

    const flat = createMcpServer({})
    cleanup.push(() => flat.close())
    expect(failure(await flat.handle(call('media_get', {}))).error).not.toHaveProperty('hint')
  })

  it('a work is pointed only at parameters that vis_describe will show it', async () => {
    const { server, sent } = await progressive('work')
    const errorOf = async (method: string, params: object) => failure(await server.handle(call('vis_call', { method, params }))).error
    const hintOf = async (method: string, params: object) => {
      const error = await errorOf(method, params)
      expect(error.code, method).toBe('invalid_params')
      return error.hint
    }
    // Listed, a project operation, and a project method
    expect(await hintOf('text.propose', {})).toBeUndefined()
    expect(await hintOf('canvas.apply', { ops: [{ op: 'timeline.patch' }] })).toBeUndefined()
    expect(await hintOf('media.get', {})).toBeUndefined()
    expect(await hintOf('memory.propose', {})).toBe('Read the exact parameters with vis_describe {"methods":["memory.propose"]}')
    expect(sent()).toEqual([])
  })

  it('reads the capabilities once for hints and guides, and again after losing the connection', async () => {
    let lost = false
    const { server, requests } = await progressive('project', () => lost ? gatewayError({ code: 'unavailable' })() : { result: { topics: [] } })
    const reads = () => requests.filter(r => r.method === 'capabilities.list').length
    await listOf(server)
    expect(failure(await server.handle(call('media_get', {}))).error.hint).toContain('media.get')
    expect(textOf(await server.handle(call('guide', { topic: 'timeline' }))).toolSchemas).toBeDefined()
    expect(reads()).toBe(1)
    // A description is always asked for, so a revoked session hears it from the gateway
    textOf(await server.handle(call('vis_describe', {})))
    expect(reads()).toBe(2)

    lost = true
    expect(failure(await server.handle(call('canvas_get', {}))).error.code).toBe('unavailable')
    lost = false
    expect(failure(await server.handle(call('media_get', {}))).error.hint).toContain('media.get')
    expect(reads()).toBe(3)
  })

  it('gives no hint while the capabilities cannot be read, and asks again the next time', async () => {
    let down = true
    const fake = await studiod(r => r.method !== 'capabilities.list' ? { result: {} }
      : down ? gatewayError({ code: 'unavailable' })() : { result: { capabilities: listCapabilities('agent', 'project') } })
    const server = createMcpServer({ ...fake.env, VIS_MCP_MODE: 'progressive' })
    cleanup.push(() => server.close())
    await expect(server.handle({ id: 1, method: 'tools/list' })).resolves.toMatchObject({ error: {} })
    expect(failure(await server.handle(call('media_get', {}))).error).not.toHaveProperty('hint')
    down = false
    expect(failure(await server.handle(call('media_get', {}))).error.hint).toContain('media.get')
  })

  it('passes a string toolSummary that Antigravity adds, and nothing else beside the arguments', async () => {
    const { server, sent } = await progressive()
    expect(textOf(await server.handle(call('vis_call', { method: 'canvas.get', params: {}, toolSummary: 'List canvas nodes' }))).echo).toEqual({})
    expect(textOf(await server.handle(call('vis_describe', { domain: 'media', toolSummary: 'Describe tools' }))).tools).toHaveProperty(['media.get'])
    expect(sent().map(r => r.method)).toEqual(['canvas.get'])
    expect(failure(await server.handle(call('vis_call', { method: 'canvas.get', toolSummary: 1 }))).error.code).toBe('invalid_params')
    expect(failure(await server.handle(call('vis_describe', { toolSummary: {} }))).error.code).toBe('invalid_params')
    const misplaced = failure(await server.handle(call('vis_call', { method: 'work_dispatch', requestId: 'r1', toolSummary: 'Dispatch', params: { title: 'Shots', brief: 'b', agentKind: 'codex' } }))).error
    expect(misplaced.message).toContain('requestId')
    expect(sent()).toHaveLength(1)
  })

  it('a guide carries the schemas for its topic, however it is read', async () => {
    const { server } = await progressive('project', () => ({ result: { topics: [] } }))
    for (const answer of [await server.handle(call('guide', { topic: 'timeline' })), await server.handle(call('vis_call', { method: 'guide', params: { topic: 'timeline' } }))]) {
      const out = textOf(answer)
      expect(out.topics).toEqual([])
      expect(out.toolSchemas.tools).toHaveProperty(['timeline.validate'])
      expect(out.toolSchemas.canvasOps).toHaveProperty(['timeline.patch'])
      expect(out.toolSchemas.more).toEqual(expect.arrayContaining(['font.list', 'timeline.set']))
    }
    // The index has no topic, and this one adds no tools
    expect(textOf(await server.handle(call('guide', {})))).toEqual({ topics: [] })
    expect(textOf(await server.handle(call('guide', { topic: 'code-render' })))).toEqual({ topics: [] })

    const flat = await studiod(() => ({ result: { topics: [] } }))
    const flatServer = createMcpServer(flat.env)
    cleanup.push(() => flatServer.close())
    expect(textOf(await flatServer.handle(call('guide', { topic: 'timeline' })))).toEqual({ topics: [] })
    expect(flat.requests.map(r => r.method)).toEqual(['runtime.hello', 'guide.get'])
  })

  it('a guide is still returned when the capabilities cannot be read', async () => {
    const fake = await studiod(r => r.method === 'capabilities.list' ? gatewayError({ code: 'unavailable' })() : { result: { topics: [] } })
    const server = createMcpServer({ ...fake.env, VIS_MCP_MODE: 'progressive' })
    cleanup.push(() => server.close())
    const answer = await server.handle(call('guide', { topic: 'timeline' })) as any
    expect(answer.result.isError).toBeUndefined()
    expect(textOf(answer)).toEqual({ topics: [] })
    expect(fake.requests.map(r => r.method)).toContain('capabilities.list')
  })

  it('direct calls by name still work, listed or not', async () => {
    const { server, sent } = await progressive()
    textOf(await server.handle(call('canvas_get', {})))
    const unlisted = textOf(await server.handle(call('work_dispatch', { title: 'Shots', brief: 'b', agentKind: 'codex' })))
    expect(unlisted.requestId).toEqual(expect.any(String))
    expect(sent().map(r => r.method)).toEqual(['canvas.get', 'work.dispatch'])
  })
})

describe('vis mcp listing modes (RFC 0066 Phase 2)', () => {
  async function session(mode: string, kind: SpaceKind = 'project', handler: (r: RpcRequest) => object = r => ({ result: { echo: r.params } })) {
    const fake = await studiod(r => r.method === 'capabilities.list' ? { result: { capabilities: listCapabilities('agent', kind) } } : handler(r))
    const server = createMcpServer({ ...fake.env, VIS_MCP_MODE: mode })
    cleanup.push(() => server.close())
    const sent = () => fake.requests.filter(r => r.method !== 'runtime.hello' && r.method !== 'capabilities.list')
    return { server, sent }
  }
  type Server = ReturnType<typeof createMcpServer>
  const listOf = async (server: Server) => (await server.handle({ id: 1, method: 'tools/list' }) as any).result.tools as { name: string; description: string; inputSchema: any }[]
  const failure = (res: any) => {
    expect(res.result.isError).toBe(true)
    return textOf(res)
  }
  const guides = (request: RpcRequest) => request.method === 'guide.get'
    ? { result: getGuide((request.params as { topic?: GuideTopic }).topic) }
    : { result: { echo: request.params } }

  it('leaves the flat and progressive listings as the capability table and the core define them', async () => {
    const table = listCapabilities('agent').map(entry => entry.method as MethodName).filter(method => !method.startsWith('capabilities.'))
      .map(method => ({ name: toolNameOf(method), description: describeCapability(method, 'agent')!.description, inputSchema: agentInputSchema(method) }))
    for (const env of [{}, { VIS_MCP_MODE: 'flat' }]) {
      const server = createMcpServer(env)
      cleanup.push(() => server.close())
      expect(JSON.stringify(await listOf(server))).toBe(JSON.stringify(table))
    }
    const progressive = JSON.stringify(await listOf((await session('progressive')).server))
    expect(JSON.stringify(await listOf((await session('c1')).server))).toBe(progressive)
    expect(progressive).toBe(JSON.stringify(toolsForMode(mcpCatalog(listCapabilities('agent', 'project')), 'progressive')))
  })

  it.each(['c1-terse', 'c2', 'wide'] as const)('lists, describes and calls in %s', async mode => {
    for (const kind of ['project', 'work'] as const) {
      const { server, sent } = await session(mode, kind)
      const tools = await listOf(server)
      expect(tools).toEqual(toolsForMode(mcpCatalog(listCapabilities('agent', kind)), mode))
      for (const tool of tools) expect(Buffer.byteLength(JSON.stringify(tool.inputSchema)), tool.name).toBeLessThanOrEqual(5000)
      expect(textOf(await server.handle(call('vis_describe', {}))).domains).toHaveProperty('memory')
      expect(textOf(await server.handle(call('vis_call', { method: 'canvas_get' })))).toEqual({ echo: {} })
      expect(sent().map(r => r.method)).toEqual(['canvas.get'])
    }
  })

  it('takes query only in c2', async () => {
    for (const mode of ['progressive', 'c1-terse', 'wide']) {
      const { server } = await session(mode)
      expect(failure(await server.handle(call('vis_describe', { query: 'trim a video' }))).error.code, mode).toBe('invalid_params')
    }
  })

  it('finds tools by intent with vis_describe, and the found tool runs through vis_call', async () => {
    const { server, sent } = await session('c2')
    const found = textOf(await server.handle(call('vis_describe', { query: '把视频裁剪到前十秒', toolSummary: 'Find a tool' })))
    expect(found.matches[0]).toMatchObject({ name: 'media.process', tool: 'media_process', schema: 'included' })
    expect(found.tools['media.process'].inputSchema.properties).toHaveProperty('operation')
    expect(sent()).toEqual([])
    const ran = textOf(await server.handle(call('vis_call', { method: found.matches[0].tool,
      params: { operation: 'video.trim', nodeId: 'n', slotId: 's', expectedRevision: 1, params: { startMs: 0, endMs: 10_000 } } })))
    expect(ran.requestId).toEqual(expect.any(String))
    expect(sent().map(r => r.method)).toEqual(['media.process'])

    const scoped = textOf(await server.handle(call('vis_describe', { query: '删除', domain: 'timeline' })))
    expect(scoped.matches.map((match: { name: string }) => match.name)).toContain('timeline.snapshotDelete')
    expect(textOf(await server.handle(call('vis_describe', { query: 'qqzzxx' }))).matches).toEqual([])
    const both = failure(await server.handle(call('vis_describe', { query: 'trim', methods: ['media.get'] })))
    expect(both.error.message).toContain('query cannot be combined with methods')
  })

  it('never names a project tool to a work that searches for one', async () => {
    const { server } = await session('c2', 'work')
    const found = textOf(await server.handle(call('vis_describe', { query: '在时间线里加字幕 storyboard scene providers' })))
    const names = [...found.matches.map((match: { name: string }) => match.name), ...Object.keys(found.tools ?? {}), ...Object.values(found.domains ?? {}).flat()]
    for (const name of names) expect(name).not.toMatch(/^(providers\.|font\.|timeline\.|scene\.|script\.|previz\.)/)
    expect(found).not.toHaveProperty('canvasOps')
  })

  it('carries the tools that left the core with each c2 guide, and keeps the whole answer within 40000 characters', async () => {
    for (const [mode, kind] of (['c2', 'wide'] as const).flatMap(mode => (['project', 'work'] as const).map(kind => [mode, kind] as const))) {
      const { server } = await session(mode, kind, guides)
      for (const topic of GuideTopic.options) {
        const answer = await server.handle(call('guide', { topic })) as any
        expect(answer.result.content[0].text.length, `${mode} ${kind} ${topic}`).toBeLessThanOrEqual(40_000)
      }
    }
    const { server } = await session('c2', 'project', guides)
    const generation = textOf(await server.handle(call('guide', { topic: 'generation' })))
    expect(generation.guide.topic).toBe('generation')
    expect(Object.keys(generation.toolSchemas.tools)).toEqual(expect.arrayContaining(['providers.list', 'generation.submit', 'generation.get']))
    const canvas = textOf(await server.handle(call('vis_call', { method: 'guide', params: { topic: 'canvas' } })))
    expect(canvas.toolSchemas.canvasOps).toHaveProperty(['node.setInputs'])
  })

  it.each(['c1-terse', 'wide'] as const)('attaches guide schemas in %s', async mode => {
    const { server } = await session(mode, 'project', guides)
    const out = textOf(await server.handle(call('guide', { topic: 'timeline' })))
    expect(out.toolSchemas.tools).toHaveProperty(['timeline.validate'])
    expect(out.toolSchemas.canvasOps).toHaveProperty(['timeline.patch'])
  })

  it('runs an operation c2 does not list, directly and through vis_call, and hints where to read it', async () => {
    const { server, sent } = await session('c2')
    const ops = [{ op: 'slot.clear', slotId: 's', expectedRevision: 1 }]
    textOf(await server.handle(call('canvas_apply', { ops })))
    textOf(await server.handle(call('vis_call', { method: 'canvas.apply', params: { ops } })))
    expect(sent().map(r => (r.params as { ops: unknown }).ops)).toEqual([ops, ops])
    const hintOf = async (name: string, args: unknown) => failure(await server.handle(call(name, args))).error.hint
    const read = (methods: string[]) => `Read the exact parameters with vis_describe ${JSON.stringify({ methods })}`
    expect(await hintOf('canvas_apply', { ops: [{ op: 'slot.clear' }] })).toBe(read(['slot.clear']))
    expect(await hintOf('vis_call', { method: 'slot.history', params: {} })).toBe(read(['slot.history']))
    expect(await hintOf('canvas_apply', { ops: [{ op: 'slot.setText' }] })).toBeUndefined()
    expect(await hintOf('session_set_title', {})).toBeUndefined()
  })

  it('runs the abbreviated wide tools and unlisted operations with the full validation, and hints only for those', async () => {
    const { server, sent } = await session('wide')
    const doc = { op: 'timeline.patch', slotId: 's', expectedRevision: 1, ops: [{ kind: 'output.set', output: null }] }
    textOf(await server.handle(call('canvas_apply', { ops: [doc] })))
    textOf(await server.handle(call('vis_call', { method: 'canvas.apply', params: { ops: [doc] } })))
    textOf(await server.handle(call('timeline_validate', { slotId: 's', ops: doc.ops })))
    textOf(await server.handle(call('vis_call', { method: 'timeline.validate', params: { slotId: 's', ops: doc.ops } })))
    const change = { slotId: 's', baseRevision: 1, summary: 'Shorter', changes: [{ target: 'duration', durationS: null }] }
    expect(textOf(await server.handle(call('scene_propose', change))).requestId).toEqual(expect.any(String))
    textOf(await server.handle(call('vis_call', { method: 'scene_propose', params: change })))
    expect(sent().map(r => r.method)).toEqual(['canvas.apply', 'canvas.apply', 'timeline.validate', 'timeline.validate', 'scene.propose', 'scene.propose'])

    const hintOf = async (name: string, args: unknown) => failure(await server.handle(call(name, args))).error.hint
    const read = (methods: string[]) => `Read the exact parameters with vis_describe ${JSON.stringify({ methods })}`
    expect(await hintOf('canvas_apply', { ops: [{ op: 'timeline.patch' }] })).toBe(read(['timeline.patch']))
    expect(await hintOf('timeline_validate', {})).toBe(read(['timeline.validate']))
    expect(await hintOf('scene_propose', { slotId: 's', baseRevision: 1, summary: 'x', changes: [{}] })).toBe(read(['scene.propose']))
    expect(await hintOf('media_get', {})).toBeUndefined()
    expect(sent()).toHaveLength(6)
    expect(textOf(await server.handle(call('vis_describe', { methods: ['timeline.validate'] }))).tools).toHaveProperty(['timeline.validate'])
  })

  it('hides in a work what a work cannot use, in wide', async () => {
    const { server } = await session('wide', 'work')
    const names = (await listOf(server)).map(tool => tool.name)
    expect(names).toEqual(expect.arrayContaining(['canvas_apply', 'text_propose', 'vis_describe', 'vis_call']))
    for (const name of names) expect(name).not.toMatch(/^(providers|font|timeline|scene|script|previz)_/)
  })
})
