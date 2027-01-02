import type { CommentThreadView, NodeView, PresenceState } from '@vis/protocol'
import { describe, expect, it } from 'vitest'
import {
  applyCommentChanged, applyPresence, assignColors, createPresenceSender, emptyPresence, filterThreads, FORMER_MEMBER_COLOR, initials, insertMention,
  createRequestIds, isSafeColor, keepsRequestId, mentionCandidates, mentionQuery, mentionSegments, mentionsIn, paletteIndex, parseHostChanged, PERSON_PALETTE, PERSON_PALETTE_HEX, personInfo, personOf, upsertThread, withRequestId,
} from './collaboration'
import { collabMessages } from './collab-messages'
import { timelineJump } from './CollaborationUI'
import { anchorTimecode } from './timeline-comments'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const people = { alice: { name: 'Alice' }, bob: { name: 'Bob Stone' }, carol: { name: 'Carol', color: '#123abc' } }

const thread = (threadId: string, patch: Partial<CommentThreadView> = {}): CommentThreadView => ({
  threadId, anchor: { kind: 'node', nodeId: 'n1' }, revision: 1,
  comments: [{ commentId: `${threadId}-c1`, authorId: 'alice', body: 'Hello', createdAt: 10, revision: 1 }],
  ...patch,
})

describe('timed anchors (RFC 0058 2.6)', () => {
  const cut = { nodeId: 'cut', kind: 'timeline', slots: [
    { slotId: 'cut-main', slotKey: 'main', contentType: 'timeline' }, { slotId: 'cut-notes', slotKey: 'notes', contentType: 'text' },
  ] } as unknown as NodeView
  const nodes = new Map([['cut', cut]])

  it('jumps to the moment, or to where a range starts', () => {
    expect(timelineJump({ kind: 'node', nodeId: 'cut', slotId: 'cut-main', timeMs: 0 }, nodes)).toEqual({ nodeId: 'cut', ms: 0 })
    expect(timelineJump({ kind: 'node', nodeId: 'cut', slotId: 'cut-main', range: { startMs: 1500, endMs: 2500 } }, nodes)).toEqual({ nodeId: 'cut', ms: 1500 })
  })
  it('leaves every other anchor to the canvas', () => {
    expect(timelineJump({ kind: 'canvas', x: 1, y: 2 }, nodes)).toBeUndefined()
    expect(timelineJump({ kind: 'node', nodeId: 'cut' }, nodes)).toBeUndefined()
    expect(timelineJump({ kind: 'node', nodeId: 'cut', slotId: 'cut-notes', timeMs: 10 }, nodes)).toBeUndefined()
    expect(timelineJump({ kind: 'node', nodeId: 'gone', slotId: 'cut-main', timeMs: 10 }, nodes)).toBeUndefined()
  })
  it('reads the time to the millisecond and none from an untimed anchor', () => {
    const anchor = { kind: 'node', nodeId: 'cut', slotId: 'cut-main' } as const
    expect(anchorTimecode({ ...anchor, timeMs: 4070 })).toBe('00:04.070')
    expect(anchorTimecode({ ...anchor, timeMs: 3_723_004 })).toBe('1:02:03.004')
    expect(anchorTimecode({ ...anchor, range: { startMs: 0, endMs: 61_500 } })).toBe('00:00.000 – 01:01.500')
    expect(anchorTimecode(anchor)).toBeUndefined()
    expect(anchorTimecode({ kind: 'canvas', x: 0, y: 0 })).toBeUndefined()
  })
})

describe('runtime.hostChanged', () => {
  it('accepts the collaboration subset and runtimeEpoch of the handshake', () => {
    expect(parseHostChanged({ capabilities: { collaboration: true }, people, userId: 'alice' })).toEqual({ collaboration: true, people, userId: 'alice' })
    expect(parseHostChanged({ runtimeEpoch: 'epoch-1' })).toEqual({ runtimeEpoch: 'epoch-1' })
    expect(parseHostChanged({ capabilities: { collaboration: true }, people, userId: 'alice', runtimeEpoch: 'epoch-1' })).toEqual({ collaboration: true, people, userId: 'alice', runtimeEpoch: 'epoch-1' })
    // Omitted keys stay omitted, so a partial update (only people, say) leaves the rest as it was.
    expect(parseHostChanged({})).toEqual({})
    expect(parseHostChanged({ people })).toEqual({ people })
    expect(parseHostChanged({ capabilities: { collaboration: false } })).toEqual({ collaboration: false })
  })

  it.each([
    ['unknown keys', { capabilities: { collaboration: true }, token: 'x' }],
    ['an empty user id', { capabilities: { collaboration: true }, userId: '' }],
    ['an empty runtime epoch', { runtimeEpoch: '' }],
    ['a non-string runtime epoch', { runtimeEpoch: 42 }],
    ['a nameless person', { capabilities: { collaboration: true }, people: { a: { name: '' } } }],
    ['a non-boolean capability', { capabilities: { collaboration: 'yes' } }],
    ['an array', []],
    ['null', null],
  ])('rejects %s', (_label, params) => {
    expect(parseHostChanged(params)).toBeNull()
  })
})

describe('people colors', () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
  }
  const contrast = (a: string, b: string) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
    return (x! + 0.05) / (y! + 0.05)
  }

  it('has eight distinct theme tokens that match theme.css', () => {
    expect(new Set(PERSON_PALETTE).size).toBe(8)
    const theme = readFileSync(fileURLToPath(new URL('../../../../packages/ui-kit/src/theme.css', import.meta.url)), 'utf8')
    PERSON_PALETTE_HEX.forEach((hex, index) => expect(theme).toContain(`--vis-person-${index + 1}: ${hex};`))
  })

  // Names always sit on a tag filled with the person's color in dark ink, so they stay readable on any canvas;
  // the outline itself must stand out from the dark canvas (WCAG 1.4.11 non-text contrast, 3:1).
  it('keeps name tags readable and outlines visible', () => {
    for (const hex of PERSON_PALETTE_HEX) {
      expect(contrast(hex, '#141414'), hex).toBeGreaterThanOrEqual(4.5)
      expect(contrast(hex, '#262626'), hex).toBeGreaterThanOrEqual(3)
    }
  })

  it('derives a stable color from the user id', () => {
    expect(paletteIndex('alice')).toBe(paletteIndex('alice'))
    expect(assignColors(['alice'], people).get('alice')).toBe(PERSON_PALETTE[paletteIndex('alice')])
  })

  it('avoids collisions among active participants in join order', () => {
    const ids = Array.from({ length: 40 }, (_, index) => `user-${index}`)
    const clash = ids.filter(id => paletteIndex(id) === paletteIndex(ids[0]!)).slice(0, 2)
    expect(clash).toHaveLength(2)
    const colors = assignColors(clash, undefined)
    expect(colors.get(clash[0]!)).toBe(PERSON_PALETTE[paletteIndex(clash[0]!)])
    expect(colors.get(clash[1]!)).not.toBe(colors.get(clash[0]!))
    const eight = assignColors(ids.slice(0, 8), undefined)
    expect(new Set(eight.values()).size).toBe(8)
  })

  it('uses a valid host color and refuses anything that is not a plain hex or palette token', () => {
    expect(assignColors(['carol'], people).get('carol')).toBe('#123abc')
    for (const color of ['#abc', '#abcd', '#a1b2c3', '#a1b2c3d4', 'var(--vis-person-3)']) expect(isSafeColor(color), color).toBe(true)
    for (const color of ['red', 'url(https://example.com/x)', 'expression(alert(1))', '#ggg', 'var(--vis-danger)', '#12', '']) expect(isSafeColor(color), color).toBe(false)
    expect(assignColors(['x'], { x: { name: 'X', color: 'url(javascript:alert(1))' } }).get('x')).toMatch(/^var\(--vis-person-[1-8]\)$/)
  })

  it('renders an unknown id as a former member in both languages and never shows the raw id', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const info = personInfo('gone-123', people, new Map(), collabMessages[locale].formerMember)
      expect(info).toEqual({ userId: 'gone-123', name: locale === 'en' ? 'Former member' : '前成员', color: FORMER_MEMBER_COLOR, former: true })
    }
  })

  it('keeps only http(s) and data image avatars', () => {
    expect(personInfo('a', { a: { name: 'A', avatar: 'https://example.com/a.png' } }, new Map(), '').avatar).toBe('https://example.com/a.png')
    expect(personInfo('a', { a: { name: 'A', avatar: 'javascript:alert(1)' } }, new Map(), '').avatar).toBeUndefined()
  })

  it('makes short initials', () => {
    expect(initials('Bob Stone')).toBe('BS')
    expect(initials('alice')).toBe('AL')
    expect(initials('王小明')).toBe('王')
    expect(initials('  ')).toBe('?')
  })
})

describe('presence sender', () => {
  function clock() {
    let now = 0
    const timers: { at: number; callback: () => void; id: number }[] = []
    let next = 0
    return {
      timers: {
        now: () => now,
        setTimeout: (callback: () => void, ms: number) => { const id = ++next; timers.push({ at: now + ms, callback, id }); return id },
        clearTimeout: (id: unknown) => { const index = timers.findIndex(timer => timer.id === id); if (index >= 0) timers.splice(index, 1) },
      },
      advance(ms: number) {
        const end = now + ms
        while (true) {
          timers.sort((a, b) => a.at - b.at)
          const due = timers[0]
          if (!due || due.at > end) break
          timers.shift()
          now = due.at
          due.callback()
        }
        now = end
      },
    }
  }

  it('sends at most ten updates per second and always the merged full state', () => {
    const time = clock()
    const sent: { at: number; state: PresenceState }[] = []
    const sender = createPresenceSender(state => sent.push({ at: time.timers.now(), state }), 100, time.timers)
    for (let index = 0; index < 300; index++) {
      sender.update({ cursor: { x: index, y: index } })
      if (index === 5) sender.update({ selection: ['a', 'b'] })
      time.advance(10)
    }
    time.advance(200)
    expect(sent.length).toBeLessThanOrEqual(31)
    expect(sent.length).toBeGreaterThanOrEqual(29)
    for (let index = 1; index < sent.length; index++) expect(sent[index]!.at - sent[index - 1]!.at).toBeGreaterThanOrEqual(100)
    expect(sent.at(-1)!.state).toEqual({ cursor: { x: 299, y: 299 }, selection: ['a', 'b'] })
  })

  it('sends the first change immediately, skips no-op updates and caps the selection at the schema limit', () => {
    const time = clock()
    const sent: PresenceState[] = []
    const sender = createPresenceSender(state => sent.push(state), 100, time.timers)
    sender.update({ cursor: null })
    expect(sent).toEqual([{ cursor: null }])
    sender.update({ cursor: null })
    time.advance(500)
    expect(sent).toHaveLength(1)
    sender.update({ selection: Array.from({ length: 250 }, (_, index) => `n${index}`) })
    expect(sent.at(-1)!.selection).toHaveLength(200)
  })

  it('flushes a pending update and drops it on reset', () => {
    const time = clock()
    const sent: PresenceState[] = []
    const sender = createPresenceSender(state => sent.push(state), 100, time.timers)
    sender.update({ editing: { nodeId: 'n1' } })
    sender.update({ editing: null })
    expect(sent).toHaveLength(1)
    sender.flush()
    expect(sent.at(-1)).toEqual({ editing: null })
    sender.update({ cursor: { x: 1, y: 1 } })
    sender.reset()
    time.advance(500)
    expect(sent).toHaveLength(2)
  })

  it('resends the merged state after a reconnect, throttled, and nothing before anything was shared', () => {
    const time = clock()
    const sent: PresenceState[] = []
    const sender = createPresenceSender(state => sent.push(state), 100, time.timers)
    sender.resend({ cursor: null })
    time.advance(500)
    expect(sent).toEqual([])
    sender.update({ viewport: { x: 1, y: 2, zoom: 1 }, selection: ['n1'], cursor: { x: 5, y: 5 } })
    time.advance(500)
    sender.resend({ cursor: null })
    expect(sent.at(-1)).toEqual({ viewport: { x: 1, y: 2, zoom: 1 }, selection: ['n1'], cursor: null })
    expect(sent).toHaveLength(2)
    // Identical state, but the host lost it: it goes out again, still within the rate limit.
    sender.resend()
    expect(sent).toHaveLength(2)
    time.advance(100)
    expect(sent).toHaveLength(3)
    expect(sent[2]).toEqual(sent[1])
  })
})

describe('presence state', () => {
  it('adds people in join order, removes them at once on null, and ignores our own echo and other projects', () => {
    let presence = emptyPresence()
    presence = applyPresence(presence, { spaceId: 's', userId: 'bob', state: { cursor: { x: 1, y: 2 } } }, 's', 'alice')
    presence = applyPresence(presence, { spaceId: 's', userId: 'carol', state: {} }, 's', 'alice')
    presence = applyPresence(presence, { spaceId: 's', userId: 'bob', state: { cursor: null } }, 's', 'alice')
    expect(presence.joinOrder).toEqual(['bob', 'carol'])
    expect(presence.states.get('bob')).toEqual({ cursor: null })
    expect(applyPresence(presence, { spaceId: 's', userId: 'alice', state: {} }, 's', 'alice')).toBe(presence)
    expect(applyPresence(presence, { spaceId: 'other', userId: 'dave', state: {} }, 's', 'alice')).toBe(presence)
    presence = applyPresence(presence, { spaceId: 's', userId: 'bob', state: null }, 's', 'alice')
    expect(presence.joinOrder).toEqual(['carol'])
    expect(presence.states.has('bob')).toBe(false)
  })
})

describe('threads', () => {
  it('upserts by revision and leaves threads alone on an ID-only comment.changed', () => {
    let threads = upsertThread(new Map(), thread('t1', { revision: 2 }))
    expect(upsertThread(threads, thread('t1', { revision: 1 }))).toBe(threads)
    threads = applyCommentChanged(threads, { spaceId: 's', threadId: 't1', thread: thread('t1', { revision: 3, resolvedAt: 5 }) }, 's')
    expect(threads.get('t1')!.resolvedAt).toBe(5)
    expect(applyCommentChanged(threads, { spaceId: 'other', threadId: 't1' }, 's')).toBe(threads)
    // RFC C019 §7.5: an ID-only notification (e.g. an agent reply) is not a deletion; the store rereads the list.
    expect(applyCommentChanged(threads, { spaceId: 's', threadId: 't1' }, 's')).toBe(threads)
    expect(applyCommentChanged(threads, { spaceId: 's', threadId: 'agent-new' }, 's')).toBe(threads)
  })

  it('filters open, resolved, mentions and assignments', () => {
    const threads = new Map([
      ['open', thread('open')],
      ['resolved', thread('resolved', { resolvedAt: 20, resolvedBy: 'alice' })],
      ['mention', thread('mention', { comments: [{ commentId: 'm', authorId: 'bob', body: '@Alice look', mentions: ['alice'], createdAt: 30, revision: 1 }] })],
      ['deleted-mention', thread('deleted-mention', { comments: [{ commentId: 'd', authorId: 'bob', body: '', mentions: ['alice'], createdAt: 5, deletedAt: 6, revision: 2 }] })],
      ['review', thread('review', { review: { requestedBy: 'bob', status: 'open', reviewers: [{ userId: 'alice' }] } })],
      ['review-done', thread('review-done', { review: { requestedBy: 'bob', status: 'complete', reviewers: [{ userId: 'alice', answer: 'approved', answeredAt: 9 }] } })],
    ])
    const ids = (status: 'open' | 'resolved', mentionsMe = false, assignedToMe = false) => filterThreads(threads, { status, mentionsMe, assignedToMe }, 'alice').map(item => item.threadId)
    expect(ids('open')).toEqual(['mention', 'deleted-mention', 'open', 'review', 'review-done'].sort((a, b) => {
      const at = (id: string) => Math.max(...threads.get(id)!.comments.map(comment => comment.editedAt ?? comment.createdAt))
      return at(b) - at(a) || a.localeCompare(b)
    }))
    expect(ids('resolved')).toEqual(['resolved'])
    expect(ids('open', true)).toEqual(['mention'])
    expect(ids('open', false, true)).toEqual(['review'])
    expect(filterThreads(threads, { status: 'open', mentionsMe: true, assignedToMe: false }, undefined)).toEqual([])
  })
})

describe('@mentions', () => {
  it('finds the query at the caret only after whitespace or at the start', () => {
    expect(mentionQuery('@al', 3)).toEqual({ start: 0, query: 'al' })
    expect(mentionQuery('hi @Bo', 6)).toEqual({ start: 3, query: 'Bo' })
    expect(mentionQuery('mail me@example', 15)).toBeNull()
    expect(mentionQuery('hi @Bob there', 13)).toBeNull()
  })

  it('inserts the readable name and submits only ids still named in the body', () => {
    const inserted = insertMention('Thanks @bo', 10, 'Bob Stone')!
    expect(inserted).toEqual({ text: 'Thanks @Bob Stone ', caret: 18 })
    expect(mentionsIn(`${inserted.text}and @Alice`, ['bob', 'alice', 'bob'], people)).toEqual(['bob', 'alice'])
    expect(mentionsIn('Thanks, nobody', ['bob'], people)).toEqual([])
    expect(mentionsIn('@Ghost', ['ghost'], people)).toEqual([])
  })

  it('splits a body into plain text and mentioned names only, never markup', () => {
    const named = { al: { name: 'Al' }, alice: { name: 'Alice' }, bob: { name: 'Bob Stone' } }
    expect(mentionSegments('@Alice and @Al, see <img src=x onerror=alert(1)>', ['al', 'alice'], named)).toEqual([
      { text: '@Alice', userId: 'alice' }, { text: ' and ' }, { text: '@Al', userId: 'al' }, { text: ', see <img src=x onerror=alert(1)>' },
    ])
    // Someone named in the text but not mentioned stays plain; so does a former member.
    expect(mentionSegments('hi @Bob Stone', [], named)).toEqual([{ text: 'hi @Bob Stone' }])
    expect(mentionSegments('hi @Ghost', ['ghost'], named)).toEqual([{ text: 'hi @Ghost' }])
    expect(mentionSegments('', ['al'], named)).toEqual([{ text: '' }])
  })

  it('counts a mention only when the whole name is there, ending at a boundary', () => {
    const named = { al: { name: 'Al' }, alice: { name: 'Alice' } }
    expect(mentionsIn('@Al please', ['alice', 'al'], named)).toEqual(['al'])
    expect(mentionsIn('@Alice, @Al.', ['alice', 'al'], named)).toEqual(['alice', 'al'])
    expect(mentionsIn('@Alice', ['al'], named)).toEqual([])
    expect(mentionsIn('mail@Al', ['al'], named)).toEqual([])
    expect(mentionsIn('@Alice @Al', ['al'], named)).toEqual(['al'])
  })

  it('looks people up by own keys only', () => {
    expect(personOf(people, 'constructor')).toBeUndefined()
    expect(personOf(people, 'toString')).toBeUndefined()
    expect(personOf(people, 'alice')).toEqual({ name: 'Alice' })
    expect(mentionsIn('@undefined', ['constructor'], people)).toEqual([])
  })

  it('lists people by prefix first, then by substring', () => {
    expect(mentionCandidates(people, 'o').map(item => item.userId)).toEqual(['bob', 'carol'])
    expect(mentionCandidates(people, 'b').map(item => item.userId)).toEqual(['bob'])
    expect(mentionCandidates(people, '').map(item => item.userId)).toEqual(['alice', 'bob', 'carol'])
  })
})

it('keeps a request id only across transport failures', () => {
  expect(keepsRequestId({ code: 'unavailable' })).toBe(true)
  expect(keepsRequestId({ code: 'revision_conflict' })).toBe(false)
  expect(keepsRequestId(new Error('x'))).toBe(false)
})

describe('request ids', () => {
  const unavailable = Object.assign(new Error('offline'), { code: 'unavailable' })
  const conflict = Object.assign(new Error('stale'), { code: 'revision_conflict' })
  const counter = () => { let n = 0; return () => `id-${++n}` }

  it('reuses an id only to retry the exact same call after unavailable', async () => {
    const ids = createRequestIds(counter())
    const seen: string[] = []
    const fail = (error: Error) => (id: string) => { seen.push(id); return Promise.reject(error) }
    const ok = (id: string) => { seen.push(id); return Promise.resolve(id) }
    await expect(withRequestId(ids, 'comment.reply', { threadId: 't1', body: 'Hi' }, fail(unavailable))).rejects.toBe(unavailable)
    await withRequestId(ids, 'comment.reply', { threadId: 't1', body: 'Hi' }, ok)
    expect(seen).toEqual(['id-1', 'id-1'])
    // After success the same call again is a new write.
    await withRequestId(ids, 'comment.reply', { threadId: 't1', body: 'Hi' }, ok)
    expect(seen.at(-1)).toBe('id-2')
  })

  it('gets a fresh id when anything about the call changes, or after any other failure', async () => {
    const ids = createRequestIds(counter())
    const seen: string[] = []
    const run = (method: string, params: unknown, error?: Error) => withRequestId(ids, method, params, id => { seen.push(id); return error ? Promise.reject(error) : Promise.resolve() }).catch(() => {})
    await run('comment.edit', { commentId: 'c1', body: 'A', expectedRevision: 1 }, unavailable)
    await run('comment.edit', { commentId: 'c1', body: 'B', expectedRevision: 1 })
    await run('comment.edit', { commentId: 'c1', body: 'B', expectedRevision: 2 }, unavailable)
    await run('comment.edit', { commentId: 'c1', body: 'B', expectedRevision: 3 })
    await run('comment.resolve', { threadId: 't1', expectedRevision: 1 }, conflict)
    await run('comment.resolve', { threadId: 't1', expectedRevision: 1 })
    expect(seen).toEqual(['id-1', 'id-2', 'id-3', 'id-4', 'id-5', 'id-6'])
  })
})
