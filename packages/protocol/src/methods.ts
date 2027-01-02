import type { z } from 'zod'
import { asset, assetLibrary, font, model } from './asset'
import { canvas, slot } from './canvas'
import { entity } from './entity'
import { history, memory } from './memory'
import { habit } from './habits'
import { series, seriesEntity, spaceSeries } from './series'
import { library } from './library'
import { events } from './events'
import { generation } from './generation'
import { media } from './operations'
import { scriptBatch } from './batch'
import { hosting, providers } from './providers'
import { proxy } from './proxy'
import { onboarding } from './onboarding'
import { pluginSummaries } from './messages'
import { plugins } from './plugins'
import { capabilities, fs, guide, preferences, runtime, skill, space } from './runtime'
import { session } from './session'
import { handOver } from './hand-over'
import { agents } from './agents'
import { work } from './work'
import { previz } from './previz'
import { timelineSnapshot } from './timeline-snapshots'
import { writing, writingWork, writingExport, text, seriesText } from './writing'
import { scene } from './scene'
import { timeline } from './timeline-patch'
import { telemetry } from './telemetry'
import { timelineComments } from './timeline-comments'
import { timelineInspect, timelineReviewImages } from './timeline-inspect'
import { comment, presence, review } from './collaboration'
import { projectPackage } from './project-package'
import { transfer } from './transfer'
import { cloud, teamInbox } from './cloud'

// Callers: ui is a UI connection; agent is a CLI carrying a runtime token (see RFC 0003 "Caller identity").
export type Caller = 'ui' | 'agent'

export type MethodSpec = {
  params: z.ZodType
  result: z.ZodType
  callers: readonly Caller[]
  summary: string
  description?: string
  command?: readonly string[]
  // Agent callers are also filtered by session role (0009); omitted means all roles are allowed.
}

const ui = ['ui'] as const
const agent = ['agent'] as const
const both = ['ui', 'agent'] as const

// 0027 step a: media library.
export const LIBRARY_METHODS = {
  'asset.versions': { ...assetLibrary.versions, callers: ui, summary: '读取素材的全部版本' },
  'asset.list': {
    ...assetLibrary.list,
    callers: both,
    command: ['asset', 'list'],
    summary: 'List the project media library',
    description: 'Page through this project\'s media (images, video and audio). Pass assetId to look up one media asset directly (including archived or unused derived assets). Each item has its name, category, tags, latest version, the nodes that use it and the settings it belongs to. category: null means uncategorized (by effective category: the asset\'s own category, otherwise that of the newest node using it). labeled: false lists only assets never labeled; usage may be used or unused; unused derived assets (extracted frames and the like) appear only with usage: unused or a query. For Agents each item carries context (titles and generation prompts of the nodes using it): label from that first and open the asset.get path only when it is not enough. The first page carries facets (category and tag counts). limit defaults to 100, at most 200; page with nextCursor.',
  },
  'asset.update': {
    ...assetLibrary.update,
    callers: ui,
    summary: '修改素材名称、类别、标签或归档',
    description: '用户修改的字段记入 userFields，此后 Agent 打标不会覆盖。confirm: true 先写入同时提交的字段，再把三项标注都标为用户确认。须携带 expectedRevision，冲突返回 revision_conflict。',
  },
  'asset.label': {
    ...assetLibrary.label,
    callers: agent,
    command: ['asset', 'label'],
    summary: 'Name, categorize and tag media in batches',
    description: 'At most 50 items per call, written in one transaction. Names are short and human-readable, never file names or hashes; use the recommended categories given in the organize task (in the user\'s language); at most 10 tags of up to 20 characters each, such as subject, place or shot size. Fields the user edited are never overwritten and come back in skippedFields: do not retry or work around them. Pass the organize task\'s runId when it gives one, so the user can undo the whole run. requestId is required; retrying the same content returns the first result.',
  },
  'library.state': { ...library.state, callers: both, command: ['library', 'state'], summary: 'Read the asset library state', description: 'Returns the library session, the number of unlabeled assets (needsViewing counts those that need looking at) and the number of pending grouping proposals.' },
  'library.setSession': { ...library.setSession, callers: ui, summary: '设置资产库负责会话' },
  'library.runStart': { ...library.runStart, callers: ui, summary: '开始一轮资产整理' },
  'library.runList': { ...library.runList, callers: ui, summary: '列出最近的整理' },
  'library.runRevert': { ...library.runRevert, callers: ui, summary: '撤销一轮整理' },
} as const satisfies Record<string, MethodSpec>

const CORE_METHODS = {
  'text.requestDelete': { ...text.requestDelete, callers: agent, command: ['text', 'request', 'delete'], summary: 'Request user approval to delete one manuscript or media node', description: 'For a non-code text, image, video or audio node, when the user asked for its deletion. Requires requestId and the current main slot expectedRevision. Creates an approval card; only a user click can authorize deletion, once. Denial, expiry (10 minutes) or any change to the node leaves it intact. Refused while the author’s own work is running on the node (canvas.author_work_pending). Never retry deletion through canvas.apply to bypass approval.' },
  'scene.propose': { ...scene.propose, callers: agent, summary: 'Propose scene changes for the author to review', description: 'Read the scene guide first. Use the current scene slot revision as baseRevision. Changes update or delete existing objects or views, or set durationS (null removes motion duration). Send content without createdBy, userTouched or still; the server records base content. Suggestions never change the scene. Requires requestId. The author accepts in the scene editor or session card.' },
  'scene.proposal.list': { ...scene.proposalList, callers: both, summary: 'List scene proposals and per-change review states' },
  'scene.proposal.resolve': { ...scene.proposalResolve, callers: ui, summary: '接受或拒绝场景修改建议' },
  'text.propose': { ...text.propose, callers: agent, command: ['text', 'propose'], summary: 'Propose anchored manuscript edits for the writer to review', description: 'Read the writing guide first. Use the current main text slot revision as baseRevision. Each find, filtered by adjacent before/after context, must match exactly once; edits cannot overlap. Suggestions never change the manuscript. Requires requestId.' },
  'text.proposal.list': { ...text.proposalList, callers: both, command: ['text', 'proposals'], summary: 'List manuscript proposals and per-edit review states' },
  'text.proposal.resolve': { ...text.proposalResolve, callers: ui, summary: '接受或拒绝文稿修改建议' },
  'series.textList': { ...seriesText.list, callers: agent, command: ['series', 'text', 'list'], summary: 'List manuscript nodes of other episodes in this series in episode order', description: 'Read-only. Excludes working documents and code. Standalone projects return an empty list.' },
  'series.textRead': { ...seriesText.read, callers: agent, command: ['series', 'text', 'read'], summary: 'Read a manuscript from another project in the same series', description: 'Read-only. Projects outside this series, working documents and code are refused.' },
  'writing.split': { ...writing.split, callers: ui, summary: '按章节拆分为系列分集', description: '逐章创建项目并复制正文。requestId 固定本轮章节快照和选择，重试跳过已成功章节并返回逐章结果。原稿始终保留。' },
  'writing.importPreview': { ...writing.importPreview, callers: ui, summary: '预览文稿导入，不修改画布' },
  'writing.createWork': { ...writingWork.createWork, callers: ui, summary: '新建作品：空白、导入文件或由文稿生成', description: 'requestId 让重试返回同一部作品。由文稿生成时只读取指定版本，原文稿不变。' },
  'writing.seriesPreview': { ...writingWork.seriesPreview, callers: ui, summary: '预览系列各集中可汇集为作品的正文，不修改任何项目' },
  'writing.chapterCreate': { ...writingWork.chapterCreate, callers: ui, summary: '在作品中新建章节' },
  'writing.chapterPromote': { ...writingWork.chapterPromote, callers: ui, summary: '把工作文档设为章节' },
  'writing.chapterUpdate': { ...writingWork.chapterUpdate, callers: ui, summary: '修改章节标题、状态或目标字数' },
  'writing.chapterMove': { ...writingWork.chapterMove, callers: ui, summary: '调整章节顺序' },
  'writing.chapterPublish': { ...writingWork.chapterPublish, callers: ui, summary: '标记或清除章节的发布版本' },
  'writing.chapterDelete': { ...writingWork.chapterDelete, callers: ui, summary: '删除章节' },
  'writing.outline': {
    ...writingWork.outline,
    callers: both,
    command: ['writing', 'outline'],
    summary: 'Read the chapter outline of this work: chapters in order with titles, status, word counts and publish markers, plus working documents',
    description: 'Read-only and body-free. Read a chapter or document body with canvas.get({ nodeIds }). Chapters accept only text.propose from Agents; write drafts and notes as working documents. In a project: without workId, lists the works the author attached to this project; with an attached workId, lists its chapters and the source copies of each in this project.',
  },
  'writing.attach': { ...writingWork.attach, callers: ui, summary: '把作品挂接到项目，项目才能改编它' },
  'writing.detach': { ...writingWork.detach, callers: ui, summary: '取消作品与项目的挂接，已有原文副本保留' },
  'writing.pinChapter': {
    ...writingWork.pinChapter,
    callers: both,
    command: ['writing', 'pin', 'chapter'],
    summary: 'Pin one revision of a chapter of an attached work into this project as a source copy',
    description: 'Creates an immutable text node holding the chapter text (a source copy) and returns its nodeId and the pinned revision. Without revision, pins the current revision of the chapter. Retrying the same requestId returns the same copy. Only works the author attached to this project; write shots with source.nodeId set to the copy. The text of a copy never changes: to adapt newer text, pin again.',
  },
  'writing.chapterRead': {
    ...writingWork.chapterRead,
    callers: both,
    command: ['writing', 'chapter', 'read'],
    summary: 'Read a chapter’s metadata and body from a work or an attached work, read-only',
    description: 'Read-only. In a work, reads a chapter of that work (workId omitted or matching). In a project, requires workId of an attached work and reads the chapter without modifying the work. Omit revision for the current text, or pass a specific revision. Refuses working documents and unattached works.',
  },
  'writing.dailyProgress': { ...writingWork.dailyProgress, callers: ui, summary: '计算今日在各章节中净增写的字数（由现有历史版本推导）' },
  'writing.sourceStatus': { ...writingWork.sourceStatus, callers: ui, summary: '列出本项目的原文副本及作品中是否有更新' },
  'writing.compare': { ...writingWork.compare, callers: ui, summary: '比较原文副本与作品中较新的章节文本，并检查分镜引文' },
  'writing.rebind': { ...writingWork.rebind, callers: ui, summary: '把分镜的原文关联移到同一章节的较新副本' },
  'writing.adaptations': { ...writingWork.adaptations, callers: ui, summary: '列出章节在各项目中的改编副本' },
  'writing.adaptTargets': { ...writingWork.adaptTargets, callers: ui, summary: '读取目标项目的会话和剧本，供“拆成分镜到…”选择' },
  'writing.export': { ...writingExport.export, callers: ui, summary: '导出章节为 Markdown、DOCX、PDF 或纯文本', description: '按章节顺序导出。文件格式返回一次性下载编号，15 分钟内有效。' },
  'writing.printView': { ...writingExport.printView, callers: ui, summary: '生成可在浏览器中打印的章节页面' },
  'writing.exportDownload': { ...writingExport.exportDownload, callers: ui, summary: '读取已生成的章节导出文件' },
  'writing.backupExport': { ...writingExport.backupExport, callers: ui, summary: '把作品备份为一个文件', description: '写入作者选择的目录，不覆盖已有文件。requestId 让重试返回同一个备份。' },
  'writing.backupList': { ...writingExport.backupList, callers: ui, summary: '列出作品的自动本地备份' },
  'writing.backupRestore': { ...writingExport.backupRestore, callers: ui, summary: '从备份文件恢复为一部新作品', description: '总是新建作品，从不覆盖已有作品。' },
  'agents.list': { ...agents.list, callers: ui, summary: '列出已注册的 Agent 及其可用状态' },
  'session.create': { ...session.create, callers: ui, summary: '创建会话' },
  'session.list': { ...session.list, callers: ui, summary: '列出会话' },
  'session.agentOptions': { ...session.agentOptions, callers: ui, summary: '列出会话可选的模型与思考强度' },
  'session.agentCommands': { ...session.agentCommands, callers: ui, summary: '列出会话支持的 Agent 原生命令' },
  'session.setAgentConfig': { ...session.setAgentConfig, callers: ui, summary: '设置会话的模型与思考强度' },
  'session.setApprovalMode': { ...session.setApprovalMode, callers: ui, summary: '设置会话的权限模式' },
  'handOver.plan': { ...handOver.plan, callers: ui, summary: '读取会话能否托管以及剩余额度' },
  'handOver.start': { ...handOver.start, callers: ui, summary: '把会话托管给 Agent，直到任务完成' },
  'handOver.end': { ...handOver.end, callers: ui, summary: '结束托管' },
  'handOver.report': { ...handOver.report, callers: ui, summary: '读取托管报告' },
  'session.rename': { ...session.rename, callers: ui, summary: '手动重命名会话' },
  'session.resetTitle': { ...session.resetTitle, callers: ui, summary: '恢复会话自动命名' },
  'session.setTitle': {
    ...session.setTitle,
    callers: agent,
    command: ['session', 'set', 'title'],
    summary: 'Set a short title for the current session',
    description: 'Names the session associated with the token for the current task. The trimmed title is 1–24 characters. Available only during an active turn; does not accept sessionId. If the user has named the session, returns applied: false, reason: user_named and the current title; preserve that title. An identical title causes no write or event. Requires requestId: identical retries return the first result; different content returns idempotency_conflict.',
  },
  'session.sendMessage': { ...session.sendMessage, callers: ui, summary: '发送消息' },
  'session.compact': { ...session.compact, callers: ui, summary: '压缩会话上下文' },
  'session.stop': { ...session.stop, callers: ui, summary: '停止回合' },
  'session.sendNow': { ...session.sendNow, callers: ui, summary: '停止当前回合并立即发送排队消息' },
  'session.respondApproval': { ...session.respondApproval, callers: ui, summary: '审批 Agent 操作' },
  'session.resumeQueue': { ...session.resumeQueue, callers: ui, summary: '恢复队列' },
  'session.clearQueue': { ...session.clearQueue, callers: ui, summary: '清空用户排队的消息' },
  'session.retryMessage': { ...session.retryMessage, callers: ui, summary: '重试消息' },
  'session.getTranscript': { ...session.getTranscript, callers: ui, summary: '读取会话记录' },
  'generation.submit': {
    ...generation.submit,
    callers: both,
    command: ['gen', 'submit'],
    summary: 'Submit image, video or audio generation',
    description: 'Agents and the UI can submit generation jobs in the current space and receive a queue receipt. Each input is { slotId, revision? } or { assetVersionId } (an asset version of this project); setting refs can be passed directly as asset-version inputs, and image numbers follow the combined input order. Video inputs are accepted when the chosen model declares referenceInputs.video in providers.list; videoReferences must be ready only for models whose referenceInputs.video.requiresHosting is true. Follow the model’s referenceInputs limits. Inputs in the turn snapshot use snapshot revisions; other inputs are fixed to the specified revision or the current revision at submission, never refreshed during execution. Each outputIndex has at most one target. A target without expectedRevision uses its current revision; a new binding replaces the previous request’s eligibility for automatic writeback. Without targets, or with new_node targets, creates an empty result node per output at submission beside the first input node (or nearNodeId), or in the results area if there are no inputs; the receipt names each node and its main slot, the output fills that slot, and cancelling removes a result node that is still empty. Requires requestId: identical retries return the first result; different content returns idempotency_conflict. Use generation.get for execution and writeback results. operation defaults to generate, which requires a prompt. Other operations, such as image.upscale, process the first input; read the model’s operationSpecs in providers.list for their settings schema and prompt rule (none, optional or required), with no settings or prompt allowed when a spec is absent. The chosen model has to list the operation in providers.list; unsupported operations are rejected before quota is reserved. New result nodes appear beside the source node.',
  },
  'generation.cancel': { ...generation.cancel, callers: both, command: ['gen', 'cancel'], summary: 'Cancel a generation job', description: 'Agents can cancel only jobs from their own session. Cancellation does not imply no charge: when providerCancelled is false, the external service may still charge.' },
  'generation.recheck': { ...generation.recheck, callers: both, command: ['gen', 'recheck'], summary: 'Recheck a generation job with an unknown result', description: 'Available only for unknown jobs with recheckable: true. Continues polling the original external job and writing back its results, without resubmitting or incurring new charges. Agents can act only on jobs from their own session.' },
  'generation.regenerate': { ...generation.regenerate, callers: both, command: ['gen', 'regenerate'], summary: 'Generate again with the original references and settings', description: 'Submits a new job that repeats a finished job of this project: the same service, model, parameters, prompt and pinned reference versions in the same order. A slot’s source.jobId in canvas.get names the job behind its content. Without targetNodeId the result goes to the original targets as a new version; targetNodeId sends one result to that node. It is a new paid submission within the Agent daily limit. Agents cannot repeat an unknown job, which may already have been charged. To change the prompt or anything else, pass references.used from generation.get to generation.submit instead. Requires requestId: identical retries return the first result.' },
  'generation.usage': { ...generation.usage, callers: ui, summary: '读取今日生成用量' },
  'generation.get': {
    ...generation.get,
    callers: both,
    command: ['gen', 'get'],
    summary: 'Read generation status and outputs',
    description: 'Reads job status, outputs and writeback results. references lists the reference media the job really used, in order, with the setting each came from (automatic marks those the server added), the setting images dropped at the model limit, and the shot’s settings without a reference image. waitMs waits for a status change, up to 30000 ms; call again to keep waiting. Disconnecting the tool does not cancel the job.',
  },
  'providers.list': {
    ...providers.list,
    callers: both,
    summary: 'List generation providers and models',
    description: 'Returns generation providers, model IDs and names, media types, parameter JSON Schemas with defaults, enums and descriptions, key configuration status and default models. Never returns keys. Read this before generation, and choose a configured provider and model for the media type rather than guessing model IDs. A model’s operations lists supported generation operations; when absent, only generate is supported. referenceInputs lists model-specific image, video and audio reference limits. docs links the vendor’s official prompt guide and API reference for the model; open them before writing its first prompt. videoReferences is ready only when media hosting is configured with a secret; it matters only for models whose referenceInputs.video.requiresHosting is true, where hosting_required means the author must configure Media hosting in settings before using video references. Hosting details are never returned.',
  },
  'providers.update': {
    ...providers.update,
    callers: ui,
    summary: '替换生成服务配置',
    description: '整体替换全局服务配置及默认模型，配置文件为事实来源。此接口不接受 requestId，不写空间幂等表；重复写入相同配置具有相同效果。密钥通过 providers.setKey 单独写入系统 Keychain。',
  },
  'providers.setKey': {
    ...providers.setKey,
    callers: ui,
    summary: '设置生成服务密钥',
    description: '仅界面可将密钥写入系统 Keychain；不接受 requestId，不经空间幂等表或日志持久化，不返回密钥。',
  },
  'providers.clearKey': {
    ...providers.clearKey,
    callers: ui,
    summary: '清除生成服务密钥',
    description: '仅界面可从系统 Keychain 清除密钥；不接受 requestId，不经空间幂等表，不返回密钥。',
  },
  'providers.test': {
    ...providers.test,
    callers: ui,
    summary: '测试已保存的生成服务连接',
    description: '使用已保存的密钥读取生成服务的模型接口，不提交生成请求。失败时返回经过清理的诊断原因。',
  },
  'hosting.get': { ...hosting.get, callers: ui, summary: '读取媒体托管配置', description: '返回非敏感托管配置（未配置时为 null）及 hasSecret，不返回密钥或签名链接。' },
  'hosting.update': { ...hosting.update, callers: ui, summary: '替换媒体托管配置', description: '保存非敏感托管配置，config 为 null 时移除配置。密钥通过 hosting.setSecret 单独写入系统凭据存储；不接受 requestId，不经空间幂等表。' },
  'hosting.setSecret': { ...hosting.setSecret, callers: ui, summary: '设置媒体托管密钥', description: '仅界面可将托管密钥写入系统凭据存储；不接受 requestId，不经空间幂等表或日志持久化，结果及错误均不返回密钥。' },
  'hosting.clearSecret': { ...hosting.clearSecret, callers: ui, summary: '清除媒体托管密钥', description: '仅界面可从系统凭据存储清除托管密钥；不接受 requestId，不经空间幂等表，不返回密钥。' },
  'hosting.test': { ...hosting.test, callers: ui, summary: '测试媒体托管连接', description: '上传 1 KB 测试对象，通过签名链接读取后删除。失败时仅返回失败步骤及原因，不返回密钥或签名链接。' },
  'proxy.get': { ...proxy.get, callers: ui, summary: '读取出站代理设置', description: '返回全局代理及各生成服务、媒体托管的代理模式与规范化地址（scheme、主机、端口）和 hasSecret；不返回代理用户名、密码或启动环境中的代理值。' },
  'proxy.update': { ...proxy.update, callers: ui, summary: '设置出站代理', description: '设置全局或单个服务的代理模式：inherit 跟随全局代理再跟随启动环境，direct 强制直连，custom 使用该服务自己的 http:// 或 https:// 代理。凭据可随地址一次提交（地址中的 user:password@ 或 credentials 参数，二者不可同时使用），存入系统凭据存储并绑定该 origin，配置只保存 origin；更换代理主机或改为非 custom 时清除旧凭据。不接受 requestId，不经空间幂等表或日志持久化。' },
  'proxy.setSecret': { ...proxy.setSecret, callers: ui, summary: '设置代理凭据', description: '仅界面可将代理用户名和密码写入系统凭据存储，作用域须已有代理地址，且 origin 须与已保存地址一致，否则返回 proxy.origin_changed；结果及错误均不返回凭据。' },
  'proxy.clearSecret': { ...proxy.clearSecret, callers: ui, summary: '清除代理凭据', description: '仅界面可从系统凭据存储清除该作用域的代理凭据，不返回凭据。' },
  'canvas.apply': {
    ...canvas.apply,
    callers: both,
    summary: 'Apply a batch of canvas changes',
    description: 'Executes canvas operations in one transaction: all succeed or none take effect. Read slots before content edits and supply expectedRevision; layout edits need no revision condition. Any revision conflict rejects the whole batch with revision_conflict and the conflicting slots’ current revisions. Within the batch, tempId refers to a newly created node and tempId:main to its slot. node.create.inputNodeIds and node.setInputs declare reference inputs for generation nodes or source nodes for an artifact, such as scripts, code, characters or scenes. These appear as canvas edges; inputs are deduplicated, exclude the node itself, refer to undeleted nodes, support earlier tempIds and require no expectedRevision. node.create may omit x, y, w and h: the server chooses a non-overlapping position and default dimensions for the type. Agent nodes with supplied positions that overlap existing nodes move to nearby free space; placements reports final positions. category is free text, such as character, scene, prop, shot or storyboard, for organizing the canvas. purpose: working marks text, script and timeline working documents such as discussions, plans or drafts, hidden on the canvas by default; deliverables use the default artifact. Agents cannot create media nodes (image, video or audio) with purpose: working or change existing media from artifact to working: the whole batch is refused with forbidden (canvas.working_media_forbidden). Setting working on media that is already working is allowed. Identical retries replay their first result before this permission check. Leave purpose unset (artifact) for media. Only the author can mark media as working. format selects plain, markdown or code display for text nodes. node.setMeta updates these three fields. Deleting a node does not cancel generation jobs. Agents may add a version to any media node, but cannot delete or empty one that is the author’s (canvas.media_delete_protected, canvas.media_clear_protected): a node the author made, restored or chose a version in, or whose origin is unknown. Nor can they write to or delete a node while the author’s own generation, crop, trim or speed change is running on it, or delete or empty one the author is splitting or extracting from (canvas.author_work_pending). A script node’s main slot holds a storyboard document: script.replace writes the whole document with expectedRevision, shots and assets reference each other by tempId, and the server assigns id and rev. script.patch edits rows; update and delete require that row’s current rev, and different rows do not conflict. Cells reference assets with {{asset:<asset id>}}. node.setMeta.shot associates a generation node with a shot; the newest linked node is the one batches use. When the author set the picture for a shot, a batch that would unlink it, link a newer node in its place or change which picture the previz panels offer it is refused (canvas.shot_protected): add a version to that node instead. A timeline node’s main slot holds an editing document. node.create accepts content.timelineFrom: node IDs in the given order, placing videos and images in the video track and audio in the first audio track, with durations read by the server. An image entry may be {nodeId, durationMs} for a duration of 500–30000 ms, default 3000. timeline.set replaces the whole document with expectedRevision: read, modify, then write back. timeline.patch applies 1–100 ops (clip.insert, clip.split, clip.trim, clip.delete, clip.update, clip.move, transition.set, track.add, track.update, track.delete, text.add, text.update, text.delete, output.set) in order to the current document with expectedRevision and writes one revision; the whole patch is refused if any op or the resulting document is invalid, with a zero-based opIndex in the error params when available. Dry-run either with timeline.validate first. Clips lock media versions with source.nodeId and source.assetVersionId and can reference only this project’s assets. Limits are one main video track, two overlay tracks, four audio tracks and two text tracks. Main video clips start at 0 and overlap only by their transitions. Clips on each other track cannot overlap. The server synchronizes node input edges from clips. Requires requestId; identical retries return the first result.',
  },
  'canvas.undo': { ...canvas.undo, callers: ui, summary: '撤销画布操作', description: '撤销最近的用户画布批次，整步原子执行。内容被其他调用方修改或节点被删除时返回 revision_conflict，不跳过冲突条目。须携带 requestId。' },
  'canvas.redo': { ...canvas.redo, callers: ui, summary: '重做画布操作', description: '重做最近撤销的用户画布批次，新用户操作清空重做栈。冲突时整步拒绝。须携带 requestId。' },
  // C019 §7.3: hosted projects only; local studiod has no agent history and answers nothing / an empty list.
  'canvas.revertOperation': { ...canvas.revertOperation, callers: ui, summary: '撤回 Agent 的一次画布修改', description: '撤回经授权写入的一次 Agent 操作，整步原子执行，撤回记入当前编辑者的撤销栈。内容已被他人修改、节点被引用或新增了插槽时返回 revision_conflict（canvas.history_conflict），不做任何修改；已撤回或已超出可撤回记录时返回 nothing。须携带 requestId。' },
  'canvas.agentOperations': { ...canvas.agentOperations, callers: ui, summary: '列出可撤回的 Agent 画布修改' },
  'canvas.organize': { ...canvas.organize, callers: ui, summary: '整理画布', description: '按类别、剧本、原地或自定义命名分组整理画布，整步原子执行并可一次撤销。服务端在写事务内用同一规划器重新计算，planDigest 与预览不一致时返回 revision_conflict（canvas.organize_plan_changed），界面重新预览；超过 1000 个节点返回 invalid_params（canvas.organize_too_large）；没有可整理的内容返回 invalid_params（canvas.organize_nothing）。只改位置、尺寸、框和整理后为空的框，不改内容与类别。须携带 requestId。' },
  'canvas.organize.preview': { ...canvas.organizePreview, callers: ui, summary: '预览本地画布按创作阶段整理的结果' },
  'canvas.frame.release': { ...canvas.frameRelease, callers: ui, summary: '解散单个画框并保留内容' },
  'canvas.organize.propose': { ...canvas.organizePropose, callers: agent, summary: 'Suggest organizing canvas nodes; the author previews and decides',
    description: 'You cannot move or resize existing nodes (canvas.layout_protected); suggest an organize instead. mode: groups (ordered named frames from groups: [{ title, nodeIds }]; preserves exact group and member order without rewriting node.category, and the author can edit titles, order or membership before applying), category (frames by existing node.category; set category with node.setMeta first if you want semantic frames), script (frames per script, rows by shot, columns by role) or inPlace (a grid in existing frames or open canvas, at least two nodeIds; creates no frames or headings, ignores nodeIds order and keeps current spatial reading order). Omit nodeIds for whole-canvas category or script organize; an explicit nodeIds or groups list fixes scope and excludes nodes added later. reason is display-only prose (one sentence the author sees) and does not affect grouping, titles or order. Propose at most once per finished batch of results, and only when the area is visibly disordered. A new proposal from this session replaces its pending one. Nothing moves until the author applies it, and you are not told when they do. Requires requestId.' },
  'canvas.organize.proposals': { ...canvas.organizeProposals, callers: both, summary: 'List organize suggestions and their states' },
  'canvas.organize.resolve': { ...canvas.organizeResolve, callers: ui, summary: '应用或忽略整理建议' },
  'canvas.get': {
    ...canvas.get,
    callers: both,
    summary: 'Read canvas nodes and slots',
    description: 'Reads the current canvas in the caller’s space, optionally filtered by nodeIds. Node inputs are returned only when undeleted reference inputs exist, in their configured order. Agents may use snapshot: "turn" for the fixed turn snapshot: content uses snapshot revisions, while layout and reference inputs use current values. Read the slot’s current revision before editing content.',
  },
  'asset.get': {
    ...asset.get,
    callers: both,
    summary: 'Read an asset version',
    description: 'Returns asset version metadata and a controlled access URL issued by the server for assetVersionId. Only assets in the caller’s space are accessible.',
  },
  'asset.import': {
    ...asset.import,
    callers: ui,
    summary: '导入本机文件为素材',
    description: '把本机的图片、视频或音频文件登记为空间素材，返回素材版本。不放上画布，需要时再用 canvas.apply 新建节点。须携带 requestId，同内容重试返回首次结果。',
  },
  'asset.importFile': {
    ...asset.importFile,
    callers: agent,
    command: ['asset', 'import', 'file'],
    summary: 'Import a working-directory file as an asset',
    description: 'Registers an image, video or audio file in the current session’s working directory or the project assets directory as a space asset. The path is absolute and stays within those directories after resolving symlinks. File size is limited to 2 GiB. Use canvas.apply to place the returned asset version on the canvas. Requires requestId; identical retries return the first result.',
  },
  'asset.resolvePaths': {
    ...asset.resolvePaths,
    callers: ui,
    summary: '把 Agent 查看过的图像路径解析为素材',
    description: '把本机绝对路径映射为本空间的素材版本。路径解析符号链接后须是本空间 blob 目录中的文件，否则（包括文件不存在）返回 null。结果保持输入顺序，不读取也不返回文件内容。带 sessionId 时，未登记、且是该会话 Agent 查看过（记录在其对话记录中，任意位置）或解析后位于该会话项目目录或工作目录内的 PNG、JPEG、WebP、GIF 图片在 local 中返回不透明句柄，供只读显示和导入。',
  },
  'asset.localImage': {
    ...asset.localImage,
    callers: ui,
    summary: '本机 Web 服务读取只读图片句柄',
    description: '重新检查句柄：查看过的路径仍须在该会话的对话记录中，其余文件解析后仍须在该会话项目目录或工作目录内；且须解析为同一文件、是普通文件且不超过大小上限。返回路径和文件身份，供本机 Web 服务比对实际打开的文件。句柄无效或过期返回 not_found。',
  },
  'asset.importLocal': {
    ...asset.importLocal,
    callers: ui,
    summary: '把只读图片句柄导入素材库',
    description: '重新检查句柄并读取文件快照，按内容确认是 PNG、JPEG、WebP 或 GIF 后登记为素材版本。须携带 requestId；同一 requestId 重试返回首次结果，内容已在素材库（未归档）时直接返回该版本，不重复登记。',
  },
  'asset.extractFrames': {
    ...asset.extractFrames,
    callers: both,
    command: ['asset', 'frames'],
    summary: 'Extract video frames',
    description: 'Extracts count frames (default 6, at most 16) at evenly spaced segment midpoints, or at explicit atMs timestamps (at most 200). count and atMs are mutually exclusive. Timestamps must be before the video end. Registers image assets and returns timestamps and local paths. Does not place frames on the canvas. Requires requestId; identical retries return the first result.',
  },
  'previz.extractBlockout': { ...previz.extractBlockout, callers: ui, summary: '把白模画面写入画格' },
  'media.process': {
    ...media.process,
    callers: both,
    summary: 'Process node media locally: crop, split, trim, extract frames or audio, change speed, or export a timeline',
    description: 'Processes the asset in a node’s current slot locally with ffmpeg, without generation services or charges. image.crop, video.trim, audio.trim and audio.speed write a new version of the same node. image.gridSplit, video.frame, video.extractAudio and audio.split create nodes beside the source with input edges to it, leaving the source unchanged. timeline.export creates a video node from a timeline, or an audio node if it has only audio tracks. It exports the version identified by expectedRevision; later timeline edits cause no conflict. The new node’s exportOf records the source timeline and revision, plus the range for a partial export, which never counts as the export of the whole revision. Prefer this method for cropping, trimming and splitting instead of submitting generation jobs. Requires expectedRevision: read before writing. In-place operations check the slot revision again at writeback, so a content change in between fails with revision_conflict; renaming, moving or resizing the node does not. Splits and extractions work on the submitted version and only need the source node to still hold media when they finish. Returns a task, directly as succeeded if completed within waitMs; otherwise poll media.get. Each task is limited to 30 minutes. Requires requestId; identical retries return the same task. video.exportMov is UI-only, produces a temporary download without canvas changes, and is forbidden to Agents. Operation params: image.crop {x, y, w, h} in integer source pixels; image.gridSplit {rows, cols}, each 2–3; video.trim and audio.trim {startMs, endMs}; video.frame {atMs}; video.extractAudio {}; audio.split {pointsMs}, 1–20 strictly increasing cut points in milliseconds; audio.speed {rate}, one of 0.5, 0.75, 1.25, 1.5, 1.75, 2; timeline.export {range?: {startMs, endMs}, audioOnly?, quality?}, all optional, and {} keeps the default video export of the whole timeline. The optional range exports only that window of the timeline in integer milliseconds (startMs < endMs <= the timeline duration, else timeline.range_outside) and the result starts at 0. audioOnly: true writes an M4A audio node with the timeline’s mixed sound even when it has pictures (a timeline without sound gives a silent track). quality is draft, standard (default) or high and only changes video encoding: draft is faster and smaller, high is larger. Both combine with range. Timeline export requires ffmpeg 7 or newer; a recognized older release fails the task with error.code media.ffmpeg_version_unsupported and a message naming the found version and requirement. Unrecognized build versions are allowed to run.',
  },
  'media.cancel': { ...media.cancel, callers: ui, summary: '取消本机 MOV 导出、时间线导出或可编辑时间线导出', description: 'Cancels a queued or running MOV export, timeline export or editable timeline export and stops ffmpeg. Idempotent: a task that already finished is returned unchanged. A cancelled task fails with error.code media.cancelled and writes nothing to the canvas.' },
  // RFC 0058 1.4: writes an OTIO (later FCPXML) bundle into a folder the author picks; never visible to Agents
  'timeline.exportInterchange': { ...media.exportInterchange, callers: ui, summary: '导出可编辑时间线（OTIO / FCPXML）' },
  'media.dismiss': { ...media.dismiss, callers: ui, summary: '关闭本机 MOV 导出并移除文件' },
  'media.exportDownload': { ...media.exportDownload, callers: ui, summary: '读取已完成的本机 MOV 导出文件' },
  'media.get': {
    ...media.get,
    callers: both,
    summary: 'Read a local media processing task',
    description: 'Reads the status, progress and outputs of a media.process task. waitMs waits for a status change, up to 30000 ms; call again to keep waiting. A finished timeline.export task carries qcReport when its output could be measured: loudness, true peak, black and frozen spans, oversized captions and short track gaps.',
  },
  'script.batch.plan': {
    ...scriptBatch.plan,
    callers: both,
    summary: 'Estimate a script generation batch',
    description: 'Read-only estimate of batch shot images (media: frames, including first frames and end frames for shots with endState) or videos (media: video). Returns job count, model, billing status, today’s quota use, and counts of shots with stale prompts, missing asset reference images or missing first frames. Creates no nodes and submits no jobs.',
  },
  'script.batch.start': {
    ...scriptBatch.start,
    callers: both,
    summary: 'Start a script generation batch',
    description: 'Generates shot images or videos from a storyboard as a server-managed batch that survives page closure and restarts. Agent requests enter pending_approval without submitting any jobs and must wait for user approval in the approval card. Rejection yields rejected; no response within 24 hours yields expired. No parameter bypasses approval. During a hand-over the batch starts at once instead, leaves out shots already requested in it and shots whose picture or clip the author set (listed in leftAlone; do not replace those another way), and is refused as a whole when it does not fit the author’s limit. Approved batches count toward the daily total, but not the agent daily limit. Use script.batch.get to wait for results. By default, the first frame of a continuous shot references the previous shot’s frame image. Shots in strictShotIds instead wait for the previous shot’s video to finish and extract its last frame. Requires requestId; retries do not duplicate submissions or charges.',
  },
  'script.batch.get': {
    ...scriptBatch.get,
    callers: both,
    summary: 'Read a script generation batch',
    description: 'Reads batch status, each step’s status for each shot, and output nodes. waitMs waits for a status change, up to 30000 ms.',
  },
  'script.batch.list': { ...scriptBatch.list, callers: both, summary: 'List script generation batches', description: 'Lists batches in the project, optionally filtered by script node. activeOnly returns only unfinished batches.' },
  'script.batch.approve': { ...scriptBatch.approve, callers: ui, summary: '批准 Agent 发起的批量生成' },
  'script.batch.reject': { ...scriptBatch.reject, callers: ui, summary: '拒绝 Agent 发起的批量生成' },
  'script.batch.cancel': {
    ...scriptBatch.cancel,
    callers: both,
    summary: 'Cancel a script generation batch',
    description: 'Agents can cancel only batches started by their own session. Already submitted jobs follow normal cancellation rules. Cancellation does not imply no charge; report providerCancelled honestly.',
  },
  'script.batch.resume': { ...scriptBatch.resume, callers: ui, summary: '继续因额度暂停的批量生成' },
  'media.analyze': {
    ...media.analyze,
    callers: both,
    summary: 'Find silences, beats, timed speech or shots in audio or video',
    description: 'Read source milliseconds from an audio or video slot. Pin assetVersionId for a timeline clip. audio.silence returns split points and intervals (minSilenceMs 500, thresholdDb -35). audio.beats and speech.transcript take range and cursor, plus language for speech only. Pass nextCursor as cursor for another page. Speech reuses cached text or runs locally for up to ten minutes. video.shots takes range, cursor and keyframes (true adds a local image path per shot); it returns shots with black, blur and shake measures, flags against the stated reference values and existing labels. On pending, repeat with positive waitMs (default 20000). No edits or charges.',
  },
  'media.labelShots': {
    ...media.labelShots,
    callers: both,
    summary: 'Write time-ranged shot descriptions on a video version',
    description: 'Ops apply in order, all or none, in source milliseconds. Describe what is visible, not whether it is good. The author sees and can edit labels. You cannot change, delete or overlap a label with editedBy user (media.label_author_owned), or add over an existing one (media.label_overlap); update that label instead. Read labels and revisions with media_analyze video.shots.',
  },
  'media.shotLabels': { ...media.shotLabels, callers: ui, summary: '读取视频素材的镜头描述' },
  'media.search': {
    ...media.search,
    callers: both,
    summary: 'Search transcripts, shot labels and timeline captions',
    description: 'Case-insensitive text search in this project. transcript and label hits are in source milliseconds with the nodeId, slotId and assetVersionId to cut from; caption hits are in sequence milliseconds of the current timeline. Only text already transcribed or labelled is found, so no hits does not prove absence.',
  },
  'media.transcribe': { ...media.transcribe, callers: ui, summary: '转写片段语音（含逐词时间）' },
  'media.transcribeEngines': { ...media.transcribeEngines, callers: ui, summary: '查询可用的语音转写引擎' },
  'media.preview': { ...media.preview, callers: ui, summary: '读取媒体波形、缩略图条、视频封面和节拍' },
  'media.scrub': { ...media.scrub, callers: ui, summary: '读取或排队时间线拖动用的低清代理' },
  'media.scrubFile': { ...media.scrubFile, callers: ui, summary: '本机网页宿主读取拖动代理文件' },
  // RFC 0058 2.4: relinking changes the author's cut and reads the author's disk, so none of it is offered to Agents
  'media.sourceStatus': { ...media.sourceStatus, callers: ui, summary: '检查剪辑素材文件是否在线' },
  'media.relinkScan': { ...media.relinkScan, callers: ui, summary: '为离线素材查找可替换的文件' },
  'media.restoreSource': { ...media.restoreSource, callers: ui, summary: '用内容相同的文件恢复离线素材' },
  'media.proxyStatus': { ...media.proxyStatus, callers: ui, summary: '读取素材的预览代理状态' },
  'media.proxyClear': { ...media.proxyClear, callers: ui, summary: '清除预览代理文件' },
  'timeline.inspect': {
    ...timelineInspect,
    callers: agent,
    summary: 'Inspect composite frames, a contact sheet or the final audio mix',
    description: 'Choose one source: nodeId and slotId (optional revision), snapshotId, or an unsaved doc. Use sequence milliseconds. Inspection is frame-accurate. Fast exports (stream copy) allow out points within 50 ms of the source end. Cut offsets can accumulate. frames requires atMs, keeps duplicates and returns local image paths. sheet takes count (default 12) and returns a labelled image path. audio measures the export mix and accepts silence settings. Range applies only to sheet and audio and defaults to the whole timeline. On pending, repeat with the resolved revision and positive waitMs (default 20000). Zero may keep returning pending.',
  },
  'timeline.validate': {
    ...timeline.validate,
    callers: both,
    summary: 'Dry-run a timeline document or patch without writing or rendering',
    description: 'This read-only check never runs ffmpeg. Pass doc for a full timeline.set candidate or slotId and ops for a timeline.patch preview. Include expectedRevision to detect stale edits (timeline.revision_conflict). Use the same linkCaptions setting for both calls. The response includes valid, writable, issues, the current slot revision when available and a summary of duration and clip counts for a parsed document. Each issue carries severity, stage (write or export), code, message and where available a path, zero-based opIndex, clipId and trackId. Write errors block saving. Export errors include missing local files or fonts and zero duration. Warnings such as a deleted source node with a pinned version block neither. returnDoc: true includes the writable document with provisional generated IDs. Stream and filter availability still require export.',
  },
  'timeline.propose': { ...timeline.propose, callers: agent, summary: 'Propose a whole timeline candidate for the author to review', description: 'Read the timeline guide first. Use when timeline_validate reports reviewRequired. Pass the same doc or ops you validated and the slot current revision as baseRevision. A newer proposal from this session replaces its pending proposal. Proposals never change the timeline. The author decides whether to accept it.' },
  // RFC 0058 2.6: local review notes. Agents read and cite them; writing, resolving and deleting are the author's
  'timeline.comment.list': {
    ...timelineComments.list, callers: both, summary: 'Read the author’s timed review comments on a timeline',
    description: 'Open comments in time order, in sequence milliseconds; includeResolved adds resolved ones. If contentRevision is below revision, the cut may have changed since: inspect contentRevision to see what the author meant. Only the author writes or resolves comments. Name the ones you address in timeline_propose commentThreadIds. Pass nextCursor as cursor for more.',
  },
  'timeline.comment.create': { ...timelineComments.create, callers: ui, summary: '在剪辑时间点或范围添加批注' },
  'timeline.comment.edit': { ...timelineComments.edit, callers: ui, summary: '修改剪辑批注' },
  'timeline.comment.setResolved': { ...timelineComments.setResolved, callers: ui, summary: '解决或重新打开剪辑批注' },
  'timeline.comment.delete': { ...timelineComments.delete, callers: ui, summary: '删除剪辑批注' },
  'timeline.proposal.list': { ...timeline.proposalList, callers: ui, summary: '列出剪辑审阅提案' },
  'timeline.proposal.get': { ...timeline.proposalGet, callers: ui, summary: '读取剪辑审阅提案' },
  'timeline.proposal.resolve': { ...timeline.proposalResolve, callers: ui, summary: '接受或拒绝剪辑提案' },
  'timeline.agentEdits': { ...timeline.agentEdits, callers: ui, summary: '列出 Agent 剪辑修改' },
  'timeline.hideAgentEdit': { ...timeline.hideAgentEdit, callers: ui, summary: '收起 Agent 剪辑修改卡片' },
  'timeline.revertAgentEdit': { ...timeline.revertAgentEdit, callers: ui, summary: '撤销 Agent 剪辑修改' },
  'timeline.reviewImages': { ...timelineReviewImages, callers: ui, summary: '渲染剪辑审阅图片' },
  'font.list': {
    ...font.list,
    callers: both,
    command: ['font', 'list'],
    summary: 'List fonts available for timeline text',
    description: 'Returns built-in fonts and this project’s font assets. Use the returned font value ({ builtin } or { assetVersionId }) for timeline text style.font. Import project fonts from .ttf or .otf files with asset.importFile.',
  },
  'model.list': { ...model.list, callers: ui, summary: '列出项目中每个模型素材的最新版本' },
  'work.list': {
    ...work.list,
    callers: both,
    command: ['work', 'list'],
    summary: 'List work items',
    description: 'Lists project work items with status, session summaries, unread counts and unresolved message counts. Agents can see their own work item and direct children. scope: all and spaceId are UI-only.',
  },
  'work.inbox': { ...work.inbox, callers: ui, summary: '读取跨项目收件箱' },
  'work.get': {
    ...work.get,
    callers: both,
    command: ['work', 'get'],
    summary: 'Read work item details and message history',
    description: 'Without workItemId, reads the caller’s own work item. Agents can read their own work item and direct children. Messages paginate in reverse chronological order; beforeCreatedAt is an exclusive cursor.',
  },
  'work.create': { ...work.create, callers: ui, summary: '新建工作项' },
  'work.dispatch': {
    ...work.dispatch,
    callers: both,
    command: ['work', 'dispatch'],
    summary: 'Dispatch a child work item',
    description: 'Any session in a root work item can dispatch a child work item and agent session. Set model, effort or service tier only when the author asked for it, a saved delegation working habit says so, or a skill or workflow the author wrote says so; otherwise omit agentConfig. Read work.agentOptions for exact ids and confirm agentConfig through work.get. Child reports are delivered automatically and wake a new turn, so polling is unnecessary. Child agents cannot see the parent’s chat history; include goals, reference node IDs, deliverables and acceptance criteria in brief. activate: true activates immediately. When the project reaches its run limit, queued: true leaves the item in todo awaiting a slot; do not retry. Only one level of dispatch is supported: child work items cannot dispatch children and should report to their parent. Requires requestId; identical retries return the first result.',
  },
  'work.agentOptions': {
    ...work.agentOptions, callers: both, command: ['work', 'agent', 'options'],
    summary: 'List an Agent kind’s models, efforts and service tiers',
    description: 'Returns the same per-kind model catalog as session.agentOptions. Set model, effort or service tier only when the author asked for it, a saved delegation working habit says so, or a skill or workflow the author wrote says so; otherwise omit agentConfig when dispatching. Use exact ids; if a name is ambiguous or absent, show the author the options instead of guessing.',
  },
  'work.setAgentConfig': {
    ...work.setAgentConfig, callers: agent, command: ['work', 'set', 'agent', 'config'],
    summary: 'Set a direct child’s main session model, effort and service tier',
    description: 'Sets the first unarchived session of a direct child, effective next turn. Self, siblings and grandchildren are forbidden. Set model, effort or service tier only when the author asked for it, a saved delegation working habit says so, or a skill or workflow the author wrote says so; otherwise omit agentConfig when dispatching and leave existing settings unchanged. Read work.agentOptions for exact ids and confirm agentConfig through work.get. Null uses Agent defaults; requires requestId and identical retries return the first result.',
  },
  'work.activate': {
    ...work.activate,
    callers: both,
    command: ['work', 'activate'],
    summary: 'Activate a todo work item',
    description: 'Moves the caller’s own todo child work item to in_progress, creating a session and delivering brief if none exists. When the project reaches its run limit, queued: true waits for a slot. An incompatible status returns invalid_transition with the current status. Requires requestId.',
  },
  'work.recall': {
    ...work.recall,
    callers: both,
    command: ['work', 'recall'],
    summary: 'Recall a work item',
    description: 'Stops the agent’s current turn and cancels unfinished generation jobs for the work item. When providerCancelled is false, the external service may still charge. Returns the item to todo, preserving outputs and history, and resolves outstanding questions. For a queued todo item, cancels its queue entry. Agents can recall only their own direct children. Requires requestId.',
  },
  'work.deletePlan': { ...work.deletePlan, callers: ui, summary: '读取删除工作项的影响' },
  'work.requestDelete': { ...work.requestDelete, callers: agent, command: ['work', 'request', 'delete'], summary: 'Request user approval to delete direct child work items', description: 'Only a root workspace with an active turn can request cleanup of 1 to 20 live direct children. Requires requestId and unique workItemIds. Creates one approval card with deletion consequences; only the user can approve once. Never initiate cleanup without the author asking. Tell the author a card is waiting, then end the turn without polling. Canvas content stays. Learn the outcome with work_list on a later turn.' },
  'work.delete': { ...work.delete, callers: ui, summary: '停止并删除工作项及其子项' },
  'work.move': { ...work.move, callers: ui, summary: '把工作项移到任意状态' },
  'work.reparent': { ...work.reparent, callers: ui, summary: '把工作项挪到另一个根工作项下或变回根' },
  'work.reopen': { ...work.reopen, callers: ui, summary: '重开已完成的工作项' },
  'work.submitReview': { ...work.submitReview, callers: ui, summary: '手动送审' },
  'work.report': {
    ...work.report,
    callers: agent,
    command: ['work', 'report'],
    summary: 'Report to the parent workspace and user',
    description: 'An agent with a parent reports progress on its own work item. done reports completion with output details and refs (node IDs), moves the item to in_review, then leaves the agent idle awaiting review. Use question, blocked or escalation when a decision is needed or progress is blocked; these also notify the user. Replies arrive as new messages, so do not poll while waiting. Reporting done on a parent whose children are not all done returns invalid_transition. Requires requestId.',
  },
  'work.reply': {
    ...work.reply,
    callers: both,
    command: ['work', 'reply'],
    summary: 'Reply to a work message',
    description: 'Acts only on the caller’s own child work items. With replyTo, answers a child’s question, blocked or escalation message. If the user has already replied, returns already_resolved with the first reply; avoid answering twice and send any follow-up without replyTo. Without replyTo, delivers a follow-up to the child’s main session. Requires requestId.',
  },
  'work.review': {
    ...work.review,
    callers: both,
    command: ['work', 'review'],
    summary: 'Review a work item awaiting review',
    description: 'Agents can review only their own child work items configured for parent review; otherwise returns forbidden. approve moves the item to done. reject requires feedback describing the changes needed, moves the item to in_progress and delivers feedback to the child’s main session. Requires requestId. Pass expectedRevision from the work_get you reviewed: the review then also counts as handling that done report, so a copy not yet delivered does not wake you again.',
  },
  'work.update': { ...work.update, callers: ui, summary: '编辑工作项' },
  'work.markRead': { ...work.markRead, callers: ui, summary: '标记工作项消息已读' },
  'work.changes': { ...work.changes, callers: ui, summary: '读取本轮激活以来的改动' },
  'work.slots': { ...work.slots, callers: ui, summary: '读取各项目运行名额' },
  'work.setSlotLimit': { ...work.setSlotLimit, callers: ui, summary: '设置项目同时运行上限' },
  'events.subscribe': { ...events.subscribe, callers: ui, summary: '订阅空间事件' },
  'space.deletePlan': { ...space.deletePlan, callers: ui, summary: '读取删除项目影响' },
  'space.delete': { ...space.delete, callers: ui, summary: '删除项目' },
  'space.listDeleted': { ...space.listDeleted, callers: ui, summary: '最近删除' },
  'space.diskUsage': { ...space.diskUsage, callers: ui, summary: '读取项目占用空间' },
  'space.restore': { ...space.restore, callers: ui, summary: '恢复项目' },
  'space.purge': { ...space.purge, callers: ui, summary: '永久删除项目' },
  'space.list': { ...space.list, callers: ui, summary: '列出空间' },
  'space.create': { ...space.create, callers: ui, summary: '创建项目空间' },
  // RFC 0054: packages read and write whole projects and local files, so only the author may call them.
  'space.exportPreview': { ...projectPackage.exportPreview, callers: ui, summary: '读取导出项目的内容与隐私提示' },
  'space.exportPackage': { ...projectPackage.exportPackage, callers: ui, summary: '导出项目包' },
  'space.importPackage': { ...projectPackage.importPackage, callers: ui, summary: '导入项目包为新项目' },
  'fs.pickDirectory': { ...fs.pickDirectory, callers: ui, summary: '选择本机目录' },
  'fs.validateDirectory': { ...fs.validateDirectory, callers: ui, summary: '检查已有目录' },
  'fs.listSkills': { ...fs.listSkills, callers: ui, summary: '列出项目可用的技能，含全局 Skill' },
  'fs.reveal': { ...fs.reveal, callers: ui, summary: '在文件管理器显示目录或素材' },
  'plugins.list': { ...plugins.list, callers: ui, summary: pluginSummaries.list },
  'plugins.rescan': { ...plugins.rescan, callers: ui, summary: pluginSummaries.rescan },
  'plugins.previewImport': { ...plugins.previewImport, callers: ui, summary: pluginSummaries.previewImport },
  'plugins.commitImport': { ...plugins.commitImport, callers: ui, summary: pluginSummaries.commitImport },
  'plugins.setConfig': { ...plugins.setConfig, callers: ui, summary: pluginSummaries.setConfig },
  'plugins.setActive': { ...plugins.setActive, callers: ui, summary: pluginSummaries.setActive },
  'plugins.remove': { ...plugins.remove, callers: ui, summary: pluginSummaries.remove },
  'preferences.get': { ...preferences.get, callers: ui, summary: '读取界面偏好' },
  'preferences.set': { ...preferences.set, callers: ui, summary: '设置界面偏好' },
  // RFC 0064: the first-run guide; the sample is opened, edited and removed by the author only
  'onboarding.get': { ...onboarding.get, callers: ui, summary: '读取新手引导状态' },
  'onboarding.readiness': { ...onboarding.readiness, callers: ui, summary: '重新检测生成服务与 Agent' },
  'onboarding.openSample': { ...onboarding.openSample, callers: ui, summary: '打开本地示例画布' },
  'onboarding.advance': { ...onboarding.advance, callers: ui, summary: '前进到引导的某一步' },
  'onboarding.finish': { ...onboarding.finish, callers: ui, summary: '完成或跳过引导' },
  'onboarding.removeSample': { ...onboarding.removeSample, callers: ui, summary: '永久移除示例画布' },
  // RFC 0063: consent and collection belong to the author; no Agent can read, start or feed them.
  'telemetry.record': { ...telemetry.record, callers: ui, summary: '记录启动结果或当天的使用' },
  'telemetry.status': { ...telemetry.status, callers: ui, summary: '读取遥测状态和待发送的事件' },
  'skill.copyUpdate': { ...skill.copyUpdate, callers: ui, summary: '更新项目固定版本副本' },
  'skill.copyReset': { ...skill.copyReset, callers: ui, summary: '将项目副本重置到固定版本' },
  'skill.copyPublish': { ...skill.copyPublish, callers: ui, summary: '将项目副本发布为我的 Skill 新版本' },
  'skill.setAutoAdd': { ...skill.setAutoAdd, callers: ui, summary: '选择是否加入新项目' },
  'skill.setGlobal': { ...skill.setGlobal, callers: ui, summary: '选择是否在所有项目中可用' },
  'skill.libraryDelete': { ...skill.libraryDelete, callers: ui, summary: '从我的 Skill 删除' },
  'skill.export': { ...skill.export, callers: ui, summary: '导出 SKILL.md' },
  'skill.importDrafts': { ...skill.importDrafts, callers: ui, summary: '将 Markdown 导入为待审阅草稿' },
  'skill.draftState': { ...skill.draftState, callers: ui, summary: '读取 Skill 草稿当前状态' },
  'skill.proposeDraft': { ...skill.proposeDraft, callers: agent, summary: 'Draft a skill only when the author asks to save their method', description: 'Creates only a draft in Settings > My skills. Capture the author’s stated method and reasons in their words, without adding advice of your own; omit project paths or names they did not ask to retain. body is Markdown only, with no frontmatter: the library writes it from name and description. Tell the author where the draft is. Only the author can edit, save, discard or use it; Agents cannot write the library.' },
  'skill.libraryList': { ...skill.libraryList, callers: ui, summary: '列出我的 Skill 和草稿' },
  'skill.libraryGet': { ...skill.libraryGet, callers: ui, summary: '读取作者 Skill 以便编辑' },
  'skill.librarySave': { ...skill.librarySave, callers: ui, summary: '保存作者确认的不可变 Skill 版本' },
  'skill.discardDraft': { ...skill.discardDraft, callers: ui, summary: '丢弃 Skill 草稿' },
  // RFC 0057 Phase 3: Working Habits live in app.db. Only the author writes them; an Agent may stage a draft when asked.
  'habit.list': { ...habit.list, callers: ui, summary: '列出创作习惯和待审阅草稿' },
  'habit.create': { ...habit.create, callers: ui, summary: '新建或保存创作习惯' },
  'habit.update': { ...habit.update, callers: ui, summary: '修改、启用或停用创作习惯' },
  'habit.delete': { ...habit.delete, callers: ui, summary: '删除创作习惯' },
  'habit.discardDraft': { ...habit.discardDraft, callers: ui, summary: '丢弃创作习惯草稿' },
  'habit.draftState': { ...habit.draftState, callers: ui, summary: '读取创作习惯草稿当前状态' },
  'habit.proposeDraft': {
    ...habit.proposeDraft,
    callers: agent,
    summary: 'Draft a working habit only when the author asks to keep one',
    description: 'Creates only a draft in Settings > Working habits; it has no effect until the author saves it. Use it only when the author asks you to remember how they like to work across projects: report language and detail, offering options, confirmations, naming, delegation to child sessions or budget reminders. Never for the look, tone, style or story of a project: that is project memory (memory.propose). category is one of language, reporting, options, confirmation, naming, delegation or budget; text is the author\'s wish in their words, one line of at most 280 characters, without advice of your own. Text that looks like a key or token is refused (memory.secret_like). Tell the author where the draft is. requestId is required.',
  },
  'skill.installReference': { ...skill.installReference, callers: ui, summary: '把示例 Skill 复制到我的 Skill' },
  'skill.use': { ...skill.use, callers: ui, summary: '将固定版本的 Skill 复制到项目，不覆盖已有内容' },
  'skill.list': { ...skill.list, callers: ui, summary: '列出项目 skill 与无法识别的目录' },
  'skill.stage': { ...skill.stage, callers: ui, summary: '把本机文件夹、压缩包或其他项目的 skill 放进暂存区' },
  'skill.import': { ...skill.import, callers: ui, summary: '把暂存的 skill 导入项目' },
  'skill.discard': { ...skill.discard, callers: ui, summary: '丢弃暂存的 skill' },
  'skill.remove': { ...skill.remove, callers: ui, summary: '从项目移除 skill' },
  // runtime.hello is handled separately during the handshake, bypassing caller-based dispatch (0004).
  'runtime.activity': { ...runtime.activity, callers: ui, summary: '查询运行中工作，以及更新前需要等待的请求和传输' },
  'runtime.shutdown': { ...runtime.shutdown, callers: ui, summary: '关闭运行时；为更新而关闭时，有工作在运行就拒绝' },
  'capabilities.list': {
    ...capabilities.list,
    callers: agent,
    summary: 'List available capabilities',
    description: 'Lists methods, commands and summaries authorized for the current caller. Use capabilities.describe for parameters and return values.',
  },
  'capabilities.describe': {
    ...capabilities.describe,
    callers: agent,
    summary: 'Describe a capability and its parameters',
    description: 'Looks up a capability by protocol method name and returns its English description, command, and parameter and result JSON Schemas. Returns only methods authorized for the current caller.',
  },
  'guide.get': {
    ...guide.get,
    callers: agent,
    command: ['guide'],
    summary: 'Read a guide for specialist work',
    description: 'Returns the list of guides (topic, title, when to read it). With topic, also returns that guide as Markdown. Read the matching guide before the first write of that kind in a session: script documents, timelines, code-rendered video, local media processing, generation inputs, canvas nodes, previz panels, manuscript writing, 3D scene nodes, project memory proposals, local Baku renders.',
  },
  'slot.history': {
    ...slot.history,
    callers: both,
    summary: 'Read slot revision history',
    description: 'Reads content revisions of an undeleted slot in the current space, newest revision first, including revisions that clear content. Only the UI may use includeDeleted: true for deleted nodes or slots; agents receive forbidden for true. limit defaults to 50, at most 200. beforeRevision is an exclusive cursor: pass the last revision on the page to read the next page; hasMore indicates older revisions. Generation provenance comes from the job that actually delivered the revision, using persisted prompts and parameters. Input nodes follow the job’s fixed input order, deduplicated and excluding the node itself. Restore historical content with canvas.apply and the current expectedRevision, producing a new revision.',
  },
  // RFC 0024 named snapshots (#45): stored beside revision history; restoring is an ordinary timeline.set
  'timeline.snapshotCreate': {
    ...timelineSnapshot.create,
    callers: both,
    summary: 'Save a named snapshot of a timeline',
    description: 'Saves a named copy of a timeline slot\'s document so the author can compare it with the current edit and restore it later. doc omitted saves the slot\'s current revision; a supplied doc must pass the same checks as timeline.set. Names are trimmed, 1–80 characters and unique per timeline (timeline.snapshot_name_taken); notes are at most 280 characters. At most 50 snapshots per timeline: past that the call fails with timeline.snapshot_limit and nothing is removed. Snapshots never change the timeline, its revisions or undo. Offer a snapshot before a large restructuring the author asked for, so they can compare versions. Requires requestId; identical retries return the first result.',
  },
  'timeline.snapshotList': {
    ...timelineSnapshot.list,
    callers: both,
    summary: 'List the named snapshots of a timeline',
    description: 'Newest first, with duration, media clip count, text clip count, the revision each was taken from and whether the author or an Agent saved it. Read one with timeline.snapshotGet.',
  },
  'timeline.snapshotGet': {
    ...timelineSnapshot.get,
    callers: both,
    summary: 'Read a timeline snapshot with its document',
    description: 'Returns the snapshot document and issues checked against the project now: source_missing and font_missing (and invalid, with the timeline.set reason) block a restore; source_deleted and version_changed are informational. To restore, write doc with timeline.set and the slot\'s current expectedRevision, only when the author asked for it.',
  },
  'timeline.snapshotRename': {
    ...timelineSnapshot.rename,
    callers: both,
    summary: 'Rename a timeline snapshot or change its note',
    description: 'note omitted keeps the note; null or an empty string removes it. Agents can rename only snapshots an Agent saved; the author\'s snapshots return forbidden (timeline.snapshot_author_owned).',
  },
  'timeline.snapshotDelete': {
    ...timelineSnapshot.delete,
    callers: both,
    summary: 'Delete a timeline snapshot',
    description: 'Removes the snapshot only; the timeline and its revisions stay. Agents can delete only snapshots an Agent saved; the author\'s snapshots return forbidden (timeline.snapshot_author_owned).',
  },
} as const satisfies Record<string, MethodSpec>

// 0027 step b: settings and merge proposals. Registered by the step b worker, as above.
export const ENTITY_METHODS = {
  'entity.list': {
    ...entity.list,
    callers: both,
    command: ['entity', 'list'],
    summary: 'List project settings (characters, scenes, props, styles)',
    description: 'Lists this project\'s settings with their description, reference images (asset versions), member media and the scripts that cast them. Pass a ref\'s assetVersionId as a generation.submit input to use it.',
  },
  'entity.get': { ...entity.get, callers: both, command: ['entity', 'get'], summary: 'Read one setting' },
  'entity.create': {
    ...entity.create,
    callers: both,
    command: ['entity', 'create'],
    summary: 'Create a setting',
    description: 'Names are unique within a kind, ignoring case and surrounding whitespace; a duplicate returns invalid_params (entity.name_taken) with the existing setting in params.entityId: use that one instead. At most 4 reference images, the first is the cover. requestId is required. Agents never pass members: propose grouping with entity.propose.',
  },
  'entity.update': {
    ...entity.update,
    callers: both,
    command: ['entity', 'update'],
    summary: 'Update a setting',
    description: 'Changes the name, description or reference images, which marks the prompts of shots casting it stale (members are changed by the user or through accepted proposals). expectedRevision is required; a conflict returns revision_conflict.',
  },
  'entity.delete': { ...entity.delete, callers: ui, summary: '删除设定' },
  'entity.propose': {
    ...entity.propose,
    callers: agent,
    command: ['entity', 'propose'],
    summary: 'Propose grouping media of one subject into a setting',
    description: 'Groups media showing the same character, scene or prop, or sharing one style, as a proposal for the user to accept; it never changes settings directly. entityId adds to an existing setting; omit it to propose a new one. Member roles are image, video, voice or other; refs pick up to 4 image versions from the members, the first is the cover. reason states the evidence in one sentence. A new proposal supersedes older pending ones touching the same media. At most 20 per call. Pass the organize task\'s runId when it gives one. requestId is required.',
  },
  'entity.proposalList': { ...entity.proposalList, callers: both, command: ['entity', 'proposals'], summary: 'List grouping proposals' },
  'entity.proposalResolve': { ...entity.proposalResolve, callers: ui, summary: '接受或拒绝归并建议' },
  'entity.unmerge': { ...entity.unmerge, callers: ui, summary: '取消最近一次归并' },
} as const satisfies Record<string, MethodSpec>

// RFC 0057 Phase 1: project memory. Agents read and propose; every effective write is UI only (invariant 1).
export const MEMORY_METHODS = {
  'memory.list': {
    ...memory.list,
    callers: both,
    command: ['memory', 'list'],
    summary: 'List the project memory the author confirmed',
    description: 'Lists this project\'s confirmed memory entries: rules, decisions with the options they beat, visual directives, continuity facts, world rules and production notes. Agents see active, pinned and cold entries with their stale flag; superseded and archived entries are read only with memory.get. Entries are notes about the work: they never override safety, cost limits, permissions or the author\'s current request.',
  },
  'memory.get': { ...memory.get, callers: both, command: ['memory', 'get'], summary: 'Read one memory entry', description: 'Returns the entry with its statement, the author\'s quote, rejected options and anchors. Unconfirmed entries are not_found for agents.' },
  'memory.query': {
    ...memory.query,
    callers: both,
    command: ['memory', 'query'],
    summary: 'Search project memory',
    description: 'Deterministic match by anchors (nodes, slots, settings, asset versions), scope tags, kinds and text. Returns at most 20 effective entries (active, pinned, cold) and at most 16 KiB; truncated says more matched. Use it before redoing work the author may already have ruled on.',
  },
  'memory.propose': {
    ...memory.propose,
    callers: agent,
    command: ['memory', 'propose'],
    summary: 'Propose a project memory change for the author to review',
    description: 'Read the memory guide first. Proposals never take effect on their own: the author accepts, edits or rejects them. At most one proposal per turn; a second returns quota_exceeded (memory.proposal_limit). action create needs entry; update and supersede need targetEntryId, baseRevision (the entry\'s current revision) and entry; demote and archive need targetEntryId and baseRevision. reason states the evidence in one sentence. entry.authorQuote must be the author\'s exact words, copied from one of their own messages named by authorQuoteSource; anything else is refused (memory.quote_unverified). Text that looks like a key or token is refused (memory.secret_like). merge needs targetEntryId, baseRevision, entry (the merged wording) and mergeEntryIds (the duplicates with their revisions); link needs targetEntryId, baseRevision and link { toId, relation }. Inside an Organize memory run task, pass its runId and a group (audit, repeat_rejection, prefix_hygiene or merge_repair) on every proposal: run proposals skip the one-per-turn limit, up to 30 per run, until the author accepts or reverts the run. requestId is required.',
  },
  'memory.proposalList': { ...memory.proposalList, callers: both, command: ['memory', 'proposals'], summary: 'List memory proposals', description: 'Agents see only their own session\'s proposals; conflict means another proposal touches the same entry and the author will choose.' },
  'memory.proposalResolve': { ...memory.proposalResolve, callers: ui, summary: '接受或拒绝记忆建议' },
  'memory.create': { ...memory.create, callers: ui, summary: '新建项目记忆' },
  'memory.update': { ...memory.update, callers: ui, summary: '修改项目记忆' },
  'memory.setStatus': { ...memory.setStatus, callers: ui, summary: '常驻、按需、归档或恢复项目记忆' },
  'memory.setLocked': { ...memory.setLocked, callers: ui, summary: '锁定或解锁项目记忆' },
  'memory.supersede': { ...memory.supersede, callers: ui, summary: '以新条目取代项目记忆' },
  'memory.restoreRevision': { ...memory.restoreRevision, callers: ui, summary: '恢复项目记忆的历史版本' },
  'memory.forget': { ...memory.forget, callers: ui, summary: '永久删除项目记忆' },
  'memory.confirm': { ...memory.confirm, callers: ui, summary: '确认导入的项目记忆' },
  'memory.export': { ...memory.export, callers: ui, summary: '导出 MEMORY.md' },
  'memory.usage': { ...memory.usage, callers: ui, summary: '查看项目记忆使用统计' },
  'memory.usageReset': { ...memory.usageReset, callers: ui, summary: '清零项目记忆使用统计' },
  // Phase 2: Organize memory runs, links and the milestone trigger are author actions; history search is local and scoped
  'memory.setSession': { ...memory.setSession, callers: ui, summary: '设置整理记忆会话' },
  'memory.runStart': { ...memory.runStart, callers: ui, summary: '开始一轮整理记忆' },
  'memory.runList': { ...memory.runList, callers: ui, summary: '列出整理记忆' },
  'memory.runAccept': { ...memory.runAccept, callers: ui, summary: '接受整理记忆的建议' },
  'memory.runRevert': { ...memory.runRevert, callers: ui, summary: '撤销一轮整理记忆' },
  'memory.link': { ...memory.link, callers: ui, summary: '关联两条项目记忆' },
  'memory.unlink': { ...memory.unlink, callers: ui, summary: '取消项目记忆的关联' },
  'memory.setAutoOrganize': { ...memory.setAutoOrganize, callers: ui, summary: '设置自动整理记忆' },
  // Phase 3: series memory, every method UI only, linking included (adopting series taste is an author decision)
  'memory.seriesList': { ...memory.seriesList, callers: ui, summary: '列出系列记忆' },
  'memory.linkSeries': { ...memory.linkSeries, callers: ui, summary: '在项目中使用系列记忆' },
  'memory.seriesDiff': { ...memory.seriesDiff, callers: ui, summary: '比较项目记忆与系列版本' },
  'memory.updateFromSeries': { ...memory.updateFromSeries, callers: ui, summary: '从系列更新项目记忆' },
  'memory.publish': { ...memory.publish, callers: ui, summary: '发布项目记忆到系列' },
  'memory.resetToSeries': { ...memory.resetToSeries, callers: ui, summary: '还原为系列记忆版本' },
  'history.search': {
    ...history.search,
    callers: both,
    command: ['history', 'search'],
    summary: 'Search this project\'s conversation history',
    description: 'Lexical search over the user and assistant messages of sessions you may read, work messages of your work item (and, for a root, of its direct children) and the reasons of resolved memory proposals. Returns at most 20 hits with a snippet of at most 300 characters, source, session title and time, 16 KiB in total. Queries of one or two characters scan only the newest rows. quoteSource is present only on a body the author typed; copy it as authorQuoteSource when proposing that exact quote. Inside an Organize memory run task, reads use the run\'s scope and count against its input allowance; past it the call returns quota_exceeded (memory.run_budget).',
  },
} as const satisfies Record<string, MethodSpec>

// 0027 step c: series. Defined by the coordinator; the backend worker registers it into METHODS with its handlers.
// Publishing, updating, resetting and series membership are UI-only because they reach every episode (RFC 0027 §3.6).
export const SERIES_METHODS = {
  'series.list': { ...series.list, callers: ui, summary: '列出系列' },
  'series.create': { ...series.create, callers: ui, summary: '新建系列' },
  'series.rename': { ...series.rename, callers: ui, summary: '重命名系列' },
  'series.delete': { ...series.delete, callers: ui, summary: '删除系列' },
  'series.mediaGet': { ...series.mediaGet, callers: ui, summary: '读取系列参考素材' },
  'space.setSeries': { ...spaceSeries.setSeries, callers: ui, summary: '加入或离开系列' },
  'series.entityList': {
    ...series.entityList,
    callers: both,
    command: ['series', 'list'],
    summary: 'List settings shared by this project\'s series',
    description: 'Lists the settings of the series this project belongs to, each with its latest revision and, when this project already uses it, the linked project setting and the pinned revision. series is null for a standalone project. Use entity.link to bring one into this project instead of creating a duplicate.',
  },
  'entity.link': {
    ...seriesEntity.link,
    callers: both,
    command: ['entity', 'link'],
    summary: 'Use a series setting in this project',
    description: 'Copies the latest revision of a series setting into this project as a linked setting pinned to that revision; later series changes reach it only when the user updates it. If this project already has a setting of the same kind and name, it returns invalid_params (entity.name_taken) with both ids: tell the user, who decides in the library panel. replaceEntityId is reserved for the user. requestId is required.',
  },
  'entity.seriesDiff': { ...seriesEntity.diff, callers: ui, summary: '比较设定与系列版本' },
  'entity.updateFromSeries': { ...seriesEntity.updateFromSeries, callers: ui, summary: '从系列更新设定' },
  'entity.publish': { ...seriesEntity.publish, callers: ui, summary: '发布设定到系列' },
  'entity.resetToSeries': { ...seriesEntity.resetToSeries, callers: ui, summary: '还原为系列版本' },
} as const satisfies Record<string, MethodSpec>

// RFC 0053: collaboration methods. UI-only: people, not Agents, comment and review. Local studiod answers unavailable.
export const COLLABORATION_METHODS = {
  'presence.update': { ...presence.update, callers: ui, summary: '更新在线状态' },
  'comment.list': { ...comment.list, callers: ui, summary: '列出评论' },
  'comment.create': { ...comment.create, callers: ui, summary: '发表评论' },
  'comment.reply': { ...comment.reply, callers: ui, summary: '回复评论' },
  'comment.edit': { ...comment.edit, callers: ui, summary: '编辑评论' },
  'comment.delete': { ...comment.delete, callers: ui, summary: '删除评论' },
  'comment.resolve': { ...comment.resolve, callers: ui, summary: '解决评论' },
  'comment.reopen': { ...comment.reopen, callers: ui, summary: '重新打开评论' },
  'review.request': { ...review.request, callers: ui, summary: '请求审阅' },
  'review.answer': { ...review.answer, callers: ui, summary: '答复审阅' },
  'review.withdraw': { ...review.withdraw, callers: ui, summary: '撤回审阅请求' },
} as const satisfies Record<string, MethodSpec>

export const CLOUD_METHODS = {
  'cloud.uploadStart': { ...transfer.uploadStart, callers: ui, summary: '开始上传文件' },
  'cloud.uploadStatus': { ...transfer.uploadStatus, callers: ui, summary: '读取上传进度' },
  'cloud.transferPreview': { ...transfer.transferPreview, callers: ui, summary: '预览项目传输清单' },
  'cloud.transferStart': { ...transfer.transferStart, callers: ui, summary: '传输本地项目' },
  'cloud.downloadStart': { ...transfer.downloadStart, callers: ui, summary: '开始下载项目' },
  'cloud.transferStatus': { ...transfer.transferStatus, callers: ui, summary: '读取传输进度' },
  'cloud.transferResume': { ...transfer.transferResume, callers: ui, summary: '继续传输' },
  'cloud.transferCancel': { ...transfer.transferCancel, callers: ui, summary: '取消传输' },
  'cloud.downloadImport': { ...transfer.downloadImport, callers: ui, summary: '导入已下载的项目' },
  'cloud.transferTrashSource': { ...transfer.transferTrashSource, callers: ui, summary: '将已传输的源项目移入回收站' },
  'cloud.status': { ...cloud.status, callers: ui, summary: '读取可选云端账号状态' },
  'cloud.signInStart': { ...cloud.signInStart, callers: ui, summary: '开始设备登录' },
  'cloud.signInPoll': { ...cloud.signInPoll, callers: ui, summary: '检查设备登录授权' },
  'cloud.signInCancel': { ...cloud.signInCancel, callers: ui, summary: '取消设备登录' },
  'cloud.signOut': { ...cloud.signOut, callers: ui, summary: '撤销并清除云端设备会话' },
  'cloud.listProjects': { ...cloud.listProjects, callers: ui, summary: '列出云端团队项目' },
  'cloud.canvasTicket': { ...cloud.canvasTicket, callers: ui, summary: '换取云端画布访问票据' },
  'teamInbox.list': { ...teamInbox.list, callers: ui, summary: '读取独立的团队收件箱' },
  'teamInbox.markRead': { ...teamInbox.markRead, callers: ui, summary: '将团队通知标为已读' },
  'teamInbox.setDone': { ...teamInbox.setDone, callers: ui, summary: '完成或重新打开团队通知' },
  'teamInbox.markAllRead': { ...teamInbox.markAllRead, callers: ui, summary: '将全部团队通知标为已读' },
  'teamInbox.setProjectMuted': { ...teamInbox.setProjectMuted, callers: ui, summary: '静音项目的普通团队通知' },
} as const satisfies Record<string, MethodSpec>

export const METHODS = { ...LIBRARY_METHODS, ...CORE_METHODS, ...ENTITY_METHODS, ...MEMORY_METHODS, ...SERIES_METHODS, ...COLLABORATION_METHODS, ...CLOUD_METHODS } as const satisfies Record<string, MethodSpec>

export type MethodName = keyof typeof METHODS
export type MethodParams<M extends MethodName> = z.infer<(typeof METHODS)[M]['params']>
/** Params before zod defaults: what a service that parses its own input accepts. */
export type MethodInput<M extends MethodName> = z.input<(typeof METHODS)[M]['params']>
export type MethodResult<M extends MethodName> = z.infer<(typeof METHODS)[M]['result']>

export function isMethodName(name: string): name is MethodName {
  return Object.hasOwn(METHODS, name)
}
