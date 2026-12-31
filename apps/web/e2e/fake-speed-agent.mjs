#!/usr/bin/env node
// Speak both native protocols. The browser releases each phase after observing its displays.
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const acp = process.argv.includes('--profile')
const sessionId = 'harbor-' + process.pid
const turnId = 'crossing-' + process.pid
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const native = (method, payload) => send({ method, params: { threadId: sessionId, turnId, ...payload } })
const update = update => send({ method: 'session/update', params: { sessionId, update } })
const usage = { inputTokens: 120, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 80, totalTokens: 200 }

async function stream(phase, delta) {
  const item = { type: 'agentMessage', id: sessionId + phase, text: '' }
  if (!acp) native('item/started', { item })
  while (!existsSync(phase)) {
    if (acp) update({ sessionUpdate: 'agent_message_chunk', messageId: item.id, content: { type: 'text', text: delta } })
    else native('item/agentMessage/delta', { itemId: item.id, delta })
    item.text += delta
    await delay(180)
  }
  if (!acp) native('item/completed', { item })
}

async function respond(id) {
  if (!acp) send({ id, result: { turn: { id: turnId, status: 'inProgress' } } })
  await stream('start-tool', 'Fog drifts across the river. ')
  const item = { type: 'mcpToolCall', id: sessionId + '-tool', server: 'vis', tool: 'canvas_get', arguments: {} }
  if (acp) update({ sessionUpdate: 'tool_call', toolCallId: item.id, title: 'Read canvas', status: 'in_progress' })
  else native('item/started', { item: { ...item, status: 'inProgress' } })
  while (!existsSync('end-tool')) await delay(50)
  if (acp) update({ sessionUpdate: 'tool_call_update', toolCallId: item.id, status: 'completed' })
  else native('item/completed', { item: { ...item, status: 'completed' } })
  await stream('finish-turn', 'A ferry leaves the pier. ')
  if (acp) send({ id, result: { stopReason: 'end_turn', usage } })
  else {
    native('thread/tokenUsage/updated', { tokenUsage: { last: usage, total: usage } })
    native('turn/completed', { turn: { id: turnId, status: 'completed' } })
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  if (id === undefined || !method) return
  if (method === 'turn/start' || method === 'session/prompt') return void respond(id)
  let result = {}
  if (method === 'initialize') result = acp ? { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } : { userAgent: 'fake-speed/1' }
  if (method === 'model/list') result = { data: [], nextCursor: null }
  if (method === 'thread/start' || method === 'thread/resume') result = { thread: { id: sessionId } }
  if (method === 'session/new' || method === 'session/resume') result = { sessionId, configOptions: [] }
  send({ id, result })
}).on('close', () => process.exit(0))
