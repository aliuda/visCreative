// Contract between SessionService and AgentRuntime. SessionService stores intent and decides when to deliver;
// AgentRuntime manages runtime instances and native protocols, reporting runtime events to SessionService.
import type { AgentCommand, AgentKind, AgentModelOption, ApprovalDecision, ApprovalKind, HandOverBlock, HandOverLimits, SkillView, TitleSource, TranscriptItem, TransientEvent, TurnTiming, TurnUsage } from '@vis/protocol'
import type { TurnClock } from './turn-clock'

export type ApprovalRequest = {
  sessionId: string
  turnId: string
  kind: ApprovalKind
  summary: string
  detail: string
  cwd?: string
  /** Complete target paths from native file-change metadata; writes cannot be auto-approved when absent. */
  paths?: string[]
  /** The request includes additional permissions that cannot be assessed from cwd or target paths alone. */
  autoApprovalBlocked?: boolean
  /** The Agent offers no choice that ends with this request, so only the author can allow it (RFC 0062). */
  lastingOnly?: boolean
  /** A network request from the Agent's own read-only web search or fetch tool, not a command or permission grant (RFC 0048). */
  webRead?: boolean
  mcpTool?: { serverName: 'vis'; toolName: string }
}
export type RequestApproval = (request: ApprovalRequest) => Promise<ApprovalDecision>

/** Reference targets and fixed inputs for this turn, used by adapters to assemble turn context */
export type TurnRef = { nodeId: string; slotId: string; revision: number | null }

export type DispatchInput = {
  /** Host-only monotonic measurements. Start at prompt send and close before runtime cleanup. */
  clock?: TurnClock
  sessionId: string
  sessionTitle: string
  titleSource: TitleSource
  turnId: string
  text: string
  inputSnapshotId: string
  refs: TurnRef[]
  resumeId: string | null
  projectContext?: { rootPath: string; assetsPath: string; skillsPath: string; workDir: string; skills: SkillView[] }
  workContext?: { workItemId: string; parentId: string | null; hasChildren: boolean }
  agentConfig?: { model: string | null; effort: string | null; serviceTier: string | null }
  skills?: string[]
  /**
   * RFC 0057: rendered <project-memory> block (only when it changed for this session) and <memory-slice>. `full` is
   * the complete current block for an adapter that opens a new native conversation (see freshConversation).
   */
  memory?: { block?: string; slice?: string; full?: string }
  /**
   * The session, work item and project facts equal the ones this native conversation (resumeId) last accepted, so the
   * prompt omits those blocks. An adapter that opens a new native conversation clears it through freshConversation.
   */
  contextUnchanged?: boolean
  /** RFC 0062: this turn belongs to an active hand-over. Absent on every ordinary turn, which must launch exactly as before. */
  handOver?: TurnHandOver
  /** Verified native harness slash command to send bare without host context wrappers (or route to a native RPC). */
  nativeCommand?: { name: string; args: string }
}

export type TurnHandOver = { role: 'lead' | 'child'; limits: HandOverLimits }

/** Whether this session's Agent can be started with full reach here, and why not. */
export type HandOverReadiness = { ready: true } | { ready: false; blocked: HandOverBlock }

/** Compact the existing native conversation; there is no message and no input snapshot. */
export type CompactInput = Pick<DispatchInput, 'sessionId' | 'turnId' | 'projectContext' | 'workContext' | 'agentConfig'> & { resumeId: string }

/**
 * Delivery failure classification (0001 "A Timeout Does Not Mean It Was Not Received"):
 * - rejected: provably not received by the Agent
 * - unknown: may have been received; must not resend automatically
 */
export class DispatchError extends Error {
  constructor(readonly kind: 'rejected' | 'unknown', message: string) {
    super(message)
    this.name = 'DispatchError'
  }
}

export interface AgentRuntimePort {
  agentOptions?(agentKind: AgentKind, options: { model?: string }): Promise<AgentModelOption[]>
  agentCommands?(agentKind: AgentKind): Promise<AgentCommand[]>
  /**
   * RFC 0062: whether this session's Agent can take part in a hand-over. Never starts the Agent or reads a sign-in; missing
   * means it cannot. A turn dispatched with handOver that cannot get full reach must be refused with
   * DispatchError('rejected'), never run with less.
   */
  handOverReadiness?(sessionId: string): Promise<HandOverReadiness>
  /** Ensure the session has a ready runtime instance; throw on failure (the message has not yet reached the Agent) */
  ensureReady(sessionId: string): Promise<void>
  /** Hand the turn to the Agent. Resolution means acceptance; failure throws DispatchError */
  dispatchTurn(input: DispatchInput): Promise<void>
  /**
   * Start compacting the native conversation as the given turn. Resolution means acceptance; turn_ended reports the result,
   * and 'completed' requires a context_compacted event first. Never falls back to a new conversation. Absent: unsupported.
   */
  compactSession?(input: CompactInput): Promise<void>
  /** Request turn interruption. Resolution only means the request was sent; turn_ended determines actual completion */
  interruptTurn(input: { sessionId: string; turnId: string }): Promise<void>
  /** Fence and hard-kill this turn's process tree, including a turn still starting. Never wait for Agent cooperation. */
  terminateTurn(input: { sessionId: string; turnId: string }): Promise<void>
}

export type TranscriptItemKind = TranscriptItem['kind']

/** Events reported by AgentRuntime to SessionService */
export type AgentEvent =
  | { type: 'resume_id'; sessionId: string; resumeId: string }
  | { type: 'leaf'; sessionId: string; leafUuid: string }
  | { type: 'item'; sessionId: string; turnId: string | null; itemId: string; revision: number; kind: Exclude<TranscriptItemKind, 'user' | 'approval'>; payload: unknown }
  | { type: 'turn_waiting'; sessionId: string; turnId: string; waiting: boolean }
  | { type: 'turn_ended'; sessionId: string; turnId: string; status: 'completed' | 'failed' | 'interrupted'; /** Why it failed, when the Agent said so */ detail?: string; /** Token usage of this turn, when the Agent reported it */ usage?: TurnUsage; timing?: TurnTiming }
  | { type: 'context_compacted'; sessionId: string }
  | { type: 'commands'; sessionId: string; commands: AgentCommand[] }
  /** RFC 0062: the app said yes during a hand-over, but the Agent offered no answer that stays within it. For the report. */
  | { type: 'refused'; sessionId: string; turnId: string; reason: string; subject: string }

/**
 * Streaming text fragments (0003 events.transient): bypass SessionService and persistence, pushing directly to the UI.
 * itemId matches the final assistant_text / reasoning entry; revision is its next persisted revision; losing fragments is harmless.
 */
export type AgentStreamEvent = TransientEvent
