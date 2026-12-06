// RFC 0057 Phase 2: the local FTS5 history index. space.db is seeded directly; the index is derived from it.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { HISTORY_LIMITS, METHODS, type MethodParams } from '@vis/protocol'
import { openSpaceDb, openSqliteFile, spaceSchema as s, type SpaceDb } from '@vis/storage'
import { createHistorySearch, HISTORY_INDEX_FILE, removeHistoryIndex, type HistorySearch, type HistoryVisibility } from './history-search'
import { upsertItem } from '@vis/workbench-core'
import { UI_VISIBILITY } from './history-visibility'

let dir: string
let db: SpaceDb
let history: HistorySearch
let clock = 1_000

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vis-history-'))
  db = openSpaceDb(join(dir, 'space.db'))
  history = createHistorySearch({ dir, space: db })
  clock = 1_000
})
afterEach(() => {
  history.close()
  db.$client.close()
  rmSync(dir, { recursive: true, force: true })
})

const all: HistoryVisibility = UI_VISIBILITY
const search = (query: string, visibility: HistoryVisibility = all, extra: Partial<MethodParams<'history.search'>> = {}) =>
  history.search(METHODS['history.search'].params.parse({ query, ...extra }), visibility)

function workItem(id: string, parentId: string | null = null) {
  db.insert(s.workItems).values({ id, parentId, title: id, workDir: `/w/${id}`, createdBy: { kind: 'user' }, statusChangedAt: 1, createdAt: 1 }).run()
}
function session(id: string, workItemId: string | null, title = `Session ${id}`) {
  db.insert(s.sessions).values({ id, workItemId, agentKind: 'codex', title, createdAt: 1 }).run()
}
let seq = 0
/** A transcript item; user items point at a messages row whose author_input says whether the author typed it. */
function item(sessionId: string, kind: 'user' | 'assistant_text' | 'reasoning' | 'tool_result', text: string, opts: { authorInput?: boolean; itemId?: string } = {}) {
  const at = ++clock
  const itemId = opts.itemId ?? `item_${++seq}`
  let messageId: string | undefined
  if (kind === 'user') {
    messageId = `msg_${itemId}`
    db.insert(s.messages).values({ id: messageId, sessionId, text, authorInput: opts.authorInput ?? false, deliveryState: 'delivered', createdAt: at }).run()
  }
  db.insert(s.transcriptEntries).values({ sessionId, itemId, createdSeq: ++seq, revision: 1, kind, payload: { text, ...(messageId ? { messageId } : {}) }, createdAt: at, updatedAt: at }).run()
  return { itemId, messageId }
}
function workMessage(id: string, workItemId: string, body: string, authorInput = false) {
  db.insert(s.workMessages).values({ id, workItemId, kind: 'reply', from: { kind: 'user' }, to: 'child', body, authorInput, createdAt: ++clock }).run()
}

it('matches a three-character Chinese infix through trigram and falls back to a bounded scan for one and two characters', () => {
  workItem('w1')
  session('s1', 'w1')
  item('s1', 'user', '第一镜：清晨的码头雾气很重', { authorInput: true })
  item('s1', 'assistant_text', '好的，码头改成夜景')
  expect(search('码头雾').hits.map(hit => hit.snippet)).toEqual(['第一镜：清晨的码头雾气很重'])
  expect(search('码头').hits).toHaveLength(2)
  expect(search('雾').hits.map(hit => hit.kind)).toEqual(['user'])
  // Reasoning and tool results never enter the index
  item('s1', 'reasoning', '内部推理：码头')
  item('s1', 'tool_result', '工具输出：码头')
  expect(search('码头').hits).toHaveLength(2)
})

it('caps hits at 20, snippets at 300 characters and the payload at 16 KiB', () => {
  workItem('w1')
  session('s1', 'w1')
  for (let index = 0; index < 25; index++) item('s1', 'assistant_text', `rain scene ${index} ${'x'.repeat(2_000)}`)
  const result = search('rain scene')
  expect(result.truncated).toBe(true)
  expect(result.hits.length).toBeLessThanOrEqual(HISTORY_LIMITS.hits)
  for (const hit of result.hits) expect(hit.snippet.length).toBeLessThanOrEqual(HISTORY_LIMITS.snippet)
  expect(Buffer.byteLength(JSON.stringify(result.hits))).toBeLessThanOrEqual(HISTORY_LIMITS.bytes)
  // Newest first, with the session title for the author
  expect(result.hits[0]!.snippet).toContain('rain scene 24')
  expect(result.hits[0]).toMatchObject({ source: 'transcript', sessionId: 's1', sessionTitle: 'Session s1' })
  expect(search('rain scene', all, { limit: 3 }).hits).toHaveLength(3)
})

it('follows updated_at, so a streamed item that gains a revision replaces its indexed text', () => {
  workItem('w1')
  session('s1', 'w1')
  const { itemId } = item('s1', 'assistant_text', 'draft about lanterns')
  expect(search('lanterns').hits).toHaveLength(1)
  db.$client.prepare('update transcript_entries set payload = ?, revision = 2, updated_at = ? where item_id = ?').run(JSON.stringify({ text: 'final about neon signs' }), ++clock, itemId)
  expect(search('lanterns').hits).toEqual([])
  expect(search('neon signs').hits.map(hit => hit.id)).toEqual([`s1/${itemId}`])
})

it('rebuilds in full after the index file is deleted or damaged', () => {
  workItem('w1')
  session('s1', 'w1')
  item('s1', 'assistant_text', 'cold key light only')
  expect(search('key light').hits).toHaveLength(1)
  history.close()
  removeHistoryIndex(dir)
  expect(existsSync(join(dir, HISTORY_INDEX_FILE))).toBe(false)
  expect(search('key light').hits).toHaveLength(1)
  expect(existsSync(join(dir, HISTORY_INDEX_FILE))).toBe(true)
  history.close()
  removeHistoryIndex(dir)
  writeFileSync(join(dir, HISTORY_INDEX_FILE), 'not a database, just bytes that are long enough to look like a header')
  expect(search('key light').hits).toHaveLength(1)
})

it('redacts secret-like text before it is indexed', () => {
  workItem('w1')
  session('s1', 'w1')
  const openAiLike = ['sk', 'proj4f7Q9xZ2LmN8vB3kR6tY1wPa'].join('-')
  item('s1', 'user', `use key ${openAiLike} for the render farm`, { authorInput: true })
  const hits = search('render farm').hits
  expect(hits).toHaveLength(1)
  expect(hits[0]!.snippet).not.toContain(openAiLike)
  history.close()
  expect(readFileSync(join(dir, HISTORY_INDEX_FILE)).includes(Buffer.from(openAiLike))).toBe(false)
  expect(search(openAiLike.slice(3, 20)).hits).toEqual([])
})

it('returns quoteSource only for bodies the author typed', () => {
  workItem('w1')
  session('s1', 'w1')
  const typed = item('s1', 'user', 'never use dusk warmth', { authorInput: true })
  // A work delivery or a product task message renders as a user item but was not typed by the author
  item('s1', 'user', 'brief: never use dusk warmth either')
  workMessage('wm_typed', 'w1', 'reply: never use dusk warmth here', true)
  // A generated notice with from.kind = 'user' cannot certify a quote
  workMessage('wm_notice', 'w1', 'deleted: never use dusk warmth notice')
  const sources = Object.fromEntries(search('dusk warmth').hits.map(hit => [hit.snippet, hit.quoteSource ?? null]))
  expect(sources).toEqual({
    'never use dusk warmth': { source: 'message', id: typed.messageId },
    'brief: never use dusk warmth either': null,
    'reply: never use dusk warmth here': { source: 'work_message', id: 'wm_typed' },
    'deleted: never use dusk warmth notice': null,
  })
})

it('filters by visibility and the since bound inside the query, and indexes resolved proposal reasons only', () => {
  workItem('root')
  workItem('child', 'root')
  workItem('sibling', 'root')
  session('s_root', 'root')
  session('s_child', 'child')
  session('s_sibling', 'sibling')
  item('s_root', 'user', 'parent chat about the harbor', { authorInput: true })
  item('s_child', 'assistant_text', 'child chat about the harbor')
  workMessage('wm_child', 'child', 'child brief about the harbor')
  workMessage('wm_sibling', 'sibling', 'sibling brief about the harbor')
  const childView: HistoryVisibility = { sessionIds: ['s_child'], workItemIds: ['child'], proposalSessionIds: ['s_child'] }
  expect(search('harbor', childView).hits.map(hit => hit.snippet).sort()).toEqual(['child brief about the harbor', 'child chat about the harbor'])
  const bound = clock
  item('s_root', 'assistant_text', 'later harbor note')
  expect(search('harbor', { ...all, since: bound + 1 }).hits.map(hit => hit.snippet)).toEqual(['later harbor note'])
  // Open proposals are not history yet; resolved reasons and reject reasons are
  const base = { requestId: 'r', sessionId: 's_root', action: 'create' as const, payload: {}, fingerprint: 'f', createdAt: ++clock }
  db.insert(s.memoryProposals).values({ ...base, id: 'p_open', reason: 'open harbor reason', status: 'pending' }).run()
  db.insert(s.memoryProposals).values({ ...base, id: 'p_done', reason: 'resolved harbor reason', status: 'rejected', rejectReason: 'harbor reject note', resolvedAt: ++clock }).run()
  expect(search('harbor', all, { sources: ['proposal'] }).hits.map(hit => [hit.id, hit.kind])).toEqual([['p_done:reason', 'reason'], ['p_done:reject', 'reject_reason']])
})

it('drops an index row whose source is gone instead of returning it', () => {
  workItem('w1')
  session('s1', 'w1')
  item('s1', 'assistant_text', 'ephemeral harbor line', { itemId: 'gone' })
  expect(search('harbor').hits).toHaveLength(1)
  db.$client.prepare("delete from transcript_entries where item_id = 'gone'").run()
  expect(search('harbor').hits).toEqual([])
})

it('masks session titles like bodies, so no part of a hit carries the unmasked value', () => {
  workItem('w1')
  const openAiLike = ['sk', 'proj4f7Q9xZ2LmN8vB3kR6tY1wPa'].join('-')
  session('s1', 'w1', `Render farm ${openAiLike}`)
  item('s1', 'assistant_text', `harmless lighthouse note ${openAiLike}`)
  const result = search('lighthouse')
  expect(result.hits).toHaveLength(1)
  expect(result.hits[0]!.sessionTitle).toContain('Render farm')
  expect(JSON.stringify(result)).not.toContain(openAiLike)
})

it('checks replacement pages against space.db too, and judges truncation from the rows that survive', () => {
  workItem('w1')
  session('s1', 'w1')
  for (let n = 0; n < 9; n++) item('s1', 'assistant_text', `harbor line ${n}`, { itemId: `h${n}` })
  expect(search('harbor').hits).toHaveLength(9)
  // The seven newest disappear from the source; a limit of two must not return any of them from a later page
  db.$client.prepare("delete from transcript_entries where item_id in ('h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8')").run()
  const result = search('harbor', all, { limit: 2 })
  expect(result.hits.map(hit => hit.id)).toEqual(['s1/h1', 's1/h0'])
  expect(result.truncated).toBe(false)
})

it('drops the old words of an item revised to empty text', () => {
  workItem('w1')
  session('s1', 'w1')
  const { itemId } = item('s1', 'assistant_text', 'words about a red umbrella')
  expect(search('red umbrella').hits).toHaveLength(1)
  db.$client.prepare('update transcript_entries set payload = ?, revision = 2, updated_at = ? where item_id = ?').run(JSON.stringify({ text: '' }), ++clock, itemId)
  expect(search('red umbrella').hits).toEqual([])
  expect(search('umbrella', all, { sources: ['transcript'] }).hits).toEqual([])
})

it('rebuilds once when a file carries the index version but not its tables', () => {
  workItem('w1')
  session('s1', 'w1')
  item('s1', 'assistant_text', 'cold key light only')
  history.close()
  removeHistoryIndex(dir)
  const foreign = openSqliteFile(join(dir, HISTORY_INDEX_FILE))
  foreign.exec('create table docs(body text); create table unrelated(x integer); pragma user_version = 1;')
  foreign.close()
  expect(search('key light').hits).toHaveLength(1)
  expect(search('key light').hits).toHaveLength(1)
})

it('drops an item revised to an ineligible kind, at catch-up and when a candidate is checked', () => {
  workItem('w1')
  session('s1', 'w1')
  const { itemId } = item('s1', 'assistant_text', 'the lighthouse beam sweeps twice')
  expect(search('lighthouse beam').hits).toHaveLength(1)
  // The ordinary transcript writer revises the item into reasoning with the same words
  db.transaction(tx => upsertItem(tx, { sessionId: 's1', itemId, revision: 2, turnId: null, kind: 'reasoning', payload: { text: 'the lighthouse beam sweeps twice' } }, ++clock))
  expect(search('lighthouse beam').hits).toEqual([])
  expect(search('beam', all, { sources: ['transcript'] }).hits).toEqual([])
  // A kind change the watermark never sees is still caught when the candidate is checked against space.db
  const second = item('s1', 'assistant_text', 'the harbor bell rings at dusk')
  expect(search('harbor bell').hits).toHaveLength(1)
  db.$client.prepare("update transcript_entries set kind = 'tool_result' where item_id = ?").run(second.itemId)
  expect(search('harbor bell').hits).toEqual([])
})

it('rebuilds once when a version-matched file lacks the keys its upserts need', () => {
  workItem('w1')
  session('s1', 'w1')
  item('s1', 'assistant_text', 'warm practical lamps only')
  history.close()
  removeHistoryIndex(dir)
  const foreign = openSqliteFile(join(dir, HISTORY_INDEX_FILE))
  foreign.exec(`create virtual table docs using fts5(body, ref unindexed, source unindexed, kind unindexed, session_id unindexed, work_item_id unindexed, at unindexed, quote unindexed, tokenize = 'trigram');
    create table refs(ref text, doc integer not null); create table marks(source text, value integer not null); pragma user_version = 1;`)
  foreign.close()
  expect(search('practical lamps').hits).toHaveLength(1)
  expect(search('practical lamps').hits).toHaveLength(1)
})
