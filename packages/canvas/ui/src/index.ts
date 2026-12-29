// Infinite canvas, node renderers, and slot editing. Communicate with the backend only through protocol.
export {
  type CanvasActions, type MediaProcessRequest, CanvasView, type CanvasViewProps, type JobProblem, type Layout, type NodeDecoration, type TextCommitResult,
} from './CanvasView'
export type { CanvasHistorySource } from './history-state'
export type { CanvasHistoryActions } from './CanvasHistoryControls'

export { Lightbox, openPreview } from './Lightbox'
export { releaseAudioPeaks } from './peaks'
export { VideoPlayer } from './VideoPlayer'
export { VersionStrip, type VersionStripProps } from './VersionStrip'
export { assetVersions, versionIndex } from './versions'

export { GenerationSettingsContext, ModelPicker, ModelRetirementNotice, useGenerationChoice } from './ModelPicker'
export { findKnownModelNotice, findModelRetirement, localTodayIso, retirementStatus, type ModelReplacementOption, type ModelRetirementInfo, type ModelRetirementStatus } from './model-retirement'
export { readChoice, resolveChoice, schemaFields, defaultParams } from './params'
export { nodeTitleNumber } from './node-title'
export type { ProviderCatalog, GenerationChoice } from './params'
export type { ScriptActions, ScriptAgentRequest, ScriptAgentState, ScriptAgentTask, ScriptSessionOption, ScriptPartProps } from './script-ui'

export { latestTimelineExport, timelineReadingOrder, timelineSummary, timelineExportRequest } from './timeline-card'
export { timelineMessages } from './timeline-messages'
export { assembleScriptTimeline, scriptConflictPart, scriptPatchParts } from './script-table'
export { panelDestination } from './previz'
export { previzMessages } from './previz-messages'

export { extensionPosition } from './graph'

// RFC 0053: collaboration layer types; the host app renders nothing new unless a host announced collaboration.
export type { CanvasCollaboration, CollaboratorIdentity, CollaboratorView, CommentPinView, CommentPlacement, PresenceSource } from './Collaboration'
export { collaborationMessages } from './collaboration-messages'
