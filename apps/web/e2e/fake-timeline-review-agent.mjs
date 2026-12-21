#!/usr/bin/env node
// Fake `codex app-server` for RFC 0058 1.3 review e2e: deterministic timeline writes and proposals through the real vis
// MCP and gateway, never a model call. A turn's first line is `timeline-review <action> <json>`.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const send = value => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`)
const notify = (method, params) => send({ method, params })
const thread = 'timeline-review-fixture'
let mcp
// studiod may start a new app-server per turn: ids must stay unique across processes, or the transcript merges them
const instance = randomUUID().slice(0, 8)
let toolSeq = 0
let turnSeq = 0
let buffer = ''

/** Calls one vis MCP tool and reports it as an item, like a real turn; resolves { ok, output } instead of throwing */
async function tool(turnId, name, args = {}) {
  const id = `review-tool-${instance}-${++toolSeq}`
  const item = { id, type: 'mcpToolCall', server: 'vis', tool: name, arguments: args, status: 'inProgress' }
  notify('item/started', { threadId: thread, turnId, item })
  const result = await new Promise((resolve, reject) => {
    const env = Array.isArray(mcp.env) ? Object.fromEntries(mcp.env.map(({ name, value }) => [name, value])) : mcp.env
    const child = execFile(mcp.command, mcp.args, { env: { ...process.env, ...env } }, (error, stdout) => {
      if (error) { reject(error); return }
      try { resolve(stdout.trim().split('\n').map(line => JSON.parse(line)).find(message => message.id === 1).result) }
      catch (cause) { reject(cause) }
    })
    child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })}\n`)
  })
  notify('item/completed', { threadId: thread, turnId, item: { ...item, status: result.isError ? 'failed' : 'completed', result } })
  return { ok: !result.isError, output: JSON.parse(result.content.find(entry => entry.type === 'text').text) }
}

async function must(turnId, name, args) {
  const { ok, output } = await tool(turnId, name, args)
  if (!ok) throw new Error(`${name} failed: ${JSON.stringify(output.error)}`)
  return output
}

async function timelineNamed(turnId, title) {
  const { nodes } = await must(turnId, 'canvas_get')
  const node = nodes.find(candidate => candidate.kind === 'timeline' && candidate.title === title)
  if (!node) throw new Error(`No timeline titled ${title}`)
  return { node, slot: node.slots.find(slot => slot.slotKey === 'main') }
}

/** The same candidate every time: the timeline without its last video clip */
function withoutLastClip(doc) {
  const next = structuredClone(doc)
  const video = next.tracks.find(track => track.kind === 'video')
  if (!video?.clips.length) throw new Error('The timeline has no video clip to drop')
  video.clips.pop()
  return next
}

async function run(turnId, action, args) {
  if (action === 'create') {
    const { nodes } = await must(turnId, 'canvas_get')
    const sources = args.sources.map(title => nodes.find(node => node.title === title)?.nodeId)
    if (sources.some(id => !id)) throw new Error('Missing source nodes')
    const created = await must(turnId, 'canvas_apply', { ops: [{ op: 'node.create', tempId: 'cut', kind: 'timeline', title: args.title, x: 900, y: 120, content: { timelineFrom: sources } }] })
    return `Created ${created.idMap.cut}`
  }
  if (action === 'direct') {
    const { node, slot } = await timelineNamed(turnId, args.title)
    const saved = await must(turnId, 'canvas_apply', { ops: [{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc: withoutLastClip(slot.content.doc) }] })
    return `Edited ${node.nodeId} to revision ${saved.slotRevisions[slot.slotId]}`
  }
  if (action === 'propose') {
    const { slot } = await timelineNamed(turnId, args.title)
    const doc = withoutLastClip(slot.content.doc)
    // A direct write to the author's cut is refused; the dry run says why, and the proposal goes to the author instead
    const direct = await tool(turnId, 'canvas_apply', { ops: [{ op: 'timeline.set', slotId: slot.slotId, expectedRevision: slot.revision, doc }] })
    if (direct.ok) throw new Error('The direct write to an author cut was accepted')
    const validated = await must(turnId, 'timeline_validate', { slotId: slot.slotId, expectedRevision: slot.revision, doc })
    const proposed = await must(turnId, 'timeline_propose', { slotId: slot.slotId, baseRevision: slot.revision, summary: args.summary, doc })
    return `Proposed ${proposed.proposalId} after ${direct.output.error?.reason ?? direct.output.error?.code} with reviewRequired ${validated.reviewRequired}`
  }
  throw new Error(`Unknown timeline-review action ${action}`)
}

async function receive(message) {
  if (message.id === undefined || !message.method) return
  const { id, method, params } = message
  if (method === 'initialize') return send({ id, result: { userAgent: 'fake-timeline-review/0' } })
  if (method === 'model/list') return send({ id, result: { data: [], nextCursor: null } })
  if (method === 'thread/start' || method === 'thread/resume') {
    mcp = Object.values(params.config.mcp_servers)[0]
    return send({ id, result: { thread: { id: thread } } })
  }
  if (method === 'turn/start') {
    const turnId = `review-turn-${instance}-${++turnSeq}`
    send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
    const text = (params.input ?? []).filter(entry => entry.type === 'text').map(entry => entry.text).join('\n')
    const line = text.split('\n').find(entry => entry.startsWith('timeline-review ')) ?? ''
    const [, action, ...rest] = line.split(' ')
    try {
      const reply = await run(turnId, action, JSON.parse(rest.join(' ') || '{}'))
      notify('item/completed', { threadId: thread, turnId, item: { id: `answer-${turnId}`, type: 'agentMessage', text: reply } })
      notify('turn/completed', { threadId: thread, turn: { id: turnId, status: 'completed' } })
    } catch (error) {
      notify('turn/completed', { threadId: thread, turn: { id: turnId, status: 'failed', error: { message: error.message } } })
    }
    return
  }
  send({ id, result: {} })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
    const message = JSON.parse(buffer.slice(0, nl))
    buffer = buffer.slice(nl + 1)
    void receive(message)
  }
})
process.stdin.on('end', () => process.exit(0))
