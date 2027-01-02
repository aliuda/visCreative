import { z } from 'zod'
import { Id } from './common'
import { TurnSpeed } from './usage'
import { NodeView } from './canvas'
import { JobView } from './generation'
import { MediaTaskView } from './operations'
import { BatchView } from './batch'
import { SessionSummary } from './session'
import { WorkInboxCounts, WorkItemView, WorkSlotsView } from './work'
import { CommentChanged, PresenceChanged, RuntimeCapabilities, People, UserId } from './collaboration'
import { CloudChanged, TeamInboxChanged } from './cloud'
import { WorkChanged, WorkDocView } from './writing'

export const EVENT_TYPES = [
  'node.created',
  'node.updated',
  'node.deleted',
  'slot.revised',
  'session.created',
  'session.updated',
  'message.stateChanged',
  'turn.stateChanged',
  'transcript.itemUpserted',
  'job.stateChanged',
  'binding.stateChanged',
  'asset.versionAdded',
  'work.itemChanged',
  'work.messageAdded',
  'work.messageAcked',
  // 0021: local media task state changed; payload is MediaTaskView
  'mediaTask.stateChanged',
  // 0023: script batch state changed; payload is BatchView
  'scriptBatch.stateChanged',
  // 0027: library metadata of an asset changed; payload { assetId, revision }
  'asset.updated',
  // 0027: library session or organize runs changed; payload {}; clients reread library.state / library.runList
  'library.changed',
  // 0027 step b: payload { entityId, revision }
  'entity.created',
  'entity.updated',
  'entity.deleted',
  // 0027 step b: payload { proposalId, status }
  'entity.proposalChanged',
  // 0031: manuscript review states changed; payload { proposalId, slotId }
  'text.proposalChanged',
  // 0044: scene review states changed; payload { proposalId, slotId }
  'scene.proposalChanged',
  // 0052 step d: an organize suggestion was created or changed state; payload { proposalId, status }
  'canvas.organizeProposalChanged',
  // 0057: payload { entryId, revision } or { entryId, forgotten: true }
  'memory.entryChanged',
  // 0057: payload { proposalId, status }
  'memory.proposalChanged',
  // 0057: confirmation or proposal counts changed; payload {}
  'memory.stateChanged',
  // 0057 Phase 2: an Organize memory run started, received proposals, was accepted or reverted; payload { runId }
  'memory.runChanged',
  // 0024 named snapshots (#45): a timeline snapshot was saved, renamed or deleted; payload { slotId, snapshotId, deleted? }
  'timeline.snapshotChanged',
  // 0058 2.2: shot labels of an asset version were written or deleted; payload { assetVersionId }
  'media.labelsChanged',
  // 0058 2.4: the file of offline versions is back; payload { assetVersionIds }
  'media.sourceRestored',

  // 0058 2.6: a review note of a timeline was written, resolved or deleted; payload { slotId }
  'timeline.commentsChanged',
  // 0058 1.3: timeline proposals changed state; payload { proposalId, slotId, status }
  'timeline.proposalChanged',
  // 0058 1.3: Undo Agent edit reverted an Agent operation; entityId is that operation; payload { operationId, slotId, nodeId }
  'timeline.agentEditReverted',
  // 0058 1.3: a canvas undo or redo applied the history entry of an Undo Agent edit; entityId is that revert; payload { direction }
  'canvas.historyApplied',

  // RFC 0059: a chapter's metadata changed, or it stopped being a chapter; payload { nodeId, chapter: ChapterMeta | null }
  'chapter.updated',

] as const
export const EventType = z.enum(EVENT_TYPES)
export type EventType = z.infer<typeof EventType>

export const SpaceSnapshot = z.object({
  nodes: z.array(NodeView),
  sessions: z.array(SessionSummary),
  activeJobs: z.array(JobView),
  workItems: z.array(WorkItemView),
  // 0021: unfinished (queued, running) local media tasks
  activeMediaTasks: z.array(MediaTaskView).optional(),
  // 0023: batches not finished yet (pending_approval, running, paused)
  activeScriptBatches: z.array(BatchView).optional(),
  // RFC 0059: a work sends nodes: [] and this body-free index instead; open bodies load through canvas.get by nodeIds
  work: z.object({ docs: z.array(WorkDocView) }).optional(),
})
export type SpaceSnapshot = z.infer<typeof SpaceSnapshot>

// Persistent events: duplicate delivery is allowed; clients deduplicate by seq.
export const SpaceEvent = z.object({
  seq: z.int().positive(),
  type: EventType,
  entityType: z.string(),
  entityId: Id,
  payload: z.unknown(),
})
export type SpaceEvent = z.infer<typeof SpaceEvent>

// Transient events: streamed text is not persisted and can be lost; session entries are authoritative for final content.
export const TransientEvent = z.object({
  kind: z.enum(['assistant_text', 'reasoning']).optional(),
  turnId: Id.optional(),
  sessionId: Id,
  itemId: Id,
  revision: z.int().nonnegative(),
  delta: z.string(),
})
export type TransientEvent = z.infer<typeof TransientEvent>

// Local task progress is transient; only status transitions belong in the durable event log.
export const MediaTaskProgress = z.strictObject({
  taskId: Id,
  progress: z.number().min(0).max(1),
})
export type MediaTaskProgress = z.infer<typeof MediaTaskProgress>

export const events = {
  subscribe: {
    params: z.object({ spaceId: Id, afterSeq: z.int().nonnegative().optional() }),
    result: z.discriminatedUnion('reset', [
      z.object({ reset: z.literal(true), snapshot: SpaceSnapshot, seq: z.int().nonnegative() }),
      z.object({ reset: z.literal(false) }),
    ]),
  },
} as const

export const NOTIFICATIONS = {
  'events.event': SpaceEvent,
  'events.transient': TransientEvent,
  'events.turnSpeed': TurnSpeed,
  'events.mediaProgress': MediaTaskProgress,
  // Global configuration changes only prompt rereading providers.list and are not stored in space events; reread on reconnect as well.
  'events.spacesChanged': z.strictObject({}),
  // 0027 step c: a series or its library changed; open projects reread series.entityList and their linked settings
  'events.seriesChanged': z.strictObject({ seriesId: Id }),
  'events.pluginsChanged': z.strictObject({ revision: z.int().nonnegative() }),
  'events.skillsChanged': z.strictObject({ seq: z.int().positive() }),
  // RFC 0057 Phase 3: Working habits or their drafts changed; reread habit.list
  'events.habitsChanged': z.strictObject({ seq: z.int().positive() }),
  'events.providersChanged': z.strictObject({}),
  // RFC 0064: the guide moved on or the sample came or went; reread onboarding.get, also on reconnect
  'events.onboardingChanged': z.strictObject({ revision: z.int().nonnegative() }),
  // Cross-project global state (0009), pushed to all UI connections regardless of the current project; reread work.inbox / work.slots on reconnect.
  'events.workInboxChanged': WorkInboxCounts,
  'events.workSlotsChanged': WorkSlotsView,
  // RFC 0053: sent only by collaboration hosts; neither is a stored space event and neither carries seq.
  'presence.changed': PresenceChanged,
  'comment.changed': CommentChanged,
  'runtime.hostChanged': z.strictObject({ capabilities: RuntimeCapabilities.optional(), people: People.optional(), userId: UserId.optional(), runtimeEpoch: Id.optional() }),
  'cloud.changed': CloudChanged,
  'teamInbox.changed': TeamInboxChanged,
  // RFC 0059 1B: a chapter of a work changed or was deleted; open projects update the status of their source copies
  'writing.workChanged': WorkChanged,
} as const
