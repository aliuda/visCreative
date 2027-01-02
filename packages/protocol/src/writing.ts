import { z } from 'zod'
import { Id, RequestId, Revision } from './common'
import { Episode, SeriesTarget } from './series'
import { NodePurpose, SlotView, TextFormat, type NodeView } from './canvas'
import { SpaceSummary } from './runtime'

export const WRITING_LIMITS = { uploadBytes: 10 * 1024 ** 2, expandedBytes: 20 * 1024 ** 2, characters: 2_000_000, longText: 1000, autosaveMs: 5000, maxWaitMs: 30_000 } as const

/** Creation defaults only: later text edits never change an existing card's layout. */
export function writingCardSize(body: string, manuscript = false): { w: number; h: number } {
  if (!manuscript && body.length < WRITING_LIMITS.longText) return { w: 320, h: 200 }
  const w = body.length > 5000 ? 640 : 560
  const opening = body.slice(0, 5000)
  const lines = opening.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / 48)), 0)
  return { w, h: Math.max(420, Math.min(720, 100 + lines * 24)) }
}

export const WritingChapter = z.object({ title: z.string(), level: z.int().min(1).max(6), from: z.int().nonnegative(), to: z.int().nonnegative() })
export type WritingChapter = z.infer<typeof WritingChapter>
export const WritingImportPreview = z.object({
  name: z.string(),
  encoding: z.enum(['utf-8', 'gb18030', 'docx']),
  body: z.string().max(WRITING_LIMITS.characters),
  chapters: z.array(WritingChapter),
  words: z.int().nonnegative(),
})
export type WritingImportPreview = z.infer<typeof WritingImportPreview>
export const WritingSplitChapter = z.object({ from: z.int().nonnegative(), to: z.int().positive(), name: z.string().trim().min(1).max(200), episode: Episode })
export type WritingSplitChapter = z.infer<typeof WritingSplitChapter>
export const WritingSplitResult = z.object({
  chapters: z.array(z.object({ from: z.int(), name: z.string(), episode: Episode, status: z.enum(['succeeded', 'failed']), skipped: z.boolean(), spaceId: Id.optional(), nodeId: Id.optional(), error: z.object({ code: z.string(), reason: z.string().optional() }).optional() })),
})
export type WritingSplitResult = z.infer<typeof WritingSplitResult>
export const writing = {
  split: {
    params: z.object({ requestId: RequestId, nodeId: Id, expectedRevision: Revision, series: SeriesTarget.optional(), chapters: z.array(WritingSplitChapter).min(1) })
      .refine(p => new Set(p.chapters.map(c => c.from)).size === p.chapters.length, 'Chapter ranges must be unique')
      .refine(p => new Set(p.chapters.map(c => c.episode)).size === p.chapters.length, 'Episode numbers must be unique'),
    result: WritingSplitResult,
  },
  importPreview: {
    params: z.object({ path: z.string().min(1) }),
    result: WritingImportPreview,
  },
} as const

// -- RFC 0059 Phase 1: works and serial chapters ------------------------------

/** Chapter titles keep the full heading up to this many UTF-16 units; longer headings also stay in the body. */
export const CHAPTER_TITLE_MAX = 200
/** One work-creation transaction writes at most this much; checked before anything is written. */
export const WORK_IMPORT_LIMITS = { maxChapters: 2000, maxTotalUnits: 8_000_000 } as const

export const ChapterTitle = z.string().trim().min(1).max(CHAPTER_TITLE_MAX)
export const ChapterStatus = z.enum(['draft', 'revising', 'final'])
export type ChapterStatus = z.infer<typeof ChapterStatus>
export const ChapterMeta = z.object({
  position: z.int().nonnegative(),
  status: ChapterStatus,
  targetWords: z.int().positive().nullable(),
  // D1: the revision the author marked as published, with the title it had; null = never published
  published: z.object({ revision: Revision, title: z.string().max(CHAPTER_TITLE_MAX), at: z.int() }).nullable(),
  // expectedRevision for metadata edits
  revision: Revision,
})
export type ChapterMeta = z.infer<typeof ChapterMeta>

/** One undeleted text node of a work, without its body. Node IDs are time-ordered, so they also give creation order. */
export const WorkDocView = z.object({
  nodeId: Id,
  title: z.string().nullable(),
  purpose: NodePurpose,
  format: TextFormat,
  slotId: Id,
  revision: Revision,
  words: z.int().nonnegative(),
  units: z.int().nonnegative(),
  writer: SlotView.shape.writer,
  // null = a working document
  chapter: ChapterMeta.nullable(),
})
export type WorkDocView = z.infer<typeof WorkDocView>

/** Length in UTF-16 units, the unit of editor offsets, the text slot and WRITING_LIMITS.characters. */
export function writingUnits(body: string): number {
  return body.length
}

/** The body-free index entry of a text node; studiod and the client reducer build it the same way. */
export function workDocFromNode(node: NodeView, chapter: ChapterMeta | null): WorkDocView | null {
  const slot = node.slots.find(slot => slot.slotKey === 'main')
  if (node.kind !== 'text' || !slot) return null
  const body = slot.content.type === 'text' ? slot.content.body : ''
  return {
    nodeId: node.nodeId, title: node.title ?? null, purpose: node.purpose ?? 'artifact', format: node.format ?? 'plain',
    slotId: slot.slotId, revision: slot.revision, words: writingWordCount(body), units: writingUnits(body),
    ...(slot.writer ? { writer: slot.writer } : {}), chapter,
  }
}

/** One entry of a split: title null means the text had no heading here (an opening, or a text without headings). */
export type WorkSplitEntry = { title: string | null; body: string; from: number; to: number; titleCut: boolean }

/** The heading level with the most headings, ties going to the shallower level; null when there are none. */
export function defaultSplitLevel(body: string): number | null {
  const counts = new Map<number, number>()
  for (const heading of writingChapters(body)) counts.set(heading.level, (counts.get(heading.level) ?? 0) + 1)
  let best: number | null = null
  for (const [level, count] of [...counts].sort((a, b) => a[0] - b[0])) if (best === null || count > counts.get(best)!) best = level
  return best
}

/** Cut at a code-point boundary, never inside a surrogate pair. */
function cutTitle(title: string): string {
  let cut = title.slice(0, CHAPTER_TITLE_MAX)
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return cut.trimEnd()
}

/** Offset of the line break after a heading. A setext heading's text sits on the line before its underline. */
function headingEnd(body: string, from: number): number {
  const lineEnd = (at: number) => { const end = body.indexOf('\n', at); return end === -1 ? body.length : end }
  return /^ {0,3}#/.test(body.slice(from, from + 10)) ? lineEnd(from) : lineEnd(lineEnd(from) + 1)
}

/**
 * Split a manuscript into chapters at headings of one level (RFC 0059 D2). Shallower headings directly before a
 * chapter, such as a volume heading, stay at the top of that chapter's body. The chapter's own heading becomes its full
 * title and leaves the body, unless it exceeds CHAPTER_TITLE_MAX: then the title is cut and the heading line stays.
 * Text before the first chapter becomes an opening entry when it is not blank. level null, or a level with no
 * headings, gives one entry. Shared by the import preview and writing.createWork, so both see the same plan.
 */
export function splitWork(body: string, level: number | null): WorkSplitEntry[] {
  const headings = writingChapters(body)
  const cuts = level === null ? [] : headings.filter(heading => heading.level === level)
  if (!cuts.length) return [{ title: null, body, from: 0, to: body.length, titleCut: false }]
  const starts = cuts.map(cut => {
    let start = cut.from
    for (let index = headings.indexOf(cut) - 1; index >= 0; index--) {
      const heading = headings[index]!
      if (heading.level >= level! || body.slice(headingEnd(body, heading.from), start).trim()) break
      start = heading.from
    }
    return start
  })
  const entries: WorkSplitEntry[] = []
  const opening = body.slice(0, starts[0])
  if (opening.trim()) entries.push({ title: null, body: opening.replace(/\s+$/, ''), from: 0, to: starts[0]!, titleCut: false })
  cuts.forEach((cut, index) => {
    const to = starts[index + 1] ?? body.length
    const end = Math.min(headingEnd(body, cut.from), to)
    const prefix = body.slice(starts[index], cut.from)
    const full = cut.title.trim()
    const titleCut = full.length > CHAPTER_TITLE_MAX
    const rest = body.slice(titleCut ? cut.from : end, to)
    const text = `${prefix}${titleCut ? rest : rest.replace(/^\n/, '')}`.replace(/^\n+/, '').replace(/\s+$/, '')
    entries.push({ title: titleCut ? cutTitle(full) : full, body: text, from: starts[index]!, to, titleCut })
  })
  return entries
}

/** The heading a text opens with, when only blank lines come before it. */
function openingHeading(body: string): { title: string; end: number } | null {
  const first = writingChapters(body)[0]
  return first && !body.slice(0, first.from).trim() ? { title: first.title.trim(), end: headingEnd(body, first.from) } : null
}

/**
 * RFC 0059 D3: the chapter title offered for an episode text. writing.split cuts a node title at 60 units, so the full
 * heading comes first, then the episode name when the node title is only its cut form.
 */
export function gatherTitle(text: { body: string; title: string | null }, episodeName: string): string {
  const title = text.title?.trim()
  const full = openingHeading(text.body)?.title || (title && !episodeName.startsWith(title) ? title : episodeName.trim())
  return full.length > CHAPTER_TITLE_MAX ? cutTitle(full) : full
}

/**
 * The chapter body for an episode text. As in splitWork, a heading that became the whole title leaves the body, so an
 * export does not print it twice. With any other title the text is copied unchanged and no words are lost.
 */
export function gatherBody(body: string, title: string): string {
  const heading = openingHeading(body)
  return heading && heading.title === title.trim() ? body.slice(heading.end).replace(/^\n+/, '').replace(/\s+$/, '') : body
}

const WorkSplit = z.object({
  level: z.int().min(1).max(6).nullable(),
  // The author's selection, in order: index into splitWork(body, level), with the title as edited in the preview
  chapters: z.array(z.object({ index: z.int().nonnegative(), title: ChapterTitle })).min(1).max(WORK_IMPORT_LIMITS.maxChapters),
})
export type WorkSplit = z.infer<typeof WorkSplit>
const ChapterResult = z.object({ nodeId: Id, chapter: ChapterMeta })
const WorkOutlineChapter = z.object({
  nodeId: Id, title: z.string().nullable(), position: z.int().nonnegative(), status: ChapterStatus, revision: Revision,
  words: z.int().nonnegative(), units: z.int().nonnegative(), targetWords: z.int().positive().nullable(), published: ChapterMeta.shape.published,
})

/** A source copy: a project's immutable text node holding one revision of a work's chapter (RFC 0059 slice 1B). */
export const SourceProvenance = z.object({ workId: Id, chapterId: Id, revision: Revision.min(1) })
export type SourceProvenance = z.infer<typeof SourceProvenance>
const PinnedCopy = z.object({ nodeId: Id, sourceRevision: Revision })
export const QuoteStatus = z.enum(['unique', 'ambiguous', 'missing'])
export type QuoteStatus = z.infer<typeof QuoteStatus>
/**
 * current: the copy holds the chapter's latest text. newer: the work has moved on. chapter_deleted: the chapter is
 * gone from the work. not_attached: the work is not attached to this project, so it is not read. work_unavailable:
 * the work is attached but deleted, or this computer never had it.
 */
export const SourceCopyStatus = z.object({
  nodeId: Id, workId: Id, chapterId: Id, sourceRevision: Revision,
  latestRevision: Revision.nullable(),
  state: z.enum(['current', 'newer', 'chapter_deleted', 'not_attached', 'work_unavailable']),
})
export type SourceCopyStatus = z.infer<typeof SourceCopyStatus>
/** App-connection notification: metadata only, never a body. revision null = the chapter was deleted. */
export const WorkChanged = z.strictObject({ workId: Id, chapterId: Id, revision: Revision.nullable() })
export type WorkChanged = z.infer<typeof WorkChanged>

/** RFC 0059 W2-1: how much writing.adaptations returns across all copies of a chapter; quotes are never cut short. */
export const ADAPTATION_LIMITS = { shots: 500, quoteUnits: 1_000_000 } as const

export const AdaptationShot = z.object({
  scriptNodeId: Id,
  scriptTitle: z.string().nullable(),
  shotId: Id,
  // 1-based position in the script when it was read
  shotNumber: z.int().positive(),
  quote: z.string().min(1),
})
export type AdaptationShot = z.infer<typeof AdaptationShot>

export const ChapterAdaptation = z.object({
  projectSpaceId: Id, projectName: z.string(), nodeId: Id, sourceRevision: Revision,
  // Absent from older daemons; [] when no shot quotes this copy
  shots: z.array(AdaptationShot).optional(),
  // Shots left out by ADAPTATION_LIMITS; absent when none
  shotsOmitted: z.int().positive().optional(),
  // The project could not be read; the copy itself comes from the pin index
  shotsUnavailable: z.literal(true).optional(),
})
export type ChapterAdaptation = z.infer<typeof ChapterAdaptation>

/** RFC 0059 D3: one episode text as it can be gathered. Metadata only; bodies stay on the server. */
export const GatherText = z.object({
  nodeId: Id,
  // The revision the preview describes; writing.createWork reads exactly this one
  revision: Revision.min(1),
  // gatherTitle of the text, editable before creating
  title: z.string().min(1).max(CHAPTER_TITLE_MAX),
  words: z.int().nonnegative(),
  units: z.int().nonnegative(),
  // A pinned copy of a work's chapter. Its prose already lives in that work, so it starts unselected
  source: SourceProvenance.optional(),
})
export type GatherText = z.infer<typeof GatherText>
export const GatherEpisode = z.object({
  spaceId: Id, name: z.string(), episode: Episode,
  // In creation order; [] for an episode without prose
  texts: z.array(GatherText),
  // The project could not be read, which says nothing about whether it has texts
  unavailable: z.literal(true).optional(),
})
export type GatherEpisode = z.infer<typeof GatherEpisode>
/** A text pinned at an immutable revision, with the title its chapter gets. */
export const GatherPin = z.object({ spaceId: Id, nodeId: Id, revision: Revision.min(1), title: ChapterTitle })
export type GatherPin = z.infer<typeof GatherPin>

export const writingWork = {
  // Only the author creates a work. file: a document read by the importer at upload (writing.importPreview);
  // manuscript: Turn into a work, from one revision of a text node in a project, which is never written.
  // series: one chapter per pinned episode text, in request order; the episodes are never written (D3).
  createWork: {
    params: z.object({
      requestId: RequestId,
      name: z.string().trim().min(1).max(200),
      source: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('empty') }),
        z.object({ kind: z.literal('file'), fileName: z.string().min(1).max(255), body: z.string().max(WRITING_LIMITS.characters) }),
        z.object({ kind: z.literal('manuscript'), spaceId: Id, nodeId: Id, revision: Revision.min(1) }),
        z.object({
          kind: z.literal('series'), seriesId: Id,
          chapters: z.array(GatherPin).min(1).max(WORK_IMPORT_LIMITS.maxChapters)
            .refine(pins => new Set(pins.map(pin => JSON.stringify([pin.spaceId, pin.nodeId]))).size === pins.length, 'Each episode text can be gathered once'),
        }),
      ]),
      split: WorkSplit.optional(),
    }).refine(p => p.source.kind !== 'series' || !p.split, { message: 'Gathered episodes are chapters already', path: ['split'] }),
    result: z.object({ workId: Id, chapterIds: z.array(Id) }),
  },
  // What a series offers to gather, episodes in order. Reads each project without opening it and writes nothing
  seriesPreview: {
    params: z.object({ seriesId: Id }),
    result: z.object({ seriesId: Id, name: z.string(), episodes: z.array(GatherEpisode) }),
  },
  chapterCreate: {
    params: z.object({ requestId: RequestId, title: ChapterTitle, beforeNodeId: Id.nullable() }),
    result: ChapterResult.extend({ slotId: Id }),
  },
  // Make chapter: a working document becomes a chapter; from this commit Agents can only propose changes to it
  chapterPromote: {
    params: z.object({ requestId: RequestId, nodeId: Id, beforeNodeId: Id.nullable() }),
    result: ChapterResult,
  },
  chapterUpdate: {
    params: z.object({ requestId: RequestId, nodeId: Id, expectedRevision: Revision, title: ChapterTitle.optional(), status: ChapterStatus.optional(), targetWords: z.int().positive().max(100_000_000).nullable().optional() }),
    result: ChapterResult,
  },
  // Relative placement: a stale view still gives a sensible order, so no expected revision is needed
  chapterMove: {
    params: z.object({ requestId: RequestId, nodeId: Id, beforeNodeId: Id.nullable() }),
    result: ChapterResult,
  },
  chapterPublish: {
    params: z.object({ requestId: RequestId, nodeId: Id, expectedRevision: Revision, marker: z.object({ revision: Revision.min(1), title: z.string().max(CHAPTER_TITLE_MAX) }).nullable() }),
    result: ChapterResult,
  },
  chapterDelete: {
    params: z.object({ requestId: RequestId, nodeId: Id }),
    result: z.object({ nodeId: Id }),
  },
  outline: {
    params: z.object({ workId: Id.optional() }),
    result: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('work'), workId: Id, chapters: z.array(WorkOutlineChapter),
        // Working documents (drafts, notes), in creation order
        documents: z.array(z.object({ nodeId: Id, title: z.string().nullable(), revision: Revision, words: z.int().nonnegative() })) }),
      // In a project without workId: the works attached to it
      z.object({ kind: z.literal('attached'), works: z.array(z.object({ workId: Id, name: z.string() })) }),
      // In a project with an attached workId: its chapters, each with this project's source copies of it
      z.object({ kind: z.literal('attachedWork'), workId: Id, name: z.string(),
        chapters: z.array(WorkOutlineChapter.extend({ copies: z.array(PinnedCopy) })) }),
    ]),
  },
  // -- Slice 1B: pinned adaptation. A project adapts a work only while it is attached; copies are immutable ----------
  attach: {
    params: z.object({ projectSpaceId: Id, workId: Id }),
    result: z.object({}),
  },
  // Existing copies stay; pins, outline and source status stop reading the work
  detach: {
    params: z.object({ projectSpaceId: Id, workId: Id }),
    result: z.object({}),
  },
  // revision omitted (Agents): the chapter's revision at the commit, stated in the result. placeNear: a node to place
  // the copy beside, as Refresh does. spaceId: the UI's target project when it calls from a work page
  pinChapter: {
    params: z.object({ requestId: RequestId, spaceId: Id.optional(), workId: Id, chapterId: Id, revision: Revision.min(1).optional(), placeNear: Id.optional() }),
    result: z.object({ nodeId: Id, slotId: Id, sourceRevision: Revision }),
  },
  sourceStatus: {
    params: z.object({ spaceId: Id.optional() }),
    result: z.object({ copies: z.array(SourceCopyStatus) }),
  },
  // revision omitted: the chapter's latest revision
  compare: {
    params: z.object({ nodeId: Id, revision: Revision.min(1).optional() }),
    result: z.object({
      pinned: z.object({ revision: Revision, body: z.string() }),
      newer: z.object({ revision: Revision, body: z.string() }),
      shots: z.array(z.object({ scriptNodeId: Id, shotId: Id, quote: z.string(), status: QuoteStatus })),
    }),
  },
  // Moves shots' source from one copy to a newer copy of the same chapter. Only the source changes; prompts stay
  rebind: {
    params: z.object({
      requestId: RequestId, fromNodeId: Id, toNodeId: Id,
      shots: z.array(z.object({ scriptNodeId: Id, shotId: Id })).min(1).max(1000),
      expectedRevisions: z.record(Id, Revision),
    }),
    result: z.object({ rebound: z.int().nonnegative(), scriptRevisions: z.record(Id, Revision) }),
  },
  // From the work side: where a chapter is adapted, read from the pin index without opening every project
  adaptations: {
    params: z.object({ chapterId: Id }),
    result: z.object({ copies: z.array(ChapterAdaptation) }),
  },
  // Break into shots in…: what the dialog offers in a target project. Reads the project, never writes it
  adaptTargets: {
    params: z.object({ projectSpaceId: Id, workId: Id }),
    result: z.object({
      attached: z.boolean(),
      sessions: z.array(z.object({ sessionId: Id, title: z.string() })),
      scripts: z.array(z.object({ nodeId: Id, title: z.string().nullable() })),
    }),
  },
  // -- Phase 2: chapterRead (read-only across works and attached projects) and dailyProgress (derived from revisions) --
  chapterRead: {
    params: z.object({ spaceId: Id.optional(), workId: Id.optional(), chapterId: Id, revision: Revision.min(1).optional() }),
    result: z.object({
      workId: Id,
      chapterId: Id,
      slotId: Id,
      title: z.string().nullable(),
      position: z.int().nonnegative(),
      status: ChapterStatus,
      revision: Revision,
      currentRevision: Revision,
      words: z.int().nonnegative(),
      units: z.int().nonnegative(),
      body: z.string(),
    }),
  },
  // UI-only derived daily net words written since local day start (epoch ms); zero new tables or writes
  dailyProgress: {
    params: z.object({ since: z.int().nonnegative() }),
    result: z.object({ netWords: z.int(), chaptersTouched: z.int().nonnegative() }),
  },
} as const

// -- Slice 1C: exports, print view and work backups ---------------------------------------------------------------

/** Which chapters to export, always in chapter order: all, an inclusive range of the order, or a set of chapters. */
export const ChapterSelection = z.union([
  z.literal('all'),
  z.object({ from: Id, to: Id }),
  z.object({ ids: z.array(Id).min(1).max(WORK_IMPORT_LIMITS.maxChapters) }),
])
export type ChapterSelection = z.infer<typeof ChapterSelection>
export const ExportPageSize = z.enum(['A4', 'Letter', 'A5'])
export type ExportPageSize = z.infer<typeof ExportPageSize>
/** Layout is the author's choice; the defaults are neutral (no indent, blank line between paragraphs). */
export const ExportOptions = z.object({
  headingLevel: z.int().min(1).max(3).default(1),
  includeTitles: z.boolean().default(true),
  paragraphs: z.object({
    separator: z.enum(['blank', 'single']).default('blank'),
    indent: z.enum(['none', 'two-ideographic-spaces']).default('none'),
  }).optional(),
  fonts: z.object({ body: z.string().max(200).optional(), heading: z.string().max(200).optional() }).optional(),
  page: z.object({
    size: ExportPageSize.default('A4'),
    chapterStartsPage: z.boolean().default(true),
    pageNumbers: z.boolean().default(true),
  }).optional(),
})
export type ExportOptions = z.infer<typeof ExportOptions>
export const ExportFormat = z.enum(['md', 'docx', 'pdf', 'text'])
export type ExportFormat = z.infer<typeof ExportFormat>
export const BACKUP_LIMITS = { rollingKeep: 10, maxBytes: 2 * 1024 ** 3 } as const
export const WorkBackupManifest = z.object({
  format: z.literal('vis-work-backup'),
  version: z.literal(1),
  workId: Id,
  name: z.string().min(1).max(200),
  spaceMigration: z.int().nonnegative(),
  createdAt: z.int(),
  chapters: z.int().nonnegative(),
  sha256: z.strictObject({ 'space.db': z.string().regex(/^[0-9a-f]{64}$/) }),
})
export type WorkBackupManifest = z.infer<typeof WorkBackupManifest>
export const writingExport = {
  // md, docx and pdf stage a one-time download (fetched from /writing-exports/<spaceId>/<exportId>); text returns the text
  export: {
    params: z.object({ chapters: ChapterSelection, format: ExportFormat, options: ExportOptions.default({ headingLevel: 1, includeTitles: true }) }),
    result: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('file'), exportId: z.string(), fileName: z.string(), mime: z.string(), bytes: z.int().nonnegative(), expiresAt: z.int() }),
      z.object({ kind: z.literal('text'), text: z.string() }),
    ]),
  },
  // The browser print view when no Chrome is found for PDF: self-contained HTML, no scripts, opened in a new tab
  printView: {
    params: z.object({ chapters: ChapterSelection, options: ExportOptions.default({ headingLevel: 1, includeTitles: true }) }),
    result: z.object({ exportId: z.string(), expiresAt: z.int() }),
  },
  // For the web host's download route only. consume: a GET counts against the download limit, a HEAD does not
  exportDownload: {
    params: z.strictObject({ exportId: z.string().regex(/^[0-9a-f]{32}$/), consume: z.boolean().default(true) }),
    result: z.object({ path: z.string(), fileName: z.string(), mime: z.string(), disposition: z.enum(['attachment', 'inline']) }),
  },
  // targetDir: a directory the author chose; the backup file is created inside it, never overwriting a file
  backupExport: {
    params: z.object({ requestId: RequestId, targetDir: z.string().min(1).max(4096) }),
    result: z.object({ path: z.string(), manifest: WorkBackupManifest }),
  },
  // The automatic local snapshots of this work, newest first
  backupList: {
    params: z.object({}),
    result: z.object({ backups: z.array(z.object({ path: z.string(), createdAt: z.int(), bytes: z.int().nonnegative() })), keep: z.int().positive() }),
  },
  // Always restores as a new work; never overwrites a space. name overrides the backed-up name
  backupRestore: {
    params: z.object({ requestId: RequestId, path: z.string().min(1).max(4096), name: z.string().trim().min(1).max(200).optional() }),
    result: SpaceSummary,
  },
} as const

/** The work's latest text is newer than the copy; the other states say why it cannot be compared. */
export type SourceCopyState = z.infer<typeof SourceCopyStatus>['state']

/**
 * How a shot's quote reads in another body, with the same literal matcher and empty context as textEditAnchor:
 * no match is missing, one is unique, more (overlapping ones included) is ambiguous.
 */
export function quoteStatus(body: string, quote: string): QuoteStatus {
  if (!quote) return 'missing'
  let count = 0
  for (let from = body.indexOf(quote); from !== -1 && count < 2; from = body.indexOf(quote, from + 1)) count++
  return count === 0 ? 'missing' : count === 1 ? 'unique' : 'ambiguous'
}

/** Han characters count individually; other letters and numbers form words. Markdown punctuation is not a word. */
export function writingWordCount(body: string): number {
  const han = body.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = body.replace(/\p{Script=Han}/gu, ' ').match(/[\p{L}\p{N}]+(?:['’_-][\p{L}\p{N}]+)*/gu)?.length ?? 0
  return han + words
}

/** Offsets use UTF-16, as CodeMirror and the text slot do. Ignore heading-like lines inside fences. */
export function writingChapters(body: string): WritingChapter[] {
  const chapters: WritingChapter[] = []
  let from = 0
  let fence = ''
  let previous: { text: string; from: number } | null = null
  for (const line of body.split('\n')) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      previous = null
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && /^ {0,3}(?:`+|~+)\s*$/.test(line)) fence = ''
    } else if (!fence) {
      const heading = /^ {0,3}(#{1,6})[\t ]+(.+?)\s*$/.exec(line)
      const setext = /^ {0,3}(=+|-+)\s*$/.exec(line)
      if (heading) chapters.push({ title: heading[2]!.replace(/[\t ]+#+[\t ]*$/, ''), level: heading[1]!.length, from, to: body.length })
      else if (setext && previous) chapters.push({ title: previous.text.trim(), level: setext[1]![0] === '=' ? 1 : 2, from: previous.from, to: body.length })
      previous = !heading && !setext && line.trim() && !/^ {4}|^\t/.test(line) ? { text: line, from } : null
    }
    from += line.length + 1
  }
  const parents: WritingChapter[] = []
  for (const chapter of chapters) {
    while (parents.length && parents.at(-1)!.level >= chapter.level) parents.pop()!.to = chapter.from
    parents.push(chapter)
  }
  return chapters
}


export const TextEdit = z.object({
  find: z.string().min(1).max(WRITING_LIMITS.characters),
  before: z.string().max(WRITING_LIMITS.characters).optional(),
  after: z.string().max(WRITING_LIMITS.characters).optional(),
  replace: z.string().max(WRITING_LIMITS.characters),
})
export type TextEdit = z.infer<typeof TextEdit>
export const TextProposalEdit = TextEdit.extend({ editId: Id, status: z.enum(['pending', 'accepted', 'rejected', 'stale']) })
export type TextProposalEdit = z.infer<typeof TextProposalEdit>
export const TextProposal = z.object({
  proposalId: Id, slotId: Id, nodeId: Id, baseRevision: Revision, sessionId: Id,
  summary: z.string().max(2000), edits: z.array(TextProposalEdit).min(1).max(100),
  status: z.enum(['open', 'resolved']), createdAt: z.int(),
})
export type TextProposal = z.infer<typeof TextProposal>
export const TextEditRef = z.object({ proposalId: Id, editId: Id })
export type TextEditRef = z.infer<typeof TextEditRef>
const EditRefs = z.array(TextEditRef).min(1).max(1000).refine(refs => new Set(refs.map(ref => `${ref.proposalId}/${ref.editId}`)).size === refs.length, 'Edit references must be unique')
export const text = {
  requestDelete: {
    params: z.object({ requestId: RequestId, nodeId: Id, expectedRevision: Revision }),
    result: z.object({ approvalId: Id, status: z.enum(['pending', 'approved', 'denied', 'expired']) }),
  },
  propose: {
    params: z.object({ requestId: RequestId, slotId: Id, baseRevision: Revision, summary: z.string().trim().min(1).max(2000), edits: z.array(TextEdit).min(1).max(100) }),
    result: TextProposal,
  },
  proposalList: {
    params: z.object({ slotId: Id.optional(), status: z.enum(['open', 'resolved', 'all']).default('open') }),
    result: z.object({ proposals: z.array(TextProposal) }),
  },
  proposalResolve: {
    params: z.discriminatedUnion('action', [
      z.object({ requestId: RequestId, slotId: Id, action: z.literal('accept'), edits: EditRefs, expectedRevision: Revision, body: z.string().max(WRITING_LIMITS.characters) }),
      z.object({ requestId: RequestId, slotId: Id, action: z.literal('reject'), edits: EditRefs }),
    ]),
    result: z.object({ proposals: z.array(TextProposal), revision: Revision.optional() }),
  },
} as const

export const SeriesTextNode = z.object({ nodeId: Id, slotId: Id, title: z.string().nullable(), revision: Revision, words: z.int().nonnegative() })
export const seriesText = {
  list: {
    params: z.object({}),
    result: z.object({ episodes: z.array(z.object({ spaceId: Id, name: z.string(), episode: z.int().positive(), nodes: z.array(SeriesTextNode) })) }),
  },
  read: {
    params: z.object({ spaceId: Id, nodeId: Id }),
    result: SeriesTextNode.extend({ body: z.string(), format: z.enum(['plain', 'markdown']) }),
  },
} as const

/** Match quoted text with optional adjacent context, counting overlapping occurrences too. */
export function textEditAnchor(body: string, edit: Pick<TextEdit, 'find' | 'before' | 'after'> & { replace?: string }): { from: number; to: number } | null {
  if (!edit.find) return null
  let match: { from: number; to: number } | null = null
  for (let from = body.indexOf(edit.find); from !== -1; from = body.indexOf(edit.find, from + 1)) {
    const to = from + edit.find.length
    if (edit.before !== undefined && !body.slice(0, from).endsWith(edit.before)) continue
    if (edit.after !== undefined && !body.slice(to).startsWith(edit.after)) continue
    if (match) return null
    match = { from, to }
  }
  return match
}

/** Fail closed for ambiguous or overlapping edits, applying a valid batch from the end. */
export function applyTextEdits(body: string, edits: readonly TextEdit[]): string | null {
  const ranges = edits.map(edit => ({ edit, range: textEditAnchor(body, edit) }))
  if (ranges.some(item => !item.range)) return null
  ranges.sort((a, b) => a.range!.from - b.range!.from)
  if (ranges.some((item, index) => index > 0 && ranges[index - 1]!.range!.to > item.range!.from)) return null
  for (const { edit, range } of ranges.reverse()) body = body.slice(0, range!.from) + edit.replace + body.slice(range!.to)
  return body
}
