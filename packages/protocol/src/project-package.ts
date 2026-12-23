import { z } from 'zod'
import { AssetKind, Id, RequestId } from './common'
import { AssetLabelField } from './asset'
import { NodeGeneration, FrameView } from './canvas'
import { EntityKind, EntityMemberRole, EntityRef } from './entity'
import { AnchorFrozen, MEMORY_LIMITS, MemoryAnchorRole, MemoryLinkRelation, MemoryAnchorStale, MemoryAnchorTarget, MemoryEntrySnapshot, MemoryKind, MemoryOrigin, MemoryQuote, MemoryStaleReason, MemoryStatus, RejectedOption } from './memory'
import { PrevizDoc } from './previz'
import { SceneDoc } from './scene'
import { SHOT_LIMITS } from './media-shots'
import { SourceFilename, StoredTimecode } from './media-relink'
import { COMMENT_BODY_MAX } from './collaboration'
import { ScriptDoc, ShotLink } from './script'
import { ExportOf, TIMELINE_LIMITS, TimelineDoc } from './timeline'
import { TIMELINE_SNAPSHOT_LIMITS, TimelineSnapshotActor } from './timeline-snapshots'
import { PROJECT_NAME_MAX, SpaceSummary } from './runtime'

// RFC 0054: portable project packages. A package is a directory holding manifest.json, project.db and
// hash-addressed blob files; it moves canvas content and assets, never local agent or job state.

export const PROJECT_PACKAGE_FORMAT_VERSION = 1
/** Directory suffix of an exported package; import accepts any directory with a valid manifest. */
export const PROJECT_PACKAGE_SUFFIX = '.visproject'

const MAX_TEXT_UNITS = 64 * 1024 ** 2
export const PROJECT_PACKAGE_LIMITS = Object.freeze({
  maxDatabaseBytes: 2 * 1024 ** 3,
  // SQLite measures UTF-8 bytes. Each portable UTF-16 code unit needs at most three, plus room for row metadata.
  maxRowBytes: 3 * MAX_TEXT_UNITS + 4 * 1024 ** 2,
  // Allows one descriptor for every hash in an 8 MiB manifest, with room for alternate kind/MIME combinations.
  maxBlobMetadataTuples: 100_000,
  maxNodes: 100_000,
  maxManifestBytes: 8 * 1024 ** 2,
  maxBlobs: 200_000,
  // project.db plus every blob; checked against the manifest and again while files are copied.
  maxTotalBytes: 64 * 1024 ** 3,
  // Deepest nesting a JSON column may have; product documents stay far below it.
  maxJsonDepth: 32,
  maxGenerationBytes: 64 * 1024,
  // Packages are introduced at this storage level; older packages cannot exist.
  minStorageMigration: 36,
})

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/)
const Count = z.int().nonnegative()

export const ProjectPackageManifest = z.strictObject({
  formatVersion: z.int().positive(),
  productVersion: z.string().min(1).max(64),
  // idx of the latest storage migration applied to project.db
  storageMigration: z.int().nonnegative(),
  projectName: z.string().trim().min(1).max(PROJECT_NAME_MAX),
  exportedAt: z.int().nonnegative(),
  counts: z.strictObject({ nodes: Count, assets: Count, versions: Count }),
  blobs: z.array(z.strictObject({ sha256: Sha256, size: Count })).max(PROJECT_PACKAGE_LIMITS.maxBlobs),
  // project.db plus every blob, in bytes
  totalSize: Count,
  options: z.strictObject({ includeHistory: z.boolean() }),
})
export type ProjectPackageManifest = z.infer<typeof ProjectPackageManifest>

// Secret patterns shared by the export scanner and memory writes (RFC 0057 memory.secret_like). The global flag is for
// matchAll; never call .test on these.
export const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,})/g
export const RANDOM_TOKEN_PATTERN = /[A-Za-z0-9+/_=-]{32,}/g

function entropy(value: string): number {
  const counts = new Map<string, number>()
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1)
  let bits = 0
  for (const count of counts.values()) {
    const p = count / value.length
    bits -= p * Math.log2(p)
  }
  return bits
}

/** Long random-looking tokens: mixed letters and digits with high entropy. Hex digests (one case) stay quiet. */
export function looksRandomToken(token: string): boolean {
  return /[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token) && entropy(token) >= 4
}

/** Whether text holds something the export scanner would flag as a secret. Never returns the match. */
export function containsSecretLike(text: string): boolean {
  for (const _ of text.matchAll(SECRET_PATTERN)) return true
  for (const match of text.matchAll(RANDOM_TOKEN_PATTERN)) if (looksRandomToken(match[0])) return true
  return false
}

export const ExportWarningKind = z.enum(['path', 'email', 'secret_like'])
export type ExportWarningKind = z.infer<typeof ExportWarningKind>

/** A non-blocking pre-export notice. excerpt is already redacted; the full suspected value never leaves studiod. */
export const ExportWarning = z.object({
  kind: ExportWarningKind,
  // Where the text was found: a canvas node, a project setting, an asset label or a project memory entry
  source: z.enum(['node', 'entity', 'asset', 'memory']),
  id: Id,
  label: z.string(),
  // true when the match is only in an older version, which moves only with history
  history: z.boolean(),
  excerpt: z.string().max(80),
})
export type ExportWarning = z.infer<typeof ExportWarning>

export const ExportFont = z.object({ assetId: Id, family: z.string(), label: z.string(), usedByTimelines: z.boolean() })
export type ExportFont = z.infer<typeof ExportFont>

export const ExportPreview = z.object({
  projectName: z.string(),
  moves: z.object({
    nodes: Count, frames: Count, slots: Count, currentVersions: Count, olderVersions: Count,
    assets: Count, assetVersions: Count, entities: Count, fonts: Count,
    // RFC 0024 named snapshots (#45): they move only with history, like olderVersions; absent from older backends
    timelineSnapshots: Count.optional(),
  }),
  stays: z.object({
    sessions: Count, workItems: Count, workMessages: Count, generationJobs: Count, mediaTasks: Count,
    scriptBatches: Count, proposals: Count, libraryRuns: Count, events: Count, undoEntries: Count,
  }),
  // Bytes of every blob that moves; project.db adds a small amount on top
  blobBytes: Count,
  fonts: z.array(ExportFont),
  warnings: z.array(ExportWarning),
  // More matches existed than are listed
  warningsTruncated: z.boolean(),
  series: z.boolean(),
})
export type ExportPreview = z.infer<typeof ExportPreview>

export const projectPackage = {
  exportPreview: {
    params: z.object({ spaceId: Id }),
    result: ExportPreview,
  },
  exportPackage: {
    // targetDir: absolute path of an existing directory; the package is written as a new folder inside it
    params: z.object({ spaceId: Id, targetDir: z.string().min(1), includeHistory: z.boolean().default(true) }),
    result: z.object({ path: z.string(), manifest: ProjectPackageManifest }),
  },
  importPackage: {
    // path: absolute path of the package directory; name overrides the packaged project name
    params: z.object({ requestId: RequestId, path: z.string().min(1), name: z.string().trim().min(1).max(PROJECT_NAME_MAX).optional() }),
    result: SpaceSummary,
  },
} as const

/** Stable reasons an import is refused with; the project list is left unchanged. */
export const PROJECT_PACKAGE_REASONS = ['space.package_invalid', 'space.package_too_new', 'space.package_too_large'] as const

// -- Rows of project.db ------------------------------------------------
// Import validates every row of a package against these before rebuilding it; RFC 0054 "Untrusted import".

/** Portable content; every other space.db table stays local and must be empty in a package. */
export const PACKAGE_CONTENT_TABLES = ['operations', 'blobs', 'assets', 'asset_versions', 'asset_tags', 'media_shot_labels', 'nodes', 'node_inputs', 'slots', 'slot_revisions', 'timeline_snapshots', 'timeline_comments', 'entities', 'entity_assets', 'memory_entries', 'memory_revisions', 'memory_anchors', 'memory_links'] as const
export type PackageContentTable = (typeof PACKAGE_CONTENT_TABLES)[number]

const int = z.number().int().refine(Number.isSafeInteger)
const nat = int.min(0)
const real = z.number().finite()
const text = (max = 1024) => z.string().max(max)
const nullable = <T extends z.ZodType>(schema: T) => schema.nullable()
const bool = z.union([z.literal(0), z.literal(1)])
/** Columns that only make sense locally: whatever a package holds there, the rebuilt project stores null. */
const localNull = z.unknown().transform(() => null)
const mustBeNull = z.null()
const Mime = z.string().max(255).regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i)

/** Nesting depth of JSON text, counted without parsing so hostile input never reaches a recursive walk. */
export function jsonDepth(value: string): number {
  let depth = 0
  let max = 0
  let inString = false
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (inString) {
      if (char === '\\') i++
      else if (char === '"') inString = false
    } else if (char === '"') inString = true
    else if (char === '{' || char === '[') { depth++; if (depth > max) max = depth }
    else if (char === '}' || char === ']') depth--
  }
  return max
}

/** A JSON column: parse the text, validate it, and store the validated document. */
function json(schema: z.ZodType, maxBytes = 64 * 1024 ** 2) {
  return z.string().max(maxBytes).transform((value, ctx) => {
    // UTF-8 needs at most three bytes per UTF-16 unit, so only long text needs encoding to measure.
    if (value.length * 3 > maxBytes && new TextEncoder().encode(value).length > maxBytes) { ctx.addIssue({ code: 'custom', message: 'JSON too large' }); return z.NEVER }
    if (jsonDepth(value) > PROJECT_PACKAGE_LIMITS.maxJsonDepth) { ctx.addIssue({ code: 'custom', message: 'JSON nested too deeply' }); return z.NEVER }
    let parsed: unknown
    try { parsed = JSON.parse(value) } catch { ctx.addIssue({ code: 'custom', message: 'invalid JSON' }); return z.NEVER }
    const result = schema.safeParse(parsed)
    if (!result.success) { ctx.addIssue({ code: 'custom', message: 'invalid document' }); return z.NEVER }
    return JSON.stringify(result.data)
  })
}
const nullableJson = (schema: z.ZodType, maxBytes?: number) => z.union([z.null(), json(schema, maxBytes)])

export const PACKAGE_NODE_KIND = z.enum(['image', 'video', 'audio', 'text', 'script', 'timeline', 'previz', 'scene', 'frame'])
export const PACKAGE_CONTENT_TYPE = z.enum(['image', 'video', 'audio', 'text', 'script', 'timeline', 'previz', 'scene'])

/** Every column of every portable table; a column missing here is refused, so new migrations must classify theirs. */
export const PACKAGE_COLUMNS: Record<PackageContentTable, Record<string, z.ZodType>> = {
  operations: { id: Id, actor_kind: z.enum(['user', 'agent', 'system']), actor_session_id: localNull, actor_user_id: localNull, description: localNull, created_at: nat },
  blobs: { hash: Sha256, byte_size: nat, created_at: nat },
  assets: {
    id: Id, kind: AssetKind, origin: z.enum(['import', 'generation', 'derived']), display_name: nullable(text(200)), category: nullable(text(200)),
    archived_at: nullable(nat), revision: int.min(1), labeled_by: nullable(z.enum(['agent', 'user'])), user_fields: json(z.array(AssetLabelField)), created_at: nat,
  },
  asset_versions: {
    id: Id, asset_id: Id, version: int.min(1), blob_hash: Sha256, mime: Mime, width: nullable(nat), height: nullable(nat), duration_ms: nullable(nat),
    fps: nullable(real), has_alpha: nullable(bool), font_family: nullable(text(200)), source_job_id: localNull, created_at: nat,
    // RFC 0058 2.4: portable, so sources can be relinked in the imported project too
    source_filename: nullable(SourceFilename), start_timecode: nullable(StoredTimecode),
  },
  asset_tags: { asset_id: Id, tag: text(200).min(1), normalized: text(200).min(1) },
  // RFC 0058 2.2: shot descriptions keep who edited them, so an imported author label stays locked for Agents
  media_shot_labels: {
    id: Id, asset_version_id: Id, start_ms: nat, end_ms: int.min(1), text: text(SHOT_LIMITS.labelChars).min(1), edited_by: z.enum(['user', 'agent']),
    session_id: localNull, revision: int.min(1), created_at: nat, updated_at: nat,
  },
  nodes: {
    id: Id, kind: PACKAGE_NODE_KIND, x: real, y: real, w: real.positive(), h: real.positive(), z: real, layout_revision: int.min(1),
    generation: nullableJson(NodeGeneration, PROJECT_PACKAGE_LIMITS.maxGenerationBytes), shot: nullableJson(ShotLink), export_of: nullableJson(ExportOf), frame: nullableJson(FrameView),
    frame_id: nullable(Id), category: nullable(text(200)), title: nullable(text(200)), purpose: z.enum(['artifact', 'working']),
    format: z.enum(['plain', 'markdown', 'code']), created_at: nat, deleted_at: mustBeNull,
    // RFC 0059 1B: portable, read-only provenance of a source copy. It names a work but grants no access to one
    source_work_id: nullable(Id), source_chapter_id: nullable(Id), source_revision: nullable(int.min(1)),
  },
  node_inputs: { node_id: Id, ordinal: nat, input_node_id: Id },
  slots: { id: Id, node_id: Id, slot_key: text(64).min(1), content_type: PACKAGE_CONTENT_TYPE, current_revision: nat, accepted_binding_id: localNull, deleted_at: mustBeNull },
  slot_revisions: {
    slot_id: Id, revision: int.min(1), asset_version_id: nullable(Id), text_body: nullable(text(MAX_TEXT_UNITS)),
    script_doc: nullableJson(ScriptDoc.transform(doc => ({ ...doc, sessionId: null }))), timeline_doc: nullableJson(TimelineDoc),
    previz_doc: nullableJson(PrevizDoc), scene_doc: nullableJson(SceneDoc), operation_id: Id, actor_user_id: localNull, created_at: nat,
  },
  // RFC 0024 named snapshots (#45): they travel with history, and timeline_doc gets the same source checks as a revision
  timeline_snapshots: {
    id: Id, slot_id: Id, name: text(TIMELINE_SNAPSHOT_LIMITS.nameMax).min(1), note: nullable(text(TIMELINE_SNAPSHOT_LIMITS.noteMax)), timeline_doc: json(TimelineDoc),
    source_revision: nat, actor_kind: TimelineSnapshotActor, created_at: nat, updated_at: nat,
  },
  // RFC 0058 2.6: the author's review notes move with or without history. The table holds no person or session
  timeline_comments: {
    id: Id, slot_id: Id, start_ms: nat.max(TIMELINE_LIMITS.maxDurationMs), end_ms: nullable(int.min(1).max(TIMELINE_LIMITS.maxDurationMs)), body: text(COMMENT_BODY_MAX).min(1),
    content_revision: nat, resolved_at: nullable(nat), revision: int.min(1), created_at: nat, updated_at: nat,
  },
  entities: {
    id: Id, kind: EntityKind, name: text(200).min(1), description: text(64 * 1024), refs: json(z.array(EntityRef)), pending_source_node_id: nullable(Id),
    revision: int.min(1), created_at: nat, updated_at: nat, deleted_at: mustBeNull,
    series_entity_id: localNull, series_revision: localNull, series_base_revision: localNull, series_member_asset_ids: z.unknown().transform(() => '[]'),
  },
  entity_assets: { entity_id: Id, asset_id: Id, role: EntityMemberRole, added_by_proposal_id: localNull },
  // RFC 0057: health columns are recomputed after the rebuild, so their package values are only shape-checked.
  memory_entries: {
    id: Id, kind: MemoryKind, title: text(MEMORY_LIMITS.title).min(1), statement: text(MEMORY_LIMITS.statement).min(1), rationale: text(MEMORY_LIMITS.rationale),
    author_quote: nullable(text(MEMORY_LIMITS.quote)), author_quote_source: localNull,
    rejected_options: json(z.array(RejectedOption).max(MEMORY_LIMITS.rejectedOptions)), scope_tags: json(z.array(text(MEMORY_LIMITS.scopeTag).min(1)).max(MEMORY_LIMITS.scopeTags)),
    status: MemoryStatus, stale_reason: nullable(MemoryStaleReason), locked: bool, superseded_by: nullable(Id), origin: MemoryOrigin, proposed_by: nullable(text(64)),
    revision: int.min(1), created_at: nat, updated_at: nat,
    // Phase 3: a series pin is local; packaged entries arrive standalone, as linked settings do
    series_memory_id: localNull, series_revision: localNull, series_base_revision: localNull,
  },
  memory_revisions: { entry_id: Id, revision: int.min(1), snapshot: json(MemoryEntrySnapshot), operation_id: Id, actor_user_id: localNull, created_at: nat },
  memory_anchors: {
    entry_id: Id, ordinal: nat, role: MemoryAnchorRole, option_index: nullable(int.min(0).max(MEMORY_LIMITS.rejectedOptions - 1)), target_kind: MemoryAnchorTarget, target_id: Id,
    pinned_revision: nullable(int.min(1)), quote: nullableJson(MemoryQuote), frozen: json(AnchorFrozen), stale_reason: nullable(MemoryAnchorStale),
  },
  // RFC 0057 Phase 2: typed relations between entries move as they are
  memory_links: { from_id: Id, to_id: Id, relation: MemoryLinkRelation, created_at: nat },
}

