import { describe, expect, it } from 'vitest'
import type { LibraryAsset } from '@vis/protocol'
import { assetEditSession, beginRead, clearTagDraftScope, clearTagDraftScopes, labelScopeCount, revokeLabelEdits } from './asset-session'
import { labelsOf } from './metadata'
import type { LabelsHost } from './state'

const record = (patch: Partial<LibraryAsset> = {}) => ({
  assetId: 'a', kind: 'image', origin: 'import', displayName: 'A', category: null, effectiveCategory: null, tags: [], archived: false, revision: 1,
  createdAt: 1, labeledBy: null, userFields: [], versionCount: 1, usage: { count: 0, nodeIds: [] }, entityIds: [],
  latest: { assetVersionId: 'v', assetId: 'a', version: 1, kind: 'image', mime: 'image/png', url: '' }, ...patch,
}) as LibraryAsset

/** The label rules of the real service, with hooks to hold or fail a call */
function server(initial = record()) {
  const updates: any[] = []
  const state = { asset: initial, updates, reads: 0, labels: true, live: true, generation: 0, beforeUpdate: async () => {}, afterUpdate: async () => {}, beforeRead: async () => {} }
  const write = (patch: Partial<LibraryAsset>) => { state.asset = { ...state.asset, ...patch, revision: state.asset.revision + 1 } }
  const host = {
    get labels() { return state.labels },
    labelsEditable: () => state.live,
    labelsGeneration: () => state.generation,
    async call(method: string, params: any) {
      if (method === 'asset.list') { state.reads++; await state.beforeRead(); return { items: [state.asset] } }
      updates.push(params)
      await state.beforeUpdate()
      if (params.expectedRevision !== state.asset.revision) throw { code: 'revision_conflict' }
      const { assetId: _id, expectedRevision: _revision, confirm, ...fields } = params
      const own = (['displayName', 'category', 'tags'] as const).filter(field => confirm || field in fields)
      write({ ...fields, userFields: [...new Set([...state.asset.userFields, ...own])], ...(own.length ? { labeledBy: 'user' as const } : {}) })
      const reply = state.asset
      await state.afterUpdate()
      return reply
    },
  } as unknown as LabelsHost
  return { state, write, host: () => host }
}
const open = (asset: LibraryAsset, scope: object = {}) => assetEditSession(scope, 'preview', asset)
function gate() { let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve }); return { wait: () => wait, release } }

describe('asset edit session', () => {
  it('merges tags when an event arrives while a draft is dirty, without any revision conflict', async () => {
    const { state, write, host } = server(record({ tags: ['a', 'b'] }))
    const session = open(state.asset)
    session.edit({ tags: 'a, mine' })
    write({ tags: ['a', 'b', 'theirs'] })
    session.observe(state.asset)
    expect(session.view()).toMatchObject({ draft: { tags: 'a, mine' }, dirty: true, conflict: null })
    expect(await session.save(host)).toBe(true)
    expect(state.updates).toHaveLength(1)
    expect(state.asset.tags).toEqual(['a', 'mine', 'theirs'])
    expect(session.view()).toMatchObject({ draft: { tags: 'a, mine, theirs' }, dirty: false })
  })

  it('merges against the original intent after a revision conflict and stops after the second', async () => {
    const { state, write, host } = server(record({ tags: ['a'] }))
    const session = open(state.asset)
    session.edit({ tags: 'a, mine' })
    write({ tags: ['a', 'theirs'] })
    expect(await session.save(host)).toBe(true)
    expect(state.updates.map(update => update.tags)).toEqual([['a', 'mine'], ['a', 'mine', 'theirs']])

    session.edit({ tags: 'a' })
    state.beforeUpdate = async () => { write({ usage: state.asset.usage }) }
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(4)
    expect(session.view()).toMatchObject({ error: { code: 'revision_conflict' }, draft: { tags: 'a' }, dirty: true, busy: false })
  })

  it('shows the saved form after a save, unless the author typed on', async () => {
    const { state, host } = server()
    const session = open(state.asset)
    session.edit({ name: ' X ', tags: 'hero, dawn，主角, HERO' })
    await session.save(host)
    expect(session.view().draft).toMatchObject({ name: 'X', tags: 'hero, dawn, 主角' })
    const held = gate()
    state.beforeUpdate = held.wait
    session.edit({ tags: 'hero' })
    const saving = session.save(host)
    session.edit({ tags: 'hero, ' })
    held.release()
    await saving
    expect(session.view().draft.tags).toBe('hero, ')
  })

  it('sends nothing on a disputed name, and Save can never settle it', async () => {
    const { state, write, host } = server()
    const session = open(state.asset)
    session.edit({ name: 'X', tags: 'mine' })
    write({ displayName: 'B' })
    // The client has not heard of B yet: the first request conflicts, the reread finds the dispute
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(1)
    const first = session.view().conflict!
    expect(first).toMatchObject({ conflicts: ['displayName'], theirs: { displayName: 'B' } })
    expect(await session.save(host)).toBe(false)
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(1)
    expect(state.asset.displayName).toBe('B')

    // C arrives after the author read B, so overwriting B must ask again, whether or not the client already knows
    write({ displayName: 'C' })
    expect(await session.overwrite(host, first)).toBe(false)
    expect(state.asset.displayName).toBe('C')
    expect(session.view().conflict?.theirs.displayName).toBe('C')
    expect(await session.overwrite(host, first)).toBe(false)
    expect(state.updates).toHaveLength(2)
    expect(await session.overwrite(host, session.view().conflict!)).toBe(true)
    expect(state.asset).toMatchObject({ displayName: 'X', tags: ['mine'] })
    expect(session.view()).toMatchObject({ dirty: false, conflict: null })
  })

  it('discards only the disputed edit, shows an emptied value and keeps the rest', () => {
    const { state, write } = server(record({ tags: ['Hero', 'x'] }))
    const session = open(state.asset)
    session.edit({ name: 'X', category: 'mine', tags: 'hero, x, extra' })
    const { displayName: _name, ...rest } = state.asset
    state.asset = rest as LibraryAsset
    write({ tags: ['x'] })
    session.observe(state.asset)
    const conflict = session.view().conflict!
    expect(conflict).toMatchObject({ conflicts: ['displayName', 'tags'], conflictTags: ['hero'], theirs: { displayName: null } })
    session.discard(conflict)
    expect(session.view()).toMatchObject({ conflict: null, dirty: true, draft: { name: '', category: 'mine', tags: 'x, extra' } })
  })

  it('rebuilds a pending conflict after every editor closed, and adopts renames in untouched fields', () => {
    const { state, write } = server()
    const scope = {}
    const close = open(state.asset, scope).subscribe(() => {})
    open(state.asset, scope).edit({ category: 'mine' })
    close()
    write({ displayName: 'Renamed', category: 'theirs' })
    const reopened = open(state.asset, scope)
    reopened.observe(state.asset)
    expect(reopened.view()).toMatchObject({ draft: { name: 'Renamed', category: 'mine' }, conflict: { conflicts: ['category'], theirs: { category: 'theirs' } } })
    // The other editor of the same asset has its own draft
    expect(assetEditSession(scope, 'detail', state.asset).view().dirty).toBe(false)
  })

  it('follows the newest record when a field is typed back to its start', () => {
    const { state, write } = server()
    const session = open(state.asset)
    session.edit({ name: 'X' })
    write({ displayName: 'B' })
    session.observe(state.asset)
    session.edit({ name: ' A ' })
    expect(session.view()).toMatchObject({ dirty: false, conflict: null, draft: { name: ' A ' } })
    session.settle()
    expect(session.view().draft.name).toBe('B')
  })

  it('never lets a delayed reply replace a newer record or a newer draft', async () => {
    const { state, write, host } = server(record({ tags: ['external'] }))
    const session = open(state.asset)
    const held = gate()
    state.afterUpdate = held.wait
    session.edit({ tags: 'older-save' })
    const saving = session.save(host)
    await Promise.resolve()
    session.edit({ tags: 'first, curated' })
    write({ tags: ['older-save', 'foreign'], displayName: 'Newer' })
    session.observe(state.asset)
    expect(session.view().conflict).toBeNull()
    held.release()
    expect(await saving).toBe(true)
    expect(session.view()).toMatchObject({ asset: { revision: 3, displayName: 'Newer' }, draft: { name: 'Newer', tags: 'first, curated' }, dirty: true, busy: false })
    state.afterUpdate = async () => {}
    expect(await session.save(host)).toBe(true)
    // My acknowledged save is replaced; what somebody else added meanwhile stays
    expect(state.asset.tags).toEqual(['first', 'curated', 'foreign'])
  })

  it('keeps what is typed back to the start while a save is out, however the save becomes known', async () => {
    for (const order of ['reply', 'event first', 'event only, then remount'] as const) {
      const { state, write, host } = server()
      const scope = {}
      const session = open(state.asset, scope)
      const close = session.subscribe(() => {})
      const held = gate()
      state.afterUpdate = held.wait
      session.edit({ name: 'X', tags: 'foo' })
      const saving = session.save(host)
      await Promise.resolve()
      session.edit({ name: 'A' })
      session.edit({ tags: '' })
      session.settle()
      if (order !== 'reply') {
        if (order.startsWith('event only')) { write({ tags: ['foo', 'foreign'], category: 'theirs' }); close() }
        session.observe(state.asset)
      }
      expect(session.view(), order).toMatchObject({ draft: { name: 'A', tags: '' }, dirty: true, conflict: null })
      held.release()
      expect(await saving).toBe(true)
      const after = open(state.asset, scope)
      expect(after).toBe(session)
      expect(after.view(), order).toMatchObject({ asset: { displayName: 'X' }, draft: { name: 'A', tags: '' }, dirty: true, busy: false, conflict: null })
      state.afterUpdate = async () => {}
      expect(await after.save(host)).toBe(true)
      expect(state.asset.displayName).toBe('A')
      expect(state.asset.tags).toEqual(order.startsWith('event only') ? ['foreign'] : [])
      expect(after.view().dirty).toBe(false)
    }
  })

  describe('a Save pressed while another is out', () => {
    /** One save held after the service took it, before its reply arrives */
    const held = (initial: Partial<LibraryAsset>, first: Parameters<ReturnType<typeof open>['edit']>[0]) => {
      const { state, write, host } = server(record(initial))
      const session = open(state.asset)
      const reply = gate()
      state.afterUpdate = async () => { state.afterUpdate = async () => {}; await reply.wait() }
      session.edit(first)
      return { state, write, host, session, reply, saving: session.save(host) }
    }
    const sent = (updates: any[]) => updates.map(({ assetId: _id, ...update }) => update)

    it('clears every tag once the first is done, with one request each', async () => {
      const { state, host, session, reply, saving } = held({ tags: ['hero', 'moonlit'] }, { tags: 'moonlit' })
      expect(session.view().submitted).toBe(true)
      // The same Enter twice is one save
      expect(await session.save(host)).toBe(false)
      session.edit({ tags: '' })
      expect(session.view()).toMatchObject({ busy: true, dirty: true, submitted: false })
      const next = session.save(host)
      expect(session.view().submitted).toBe(true)
      expect(state.updates).toHaveLength(1)
      reply.release()
      expect(await saving).toBe(true)
      expect(await next).toBe(true)
      expect(sent(state.updates)).toEqual([{ expectedRevision: 1, tags: ['moonlit'] }, { expectedRevision: 2, tags: [] }])
      expect(session.view()).toMatchObject({ asset: { tags: [] }, draft: { tags: '' }, dirty: false, busy: false, submitted: false })
    })

    it('restores the first value, and keeps what others changed meanwhile', async () => {
      const { state, write, host, session, reply, saving } = held({ tags: ['hero'] }, { tags: 'moonlit' })
      session.edit({ tags: 'hero' })
      const next = session.save(host)
      write({ tags: ['moonlit', 'foreign'], displayName: 'Theirs' })
      session.observe(state.asset)
      reply.release()
      await saving
      expect(await next).toBe(true)
      expect(state.asset).toMatchObject({ tags: ['hero', 'foreign'], displayName: 'Theirs' })
      expect(sent(state.updates).at(-1)).toEqual({ expectedRevision: 3, tags: ['hero', 'foreign'] })
    })

    it('sends only the newest one, and nothing typed after it', async () => {
      const { state, write, host, session, reply, saving } = held({ tags: ['a'] }, { tags: 'a, b' })
      session.edit({ tags: 'a, b, c' })
      const replaced = session.save(host)
      session.edit({ tags: 'b' })
      const next = session.save(host)
      expect(await replaced).toBe(false)
      session.edit({ tags: 'b, unfin' })
      write({ displayName: 'Theirs' })
      session.observe(state.asset)
      reply.release()
      await saving
      expect(await next).toBe(true)
      expect(sent(state.updates)).toEqual([{ expectedRevision: 1, tags: ['a', 'b'] }, { expectedRevision: 3, tags: ['b'] }])
      expect(session.view()).toMatchObject({ asset: { displayName: 'Theirs' }, draft: { name: 'Theirs', tags: 'b, unfin' }, dirty: true, busy: false })
      await session.save(host)
      expect(state.asset.tags).toEqual(['b', 'unfin'])
    })

    it('asks when somebody else changes the field it waits to save, and keeps what was typed after it', async () => {
      for (const heard of ['event', 'reply', 'conflict'] as const) {
        const { state, write, host, session, reply, saving } = held({ tags: ['a'] }, { tags: 'a, b' })
        session.edit({ name: 'Mine' })
        const next = session.save(host)
        session.edit({ name: 'A' })
        const rename = () => write({ displayName: 'Theirs' })
        if (heard === 'event') { rename(); session.observe(state.asset) }
        if (heard === 'conflict') state.beforeUpdate = async () => { state.beforeUpdate = async () => {}; rename() }
        if (heard === 'reply') { rename(); session.settle() }
        expect(session.view(), heard).toMatchObject({ draft: { name: 'A' }, dirty: true, submitted: false })
        reply.release()
        expect(await saving, heard).toBe(true)
        expect(await next, heard).toBe(false)
        expect(state.asset, heard).toMatchObject({ displayName: 'Theirs', tags: ['a', 'b'] })
        const asked = { draft: { name: 'A' }, dirty: true, busy: false, conflict: { conflicts: ['displayName'], theirs: { displayName: 'Theirs' } } }
        expect(session.view(), heard).toMatchObject(asked)
        // Leaving the field, saving again or going back to the waited value settles nothing
        session.settle()
        expect(await session.save(host), heard).toBe(false)
        expect(session.view(), heard).toMatchObject(asked)
        session.edit({ name: 'Mine' })
        session.settle()
        expect(session.view(), heard).toMatchObject({ ...asked, draft: { name: 'Mine' } })
        session.edit({ name: 'A' })
        expect(state.asset.displayName, heard).toBe('Theirs')
        if (heard === 'event') {
          session.edit({ name: 'Theirs' })
          session.settle()
          // A rename by the test server is nobody's own, so saving the same value still claims it
          expect(session.view().conflict).toBeNull()
          expect(await session.save(host)).toBe(true)
        } else if (heard === 'reply') {
          session.discard(session.view().conflict!)
          expect(session.view()).toMatchObject({ draft: { name: 'Theirs' }, dirty: false, conflict: null })
        } else {
          expect(await session.overwrite(host, session.view().conflict!)).toBe(true)
          expect(state.asset.displayName).toBe('A')
        }
        expect(session.view(), heard).toMatchObject({ dirty: false, conflict: null })
      }
    })

    it('never counts tags of a stopped save as saved, and asks about the disputed spelling', async () => {
      for (const later of ['a, b, c', 'a', 'b, c'] as const) for (const choice of ['overwrite', 'discard'] as const) {
        const { state, write, host, session, reply, saving } = held({}, { name: 'Named' })
        session.edit({ tags: 'a, b' })
        const next = session.save(host)
        session.edit({ tags: later })
        write({ tags: ['A'], userFields: ['displayName', 'tags'] })
        session.observe(state.asset)
        reply.release()
        expect(await saving).toBe(true)
        expect(await next).toBe(false)
        session.settle()
        const name = `${later}, ${choice}`
        expect(session.view(), name).toMatchObject({ draft: { tags: later }, dirty: true, conflict: { conflicts: ['tags'], conflictTags: ['a'], theirs: { tags: ['A'] } } })
        expect(await session.save(host), name).toBe(false)
        expect(state.asset.tags, name).toEqual(['A'])
        if (choice === 'overwrite') expect(await session.overwrite(host, session.view().conflict!), name).toBe(true)
        else {
          session.discard(session.view().conflict!)
          expect(session.view().conflict, name).toBeNull()
          await session.save(host)
        }
        const mine = later.split(', ')
        expect(state.asset.tags.toSorted(), name).toEqual((choice === 'overwrite' ? mine : ['A', ...mine.filter(tag => tag !== 'a')]).toSorted())
        expect(session.view(), name).toMatchObject({ dirty: false, conflict: null })
      }
    })

    it('asks about a tag typed back to its start, and keeps the others apart from it', async () => {
      const { state, write, host, session, reply, saving } = held({ tags: ['a'] }, { name: 'Named' })
      session.edit({ tags: 'b' })
      const next = session.save(host)
      session.edit({ tags: 'a' })
      write({ tags: ['A', 'theirs'], userFields: ['displayName', 'tags'] })
      session.observe(state.asset)
      reply.release()
      await saving
      expect(await next).toBe(false)
      session.settle()
      expect(session.view()).toMatchObject({ draft: { tags: 'a' }, dirty: true, conflict: { conflictTags: ['a'] } })
      // An overwrite whose outcome stays unknown leaves the question open
      state.beforeUpdate = async () => { state.beforeUpdate = async () => {}; throw { code: 'unavailable' } }
      expect(await session.overwrite(host, session.view().conflict!)).toBe(false)
      expect(session.view()).toMatchObject({ draft: { tags: 'a' }, dirty: true, conflict: { conflictTags: ['a'] } })
      expect(await session.overwrite(host, session.view().conflict!)).toBe(true)
      expect(state.asset.tags.toSorted()).toEqual(['a', 'theirs'])
      expect(session.view()).toMatchObject({ dirty: false, conflict: null })
    })

    it('keeps the later draft an edit of the value that waited when nobody else changed it', async () => {
      const { state, host, session, reply, saving } = held({}, { tags: 'a' })
      session.edit({ name: 'Mine' })
      const next = session.save(host)
      session.edit({ name: 'A' })
      reply.release()
      await saving
      expect(await next).toBe(true)
      expect(session.view()).toMatchObject({ asset: { displayName: 'Mine' }, draft: { name: 'A' }, dirty: true, conflict: null })
      expect(await session.save(host)).toBe(true)
      expect(state.asset).toMatchObject({ displayName: 'A', tags: ['a'] })
    })

    it('takes a third while the second is out', async () => {
      const { state, host, session, reply, saving } = held({}, { tags: 'one' })
      session.edit({ tags: 'two' })
      const second = session.save(host)
      session.edit({ tags: 'three' })
      const reply2 = gate()
      reply.release()
      state.beforeUpdate = async () => { state.beforeUpdate = async () => {}; await reply2.wait() }
      expect(await saving).toBe(true)
      expect(state.updates).toHaveLength(2)
      expect(session.view()).toMatchObject({ busy: true, submitted: false, dirty: true, draft: { tags: 'three' } })
      const third = session.save(host)
      expect(session.view().submitted).toBe(true)
      reply2.release()
      expect(await second).toBe(true)
      expect(await third).toBe(true)
      expect(state.updates.map(update => update.tags)).toEqual([['one'], ['two'], ['three']])
      expect(session.view()).toMatchObject({ asset: { tags: ['three'] }, dirty: false, busy: false })
    })

    it('goes out after the first was stopped, and is judged by itself', async () => {
      const { state, write, host } = server()
      const session = open(state.asset)
      const read = gate()
      state.beforeRead = read.wait
      session.edit({ name: 'Mine', tags: 'x' })
      write({ displayName: 'Theirs' })
      const saving = session.save(host)
      session.edit({ name: 'A' })
      const next = session.save(host)
      read.release()
      expect(await saving).toBe(false)
      expect(await next).toBe(true)
      expect(state.asset).toMatchObject({ displayName: 'Theirs', tags: ['x'] })
    })

    it('waits for the author after an error, and stops with the rights or the draft', async () => {
      for (const end of ['error', 'revoked', 'reset'] as const) {
        const { state, host } = server()
        const session = open(state.asset)
        const request = gate()
        state.beforeUpdate = async () => { await request.wait(); if (end === 'error') throw { code: 'forbidden' } }
        session.edit({ tags: 'x' })
        const saving = session.save(host)
        session.edit({ tags: 'x, y' })
        const next = session.save(host)
        if (end === 'revoked') session.revoke()
        if (end === 'reset') session.reset()
        request.release()
        expect(await saving, end).toBe(end === 'revoked')
        expect(await next, end).toBe(false)
        expect(state.updates, end).toHaveLength(1)
        expect(session.view(), end).toMatchObject({ busy: false, submitted: false, dirty: end !== 'reset', draft: { tags: end === 'reset' ? '' : 'x, y' }, error: end === 'error' ? { code: 'forbidden' } : null })
      }
    })

    it('waits for an archive too', async () => {
      const { state, host } = server()
      const session = open(state.asset)
      session.edit({ tags: 'x' })
      const archiving = session.archive(host, true)
      expect(session.view()).toMatchObject({ busy: true, submitted: false })
      const next = session.save(host)
      expect(await archiving).toBe(true)
      expect(await next).toBe(true)
      expect(state.asset).toMatchObject({ archived: true, tags: ['x'] })
    })
  })

  it('follows the record after typing back to the start when the save was refused', async () => {
    const { state, write, host } = server()
    const session = open(state.asset)
    const held = gate()
    session.edit({ name: 'X' })
    state.beforeUpdate = async () => { await held.wait(); throw { code: 'forbidden' } }
    const saving = session.save(host)
    session.edit({ name: 'A' })
    write({ displayName: 'B' })
    session.observe(state.asset)
    expect(session.view().draft.name).toBe('A')
    held.release()
    expect(await saving).toBe(false)
    expect(session.view()).toMatchObject({ draft: { name: 'B' }, dirty: false, conflict: null })
  })

  it('keeps a shown decision open when the other value returns to the draft’s start', async () => {
    for (const path of ['event', 'reread'] as const) {
      const { state, write, host } = server()
      const scope = {}
      const session = open(state.asset, scope)
      const close = session.subscribe(() => {})
      session.edit({ name: 'X' })
      write({ displayName: 'B' })
      session.observe(state.asset)
      const shown = session.view().conflict!
      expect(shown.theirs.displayName).toBe('B')
      write({ displayName: 'A' })
      if (path === 'event') session.observe(state.asset)
      else expect(await session.overwrite(host, shown)).toBe(false)
      const sent = state.updates.length
      expect(session.view().conflict, path).toMatchObject({ conflicts: ['displayName'], theirs: { displayName: 'A' } })
      // Enter, leaving the field, passing through the start while typing, and closing the editor decide nothing
      expect(await session.save(host)).toBe(false)
      session.settle()
      session.edit({ name: 'A' })
      session.edit({ name: 'Xx' })
      close()
      const again = open(state.asset, scope)
      expect(again.view().conflict, path).toMatchObject({ theirs: { displayName: 'A' } })
      expect(await again.save(host)).toBe(false)
      expect(await again.overwrite(host, shown)).toBe(false)
      expect(state.updates).toHaveLength(sent)
      expect(await again.overwrite(host, again.view().conflict!)).toBe(true)
      expect(state.asset.displayName).toBe('Xx')
    }
  })

  it('keeps a disputed spelling open too, and closes it when both sides agree', () => {
    const { state, write } = server(record({ tags: ['Hero'], userFields: ['tags'] }))
    const session = open(state.asset)
    session.edit({ tags: 'hero' })
    write({ tags: ['HERO'] })
    session.observe(state.asset)
    write({ tags: ['Hero'] })
    session.observe(state.asset)
    expect(session.view().conflict).toMatchObject({ conflictTags: ['hero'], theirs: { tags: ['Hero'] } })
    write({ tags: ['hero'] })
    session.observe(state.asset)
    expect(session.view()).toMatchObject({ conflict: null, dirty: false })
  })

  it('orders records of one revision by when their read began', () => {
    const { state } = server()
    const session = open(state.asset)
    const early = beginRead()
    session.observe({ ...state.asset, usage: { count: 2, nodeIds: [] } }, beginRead())
    session.observe({ ...state.asset, usage: { count: 1, nodeIds: [] } }, early)
    expect(session.view().asset.usage.count).toBe(2)
  })

  it('checks permission before every request, the retry included', async () => {
    for (const revoke of ['live', 'latched'] as const) {
      const { state, write, host } = server(record({ tags: ['a'] }))
      const session = open(state.asset)
      const held = gate()
      state.beforeRead = held.wait
      session.edit({ tags: 'a, mine' })
      write({ tags: ['a', 'theirs'] })
      const saving = session.save(host)
      await new Promise(resolve => setTimeout(resolve))
      expect(state.updates).toHaveLength(1)
      if (revoke === 'live') state.live = false
      // Downgraded and restored during the read: the old operation stays dead
      else session.revoke()
      held.release()
      expect(await saving).toBe(false)
      expect(state.updates, revoke).toHaveLength(1)
      expect(session.view()).toMatchObject({ error: null, busy: false, draft: { tags: 'a, mine' } })
    }
    const { state, host } = server(record({ labeledBy: 'agent' }))
    const session = open(state.asset)
    state.labels = false
    session.edit({ name: 'X' })
    await session.save(host)
    await session.confirm(host, labelsOf(state.asset))
    await session.archive(host, true)
    expect(state.updates).toEqual([])
  })

  it('confirms only labels the author saw and skips what is already done', async () => {
    const { state, write, host } = server(record({ labeledBy: 'agent', tags: ['Hero'] }))
    const session = open(state.asset)
    const shown = labelsOf(state.asset)
    write({ tags: ['hero'] })
    expect(await session.confirm(host, shown)).toBe(false)
    expect(state.updates).toHaveLength(1)
    expect(session.view()).toMatchObject({ recheck: true, asset: { tags: ['hero'] } })
    expect(state.asset.userFields).toEqual([])
    // A change that is not to the labels does not need another look
    write({ archived: true })
    expect(await session.confirm(host, labelsOf(state.asset))).toBe(true)
    expect(state.asset.userFields).toEqual(['displayName', 'category', 'tags'])
    const sent = state.updates.length
    expect(await session.confirm(host, labelsOf(state.asset))).toBe(true)
    expect(await session.archive(host, true)).toBe(true)
    expect(state.updates).toHaveLength(sent)
  })

  it('archives without touching unsaved labels', async () => {
    const { state, host } = server()
    const session = open(state.asset)
    session.edit({ name: 'X' })
    expect(await session.archive(host, true)).toBe(true)
    expect(state.updates).toEqual([{ assetId: 'a', expectedRevision: 1, archived: true }])
    expect(session.view()).toMatchObject({ dirty: true, draft: { name: 'X' } })
  })

  it('makes a value an Agent wrote first the author’s, and recognises its own save when the reply was lost', async () => {
    const agent = server(record({ labeledBy: 'agent' }))
    const converged = open(agent.state.asset)
    converged.edit({ name: 'X' })
    agent.write({ displayName: 'X' })
    converged.observe(agent.state.asset)
    expect(converged.view().dirty).toBe(true)
    expect(await converged.save(agent.host)).toBe(true)
    expect(agent.state.asset.userFields).toEqual(['displayName'])

    const lost = server()
    const session = open(lost.state.asset)
    session.edit({ name: 'X' })
    lost.state.afterUpdate = async () => { throw { code: 'unavailable' } }
    expect(await session.save(lost.host)).toBe(true)
    expect(lost.state.updates).toHaveLength(1)
    expect(session.view()).toMatchObject({ dirty: false, error: null, asset: { displayName: 'X', revision: 2 } })
  })

  it('asks before repeating a save whose outcome is unknown once the record has moved', async () => {
    const { state, write, host } = server()
    const session = open(state.asset)
    session.edit({ tags: 'mine' })
    // Saved, the reply lost, and the tag removed again by somebody else before the reread
    state.afterUpdate = async () => { write({ tags: [] }); throw { code: 'unavailable' } }
    expect(await session.save(host)).toBe(false)
    expect(session.view().conflict).toMatchObject({ conflicts: ['tags'], unsure: true })
    state.afterUpdate = async () => {}
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(1)
    expect(await session.overwrite(host, session.view().conflict!)).toBe(true)
    expect(state.asset.tags).toEqual(['mine'])

    // A request that never arrived leaves the revision alone, so saving again needs no question
    const never = server()
    const plain = open(never.state.asset)
    plain.edit({ name: 'X' })
    never.state.beforeUpdate = async () => { throw { code: 'unavailable' } }
    expect(await plain.save(never.host)).toBe(false)
    expect(plain.view()).toMatchObject({ conflict: null, dirty: true, error: { code: 'unavailable' } })
    never.state.beforeUpdate = async () => {}
    expect(await plain.save(never.host)).toBe(true)
  })

  it('does not take an overtaken read as proof that a lost save never arrived', async () => {
    const { state, write, host } = server()
    const session = open(state.asset)
    const first = state.asset
    session.edit({ tags: 'mine' })
    state.beforeUpdate = async () => { throw { code: 'unavailable' } }
    // The recovery read answers with revision 1 after revision 3 is known: saved at 2, removed by someone at 3
    state.beforeRead = async () => { write({}); write({ tags: ['foreign'] }); session.observe(state.asset); state.asset = first }
    expect(await session.save(host)).toBe(false)
    expect(session.view()).toMatchObject({ asset: { revision: 3 }, conflict: { conflicts: ['tags'], unsure: true, theirs: { tags: ['foreign'] } } })
    state.beforeRead = async () => {}
    state.beforeUpdate = async () => {}
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(1)
  })

  it('recognises a lost save from a later event, with what was typed since kept as an edit of it', async () => {
    const { state, host } = server()
    const session = open(state.asset)
    session.edit({ name: 'X' })
    state.afterUpdate = async () => { throw { code: 'unavailable' } }
    state.beforeRead = async () => { throw { code: 'unavailable' } }
    const saving = session.save(host)
    session.edit({ name: 'A' })
    expect(await saving).toBe(false)
    expect(session.view()).toMatchObject({ draft: { name: 'A' }, dirty: true })
    session.observe(state.asset)
    expect(session.view()).toMatchObject({ asset: { displayName: 'X' }, draft: { name: 'A' }, dirty: true, conflict: null })
  })

  it('is finished when a lost save was typed back and the newer record already agrees', async () => {
    for (const heard of ['recovery read', 'later event', 'next save'] as const) {
      const { state, write, host } = server(record({ tags: ['a'], userFields: ['displayName', 'tags'] }))
      const session = open(state.asset)
      session.edit({ name: 'X', tags: 'a, foo' })
      state.afterUpdate = async () => { write({ displayName: 'A', tags: ['a', 'foreign'] }); throw { code: 'unavailable' } }
      if (heard !== 'recovery read') state.beforeRead = async () => { throw { code: 'unavailable' } }
      const saving = session.save(host)
      session.edit({ name: 'A' })
      session.edit({ tags: 'a' })
      await saving
      state.beforeRead = async () => {}
      state.afterUpdate = async () => {}
      if (heard === 'later event') session.observe(state.asset)
      if (heard === 'next save') expect(await session.save(host)).toBe(true)
      expect(session.view(), heard).toMatchObject({ asset: { revision: 3 }, draft: { name: 'A', tags: 'a, foreign' }, dirty: false, conflict: null, error: null, busy: false })
      expect(state.updates, heard).toHaveLength(1)
      // An ordinary editor again: the next edit saves without a question
      session.edit({ name: 'Next' })
      expect(await session.save(host)).toBe(true)
      expect(state.asset).toMatchObject({ displayName: 'Next', tags: ['a', 'foreign'] })
    }
  })

  it('saves everything typed since when it turns out the earlier save never arrived', async () => {
    const { state, host } = server(record({ tags: ['a'] }))
    const session = open(state.asset)
    session.edit({ name: 'X', tags: 'a, foo' })
    state.beforeUpdate = state.beforeRead = async () => { throw { code: 'unavailable' } }
    expect(await session.save(host)).toBe(false)
    session.edit({ tags: 'a, foo, bar' })
    state.beforeUpdate = state.beforeRead = async () => {}
    expect(await session.save(host)).toBe(true)
    expect(state.asset).toMatchObject({ displayName: 'X', tags: ['a', 'foo', 'bar'] })
    expect(session.view().dirty).toBe(false)
  })

  it('claims the value typed back when somebody else wrote it, and never repeats the lost one', async () => {
    const { state, write, host } = server()
    const session = open(state.asset)
    session.edit({ name: 'X' })
    state.afterUpdate = async () => { write({ displayName: 'A', userFields: [] }); throw { code: 'unavailable' } }
    const saving = session.save(host)
    session.edit({ name: 'A' })
    expect(await saving).toBe(false)
    expect(session.view()).toMatchObject({ dirty: true, conflict: null })
    state.afterUpdate = async () => {}
    expect(await session.save(host)).toBe(true)
    expect(state.updates.map(update => update.displayName)).toEqual(['X', 'A'])
    expect(state.asset.userFields).toEqual(['displayName'])
    expect(session.view()).toMatchObject({ dirty: false, error: null })
  })

  it('drops a save when the author types while it finds out what became of the last one', async () => {
    for (const latest of ['A', 'B', 'no foo'] as const) {
      const { state, write, host } = server(record({ userFields: ['displayName', 'tags'] }))
      const session = open(state.asset)
      session.edit(latest === 'no foo' ? { tags: 'foo' } : { name: 'X' })
      state.afterUpdate = async () => { write(latest === 'no foo' ? { tags: [] } : { displayName: latest }); throw { code: 'unavailable' } }
      state.beforeRead = async () => { throw { code: 'unavailable' } }
      expect(await session.save(host)).toBe(false)
      const held = gate()
      state.afterUpdate = async () => {}
      state.beforeRead = held.wait
      const saving = session.save(host)
      session.edit(latest === 'no foo' ? { tags: '' } : { name: latest })
      held.release()
      expect(await saving, latest).toBe(false)
      expect(state.updates, latest).toHaveLength(1)
      expect(state.asset).toMatchObject(latest === 'no foo' ? { tags: [] } : { displayName: latest })
      expect(session.view(), latest).toMatchObject({ dirty: false, busy: false, conflict: null, draft: latest === 'no foo' ? { tags: '' } : { name: latest } })
    }
  })

  it('keeps the author’s value and asks when somebody renames while it is being claimed', async () => {
    for (const heard of ['revision conflict', 'live event'] as const) {
      const { state, write, host } = server()
      const scope = {}
      const session = open(state.asset, scope)
      const close = session.subscribe(() => {})
      session.edit({ name: 'X' })
      state.afterUpdate = async () => { write({ displayName: 'A', userFields: [] }); throw { code: 'unavailable' } }
      const lost = session.save(host)
      session.edit({ name: 'A' })
      expect(await lost).toBe(false)
      state.afterUpdate = async () => {}
      const held = gate()
      state.beforeUpdate = held.wait
      const claiming = session.save(host)
      await new Promise(resolve => setTimeout(resolve))
      write({ displayName: 'B', userFields: ['displayName'] })
      if (heard === 'live event') { session.observe(state.asset); session.settle() }
      held.release()
      expect(await claiming, heard).toBe(false)
      session.settle()
      close()
      const again = open(state.asset, scope)
      expect(again, heard).toBe(session)
      expect(again.view(), heard).toMatchObject({ draft: { name: 'A' }, dirty: true, conflict: { conflicts: ['displayName'], theirs: { displayName: 'B' } } })
      expect(state.updates.map(update => update.displayName)).toEqual(['X', 'A'])
      expect(state.asset.displayName).toBe('B')
      state.beforeUpdate = async () => {}
      expect(await again.overwrite(host, again.view().conflict!)).toBe(true)
      expect(state.asset.displayName).toBe('A')
      expect(again.view().dirty).toBe(false)
    }
  })

  it('still asks about the rest of a lost save once one field agrees', async () => {
    const { state, write, host } = server(record({ userFields: ['displayName', 'tags'] }))
    const session = open(state.asset)
    session.edit({ name: 'X', tags: 'foo' })
    state.afterUpdate = async () => { write({ displayName: 'A', tags: ['foreign'] }); throw { code: 'unavailable' } }
    const saving = session.save(host)
    session.edit({ name: 'A' })
    expect(await saving).toBe(false)
    expect(session.view()).toMatchObject({ dirty: true, conflict: { conflicts: ['tags'], conflictTags: ['foo'], unsure: true } })
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(1)
    session.discard(session.view().conflict!)
    expect(session.view()).toMatchObject({ dirty: false, draft: { name: 'A', tags: 'foreign' } })
  })

  it('never sends a retry after rights were lost and restored, with the editor closed or another asset open', async () => {
    for (const signal of ['generation', 'scope'] as const) {
      const { state, write, host } = server(record({ tags: ['a'] }))
      const scope = {}
      const session = open(state.asset, scope)
      const close = session.subscribe(() => {})
      const held = gate()
      state.beforeRead = held.wait
      session.edit({ tags: 'a, mine' })
      write({ tags: ['a', 'theirs'] })
      const saving = session.save(host)
      await new Promise(resolve => setTimeout(resolve))
      close()
      open(record({ assetId: 'b' }), scope).subscribe(() => {})
      if (signal === 'generation') state.generation++
      else revokeLabelEdits(scope)
      held.release()
      expect(await saving).toBe(false)
      expect(state.updates, signal).toHaveLength(1)
      const again = open(state.asset, scope)
      expect(again.view()).toMatchObject({ draft: { tags: 'a, mine' }, dirty: true, busy: false, error: null })
      expect(await again.save(host)).toBe(true)
      expect(state.asset.tags).toEqual(['a', 'mine', 'theirs'])
    }
  })

  it('explains an over-limit merge beside a disputed spelling and saves once a tag is removed', async () => {
    const { state, write, host } = server(record({ tags: ['Hero'] }))
    const session = open(state.asset)
    session.edit({ tags: 'hero,1,2,3,4,5,6,7,8,9', name: 'Y' })
    write({ tags: ['HERO', 'extra'] })
    session.observe(state.asset)
    expect(session.view()).toMatchObject({ conflict: { conflictTags: ['hero'] }, problem: null })
    expect(session.view().overflow).toHaveLength(11)
    expect(await session.overwrite(host, session.view().conflict!)).toBe(false)
    expect(state.updates).toEqual([])
    expect(session.view().overflow).toHaveLength(11)
    session.edit({ tags: 'hero,1,2,3,4,5,6,7,8' })
    expect(session.view()).toMatchObject({ overflow: null, conflict: { conflictTags: ['hero'] } })
    expect(await session.overwrite(host, session.view().conflict!)).toBe(true)
    expect(state.asset.displayName).toBe('Y')
    expect(state.asset.tags).toEqual(['hero', '1', '2', '3', '4', '5', '6', '7', '8', 'extra'])
  })

  it('leaves no scope behind once the last session has nothing to keep', async () => {
    const before = labelScopeCount()
    const { state, host } = server()
    assetEditSession('leak', 'preview', state.asset)
    expect(labelScopeCount()).toBe(before)
    const session = assetEditSession('leak', 'preview', state.asset)
    const close = session.subscribe(() => {})
    session.edit({ name: 'X' })
    close()
    expect(labelScopeCount()).toBe(before + 1)
    expect(await session.save(host)).toBe(true)
    expect(labelScopeCount()).toBe(before)
  })

  it('blocks a merge over the tag limit, also one found by the retry', async () => {
    const { state, write, host } = server()
    const session = open(state.asset)
    session.edit({ tags: Array.from({ length: 10 }, (_, index) => `t${index}`).join(',') })
    write({ tags: ['late'] })
    expect(await session.save(host)).toBe(false)
    expect(state.updates).toHaveLength(1)
    expect(session.view().overflow).toHaveLength(11)
    expect(state.asset.tags).toEqual(['late'])
  })

  it('drops drafts of a scope or of every scope with a prefix, and ignores replies that arrive afterwards', async () => {
    const { state, host } = server()
    const session = assetEditSession('cloud:1/p', 'preview', state.asset)
    const other = assetEditSession('cloud:1/q', 'detail', state.asset)
    const local = assetEditSession('local', 'preview', state.asset)
    for (const each of [session, other, local]) each.edit({ name: 'X' })
    const held = gate()
    state.beforeUpdate = held.wait
    const saving = session.save(host)
    clearTagDraftScopes('cloud:')
    held.release()
    expect(await saving).toBe(false)
    expect(session.view()).toMatchObject({ dirty: false, busy: false, draft: { name: 'A' }, asset: { displayName: 'A' } })
    expect(assetEditSession('cloud:1/p', 'preview', state.asset)).not.toBe(session)
    expect(assetEditSession('cloud:1/q', 'detail', state.asset).view().dirty).toBe(false)
    expect(assetEditSession('local', 'preview', state.asset).view().dirty).toBe(true)
    clearTagDraftScope('local')
    expect(assetEditSession('local', 'preview', state.asset).view().dirty).toBe(false)
  })
})
