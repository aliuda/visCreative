// Intent words for the `query` of vis_describe (RFC 0066): what a creator or an Agent is likely to say when looking for a
// tool, in English and Chinese. Keys are agent method names and specialist canvas operations; mcp-search.test.ts fails
// when one is missing. This is search data, never shown to anyone, so it is exempt from the English-only string check.

/** Space-separated words. A Chinese entry matches as a substring of the query, so keep each one specific. */
export type McpSearchTerms = { en: string; zh: string }

export const MCP_SEARCH_TERMS: Record<string, McpSearchTerms> = {
  'guide.get': {
    en: 'guide manual documentation instructions howto learn rules tutorial specialist',
    zh: '指南 说明书 教程 文档 使用方法 怎么用 规范 阅读指南',
  },
  'canvas.get': {
    en: 'canvas read view inspect nodes slots content current board snapshot look',
    zh: '画布 读取画布 查看画布 看看画布 节点内容 当前内容 有哪些节点',
  },
  'canvas.apply': {
    en: 'canvas create add write edit update change node note card text rename title category delete remove set place image video',
    zh: '新建节点 创建节点 添加节点 删除节点 改标题 重命名节点 写入画布 修改节点 写一段 建一个 放到画布 文本节点',
  },
  'slot.history': {
    en: 'history revisions versions previous older earlier restore rollback revert undo slot provenance',
    zh: '历史版本 版本记录 修订记录 之前的版本 上一版 旧版本 回退 恢复 撤销 找回',
  },
  'session.setTitle': {
    en: 'session title name rename chat conversation thread heading',
    zh: '会话标题 会话名称 对话标题 对话名称 给会话命名 改会话名',
  },
  'asset.get': {
    en: 'asset file url path metadata open one version media details download',
    zh: '素材详情 素材地址 素材文件 文件路径 打开素材 下载素材 素材信息',
  },
  'asset.list': {
    en: 'asset assets library media browse list find files images videos audio uploaded unused unlabeled tag category',
    zh: '素材库 素材列表 有哪些素材 浏览素材 找素材 查找图片 项目素材 未分类 未使用',
  },
  'asset.label': {
    en: 'label tag categorize name rename classify organize batch assets metadata',
    zh: '打标签 加标签 分类素材 给素材命名 整理素材 素材命名 归类 批量命名',
  },
  'asset.importFile': {
    en: 'import upload register add local file disk directory path bring rendered output',
    zh: '导入文件 导入素材 导入本地 上传文件 本地文件 磁盘文件 注册素材 加进素材库 渲染结果导入',
  },
  'asset.extractFrames': {
    en: 'extract frames frame screenshot still thumbnail video sample capture check review',
    zh: '抽帧 截帧 提取帧 视频帧 截图 静帧 关键帧 抽几张',
  },
  'library.state': {
    en: 'library state status unlabeled count pending grouping organize overview',
    zh: '素材库状态 待整理 待打标 未打标数量 整理进度',
  },
  'providers.list': {
    en: 'providers provider models model list available vendor parameters aspect ratio resolution duration limits configured capabilities prompt docs',
    zh: '模型列表 可用模型 哪些模型 供应商 服务商 生成参数 支持什么 分辨率 画幅 模型文档',
  },
  'generation.submit': {
    en: 'generate generation submit create image video audio render draw paint picture clip music voice sound speech upscale new paid job text to image to video',
    zh: '生成图片 生成视频 生成音频 生图 生视频 文生图 图生视频 画一张 出图 提交生成 配音 配乐 音效 超分 放大清晰度',
  },
  'generation.get': {
    en: 'generation job status progress wait result outputs poll finished done queued check',
    zh: '生成进度 生成状态 生成结果 任务状态 生成好了吗 等待生成 查询任务 出来了没',
  },
  'generation.recheck': {
    en: 'recheck unknown job result stuck lost uncertain timeout poll again recover without paying',
    zh: '重新查询 结果未知 状态未知 卡住的任务 超时任务 丢失结果 找回结果 重新检查生成',
  },
  'generation.cancel': {
    en: 'cancel stop abort generation job queued',
    zh: '取消生成 停止生成 中止生成 别生成了 撤掉任务 取消任务',
  },
  'generation.regenerate': {
    en: 'regenerate again retry repeat same settings references another take reroll redo new version',
    zh: '重新生成 再生成 再来一张 再来一次 重抽 抽卡 同样参数 换一版 重做',
  },
  'memory.get': {
    en: 'memory entry read one detail decision rule quote rejected',
    zh: '读取记忆 记忆条目 记忆详情 这条记忆 作者原话',
  },
  'memory.query': {
    en: 'memory search query find decisions rules preferences continuity remember previously rejected world facts',
    zh: '搜索记忆 查记忆 项目记忆 之前定过 有没有定过 设定规则 以前的决定 连续性 世界观',
  },
  'memory.list': {
    en: 'memory list all confirmed entries rules decisions directives notes stale',
    zh: '记忆列表 全部记忆 列出记忆 已确认的记忆 过期记忆',
  },
  'memory.propose': {
    en: 'remember memory propose save record decision rule preference note keep forget archive supersede merge',
    zh: '记住 记下来 写入记忆 新增记忆 记忆提案 记忆建议 提议记忆 项目记忆提案 记录规则 保存决定 以后都这样 归档记忆 合并记忆',
  },
  'memory.proposalList': {
    en: 'memory proposals proposal pending review status conflict submitted waiting',
    zh: '记忆提案列表 记忆提案状态 提议的记忆 记忆审核 记忆建议 记忆冲突',
  },
  'history.search': {
    en: 'conversation history search chat messages said earlier talked discussed quote transcript past sessions',
    zh: '聊天记录 对话历史 之前说过 以前聊过 搜索对话 历史消息 我说过 谈过',
  },
  'work.list': {
    en: 'work items tasks list children board status subtasks team',
    zh: '工作项列表 任务列表 子任务列表 看板 有哪些任务 子工作项 进行中的任务',
  },
  'work.get': {
    en: 'work item detail messages brief read task report feedback',
    zh: '工作项详情 任务详情 任务消息 任务要求 查看任务 汇报内容',
  },
  'work.report': {
    en: 'report parent done finished complete blocked question escalate progress submit review',
    zh: '汇报 上报 完成任务 任务完成 交差 遇到阻塞 向上提问 提交审核',
  },
  'work.dispatch': {
    en: 'dispatch delegate create child work item task subagent assign spawn parallel another agent',
    zh: '派发任务 分派任务 分配给 子任务 开个子代理 委派 让另一个代理 并行处理 新建工作项',
  },
  'work.agentOptions': {
    en: 'agent options models efforts service tiers available catalog reasoning codex claude',
    zh: '代理模型 代理选项 思考强度 推理档位 服务档位 子代理可用模型',
  },
  'work.setAgentConfig': {
    en: 'set agent config configuration model effort service tier child switch change reasoning',
    zh: '设置代理 切换模型 更换模型 子任务模型 调整思考强度 改代理配置',
  },
  'work.activate': {
    en: 'activate start begin todo work item run launch queued',
    zh: '激活任务 启动任务 开始任务 开始执行 待办任务',
  },
  'work.recall': {
    en: 'recall stop abort withdraw child work item task interrupt halt',
    zh: '召回任务 撤回任务 叫停 停止子任务 收回任务',
  },
  'work.requestDelete': {
    en: 'delete remove cleanup child work items tasks approval request',
    zh: '删除任务 删除工作项 清理子任务 清除任务',
  },
  'work.reply': {
    en: 'reply answer respond message child question follow up send instruction',
    zh: '回复子任务 回答问题 回复消息 追加要求 给子代理发消息 补充说明',
  },
  'work.review': {
    en: 'review approve reject accept feedback child work awaiting inspection rework',
    zh: '审核任务 验收 通过审核 打回 驳回 返工 评审子任务',
  },
  'skill.proposeDraft': {
    en: 'skill draft save method technique workflow reusable recipe template my approach',
    zh: '技能 存成技能 保存方法 做法沉淀 工作流程 可复用 技能草稿',
  },
  'habit.proposeDraft': {
    en: 'habit habits working preference always language report confirmation naming delegation budget remember how i like across projects draft',
    zh: '工作习惯 习惯草稿 以后都用 汇报语言 用中文汇报 每次确认 命名习惯 跨项目偏好',
  },
  'text.propose': {
    en: 'manuscript chapter prose story edit rewrite revise polish propose suggestion writer review anchored',
    zh: '修改章节 改稿 润色 改写 修改原文 稿件修改 修改建议 续写章节 改小说',
  },
  'text.proposal.list': {
    en: 'manuscript proposals suggestions edits status accepted rejected pending chapter list',
    zh: '改稿列表 稿件提案 修改建议状态 采纳了吗 哪些修改建议',
  },
  'text.requestDelete': {
    en: 'delete remove request approval manuscript text media node image video erase author card',
    zh: '请求删除 申请删除 删除稿件 删掉图片 删掉视频 删除文稿 删除素材节点',
  },
  'writing.outline': {
    en: 'writing outline chapters table of contents word count manuscript structure novel script works',
    zh: '大纲 章节目录 章节列表 字数 目录 写作结构 有几章',
  },
  'writing.pinChapter': {
    en: 'pin chapter source copy attached work revision import story adapt lock',
    zh: '固定章节 钉住章节 原文副本 改编章节 引入小说 关联作品章节',
  },
  'writing.chapterRead': {
    en: 'read chapter text body neighboring chapter attached work context revision novel story',
    zh: '读取章节 读相邻章节 查看章节正文 关联作品章节 上一章 下一章 上下文',
  },
  'series.textList': {
    en: 'series episodes other manuscripts list previous episode text nodes',
    zh: '系列稿件列表 其他集 各集稿件 前几集 剧集文稿',
  },
  'series.textRead': {
    en: 'series episode read manuscript another project previous story text',
    zh: '读取其他集 读上一集 上一集稿件 看前一集 另一集内容',
  },
  'series.entityList': {
    en: 'series shared settings characters list other episodes universe',
    zh: '系列设定 系列共享设定 系列角色 全系列人物 剧集设定列表',
  },
  'entity.link': {
    en: 'link series setting use shared character into this project reuse import',
    zh: '引用系列设定 链接设定 复用角色 把系列角色用到本项目 关联系列设定',
  },
  'entity.list': {
    en: 'settings characters scenes props styles list cast who reference images',
    zh: '设定列表 角色列表 有哪些角色 场景设定 道具列表 风格设定 人物列表',
  },
  'entity.get': {
    en: 'setting character prop scene style read one detail profile',
    zh: '读取设定 设定详情 角色详情 人物资料 道具详情',
  },
  'entity.create': {
    en: 'create new setting character scene prop style add profile define',
    zh: '新建设定 创建角色 新增角色 添加道具 新建场景设定 建立人物',
  },
  'entity.update': {
    en: 'update edit change setting character description reference images cover',
    zh: '更新设定 修改角色 改人设 角色描述 更换参考图 修改道具设定',
  },
  'entity.propose': {
    en: 'group grouping media same subject character propose setting cluster organize',
    zh: '归组 把图片归为同一角色 分组提议 聚合素材 整理成设定 同一个人物的图',
  },
  'entity.proposalList': {
    en: 'grouping proposals list status pending setting',
    zh: '归组提案 分组提议列表 设定分组状态',
  },
  'media.process': {
    en: 'process crop trim cut split grid speed export render mov mp4 ffmpeg local free extract audio sound timeline final',
    zh: '裁剪 剪切 截取 分割 切分 九宫格切图 变速 加速 减速 导出成片 导出视频 导出时间线 提取音频 分离音轨',
  },
  'media.get': {
    en: 'processing task status progress export wait result quality report',
    zh: '处理进度 处理任务 导出进度 导出好了吗 质检报告',
  },
  'media.analyze': {
    en: 'analyze analysis silence silences beats rhythm speech transcribe transcript shots scene detection timestamps audio video',
    zh: '分析视频 分析音频 静音检测 节拍 卡点 语音转文字 转写 听写 镜头切分 镜头检测',
  },
  'media.labelShots': {
    en: 'label shots describe shot descriptions annotate ranges footage notes',
    zh: '标注镜头 镜头描述 给镜头打标 写镜头说明 场记',
  },
  'media.search': {
    en: 'search footage find moment transcript caption subtitle labels said where line quote',
    zh: '搜索台词 找台词 哪句话 搜索字幕 找镜头 在哪个片段 检索素材内容',
  },
  'script.batch.plan': {
    en: 'batch estimate plan cost quota storyboard shots how many before generating dry run',
    zh: '批量预估 估算费用 要花多少 配额估算 批量计划 分镜批量生成预估',
  },
  'script.batch.start': {
    en: 'batch start generate all shots storyboard frames videos run bulk every',
    zh: '批量生成 全部分镜生成 一键生成 整个分镜出图 批量出视频 所有镜头生成',
  },
  'script.batch.get': {
    en: 'batch status progress steps wait result one',
    zh: '批次进度 批量进度 批次状态 批量生成到哪了',
  },
  'script.batch.list': {
    en: 'batches list active unfinished runs',
    zh: '批次列表 有哪些批次 进行中的批量任务',
  },
  'script.batch.cancel': {
    en: 'batch cancel stop abort bulk generation',
    zh: '取消批量 停止批量生成 中止批次',
  },
  'timeline.validate': {
    en: 'timeline validate check dry run verify patch document errors before writing preview edit',
    zh: '校验时间线 检查时间线 验证剪辑 试运行 时间线有没有错 预检',
  },
  'timeline.propose': {
    en: 'timeline propose proposal candidate author review suggest recut alternative edit',
    zh: '时间线提案 剪辑方案 提议剪辑 给作者审阅剪辑 剪辑建议',
  },
  'timeline.inspect': {
    en: 'timeline inspect preview composite frame contact sheet audio mix look see loudness cut',
    zh: '预览时间线 查看画面 成片预览 联系表 听混音 检查剪辑效果 看看某一秒',
  },
  'timeline.comment.list': {
    en: 'timeline review comments feedback notes author timed annotations',
    zh: '审片意见 时间线评论 批注 作者留言 剪辑反馈',
  },
  'font.list': {
    en: 'font fonts typeface subtitle caption title text style available',
    zh: '字体 有哪些字体 字幕字体 标题字体',
  },
  'timeline.snapshotCreate': {
    en: 'timeline snapshot save backup version checkpoint named copy',
    zh: '保存快照 创建快照 备份时间线 存档 命名存档 存个版本 剪辑快照',
  },
  'timeline.snapshotList': {
    en: 'timeline snapshots list saved versions checkpoints',
    zh: '快照列表 有哪些快照 已保存的版本',
  },
  'timeline.snapshotGet': {
    en: 'timeline snapshot read document restore compare saved version',
    zh: '读取快照 打开快照 恢复快照 对比快照',
  },
  'timeline.snapshotRename': {
    en: 'timeline snapshot rename note',
    zh: '重命名快照 快照改名 快照备注',
  },
  'timeline.snapshotDelete': {
    en: 'timeline snapshot delete remove',
    zh: '删除快照 删掉快照',
  },
  'scene.propose': {
    en: '3d scene propose proposal changes author review objects camera views stage suggest',
    zh: '场景修改提案 场景提议 提议改3D场景 建议调整场景 场景改动给作者审',
  },
  'scene.proposal.list': {
    en: '3d scene proposals list status pending review states changes',
    zh: '场景提案列表 场景提议状态 场景修改审核状态',
  },
  'canvas.organize.propose': {
    en: 'organize arrange tidy layout frames group nodes suggest cleanup messy sort align',
    zh: '整理画布 排版 布局整理 画布太乱 分组摆放 归整节点 自动排列',
  },
  'canvas.organize.proposals': {
    en: 'organize suggestions proposals list states layout',
    zh: '整理建议列表 整理提案状态 布局建议',
  },

  // Specialist canvas operations, sent inside params.ops of canvas.apply
  'script.replace': {
    en: 'script storyboard shot table write whole document create breakdown shots screenplay replace',
    zh: '写分镜 分镜表 拆分镜头 创建剧本 整个分镜重写 写脚本 镜头表',
  },
  'script.patch': {
    en: 'script storyboard shot row edit update insert delete patch change one dialogue prompt',
    zh: '修改分镜 改某个镜头 分镜行 插入镜头 删除镜头 改台词 局部修改剧本',
  },
  'timeline.patch': {
    en: 'timeline edit clip insert split trim move delete transition track text caption subtitle volume patch cut',
    zh: '剪辑时间线 插入片段 切割片段 裁片段 移动片段 加转场 加字幕 调音量 加轨道 修改时间线',
  },
  'timeline.set': {
    en: 'timeline replace whole document create assemble set restore rough cut',
    zh: '整个时间线 覆盖时间线 搭建时间线 粗剪 写入时间线文档 还原时间线',
  },
  'previz.set': {
    en: 'previz previsualization panels camera blocking staging storyboard layout set shot composition',
    zh: '预演 镜头预演 分镜预演 机位 走位 构图面板',
  },
  'scene.set': {
    en: '3d scene write set objects camera views figures props stage create build',
    zh: '搭建场景 3d场景 三维场景 摆放道具 放置角色 设置机位视角 写入场景',
  },
  'frame.create': {
    en: 'frame create group box container section canvas organize',
    zh: '新建分组框 创建画框 加一个框 画布分区',
  },
  'frame.update': {
    en: 'frame update rename title color',
    zh: '改分组框 画框标题 画框颜色 重命名画框',
  },
  'frame.move': {
    en: 'frame move drag offset position group',
    zh: '移动分组框 移动画框 挪动画框',
  },
  'node.layout': {
    en: 'node layout position move resize coordinates place arrange',
    zh: '节点位置 节点大小 移动节点 调整布局 缩放节点',
  },
  'node.setInputs': {
    en: 'inputs references reference links edges connect source nodes wire depends',
    zh: '参考输入 设置参考 连线 连接节点 来源节点 引用关系 关联参考图',
  },
  'node.setGeneration': {
    en: 'generation settings preset model parameters node prompt box panel configure',
    zh: '生成设置 节点参数 预设模型 配置生成面板 设定生成参数',
  },
  'slot.clear': {
    en: 'clear empty slot content blank remove reset',
    zh: '清空内容 清空插槽 清掉节点内容 置空',
  },
}
