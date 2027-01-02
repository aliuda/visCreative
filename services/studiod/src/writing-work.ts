import { createChapter, deleteChapter, finishChapterOrder, insertOperation, moveChapter, promoteChapter, publishChapter, readChapter, readWorkDocs, updateChapter } from '@vis/canvas-core'
import { VisError } from '@vis/domain'
import { gatherBody, gatherTitle, splitWork, WORK_IMPORT_LIMITS, writingUnits, writingWordCount, type ChapterMeta, type GatherPin, type MethodParams, type MethodResult } from '@vis/protocol'
import { and, appSchema as a, desc, eq, fingerprint, isNull, lt, runIdempotent, spaceSchema as s, type AppDb, type SpaceTx } from '@vis/storage'
import { refreshReviews } from './reviews'
import { readGatherTexts } from './series-text'
import type { SpaceHost, SpaceRegistry } from './space-host'
import { readChapterOutline, readChapterSnapshot, type WritingPins } from './writing-pins'

type Pending = { state: 'pending' }
type Done = { state: 'done' } & MethodResult<'writing.createWork'>
type Source = MethodParams<'writing.createWork'>['source']
type PlannedChapter = { title: string; body: string }

/**
 * RFC 0059 §2.3. No plan is stored: the chapters are a pure function of (source, revision, split), so a retry with the
 * same requestId rebuilds them and the receipt in the work's own space.db says whether they were already written.
 *   1. resolve the source text and plan the chapters; a manuscript is read at its bound revision, which never changes,
 *      and any refusal here leaves nothing behind
 *   2. app.db: record the request as pending with its fingerprint, then create the work's space (idempotent itself)
 *   3. the work's space.db: every chapter in one transaction, with the receipt
 *   4. app.db: mark the request done
 * A crash between steps is repaired by retrying the same requestId. A series retry reads its episodes only when step 3
 * has not happened yet, so a work that was already written needs none of them.
 */
export function createWork(db: AppDb, spaces: SpaceRegistry, params: MethodParams<'writing.createWork'>): MethodResult<'writing.createWork'> {
  const fp = fingerprint('writing.createWork', params)
  const known = db.select().from(a.idempotencyKeys).where(eq(a.idempotencyKeys.requestId, params.requestId)).get()
  if (known && known.fingerprint !== fp) throw VisError.of('idempotency_conflict', 'request.id_conflict', { requestId: params.requestId }, 'requestId has already been used for a different request')
  if ((known?.result as Done | Pending | undefined)?.state === 'done') {
    const { state: _state, ...result } = known!.result as Done
    return result
  }
  // Resolve and validate first: a missing source or a bad split must not leave a pending request or an empty work behind
  const { source } = params
  let chapters: PlannedChapter[] | undefined
  if (source.kind !== 'series') chapters = source.kind === 'empty' ? [] : planChapters(sourceBody(spaces, source), params)
  else if (!known) {
    // Membership is a condition of the request, not of its retry: an episode may leave the series after a crash
    const live = new Set(seriesEpisodes(spaces, source.seriesId).map(space => space.spaceId))
    for (const pin of source.chapters) if (!live.has(pin.spaceId)) throw gatherUnavailable(db, pin.spaceId)
    chapters = gatherChapters(db, spaces, source.chapters)
  }
  if (!known) db.insert(a.idempotencyKeys).values({ requestId: params.requestId, fingerprint: fp, result: { state: 'pending' } satisfies Pending }).run()
  // Derived from the fingerprint, so it fits the request ID limit and no caller-chosen ID can collide with it
  const work = spaces.create({ requestId: `writing-work-${fp}-space`, name: params.name, kind: 'work' })
  const host = spaces.get(work.spaceId)
  if (!host) throw VisError.of('not_found', 'space.missing_id', { spaceId: work.spaceId }, 'The new work is unavailable')
  const chapterIds = runIdempotent(host.db, { requestId: params.requestId, method: 'writing.createWork', params }, tx => {
    const planned = chapters ?? (source.kind === 'series' ? gatherChapters(db, spaces, source.chapters) : [])
    if (!planned.length) return []
    const now = Date.now()
    insertOperation(tx, { id: params.requestId, actor: { kind: 'user' }, description: 'writing.createWork' }, now)
    const ids = planned.map(chapter => createChapter(tx, { spaceKind: host.kind }, { ...chapter, beforeNodeId: null }, params.requestId, now, { reorder: false }).nodeId)
    finishChapterOrder(tx, ids, params.requestId, now)
    return ids
  })
  const result = { workId: work.spaceId, chapterIds }
  db.update(a.idempotencyKeys).set({ result: { state: 'done', ...result } satisfies Done }).where(eq(a.idempotencyKeys.requestId, params.requestId)).run()
  return result
}

/** A text at one immutable revision. A deleted node still resolves, so a retry reads the same text. */
function textAt(tx: SpaceTx | SpaceHost['db'], nodeId: string, revision: number): string | null {
  const row = tx.select({ body: s.slotRevisions.textBody, kind: s.nodes.kind, format: s.nodes.format }).from(s.slotRevisions)
    .innerJoin(s.slots, eq(s.slots.id, s.slotRevisions.slotId))
    .innerJoin(s.nodes, eq(s.nodes.id, s.slots.nodeId))
    .where(and(eq(s.slots.nodeId, nodeId), eq(s.slots.slotKey, 'main'), eq(s.slotRevisions.revision, revision))).get()
  return row?.kind === 'text' && row.format !== 'code' ? row.body : null
}

function sourceBody(spaces: SpaceRegistry, source: Exclude<Source, { kind: 'empty' } | { kind: 'series' }>): string {
  if (source.kind === 'file') return source.body
  // Turn into a work reads one revision of a project's text node and never writes that project
  spaces.assertProjectSpace(source.spaceId)
  const project = spaces.get(source.spaceId)
  const body = project ? textAt(project.db, source.nodeId, source.revision) : null
  if (body === null) throw VisError.of('not_found', 'writing.manuscript_not_found', {}, 'That revision of a non-code manuscript is unavailable')
  return body
}

/** The live projects of a series, in episode order. */
function seriesEpisodes(spaces: SpaceRegistry, seriesId: string) {
  return spaces.list().flatMap(space => space.series?.seriesId === seriesId ? [{ spaceId: space.spaceId, name: space.name, episode: space.series.episode }] : [])
    .sort((x, y) => x.episode - y.episode)
}

function gatherUnavailable(db: AppDb, spaceId: string): VisError {
  const name = db.select({ name: a.spaces.name }).from(a.spaces).where(eq(a.spaces.id, spaceId)).get()?.name ?? ''
  return VisError.of('not_found', 'writing.gather_unavailable', { name }, 'An episode text is no longer available to gather')
}

/** RFC 0059 D3: what a series offers to gather. Closed episodes are read without opening them. */
export function previewSeries(spaces: SpaceRegistry, { seriesId }: MethodParams<'writing.seriesPreview'>): MethodResult<'writing.seriesPreview'> {
  const { name } = spaces.series.require(seriesId)
  return { seriesId, name, episodes: seriesEpisodes(spaces, seriesId).map(episode => {
    try {
      return { ...episode, texts: spaces.readSpace(episode.spaceId, readGatherTexts).map(({ body, title, ...text }) => ({
        ...text, title: gatherTitle({ body, title }, episode.name), words: writingWordCount(body), units: writingUnits(body),
      })) }
    } catch {
      // One damaged or missing project must not hide the others, and must not look like an episode without text
      return { ...episode, texts: [], unavailable: true as const }
    }
  }) }
}

/** The pinned texts as chapters, in request order. Each project is opened once. */
function gatherChapters(db: AppDb, spaces: SpaceRegistry, pins: GatherPin[]): PlannedChapter[] {
  const chapters = new Array<PlannedChapter>(pins.length)
  const bySpace = new Map<string, { pin: GatherPin; index: number }[]>()
  pins.forEach((pin, index) => {
    const own = bySpace.get(pin.spaceId)
    if (own) own.push({ pin, index })
    else bySpace.set(pin.spaceId, [{ pin, index }])
  })
  for (const [spaceId, own] of bySpace) {
    let bodies: (string | null)[]
    // A project that cannot be read is as unavailable here as it is in the preview
    try { bodies = spaces.readSpace(spaceId, tx => own.map(({ pin }) => textAt(tx, pin.nodeId, pin.revision))) }
    catch { throw gatherUnavailable(db, spaceId) }
    own.forEach(({ pin, index }, at) => {
      const body = bodies[at]
      if (body === null || body === undefined) throw gatherUnavailable(db, spaceId)
      chapters[index] = { title: pin.title, body: gatherBody(body, pin.title) }
    })
  }
  assertTotalUnits(chapters)
  return chapters
}

function assertTotalUnits(chapters: PlannedChapter[]) {
  const units = chapters.reduce((total, chapter) => total + writingUnits(chapter.body) + writingUnits(chapter.title), 0)
  if (units > WORK_IMPORT_LIMITS.maxTotalUnits) throw VisError.of('invalid_params', 'writing.work_import_too_large', { limit: WORK_IMPORT_LIMITS.maxTotalUnits }, 'The work is too large to create at once')
}

/**
 * The author's selection, in order. Text of an entry left out is kept, appended to the chapter before it (or the first
 * chapter), so leaving a heading out of the selection merges it rather than dropping the author's words.
 */
function planChapters(body: string, params: MethodParams<'writing.createWork'>): PlannedChapter[] {
  if (!params.split) return [{ title: params.name, body }]
  const entries = splitWork(body, params.split.level)
  const picked = params.split.chapters
  if (picked.some((chapter, index) => chapter.index >= entries.length || (index > 0 && chapter.index <= picked[index - 1]!.index))) {
    throw VisError.of('invalid_params', 'writing.split_invalid', {}, 'Chapter indexes must be increasing positions in the split')
  }
  const chapters = picked.map(chapter => ({ title: chapter.title, body: entries[chapter.index]!.body }))
  entries.forEach((entry, index) => {
    if (picked.some(chapter => chapter.index === index)) return
    const owner = picked.findLastIndex(chapter => chapter.index < index)
    const target = chapters[Math.max(0, owner)]!
    const text = body.slice(entry.from, entry.to).replace(/\s+$/, '')
    if (!text.trim()) return
    target.body = owner === -1 ? `${text}\n\n${target.body}` : `${target.body}\n\n${text}`
  })
  assertTotalUnits(chapters)
  return chapters
}

type ChapterMethod = 'writing.chapterCreate' | 'writing.chapterPromote' | 'writing.chapterUpdate' | 'writing.chapterMove' | 'writing.chapterPublish' | 'writing.chapterDelete'

/** Each chapter method is one author operation in one transaction, replayed by requestId. */
export function chapterCall<M extends ChapterMethod>(host: SpaceHost, method: M, params: MethodParams<M>): MethodResult<M> {
  const role = { spaceKind: host.kind }
  return runIdempotent(host.db, { requestId: params.requestId, method, params }, tx => {
    const now = Date.now()
    const id = params.requestId
    insertOperation(tx, { id, actor: { kind: 'user' }, description: method }, now)
    const result = (nodeId: string) => ({ nodeId, chapter: readChapter(tx, nodeId) as ChapterMeta })
    switch (method) {
      case 'writing.chapterCreate': {
        const p = params as MethodParams<'writing.chapterCreate'>
        const created = createChapter(tx, role, { title: p.title, beforeNodeId: p.beforeNodeId }, id, now)
        return { ...result(created.nodeId), slotId: created.slotId } as MethodResult<M>
      }
      case 'writing.chapterPromote': {
        const p = params as MethodParams<'writing.chapterPromote'>
        promoteChapter(tx, role, p, id, now)
        return result(p.nodeId) as MethodResult<M>
      }
      case 'writing.chapterUpdate': {
        const { requestId: _requestId, ...p } = params as MethodParams<'writing.chapterUpdate'>
        updateChapter(tx, role, p, id, now)
        return result(p.nodeId) as MethodResult<M>
      }
      case 'writing.chapterMove': {
        const p = params as MethodParams<'writing.chapterMove'>
        moveChapter(tx, role, p, id, now)
        return result(p.nodeId) as MethodResult<M>
      }
      case 'writing.chapterPublish': {
        const p = params as MethodParams<'writing.chapterPublish'>
        publishChapter(tx, role, p, id, now)
        return result(p.nodeId) as MethodResult<M>
      }
      default: {
        const p = params as MethodParams<'writing.chapterDelete'>
        deleteChapter(tx, role, p, id, now)
        // Open proposals on the deleted chapter close as they do for any deleted manuscript
        refreshReviews(tx, now)
        return { nodeId: p.nodeId } as MethodResult<M>
      }
    }
  })
}

/** A work's outline for its own sessions and UI; a project's side (attached works) is in writing-pins. */
export function outline(host: SpaceHost, params: MethodParams<'writing.outline'>, pins: Pick<WritingPins, 'projectOutline'>): MethodResult<'writing.outline'> {
  if (host.kind === 'project') return pins.projectOutline(host, params)
  if (params.workId && params.workId !== host.spaceId) throw VisError.of('forbidden', 'writing.work_not_attached', { workId: params.workId }, 'A work session reads only its own work')
  return host.db.transaction((tx: SpaceTx) => ({
    kind: 'work' as const, workId: host.spaceId, chapters: readChapterOutline(tx),
    documents: readWorkDocs(tx).filter(doc => !doc.chapter).map(doc => ({ nodeId: doc.nodeId, title: doc.title, revision: doc.revision, words: doc.words })),
  }))
}

/** Read one chapter's metadata and text in a work or an attached work; never exposes working documents. */
export function chapterRead(host: SpaceHost, params: MethodParams<'writing.chapterRead'>, pins: Pick<WritingPins, 'projectChapterRead'>): MethodResult<'writing.chapterRead'> {
  if (host.kind === 'project') return pins.projectChapterRead(host, params)
  if (params.workId && params.workId !== host.spaceId) throw VisError.of('forbidden', 'writing.work_not_attached', { workId: params.workId }, 'A work session reads only its own work')
  return host.db.transaction((tx: SpaceTx) => readChapterSnapshot(tx, host.spaceId, params.chapterId, params.revision))
}

export type DailyChapterSample = { currentWords: number; currentCreatedAt: number; baselineWords: number | null }

/** Pure derivation of net words written since `since` across chapters from existing slot revisions. */
export function computeDailyWordProgress(chapters: readonly DailyChapterSample[], since: number): MethodResult<'writing.dailyProgress'> {
  let netWords = 0
  let chaptersTouched = 0
  for (const chapter of chapters) {
    if (chapter.currentCreatedAt < since) continue
    chaptersTouched++
    netWords += chapter.currentWords - (chapter.baselineWords ?? 0)
  }
  return { netWords, chaptersTouched }
}

/**
 * Derive daily net words written across all live chapters of a work from existing slot_revisions, with no new tables
 * or writes. Chapters whose latest revision is older than `since` are skipped without counting their bodies.
 */
export function dailyProgress(host: SpaceHost, params: MethodParams<'writing.dailyProgress'>): MethodResult<'writing.dailyProgress'> {
  const samples = host.db.transaction((tx: SpaceTx): DailyChapterSample[] => {
    const rows = tx.select({
      slotId: s.slots.id,
      currentBody: s.slotRevisions.textBody,
      currentCreatedAt: s.slotRevisions.createdAt,
    }).from(s.chapters)
      .innerJoin(s.nodes, and(eq(s.nodes.id, s.chapters.nodeId), isNull(s.nodes.deletedAt)))
      .innerJoin(s.slots, and(eq(s.slots.nodeId, s.chapters.nodeId), eq(s.slots.slotKey, 'main'), isNull(s.slots.deletedAt)))
      .innerJoin(s.slotRevisions, and(eq(s.slotRevisions.slotId, s.slots.id), eq(s.slotRevisions.revision, s.slots.currentRevision)))
      .all()
    const result: DailyChapterSample[] = []
    for (const row of rows) {
      if (row.currentCreatedAt < params.since) {
        result.push({ currentWords: 0, currentCreatedAt: row.currentCreatedAt, baselineWords: null })
        continue
      }
      const baseline = tx.select({ body: s.slotRevisions.textBody }).from(s.slotRevisions)
        .where(and(eq(s.slotRevisions.slotId, row.slotId), lt(s.slotRevisions.createdAt, params.since)))
        .orderBy(desc(s.slotRevisions.revision))
        .limit(1)
        .get()
      result.push({
        currentWords: writingWordCount(row.currentBody ?? ''),
        currentCreatedAt: row.currentCreatedAt,
        baselineWords: baseline ? writingWordCount(baseline.body ?? '') : null,
      })
    }
    return result
  })
  return computeDailyWordProgress(samples, params.since)
}
