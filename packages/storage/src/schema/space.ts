// space.db schema; see docs/rfc/0002-sqlite-storage.md. Run `pnpm --filter @vis/storage db:generate` after schema changes.
import { sql } from 'drizzle-orm'
import type { ShotAnalysis, Transcript } from '@vis/protocol'
import type { HandOverEndReason, HandOverLimits, HandOverRefusal, AnchorFrozen, MemoryAutoOrganize, MemoryEntrySnapshot, MemoryLinkRow, MemoryProposalPayload, MemoryRunBudget, MemoryRunScope, MemoryQuote, MemoryQuoteSource, MemoryTelemetryDetail, RejectedOption, OrganizeColumns, OrganizeGroupSpec, OrganizeMode, SceneChange,TextProposalEdit, PrevizDoc, SceneDoc, AssetLabelField, BatchView, EntityKind, EntityMemberRole, EntityProposalInput, EntityRef, FrameView, GenerationOperation, GenerationReferences, MediaTaskOperation, MediaTaskView, NodeGeneration, ScriptDoc, ShotLink, ExportOf, TimelineDoc, WorkActor, WorkMessageFrom, WorkRefs } from '@vis/protocol'
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

// -- Sessions and runs ----------------------------------------------

export const workItems = sqliteTable('work_items', {
  id: text('id').primaryKey(),
  parentId: text('parent_id').references((): AnySQLiteColumn => workItems.id),
  title: text('title').notNull(),
  brief: text('brief').notNull().default(''),
  status: text('status', { enum: ['todo', 'in_progress', 'in_review', 'done'] }).notNull().default('todo'),
  pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
  reviewBy: text('review_by', { enum: ['user', 'parent'] }).notNull().default('user'),
  workDir: text('work_dir').notNull(),
  createdBy: text('created_by', { mode: 'json' }).$type<WorkActor>().notNull(),
  revision: integer('revision').notNull().default(1),
  activationSeq: integer('activation_seq'),
  unreportedBaselineSeq: integer('unreported_baseline_seq'),
  waitingSlotSince: integer('waiting_slot_since'),
  pendingFeedback: integer('pending_feedback', { mode: 'boolean' }).notNull().default(false),
  reviewReportId: text('review_report_id').references((): AnySQLiteColumn => workMessages.id, { onDelete: 'set null' }),
  agentKind: text('agent_kind'),
  statusChangedAt: integer('status_changed_at').notNull(),
  createdAt: integer('created_at').notNull(),
  archivedAt: integer('archived_at'),
}, t => [index('work_items_parent').on(t.parentId), index('work_items_waiting_slot').on(t.waitingSlotSince)])

export const sessions = sqliteTable('sessions', {
  id: text('id').primaryKey(),
  agentKind: text('agent_kind').notNull(),
  title: text('title').notNull(),
  // shortcut: Nullable for legacy callers; make required once migration is complete. The session service always fills it in.
  workItemId: text('work_item_id').references(() => workItems.id),
  workDir: text('work_dir').notNull().default(''),
  titleSource: text('title_source', { enum: ['default', 'user', 'agent'] }).notNull().default('default'),
  agentResumeId: text('agent_resume_id'),
  providerLeafUuid: text('provider_leaf_uuid'),
  queuePaused: integer('queue_paused', { mode: 'boolean' }).notNull().default(false),
  // 0014: session-level model and reasoning effort; null uses Agent defaults.
  agentModel: text('agent_model'),
  reasoningEffort: text('reasoning_effort'),
  // Speed tier (e.g. Codex fast); null uses Agent defaults, 'default' forces standard speed.
  serviceTier: text('service_tier'),
  // 0015: session approval mode
  approvalMode: text('approval_mode', { enum: ['ask', 'auto'] }).notNull().default('ask'),
  // 0062: the hand-over the session belongs to. It is recorded once, when the hand-over begins or the session is dispatched
  // inside it. It stays after the end, and keeps paid generation refused, until a turn starts with the author's own message.
  handOverId: text('hand_over_id').references((): AnySQLiteColumn => handOvers.id),
  // 0062: its hand-over ended, or the author took it out of one. No turn starts here, whatever waits, until the author
  // acts on this session. The queue pause is no substitute: failures, freed slots and recovery clear that by themselves.
  held: integer('held', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  archivedAt: integer('archived_at'),
})

// 0062: one row per task the author handed over. The count is never stored: it is read from the jobs that carry the ID.
export const handOvers = sqliteTable('hand_overs', {
  id: text('id').primaryKey(),
  leadSessionId: text('lead_session_id').notNull().references((): AnySQLiteColumn => sessions.id),
  // Every session that ever took part, the lead first, for the report; sessions.handOverId says who belongs now
  sessionIds: text('session_ids', { mode: 'json' }).$type<string[]>().notNull(),
  // prepared: the author chose it but has not sent the task, so nothing runs under it yet
  status: text('status', { enum: ['prepared', 'active', 'ended'] }).notNull(),
  endReason: text('end_reason').$type<HandOverEndReason>(),
  limits: text('limits', { mode: 'json' }).$type<HandOverLimits>().notNull(),
  refusals: text('refusals', { mode: 'json' }).$type<HandOverRefusal[]>().notNull().default([]),
  retries: integer('retries').notNull().default(0),
  // Children the author took out of it, and how far their work belongs to it
  departed: text('departed', { mode: 'json' }).$type<Record<string, { seq: number; at: number }>>().notNull().default({}),
  // Work of its members that still waited for a slot when it ended, for the report
  unstarted: text('unstarted', { mode: 'json' }).$type<string[]>().notNull().default([]),
  // Requests from before it that were still open or unknown when it began, so they are not bought again
  knownJobs: text('known_jobs', { mode: 'json' }).$type<string[]>().notNull().default([]),
  // Event cursors around the hand-over, for the list of changes
  startSeq: integer('start_seq').notNull(),
  endSeq: integer('end_seq'),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
}, t => [
  uniqueIndex('hand_overs_one_open').on(t.leadSessionId).where(sql`${t.status} <> 'ended'`),
])

export const workMessages = sqliteTable('work_messages', {
  id: text('id').primaryKey(),
  workItemId: text('work_item_id').notNull().references(() => workItems.id),
  kind: text('kind', { enum: ['brief', 'done', 'question', 'blocked', 'escalation', 'reply', 'review_feedback', 'recall', 'deleted', 'failure'] }).notNull(),
  from: text('from', { mode: 'json' }).$type<WorkMessageFrom>().notNull(),
  to: text('to', { enum: ['parent', 'child', 'user'] }).notNull(),
  body: text('body').notNull(),
  refs: text('refs', { mode: 'json' }).$type<WorkRefs>().notNull().default({}),
  // 0057: the author wrote this body through a UI send; generated notices with from.kind = 'user' stay false
  authorInput: integer('author_input', { mode: 'boolean' }).notNull().default(false),
  replyTo: text('reply_to').references((): AnySQLiteColumn => workMessages.id),
  deliveryId: text('delivery_id'),
  resolvedBy: text('resolved_by').references((): AnySQLiteColumn => workMessages.id),
  redelivered: integer('redelivered', { mode: 'boolean' }).notNull().default(false),
  targetSessionId: text('target_session_id').references(() => sessions.id),
  createdAt: integer('created_at').notNull(),
  deliveredAt: integer('delivered_at'),
  ackedAt: integer('acked_at'),
  readAt: integer('read_at'),
}, t => [
  index('work_messages_item_created').on(t.workItemId, t.createdAt),
  index('work_messages_session_delivery').on(t.targetSessionId, t.deliveryId),
])

export const agentInstances = sqliteTable(
  'agent_instances',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull().references(() => sessions.id),
    status: text('status', { enum: ['starting', 'ready', 'exited'] }).notNull(),
    pid: integer('pid'),
    tokenHash: text('token_hash').notNull().unique(),
    startedAt: integer('started_at').notNull(),
    exitedAt: integer('exited_at'),
    exitReason: text('exit_reason'),
  },
  t => [
    // At most one active instance per session at a time.
    uniqueIndex('agent_instances_one_active')
      .on(t.sessionId)
      .where(sql`${t.status} IN ('starting', 'ready')`),
  ],
)

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull().references(() => sessions.id),
    text: text('text').notNull(),
    workDeliveryId: text('work_delivery_id'),
    skills: text('skills', { mode: 'json' }).$type<string[]>().notNull().default([]),
    // 0062: written by the app to carry this hand-over on, and void once that ends
    handOverId: text('hand_over_id').references((): AnySQLiteColumn => handOvers.id),
    // 0057: typed by the author in the UI; work deliveries and product task messages stay false
    authorInput: integer('author_input', { mode: 'boolean' }).notNull().default(false),
    // 0062: the author sent it, by typing or with a button of the page: a task, also where the app wrote the words
    authorSent: integer('author_sent', { mode: 'boolean' }).notNull().default(false),
    // 0005: a slash command such as /compact, run by the adapter and never sent to the Agent as text
    command: text('command', { enum: ['compact'] }),
    deliveryState: text('delivery_state', {
      enum: ['draft', 'submitted', 'delivered', 'unknown', 'rejected', 'withdrawn'],
    }).notNull(),
    queueOrder: real('queue_order'),
    createdAt: integer('created_at').notNull(),
    submittedAt: integer('submitted_at'),
  },
  t => [index('messages_session_state').on(t.sessionId, t.deliveryState)],
)

export const messageRefs = sqliteTable(
  'message_refs',
  {
    messageId: text('message_id').notNull().references(() => messages.id),
    ordinal: integer('ordinal').notNull(),
    // Exactly one of node references and asset references (0015).
    nodeId: text('node_id'),
    assetVersionId: text('asset_version_id'),
    slotId: text('slot_id'),
    versionPolicy: text('version_policy', { enum: ['latest-at-execution', 'pinned'] }),
    pinnedRevision: integer('pinned_revision'),
  },
  t => [primaryKey({ columns: [t.messageId, t.ordinal] })],
)

export const turns = sqliteTable('turns', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  messageId: text('message_id').notNull().unique().references(() => messages.id),
  instanceId: text('instance_id').references(() => agentInstances.id),
  inputSnapshotId: text('input_snapshot_id').references((): AnySQLiteColumn => inputSnapshots.id),
  status: text('status', { enum: ['running', 'waiting_user', 'completed', 'failed', 'interrupted'] }).notNull(),
  startedAt: integer('started_at'),
  endedAt: integer('ended_at'),
})

export const transcriptEntries = sqliteTable(
  'transcript_entries',
  {
    sessionId: text('session_id').notNull().references(() => sessions.id),
    itemId: text('item_id').notNull(),
    // Initial creation sequence determines display order; content updates do not change position.
    createdSeq: integer('created_seq').notNull(),
    // Accept only higher revisions; discard late older revisions.
    revision: integer('revision').notNull(),
    turnId: text('turn_id').references(() => turns.id),
    kind: text('kind', { enum: ['user', 'assistant_text', 'reasoning', 'plan', 'tool_call', 'tool_result', 'notice', 'approval'] }).notNull(),
    payload: text('payload', { mode: 'json' }).notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  t => [primaryKey({ columns: [t.sessionId, t.itemId] }), unique().on(t.sessionId, t.createdSeq)],
)

// -- Canvas ---------------------------------------------------------

export const nodes = sqliteTable('nodes', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['image', 'video', 'audio', 'text', 'script', 'timeline', 'previz', 'scene', 'frame'] }).notNull(),
  x: real('x').notNull(),
  y: real('y').notNull(),
  w: real('w').notNull(),
  h: real('h').notNull(),
  z: real('z').notNull(),
  layoutRevision: integer('layout_revision').notNull().default(1),
  generation: text('generation', { mode: 'json' }).$type<NodeGeneration>(),
  shot: text('shot', { mode: 'json' }).$type<ShotLink>(),
  // 0024: set on nodes produced by timeline.export
  exportOf: text('export_of', { mode: 'json' }).$type<ExportOf>(),
  frame: text('frame', { mode: 'json' }).$type<FrameView>(),
  frameId: text('frame_id').references((): AnySQLiteColumn => nodes.id, { onDelete: 'set null' }),
  // 0016: free-text category, artifact or work document, text display format.
  category: text('category'),
  title: text('title'),
  purpose: text('purpose', { enum: ['artifact', 'working'] }).notNull().default('artifact'),
  format: text('format', { enum: ['plain', 'markdown', 'code'] }).notNull().default('plain'),
  // RFC 0059 1B: a source copy of a work's chapter. All three null, or all three set on a text node; only the pin
  // service writes them, and the copy's text never changes after it is pinned
  sourceWorkId: text('source_work_id'),
  sourceChapterId: text('source_chapter_id'),
  sourceRevision: integer('source_revision'),
  createdAt: integer('created_at').notNull(),
  deletedAt: integer('deleted_at'),
}, t => [index('nodes_source_chapter').on(t.sourceWorkId, t.sourceChapterId).where(sql`${t.sourceWorkId} IS NOT NULL`)])

/**
 * RFC 0059: a chapter of a work is a text node with a row here; working documents have none. Positions are dense
 * (0..n-1) and rewritten in the same transaction as any insert, move or delete. The row goes with the node's deletion,
 * and undo of a node deletion brings back the node as a working document.
 */
export const chapters = sqliteTable('chapters', {
  nodeId: text('node_id').primaryKey().references(() => nodes.id),
  position: integer('position').notNull(),
  status: text('status', { enum: ['draft', 'revising', 'final'] }).notNull().default('draft'),
  targetWords: integer('target_words'),
  // D1: the revision the author marked as published, with its title then; all null = never published
  publishedRevision: integer('published_revision'),
  publishedTitle: text('published_title'),
  publishedAt: integer('published_at'),
  revision: integer('revision').notNull().default(1),
  updatedAt: integer('updated_at').notNull(),
// Not unique: shifting positions in one UPDATE would trip a per-row unique check
}, t => [index('chapters_position').on(t.position)])

export const nodeInputs = sqliteTable(
  'node_inputs',
  {
    nodeId: text('node_id').notNull().references(() => nodes.id),
    ordinal: integer('ordinal').notNull(),
    inputNodeId: text('input_node_id').notNull().references(() => nodes.id),
  },
  t => [primaryKey({ columns: [t.nodeId, t.ordinal] })],
)

export const slots = sqliteTable(
  'slots',
  {
    id: text('id').primaryKey(),
    nodeId: text('node_id').notNull().references(() => nodes.id),
    slotKey: text('slot_key').notNull(),
    contentType: text('content_type', { enum: ['image', 'video', 'audio', 'text', 'script', 'timeline', 'previz', 'scene'] }).notNull(),
    // 0 means an empty slot.
    currentRevision: integer('current_revision').notNull().default(0),
    // Currently accepted generation request, i.e. generationRequestId in 0001.
    acceptedBindingId: text('accepted_binding_id'),
    deletedAt: integer('deleted_at'),
  },
  t => [unique().on(t.nodeId, t.slotKey)],
)

// One row per slot content revision; text and media share this table.
export const slotRevisions = sqliteTable(
  'slot_revisions',
  {
    slotId: text('slot_id').notNull().references(() => slots.id),
    revision: integer('revision').notNull(),
    assetVersionId: text('asset_version_id').references((): AnySQLiteColumn => assetVersions.id),
    textBody: text('text_body'),
    scriptDoc: text('script_doc', { mode: 'json' }).$type<ScriptDoc>(),
    // 0024: the document of a timeline slot
    timelineDoc: text('timeline_doc', { mode: 'json' }).$type<TimelineDoc>(),
    previzDoc: text('previz_doc', { mode: 'json' }).$type<PrevizDoc>(),
    sceneDoc: text('scene_doc', { mode: 'json' }).$type<SceneDoc>(),
    operationId: text('operation_id').notNull().references((): AnySQLiteColumn => operations.id),
    // Collaboration contract: the host user who wrote this revision; null for agents, the system and local single-author projects.
    actorUserId: text('actor_user_id'),
    createdAt: integer('created_at').notNull(),
  },
  t => [
    primaryKey({ columns: [t.slotId, t.revision] }),
    // Both null means "clear".
    check('slot_revisions_single_content', sql`${t.assetVersionId} IS NULL OR ${t.textBody} IS NULL`),
    // RFC 0058 1.3: Agent timeline edits and their revert are looked up by operation
    index('slot_revisions_operation').on(t.operationId),
  ],
)

// 0024 named snapshots (#45): named copies of a timeline document, kept apart from slot_revisions so naming, renaming
// or deleting one never touches revision history or undo. Restoring writes a normal timeline.set revision.
// Slots are soft-deleted, so the cascade only fires when a slot row really goes (package stripping deletes those itself).
export const timelineSnapshots = sqliteTable(
  'timeline_snapshots',
  {
    id: text('id').primaryKey(),
    slotId: text('slot_id').notNull().references(() => slots.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    note: text('note'),
    timelineDoc: text('timeline_doc', { mode: 'json' }).$type<TimelineDoc>().notNull(),
    // Current revision of the slot when the snapshot was taken; the document may be an unsaved draft on top of it
    sourceRevision: integer('source_revision').notNull(),
    actorKind: text('actor_kind', { enum: ['user', 'agent'] }).notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  t => [index('timeline_snapshots_slot_created').on(t.slotId, t.createdAt)],
)

// RFC 0058 2.6: the author's timed review notes, portable content like snapshots. No person or session is stored: a
// local project has one author, and Agents cannot write here. end_ms null is a moment.
export const timelineComments = sqliteTable('timeline_comments', {
  id: text('id').primaryKey(),
  slotId: text('slot_id').notNull().references(() => slots.id, { onDelete: 'cascade' }),
  startMs: integer('start_ms').notNull(),
  endMs: integer('end_ms'),
  body: text('body').notNull(),
  // Timeline revision the note was written on; it may have been pruned from a package without history
  contentRevision: integer('content_revision').notNull(),
  resolvedAt: integer('resolved_at'),
  revision: integer('revision').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [index('timeline_comments_slot_start').on(t.slotId, t.startMs, t.id)])

// -- Assets ---------------------------------------------------------

export const blobs = sqliteTable('blobs', {
  hash: text('hash').primaryKey(),
  byteSize: integer('byte_size').notNull(),
  createdAt: integer('created_at').notNull(),
})

export const assets = sqliteTable('assets', {
  id: text('id').primaryKey(),
  // font (0024d): referenced by timeline text, never placed on the canvas
  kind: text('kind', { enum: ['image', 'video', 'audio', 'font', 'model'] }).notNull(),
  // derived: processed from an existing asset, e.g. video frame extraction.
  origin: text('origin', { enum: ['import', 'generation', 'derived'] }).notNull(),
  displayName: text('display_name'),
  category: text('category'),
  archivedAt: integer('archived_at'),
  revision: integer('revision').notNull().default(1),
  labeledBy: text('labeled_by', { enum: ['agent', 'user'] }),
  userFields: text('user_fields', { mode: 'json' }).$type<AssetLabelField[]>().notNull().default([]),
  createdAt: integer('created_at').notNull(),
})

// -- Media library metadata and organize runs (0027 step a) ----------

export const assetTags = sqliteTable('asset_tags', {
  assetId: text('asset_id').notNull().references(() => assets.id),
  tag: text('tag').notNull(),
  normalized: text('normalized').notNull(),
}, t => [
  primaryKey({ columns: [t.assetId, t.tag] }),
  uniqueIndex('asset_tags_normalized').on(t.assetId, t.normalized),
  index('asset_tags_lookup').on(t.normalized),
])

export const libraryState = sqliteTable('library_state', {
  id: integer('id').primaryKey().default(1),
  sessionId: text('session_id').references(() => sessions.id),
}, t => [check('library_state_singleton', sql`${t.id} = 1`)])

export const libraryRuns = sqliteTable('library_runs', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['label', 'merge'] }).notNull(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  startedAt: integer('started_at').notNull(),
  revertedAt: integer('reverted_at'),
}, t => [index('library_runs_started').on(t.startedAt, t.id)])

export type LibraryLabelSnapshot = {
  displayName: string | null
  category: string | null
  tags: string[]
  labeledBy: 'agent' | 'user' | null
  userFields: AssetLabelField[]
}

export const libraryRunChanges = sqliteTable('library_run_changes', {
  runId: text('run_id').notNull().references(() => libraryRuns.id),
  assetId: text('asset_id').notNull().references(() => assets.id),
  before: text('before', { mode: 'json' }).$type<LibraryLabelSnapshot>().notNull(),
  after: text('after', { mode: 'json' }).$type<LibraryLabelSnapshot>().notNull(),
}, t => [primaryKey({ columns: [t.runId, t.assetId] })])

export const assetVersions = sqliteTable(
  'asset_versions',
  {
    id: text('id').primaryKey(),
    assetId: text('asset_id').notNull().references(() => assets.id),
    version: integer('version').notNull(),
    blobHash: text('blob_hash').notNull().references(() => blobs.hash),
    mime: text('mime').notNull(),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    fps: real('fps'),
    hasAlpha: integer('has_alpha', { mode: 'boolean' }),
    // 0024d: family name from a font asset's name table
    fontFamily: text('font_family'),
    // RFC 0058 2.4: what an offline source is recognized by once its file is gone. The file name only, never a folder
    sourceFilename: text('source_filename'),
    // As the file states it; '' when it states none, null when nobody read it (versions from before 0046)
    startTimecode: text('start_timecode'),
    sourceJobId: text('source_job_id').references((): AnySQLiteColumn => generationJobs.id),
    createdAt: integer('created_at').notNull(),
  },
  t => [unique().on(t.assetId, t.version)],
)

// -- Project settings (0027 step b) ----------------------------------

export const entities = sqliteTable('entities', {
  id: text('id').primaryKey(),
  kind: text('kind').$type<EntityKind>().notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  refs: text('refs', { mode: 'json' }).$type<EntityRef[]>().notNull().default([]),
  pendingSourceNodeId: text('pending_source_node_id'),
  revision: integer('revision').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  seriesEntityId: text('series_entity_id'),
  seriesRevision: integer('series_revision'),
  seriesBaseRevision: integer('series_base_revision'),
  seriesMemberAssetIds: text('series_member_asset_ids', { mode: 'json' }).$type<string[]>().notNull().default([]),
}, t => [uniqueIndex('entities_live_kind_name').on(t.kind, sql`lower(trim(${t.name}))`).where(sql`${t.deletedAt} IS NULL`)])

export const entityProposals = sqliteTable('entity_proposals', {
  id: text('id').primaryKey(),
  requestId: text('request_id').notNull(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  runId: text('run_id'),
  payload: text('payload', { mode: 'json' }).$type<EntityProposalInput>().notNull(),
  targetRevision: integer('target_revision'),
  resolvedEntityId: text('resolved_entity_id').references(() => entities.id),
  status: text('status', { enum: ['pending', 'accepted', 'rejected', 'superseded'] }).notNull(),
  createdAt: integer('created_at').notNull(),
  resolvedAt: integer('resolved_at'),
}, t => [index('entity_proposals_status').on(t.status)])

export const entityAssets = sqliteTable('entity_assets', {
  entityId: text('entity_id').notNull().references(() => entities.id),
  assetId: text('asset_id').notNull().references(() => assets.id),
  role: text('role').$type<EntityMemberRole>().notNull(),
  addedByProposalId: text('added_by_proposal_id').references(() => entityProposals.id),
}, t => [primaryKey({ columns: [t.entityId, t.assetId] }), index('entity_assets_asset').on(t.assetId)])

// -- Execution snapshots --------------------------------------------

export const inputSnapshots = sqliteTable('input_snapshots', {
  id: text('id').primaryKey(),
  turnId: text('turn_id').notNull().references((): AnySQLiteColumn => turns.id),
  createdAt: integer('created_at').notNull(),
})

// Store only pointers: slot_revisions and blobs are immutable.
export const snapshotItems = sqliteTable(
  'snapshot_items',
  {
    snapshotId: text('snapshot_id').notNull().references(() => inputSnapshots.id),
    ordinal: integer('ordinal').notNull(),
    nodeId: text('node_id').notNull(),
    slotId: text('slot_id').notNull(),
    slotRevision: integer('slot_revision').notNull(),
  },
  t => [
    primaryKey({ columns: [t.snapshotId, t.ordinal] }),
    foreignKey({ columns: [t.slotId, t.slotRevision], foreignColumns: [slotRevisions.slotId, slotRevisions.revision] }),
  ],
)

// -- Generation jobs and delivery -----------------------------------

export const generationJobs = sqliteTable('generation_jobs', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').references(() => sessions.id),
  turnId: text('turn_id').references(() => turns.id),
  inputSnapshotId: text('input_snapshot_id').references(() => inputSnapshots.id),
  kind: text('kind', { enum: ['image', 'video', 'audio'] }).notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  operation: text('operation').$type<GenerationOperation>().notNull().default('generate'),
  params: text('params', { mode: 'json' }).notNull(),
  status: text('status', {
    enum: ['queued', 'running', 'finalizing', 'succeeded', 'failed', 'unknown', 'cancelled'],
  }).notNull(),
  error: text('error', { mode: 'json' }),
  cancelRequestedAt: integer('cancel_requested_at'),
  providerCancelled: integer('provider_cancelled', { mode: 'boolean' }),
  quotaDate: text('quota_date'),
  queueReason: text('queue_reason', { enum: ['concurrency_limit'] }),
  // 0062: a step of a batch in a hand-over. The batch picks its shots itself, so it alone gives way to a shot the author has set.
  batchStep: integer('batch_step', { mode: 'boolean' }).notNull().default(false),
  // 0062: the hand-over this job was requested in. Paid ones count against it, whatever happens to them later.
  handOverId: text('hand_over_id').references(() => handOvers.id),
  // References used, dropped and missing, as resolved at submission; null for jobs from before it was recorded
  referenceReport: text('reference_report', { mode: 'json' }).$type<GenerationReferences>(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [index('generation_jobs_hand_over').on(t.handOverId)])

export const mediaTasks = sqliteTable('media_tasks', {
  id: text('id').primaryKey(),
  requestId: text('request_id').notNull().unique(),
  status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] }).notNull(),
  // RFC 0058 1.4 widens the TypeScript type only; the column is text, so no migration
  operation: text('operation').$type<MediaTaskOperation>().notNull(),
  nodeId: text('node_id').notNull(),
  slotId: text('slot_id').notNull(),
  expectedRevision: integer('expected_revision').notNull(),
  sourceLayoutRevision: integer('source_layout_revision').notNull(),
  // 0024: null for timeline.export, which reads its sources from the timeline document
  sourceAssetVersionId: text('source_asset_version_id'),
  sessionId: text('session_id').references(() => sessions.id),
  // 0062: it lives as long as this hand-over does, not only as long as the turn that asked for it
  handOverId: text('hand_over_id').references(() => handOvers.id),
  params: text('params', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  assetVersionIds: text('asset_version_ids', { mode: 'json' }).$type<string[]>(),
  nodeIds: text('node_ids', { mode: 'json' }).$type<string[]>(),
  download: text('download', { mode: 'json' }).$type<MediaTaskView['download']>(),
  operationId: text('operation_id').references((): AnySQLiteColumn => operations.id),
  progress: real('progress'),
  error: text('error', { mode: 'json' }).$type<MediaTaskView['error']>(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [index('media_tasks_status_created').on(t.status, t.createdAt)])

// Derived source-time evidence stays local to this machine (RFC 0058).
export const mediaTranscripts = sqliteTable('media_transcripts', {
  id: text('id').primaryKey(),
  assetVersionId: text('asset_version_id').notNull().references(() => assetVersions.id, { onDelete: 'cascade' }),
  startMs: integer('start_ms').notNull(),
  endMs: integer('end_ms').notNull(),
  engine: text('engine', { enum: ['local', 'openai'] }).notNull(),
  languageHint: text('language_hint').notNull(),
  language: text('language'),
  truncated: integer('truncated', { mode: 'boolean' }).notNull(),
  transcript: text('transcript', { mode: 'json' }).$type<Transcript>().notNull(),
  schemaVersion: integer('schema_version').notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [
  uniqueIndex('media_transcripts_source').on(t.assetVersionId, t.engine, t.languageHint, t.startMs, t.endMs),
  index('media_transcripts_range').on(t.assetVersionId, t.startMs, t.endMs),
])

// RFC 0058 2.2: detected shots of a whole source. Derived and local only, like transcripts; one row per version.
export const mediaShotAnalyses = sqliteTable('media_shot_analyses', {
  assetVersionId: text('asset_version_id').primaryKey().references(() => assetVersions.id, { onDelete: 'cascade' }),
  // Raised when detection changes; a row of another version is a cache miss and is replaced
  schemaVersion: integer('schema_version').notNull(),
  analysis: text('analysis', { mode: 'json' }).$type<ShotAnalysis>().notNull(),
  createdAt: integer('created_at').notNull(),
})

// RFC 0058 2.2: descriptions the author sees and edits, so portable content. edited_by user locks a label for Agents.
export const mediaShotLabels = sqliteTable('media_shot_labels', {
  id: text('id').primaryKey(),
  assetVersionId: text('asset_version_id').notNull().references(() => assetVersions.id, { onDelete: 'cascade' }),
  startMs: integer('start_ms').notNull(),
  endMs: integer('end_ms').notNull(),
  text: text('text').notNull(),
  editedBy: text('edited_by', { enum: ['user', 'agent'] }).notNull(),
  // The Agent session of the last write; null for the author, and cleared in packages
  sessionId: text('session_id').references(() => sessions.id),
  revision: integer('revision').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, t => [index('media_shot_labels_version').on(t.assetVersionId, t.startMs)])

// Actual inputs used for this generation: snapshot inputs use snapshot revisions; other inputs are pinned at submission (0003).
export const jobInputs = sqliteTable(
  'job_inputs',
  {
    jobId: text('job_id').notNull().references(() => generationJobs.id),
    ordinal: integer('ordinal').notNull(),
    slotId: text('slot_id'),
    slotRevision: integer('slot_revision'),
    assetVersionId: text('asset_version_id').references(() => assetVersions.id),
    fromSnapshot: integer('from_snapshot', { mode: 'boolean' }).notNull(),
  },
  t => [
    primaryKey({ columns: [t.jobId, t.ordinal] }),
    foreignKey({ columns: [t.slotId, t.slotRevision], foreignColumns: [slotRevisions.slotId, slotRevisions.revision] }),
    check('job_inputs_one_source', sql`(${t.assetVersionId} IS NOT NULL AND ${t.slotId} IS NULL AND ${t.slotRevision} IS NULL) OR (${t.assetVersionId} IS NULL AND ${t.slotId} IS NOT NULL AND ${t.slotRevision} IS NOT NULL)`),
  ],
)

export const generationAttempts = sqliteTable(
  'generation_attempts',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id').notNull().references(() => generationJobs.id),
    attemptNo: integer('attempt_no').notNull(),
    // Allows querying after a timeout instead of resubmitting.
    externalTaskId: text('external_task_id'),
    status: text('status').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    error: text('error', { mode: 'json' }),
  },
  t => [unique().on(t.jobId, t.attemptNo)],
)

// Unique (job_id, output_index): duplicate notifications and recovery retries cannot register twice.
export const generationOutputs = sqliteTable(
  'generation_outputs',
  {
    jobId: text('job_id').notNull().references(() => generationJobs.id),
    outputIndex: integer('output_index').notNull(),
    assetVersionId: text('asset_version_id').notNull().references(() => assetVersions.id),
    createdAt: integer('created_at').notNull(),
  },
  t => [primaryKey({ columns: [t.jobId, t.outputIndex] })],
)

// Persist before executing generation; binding ID is generationRequestId in 0001.
export const deliveryBindings = sqliteTable(
  'delivery_bindings',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id').notNull().references(() => generationJobs.id),
    outputIndex: integer('output_index').notNull(),
    targetKind: text('target_kind', { enum: ['slot', 'new_node'] }).notNull(),
    nodeId: text('node_id'),
    slotId: text('slot_id'),
    expectedContentRevision: integer('expected_content_revision'),
    // 0062: the shot the node stood for when the job was requested; the node's own link can change later
    shot: text('shot', { mode: 'json' }).$type<ShotLink>(),
    // Placement hint for new_node, e.g. { nearNodeId }.
    placement: text('placement', { mode: 'json' }),
    status: text('status', { enum: ['pending', 'delivered', 'conflict', 'target_missing', 'no_output'] }).notNull(),
    deliveredOperationId: text('delivered_operation_id').references((): AnySQLiteColumn => operations.id),
    createdNodeId: text('created_node_id').references(() => nodes.id),
  },
  t => [
    unique().on(t.jobId, t.outputIndex),
    check(
      'delivery_bindings_slot_target',
      sql`${t.targetKind} <> 'slot' OR (${t.nodeId} IS NOT NULL AND ${t.slotId} IS NOT NULL AND ${t.expectedContentRevision} IS NOT NULL)`,
    ),
  ],
)

// -- Operations, idempotency and events ------------------------------

export const operations = sqliteTable('operations', {
  id: text('id').primaryKey(),
  actorKind: text('actor_kind', { enum: ['user', 'agent', 'system'] }).notNull(),
  actorSessionId: text('actor_session_id').references(() => sessions.id),
  // Collaboration contract: set only when a multi-user host identifies the writing user; local projects keep null.
  actorUserId: text('actor_user_id'),
  description: text('description'),
  createdAt: integer('created_at').notNull(),
})

export const idempotencyKeys = sqliteTable('idempotency_keys', {
  requestId: text('request_id').primaryKey(),
  method: text('method').notNull(),
  fingerprint: text('fingerprint').notNull(),
  result: text('result', { mode: 'json' }),
  createdAt: integer('created_at').notNull(),
})

export const contractMigrations = sqliteTable('contract_migrations', {
  id: text('id').primaryKey(),
  eventSeq: integer('event_seq').notNull(),
  idempotencyRowid: integer('idempotency_rowid').notNull(),
})

export const scriptBatches = sqliteTable('script_batches', {
  id: text('id').primaryKey(),
  view: text('view', { mode: 'json' }).$type<BatchView>().notNull(),
  execution: text('execution', { mode: 'json' }).$type<unknown>().notNull(),
  updatedAt: integer('updated_at').notNull(),
})

// Register in the same transaction as business changes; seq is the subscription cursor.
export const events = sqliteTable('events', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  type: text('type').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  payload: text('payload', { mode: 'json' }).notNull(),
  operationId: text('operation_id').references(() => operations.id),
  createdAt: integer('created_at').notNull(),
})

// One per user batch; inverse stores both the next inverse operation and conflict conditions.
export const undoEntries = sqliteTable('undo_entries', {
  id: text('id').notNull().unique(),
  operationId: text('operation_id').notNull().references(() => operations.id),
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  state: text('state', { enum: ['done', 'undone'] }).notNull(),
  // Undo and redo are per user: null owns the local single-author stack.
  actorUserId: text('actor_user_id'),
  inverse: text('inverse', { mode: 'json' }).notNull(),
  createdAt: integer('created_at').notNull(),
})


// -- Manuscript suggestions (0031 step b) ----------------------------
export const textProposals = sqliteTable('text_proposals', {
  id: text('id').primaryKey(),
  slotId: text('slot_id').notNull().references(() => slots.id),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  baseRevision: integer('base_revision').notNull(),
  summary: text('summary').notNull(),
  edits: text('edits', { mode: 'json' }).$type<TextProposalEdit[]>().notNull(),
  status: text('status', { enum: ['open', 'resolved'] }).notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [index('text_proposals_slot_status').on(t.slotId, t.status)])


// -- Scene change proposals (0044) ----------------------------------
export const sceneProposals = sqliteTable('scene_proposals', {
  id: text('id').primaryKey(),
  slotId: text('slot_id').notNull().references(() => slots.id),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  baseRevision: integer('base_revision').notNull(),
  summary: text('summary').notNull(),
  changes: text('changes', { mode: 'json' }).$type<SceneChange[]>().notNull(),
  status: text('status', { enum: ['open', 'resolved'] }).notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [index('scene_proposals_slot_status').on(t.slotId, t.status), index('scene_proposals_status_slot').on(t.status, t.slotId)])

// -- Timeline proposals (RFC 0058 1.3) -------------------------------
// Whole candidate documents an Agent proposes against baseRevision. Local only: stripped from packages like other proposals.
// Stale is never stored: a pending row is stale while its base revision differs from the slot's current revision.
export const timelineProposals = sqliteTable('timeline_proposals', {
  id: text('id').primaryKey(),
  slotId: text('slot_id').notNull().references(() => slots.id),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  baseRevision: integer('base_revision').notNull(),
  summary: text('summary').notNull(),
  timelineDoc: text('timeline_doc', { mode: 'json' }).$type<TimelineDoc>().notNull(),
  status: text('status', { enum: ['pending', 'accepted', 'rejected', 'superseded'] }).notNull(),
  createdAt: integer('created_at').notNull(),
  resolvedAt: integer('resolved_at'),
  // RFC 0058 2.6: review notes the Agent says it answers; not foreign keys, a note may be deleted later
  commentThreadIds: text('comment_thread_ids', { mode: 'json' }).$type<string[]>().notNull().default([]),
  // The author's accept operation; null otherwise
  operationId: text('operation_id').references(() => operations.id),
}, t => [
  index('timeline_proposals_slot_status').on(t.slotId, t.status, t.createdAt),
  index('timeline_proposals_session_status').on(t.sessionId, t.status),
])

// -- Canvas organize proposals (0052) -------------------------------
// Request fingerprints and saved results live in idempotency_keys, as for scene proposals.
export const organizeProposals = sqliteTable('organize_proposals', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  mode: text('mode').$type<OrganizeMode>().notNull(),
  nodeIds: text('node_ids', { mode: 'json' }).$type<string[]>(),
  groups: text('groups', { mode: 'json' }).$type<OrganizeGroupSpec[]>(),
  columns: text('columns', { mode: 'json' }).$type<OrganizeColumns>().notNull(),
  reason: text('reason').notNull(),
  changed: integer('changed').notNull(),
  status: text('status', { enum: ['pending', 'applied', 'dismissed', 'stale', 'superseded', 'expired'] }).notNull(),
  createdAt: integer('created_at').notNull(),
  resolvedAt: integer('resolved_at'),
  operationId: text('operation_id').references(() => operations.id),
}, t => [index('organize_proposals_status_created').on(t.status, t.createdAt, t.id), index('organize_proposals_session_status').on(t.sessionId, t.status)])

// -- Project memory (0057) -------------------------------------------
export const memoryEntries = sqliteTable('memory_entries', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['do_not', 'decision_log', 'visual_directive', 'continuity_fact', 'world_rule', 'production_note'] }).notNull(),
  title: text('title').notNull(),
  statement: text('statement').notNull(),
  rationale: text('rationale').notNull().default(''),
  authorQuote: text('author_quote'),
  // Local provenance of the quote; cleared on export, never in snapshots
  authorQuoteSource: text('author_quote_source', { mode: 'json' }).$type<MemoryQuoteSource>(),
  rejectedOptions: text('rejected_options', { mode: 'json' }).$type<RejectedOption[]>().notNull().default([]),
  scopeTags: text('scope_tags', { mode: 'json' }).$type<string[]>().notNull().default([]),
  status: text('status', { enum: ['active', 'pinned', 'cold', 'superseded', 'archived'] }).notNull(),
  // Health, separate from status so a repaired entry returns to its own tier
  staleReason: text('stale_reason', { enum: ['anchor_changed', 'anchor_gone'] }),
  locked: integer('locked', { mode: 'boolean' }).notNull().default(false),
  supersededBy: text('superseded_by').references((): AnySQLiteColumn => memoryEntries.id),
  origin: text('origin', { enum: ['author', 'proposal', 'organize'] }).notNull(),
  // Agent kind of an accepted proposal; a writer kind, not a person
  proposedBy: text('proposed_by'),
  revision: integer('revision').notNull().default(1),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  // Phase 3: a pinned copy of a series memory revision; local only, cleared on export and when the project leaves its series
  seriesMemoryId: text('series_memory_id'),
  seriesRevision: integer('series_revision'),
  // This entry's revision right after the copy, so a later local edit shows as modified
  seriesBaseRevision: integer('series_base_revision'),
}, t => [index('memory_entries_status').on(t.status, t.kind)])

export const memoryRevisions = sqliteTable('memory_revisions', {
  entryId: text('entry_id').notNull().references(() => memoryEntries.id),
  revision: integer('revision').notNull(),
  snapshot: text('snapshot', { mode: 'json' }).$type<MemoryEntrySnapshot>().notNull(),
  operationId: text('operation_id').notNull().references(() => operations.id),
  actorUserId: text('actor_user_id'),
  createdAt: integer('created_at').notNull(),
}, t => [primaryKey({ columns: [t.entryId, t.revision] })])

// Polymorphic targets carry no foreign keys: packages without history legally drop slot revisions.
export const memoryAnchors = sqliteTable('memory_anchors', {
  entryId: text('entry_id').notNull().references(() => memoryEntries.id),
  ordinal: integer('ordinal').notNull(),
  role: text('role', { enum: ['subject', 'reference', 'rejected'] }).notNull(),
  optionIndex: integer('option_index'),
  targetKind: text('target_kind', { enum: ['entity', 'node', 'slot', 'asset_version', 'quote'] }).notNull(),
  targetId: text('target_id').notNull(),
  pinnedRevision: integer('pinned_revision'),
  quote: text('quote', { mode: 'json' }).$type<MemoryQuote>(),
  frozen: text('frozen', { mode: 'json' }).$type<AnchorFrozen>().notNull(),
  staleReason: text('stale_reason', { enum: ['changed', 'gone', 'ambiguous'] }),
}, t => [primaryKey({ columns: [t.entryId, t.ordinal] }), index('memory_anchors_target').on(t.targetKind, t.targetId)])

// Local only: the review queue, usage counters and the singleton state
export const memoryProposals = sqliteTable('memory_proposals', {
  id: text('id').primaryKey(),
  requestId: text('request_id').notNull(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  turnId: text('turn_id').references(() => turns.id),
  // Phase 2: a proposal made inside an Organize memory run, and the bundle group it belongs to
  runId: text('run_id').references((): AnySQLiteColumn => memoryRuns.id),
  group: text('group', { enum: ['audit', 'repeat_rejection', 'prefix_hygiene', 'merge_repair'] }),
  action: text('action', { enum: ['create', 'update', 'supersede', 'demote', 'archive', 'merge', 'link'] }).notNull(),
  targetEntryId: text('target_entry_id').references(() => memoryEntries.id),
  baseRevision: integer('base_revision'),
  payload: text('payload', { mode: 'json' }).$type<MemoryProposalPayload>().notNull(),
  reason: text('reason').notNull(),
  // sha256 of action, target, normalized content and sorted anchors
  fingerprint: text('fingerprint').notNull(),
  // A folded duplicate from another session counts against that session's turn limit
  endorsements: text('endorsements', { mode: 'json' }).$type<{ sessionId: string; turnId: string; at: number }[]>().notNull().default([]),
  status: text('status', { enum: ['pending', 'conflict', 'accepted', 'rejected', 'superseded', 'expired', 'withdrawn'] }).notNull(),
  resolvedEntryId: text('resolved_entry_id').references(() => memoryEntries.id),
  rejectReason: text('reject_reason'),
  createdAt: integer('created_at').notNull(),
  resolvedAt: integer('resolved_at'),
}, t => [index('memory_proposals_status_created').on(t.status, t.createdAt, t.id), index('memory_proposals_session_status').on(t.sessionId, t.status), index('memory_proposals_fingerprint').on(t.fingerprint)])

export const memoryTelemetry = sqliteTable('memory_telemetry', {
  subjectKind: text('subject_kind', { enum: ['entry', 'agent', 'proposal', 'prefix', 'session'] }).notNull(),
  // entryId | agentKind | 'online' | 'project' | sessionId
  subjectId: text('subject_id').notNull(),
  metric: text('metric').notNull(),
  count: integer('count').notNull().default(0),
  total: integer('total').notNull().default(0),
  lastValue: integer('last_value'),
  lastAt: integer('last_at'),
  // Project turn ordinal at the last hit (LRU)
  lastTurn: integer('last_turn'),
  // Session subject only: the digest and entry ids last delivered to that session
  detail: text('detail', { mode: 'json' }).$type<MemoryTelemetryDetail>(),
}, t => [primaryKey({ columns: [t.subjectKind, t.subjectId, t.metric] })])

export const memoryState = sqliteTable('memory_state', {
  id: integer('id').primaryKey().default(1),
  // Agents see entries only once this is set
  confirmedAt: integer('confirmed_at'),
  // Phase 2: the session Organize memory runs in, and the opt-in milestone trigger (null = off)
  sessionId: text('session_id').references(() => sessions.id),
  autoOrganize: text('auto_organize', { mode: 'json' }).$type<MemoryAutoOrganize>(),
}, t => [check('memory_state_singleton', sql`${t.id} = 1`)])

// Typed relations between entries (Phase 2); content that travels with packages
export const memoryLinks = sqliteTable('memory_links', {
  fromId: text('from_id').notNull().references(() => memoryEntries.id),
  toId: text('to_id').notNull().references(() => memoryEntries.id),
  relation: text('relation', { enum: ['depends_on', 'constrains', 'refines', 'conflicts_with'] }).notNull(),
  createdAt: integer('created_at').notNull(),
}, t => [primaryKey({ columns: [t.fromId, t.toId, t.relation] }), index('memory_links_to').on(t.toId), check('memory_links_distinct', sql`${t.fromId} <> ${t.toId}`)])

// Local: Organize memory runs, mirroring library_runs / library_run_changes
export const memoryRuns = sqliteTable('memory_runs', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull().references(() => sessions.id),
  trigger: text('trigger', { enum: ['manual', 'milestone'] }).notNull(),
  scope: text('scope', { mode: 'json' }).$type<MemoryRunScope>().notNull(),
  // The organizer turn its task message started; only that turn reads with the run's scope and budget
  turnId: text('turn_id'),
  budget: text('budget', { mode: 'json' }).$type<MemoryRunBudget>().notNull(),
  startedAt: integer('started_at').notNull(),
  acceptedAt: integer('accepted_at'),
  revertedAt: integer('reverted_at'),
}, t => [index('memory_runs_started').on(t.startedAt, t.id)])

// One group per accepted proposal: a merge touches several entries and edges, and reverts as a unit
export const memoryRunChanges = sqliteTable('memory_run_changes', {
  runId: text('run_id').notNull().references(() => memoryRuns.id),
  // The accepted proposal id
  groupId: text('group_id').notNull(),
  subjectKind: text('subject_kind', { enum: ['entry', 'link'] }).notNull(),
  // entryId, or `${fromId}>${toId}:${relation}`; no foreign key
  subjectId: text('subject_id').notNull(),
  // null before: the run created it; null after: the run removed it
  before: text('before', { mode: 'json' }).$type<MemoryEntrySnapshot | MemoryLinkRow | null>(),
  after: text('after', { mode: 'json' }).$type<MemoryEntrySnapshot | MemoryLinkRow | null>(),
  // Forget tombstoned the subject: revert skips the whole group
  forgotten: integer('forgotten', { mode: 'boolean' }).notNull().default(false),
}, t => [primaryKey({ columns: [t.runId, t.subjectKind, t.subjectId] }), index('memory_run_changes_group').on(t.runId, t.groupId)])
