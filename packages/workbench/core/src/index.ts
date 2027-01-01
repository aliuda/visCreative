// Task management: SessionService (messages, queues, turns, snapshots, transcripts) and the AgentRuntime contract. See docs/rfc/0001, 0003, and 0004.
export { createSessionService, hasMail, mailMustWait, readSessionSummary, silentSince, type MemoryTurnContext, type SessionService, type TurnWatchdogOptions } from './session-service'
export { readAgentOptions, validateAgentConfig } from './agent-config'
export * from './runtime-port'
export { TurnClock } from './turn-clock'
export { exitInstance, markInstanceReady, startTurnInstance } from './agent-instances'
export { type ChildLike, createRpcPeer, RpcRequestError, type ServerRequestHandler, type SpawnFn } from './stdio-rpc'
export { buildSandboxPolicy, prepareSandbox, reserveAgentRoots, reserveWritableRoots } from './sandbox'
export { agentPath } from './agent-path'
export { nodeChildEnv, resolveExecutable, type ResolvedExecutable } from './resolve-executable'
export { killTree, spawnAgentProcess, stopGroupOnExit } from './kill-tree'
export { agentInstructions, AUTHOR_RULES, CHILD_AGENT_CONFIG_INSTRUCTIONS, CORE_INSTRUCTIONS, getGuide, GUIDES, listGuides, turnPrompt, type AgentEnvironment, type Guide } from './instructions'
export { handOverNote } from './instructions/hand-over'
export { freshConversation, HABITS_OMITTED, MEMORY_AWAITING, MEMORY_HEADER, renderMemoryPrefix, renderMemorySlice, type MemoryHabitLine, type MemoryPrefixEntry, type MemorySliceEntry } from './instructions/memory'

export { appendNotice, upsertItem } from './transcript'
export { goesOn, handOverSummary, queued, releaseHold, returnMail } from './hand-over'
export { truncateReasoning } from './reasoning'

export type { AgentDescriptor } from './agent-descriptor'

export { skillReceipt } from './skill-receipt'
export { globalSkillFiles, selectedSkills, skillRoots } from './skill-roots'
export { isWithin, pathsOverlap } from './containment'

export { ACP_PROTOCOL_VERSION, createAcpRuntime, MCP_SERVER, type AcpRuntimeOptions } from './acp/runtime'
export type { AcpAgentProfile, AcpKeychainClient, AcpPreparedTurn, AcpToolCall, AcpToolClassification, PreparedSandbox } from './acp/profile'
export type { AcpChoice, AcpConfigOption } from './acp/config'
export { createTranslator as createAcpTranslator, type TranslatedItem as AcpTranslatedItem } from './acp/translate'

export { toolReceipts } from './tool-receipts'
export { acpCommandsFromUpdate, BLOCKED_NATIVE_COMMANDS, filterAgentCommands, formatNativeCommand, parseNativeCommand, type RawAgentCommand } from './native-commands'
