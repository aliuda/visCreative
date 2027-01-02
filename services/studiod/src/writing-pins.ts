import { applyOps, createSourceCopy, isChapter, readNodes, readWorkDocs, type RoleContext } from '@vis/canvas-core'
import { VisError } from '@vis/domain'
import { ADAPTATION_LIMITS, quoteStatus, writingUnits, writingWordCount, type AdaptationShot, type ChapterAdaptation, type MethodParams, type MethodResult, type ScriptDoc, type SourceCopyStatus, type WorkChanged } from '@vis/protocol'
import { and, appSchema as a, eq, fingerprint, inArray, isNotNull, isNull, readEventsAfter, runIdempotent, spaceSchema as s, currentSeq, type AppDb, type SpaceTx } from '@vis/storage'
import { refreshReviews } from './reviews'
import type { SpaceHost, SpaceRegistry } from './space-host'

type PinResult = MethodResult<'writing.pinChapter'>
type Copy = { nodeId: string; workId: string; chapterId: string; revision: number }

const notAttached = (workId: string): never => {
  throw VisError.of('forbidden', 'writing.work_not_attached', { workId }, 'This work is not attached to this project; the author attaches it first')
}
const unavailable = (workId: string): never => {
  throw VisError.of('not_found', 'writing.work_unavailable', { workId }, 'The work is deleted or not on this computer')
}

/** Live source copies of a project, from its own nodes: the authority every index repair starts from. */
function liveCopies(tx: SpaceTx, nodeIds?: string[]): Copy[] {
  return tx.select({ nodeId: s.nodes.id, workId: s.nodes.sourceWorkId, chapterId: s.nodes.sourceChapterId, revision: s.nodes.sourceRevision }).from(s.nodes)
    .where(and(isNotNull(s.nodes.sourceWorkId), isNull(s.nodes.deletedAt), nodeIds ? inArray(s.nodes.id, nodeIds) : undefined)).all()
    .flatMap(row => row.workId && row.chapterId && row.revision ? [{ nodeId: row.nodeId, workId: row.workId, chapterId: row.chapterId, revision: row.revision }] : [])
}

/** The chapter's current main slot and text at a revision, read in the work's own database. */
function chapterText(work: SpaceHost, chapterId: string, revision?: number) {
  return work.db.transaction(tx => {
    const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, chapterId), isNull(s.nodes.deletedAt))).get()
    const slot = tx.select().from(s.slots).where(and(eq(s.slots.nodeId, chapterId), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt))).get()
    if (!node || !slot || !isChapter(tx, chapterId)) return undefined
    const rev = revision ?? slot.currentRevision
    const row = rev > slot.currentRevision ? undefined : tx.select({ body: s.slotRevisions.textBody }).from(s.slotRevisions)
      .where(and(eq(s.slotRevisions.slotId, slot.id), eq(s.slotRevisions.revision, rev))).get()
    return { title: node.title, format: node.format, current: slot.currentRevision, revision: rev, body: row ? row.body ?? '' : undefined }
  })
}

/**
 * RFC 0059 slice 1B: attachments, pins, the pin index and staleness. The project's own nodes are authoritative; the
 * app.db index only lets a work list its adaptations, and every read that uses it drops rows whose node is gone.
 * Imported provenance grants nothing: each read of a work on a project's behalf requires an attachment row.
 */
export function createWritingPins(deps: { appDb: AppDb; spaces: SpaceRegistry; now?: () => number; notify?: (event: WorkChanged) => void }) {
  const { appDb: db, spaces } = deps
  const now = deps.now ?? Date.now
  // Per open host: the last event seq checked for copy or chapter changes
  const cursors = new Map<string, number>()

  const attached = (projectSpaceId: string, workId: string) =>
    !!db.select({ at: a.workAttachments.createdAt }).from(a.workAttachments)
      .where(and(eq(a.workAttachments.projectSpaceId, projectSpaceId), eq(a.workAttachments.workSpaceId, workId))).get()

  /** The work of an attached pair, or the reason it cannot be read. Only kinds and deletion are read from app.db. */
  function attachedWork(projectSpaceId: string, workId: string): SpaceHost {
    if (!attached(projectSpaceId, workId)) notAttached(workId)
    const work = spaces.kindOf(workId) === 'work' ? spaces.get(workId) : undefined
    return work ?? unavailable(workId)
  }

  function assertPair(projectSpaceId: string, workId: string) {
    if (spaces.kindOf(projectSpaceId) !== 'project') throw VisError.of('invalid_params', 'writing.attach_kinds', { spaceId: projectSpaceId }, 'Works attach to canvas projects')
    if (spaces.kindOf(workId) !== 'work') unavailable(workId)
  }

  function upsertIndex(projectSpaceId: string, copies: Copy[]) {
    if (!copies.length) return
    db.transaction(tx => {
      for (const copy of copies) {
        tx.insert(a.workPinIndex).values({ projectSpaceId, nodeId: copy.nodeId, workSpaceId: copy.workId, chapterId: copy.chapterId, chapterRevision: copy.revision, updatedAt: now() })
          .onConflictDoUpdate({ target: [a.workPinIndex.projectSpaceId, a.workPinIndex.nodeId], set: { workSpaceId: copy.workId, chapterId: copy.chapterId, chapterRevision: copy.revision, updatedAt: now() } }).run()
      }
    })
  }

  /** Make the index match the project's live copies: insert what is missing, delete what is stale. Confined to one project. */
  function reconcile(projectSpaceId: string) {
    const host = spaces.kindOf(projectSpaceId) === 'project' ? spaces.get(projectSpaceId) : undefined
    if (!host) return
    const copies = host.db.transaction(tx => liveCopies(tx))
    const live = new Set(copies.map(copy => copy.nodeId))
    const indexed = db.select().from(a.workPinIndex).where(eq(a.workPinIndex.projectSpaceId, projectSpaceId)).all()
    const stale = indexed.filter(row => !live.has(row.nodeId)).map(row => row.nodeId)
    const byNode = new Map(indexed.map(row => [row.nodeId, row]))
    const missing = copies.filter(copy => {
      const row = byNode.get(copy.nodeId)
      return !row || row.workSpaceId !== copy.workId || row.chapterId !== copy.chapterId || row.chapterRevision !== copy.revision
    })
    if (stale.length) db.delete(a.workPinIndex).where(and(eq(a.workPinIndex.projectSpaceId, projectSpaceId), inArray(a.workPinIndex.nodeId, stale))).run()
    upsertIndex(projectSpaceId, missing)
  }

  /**
   * After any change to an open host, before the request returns and on every event flush. A project repairs its index
   * when a copy was created, deleted or restored, by whatever path (canvas.apply, deletion approval, undo, redo, revert).
   * A work announces chapter text changes and deletions to every open project.
   */
  function scan(host: SpaceHost) {
    const seen = cursors.get(host.spaceId)
    const seq = currentSeq(host.db)
    if (seen === undefined) {
      // First sight in this process: whatever happened before is repaired in full, including a crash after a pin
      cursors.set(host.spaceId, seq)
      if (host.kind === 'project') reconcile(host.spaceId)
      return
    }
    if (seq <= seen) return
    const touched = new Set<string>()
    const changes: WorkChanged[] = []
    host.db.transaction(tx => {
      for (let cursor = seen; ;) {
        const batch = readEventsAfter(tx, cursor)
        if (!batch.length) break
        for (const event of batch) {
          cursor = event.seq
          if (host.kind === 'project' && (event.type === 'node.created' || event.type === 'node.deleted')) touched.add(event.entityId)
          if (host.kind !== 'work') continue
          const payload = event.payload as { nodeId?: string; revision?: number; chapter?: unknown }
          if (event.type === 'slot.revised' && payload.nodeId && payload.revision && isChapter(tx, payload.nodeId)) {
            changes.push({ workId: host.spaceId, chapterId: payload.nodeId, revision: payload.revision })
          }
          if (event.type === 'chapter.updated' && payload.nodeId && payload.chapter === null) changes.push({ workId: host.spaceId, chapterId: payload.nodeId, revision: null })
        }
      }
    })
    cursors.set(host.spaceId, seq)
    if (touched.size) {
      // One indexed lookup decides: the source columns survive a soft delete
      const copies = host.db.select({ id: s.nodes.id }).from(s.nodes).where(and(inArray(s.nodes.id, [...touched]), isNotNull(s.nodes.sourceWorkId))).all()
      if (copies.length) reconcile(host.spaceId)
    }
    for (const change of changes) deps.notify?.(change)
  }

  return {
    reconcile,
    scan,
    /** Packages never carry attachments; an imported project only has its copies indexed. */
    imported(projectSpaceId: string) { reconcile(projectSpaceId) },

    attach(p: MethodParams<'writing.attach'>): MethodResult<'writing.attach'> {
      assertPair(p.projectSpaceId, p.workId)
      db.insert(a.workAttachments).values({ projectSpaceId: p.projectSpaceId, workSpaceId: p.workId, createdAt: now() }).onConflictDoNothing().run()
      return {}
    },

    detach(p: MethodParams<'writing.detach'>): MethodResult<'writing.detach'> {
      db.delete(a.workAttachments).where(and(eq(a.workAttachments.projectSpaceId, p.projectSpaceId), eq(a.workAttachments.workSpaceId, p.workId))).run()
      return {}
    },

    /**
     * RFC 0059 §3.2. The caller is already authenticated in this project (gateway). A replay is answered from the
     * project's own receipt before the work is looked at, so it succeeds after a detach, a deletion or a purge.
     */
    pinChapter(project: SpaceHost, role: RoleContext, p: MethodParams<'writing.pinChapter'>): PinResult {
      const { spaceId: _spaceId, ...request } = p
      const replay = () => {
        const receipt = project.db.select().from(s.idempotencyKeys).where(eq(s.idempotencyKeys.requestId, p.requestId)).get()
        if (!receipt) return undefined
        if (receipt.method !== 'writing.pinChapter' || receipt.fingerprint !== fingerprint('writing.pinChapter', request)) {
          throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: p.requestId }, `requestId ${p.requestId} has already been used for a different request`)
        }
        const result = receipt.result as PinResult
        upsertIndex(project.spaceId, project.db.transaction(tx => liveCopies(tx, [result.nodeId])))
        return result
      }
      const known = replay()
      if (known) return known
      const work = attachedWork(project.spaceId, p.workId)
      const chapter = chapterText(work, p.chapterId, p.revision)
      if (!chapter) throw VisError.of('not_found', 'writing.chapter_missing', { chapterId: p.chapterId }, 'The chapter is not in this work')
      if (chapter.body === undefined) throw VisError.of('not_found', 'writing.revision_missing', { revision: chapter.revision }, 'That revision of the chapter does not exist')
      const result = runIdempotent(project.db, { requestId: p.requestId, method: 'writing.pinChapter', params: request }, tx => {
        const copy = createSourceCopy(tx, role, {
          operationId: p.requestId, source: { workId: p.workId, chapterId: p.chapterId, revision: chapter.revision },
          title: chapter.title, format: chapter.format, body: chapter.body!, placeNear: p.placeNear,
        }, now())
        return { ...copy, sourceRevision: chapter.revision }
      }, now)
      upsertIndex(project.spaceId, [{ nodeId: result.nodeId, workId: p.workId, chapterId: p.chapterId, revision: result.sourceRevision }])
      return result
    },

    /** Reads the project's own copies; a work is read only through an attachment, and never its text. */
    sourceStatus(project: SpaceHost): MethodResult<'writing.sourceStatus'> {
      const copies = project.db.transaction(tx => liveCopies(tx))
      const latest = new Map<string, number | null>()
      const status = copies.map((copy): SourceCopyStatus => {
        const base = { nodeId: copy.nodeId, workId: copy.workId, chapterId: copy.chapterId, sourceRevision: copy.revision, latestRevision: null }
        const local = spaces.kindOf(copy.workId) === 'work'
        if (!attached(project.spaceId, copy.workId)) return { ...base, state: local ? 'not_attached' : 'work_unavailable' }
        const work = local ? spaces.get(copy.workId) : undefined
        if (!work) return { ...base, state: 'work_unavailable' }
        const key = `${copy.workId}\0${copy.chapterId}`
        if (!latest.has(key)) latest.set(key, chapterText(work, copy.chapterId)?.current ?? null)
        const revision = latest.get(key)!
        if (revision === null) return { ...base, state: 'chapter_deleted' }
        return { ...base, latestRevision: revision, state: revision > copy.revision ? 'newer' : 'current' }
      })
      return { copies: status }
    },

    compare(project: SpaceHost, p: MethodParams<'writing.compare'>): MethodResult<'writing.compare'> {
      const [copy] = project.db.transaction(tx => liveCopies(tx, [p.nodeId]))
      if (!copy) throw VisError.of('invalid_params', 'writing.source_copy_required', { nodeId: p.nodeId }, 'Compare needs a source copy of a chapter')
      const pinned = project.db.transaction(tx => readNodes(tx, [copy.nodeId])[0]?.slots.find(slot => slot.slotKey === 'main'))
      const work = attachedWork(project.spaceId, copy.workId)
      const newer = chapterText(work, copy.chapterId, p.revision)
      if (!newer) throw VisError.of('not_found', 'writing.chapter_missing', { chapterId: copy.chapterId }, 'The chapter is not in this work')
      if (newer.body === undefined) throw VisError.of('not_found', 'writing.revision_missing', { revision: newer.revision }, 'That revision of the chapter does not exist')
      const shots = scriptsOf(project).flatMap(script => script.doc.shots.flatMap(shot => shot.source?.nodeId === copy.nodeId
        ? [{ scriptNodeId: script.nodeId, shotId: shot.id, quote: shot.source.quote, status: quoteStatus(newer.body!, shot.source.quote) }] : []))
      return {
        pinned: { revision: copy.revision, body: pinned?.content.type === 'text' ? pinned.content.body : '' },
        newer: { revision: newer.revision, body: newer.body },
        shots,
      }
    },

    /**
     * Moves the listed shots' source to a newer copy of the same chapter, in one project transaction as an ordinary
     * undoable user batch. Only source.nodeId changes: the quote, every other field and the prompt state stay as they
     * are, because a source change does not stale prompts (RFC 0031). Any shot that does not match exactly once in the
     * new text refuses the whole request.
     */
    rebind(project: SpaceHost, p: MethodParams<'writing.rebind'>): MethodResult<'writing.rebind'> {
      return runIdempotent(project.db, { requestId: p.requestId, method: 'writing.rebind', params: p }, tx => {
        const copies = liveCopies(tx, [p.fromNodeId, p.toNodeId])
        const from = copies.find(copy => copy.nodeId === p.fromNodeId)
        const to = copies.find(copy => copy.nodeId === p.toNodeId)
        if (!from || !to || from.nodeId === to.nodeId || from.workId !== to.workId || from.chapterId !== to.chapterId) {
          throw VisError.of('invalid_params', 'writing.rebind_mismatch', {}, 'Rebind moves shots between two copies of the same chapter')
        }
        const toSlot = readNodes(tx, [to.nodeId])[0]?.slots.find(slot => slot.slotKey === 'main')
        const toBody = toSlot?.content.type === 'text' ? toSlot.content.body : ''
        const scripts = new Map(scriptsOf(project, tx).map(script => [script.nodeId, script]))
        const failing: { scriptNodeId: string; shotId: string }[] = []
        const byScript = new Map<string, { slotId: string; ops: { kind: 'shot.update'; shotId: string; rev: number; fields: { source: { nodeId: string; quote: string } } }[] }>()
        for (const ref of p.shots) {
          const script = scripts.get(ref.scriptNodeId)
          if (!script) throw VisError.of('not_found', 'canvas.node_not_found', { nodeId: ref.scriptNodeId }, `Script ${ref.scriptNodeId} does not exist`)
          if (p.expectedRevisions[script.nodeId] !== script.revision) throw VisError.of('revision_conflict', 'canvas.revision_conflict', { nodeId: script.nodeId }, 'The script changed; compare again')
          const shot = script.doc.shots.find(candidate => candidate.id === ref.shotId)
          if (!shot?.source || shot.source.nodeId !== from.nodeId || quoteStatus(toBody, shot.source.quote) !== 'unique') { failing.push(ref); continue }
          const entry = byScript.get(script.nodeId) ?? { slotId: script.slotId, ops: [] }
          entry.ops.push({ kind: 'shot.update', shotId: shot.id, rev: shot.rev, fields: { source: { nodeId: to.nodeId, quote: shot.source.quote } } })
          byScript.set(script.nodeId, entry)
        }
        if (failing.length) throw VisError.of('invalid_params', 'writing.rebind_not_unique', { shotIds: failing.map(ref => ref.shotId).join(',') }, 'Some shots do not match exactly once in the newer text; nothing was rebound')
        const at = now()
        const applied = applyOps(tx, { spaceKind: 'project', actor: { kind: 'user' } }, { requestId: p.requestId, ops: [...byScript.values()].map(entry => ({ op: 'script.patch' as const, slotId: entry.slotId, ops: entry.ops })) }, at)
        refreshReviews(tx, at)
        const scriptRevisions = Object.fromEntries([...byScript].map(([nodeId, entry]) => [nodeId, applied.slotRevisions[entry.slotId]!]))
        return { rebound: p.shots.length, scriptRevisions }
      }, now)
    },

    /**
     * Where a chapter is adapted, and the shots that quote each copy (RFC 0059 W2-1). A closed project is only read,
     * never opened or migrated; one this build cannot read keeps its index row and is reported as unreadable.
     */
    adaptations(work: SpaceHost, p: MethodParams<'writing.adaptations'>): MethodResult<'writing.adaptations'> {
      const rows = db.select().from(a.workPinIndex).where(and(eq(a.workPinIndex.workSpaceId, work.spaceId), eq(a.workPinIndex.chapterId, p.chapterId))).all()
      const names = new Map(spaces.list().filter(space => space.kind === 'project').map(space => [space.spaceId, space.name]))
      const open = new Set(spaces.opened().map(host => host.spaceId))
      const byProject = new Map<string, typeof rows>()
      for (const row of rows) if (names.has(row.projectSpaceId)) byProject.set(row.projectSpaceId, [...byProject.get(row.projectSpaceId) ?? [], row])
      const copies: ChapterAdaptation[] = []
      for (const [projectSpaceId, indexed] of byProject) {
        const base = { projectSpaceId, projectName: names.get(projectSpaceId)! }
        let read: { copies: Copy[]; shots: Map<string, AdaptationShot[]> }
        try {
          read = spaces.readSpace(projectSpaceId, tx => {
            const live = liveCopies(tx, indexed.map(row => row.nodeId)).filter(copy => copy.workId === work.spaceId && copy.chapterId === p.chapterId)
            return { copies: live, shots: live.length ? quotingShots(tx, new Set(live.map(copy => copy.nodeId))) : new Map() }
          })
        } catch {
          // Missing, locked, or not migrated by this build yet: that says nothing about whether the copies still exist
          copies.push(...indexed.map(row => ({ ...base, nodeId: row.nodeId, sourceRevision: row.chapterRevision, shotsUnavailable: true as const })))
          continue
        }
        const live = new Set(read.copies.map(copy => copy.nodeId))
        copies.push(...read.copies.map(copy => ({ ...base, nodeId: copy.nodeId, sourceRevision: copy.revision, shots: read.shots.get(copy.nodeId) ?? [] })))
        const stale = indexed.filter(row => !live.has(row.nodeId)).map(row => row.nodeId)
        if (!stale.length) continue
        if (open.has(projectSpaceId)) reconcile(projectSpaceId)
        else db.delete(a.workPinIndex).where(and(eq(a.workPinIndex.projectSpaceId, projectSpaceId), inArray(a.workPinIndex.nodeId, stale))).run()
      }
      copies.sort((x, y) => x.projectName.localeCompare(y.projectName) || x.sourceRevision - y.sourceRevision || x.nodeId.localeCompare(y.nodeId))
      return { copies: limitShots(copies) }
    },

    /** The project side of writing.outline. Without workId: attached works. With one: chapters and this project's copies. */
    projectOutline(project: SpaceHost, p: MethodParams<'writing.outline'>): MethodResult<'writing.outline'> {
      if (!p.workId) {
        const rows = db.select({ workId: a.workAttachments.workSpaceId, name: a.spaces.name }).from(a.workAttachments)
          .innerJoin(a.spaces, eq(a.spaces.id, a.workAttachments.workSpaceId))
          .where(and(eq(a.workAttachments.projectSpaceId, project.spaceId), isNull(a.spaces.deletedAt), eq(a.spaces.kind, 'work'))).all()
        return { kind: 'attached', works: rows.sort((x, y) => x.name.localeCompare(y.name) || x.workId.localeCompare(y.workId)) }
      }
      const work = attachedWork(project.spaceId, p.workId)
      const name = spaces.list().find(space => space.spaceId === p.workId)?.name ?? ''
      const copies = project.db.transaction(tx => liveCopies(tx)).filter(copy => copy.workId === p.workId)
      const docs = work.db.transaction((tx: SpaceTx) => readChapterOutline(tx))
      return {
        kind: 'attachedWork', workId: p.workId, name,
        chapters: docs.map(chapter => ({ ...chapter, copies: copies.filter(copy => copy.chapterId === chapter.nodeId).map(copy => ({ nodeId: copy.nodeId, sourceRevision: copy.revision })) })),
      }
    },

    /** The project side of writing.chapterRead: attached works only, read-only without opening or migrating a closed work. */
    projectChapterRead(project: SpaceHost, p: MethodParams<'writing.chapterRead'>): MethodResult<'writing.chapterRead'> {
      if (!p.workId) throw VisError.of('invalid_params', 'writing.work_id_required', {}, 'workId is required when reading a chapter from a project')
      if (!attached(project.spaceId, p.workId)) notAttached(p.workId)
      if (spaces.kindOf(p.workId) !== 'work') unavailable(p.workId)
      try {
        return spaces.readSpace(p.workId, tx => readChapterSnapshot(tx, p.workId!, p.chapterId, p.revision))
      } catch (error) {
        if (error instanceof VisError && (error.details?.reason === 'space.deleted' || error.details?.reason === 'space.database_missing')) {
          unavailable(p.workId)
        }
        throw error
      }
    },

    /** Break into shots in…: what the dialog offers in a project. Reads only, and only the target project. */
    adaptTargets(p: MethodParams<'writing.adaptTargets'>): MethodResult<'writing.adaptTargets'> {
      spaces.assertProjectSpace(p.projectSpaceId)
      const host = spaces.get(p.projectSpaceId)
      if (!host) throw VisError.of('not_found', 'space.missing_id', { spaceId: p.projectSpaceId }, 'The project is unavailable')
      const sessions = host.sessions.list({}).sessions.map(session => ({ sessionId: session.sessionId, title: session.title }))
      const scripts = host.db.select({ nodeId: s.nodes.id, title: s.nodes.title }).from(s.nodes)
        .where(and(eq(s.nodes.kind, 'script'), isNull(s.nodes.deletedAt))).all()
      return { attached: attached(p.projectSpaceId, p.workId), sessions, scripts }
    },
  }
}

export type WritingPins = ReturnType<typeof createWritingPins>

/**
 * Shots by the copy they quote. Selects only the columns it needs, not whole node views, so a closed project that lacks
 * newer unrelated columns can still be read.
 */
function quotingShots(tx: SpaceTx, copyIds: ReadonlySet<string>): Map<string, AdaptationShot[]> {
  const scripts = tx.select({ nodeId: s.nodes.id, title: s.nodes.title, doc: s.slotRevisions.scriptDoc }).from(s.nodes)
    .innerJoin(s.slots, and(eq(s.slots.nodeId, s.nodes.id), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt)))
    .innerJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
    .where(and(eq(s.nodes.kind, 'script'), isNull(s.nodes.deletedAt))).all()
    .sort((x, y) => x.nodeId.localeCompare(y.nodeId))
  const shots = new Map<string, AdaptationShot[]>()
  for (const script of scripts) for (const [index, shot] of (script.doc?.shots ?? []).entries()) {
    if (!shot.source?.quote || !copyIds.has(shot.source.nodeId)) continue
    const list = shots.get(shot.source.nodeId) ?? []
    list.push({ scriptNodeId: script.nodeId, scriptTitle: script.title, shotId: shot.id, shotNumber: index + 1, quote: shot.source.quote })
    shots.set(shot.source.nodeId, list)
  }
  return shots
}

/** ADAPTATION_LIMITS over the whole result in its order: from the first shot that does not fit, all are counted instead. */
export function limitShots(copies: readonly ChapterAdaptation[], limits: { shots: number; quoteUnits: number } = ADAPTATION_LIMITS): ChapterAdaptation[] {
  let count = 0, units = 0, full = false
  return copies.map(copy => {
    if (!copy.shots) return copy
    const kept = copy.shots.filter(shot => {
      full ||= count + 1 > limits.shots || units + shot.quote.length > limits.quoteUnits
      if (full) return false
      count++
      units += shot.quote.length
      return true
    })
    const omitted = copy.shots.length - kept.length
    return { ...copy, shots: kept, ...(omitted ? { shotsOmitted: omitted } : {}) }
  })
}

function scriptsOf(project: SpaceHost, tx?: SpaceTx): { nodeId: string; slotId: string; revision: number; doc: ScriptDoc }[] {
  const read = (tx: SpaceTx) => {
    const ids = tx.select({ id: s.nodes.id }).from(s.nodes).where(and(eq(s.nodes.kind, 'script'), isNull(s.nodes.deletedAt))).all().map(row => row.id)
    return readNodes(tx, ids).flatMap(node => {
      const slot = node.slots.find(candidate => candidate.slotKey === 'main')
      return slot && slot.content.type === 'script' ? [{ nodeId: node.nodeId, slotId: slot.slotId, revision: slot.revision, doc: slot.content.doc }] : []
    })
  }
  return tx ? read(tx) : project.db.transaction(read)
}

/** The chapter part of a work's outline, shared by the work's own sessions and attached projects. */
export function readChapterOutline(tx: SpaceTx) {
  return readWorkDocs(tx).filter(doc => doc.chapter).sort((x, y) => x.chapter!.position - y.chapter!.position).map(doc => ({
    nodeId: doc.nodeId, title: doc.title, position: doc.chapter!.position, status: doc.chapter!.status, revision: doc.revision,
    words: doc.words, units: doc.units, targetWords: doc.chapter!.targetWords, published: doc.chapter!.published,
  }))
}

/** Read one chapter's metadata and text body at the requested or current revision; excludes working documents. */
export function readChapterSnapshot(tx: SpaceTx, workId: string, chapterId: string, revision?: number): MethodResult<'writing.chapterRead'> {
  const chapter = tx.select().from(s.chapters).where(eq(s.chapters.nodeId, chapterId)).get()
  const node = tx.select().from(s.nodes).where(and(eq(s.nodes.id, chapterId), isNull(s.nodes.deletedAt))).get()
  const slot = tx.select().from(s.slots).where(and(eq(s.slots.nodeId, chapterId), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt))).get()
  if (!chapter || !node || !slot) throw VisError.of('not_found', 'writing.chapter_missing', { chapterId }, 'The chapter is not in this work')
  const rev = revision ?? slot.currentRevision
  const row = rev > slot.currentRevision ? undefined : tx.select({ body: s.slotRevisions.textBody }).from(s.slotRevisions)
    .where(and(eq(s.slotRevisions.slotId, slot.id), eq(s.slotRevisions.revision, rev))).get()
  if (!row) throw VisError.of('not_found', 'writing.revision_missing', { revision: rev }, 'That revision of the chapter does not exist')
  const body = row.body ?? ''
  return {
    workId, chapterId, slotId: slot.id, title: node.title, position: chapter.position, status: chapter.status,
    revision: rev, currentRevision: slot.currentRevision, words: writingWordCount(body), units: writingUnits(body), body,
  }
}
