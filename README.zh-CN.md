<p align="center">
  <img src="docs/images/banner.svg" alt="visCreative — 多 Agent 创作空间" width="100%">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>简体中文</b>
</p>

<p align="center">
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-%E2%89%A524-3c873a?logo=nodedotjs&logoColor=white">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178c6?logo=typescript&logoColor=white">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-149eca?logo=react&logoColor=white">
  <img alt="SQLite" src="https://img.shields.io/badge/SQLite-%E4%BA%8B%E5%AE%9E%E6%9D%A5%E6%BA%90-0f80cc?logo=sqlite&logoColor=white">
  <img alt="pnpm" src="https://img.shields.io/badge/pnpm-10-f69220?logo=pnpm&logoColor=white">
  <img alt="测试" src="https://img.shields.io/badge/%E6%B5%8B%E8%AF%95-7900%2B%20%E5%8D%95%E6%B5%8B%20%C2%B7%20392%20e2e-2ea44f">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

<p align="center">
  审美归你，Agent 带来所有工具。<br>
  一张共享画布，Agent 通过正式接口和你一起写作、绘制、渲染和剪辑。一切都有版本、可溯源，而什么算好由你决定。
</p>

<p align="center">
  <a href="https://everythingviscreative.com"><b>everythingviscreative.com</b></a> · <a href="#试用桌面预览版">桌面预览版</a> · <a href="#快速开始">快速开始</a>
</p>

---

<p align="center">
  <img src="docs/images/zh-CN/hero.webp" alt="visCreative 网页界面：画布上有分镜脚本节点、手绘风关键帧（选中的一张带版本条和节点工具栏）、剪辑节点，右侧是 Codex 会话" width="100%">
</p>

## 原则

**机制归产品，提议归 Agent，决定归作者。** visCreative 做好创作所需的基础，并把 Agent 接入其中。审美和思考留给你：这正是优秀创作和普通创作最大的区别。

- **Agent 提方案，你来选。** 遇到开放的创作选择，Agent 给出几个不同方向并说明理由，而不是一个“最佳答案”。
- **你的作品归你。** Agent 只能对你写的内容提修改建议，不能替换你画的画格。删除你的文字、清理它派生的子工作区，都要你亲手确认。这些由网关强制执行，不靠提示词。
- **没有固定流程。** 分镜表、镜头预演和其他流程都是可选项，你可以跳过。
- **不在背后揣测你。** 什么算好由你来定：把你的做法告诉 Agent，读过草稿，再存成自己的 Skill。

## 亮点

|  |  |
| --- | --- |
| 🧑‍🤝‍🧑 **多 Agent，一张画布** | 在同一个空间里并行运行多个 Agent 会话（Codex、DeepSeek Harness、Claude Code、Antigravity、MiniMax Code 和 CodeBuddy）。每个会话有自己的记录，画布共享。 |
| ✍️ **写作的地方** | 任何文本节点都能打开成完整的文稿页：章节大纲、类似 Obsidian 的实时预览、可渲染可编辑的表格、全文查找替换、粗体和斜体快捷键、列表自动续写、带版本历史的自动保存，支持导入 TXT、Markdown 和 DOCX，文本节点下载为 Markdown。Agent 用锚定的修改建议和你协作，由你接受或拒绝；选区或章节可以拆成分镜，并和原文保持关联。 |
| 📖 **为长篇准备的作品** | 给小说或连载一个独立空间：章节有状态、目标字数和历史版本，没有画布干扰。章节可以拆成任意项目里的分镜，并固定在当时那一版原文上；原文更新后，由你对比、刷新或移动镜头。也可以把系列各集汇集成一部作品，导出 Markdown、DOCX 或可打印 PDF，并从自动备份或备份文件夹恢复。 |
| 🧍 **可交互 3D 场景** | 生成之前先把镜头摆出来：放置可摆姿势的人偶、道具和你自己的 `.glb` 模型，保存有名字的机位，再把机位存成图片或发送到预演画格。关节可在限位内旋转，也可以从预设姿势开始，或把一侧镜像到另一侧；还能用键盘微调物体和关节。场景可以独立存在，用不用都行。 |
| 🎥 **镜头预演** | 用压感画笔绘制画格，或导入自己的图，一个镜头可以有多格；再让 Agent 用代码渲染免费的白模预演。预演和付费生成是两个阶段：白模画面只有在你点确认后才会成为构图参考。 |
| 🧠 **你的 Skill，你的方式** | 把你的做法告诉 Agent，它用你的话起草 Skill，由你编辑和保存。版本不可变。设为全局，所有项目都用最新版本；也可以在某个项目里保留固定副本，什么时候更新、发布或重置由你决定。 |
| 📌 **由你掌握的记忆** | 把项目的规则、决定、视觉要求和连续性事实存下来，每个会话都能用上。Agent 只能提建议，你接受后才生效。各集可以通过系列共享记忆；创作习惯则记录你在所有项目里喜欢的协作方式。 |
| 💬 **读得下去的会话** | 连续的思考和工具调用折叠成一个工作块，生成的图片和视频以结果卡片展示，**立即发送**可以让排队消息插到当前回合之前。 |
| 🗂️ **工作项与看板** | 把目标交给根工作区里的 Agent，它会拆成若干子工作项派发下去，每项有自己的工作目录和 Agent 会话；画布节点和资产由整个项目共享。进度显示在「待办 / 进行中 / 待审阅 / 已完成」看板上；提问汇到跨项目收件箱；每一项都经你审阅改动后才算完成。看板是你的：卡片可以拖到任意一列，不要求理由。 |
| 🗑️ **最近删除** | 在项目切换菜单中删除项目，会停止 Agent 和生成任务，画布、历史与文件保留，可在设置 › 最近删除中恢复。永久删除会清理应用数据，另有默认不勾选的项目目录删除选项，并检查危险目录。 |
| 📦 **项目包** | 在项目切换菜单中导出项目为可移植的 `.visproject` 文件夹，导出前列出会带走与留在本机的内容，并提示本机路径、邮箱或疑似密钥。导入时把项目包当作不可信输入逐项校验，再作为新项目打开；Agent 会话、生成任务和撤销记录不会被带走。 |
| 🧭 **Agent 通过正式接口工作** | 每项能力只在协议注册表里声明一次，再以 `vis` 命令行和 MCP 服务的形式提供给 Agent。画布和数据库修改经正式接口完成；隔离后的 Codex 还可以读写自己的工作区文件。 |
| 🎞️ **生成结果自动回家** | 任务幂等、重启后可恢复；结果写回它本该去的那个画布槽位，并做修订号校验，不会悄悄覆盖更新的内容。 |
| 🕰️ **生成过的东西绝不丢** | 每个槽位保留完整的修订历史。悬停窥视旧版本，点击对比，再“设为当前”或“另存为节点”——不用花钱重新生成。 |
| 🔗 **看得见的来龙去脉** | 虚线表示结果由哪些节点生成而来；实线表示生成节点下一次将要使用的参考输入。 |
| ↩️ **尊重他人的撤销** | 你自己的画布操作可以撤销，刷新后依然有效。如果 Agent 或生成结果之后改过同一处，这一步会被拒绝，而不是覆盖他们的成果。 |
| 🎨 **接入真实服务，同样安全** | 内置 Mock 和本机代码渲染（HTML/anime.js/three.js → 图片或视频），另支持火山方舟、可灵、OpenAI 图片、阿里云百炼（万相）、MiniMax（图片、视频和音乐）和 Gemini，六家云端服务均已通过真实接口验证。API 密钥只存在 macOS 钥匙串或 Windows 凭据管理器中。 |
| 🎬 **从分镜到成片** | 一个分镜脚本节点装下整张镜头表和出场角色；按镜头生成首帧和视频，再用 **组装剪辑** 进入全屏剪辑器：裁切、变速、转场、字幕、徽标与画中画叠加、配乐。导出经 ffmpeg 渲染成普通视频节点。 |
| ✂️ **能精剪的剪辑器** | 源监视器支持插入、覆盖、提升和提取；另有滚动、滑移、滑动修剪，关键帧变换，按文字稿剪辑，删除静音和本机镜头检测。你改过的剪辑，Agent 只能提交新版本建议，由你对比后一步接受，也能一步撤销。还可以按时间点写批注，查看每次导出的实测质检报告，重新链接丢失的素材，并导出 OTIO 或 FCPXML 工程交给其他剪辑软件。 |
| 🎵 **画布上的音频** | 上传音频，在波形节点中播放、拖动进度，或用 Mock 生成音乐与音效。音频沿用图片、视频的版本历史、参考输入和生成流程。 |
| 🎥 **视频参考** | 用画布片段引导 Seedance 2.0 和已注册的 Seedance 2.5、2.6。提示词面板提前显示封面、时长、模型限制与托管状态；媒体托管使用你自己的 TOS 存储桶。 |
| 📚 **资产库** | 点顶栏的 **资产库** 按类型、分类和标签浏览项目里的素材，也可以在画布节点的大图预览详情栏里直接给素材打标签。你发起后，项目的资产库会话为素材起名、分类、打标签（手改的字段始终优先，每轮整理都能撤销），并建议把同一主体的素材归成设定——人物、场景、物品和风格——经你确认后生效。素材可以直接拖到画布上；在脚本编辑器里可以从资产库选设定入镜。把项目设为系列的一集，就能在各集之间共享设定：每集保留自己固定版本的副本，只在你选择时才更新。 |
| 🖱️ **像工具一样顺手的画布** | 按类别、脚本镜头顺序（跳过空镜头）或原地整理（避开未选节点），预览自动或 1–8 列布局，一次撤销最多 1000 个受影响节点。Agent 的整理建议显示在安静的建议栏与会话卡片中，由你预览当前布局后应用或忽略。多选工具栏提供对齐、等距分布和原地整理；拖动时显示边缘与中心吸附线，按住 Alt 可暂停吸附。带模型与参数选择的浮动提示词面板、⊕ 快速延伸、右键菜单、复制/粘贴/创建副本、下载、小地图，以及资产库与会话共用的侧栏。在 **主页**（<kbd>⌘ ⇧ O</kbd>）里切换项目、作品和系列，用命令面板（<kbd>⌘ K</kbd>）执行各种命令。 |

## 细节一览

示例制作：动画系列「山海少年」第一集「晨光」。所有画面都在本机渲染，Agent 对话全部是脚本化的；`pnpm --filter @vis/web readme-shots` 可以重新生成这些截图（见[开发](#开发)）。

<table>
  <tr>
    <td colspan="2"><img src="docs/images/zh-CN/writing.webp" alt="《晨光》写作页：章节大纲、Markdown 即时预览与渲染后的三列表格"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>写作页</b>——章节大纲、即时预览与可编辑表格，让文稿集中在一处；从任意文本节点打开写作页。</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-CN/writing-review.webp" alt="Agent 锚定在开场段落的修改建议，显示原文、替换文字以及接受和拒绝按钮"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>建议由你决定</b>——Agent 把建议留在对应段落旁，只有你接受后，原文才会改变。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/previz.webp" alt="画布上的镜头预演卡片：两幅手绘画格、白模构图标记和本机渲染的白模预演行"></td>
    <td width="50%"><img src="docs/images/zh-CN/previz-editor.webp" alt="全屏画格编辑器：手绘山脊与提灯人物、两个画格和运镜备注"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>镜头预演</b>——每个镜头可画多格；先审阅免费的本机白模预演，再决定是否采用白模画面作为构图参考。</sub></td>
    <td align="center"><sub><b>画格编辑器</b>——在全屏工作区里绘制、导入、排序并添加运镜备注，画作由你掌控。</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-CN/scene-editor.webp" alt="3D 场景编辑器：一个人偶摆出指向姿势，选中的右肩上有旋转手柄，右侧是预设姿势、镜像和关节列表" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>3D 场景</b> — 摆好人偶、道具和机位，再把画面存成图片或送到预演画格。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/skills.webp" alt="设置中的我的 Skill：已保存的叙事方法，以及标有有新版本可用和已在此项目修改的项目副本"></td>
    <td width="50%"><img src="docs/images/zh-CN/skill-draft.webp" alt="Agent 会话中的作者叙事方法，以及带审阅和丢弃按钮的待决定 Skill 草稿卡片"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>我的 Skill</b>——保存自己的方法，每个项目保留固定版本副本；何时更新、重置或发布本地改进，由你决定。</sub></td>
    <td align="center"><sub><b>从对话到 Skill</b>——让 Agent 按你描述的方法起草，审阅后再决定是否加入自己的 Skill。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/turn-view.webp" alt="会话中的工作块、本机渲染的铜灯视频结果卡片，以及带立即发送按钮的排队消息"></td>
    <td width="50%"><img src="docs/images/zh-CN/cleanup-card.webp" alt="子工作区清理审批卡片：声音与剪辑工作项、删除影响，以及删除和保留按钮"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>读得下去的会话</b>——工作步骤折叠，结果独立可见；用立即发送让新指示插到当前回合之前。</sub></td>
    <td align="center"><sub><b>清理由你确认</b>——Agent 可以请求清理自己的子工作区，由你决定；画布内容与素材保留。</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-CN/script.webp" alt="分镜脚本编辑器：五个镜头，含时长、转场、画面描述、景别、运镜、人物和场景"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>分镜脚本</b>——一个节点装下整张镜头表。从资产库选人物和场景入镜；负责的 Agent 写首帧和视频提示词，批量生成补齐每个镜头。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/script-cast.webp" alt="分镜设定：人物参考图、描述及镜头使用情况"></td>
    <td width="50%"><img src="docs/images/zh-CN/script-prompts.webp" alt="分镜提示词：每个镜头单独保留首帧和视频提示词"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>参考设定</b>——人物、描述和参考图集中管理。</sub></td>
    <td align="center"><sub><b>镜头提示词</b>——每个镜头单独保留首帧和视频提示词。</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-CN/timeline.webp" alt="全屏剪辑器：素材栏、带字幕和系列徽章的预览，以及字幕、徽章叠加、视频片段和配乐轨道"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>剪辑器</b>——字幕、徽标叠加、1.5 倍速和交叉淡化的片段、带波形的配乐。预览与导出一致。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/timeline-assemble.webp" alt="分镜脚本节点连到剪辑节点，剪辑节点再连到导出的视频"></td>
    <td width="50%"><img src="docs/images/zh-CN/timeline-inspector.webp" alt="剪辑器中选中一个视频片段，检查器显示入点出点、速度预设、片段音量和淡入淡出"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>分镜 → 剪辑 → 成片</b>——组装剪辑取每个镜头的最新视频；导出结果作为普通视频节点回到画布。</sub></td>
    <td align="center"><sub><b>片段检查器</b>——为选中的片段调整入出点、保持音调的变速、音量和淡入淡出。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/library-media.webp" alt="资产库素材页：音频、图片、视频按类型和分类分组，可按标签筛选"></td>
    <td width="50%"><img src="docs/images/zh-CN/library-settings.webp" alt="资产库设定页：两个角色带系列版本、系列有新版本、本地已修改徽章，以及本集还没用的系列设定"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>资产库素材</b>——你发起后，资产库会话为素材起名、分类、打标签；手改的始终优先。</sub></td>
    <td align="center"><sub><b>设定与系列</b>——每集保留系列人物、场景和风格的固定版本副本，只在你选择时更新。</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/images/zh-CN/board.webp" alt="工作看板：导演工作项和它的子工作项分布在待办、进行中、待审阅、已完成四列，其中一个 Agent 在等待回复"></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><sub><b>工作看板</b>——导演派发了四项任务：一项等你回答，一项待审阅，一项已完成。各项目可独立设置运行上限。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/review.webp" alt="工作项审阅抽屉：Agent 的完成报告和改动关键帧的前后对比"></td>
    <td width="50%"><img src="docs/images/zh-CN/inbox.webp" alt="收件箱：一个带回复框的 Agent 提问，和一份带审阅按钮的完成报告"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>审阅抽屉</b>——Agent 的报告，以及这一轮新增或修改的每个节点。通过，或打回（意见可选）。</sub></td>
    <td align="center"><sub><b>收件箱</b>——所有项目的报告和提问集中在一处，直接回复，或打开审阅。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/versions.webp" alt="查看关键帧的旧版本，可设为当前或另存为节点，上方是节点工具栏"></td>
    <td width="50%"><img src="docs/images/zh-CN/context-menu.webp" alt="图片节点的右键菜单"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>版本历史</b>——窥视、对比、恢复，或从任意历史结果分出新节点。</sub></td>
    <td align="center"><sub><b>右键菜单</b>——设置类别、创建剪辑、复制、创建副本、发给 Agent、以它为参考生成、下载。</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/zh-CN/series.webp" alt="项目切换菜单：两集归在「山海少年」系列下"></td>
    <td width="50%"><img src="docs/images/zh-CN/providers.webp" alt="生成服务设置对话框，显示演示用火山方舟服务、模型 ID 和密钥已保存状态"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>系列</b>——项目切换菜单里，各集归在所属系列下。</sub></td>
    <td align="center"><sub><b>生成服务设置</b>——按类型添加服务，在应用里选区域和模型；密钥直接写入系统凭据库，之后不再显示。</sub></td>
  </tr>
</table>

## 工作原理

```mermaid
flowchart LR
  subgraph Browser["浏览器"]
    UI["网页界面<br/>画布 · 会话 · 设置"]
  end
  subgraph Host["网页宿主（127.0.0.1）"]
    WH["令牌 + Host/Origin 校验<br/>素材流式读取 · 上传"]
  end
  subgraph Daemon["studiod 本地后台"]
    GW["Gateway<br/>unix socket 上的 JSON-RPC"]
    CV["画布核心<br/>节点 · 槽位 · 修订 · 撤销"]
    WB["任务管理<br/>空间 · 会话 · Agent 运行时"]
    WK["工作项<br/>派发 · 名额 · 收件箱 · 审阅"]
    GEN["生成<br/>任务 · 重试 · 回填"]
    DB[("每个空间一个 SQLite<br/>+ 内容寻址的文件")]
  end
  subgraph Agents
    CX["Codex<br/>codex app-server"]
    DS["DeepSeek Harness<br/>dsh --profile acp"]
    CC["Claude Code"]
    ACP["MiniMax Code · CodeBuddy<br/>Antigravity（ACP）"]
  end
  subgraph Providers["生成服务"]
    MK["Mock"]
    RD["本机代码渲染<br/>HTML/anime.js/three.js → 媒体"]
    CLOUD["云端服务<br/>方舟 · 可灵 · OpenAI<br/>百炼 · MiniMax · Gemini"]
  end

  UI <-- WebSocket --> WH <--> GW
  GW --> CV & WB & GEN & WK
  CV & WB & GEN & WK --> DB
  WK -- "任务说明 · 回复 · 审阅意见" --> WB
  WB -- 启动 --> CX & DS & CC & ACP
  CX & DS & CC & ACP -- "vis CLI / MCP" --> GW
  GEN --> MK & RD & CLOUD
  GEN -- "回填到槽位" --> CV
```

**完整的一圈：** 你引用几个节点、给 Agent 发消息 → Agent 用 `canvas.get` 读取它们 → 调用 `generation.submit` 并指定目标槽位 → studiod 交给生成服务执行，完成后把结果作为新修订写进该槽位 → 所有打开的窗口收到 `slot.revised` 事件，画布原地更新。

**加上工作项：** 根工作区里的任意会话调用 `work.dispatch` 建直接子工作项 → 子项 Agent 共享项目画布，用 `work.report` 报告（`question`、`blocked` 或 `done`）→ 报告发给父工作区的第一个未归档会话（按 `createdAt`、ID 升序）并进入你的收件箱，`done` 让卡片进入待审阅 → 你通过或打回。会话不再分协调者、执行者和普通对话。不设全局运行上限。各项目可独立限制进行中的工作项数量（1–32，留空不限）。升级后，只要项目有空位，原先排队的工作项就可能自动开始。回收会停下 Agent，保留工作项以便继续。只有用户能删除：停止并移除该项及子项、归档会话；工作目录和全部画布节点始终保留。本轮改动只取该工作项会话的画布事件，`changeCount` 按节点去重，`lastSeq` 记录各节点最近改动用于排序。

子项收到派发、回复或审阅反馈后结束回合却没有报告时，上级会收到通知，每个已投递批次最多一条，并附上子项最后回复的 500 个字符及尚未结束的生成任务数量。不会停止工作或移动卡片；看板提示在子项开始下一回合或报告后清除。这类通知最多唤醒上级两次，后续通知只进入你的收件箱。报告或你本人对卡片的操作（如激活、回收）会重置次数，上级自己回收再激活不会。上级可以不带 `replyTo` 回复以重启子项，也可以回收或继续等待。

会话区把连续的思考、计划和工具调用折叠成一个工作块，显示用时和工具数，展开可看完整步骤。生成结果以卡片留在工作块之外，可以预览、定位或引用。思考和计划内容取决于 Agent 适配器是否提供。

输入框工具行可按会话选择模型与思考强度，可选项来自 Agent；选择「默认」沿用 Agent 默认。切换模型时不支持的强度会恢复默认，运行中修改从下一回合生效。 Claude 也支持会话与子会话的模型、思考强度设置：SDK 目录声明各模型支持的强度。目录读取失败会返回不可用错误，后续可重试；回合仍可使用已有设置或默认值。运行时按每次新读的认证设置哈希缓存目录。明确选择的会话模型优先于 `VIS_CLAUDE_MODEL`，再使用 SDK 默认值；`default` 别名表示沿用这些默认值。Claude 不提供速度档位。

当你明确指定，或你编写的技能、工作流要求时，Agent 也可以设置直接子项的模型、思考强度和速度档位（RFC 0049）：先用 `work.agentOptions` 读取准确选项，再向 `work.dispatch` 传 `agentConfig`，或用 `work.setAgentConfig` 修改已有子项的主会话，最后通过 `work.get` 确认。省略设置时使用子项 Agent 的默认值；Agent 仍不能修改自己的会话设置。

几条贯穿始终的原则：

- **唯一的能力注册表。** `packages/protocol` 声明每个方法的参数、调用方（`ui`、`agent`）和说明；命令行、MCP 服务和 `capabilities.describe` 都由它生成。
- **SQLite 是事实来源。** 每个空间一个 `space.db`，外加不可变、按内容寻址的文件。内容写入是乐观并发（`expectedRevision`），布局写入以最后一次为准。
- **昂贵的事绝不意外重复。** 生成服务超时、又无法确认对方是否已接单时，任务进入 `unknown`，不会自动重新提交。
- **严格的模块边界。** 界面包只依赖协议；画布核心与任务管理核心互不依赖，经端口协作。`pnpm check` 中的 `scripts/check-boundaries.mjs` 负责校验。

## 试用桌面预览版

适用于 **Apple 芯片 Mac** 和 **Windows 10/11 x64** 的桌面应用预览版在 [Releases](https://github.com/aliuda/visCreative/releases) 页面；项目介绍见 [everythingviscreative.com](https://everythingviscreative.com)。

<!-- release:begin -->
**最新预览版：[0.2.0-preview.8](https://github.com/aliuda/visCreative/releases/tag/v0.2.0-preview.8)**（2027-01-02）

更多斜杠命令。在对话中输入 /，就能使用当前 Agent 自带的命令。模型选择、今日用量、素材库和看板也更清晰好用。

[macOS（Apple 芯片）](https://github.com/aliuda/visCreative/releases/download/v0.2.0-preview.8/visCreative-0.2.0-preview.8-arm64.dmg) · [Windows（x64）](https://github.com/aliuda/visCreative/releases/download/v0.2.0-preview.8/visCreative-0.2.0-preview.8-win-x64-setup.exe) · [SHA256SUMS](https://github.com/aliuda/visCreative/releases/download/v0.2.0-preview.8/SHA256SUMS)
<!-- release:end -->

- **macOS：** 下载 `.dmg`，把 visCreative 拖到“应用程序”后打开。预览版尚未公证，macOS 会拦截第一次启动：在 **系统设置 › 隐私与安全性** 里点 **仍要打开**。数据保存在 `~/Library/Application Support/visCreative`。
- **Windows：** 下载并运行 `-win-x64-setup.exe`。安装程序尚未签名，SmartScreen 会发出提示：点 **更多信息 › 仍要运行**（开启智能应用控制时，未签名应用可能被直接拦截）。只为当前用户安装，可以选择安装目录。数据保存在 `%APPDATA%\visCreative`。Windows 上没有 macOS 那样的 Agent 沙箱：Agent 以你的用户身份运行，应用自身的权限和审批规则仍然生效。

应用不需要 Node.js、pnpm 或 ffmpeg：它自己启动后台服务，并内置 LGPL 版 ffmpeg（源码随每个版本一起提供）。要用的 Agent 命令行仍需自行安装并登录；本机渲染需要 Google Chrome（Windows 上也可用 Microsoft Edge）。Intel Mac 版本稍后提供。预览版暂不自动更新：下载新的 DMG 或安装程序即可更新，数据会保留。

## 快速开始

**环境要求：** Node.js 24+、pnpm 10（通过 Corepack；Node 25 起不再自带 Corepack，需先运行 `npm install -g corepack`）、`PATH` 上有 `ffmpeg`/`ffprobe`（7 或更高版本）、Google Chrome（本机渲染与 e2e 测试需要）。要和 Agent 对话，需要已安装并登录 [Codex](https://github.com/openai/codex) 和/或 DeepSeek Harness（`dsh`）；visCreative 只负责启动它们，不打开它们的凭据文件。通过 `npx @deepseek-ai/dsh web` 安装的 DeepSeek 也能自动找到，无需全局安装；先自行运行一次完成安装和登录，visCreative 不会自动下载 dsh。

请先安装官方 Antigravity CLI（`agy`），将它加入 `PATH`，或通过 `VIS_AGY_PATH` 指定程序路径。Antigravity 使用当前认证可用的模型，原生文件写入需经 visCreative 审批。如果你已在终端中登录 `agy`，visCreative 可以直接使用当前登录状态。也可以在启动环境中设置 `GEMINI_API_KEY` 后重启 visCreative；我们更推荐这种方式，可以避免个人 Google 账号的服务条款风险，设置密钥后会优先使用密钥。使用 Google Cloud 按量付费或 Gemini Enterprise 时，请配置应用默认凭据（ADC），设置 `AGY_ADC_AUTH=true`，并取消设置 `GEMINI_API_KEY`。在 macOS 上，只有 visCreative 直接启动 Google 官方签名的 `agy` 程序时，才能复用终端中的登录状态。如果 `PATH` 中的 `agy` 是包装脚本（例如用来设置代理的脚本），请将 `VIS_AGY_PATH` 指向真正的程序，并通过 `HTTP_PROXY` 和 `HTTPS_PROXY` 把代理传给 visCreative。此时沙箱只允许这个程序调用系统钥匙串工具，Agent 自己运行的命令仍无法访问钥匙串和 `~/.gemini`，`agy` 自身的 MCP、钩子和插件配置也会被锁定。由于其他会话也能写入同一个工作区，这种模式下 `agy` 看不到任何 `.agents` 或 `.agent` 文件夹，其中的 MCP 服务器、钩子、插件、技能和规则都会被忽略。复用登录状态的会话把 `agy` 的状态保存在单独的文件夹中，与没有这些保护的 `agy` 启动（例如通过包装脚本或使用密钥）分开，因此两者可以同时运行；在两种方式之间切换的会话可能会开始新的 `agy` 对话。在 macOS 上，`agy` 始终在沙箱中运行，包括 visCreative 读取模型列表时。`agy` 运行的每条命令都需要你批准。在 macOS 上，每条命令都在 `agy` 自己创建的终端中运行，沙箱只允许访问这些终端，因此 `agy` 无法打开你自己的终端，也无法向其中输入内容。visCreative 会把 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY` 代理设置传给 `agy`；在必须通过代理联网的网络中，`agy` 依赖这些设置。Antigravity 未登录时，会话会用你的界面语言给出提示。详见[官方 ACP 指南](https://antigravity.google/docs/ide/extensions/acp/)与 [Google 企业版 ADC 指南](https://antigravity.google/docs/enterprise/#setting-up-application-default-credentials-adc)。

Claude Code 认证会在每回合和运行时模型目录查询时重新读取 `$CLAUDE_CONFIG_DIR/settings.json` 的 `env`，只转发字符串类型的 `ANTHROPIC_*`（含模型映射）、`CLAUDE_CODE_OAUTH_TOKEN`、`CLAUDE_CODE_USE_BEDROCK`、`CLAUDE_CODE_USE_VERTEX`、`AWS_REGION`、`AWS_PROFILE`、`CLOUD_ML_REGION`、AWS 访问/密钥/会话/bearer 凭据、`GOOGLE_APPLICATION_CREDENTIALS`、HTTP(S)/NO_PROXY（含小写）及 `NODE_EXTRA_CA_CERTS`（目录未设置或为空时回退到 `~/.claude/settings.json`；开头的 `~` 会展开为主目录）。设置中的值覆盖已导出的环境变量，适配器自身的变量仍优先，用户指令、hooks 和其他设置仍不加载。Claude 通过 vis MCP 使用画布，在 macOS 沙箱内或 Windows 上保留原生工具并使用共享审批；macOS 仅有钥匙串登录或缺少沙箱时保留受限工具，并提示完整工具需要设置中的环境认证或 `CLAUDE_CODE_OAUTH_TOKEN`。完整工具使用 `CLAUDE_CONFIG_DIR=<dataDir>/agents/claude`，macOS 沙箱拒绝读取用户真实配置；受限回退恢复用户配置并禁用 Bash。旧恢复 ID 可能正常报错，需要新建会话。Windows 自动模式下 Bash 仍须审批，工作区/项目内读取自动放行，其他读取询问；问题写在回复里。vis 令牌仅放入 MCP 服务环境，不转发 GitHub 令牌。

Windows 11 x64 工具链需要先安装 Python 3 和带「使用 C++ 的桌面开发」工作负载的 Visual Studio 构建工具：better-sqlite3 13.x 在本机编译。同时安装 ffmpeg，完成后重新打开终端以刷新 `PATH`：

```powershell
winget install Microsoft.VisualStudio.2022.BuildTools --override "--quiet --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
winget install Gyan.FFmpeg
```

共用 lockfile 覆盖 macOS、Linux、Windows 的 x64/arm64 平台包，不代表所有架构都已支持运行。已支持 Windows 11 x64（RFC 0022）：studiod 使用命名管道，密钥存进凭据管理器，Codex 和 dsh 不经 shell 启动，Agent 使用运行时生成的 `vis.cmd`。Windows 上还需要安装 Visual Studio 构建工具（C++ 桌面开发，用于编译 better-sqlite3）、ffmpeg（`winget install Gyan.FFmpeg`），并打开开发者模式，让符号链接相关的安全测试能创建链接。本机渲染和浏览器 e2e 可通过 `VIS_CHROME_PATH` 指定浏览器；默认在 Windows 查找 Chrome 或 Edge，macOS 保留原有 Chrome 路径。

```sh
corepack enable   # Node 25+：先运行 npm install -g corepack
pnpm install
pnpm fonts:fetch   # 下载内置字幕字体（OFL），按 SHA-256 校验，不进仓库

# 终端 1：后台（数据在 ~/.vis-dev，可用 VIS_DATA_DIR 覆盖）
pnpm dev:studiod

# 终端 2：网页界面；打开输出的 http://127.0.0.1:…/#t=… 链接
pnpm dev:web
```

macOS 上 Codex、dsh 与通过环境变量认证的 Claude 使用外层沙箱：允许工作区写入和联网，禁止读取生成密钥、应用令牌和数据库。各 Agent 自己的配置目录仍可读写（含自身凭据：`CODEX_HOME`、`~/.dsh`，或 Claude 隔离的 `<dataDir>/agents/claude`），但读不到其他 Agent 的（`~/.codex`、`~/.dsh`、`~/.claude`、`~/.claude.json`）。Windows 上不加隔离沙箱，允许命令和写入；只在信任的项目里使用 Agent，详见安全说明。

也可以不开浏览器，用终端客户端跑同一条链路：`pnpm dev:client`（输入 `/help` 查看命令）。

桌面外壳（RFC 0046）可从源码运行：`pnpm dev:desktop`。它会启动或连接同一数据目录的 studiod，并在自己的窗口里显示界面。依赖安装允许 Electron 下载可执行文件；Electron 45 也会在首次使用时补齐缺失的文件。

在 macOS 上运行 `pnpm --filter @vis/desktop dist:mac`，会构建临时签名（ad-hoc）的 Apple 芯片 DMG，默认写入 `artifacts/desktop/dist/`。脚本构建仓库和外壳、校验或下载字幕字体及许可证、暂存运行资源，并单独为 Electron 重编译 SQLite，不改动源码依赖。将 `VIS_PACKAGE_FFMPEG_DIR` 指向包含 LGPL `ffmpeg`、`ffprobe`、同目录 dylib、许可证及 `BUILDINFO.json` 的构建输出，运行文件会平铺复制到 `resources/ffmpeg/`；源码归档在应用外单独托管。通过 `VIS_FFMPEG_SOURCE_URL` 指定下载位置，暂存时会生成列出准确版本、许可证及归档哈希的书面源码提供说明。未设置 URL 时会警告，并以「可向分发者索取」措辞供本地预览使用；d1 发布必须要求 URL，并在源码下载中包含准确构建配方。Agent 的 PATH 会在登录 shell 的工具路径之后追加内置 ffmpeg/ffprobe 目录作为后备，因此用户自行安装的版本仍优先。此 LGPL 构建没有 libx264，请使用 h264_videotoolbox 或 libopenh264。未设置 ffmpeg 目录时构建会明确警告，媒体操作使用 `PATH` 中的 ffmpeg。

`VIS_DESKTOP_OUTPUT_DIR` 可迁移暂存文件、安装包和默认缓存（默认 `artifacts/desktop/`）；`electron_config_cache`、`ELECTRON_BUILDER_CACHE` 可分别覆盖 Electron 与打包器下载缓存。路径可用绝对路径，仓库不写入机器专有路径。`dist:mac --x64` 选择独立的 Intel 目标，尚未验证。此阶段不使用 Developer ID 或公证；正式签名和更新留待后续步骤。挂载 DMG 并复制应用后，可运行 `VIS_PACKAGED_APP="<复制目标>/visCreative.app" pnpm --filter @vis/desktop test:packaged`。测试隔离数据及项目目录，仅使用 mock 和本地生成，明确报告缺少 H.264 编码器或 Chrome 时的跳过，并在清理前关闭自己启动的 studiod。`test:smoke` 继续检查源码外壳；两种桌面验收均不计入 `pnpm check` 或网页 e2e。

在 Windows x64 主机上，`pnpm --filter @vis/desktop dist:win -- --version <version>` 使用同一套暂存和打包配置，在输出目录下生成 `dist/win-unpacked/` 与 `dist/visCreative-<version>-win-x64-setup.exe`。从 `0.2.0-preview.1` 起，macOS 和 Windows 预览版共用同一个版本号和同一次发布。两个打包命令都接受 `--version <semver>`（或 `VIS_DESKTOP_VERSION`）；该覆盖会用于暂存应用、安装包，以及编译进应用和后台服务的版本号，默认取 `apps/desktop/package.json`。明确指定版本时还会确定构建渠道：`0.1.0-preview.3` 这样的预发布版本为 `preview`，其余为 `release`。源码构建和未指定版本的安装包都是 `dev`（RFC 0063）。维护者的发布任务还可以设置 `VIS_TELEMETRY_ENDPOINT`（一个 https 地址），它会编译进应用；未设置时以及在其他所有构建中，应用都没有遥测功能。Windows 媒体包沿用 `VIS_PACKAGE_FFMPEG_DIR` 接口，包含 `ffmpeg.exe`、`ffprobe.exe`、同目录 DLL、`LICENSES/`、声明 `win32` / `x64` 的 `BUILDINFO.json`，以及单独托管的 `source/`。打包时生成源码提供说明，`source/` 不进入应用。未签名安装器允许按用户选择安装目录；SmartScreen 可能需要点 **更多信息 › 仍要运行**，智能应用控制可能拦截未签名应用。

对 `win-unpacked` 运行 `pnpm --filter @vis/desktop test:packaged`；`VIS_DESKTOP_EXECUTABLE` 可指定其他可执行文件。严格内置媒体模式同样适用于 Windows：应用和等同 Agent 的 shell 只能使用系统工具及内置媒体回退，测试检查运行时 `vis.cmd`、本地截取和不透明渲染，最后停止隔离的 studiod 并等待其退出，以便再次打包时能替换可执行文件。

桌面及安装包图标在打包时从网站的 `favicon.svg` 生成，不维护第二份图案。macOS 应用和 DMG 使用带透明边距的 Apple 图标网格；Windows 可执行文件及 NSIS 安装器使用同一图案的 256 像素版本。

内置 `vis` 启动器支持从其他 bin 目录建立符号链接。打包时记录暂存架构并拒绝不匹配的目标；Intel 通过独立的 `dist:mac --x64` 暂存流程构建。本地截取、mock 视频和不透明渲染优先使用 x264，并提供 LGPL 编码器回退；时间线导出保持硬件优先。编码器探测失败后，下次请求会重新探测。

严格内置媒体验收可设置 `VIS_PACKAGED_REQUIRE_BUNDLED_MEDIA=1`：要求内置 ffmpeg、许可证及书面源码提供说明，不允许将源码归档装入应用，不允许 libx264，并确认测试 `PATH` 中找不到 ffmpeg。使用仅包含系统目录的 `PATH`，并设 `SHELL=/usr/bin/false` 阻止导入登录 shell 的 PATH，通过 Node 的绝对路径启动测试。arm64 的 LGPL ffmpeg 9.0.2 已通过此验收，mock 视频和本地渲染均选择 VideoToolbox。

可用 `pnpm build:ffmpeg:mac --arch arm64` 从锁定版本的源码构建 macOS LGPL 媒体工具包（Intel 使用 `--arch x64`）；构建工具、输出与缓存设置、许可证及验证方法见 [RFC 0046 步骤 c2](docs/rfc/0046-desktop-app.md#as-built-step-c2-2026-11-13)。 Windows x64 uses the same ten pinned components plus MIT NVENC/AMF headers, the oneVPL dispatcher and Zlib-licensed zlib for required PNG/APNG support, built by `node scripts/build-ffmpeg-windows.mjs` on Ubuntu 24.04 with mingw-w64/MSVCRT. The Windows FFmpeg workflow builds and verifies the DLL bundle on Windows, then produces a runtime ZIP, a separate exact-source TAR and SHA256SUMS without publishing; it supports manual dispatch and archive trial pushes to `ffmpeg-build/**`. Run `node scripts/ffmpeg/verify-windows.mjs <out>/win32-x64` for licence, import-closure, media and relocation checks; the Media Foundation trial is skipped when unavailable. The cross-build still needs its first Actions acceptance; see [Windows FFmpeg](docs/rfc/0046-desktop-app.md#as-built-windows-ffmpeg-2026-11-13).

### 本机渲染与自备库

如需在 macOS 上渲染 3D 静帧或旋转动画，请单独安装 [Baku 0.6.1](https://github.com/anomalyco/baku/releases/tag/v0.6.1)。将 `VIS_BAKU_PATH` 指向 `ba` 的绝对路径，或把它加入守护进程的 `PATH`。在该环境下启动 studiod，查看 `vis guide baku-3d` 或[示例技能](skills/baku-3d/SKILL.md)。Cycles 默认使用 CPU。仅在明确选择后使用 Metal，首次编译可能耗时数分钟或崩溃。visCreative 不附带 Baku 二进制文件或源码。

本机渲染内置 MIT 许可证的 anime.js 4.5.0（`/lib/anime.js`），以及 rough.js 和 three.js。也可直接使用 JavaScript。页面离线运行，通过 `window.vis.seek(t)` 接收秒数；anime.js 时间轴须暂停，并将 `t` 换算为毫秒。

如需其他库，请自行创建 `<dataDir>/render-libs/`（开发环境为 `~/.vis-dev/render-libs/`），将浏览器 JavaScript 文件直接放入其中。文件名须匹配 `^[A-Za-z0-9._-]+\.js$`，例如 `helper.js` 对应 `/lib/helper.js`。不接受子目录或指向该文件夹外的符号链接。内置的 `anime.js`、`rough.js` 以及所有 `three*` 名称保留给产品。渲染时重新读取文件，新增或替换后无需重启后台服务。请将应用数据目录放在项目和 Agent 工作目录之外。

visCreative 不内置、不依赖、不下载、不安装 GSAP。GSAP 由 Webflow 单独许可；作者须自行阅读并接受其许可证，再将自备的 `gsap.js` 放入 `render-libs`。已有 HTML 若加载 `/lib/gsap.js`，在提供文件前会以本地化的 `render.lib_missing` 原因失败。只有作者明确说明库已可用，Agent 才可使用，且不得自行安装或写入 `render-libs`。网关权限以及命令、文件审批规则继续生效。

### 接入真实生成服务

1. 点右上角的 ⚙︎（或按 <kbd>⌘</kbd> <kbd>,</kbd>）。
2. 在**生成服务**里点 **+ 添加服务**，选择服务类型：**火山方舟**、**可灵**、**OpenAI 图片**、**阿里云百炼（万相）**、**MiniMax** 或 **Gemini**（六项均已通过真实接口验证）。区域保持预选即可；如果使用自己的网关或专属地址，选择**自定义地址**（需兼容该服务的接口，密钥会发送到该主机）。使用自定义地址时，在**接口路径**里填写各操作的路径，留空时直接请求 Base URL；请求和响应格式仍需与所选服务一致。然后添加模型：已知模型一键添加，也可以填自定义模型 ID（方舟填控制台里的模型 ID 或推理接入点 ID）。已知模型上的**已弃用**或**地区限制**标记表示厂商即将停用该模型或只在部分地区提供，悬停可查看说明；已保存的模型不会被自动改动。默认模型和每日上限在**默认模型与额度**里。
3. 粘贴 API Key，点 **保存密钥**。密钥写入 macOS 钥匙串或 Windows 凭据管理器（服务名/resource 为 `vis-creative.provider`），输入框随即清空。
4. 选好默认模型，新建一个生图节点，写下提示词，点生成。每个节点都可以在提示词面板里单独切换模型和参数。

OpenAI 图片和 Gemini 设置中的**测试连接**会读取已保存服务的模型列表，不会发起生成任务。自定义网关需提供 `/models` 路径才能测试。连接失败或生成提交结果无法确认时，界面会用当前语言显示网络故障原因或 HTTP 状态。无法确认的提交仍标记为**结果未知**，应用不会自动重发。

需要代理时，在启动 studiod 的环境中将 `HTTP_PROXY` 或 `HTTPS_PROXY` 设为 HTTP 或 HTTPS 代理地址，更改后重启 studiod。自动启用代理时，遇到不支持的设置会改为直连。显式启用代理时，地址必须有效。启动程序会遵循 `NO_PROXY` 并保留 TLS 证书校验。要直连，请从 `NODE_OPTIONS` 移除 `--use-env-proxy`，并设置 `NODE_USE_ENV_PROXY=0`。Codex 也会收到这些代理变量，但含用户名或密码的地址除外。在 Windows 上，如果没有可用的代理变量，支持该功能的 Codex 版本会使用系统代理。

音频上传接受 MP3、WAV、M4A、AAC、OGG、FLAC；只有音轨的 MP4/WebM 也会识别为音频。音频节点显示波形、播放控件和时长，同一时刻只播放一个节点。设置里可填写音频模型并选择默认值；未配置默认值时使用 **Mock 音乐**（`mock-music-1`），也可选 **Mock 音效**（`mock-sfx-1`）。视频生成可以引用音频节点；方舟不支持的音频参考会在本地拒绝。真实 Seed-Audio 生成待取得官方接口文档和邀测资格后接入，仅填写音频模型 ID 不会启用适配器。本期不做 TTS。

使用 **MiniMax 音乐**时，在已有 MiniMax 服务的音频模型里添加 `music-3.0`（推荐）、`music-2.6` 或兼容的自定义模型 ID。在音频节点选择该模型，也可以设为默认音频模型。可填写歌词、开启纯音乐模式，或两者都不设置，让模型根据提示词生成歌词。生成的 MP3 或 WAV 会显示实测时长，可用于时间线。根据 [MiniMax 官方说明](https://platform.minimax.io/docs/api-reference/music-generation.md)，自 2026 年 8 月 20 日起，音乐 API 仅面向已有付费用户。本地取消后仍可能计费。

Seedance 2.0、Seedance 2.5（`doubao-seedance-2-5-260628`）和 Seedance 2.6（`doubao-seedance-2-6-261215`，需先在方舟控制台为账户开通）支持视频参考。在**生成服务 → 媒体托管**中配置自己的火山引擎 TOS 存储桶，并把密钥保存到系统凭据库。参考片段会离开本机上传到该桶；签名链接到期前，持有链接的任何人都能读取它。建议给配置的前缀添加 3 天后删除对象的存储桶生命周期规则。在视频节点的提示词面板中选择支持的模型并添加画布视频参考，就能提前查看封面、每段时长、数量和总时长限制；仅在所选模型需要托管且尚未配置时显示设置入口；Mock 等本地模型无需托管即可使用。参考编号按图片、视频、音频分别计数，提交时将节点引用标记转换为所选 Seedance 模型对应的引用名称。限制以所选模型为准。如果这里无法读取时长元数据，面板会说明仍可提交，由服务端校验片段。视频参考时长会增加计费 token；参考素材不能与首帧或首尾帧模式混用，方舟会拒绝包含真人面孔的上传参考图片或视频。视频参考的付费验收已通过（RFC 0043 §9）。

生成面板和剧本提示词中的 `@` 可搜索已连接的参考素材，以及「画布上」分组里兼容的未连接素材（包括隐藏的工作节点）。选择画布素材会先连接，再插入编号标签；删除标签不会断开连接。画布结果按层级从上到下最多显示 50 个匹配项，超出时提示缩小搜索范围，达到模型参考数量上限时禁用相应候选项。

**剪辑**在剪辑节点里完成（RFC 0024）。把选中的镜头建成剪辑，或在分镜表上点「组装成剪辑」，再从卡片打开（「打开剪辑」或双击）。
- **轨道**：1 条视频轨，最多 4 条音频轨放配乐、音效和配音；每轨最多 200 个片段，总长最多 30 分钟。
- **片段**：移动、裁剪、波纹、切分、复制、吸附，调音量和淡入淡出。Cmd/Ctrl+C、Cmd/Ctrl+V 拷贝片段并粘贴到播放头处，算一步撤销；在输入框里或选中页面文字时仍是浏览器自己的复制粘贴。
- **独奏与锁定**：独奏（S）只让预览播放独奏的轨道，不改任何轨道的静音设置；锁定后拒绝该轨道上的一切片段修改（拖动、裁剪、粘贴、删除、检查器），仍可选中和查看。两者只在本次编辑中有效，不会保存。
- **快照**：把当前剪辑存成带名称和备注的快照（每个剪辑最多 50 个），查看每个快照与当前剪辑的差异，在预览里 A/B 对比而不改动当前剪辑和它的撤销记录，并以一步可撤销的修改恢复。素材已被删除的快照会说明为什么无法恢复。Agent 可以保存快照，但不能重命名或删除你的快照。
- **标记与节拍**：按 M（或点「+ 标记」）在播放头处加标记；点时间尺上的标记可以命名、移动或删除。在音频片段上点「检测节拍」，会用已缓存的 8 kHz 波形解码在本地算出速度和节拍，画在波形上；「把节拍设为标记」一步替换之前的节拍标记，可撤销。片段会吸附到标记。导出不受标记影响。
- **素材库音频**：素材栏的「音频」筛选里可以在画布音频和项目素材库之间切换；添加或拖入还不在画布上的素材库音频时，会先在剪辑旁边放一个节点（已有显示同一版本的节点则直接复用）。
- **变速**：0.25–4×，保持音调。
- **画面调整**支持为主轨和叠加轨片段调整曝光、对比度、饱和度和色温。主轨还可缩放、水平或垂直偏移，并在黑底上调节不透明度。
- **转场**让前后片段重叠，成片相应变短。可选交叉淡化、闪黑、闪白、左右推移和四个方向的擦除。
- **叠加**：最多 2 条叠加轨，画在视频之上、文字之下，用于 Logo、贴纸和画中画视频。每个片段按中心位置、宽度和透明度摆放，可在检查器里调（六个摆放预设），也可在预览画面里直接拖动、缩放；淡入淡出作用于画面（视频还包括声音）。预览同时只播放一路叠加视频，超出时显示「预览受限」，导出包含全部叠加。
- **画面变换**：主轨和叠加片段都可裁切画面，为裁切框、叠加位置、宽度和透明度设置素材时间关键帧；在编辑器中编辑关键帧菱形、缓动和裁切手柄，比例锁定随当前裁切框推导，显式选择在片段存在期间生效；预览与导出使用同一套变换计算。
- **文字**：最多 2 条文字轨，有字幕、综艺花字、电影字幕、标题四种预设。可用四款内置字体（思源黑体、得意黑、霞鹜文楷、站酷快乐体），也可上传自己的 TTF/OTF，上传字体的授权由用户自己负责。「字幕联动」默认打开，字幕跟着所在的视频片段移动和删除。
- **文字稿**：用你在设置中配置的 OpenAI 服务，或你自行安装的 whisper 命令行（whisper.cpp 或 mlx_whisper，项目不附带任何模型或程序）转写视频或音频片段，然后把文字添加为字幕，或选中词语直接从时间线上剪掉。每项操作都是一步撤销。
- **预览**：浏览器预览按导出用的字体和时间显示变速、转场和文字，像素上可能略有差异，以导出为准。
- **导出**：用 ffmpeg 导出为普通视频或音频节点；只有文字时用黑底导出。按解析后的输出尺寸检查硬件支持，不兼容的尺寸使用软件编码；实际硬件编码失败时用软件重试一次。导出日志记录实际使用的编码器。导出选项可选视频（MP4）或仅音频（M4A），以及草稿、标准、高三档画质；不改选项时发出的请求与以前完全相同。导出进行中可以取消，会停止 ffmpeg 且不写入任何内容；编辑器里的进度、错误、取消和重试只跟随作者自己发起的导出，不会跟随 Agent 的导出；入点/出点区间导出同样使用所选选项。同一修订的仅音频导出不会取代视频成为时间线预览。

Agent（Codex、DeepSeek、Claude Code）可以建立、修改和导出剪辑，包括叠加轨。`timeline.patch` 把一组修改保存为一个版本，任一操作失败则保留原样。`timeline.validate` 可以在写入前检查修改，报告写入错误和已知导出障碍，无需运行 ffmpeg。

设置 › 护栏中的 **Agent 每日图片 / 视频 / 音频上限**默认分别为 50 / 10 / 20。只限制 Agent 提交的付费生成；你在界面上的生成不受限制，也不占额度。额度跨项目共用，按本地日期统计，`0` 表示不限。最大并发仍对所有付费任务生效；Mock 与 render 不计数。顶栏显示今日全部付费提交数，包括失败和取消的任务；用量详情另列 Agent 已用 / 上限。

<details>
<summary><b>环境变量</b></summary>

| 变量 | 作用 |
| --- | --- |
| `VIS_DATA_DIR` | 空间、文件和 `providers.json` 的存放位置（开发默认 `~/.vis-dev`）。 |
| `VIS_WEB_PORT` | 固定网页宿主端口（默认随机）。 |
| `VIS_CODEX_PATH`、`VIS_CODEX_MODEL` | 指定 Codex 可执行文件 / 模型。 |
| `VIS_DSH_PATH`、`VIS_DSH_MODEL` | 指定 DeepSeek Harness 可执行文件 / 模型。依次查找显式路径 → `PATH` → `~/.npm/_npx` 中已安装的最高版本；显式路径无效时直接报错，不切换版本。 |
| `DEEPSEEK_API_KEY` | 可选的 dsh 凭据，只原样透传，不记录或保存；也支持 `~/.dsh` 中的账号登录。 |

</details>

## 快捷键

| 操作 | 快捷键 |
| --- | --- |
| 平移与缩放 | <kbd>拖动空白处 / 双指滑动；捏合 / ⌘ 滚轮</kbd> |
| 放大 / 缩小 / 恢复 100% | <kbd>⌘ + / ⌘ - / ⌘ 0</kbd> |
| 适应画布 / 适应所选节点 | <kbd>Shift 1 / Shift 2</kbd> |
| 框选节点 | <kbd>Shift 拖动</kbd> |
| 撤销 / 重做画布操作 | <kbd>⌘ Z / ⌘ ⇧ Z / Ctrl Y</kbd> |
| 复制 / 粘贴 / 创建副本 | <kbd>⌘ C / ⌘ V / ⌘ D</kbd> |
| 删除选中 | <kbd>Delete / Backspace</kbd> |
| 移动聚焦节点 / 加速移动 | <kbd>← ↑ → ↓ / Shift ← ↑ → ↓</kbd> |
| 越界移出框 | <kbd>⌘ 拖动</kbd> |
| 将所选节点放入新框 | <kbd>⌘ G</kbd> |
| 拖动时暂停吸附 | <kbd>Alt（Option）</kbd> |
| 全屏预览图片 / 视频 | <kbd>Space</kbd> |
| 切换版本 / 设为当前 / 退出版本选择 | <kbd>[ / ] / Enter / Esc</kbd> |
| 保存文本或提示词 / 取消编辑 | <kbd>⌘ Enter / Esc</kbd> |
| 预览上一个 / 下一个节点 | <kbd>← / →</kbd> |
| 预览适应窗口 / 原始大小 / 放大 / 缩小 | <kbd>0 / 1 / + / -</kbd> |
| 播放 / 暂停选中音频或预览视频 | <kbd>Space</kbd> |
| 预览视频后退 / 前进 5 秒 | <kbd>J / L</kbd> |
| 预览视频后退 / 前进一帧 | <kbd>, / .</kbd> |
| 预览视频静音 / 取消静音 | <kbd>M</kbd> |
| 收起 / 展开右侧 Dock | <kbd>⌘ \</kbd> |
| 打开资产库并搜索 | <kbd>⌘ Alt L</kbd> |
| 发送消息 / 换行 | <kbd>Enter / Shift Enter</kbd> |
| 打开命令面板 | <kbd>⌘ K</kbd> |
| 在画布和看板之间切换 | <kbd>⌘ ⇧ B</kbd> |
| 设置 | <kbd>⌘ ,</kbd> |
| 打开快捷键介绍 | <kbd>?</kbd> |
| 关闭快捷键介绍或媒体预览 | <kbd>Esc</kbd> |

在输入框里打字时，快捷键交给浏览器处理。Windows/Linux 上用 <kbd>Ctrl</kbd> 代替 <kbd>⌘</kbd>。

## 目录结构

```
apps/
  web/                 本机网页界面（React + React Flow）及其宿主进程
  cli/                 `vis`：Agent 调用的薄客户端，同时提供 MCP 服务
  devcli/              开发用终端客户端
  desktop/             Electron 外壳，macOS 与 Windows 打包
services/
  studiod/             本地后台：Gateway、模块组装、生成服务与密钥管理、
                       工作项、项目运行名额、父子关系权限
packages/
  protocol/            RPC / 事件 / 错误码 schema，唯一契约
  domain/              核心对象、纯规则、跨系统端口
  storage/             SQLite schema（Drizzle）、迁移、事件日志
  assets/              素材导入、版本、媒体探测、受控读取
  generation/          任务、执行器、回填；生成服务：mock、render、方舟、可灵、
                       OpenAI、百炼、MiniMax、Gemini
  hosting/             仅供服务端使用：托管项目的打包与剪辑导出
  canvas/core | layout | ui   画布模型、共用布局逻辑与画布视图
  workbench/core | ui  空间、会话、Agent 运行时；会话面板、
                       工作区树、看板、收件箱、审阅抽屉
  library/core | ui    资产库：标注、整理、设定、系列；资产库面板
  scene/core | ui      可交互 3D 场景：共用场景逻辑与编辑器
  previz/ui            镜头预演：全屏画格编辑器
  writing/ui           文稿写作页与作品
  timeline/ui          全屏剪辑器
  workbench/codex | deepseek | claude | agy | minimax | codebuddy   Agent 适配器
  ui-kit/              共享主题与基础组件
docs/rfc/              设计文档
```

**依赖规则**（`pnpm check` 校验）：`*-ui` 只经 `protocol` 访问后台，除 `ui-kit` 外只能使用共用的纯逻辑包（`canvas-layout`、`scene-core`）；`canvas-core` 与 `workbench-core` 互不依赖；`generation` 经 `domain` 端口回填，不引入画布；`cli` 只依赖 `protocol`。新增包需先在 `scripts/check-boundaries.mjs` 登记。

## 开发

贡献前，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 中的安装、验证命令和 RFC 流程，以及 [AGENTS.md](AGENTS.md) 中的仓库规则。集成开发另有[新增 Agent 指南](docs/contributing/adding-an-agent.md)和[新增生成服务指南](docs/contributing/adding-a-provider.md)（英文）。

```sh
pnpm check                         # Agent 字面量、依赖边界、i18n、英文与隐私检查 + 类型检查 + 单元测试
pnpm build                         # 构建 CLI、后台、开发客户端和网页界面
pnpm --filter @vis/web test:e2e    # 浏览器端到端测试（需先构建，需要 Chrome）
pnpm --filter @vis/web perf        # 剪辑、画布媒体、资产库侧栏、内存、作品与写作性能测量（需先构建，需要 Chrome）
pnpm --filter @vis/web readme-shots  # 中英文 README 截图（需先构建，需要 Chrome、ffmpeg 和中文字体）
```

`readme-shots` 会启动一个隔离的守护进程，只用 Mock 和本机渲染服务以及脚本化的假 Codex，搭好示例制作后写出 `<tmpdir>/vis-readme-shots/{en,zh-CN}/*.png`（可用 `VIS_SHOTS_OUT` 改路径），不调用付费接口，也不启动真实 Agent。README 选用其中一部分，转成 WebP 放在 `docs/images/en` 和 `docs/images/zh-CN`；详见 `apps/web/readme-shots/CAPTURE.md`。

端到端测试会启动真实的后台和网页宿主，配合脚本化的假 Agent 与本地假生成服务器运行；不调用任何付费接口；macOS 沙箱回归只创建测试专用服务的假钥匙串条目并在 finally 删除，不读取生产 Key。

[GitHub Actions CI](.github/workflows/ci.yml) 使用 Node 24，每个 PR 和推送到 `main` 都在 Linux 上执行检查、构建和一轮完整浏览器 e2e（分到三台 runner 上并行）。推送到 `main` 时还会在 Windows 和 macOS 检查和构建；PR 改动跨平台路径（进程树、可执行文件查找、媒体工具与临时目录、CLI 凭据与上传路径限制、Desktop、`runtime/`、渲染测试和 CI 本身，清单见 `scripts/ci-matrix.mjs`）时也一样，无法列出改动文件时会跑全部 runner。手动触发支持 `os=all|ubuntu|windows|macos`（默认 `all`），只有选择 Ubuntu 时才包含 Linux e2e。公开仓库使用免费 runner；归档仓库的工作流已停用，不再使用。CI 下载字幕字体、配置 ffmpeg、报告 ASS 滤镜缺失导致的跳过，并上传失败日志和截图，不需要服务商密钥或真实 Agent。Linux 没有隔离沙箱，所以原生命令审批用例由共用的平台判断明确跳过；注册表和附件测试仍会运行。CI 的每台 runner 使用一个浏览器测试进程，默认每个测试限时 40 秒；本地仍为 20 秒，各断言的等待时间不变。临时 Fontconfig 配置让浏览器使用已下载的中文字体。这不代表产品已完整支持 Linux；平台覆盖和预期跳过项见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 安全模型

- 网页宿主只监听 `127.0.0.1`，每次启动生成令牌；校验 `Host`（防 DNS 重绑定）与 `Origin`（防跨站请求）。
- Agent 用每个实例独立的令牌认证，只能调用 `callers` 包含 `agent` 的方法；密钥管理只对界面开放。
- Windows 遇到短暂的文件替换失败时，Ark 提交记录始终保留幂等占位。只重试文件 rename，绝不重复付费 HTTP 提交。
- 工作项权限由 Gateway 按调用方与工作区关系检查：只有根工作区能派发，Agent 只能管理直接子项，只有子项能向父项报告。未关联工作项的会话不能调用工作项写方法。共享画布写入靠修订号校验，画框不授予权限。
- 生成服务的 API Key 只存在系统凭据库：macOS 钥匙串或 Windows 凭据管理器（`PasswordVault`，resource 为 `vis-creative.provider`，userName 为供应商 ID）。Windows 的 PowerShell 脚本与密钥都通过 stdin 传入，错误流直接丢弃。密钥不进入数据库、配置文件、日志、事件、错误信息或 Agent 工具返回值，也不会出现在子进程的命令行参数里。
- 代理凭据（RFC 0056）同样只存在系统凭据库：`proxy.json` 中的地址只保留 origin，用户名和密码存入服务名/resource `vis-creative.proxy`，账号为 `<数据目录哈希>:global`、`:hosting` 和 `:provider:<providerId>`，每条凭据绑定输入时的代理 origin，不会发往其他地址。设置界面只显示凭据是否已保存。启动程序只保留已知不会打印凭据的 `NODE_DEBUG` 调试项（模块、计时器和 worker 的记录）；直接启动的 studiod 只要设置了其他调试项，就不会读取系统凭据库。
- Windows 上 Agent 以当前用户身份运行，没有隔离沙箱，技术上能读取已保存的凭据、studiod 令牌和数据库。只在信任的项目里使用 Agent。Gateway 权限、环境变量过滤与命令/文件审批仍然生效；`providers.list` 在 Windows 和 Linux 返回 `agentIsolation: 'none'`，macOS 返回 `'sandbox'`。
- 在 macOS 普通会话中，Codex 由 Seatbelt 隔离：允许工作区读写、命令和联网，禁止钥匙串服务与 studiod 私有数据读取；仅继承白名单环境。所有会话（包括未关联工作项的会话）的 vis 工具确认一律自动通过；其他命令和文件审批支持单次允许、会话内相同操作复用和拒绝，10 分钟或停止后过期；审批不会放开外层禁止的写入。
- **托管**（RFC 0062）为一个任务自动处理审批。需要你填写信息或长期授权的请求会被拒绝。Agent 可以执行命令、访问电脑上的文件和网络，在 macOS 上还能访问登录钥匙串。macOS 沙箱仍会阻止运行 `sudo`、`ps` 等命令，禁止直接访问应用令牌、设置、数据库和备份，也不允许修改已存素材和受保护的 Antigravity 文件。图片、视频和音频的数量只限制通过本应用进行的生成。Agent 如果直接使用生成服务密钥，就不受这些数量限制。会话空闲时，托管从你发出下一条消息开始；会话正在工作时，托管会接手当前任务，从那时起自动答复提问，并在 Agent 这一轮结束后给它完整权限。任务完成，或者你结束、移动或收回它时，托管就会结束。之后恢复原来的权限模式，各个会话要等你继续才会再启动。换回旧版应用前，请先结束托管，并发送或清空各会话里还在等待的消息。
- CODEX_HOME 是明确例外：整个目录可读写，包含 Codex 自身凭据。缺少 sandbox-exec 或公共 PEM 根证书时退回只读并提示；此时 dsh 由自身保持只读。dsh 的 OS 密钥隔离尚待实测。详见 RFC 0005。
- 对作者内容的保护由网关强制执行，不靠提示词：Agent 不能覆盖或删除你最后编辑的文字，不能修改画格图片，不能写入你的 Skill 库，也不能删除工作项。它们只能发起删除申请，由一次性的批准卡片决定。
- Agent 的输出按 Markdown 渲染且不允许原始 HTML；Agent 写的任何内容都不会在页面里执行。
- Agent 保留自带的能力，包括网页搜索与读取（RFC 0048）。Codex 使用实时网页搜索，它打开的页面由 OpenAI 的服务器抓取；搜索记录显示在会话里。自动审批下，Agent 自带的只读网页搜索与读取和工作目录内的命令一样直接放行；其他联网请求仍然询问。
- Windows 上 Agent 以当前用户身份运行，没有隔离沙箱，也不退回只读；理论上能读取本机保存的 API Key、密码、应用令牌与数据库。只在信任的项目里使用 Agent。服务端返回 `agentIsolation: 'none'` 时，设置的密钥、媒体托管密钥与全局网络代理输入框上方，以及「默认模型与额度」中常驻提醒。Codex/dsh 仍使用环境白名单，Gateway 权限和工具审批仍生效；自动审批先解析 junction 再处理 `..`，比较路径时忽略大小写，无法解析的链接保持询问。

## 隐私

项目、提示词和素材都留在你的电脑上，除非你把它们发给自己使用的生成服务、Agent 或云端项目。

桌面应用和网站上的托管画布可以发送**使用数据**，用来比较不同版本。**你同意之前它一直关闭**，不回答就是不同意。应用和网站分别询问；在网站上，你的选择对使用该浏览器的所有人生效。**目前没有任何版本会发送数据**，从源码构建的版本也永远不会发送。完整设计见 [RFC 0063](docs/rfc/0063-telemetry.md)。

| 事件 | 包含的内容 |
| --- | --- |
| 启动 | 是否启动成功、进行到哪一步、后台服务是否已在运行、大致用时 |
| 配置情况（每个版本一次） | 是否已配置生成服务、ffmpeg 和 Agent |
| 生成 | 图片、视频或音频；使用的服务（取自内置列表，否则为 `custom`）；结果；是否为重新生成；大致用时；已知的错误代码 |
| 项目操作 | 打开、升级、恢复或保存；结果；已知的错误代码。每个版本只报告第一次保存和第一次保存失败 |
| 导出 | 格式、结果、大致用时和时长、已知的错误代码 |
| 连接（仅托管画布） | 项目是否打开成功、进行到哪一步、大致用时、已知的错误代码 |
| 活跃日 | 当天使用过应用、从哪个版本和哪一周开始使用、距今多久 |

托管画布只发送启动、连接、导出和活跃日。

每个事件还带有该事件自己的随机编号、日期、应用和后台服务的版本、发布渠道、操作系统及其主版本号（仅桌面端），以及“此版本首次失败”之类的标记。其中没有任何标识你、你的账号或你电脑的编号。提示词、素材、名称、文件名、路径、网址和密钥绝不会发送。

- **更改**：在设置 → **使用数据** 中开关，也可以在那里查看待发送的事件。设置 `VIS_TELEMETRY_DISABLED=1` 或 `DO_NOT_TRACK=1` 后，无论设置里如何选择都不会收集。从 Dock 或开始菜单打开应用时可能读不到这些变量，因此以设置中的开关为准。
- **托管画布**：使用左下角的**使用数据**按钮。如果浏览器发出 Do Not Track 或全局隐私控制信号，则既不询问也不收集。
- **关闭后**，电脑上（或该浏览器中）尚未发送的内容会全部删除。已发送的事件不带身份编号，因此无法逐条查找或删除。
- **保留时间**：本机队列最多 14 天，服务器上 90 天，每日汇总 24 个月。不会提供给第三方。

## 设计文档

| RFC | 主题 |
| --- | --- |
| [0001](docs/rfc/0001-multi-agent-creative-space.md) | 多 Agent 创作空间：整体设计 |
| [0002](docs/rfc/0002-sqlite-storage.md) | 以 SQLite 为事实来源 |
| [0003](docs/rfc/0003-core-contracts.md) | 核心契约：身份、修订、生成输入、撤销、历史 |
| [0004](docs/rfc/0004-runtime-and-agent-entry.md) | 运行时与 Agent 入口 |
| [0005](docs/rfc/0005-agent-adapters-and-mcp.md) | Agent 适配器与 MCP |
| [0006](docs/rfc/0006-web-ui.md) | 网页界面 |
| [0007](docs/rfc/0007-generation-providers.md) | 生成服务、火山方舟与密钥存储 |
| [0008](docs/rfc/0008-projects-and-workspaces.md) | 项目、工作区与项目技能 |
| [0009](docs/rfc/0009-work-items-and-board.md) | 工作项、多 Agent 派发、可选项目上限与看板（[界面规格](docs/rfc/0009-ui-spec.md)） |
| [0010](docs/rfc/0010-workspaces-without-canvas-binding.md) | 项目共享画布、无角色会话与简化会话面板 |
| [0011](docs/rfc/0011-project-delete.md) | 删除项目、最近删除、恢复与永久删除 |
| [0012](docs/rfc/0012-audio-assets-and-generation.md) | 音频素材、Mock 音乐与音效，以及只约束 Agent 的每日生成上限 |
| [0013](docs/rfc/0013-agent-activity.md) | 会话区显示 Agent 活动：思考、状态行、计划与工具中文名 |
| [0014](docs/rfc/0014-session-model-and-effort.md) | 会话级模型、思考强度与速度（如 Codex Fast） |
| [0015](docs/rfc/0015-session-experience.md) | 会话体验：附件、自动审批、轻分隔排版、上划加载、拖到看板、挪子项、恢复队列 |
| [0016](docs/rfc/0016-canvas-organization.md) | 画布整理：类别、服务端摆放、框收住节点、整理、代码渲染、工作文档、快捷键 |
| [0017](docs/rfc/0017-skill-import.md) | 导入与管理项目 Skill：从文件夹、压缩包或其他项目导入，暂存确认，替换与可找回的移除 |
| [0018](docs/rfc/0018-i18n.md) | 界面中英切换：默认跟随浏览器，设置里切换，后台错误与 Skill 问题按原因码本地化，检查写死的文案 |
| [0019](docs/rfc/0019-ui-polish-batch1.md) | 界面打磨第一批：靛蓝主色、顶栏和画布降噪、文本节点渲染 Markdown、会话输入区重做 |
| [0020](docs/rfc/0020-ui-polish-batch2.md) | 界面打磨第二批：统一对话框与浮层、SVG 图标、设置分组导航、卡片减框、媒体节点按素材比例 |
| [0021](docs/rfc/0021-node-components.md) | 节点组件：工具条、本地媒体编辑、操作目录与提示词面板 |
| [0022](docs/rfc/0022-windows.md) | Windows 支持：工具链、命名管道、凭据管理器与无隔离提示 |
| [0023](docs/rfc/0023-script-nodes.md) | 脚本节点：分镜表、角色与场景、首尾帧、批量生成 |
| [0024](docs/rfc/0024-timeline-editing.md) | 剪辑节点：多片段剪辑、配乐与音效混音、导出（[界面规格](docs/rfc/0024-ui-spec.md)） |
| [0025](docs/rfc/0025-performance.md) | 性能：大画布、后台空闲开销、媒体预览与可读的缩放级别 |
| [0026](docs/rfc/0026-agent-instructions.md) | Agent 指令：一份精简的共用说明，保留 Agent 自身能力 |
| [0027](docs/rfc/0027-asset-library.md) | 资产库：素材整理、项目设定与系列 |
| [0028](docs/rfc/0028-agent-and-provider-registries.md) | Agent 与生成服务注册表、更多生成服务，以及可选的本机 Baku |
| [0029](docs/rfc/0029-shot-previz.md) | 镜头预演：画格、白模预演与预演引导生成（[界面规格](docs/rfc/0029-ui-spec.md)） |
| [0030](docs/rfc/0030-session-results.md) | 生成结果以卡片形式显示在会话中 |
| [0031](docs/rfc/0031-manuscript.md) | 文稿：完整写作页、文档导入与可审阅的 Agent 修改 |
| [0032](docs/rfc/0032-turn-view-send-now-working-docs.md) | 回合视图、立即发送，以及子项文本默认作为工作文档 |
| [0033](docs/rfc/0033-author-skill-library.md) | 作者 Skill 库：Agent 按请求起草，作者在设置中编辑、保存或丢弃，以固定副本用于项目，支持更新/发布/重置、所有项目实时可用的全局 Skill、Markdown 草稿和实时会话卡 |
| [0034](docs/rfc/0034-agent-requested-work-cleanup.md) | Agent 请求清理直接子工作项，作者单次授权、影响绑定并保留画布 |
| [0035](docs/rfc/0035-silent-turn-watchdog.md) | 静默回合：提示并通知上级，但不自动停止；Agent 无响应时停止也一定能完成 |
| [0036](docs/rfc/0036-transparent-render.md) | 本机透明视频：WebM 渲染、预览与时间线叠加，以及 ProRes 4444 MOV 本地交付 |
| [0037](docs/rfc/0037-interactive-scene-nodes.md) | 可交互 3D 场景节点：带多个命名机位的舞台，可摆姿势的人偶、道具和导入的 `.glb` 模型；独立于镜头预演，可把视角输出为图片或发送到画格 |
| [0038](docs/rfc/0038-unreported-child-turns.md) | 子项未报告便结束回合：持久通知上级并在看板提示，在报告或作者操作前最多唤醒上级两次 |
| [0039](docs/rfc/0039-generation-provenance-and-regenerate.md) | 提示词面板中的生成来源与一键重新生成 |
| [0040](docs/rfc/0040-confirmed-generation-operations.md) | 生成操作先打开面板，选好模型、参数和提示词再提交 |
| [0041](docs/rfc/0041-acp-agents.md) | ACP Agent：MiniMax Code、CodeBuddy 与 Antigravity |
| [0042](docs/rfc/0042-open-source-practices.md) | 开源实践：隐私检查、快照发布、模板与经验记录 |
| [0043](docs/rfc/0043-video-references-and-media-hosting.md) | 视频参考，以及使用自有 TOS 存储桶的媒体托管 |
| [0044](docs/rfc/0044-scene-change-proposals.md) | 场景修改建议：逐项审阅 Agent 对受保护 3D 场景的修改 |
| [0045](docs/rfc/0045-model-doc-links.md) | 每个生成模型附上厂商的提示词指南与 API 文档链接 |
| [0046](docs/rfc/0046-desktop-app.md) | 桌面应用：预览安装包、内置 ffmpeg，以及通往签名发布的步骤 |
| [0047](docs/rfc/0047-result-placeholders.md) | 结果占位节点：提交时就为结果留好位置 |
| [0048](docs/rfc/0048-agent-native-capabilities.md) | Agent 原生能力（如联网搜索），安全与费用底线不变 |
| [0049](docs/rfc/0049-child-agent-model.md) | Agent 派发子会话时可指定模型、思考强度与服务档位 |
| [0050](docs/rfc/0050-clip-transforms.md) | 片段变换：关键帧裁剪、位置、宽度与不透明度 |
| [0051](docs/rfc/0051-viewed-images-in-transcript.md) | 会话记录中显示 Agent 实际看过的图片 |
| [0052](docs/rfc/0052-canvas-layout.md) | 画布布局：整理模式、画框、对齐与整理建议 |
| [0053](docs/rfc/0053-collaboration-contract.md) | 协作客户端契约；本机项目保持单作者行为 |
| [0054](docs/rfc/0054-project-packages.md) | 可移植的 `.visproject` 项目包与导入校验 |
| [0055](docs/rfc/0055-cloud-account-and-team-inbox.md) | 可选的云端账号与团队收件箱，宿主未配置时关闭 |
| [0056](docs/rfc/0056-outbound-http-proxy.md) | 出站 HTTP(S) 代理，可全局或按服务设置 |
| [0057](docs/rfc/0057-project-memory-and-working-habits.md) | 项目记忆、系列记忆与个人创作习惯 |
| [0058](docs/rfc/0058-timeline-editor-roadmap.md) | 剪辑器路线图：Agent 取证、审阅、工程交换与专业剪辑 |
| [0059](docs/rfc/0059-long-form-writing-roadmap.md) | 长篇写作路线图：作品、章节、改编、导出与备份 |
| [0060](docs/rfc/0060-command-palette.md) | 命令面板与画布缩放快捷键 |
| [0061](docs/rfc/0061-author-media.md) | 作者的媒体：Agent 可以更换什么，不能删除或打断什么 |
| [0062](docs/rfc/0062-hand-over.md) | 托管：一个任务内不再审批，限定生成数量，结束后给出报告 |
| [0063](docs/rfc/0063-telemetry.md) | 自愿开启的遥测：征得同意、事件定义，以及不使用安装 ID 的版本对比（桌面端和托管画布已实现，目前没有任何版本会发送数据） |
| [0064](docs/rfc/0064-first-run-onboarding.md) | 新手引导：在不运行任何任务的本地示例画布上分四步完成 |
| [0065](docs/rfc/0065-in-app-updates.md) | 应用内更新：安静提示，按需下载并校验，没有工作在运行时才安装 |
| [0066](docs/rfc/0066-progressive-mcp.md) | 渐进式 MCP 工具列表：按适配器自动选择工具列表模式（原生延迟加载用 `wide`，全量加载或未探测 CLI 默认 `c2`），支持按需查参调用与每回合用量采集 |
| [0067](docs/rfc/0067-custom-plugins.md) | 自定义插件，按本机授权使用深色主题和指标视图 |

RFC 0010 升级保留历史事件与请求记录：旧游标重取当前快照，不可重放的旧请求返回 `request_not_replayable` 且不再执行；工作区 `lastChangeSeq` 使同节点再次修改也推进修订号。

## 路线图

- [x] Windows 和 Linux 桌面端阻止 Chromium 向 Google 请求拼写检查词典。[RFC 0046](docs/rfc/0046-desktop-app.md)

- [x] studiod 支持 Node 24 环境代理，OpenAI 图片和 Gemini 提供脱敏的连接与提交诊断。**测试连接**位于服务密钥控件下方，测试时显示进行中的状态，切换设置页面时清除测试结果。[RFC 0046](docs/rfc/0046-desktop-app.md#environment-proxy-at-launch)、[RFC 0028](docs/rfc/0028-agent-and-provider-registries.md#connection-and-submission-diagnostics)

- [x] RFC 0014 会话级模型与思考强度选择，下一回合生效；支持 Codex 的 Fast 等速度档位
- [x] RFC 0013 会话活动界面：运行计时、思考摘要、计划进度与工具中文名
- [x] 共享画布：节点、槽位、修订；来源与参考连线；小地图
- [x] Codex 与 DeepSeek Harness 会话：流式回复、引用节点
- [x] 手动生图/生视频节点：浮动提示词面板、⊕ 快速延伸
- [x] 撤销/重做、右键菜单、复制/粘贴/创建副本、下载
- [x] 版本历史：窥视、恢复、另存为节点
- [x] 火山方舟接入：应用内配置、钥匙串存储密钥
- [x] MIT anime.js 支持确定性的本机渲染，可选用作者自备的 `render-libs`；内置库名受保护，缺失库错误支持中英文；GSAP 单独许可，不随产品分发
- [x] 全屏预览：缩放查看、自定义视频播放器、预览内版本对比
- [x] 分镜：由 RFC 0023 脚本节点取代（一个节点装整张镜头表）
- [x] 取消与重新生成；费用护栏
- [x] 节点级生成设置入库
- [x] 工作项与多 Agent 协作：派发、看板、收件箱、审阅、用户级联删除；子项首次启动即使被打断，也会先收到一次卡片上当前的任务说明
- [x] RFC 0010：移除画框绑定和角色、按父子关系授权、按事件记录改动、简化会话面板与看板
- [x] RFC 0011：项目移入最近删除、恢复，以及带目录安全检查的永久删除
- [x] RFC 0012 第一期：音频上传与播放节点、Mock 音乐与音效、音频参考输入、只约束 Agent 的每日上限
- [ ] RFC 0012 第二期：取得官方接口文档和邀测资格后接入 Seed-Audio 服务
- [x] 体验优化第一批：画布滚轮与节点不再冲突、选中时高亮相关连线、视频节点尺寸统一、新建按钮精简、Agent 图标、看板列等高与子项折叠
- [x] 体验优化第二批：新建项目时同时建好第一个工作区
- [x] RFC 0015 会话体验：画布外素材作附件、自动放行符合条件的目录内命令、写入和自带的网页读取、轻分隔排版、上划加载历史、拖到看板状态、挪为子项、暂停队列的继续与清空；会话输入框的 `@` 在中文不加空格或标点之后也能唤起（邮箱地址内不会），可按文件名和标题搜索，并列出不在画布上的素材库素材，选中后作为固定版本附件；工作消息因队列暂停或工作未在进行而等待时，也显示同样的按钮
- [x] RFC 0016 画布整理：类别与用途、服务端摆放不重叠、框收住节点并自动撑大、按类别整理、代码节点手动渲染、工作文档默认隐藏、空画布快捷键；Agent 不能创建工作文档用途的媒体或将媒体成品改为工作文档，作者仍可自行设置；已有工作媒体的元数据更新与成功请求的重试保持可用
- [x] RFC 0017 Skill 导入：从文件夹、`.zip` / `.skill` 压缩包或其他项目导入项目 Skill；暂存后确认并提示脚本，勾选才替换，移除可找回，列出无法识别的目录
- [x] RFC 0018 界面中英切换：默认跟随浏览器语言，在「设置 › 通用」切换（换浏览器也保留），后台错误与 Skill 问题按原因码本地化并保留英文兜底，失败通知保留结构化原因，旧结果诊断显式映射为界面文案，`pnpm check:i18n` 拦截写死的中文界面文案
- [x] RFC 0019 界面打磨第一批：主按钮和选中统一用靛蓝主色，项目名只出现一次，隐藏调试信息，画布文本节点渲染 Markdown，会话输入区改成一张卡片配圆形发送 / 停止按钮，Agent 回复带名称，空会话有引导
- [x] RFC 0020 界面打磨第二批：对话框统一遮罩和关闭按钮，收件箱、今日用量等浮层不压暗页面；文字箭头和关闭符号换成 SVG 图标；设置改为分组导航；会话列表和看板卡片只留一层框；写入图片或视频时由后端把节点高度调整到素材比例
- [x] RFC 0022 Windows 支持：共用平台 lockfile、跨平台构建与测试工具、studiod 命名管道、Windows 凭据管理器、不经 shell 启动 Codex / dsh、识别 junction 的自动审批边界、选目录与在资源管理器中显示、Chrome / Edge 查找，以及事先提醒 Windows 上 Agent 没有隔离沙箱 后续修复已统一 Skill ZIP 限额、为副本原子替换增加有界重试、等待 Claude/Codex 进程真正退出，并限制长文大纲 DOM；macOS 回归已覆盖，Windows 仍须按[已知问题](docs/known-issues.md)复测。 渲染取消会先等待编码器与 Chrome 关闭，再清理部分输出；Windows 短暂文件锁采用有界重试，清理失败也不会阻塞后续渲染。
  Windows 网页版的目录选择窗口显示在普通窗口上方，每个守护进程只允许同时打开一个，连接断开、超时或守护进程关闭时会退出。等待选择时，按钮显示进行中的状态，路径输入框宽度保持稳定。修改项目位置或提交新建项目时，会清除先前的目录选择错误。[RFC 0022](docs/rfc/0022-windows.md#6-文件系统交互)
- [x] RFC 0021 节点组件（第四期 a）：图片、视频、音频节点的顶部工具条由操作目录驱动；不依赖服务商的 ffmpeg 本地处理以幂等后台任务执行并可撤销（裁剪、宫格切分、截取、抽帧、分离音频、自定义与智能切分、变速）；生成类操作只在服务商模型声明时出现；可编辑节点标题；视频控件收为一行、音频波形可拖动定位；输入面板支持带编号的参考引用。审查修复统一仅含素材的媒体引用编号，停止会话或回收时取消媒体任务，按发起轮次校验写回，瞬时推送进度，并兼容图片方向与微小时长差异。生成面板和剧本提示词中的 `@` 可搜索已连接的参考素材，以及「画布上」分组里兼容的未连接素材（包括隐藏的工作节点）。选择画布素材会先连接，再插入编号标签；删除标签不会断开连接。画布结果按层级从上到下最多显示 50 个匹配项，超出时提示缩小搜索范围，达到模型参考数量上限时禁用相应候选项。
- [x] RFC 0023 脚本节点第一步（4b-1）：脚本节点装一张可编辑的分镜表（按行冲突、撤销、导出）；人物、场景、道具作为共享资产并可挂参考图；由负责会话拆解剧本、撰写首帧 / 尾帧 / 视频提示词（标记过期与手改）；从镜头建单个生成节点
- [x] RFC 0023 第二步（4b-2）：镜头之间的首尾帧衔接（连续镜头参考上一镜的帧图，可选严格模式抽取上一镜视频的最后一帧）；按分镜批量生成帧图和视频，由服务端执行，重启续跑、不重复提交、额度用完时暂停；用户发起需确认，Agent 发起需审批后才执行
- [x] RFC 0026 Agent 说明：Codex 和 DeepSeek 共用一份简短的英文说明（上线时 346 词，此后有所增加；Codex 常驻说明缩小 66%），让 Agent 放手使用自己的能力，并讲清费用和并发修改的规则及原因；分镜、剪辑、代码渲染、本地媒体、生成和画布节点的细则改成按需阅读的专项说明（`guide` 工具、`vis guide [主题]`），分镜或剪辑写错时报错会指向对应说明；Agent 看到的工具说明改为英文；DeepSeek 在隔离沙箱内开放子 Agent、工作流和后台任务；其他 Agent 不再能读取 Claude Code 的凭据；新增可选的真实 Agent 评测（`pnpm --filter @vis/web agent-eval`，只用免费的本地服务：Mock、代码渲染，以及已安装时的 Baku）对比改动前后的表现。Claude 每回合从用户设置接收自己的认证环境，与 Codex 读取自己的 `~/.codex` 使用相同的凭据暴露模型；只转发 `ANTHROPIC_*` 字符串及明确列出的 OAuth / 云服务认证变量，设置覆盖已导出的变量，设置来源仍保持禁用。Claude 现已接入 vis MCP、macOS 共享沙箱与审批，保留原生工具；Windows 使用完整工具与审批但无隔离，macOS 仅有钥匙串登录时保留受限工具并显示认证提示。S0 已验证设置环境认证通过、无环境认证失败。审阅修复将完整工具配置隔离到 `<dataDir>/agents/claude`、拒绝真实配置、校验 MCP 名称、移除回退 Bash 与原生提问工具、收紧 Windows Bash/读取审批、仅记录文件路径，错误消息仅清除认证密钥、Agent 令牌与代理凭据，并保留退出码和路径。后续修复（2026-12）：会话、工作项和项目信息不再每回合附带，只在原生对话的第一回合、信息变化时，以及上下文压缩、恢复对话失败、投递被拒或结果未知、已投递的回合失败、重启之后重新发送，适用于 Codex 和 Claude；父会话带 `expectedRevision` 审阅了子项尚未投递的完成报告后，本回合结束时不会再被同一份报告唤醒（RFC 0009）。2026-12-31 进一步将 Claude `prompt.ts` 迁入共享 `agentInstructions` + `turnPrompt`（System Prompt 估算 token 减少 64%–73%，补齐 `<session>`、`session_set_title`、12 主题指南索引及 RFC 0034/0038/0057 规则），并将 ACP prompt 通道 Agent 改为周期性全量刷新（每 10 轮、状态/托管变更或疑似压缩）与精简 `<standing-rules>` + `do_not` 记忆提醒（20 轮历史注入减少 64%–72%）。
- [x] RFC 0025 性能修复第一版：1000 个节点的画布一秒内打开、平移约 70 FPS（保留 React Flow 测量结果、节点按需选择状态、Markdown 只解析一次、缩小时显示纯文本、历史按槽位订阅）；studiod 空闲时每分钟约 0.2 秒 CPU，原来约 3 秒（每次轮询先做便宜检查、推送出错有隔离和退避、批量生成只在待审批或运行中时轮询；因额度暂停的批次只在点继续时唤醒）。首次尺寸回调返回前也保留测量记录，避免生成更新清掉连线端点缓存、导致来源连线消失。
- [x] RFC 0025 [画布卡片的媒体预览](docs/rfc/0025-performance.md#media-previews-on-canvas-cards-2026-12-18)：图片卡片改用缓存的 960 px 预览图，只有放大到预览不够清晰时才换成原图（带回滞；预览加载失败时只回退一次原图，原图加载失败时退回预览图）；版本条缩略图和时间线首帧始终使用缓存的预览图；全屏预览和下载仍用原图。透明图片的预览为保留透明通道的 PNG，带 EXIF 旋转的照片预览保持正向。平移和缩放不再重渲染时间线卡片；非协作项目中选中卡片不再重渲染整个应用（协作项目中 App 仍会为评论面板重渲染，但不会重渲染已 memo 的画布）。含 91 MP 图片和多张 4K 照片的画布平移从 8 FPS 提升到 60 FPS（`pnpm --filter @vis/web perf canvas-media`）。
- [x] 界面打磨（2026-11-05）：缓存 ffmpeg 版本检查，7 以下版本导出时显示中英文原因；画布工具条避开固定控件；分镜设定勾选、参考图操作、单一负责会话行与素材库/生成服务设置更清晰。RFC 0009 界面、0015、0024 状态区分已实现内容与待补的真机和真实 Agent 验收。
- [x] RFC 0024 剪辑节点 a 步：剪辑节点带 1 条视频轨和最多 4 条音频轨，可新建空剪辑，也可以把选中的镜头按阅读顺序建成剪辑；Agent 通过整份文档写入（服务端校验）排粗剪：拼接镜头、加配乐并裁剪、淡入淡出；用 ffmpeg 导出为普通视频 / 音频节点（能直接拼接就不重编码，自动检测硬件 H.264 编码器），导出固定提交时的版本并用 exportOf 连回剪辑；画布卡片显示最新导出、迷你时间线和「未导出的修改」标记
- [x] RFC 0024 剪辑节点 b 步：从剪辑卡片打开全屏编辑器（「打开剪辑」或双击），包含素材库、预览播放器（两个视频元素交替，用 AudioContext 时钟和 Web Audio 做淡入淡出与轨道音量）、检查器和时间线：移动、裁剪、波纹、切分、复制、吸附、缩放、多选和快捷键；修改在后台带版本号保存，支持本次编辑的撤销，Agent 改了文档时显示冲突横幅；波形和缩略图条由服务端生成，按项目缓存，与本地媒体任务共用槽位
- [x] RFC 0024 c 步（第一部分）：脚本节点「组装成剪辑」（每个镜头取最新视频，没有就用首帧图片按计划时长显示）；画布音频波形改用服务端缓存的峰值，浏览器不再解码；视频版本记录源帧率，用于时间码和逐帧步进；冲突横幅显示写入的会话
- [x] RFC 0024 c 步（第二部分）：预览单独排一个槽位的队列，长导出不再拖慢波形和缩略图条；新增对照 RFC §8 指标的性能测量脚本（`pnpm --filter @vis/web perf`，已在 macOS 实测）；片段切换不再黑帧，编辑器暂停时不再逐帧占用主线程，画布上无关节点的改动不再让编辑器重渲染；用 LGPL ffmpeg 构建验证导出（VideoToolbox，回退 libopenh264）；浏览器 e2e 在 macOS 上通过
- [x] 稳定性与内存：画布视频节点平时显示缓存的封面帧（`media.preview` 新增 `poster`），只在悬停、聚焦、选中或播放时才挂载播放器，30 个闲置视频节点占用的页面内存从约 430 MB 降到约 67 MB（`apps/web/perf/memory.perf.ts` 用 macOS `footprint` 按阶段测量）；不稳定的浏览器 e2e 用例改为等界面更新后再断言
- [x] RFC 0024 Windows 实测与真实 Codex 试用：Windows 参考机上 §8 各项指标达标，只有播放后的渲染进程内存（私有约 490–540 MiB，关闭编辑器只释放一部分）例外；真实 Codex 会话在五个场景里建剪辑、改剪辑、导出都没有出错，Agent 说明补充了剪辑还不支持哪些效果
- [x] RFC 0024 d 步：片段变速（0.25–4×，保持音调），交叉淡化和闪黑转场，预览与导出时长一致；最多两条文字轨，通过 ASS 烧进画面，四种预设，四款内置 OFL 字体（`pnpm fonts:fetch`）或上传的 TTF/OTF 字体，只有文字时黑底导出，Agent 可用 `font.list`；编辑器新增速度预设、切点转场按钮（重叠处显示斜纹）、文字轨和文字检查器，以及让字幕随视频片段移动和删除的「字幕联动」开关
- [x] RFC 0024 e 步（第一部分）：图片叠加轨，用于 Logo 和贴纸。最多两条叠加轨，画在视频之上、文字之下；每个片段按中心位置、宽度和透明度摆放，可以淡入淡出画面；从素材栏拖入，在检查器里调（六个摆放预设）或在预览画面里直接拖动、缩放并吸附；导出时保留透明通道合成。内存排查确认播放后的内存不会随反复开关累积（是浏览器底层的固定占用），画布标题读取视频信息后会立即释放媒体元素（10 个视频节点约省 31 MiB）
- [x] RFC 0024 e 步（第二部分）：视频画中画。叠加轨也可以放视频，支持裁剪、变速、音量、淡入淡出和整轨静音；预览播放最上层的一路叠加视频，其余停在当前帧并显示「预览受限」，导出包含全部叠加视频及其声音
- [x] RFC 0024 审片提速（issue #35）：只影响预览的监看速度（0.5×–4×；播放中按 L 加速，J 和 K 恢复 1×）；入点和出点（I、O，Alt+X 清除）显示在时间尺上；循环播放入出点之间或整条剪辑；`timeline.export` 新增可选的 `range`，只导出这一段，字幕时间随之平移。以上都不会修改剪辑文档。[RFC 0024](docs/rfc/0024-timeline-editing.md#review-speed-pack-issue-35-2026-12-15)
- [x] RFC 0024 [音频精修](docs/rfc/0024-timeline-editing.md#pack-c-audio-polish-2026-12-15)：「分离音频」把镜头的声音移到音频轨，方便做 J/L 剪辑（引用同一素材版本，视频片段静音）；「删除静音」一键剪掉 `media.analyze` 找到的停顿并保留词边缘，分析现在也能读视频的音轨并返回静音区间；「自动闪避」在有对白时把音乐轨压低指定幅度；可选的响度目标（−14 或 −16 LUFS）在导出时统一响度。每项操作都是一步撤销，均用真实 ffmpeg 实测；预览播放的是未处理的混音
- [x] RFC 0024 [标记、节拍与素材库音频](docs/rfc/0024-timeline-editing.md#markers-beats-and-library-audio-issues-2729-2026-12-15)（issue #27–#29）：可选的 `TimelineDoc.markers`（最多 500 个普通标记或节拍标记；没有标记的文档完全不变），时间尺上显示标记，M 在播放头处添加，8 px 吸附；通过 `media.preview` 的 `beats` 在本地做确定性的节拍检测，复用波形的 8 kHz 解码和带 sha256 校验的缓存，在波形上显示节拍，并一步把节拍设为标记；素材栏「音频」筛选新增「画布 / 素材库」切换，添加素材库音频前先复用或创建对应的画布节点
- [x] RFC 0024 [单素材音频本地操作（D3）](docs/rfc/0024-timeline-editing.md#amendment-0024d-d3-single-clip-audio-local-operations-2027-01-02)：音频节点通过 `media.process` 支持本地 `audio.fade`（淡入淡出）、`audio.gain`（−36 至 +24 dB 音量增益）与 `audio.normalize`（沿用 Pack C 约定的 EBU R128 `loudnorm`，−30 至 −5 LUFS，提供 −14 / −16 LUFS 预设与 48 kHz 补齐输出），以新版本写回并遵循修订检查、幂等、一步撤销与 RFC 0061 作者素材保护，入口位于音频节点工具条的「更多操作」菜单
- [ ] RFC 0024 后续：在真实的最低配置机器上实测，验证 Windows 上的 LGPL ffmpeg 构建；在低配机器上实测后再放宽预览只播放一路叠加视频的限制（Codex、DeepSeek 和 Claude Code 均已通过 d 步和 e 步的真实 Agent 验收）
- [x] RFC 0027 资产库：资产库面板：用户发起后由项目的资产库会话为素材起名、分类、打标签（手改的字段始终优先），并建议把同一主体的素材归并成设定、由用户确认；项目级设定（人物、场景、道具和风格从脚本节点提升到项目，参考图固定到素材版本；`generation.submit` 可直接用素材版本作输入，从脚本生成时自动带上人物和风格参考图）；系列：项目可以作为系列的一集（在项目切换器里按系列分组），系列共享的设定存在系列自己的资产库里；每集引用固定在某个系列版本的副本，系列有新版本或本集改过时会标出，更新、发布和还原都由用户手动发起；智能体可以列出系列设定并直接引用，而不是重新创建，但不能发布
- [x] RFC 0028 Agent 与生成服务注册（a–d 四步已完成，真实接口验收已于 2027-01-02 通过）：Agent 通过描述注册（ID、名称、图标路径、安装提示、额外环境变量名、沙箱对其他 Agent 一律屏蔽的凭据路径），新增一个 Agent 只需一个适配器包加一处注册，不用改协议、存储或界面里的列表；新建工作区现在可以选 Claude Code（真实 Agent 验收已于 2027-01-02 通过）；已移除 Agent 的会话仍可阅读但不能运行，看板照样能移动它们的卡片。生成服务按类型描述注册（区域、已知模型、帮助、专属字段、是否已验证），保存、加载和恢复任务时都按类型校验；设置页改为通用的「生成服务」页面，先选类型再填表；所有付费适配器都要通过同一套契约测试（不重复提交、响应丢失记为结果未知、服务确认后才算取消、下载有上限、审核原因透传、错误和日志里不出现密钥），同步接口有落盘辅助。已接入可灵（视频 3.0、3.0 Omni、4.0，图片 3.0 Omni；提交响应丢失时按自有任务 ID 找回）和 OpenAI 图片（GPT Image 2、2.5 与 2.6；同步接口，结果先落盘），同时接入了阿里万相（百炼，支持 wan2.7 与 wan3.0 视频；预设北京和新加坡，其他地区和 wan3.0 通过自定义地址填写工作空间域名）、MiniMax（H3 视频、`image-01` 和[按需启用的音乐生成](docs/rfc/0028-agent-and-provider-registries.md#audio-generation-2026-12-15)，取消仅停止本地等待）和 Gemini（Nano Banana 图片、Omni Flash 视频）。MiniMax 图片与视频已于 2026-11-08 通过真实接口验收（中国区，H3 视频和 `image-01`），可灵、OpenAI 图片（含 GPT Image 2.6）、阿里云百炼（万相）、Gemini、MiniMax 音乐与 MiniMax 国际地区已于 2027-01-02 通过真实接口验收，六项云端服务均已标记为已验证。[模型目录第一批](docs/rfc/0028-agent-and-provider-registries.md#model-catalog-batch-1-2026-12-01)（2026-12-01）新增带日期的 Seedream 5.0 pro 与 flash 快捷模型、GPT Image 2.6 Sunburst 与 Flare、百炼的 Qwen-Image 3.0 与 3.0 Pro、仅国际地区提供的 MiniMax-H3-Max-Turbo、-MG 和 -NC，以及 Gemini Omni 1.2 Flash（3–15 秒）。设置页会标出即将停用或有地区限制的快捷模型，对已配置或设为默认的停用/临近停用模型提供需作者确认的一键替换建议（仍需显式保存配置），画布提示词栏与模型选择器也会显示可关闭的替换引导，但绝不会静默改写已保存的配置。[视频模型新增](docs/rfc/0028-agent-and-provider-registries.md#video-model-additions-2026-12-19)（2026-12-19）加入方舟 Seedance 2.6（720p/1080p/4k，时长与参考规则同 2.5）和可灵 4.5 Preview（3–45 秒，1080p 或 480p 草稿，仅首帧/首尾帧；公开示例使用新加坡地址，北京账户可能被拒绝）。贡献者可阅读[新增 Agent](docs/contributing/adding-an-agent.md)和[新增生成服务](docs/contributing/adding-a-provider.md)指南。
- [x] RFC 0029 镜头预演，步骤 a、b：画布卡片与全屏画格编辑器，支持压感画笔、橡皮、颜色、大小和会话内撤销；可编辑备注、时长和宽高比；支持文件选择、拖入、粘贴、按文件名排序的多图导入，以及从画布图片填充。保存使用内容哈希保证上传重试不重复建素材，并提供版本冲突提示。网关禁止 Agent 修改已有画格图片。步骤 b 将全屏编辑器限定为免费预演，画布浮层分为免费预演设置与成品生成两个区域，需密钥的服务显示付费标记；增加横向画格条、画布画格操作、镜头关联与顺序关联预览、分镜表画格缩略图、Agent 草稿，以及带丢弃提示的批次构图参考；完成图画格在批次中幂等复用，不重复生成。按需加载的 previz 指南说明阅读和询问规则。步骤 c 增加卡片与编辑器中的“渲染预演”草稿操作（编辑器先保存再关闭）、本地 three.js 白模预演、按需播放的海报预览、可重试一次版本冲突的画面提取，以及分镜表中明确标示“仅预演”的白模缩略图和简短 Agent 指南。假 Codex 走通真实本地渲染与提取，白模画面用于模拟批次的构图输入，用户原图保持可见。白模视频使用独立的 `previz` 镜头角色，不计入成品批次输出与组装时间线。真实 Agent／模型验收已于 2027-01-02 通过；整页拆分、100 格性能测量与无 GPU 的 Windows WebGL 测量仍待后续完成，视频参考已在 RFC 0043 中恢复推进。
- [x] RFC 0032 [回合视图、立即发送与子工作区工作文档](docs/rfc/0032-turn-view-send-now-working-docs.md)：连续思考、计划和工具调用合为可展开的工作块，生成结果卡片保持常驻；“立即发送”停止当前回合并优先发送指定排队消息，工作消息顺序不丢失；网关强制子工作区文本（含代码）作为工作文档，回报链接可临时打开隐藏文档。单独提交的生成任务在中断后继续执行。
- [x] RFC 0031 [长文写作页](docs/rfc/0031-manuscript.md) 第 a 步：CodeMirror 章节大纲与居中阅读栏、逐个汉字计数、带版本校验的防抖自动保存、冲突保护和版本历史；TXT（UTF-8 / GB18030）、Markdown 与 DOCX 导入先预览，再插入光标处或创建画布文本节点。长文性能及版本存储增长实测记录在 RFC 中；第 b 步已支持选区操作直接发送到当前 Agent、持久化锚定建议与行内逐处或批量审阅、原子化接受、失效建议保护、网关保护作者正文（Agent 删除须经绑定版本的用户授权），以及同系列前集正文只读访问；第 c 步已支持选区或章节拆成带原文来源的分镜、分镜与原文双向定位（同一行合并为侧栏标记）、紧凑选区工具栏与“更多”菜单中的生产操作、保留已有同名设定的人物与场景提取，以及按章节创建系列分集、逐章报告结果并在部分失败后跳过成功章节重试，原稿始终保留。Markdown 实时预览会隐藏非活动可见行的语法标记，在光标、选区、审阅或分镜原文所在行显示源码，并保持原文与有界渲染。本机项目的写作页旁边保留 Agent 会话，作者可以边写边聊，也可以就地打开章节操作所需的会话。
- [x] RFC 0033 作者 Skill 库第 a 步：Agent 仅按作者要求起草，在「设置 › 我的 Skill」编辑、保存或丢弃；稳定 ID 与不可变内容哈希版本，明确使用后复制到项目 `skills/` 并保留来源，不覆盖同名内容。Agent 无权保存到库；跨项目使用与正文到达回合已由 fake Codex 验证。第 b 步已支持独立副本状态、带哈希校验的更新/发布/重置及丢弃修改确认、可选的新项目默认使用、仅生成草稿的 Markdown 导入、SKILL.md 导出、可恢复删除，以及带审阅和丢弃操作的实时会话草稿卡。「保存为 Skill」只填入可编辑请求，不自动发送。第 c 步加入「全局」：一个开关让所有项目使用最新版本，项目自己的同名 Skill 优先，不改动任何项目文件；以前选择的「加入新项目」保持原意。
- [x] RFC 0034 [Agent 请求清理子工作项](docs/rfc/0034-agent-requested-work-cleanup.md)：根工作区 Agent 可按作者要求请求删除直接子项；作者单次点击授权，绑定卡片所示影响，十分钟到期或影响增加即失效，画布内容与素材保留。授权不会唤醒请求的 Agent。
- [x] RFC 0035 [静默回合与可靠停止](docs/rfc/0035-silent-turn-watchdog.md)：十分钟无活动（工具尚未返回时三十分钟）后，在工作块与看板提示，恢复活动立即清除；每个子回合只通知上级一次，不自动停止。停止和立即发送会在宽限期内强制结束无响应回合，清理审批和队列并终止进程树；回收和删除共用此路径。
- [x] RFC 0038 [子项未报告便结束回合](docs/rfc/0038-unreported-child-turns.md)：子项正常结束却没有报告时，每个已投递批次发送一条持久通知，附上未结束的生成任务数量和最后回复片段；有进行中或排队工作时延后检查，生成任务不延后通知。看板提示在下一子回合或报告后清除，最多唤醒上级两次，报告或作者本人操作重置次数，后续通知只进作者收件箱。
- [x] RFC 0036 [本机透明视频](docs/rfc/0036-transparent-render.md)，步骤 a、b：`render` 支持 `transparent: true` 输出带透明通道的 WebM；探测到的透明信息用于画布、会话结果和预览中的棋盘格，时间线叠加保留透明度。视频下载菜单支持本机导出 ProRes 4444 MOV，提供大小预估、取消与临时文件自动清理，不创建素材版本。
- [x] RFC 0030 [会话里的生成结果](docs/rfc/0030-session-results.md)：每个生成任务在最后一次工具提及处、工作块之外显示一张常驻卡片，包含图片缩略图、视频封面和音频条，运行中、失败和取消状态也直接显示；可以预览、定位到画布，或引用到下一条消息；视频平时只显示封面，点开预览才加载播放器；Agent Markdown 里的图片一律不加载，外部地址显示为链接
- [x] 开源准备（RFC 0028 并行事项）：已实现 GitHub Actions CI 和 [CONTRIBUTING.md](CONTRIBUTING.md)；PR 和 main 跑 Linux 检查、构建与 e2e，main 和手动触发另跑 Windows/macOS 检查与构建；托管 Linux 的检查、构建和逐文件运行的 e2e 已通过；安全策略、行为准则、模板以及不公开历史的发布方式由 RFC 0042 完成；第三方许可证审计和无付费 Key 的首次使用路径仍未完成
- [x] README 截图换成中英文两套新图，来自可复现的截图脚本（`pnpm --filter @vis/web readme-shots`：隔离的守护进程、本机渲染与 Mock 服务、假 Codex）
- [x] 真实使用修正：聊天长消息完整显示；Markdown 卡片尺寸更易读，写作页按可见范围排版并显示可编辑表格；子工作失败通知上级；滞留消息可明确重开后发送或撤回；看板跨项目打开会话；整理时可选移除空框并整体撤销。
- [x] RFC 0039 [生成来源与重新生成](docs/rfc/0039-generation-provenance-and-regenerate.md)（已实现）：生成出来的新节点保留提示词、参考图和设置；提示词面板显示模型真正使用的提示词（服务商返回改写版本时显示改写后的，否则显示发送的提示词），并可把某一版的设置恢复到草稿；节点工具栏新增「重新生成」，用相同设置生成新版本；参数名称和说明由各模型自己的参数定义提供中英文，新增模型无需修改画布界面。Agent 也可以沿用原参考图重新生成；每次提交都会列出实际使用、被舍弃和缺少的参考图
- [x] RFC 0040 [生成类操作先确认再提交](docs/rfc/0040-confirmed-generation-operations.md)（已实现）：工具栏上的放大、扩图、重拍等生成类操作不再一点就提交，而是打开提示词面板；作者从已配置且支持该操作的模型中选择，调整该操作自己的参数，操作支持时填写提示词，确认后才提交；每个模型按操作声明参数和提示词规则，新增操作无需修改画布界面
- [x] RFC 0041 [ACP Agent：MiniMax Code 与 CodeBuddy](docs/rfc/0041-acp-agents.md)（已完成）：通用 ACP 运行时与 DeepSeek 等行为迁移已完成；MiniMax Code（`mcode acp`）和 CodeBuddy（`codebuddy --acp`，WorkBuddy 的底层引擎）已实现，采用保守的只读降级策略，维护者已于 2026-11-10 在真实会话中验收两者；CodeBuddy 审批分类以已识别的原生工具身份为准。重启后的默认模型探测先完成，再恢复回合的会话。ACP 回合连续十分钟没有活动时会提示失败并停止进程，等待审批期间暂停计时。豆包因缺少结构化协议和交互式审批、工具运行在沙箱之外而暂缓。
- [x] RFC 0041 [Antigravity CLI](docs/rfc/0041-acp-agents.md#antigravity-cli) 接入官方 `agy acp`，支持严格审批、CLI 提供的模型与思考强度选择、stdio vis MCP 和会话恢复。可直接使用本机 `agy` 登录（macOS 上通过收窄的 Seatbelt 例外，由直接启动的 Google 签名程序读取钥匙串中的登录状态，并锁定其配置）；新建项目、新建工作区和选择模型时，可展开「配置说明」查看本机登录、Gemini API 密钥及企业版 ADC 的用法。未登录时会以界面语言提示。本机代理设置也会传给 `agy`。在 macOS 上，经批准的命令在只有 `agy` 自己能打开的伪终端中运行。模型列表加载失败时，配置说明会自动展开。真实 Agent 验收已于 2027-01-02 通过。
- [ ] RFC 0042 [开源实践](docs/rfc/0042-open-source-practices.md)（已实现；仓库已于 2026-11-13 公开；有第二位贡献者后再启用先开 issue 的流程）：在 `pnpm check` 和可选 git 钩子中加入隐私检查，命中时只报类型和位置、不打印内容，个人词表只保存在本机；把 `main` 的快照以 noreply 身份、经检查后用脚本发布到公开仓库；发布前可严格检查提交的 Git 对象与提交者身份，每个版本只写一份中英文发布清单，由工作流备好发布草稿但从不自动发布；日常开发直接在公开仓库进行，发布脚本遇到数据库迁移、遥测改动或版本跳跃时会停下，等维护者确认；提供 issue 与 PR 模板、代码负责人和安全策略；在 `docs/lessons/` 按主题记录踩坑；三级本地检查（`pnpm verify:l0`、`verify:l1`、`verify:l2`），分别在推送前、评审前和发布公开快照前运行改动所需的检查；有第二位贡献者后再启用先开 issue 的流程
- [x] RFC 0043 [视频参考与媒体托管](docs/rfc/0043-video-references-and-media-hosting.md)（步骤 a–d；2026-11-11 使用托管参考的真实方舟任务通过）：独立可选的 TOS 媒体托管设置和仅 UI 可用的托管接口；Seedance 2.0/2.5 视频参考及 Seedance 2.5 模型注册；提示词面板按模型目录读取参考限制与托管状态，显示封面和时长、提交前数量与时长校验、媒体托管设置入口及计费 token 提示。参考编号按媒体类型分别计数，提交时将节点标记转换为 Seedance 2.0/2.5 文档中的引用名称。生成指南说明各模型的参考命名、首尾帧与参考素材互斥，以及真人面孔拒绝规则。视频参考验收与拉取时机已于 2027-01-02 由维护者确认通过。Seedance 2.6 于 2026-12-19 加入 2.5 系列；其首帧/首尾帧任务使用自适应画幅，本地限制仍比服务方更严格。
- [x] RFC 0037 [可交互 3D 场景节点](docs/rfc/0037-interactive-scene-nodes.md)：步骤 a 已完成，包含场景节点和编辑器，支持人偶、道具、导入的 `.glb` 模型，以及可保存为图片或发送到画格的机位。步骤 b 的姿势也已完成：可在视口或检查器里选择关节，在限位内旋转，套用站立、行走、坐姿、指向预设，并左右镜像。方向键和 PageUp/PageDown 可按当前工具、相对机位微调选中的物体或关节，每按一次是一步撤销。步骤 c 加入运动：每个场景一条时钟，可给物体变换、人偶关节、可见性和每个机位的相机打关键帧，每个关键帧单独选缓动（线性、缓入缓出或保持），时间轴条支持播放和逐帧，“渲染视频”在本地通过 `render/scene` 把当前机位渲染成以场景为输入的视频节点。步骤 d 让 Agent 可以创建场景，但只能改动自己创建且作者未动过的物体和机位；归属由网关标记，其他改动一律拒绝，场景指南覆盖人体、组合物体、运动和渲染单帧自查。Codex 评测已完成；Agent 是否真的查看了渲染结果无法从对话记录确认（已列为已知限制）。假 Codex 浏览器测试通过 MCP 覆盖受保护的写入和删除拒绝；MCP 会把网关的恢复提示传给 Agent
- [x] RFC 0044 [场景修改建议](docs/rfc/0044-scene-change-proposals.md)（已实现）：场景里的物体、机位或时长受保护时，Agent 调用 `scene.propose` 提交修改建议，而不只是口头描述。作者可在对话里的卡片上接受或拒绝，也可在场景编辑器的“修改建议”区逐条决定，并在播放头位置预览建议后的场景（转动相机和拖动播放头不会退出预览）。接受属于作者自己的写入，在一个事务内完成，物体仍保持受保护；作者先改动了该物体，对应建议就会失效，同一物体的新建议会取代旧建议，场景卡片显示待处理数量。处理建议不会给 Agent 发消息
- [x] RFC 0045 [模型文档链接](docs/rfc/0045-model-doc-links.md)（已实现）：每个内置生成模型都附上厂商官方的提示词指南和 API 参考链接，随模型出现在 `providers.list` 中；Agent 为某个模型写第一条提示词前先打开最新页面，作者的指示和技能仍优先于厂商建议。只放链接：仓库不复制厂商原文，也无需同步
- [x] RFC 0047 [结果占位节点](docs/rfc/0047-result-placeholders.md)（已实现）：没有指定目标的生成结果在提交时就在画布上建好空节点，显示生成中，位置不再变；产物填入该节点，失败显示在它上面，取消时若仍为空则移除。回执里带节点 ID，Agent 可以立刻为它命名或连线
- [x] RFC 0048 [Agent 自带能力](docs/rfc/0048-agent-native-capabilities.md)（已实现）：Agent 保留自己的能力，产品只守硬性边界（密钥、费用、网关权限、工作目录之外的写入、不渲染 HTML）。Codex 开启实时网页搜索并在会话里显示，自动审批放行 Agent 自带的只读网页搜索与读取，生成指南要求 Agent 真正读取模型文档，判定页面无法访问前必须写明网址和错误
- [x] RFC 0049 [Child session model and effort](docs/rfc/0049-child-agent-model.md) (implemented): on author or author-written skill/workflow direction, Agents discover exact model, effort and service-tier ids, configure a new or existing direct child, and read back its settings; self configuration stays UI-only; Claude discovers models and per-model efforts through its SDK, caches successful catalogs by the forwarded-auth hash, rejects failed reads for retry and applies explicit session settings before its environment default; indexed session labels include effort-only and speed-only settings, resolve catalogs without blocking review, and keep session-button accessible names stable
- [x] RFC 0050 [Clip transforms](docs/rfc/0050-clip-transforms.md): keyframed crop on main-track and overlay clips (a shrinking crop is the push-in), animatable overlay position, width and opacity, source-time keys with linear / ease in-out / hold, one shared preview/export evaluator, and a minimal editor with Inspector diamonds, aspect-locked crop handles, locks retained only by accepted choices or crop geometry edits with known media dimensions and cleared by reset, timeline keys and undo. Agent guides document the same schema; fake Codex and DeepSeek acceptance covers writes, visible keys, preview samples and validation feedback. No motion presets or auto-reframe. Windows export checks device support at the resolved frame size and retries a hardware failure once with software, preserving output settings and logging the used encoder.
- [x] RFC 0051 [Viewed images in the transcript](docs/rfc/0051-viewed-images-in-transcript.md) (implemented): images an Agent actually viewed (Codex `imageView`, Claude Code `Read` returning an image, ACP results with image content) appear as a "Viewed N images" card grid in the session transcript. A UI-only `asset.resolvePaths` maps paths to project assets only when they canonicalize to a project blob; other images the Agent viewed in that session, wherever they live, are shown read-only through a session-bound, handle-scoped route with **Import to library** (shown on hover or focus) and open larger when clicked; Agent Markdown shows inline images that were viewed or lie in the session's project root or working directory; anything else shows a filename placeholder or stays text and is never served. Clicking a card locates its canvas node or opens the preview.
- [x] RFC 0052 [Canvas layout](docs/rfc/0052-canvas-layout.md) (implemented)：按类别、脚本、原地或自定义语义分组（`groups: [{ title, nodeIds }]`）整理，预览自动或 1–8 列，通过共享规划器一次整理并撤销最多 1000 个受影响节点。布局写入、框成员更新和历史回放均批量执行；主机标记用户身份的内部批次仍保留 RFC 0053 的逐用户冲突保护，公开整理接口继续使用 null 用户撤销栈。作者可创建与编辑框，对齐、等距分布和原地整理多选节点，拖动时显示吸附线（Alt 暂停）。网关拒绝 Agent 移动或缩放已有节点；安静的建议栏与会话卡片让作者在当前画布上预览建议（按节点类型区分卡片样式、展示分组明细与范围外节点计数），可在建议范围内编辑分组标题、顺序与成员，再一次性应用并关闭建议，或选择忽略。原地整理会跳过可能改变框成员的分组。创建副本和粘贴会保留类别、用途、文本格式及素材版本，不会新增镜头关联。替代、过期、本地化状态与事件刷新保持建议同步。本地接口还可根据文档关联和素材库设定预览按创作阶段整理的结果，仅移动框外的成品卡片。解散单个符合条件的画框可独立撤销。工具栏以不遮挡画布的概览打开这一整理：显示各区域数量，画布或设定变化后提示刷新预览，整理后可定位到结果；有未归类素材时可请资产库会话的 Agent 建议设定，studiod 只允许这一轮在本次整理中提交建议，由作者确认；更多排布提供按类别建框和手工分组，复用的框不会扩大到圈住范围外的卡片或工作文档。画框右键菜单可解散框并保留内容。
- [x] RFC 0053 [Collaboration client contract](docs/rfc/0053-collaboration-contract.md) (contract implemented; local behavior unchanged)：用户写入可携带主机分配的 `userId`，记录在操作、槽位版本、撤销条目与视图中，撤销与重做按用户区分（null 只匹配 null，本地项目仍是一个撤销栈；他人改动后撤销以 `canvas.history_conflict` 拒绝）。握手声明 `capabilities.collaboration` 与可选的成员表；为多人主机定义在线状态、评论与审阅方法，本地 studiod 一律返回 `unavailable`。所有内容编辑器在 `revision_conflict` 时都保留作者草稿，尽可能标明对方，展示最新版本，并提供覆盖或放弃。连接协作主机后（通过浏览器端通知 `runtime.hostChanged` 声明），画布显示在线状态（可跳到对方视图的头像、选中轮廓、“正在编辑”标签、带名字的光标及可记忆的开关）、节点署名、跟随节点的评论图钉，以及带筛选、@提及与审阅请求的评论面板；评论正文一律为纯文本，本地项目不显示任何协作界面。 选中提及对象后可立即继续输入。
- [x] RFC 0056 [Outbound HTTP(S) proxy settings](docs/rfc/0056-outbound-http-proxy.md)（已实现）：设置 → **网络代理** 为远程生成服务和媒体托管设置全局 http(s) 代理（留空则继承启动环境的 `HTTP_PROXY`/`HTTPS_PROXY`）；每个已保存的生成服务和媒体托管可以选择**跟随默认**、**强制直连**（同时绕过全局代理和启动环境）或**自定义代理**。本机地址始终直连，连接测试走同一路由；地址中的代理凭据会被剥离并存入系统凭据存储（`vis-creative.proxy`），绑定代理 origin 和数据目录，不会回显、写入日志，也不会出现在 `providers.list` 或任务快照中；无法使用所配置代理的请求一律失败而不绕行。四个 `proxy.*` 方法都只允许界面调用；Agent 和云端账号仍使用启动环境。
- [x] RFC 0055 [Optional cloud account and team inbox](docs/rfc/0055-cloud-account-and-team-inbox.md)（已实现，需设置 `VIS_CLOUD_API_BASE`；默认不设置，本地界面与请求完全不变；除此之外，应用自身只会在你同意后发送[使用数据](#隐私)）：在项目切换器中以设备码登录，令牌只存于系统凭据存储；切换器分本地与云端两组项目；另有独立的**团队收件箱**，与 RFC 0009 的**工作收件箱**互不影响，未读数只统计列表中可见的通知（含静音项目的情况）。打开云端项目时建立单独的画布连接，一次性票据只放在 `runtime.hello` 中（从不进入 URL），随即启用 RFC 0053 的在线状态、评论图钉、评论面板、审阅与署名；连接断开后绝不复用已用过的票据（最后收到的画布会变暗保留在“重新连接”卡片下方），访问结束时只提供返回本地项目，切回本地项目或退出登录会关闭连接并清除全部协作界面。若账号在后台失效（例如在网页端撤销了设备），项目会停在说明原因的卡片上，等作者自己操作，而不会悄悄跳回本地项目。Agent、会话、工作项、生成与上传仍只用于本地项目。团队收件箱也会显示上架审核通知：有新版本待审核，或你提交的版本已通过或未通过审核（原因以纯文本显示）。点击后在系统浏览器中打开云端网站的固定页面；桌面端通过 `X-Vis-Inbox-Listing-Reviews: 1` 请求头获取这类通知。
- [x] RFC 0054 [Project packages](docs/rfc/0054-project-packages.md) (implemented)：“导出项目”生成可移植的 `.visproject` 文件夹（清单、用 SQLite 备份接口复制并清理过的 `project.db`、按哈希存放的文件），带走节点、画框、槽位、当前内容、可选的版本历史、素材及其标注、设定（系列设定变为本项目设定）和字体；会话、工作项、生成任务、提议、事件和撤销记录留在本机，写入者不再带会话或用户标识。导出前的清单列出带走与留下的内容，并以打码摘录提示本机路径、邮箱和疑似密钥。导入把项目包当作不可信输入：严格的文件布局（不允许链接和附带文件）、复制时即执行大小上限、只读打开、完整性检查、严格比对结构、按协议逐行校验、跨表引用检查、核对文件哈希，再重建为新项目（项目名或文件夹已被占用时，两者一起加上 ` (2)`、` (3)` …后缀）；失败时返回 `space.package_invalid`、`space.package_too_new` 或 `space.package_too_large`，不留下任何东西。三个方法都只允许界面调用。
- [ ] RFC 0057 [Project memory and working habits](docs/rfc/0057-project-memory-and-working-habits.md)（第一、二、三阶段已实现）：每个项目保存由作者掌握的项目记忆：禁忌、附带未采用方案的决策、视觉指引、连续性、世界规则和制作笔记。Agent 会收到一段简短的常驻记忆（禁忌与常驻条目，最多 1,500 token，只在变化时重发，并列出已撤回的条目）以及与本回合引用内容相关的片段。Agent 可以读取和搜索记忆，每回合最多提出一条记忆建议；真正生效的写入都由作者亲自操作。原话引用必须逐字来自作者亲手输入的消息，疑似密钥的文本会被拒绝，导入的记忆在作者确认前对 Agent 不可见；记忆随项目包导出，建议和使用统计留在本机。资产库新增“记忆”标签页：待审队列、常驻记忆用量条、设为常驻、锁定、取代、历史与永久删除；会话记录里每条建议只占一行，可直接跳去查看。第二阶段增加条目之间的类型化关联（每回合片段沿关联多带一层）、每次画布、生成和设定写入时在同一事务里标记失效、对 Agent 本就能读到的历史做本地全文搜索（索引放在可重建的单独文件里，不进项目包），以及“整理记忆”：由作者发起、有读取额度的一轮整理，建议汇成一个包由作者接受，并可一键撤销；另有默认关闭、需作者开启的里程碑自动整理。同一时间只能有一轮整理未完成；接受时会按作者看到的每条记忆版本逐项核对，涉及禁忌或已锁定条目的建议在接受那一刻重新判断，不能批量接受。“记忆”标签页里，关联标签会显示所关联版本的画面，并可打开前后版本对比；卡片双向列出条目关联；整理建议包里涉及禁忌或已锁定条目的建议只能逐条审阅，不进入任何批量选择。第三阶段后端增加创作习惯（只由作者保存、对本机所有项目生效的个人协作习惯，占常驻记忆中最多 300 token，从不进入项目包或同步；Agent 只能起草）、系列记忆（各集链接已发布条目的固定副本，系列有新版本时只显示计数，回写系列时若系列已更新需作者明确选择）以及外部云端 MCP 的只读 `memory_list` / `memory_get`。第三阶段界面增加“设置 › 创作习惯”（用量条、作者编辑，以及 Agent 起草后可从会话卡片打开审阅的草稿），“记忆”标签页里的系列版本标记、对比并更新、重置，以及系列已更新时需明确选择覆盖或采用的发布；还有“存为 Skill 草稿”，把选中的记忆整理成“我的 Skill”里的一份草稿，不带任何条目编号。评审修复让发布选择和更新只作用于作者对比过的系列版本，未采用方案上的证据不会挪到别的方案，创作习惯列表可以分页读完，删除的习惯不会再从请求重放里读出，用量条会如实显示习惯这次没有放进常驻记忆，记忆存为 Skill 草稿前会先检查是否含有密钥。
- [ ] RFC 0058 [Timeline editor roadmap](docs/rfc/0058-timeline-editor-roadmap.md)（1.1 至 1.4 和 2.1 至 2.7 已实现）。Agent 可用 `timeline.inspect` 核验已保存的剪辑、快照或未保存的候选方案，在本地按帧精确渲染合成画面、生成在每张画面下方标注时间码的联系表并测量混音，不新增素材或节点。快速导出（直接复制码流）允许片段出点与源文件末尾相差最多 50 毫秒，仍会复制完整文件，多个剪切点的偏差可能累积。`media.analyze` 返回节拍和带时间码的转写。Agent 优先读取已有转写（可能来自此前的云端识别），未命中时只在本地识别。编辑器中的「重新转写」跳过已有转写，「自动」仍优先使用本机 Whisper，不可用时使用已配置的 OpenAI 服务。每个会话首次收到结果时会提示哪些内容可能发送给 Agent 的模型服务商。项目包不含转写缓存和会话历史。作者改过的剪辑，Agent 只能以整版提案的形式修改；作者对照前后画面审阅，接受只占一步撤销，过期提案须明确确认覆盖。Agent 的直接修改可在会话卡片或编辑器中一键撤销；收起卡片不影响修改。剪辑可连同原始素材导出为 OTIO 或 FCPXML，并附上未能保留内容的报告（FCPXML 已于 2027-01-02 完成 Final Cut Pro 导入验收）。每次导出完成后都附带测量报告：响度、真峰值、黑场与静帧、过大的字幕和轨道上的短空隙。可从导出提示或“更多”菜单打开，跳到列出的任一时刻，或复制为 JSON；报告只陈述测量值，好坏由你判断。「设置 › 我的 Skill」提供七个可选示例。除了四个剪辑示例，还可用 `ground` 确认创作意图、用 `reframe` 探索表现方式、用 `sharpen` 按所选模型细化提示词。已有分镜的提示词建议只在聊天里给出。多镜头或付费任务的要求还不明确时，Agent 会先复述理解，只问尚未决定且未委托的选择。示例可预览、复制并改成自己的做法；只有在项目中使用后，Agent 才会读到，同名时始终以你自己的 Skill 为准。编辑器新增源监视器，可单独标记入点和出点：在播放头处或标记范围内插入（W）或覆盖（D），对标记范围执行提升（;）或提取（'），并为每条时间线选择目标轨道。滚动、滑移和滑动工具（N、Y、U）调整剪辑点而不移动其余部分。每次编辑只占一步撤销。可按需在本机检测镜头，列出视频的每个镜头及黑场、模糊和抖动的测量值，只陈述数值，不作评判。你和 Agent 都可以为镜头撰写带时间范围的描述；你写过或改过的描述，Agent 不能再修改。描述会随项目包迁移。素材栏的搜索还能找到台词、描述和字幕，并直接打开到对应时间。素材文件丢失时，相关片段会标为离线。重新链接按内容、文件名、时长和起始时间码查找文件，匹配不确定时由你选择，并在一步撤销内替换全部片段，不移动任何剪辑点。有预览代理的素材会在卡片上标出，可随时清除；导出始终使用原始素材。可以在剪辑的某一时刻或入出点范围上添加批注，批注显示在标尺和“批注”面板中。Agent 可以读取批注，并在提案中注明回应了哪几条，但只有你能撰写、解决或删除批注。批注会随项目包迁移。Agent 保存剪辑快照所用的工具 schema 已大幅缩短；校验工具 `timeline_validate` 仍完整列出每种编辑操作，因为真实 Agent 对比测试显示，省略后出错更多。用于这类对比的评测工具也已一并提供。长节目和精修工具等有参考项目后再启动。
- [ ] RFC 0059 [Long-form writing roadmap](docs/rfc/0059-long-form-writing-roadmap.md)（已接受）：独立的长篇写作产品，首要目标是按章连载的小说。**作品**是一个独立空间，在“作品”书架上打开，没有画布。章节是带稳定 ID 的文字节点，各有自己的历史、顺序、状态、字数目标，以及手动标记的已发布版本和标题。章节结构只能由作者在界面中调整，Agent 对章节只能提修改建议；Agent 起草的内容在作者设为章节之前一直是工作文档。项目关联作品后，用固定在某个章节版本的不可变**原文副本**来改编，分镜沿用现有的 `source` 引文，并始终对应生成它时的文本。作品有新版本时显示提示和对比视图；刷新会固定一份新副本，把分镜改为指向新副本需要作者明确操作。第 0 阶段（已实现）加强编辑器：查找替换，可区分大小写、全字匹配和使用正则表达式，全部替换只产生一个版本、一步撤销；Ctrl/⌘+B 与 I 快捷键；列表自动续写；写作页 Esc 和画布卡片快捷键在输入法组字时不触发；文字节点下载为 `.md`。第 1 阶段即正式发布，交付作品、章节、协同写作、由作者或 Agent 改编到一个项目，以及 Markdown、DOCX 和可打印 PDF 导出。Agent 在第 1 阶段新增 `writing.outline` 和 `writing.pinChapter`，第 2 阶段再加 `writing.chapterRead`。第 1 阶段的 1A 部分（已实现）交付模型和作品一侧：空间类型及默认拒绝的方法准入；每条写入路径上的角色检查（只允许文字，Agent 起草的内容为工作文档，Agent 对章节只能提建议）；章节方法；`writing.createWork` 可从空白、文件或文稿（转为作品）创建，带分章预览，中途崩溃后重试也安全；不含正文的作品快照；“作品”标签；带章节列表和内嵌编辑器的作品页；不经看板的名额等待与释放；以及供 Agent 使用的 `writing.outline`。在 300 章、一百万字的规模下，冷启动快照为 92 KB，而不是 3 MB。1B 部分（已实现）交付改编：作者把作品关联到项目；`writing.pinChapter`（界面和 Agent 都可调用）把某个章节版本固定为不可变的原文副本，中途崩溃后重试也安全，且不会重新读取作品；所有写入路径都拒绝修改副本；应用级索引列出每一章被哪些项目改编；界面提供过期提示、带每个分镜引文状态的对比视图、刷新、只移动唯一匹配分镜的重新绑定，以及作品页的**拆成镜头到…**。1C 部分（已实现）交付导出和备份：可导出单章、章节范围或整部作品为 Markdown、复制为纯文本、DOCX（由自带的 ZIP 写入器生成）和可打印 PDF（通过系统 Chrome 生成，找不到时提供浏览器打印视图），所有格式都由同一个 Markdown 模型渲染，标题、段落间距、缩进、字体和页面版式由作者选择；一次性下载链接 15 分钟后失效；作品可手动备份到任选的文件夹；作品有改动时每 10 分钟自动在本机滚动备份，保留最近 10 份；在备份对话框或“作品”书架上选择备份文件即可恢复，恢复时先校验备份，并且总是新建一部作品。第二阶段已实现段落标记：章节中会标出其他项目的分镜所引用的段落，可从标记直接打开对应分镜，再用**在作品中编辑**回到原段落，并列出因修改而对不上的引文。也可以把一个系列汇集为新作品，所选的每篇分集正文成为一章；各集只被读取，保持原样。
- [x] [RFC 0028 · 可选的本机 Baku 渲染](docs/rfc/0028-agent-and-provider-registries.md#optional-local-baku-phase-1) 新增默认使用 CPU 的 `baku/frame` 和 `baku/sequence`、隔离会话、透明 PNG 和 VP9 或不透明 H.264 交付，以及 `baku-3d` 指南。
- [x] 云端宿主接口支持只读文件清单、稳定的上传标识、统一的文件扩展名和媒体工具规范，以及角色、上传和导出能力的实时更新。云端握手保留桌面端识别协作所需的标志；导出带字幕的视频时，可从只读位置加载字幕文件与字体。传输错误提供中英文提示。[RFC 0054](docs/rfc/0054-project-packages.md) · [RFC 0055](docs/rfc/0055-cloud-account-and-team-inbox.md)
- [x] 服务端包 `@vis/hosting` 可构建、重建和校验便携项目包，并在领取任务后导出时间线。桌面传输接口接受可选的操作 ID。即使响应丢失、暂存文件已清理，重试仍可找回同一次上传、传输或下载。分别选取的文件各自上传。守护进程在受保护的运行目录暂存文件，升级后可恢复已导入项目的下载字节数，将源项目移入“最近删除”前会核对云端目标和本地修改。 [RFC 0054](docs/rfc/0054-project-packages.md) · [RFC 0055](docs/rfc/0055-cloud-account-and-team-inbox.md)
- [x] 云端项目可在托管编辑器中打开：桌面端可以，网站以同源方式嵌入的独立页面也可以（`pnpm --filter @vis/web build:browser-host`：相对路径、带哈希的文件，不含 source map；除非网站发布时设置 `VIS_PACKAGE_BUILD=1`、`VIS_BUILD_VERSION` 和 `VIS_HOSTED_TELEMETRY=1`，否则也不含环境变量）。编辑者可以打开时间线、分镜、写作和 3D 场景编辑器，在资产库中修改素材标注，上传文件，导出时间线并下载结果；所有角色都能浏览资产库；审阅者及以上角色可以评论，查看者只能浏览、预览和下载。角色、上传权限或导出就绪状态变化后立即生效，无需刷新；断线重连时，打开的编辑器和未保存的草稿都会保留。页面缺少有效项目链接时，会按浏览器语言显示提示，并设置相应的文档语言。评论和审阅链接从页面片段打开，并通过严格的同源消息通道与外层页面保持同步。消息、页面地址和浏览器存储都不含票据、密钥或媒体地址，只有媒体请求会带上本次连接的媒体密钥。访问结束后，项目内容会从页面移除。桌面端的上传经本地 web host 流式转给持有设备凭据的 studiod，放弃的上传会在那里取消。桌面端还为本地项目提供**传到云端**（包括转入还没有项目的团队），并为打开的云端项目的编辑者提供**下载到本机**。 [RFC 0055](docs/rfc/0055-cloud-account-and-team-inbox.md)
- [x] Windows 上的云端 MCP 凭据由当前用户的 DPAPI 保护，每次操作限时 10 秒。PowerShell 辅助进程出错时会提示固定的失败阶段，作者可使用现有凭据重试。[RFC 0005](docs/rfc/0005-agent-adapters-and-mcp.md#hosted-mcp-credentials-on-windows)
- [x] 云端 MCP 的 `asset_upload` 在打开文件前校验可选的请求 ID。桥接程序和代理服务均接受 1–128 个 ASCII 字母、数字、下划线或连字符。[RFC 0005](docs/rfc/0005-agent-adapters-and-mcp.md#hosted-mcp-upload-request-ids)
- [x] 云端 MCP 时间线导出的产品端部分（云端开启前默认关闭）：拥有 `canvas:export` 授权的 Agent 可以用 `asset_export` 发起导出，再用 `export_status` 查看进度；两者只返回 ID 和状态，从不返回下载链接。每种错误原因都使用固定文案。导出结果以授权所有者的名义保存，记为一次 Agent 操作。编辑者可以撤回生成的输出节点，素材会保留，任何人的撤销记录里都不会有这次导出。任何 Agent 都不能改写导出结果。授权发起的导出任务不会出现在成员的任务动态中。[RFC 0005](docs/rfc/0005-agent-adapters-and-mcp.md#hosted-mcp-timeline-export)
- [x] RFC 0024 时间线小改进：Cmd/Ctrl+C / Cmd/Ctrl+V 拷贝片段并粘贴到播放头处（一步撤销，输入框保留原生复制粘贴）；仅限本次编辑的轨道独奏（预览监听）和轨道锁定（拒绝一切片段修改）；导出选项 `timeline.export { range?, audioOnly?, quality? }`（`{}` 行为不变；仅音频导出同样应用自动闪避和响度目标），以及通过 `media.cancel` 取消导出，该方法现在也接受时间线导出且幂等。
- [x] RFC 0024 [画面调整与转场](docs/rfc/0024-timeline-editing.md#picture-adjustments-and-transitions-issue-46)（issue #46）。预览和导出支持调色、主轨缩放、偏移、不透明度和七种新增转场。Agent 可校验和修改相同的设置。
- [x] RFC 0024 [原子化剪辑修改](docs/rfc/0024-timeline-editing.md#amendment-0024f-atomic-timeline-patches-and-a-render-free-dry-run-2026-12-15)（issue #43）。`canvas.apply` 新增 `timeline.patch`，可在一个版本中修改片段、转场、轨道、文字和输出设置。作者可一步撤销或重做整批修改。Agent 修改不产生撤销记录。`timeline.validate`（`vis timeline validate`、`timeline_validate`）预检整份文档或一组修改，报告字段错误、素材或字体缺失等问题。`timeline.set` 保持不变。
- [x] RFC 0024 命名快照（issue #45）：为剪辑保存命名版本（新增 `timeline_snapshots` 表，界面和 Agent 都可调用 `timeline.snapshot*`），显示与当前剪辑的差异，编辑器里非破坏性的 A/B 对比，并以一次可撤销的 `timeline.set` 恢复；素材缺失时拒绝恢复并说明原因。云端项目暂不提供。
- [x] RFC 0024 [文字稿与按文字剪辑](docs/rfc/0024-timeline-editing.md#amendment-word-level-transcription-auto-captions-and-text-based-cuts-44-part-b-2026-12-15)（issue #44 第二部分）。`media.transcribe` 返回带逐词时间的分段，引擎为作者已配置的 OpenAI 服务（`whisper-1`，沿用其密钥、地址和代理），或本机自行安装的 whisper.cpp / mlx_whisper（`VIS_WHISPER_PATH`、`VIS_WHISPER_MODEL`）；「自动」优先使用本机。检查器的「文字稿」可把片段的文字添加为字幕，或剪掉所选词语并让后面的片段前移，各为一步撤销。仅限界面调用；不附带、不保存任何内容。
- [x] RFC 0024 [拖动预览代理](docs/rfc/0024-timeline-editing.md#amendment-scrub-proxies-edit-perf-phase-2-2026-12-19)：在长 GOP、高码率或 4K 视频上拖动播放头时，预览改为显示本机生成的全帧内代理（540p、720p 或 1080p，所用范围前后各留 2 秒，同一时间只编码一个，缓存上限 10 GB 并保留 2 GB 可用空间），松开后回到原片的准确画面。播放、单击、编辑和导出始终使用原片；HDR 素材暂时仍用原片。在 Windows 参考机上，拖动时的画面从每秒 8–21 帧提高到 51–64 帧，没有加载提示，每次松开后都恢复原片。`media.scrub` 与 `media.scrubFile` 仅限界面调用；托管项目没有代理。
- [x] 云端项目的编辑者可以在评论面板的“Agent 修改”中撤回成员授权的 Agent 所做的修改，再通过“撤销”恢复。如果修改记录加载失败，面板会显示错误，可通过“刷新”重试。[RFC 0053](docs/rfc/0053-collaboration-contract.md)
- [x] RFC 0025 [缩小后仍可读的文字](docs/rfc/0025-performance.md#readable-zoom-levels-2026-12-23)：在 43% 这类常见的适应画布缩放下，画框标题在屏幕上不小于 12 px，卡片标题不小于 11 px；低于 70% 时，文本卡片改为显示标题和摘要。
- [x] RFC 0025 [资产库使用缩略图](docs/rfc/0025-performance.md#thumbnails-in-the-library-2026-12-23)：资产库的图片卡片改用缓存的预览图，不再直接绘制原图；照片较多的项目里拖动侧栏宽度从约 20 FPS 提升到 60 FPS（`pnpm --filter @vis/web perf library-dock`）。
- [x] RFC 0024 [更大的时间线操作区域](docs/rfc/0024-ui-spec.md)：裁剪边缘、淡入淡出手柄、标记和轨道头按钮更容易点中，较窄的片段仍留有可拖动的主体。
- [x] RFC 0020 [撤销与重做按钮](docs/rfc/0020-ui-polish-batch2.md#amendment-undo-and-redo-controls-2026-12-23)：画布和时间线工具栏都有按钮，操作后显示 2.4 秒提示，并可一键反向操作。两套历史互不影响。
- [x] RFC 0020 [安静的界面层次](docs/rfc/0020-ui-polish-batch2.md#amendment-quiet-surfaces-2026-12-29)：顶栏、Dock、资产库和会话里的控件不再各带一个框，按钮、分段切换器和浮动工具条采用微光暗色触感层次；会话列表改为带细分隔线的两行结构，下面再显示最后一句话，配单状态标记和子工作项引导线；Dock 浮在画布上时不再挡住画布控件。
- [x] RFC 0060 [命令面板](docs/rfc/0060-command-palette.md)：按 Cmd/Ctrl+K 可用中文或英文搜索画布、时间线、写作页和应用的操作。画布还新增了缩放、适应画布和适应所选节点的快捷键。
- [x] RFC 0061 [作者的媒体](docs/rfc/0061-author-media.md)（已实现）：Agent 可以为任何图片、视频或音频节点添加新版本，如果替换了你选的版本，卡片会显示“Agent 已更换”，点击即可查看并换回。未经你批准，Agent 不能删除或清空你的媒体节点，也不能打断你正在进行的裁剪或生成。对于你已选定画面的镜头，Agent 也不能更换关联的节点或分镜为它提供的画面，但可以在该节点中添加新版本。
- [x] RFC 0062 [托管](docs/rfc/0062-hand-over.md)（已实现，2027-01-02 通过真实 Agent 验收）。把一个任务交给 Agent 和子 Agent，回来查看报告。它们共用生成额度，批量生成会跳过已请求过的镜头。在正在工作的会话上开始托管，会接手当前任务。点击“结束”会立即拒绝新的应用调用，最多等五秒再强制停止 Agent。已提交的生成会完成并计费，其他工作要等你操作后才会再开始。独立启动的程序可能继续运行。在 Windows 上，如果 Agent 先退出，它启动的工具也可能继续运行。
- [ ] RFC 0063 [自愿开启的遥测](docs/rfc/0063-telemetry.md)（桌面端和托管画布已实现；目前所有构建都没有发送地址，因此不收集也不发送任何数据）。两者分别询问，不回答就保持关闭；可在设置 → **使用数据**（托管画布为左下角的**使用数据**按钮）中开关并查看待发送的事件；自身的记录文件出错时，不会拖慢或中断任何工作。会发送的内容见[隐私](#隐私)。尚未完成：服务端和上线检查。构建产物现在带有真实版本号、渠道（`dev`、`preview` 或 `release`）和系统主版本号，后台服务会在握手时返回这些信息。
- [x] RFC 0064 [新手引导](docs/rfc/0064-first-run-onboarding.md)（第一阶段已实现）：全新的数据目录首次启动时打开本地示例画布，并用四个简短步骤介绍：浏览画布、检查生成服务与 Agent、放置素材、新建项目。任何一步都可以跳过；示例和你的编辑会一直保留，直到你在项目切换器中选择**离开并移除示例**，也可以随时从那里重新打开。示例不能生成、启动 Agent、导出或加入系列。已有数据的用户不会看到任何变化，引导也不发送使用数据。
- [ ] RFC 0065 [应用内更新](docs/rfc/0065-in-app-updates.md)（应用内已实现；网站尚未发布更新信息，应用内安装在打包版本验证通过前保持关闭）。打包的预览版会检查新版本，在顶部栏和设置 → **通用**中安静地提示，并给出发布页面的链接。开启应用内安装后，只有你点了才会下载，并用两个来源校验；安装前会等所有工作结束、内容全部保存，然后退出应用并打开磁盘映像或安装程序。还没有更新功能的旧预览版需要最后一次手动安装。
- [x] RFC 0066 [渐进式 MCP 工具列表](docs/rfc/0066-progressive-mcp.md)。`studiod` 按适配器自动选择 MCP 列表模式（Codex、Claude 等原生延迟加载 CLI 默认 `wide`，保留全量原生检索并将超长 schema 压至 ≤ 5 KB；DeepSeek 等全量加载及未探测 CLI 默认 `c2` 极简核心与中英意图检索；Antigravity 以 `c2` 搭配 `eagerMcpServers` 保留自动审批），已通过 Codex 0.180 / `dsh` 0.4.0-rc.1 / `agy` 1.6.4 零模型 loopback 探针、12 轮真实 Codex pilot、6 轮真实 DeepSeek `dsh` pilot、每回合 Token/缓存用量采集及 `agent-eval/compare-modes.ts` 验证。设置 `VIS_MCP_MODE` 可全局覆写（`VIS_MCP_MODE=flat` 恢复完整列表）。
- [x] RFC 0067 [自定义插件](docs/rfc/0067-custom-plugins.md)。打开**设置 → 插件**，选择深色主题 **深海**，或在对话、画布和可调宽度的左侧边栏中显示 **输出速度**。两个插件默认都关闭。Codex 和 ACP 智能体可显示实时估算值。只有用量完整、计时可靠时才会显示单轮平均速度。Claude 的用时包含 SDK 启动时间。打开插件卡片即可选择显示哪些数据，也可以用一个 JSON 文件[编写本地插件](docs/plugins.md)。
- [x] RFC 0005 [Codex 和 Claude 的 `/compact`](docs/rfc/0005-agent-adapters-and-mcp.md#compacting-on-request-compact-2026-12-25)：会话变长时，在 Codex 或 Claude 会话里发送 `/compact` 即可压缩 Agent 的上下文，聊天记录和画布都会保留。过程中显示进度，可以随时停止，失败时会说明原因。
- [x] RFC 0005 [各 Agent 原生斜杠命令](docs/rfc/0005-agent-adapters-and-mcp.md#native-harness-slash-commands-2027-01-01)：各 Agent 适配器通过 `session.agentCommands` 公布自身安全的原生斜杠命令（覆盖 Codex、Claude Code 及 DeepSeek Harness、Antigravity、MiniMax Code、CodeBuddy 等 ACP Agent），自动过滤与宿主设置或安全边界冲突的命令，并在 `/` 菜单中与技能并列展示。
- [ ] 已知问题：Windows 上的测试稳定性和一些 UI 小问题，清单见 [docs/known-issues.md](docs/known-issues.md)
- [ ] 负载下的性能：Windows 上机器负载高时，单测和浏览器测试会超时（页面加载超过 5 秒、每个测试文件各自启动 studiod 和 Chrome）；浏览器 e2e 已改为同时跑 4 个文件，准备阶段的超时消失、总时长不变；下一步测量启动、首屏加载和单测并行度，并确认应用本身是否也会变慢
- [ ] 「释放」：空闲时关闭项目（RFC 0011 推迟）
- [ ] RFC 0046 [桌面应用](docs/rfc/0046-desktop-app.md)（步骤 a、b、c1、c2 已完成：运行前提、源码外壳、临时签名的 arm64 DMG 打包和独立的打包验收测试，以及随包附带的、从源码构建的 macOS LGPL ffmpeg 工具包；Windows x64 NSIS 打包沿用同一套暂存流程，随附在 GitHub Actions 上用相同锁定源码交叉编译的 LGPL ffmpeg；预览版以 GitHub 预发布版发布，从 0.2.0-preview.1 起两个系统共用一个版本号；最新版本见[试用桌面预览版](#试用桌面预览版)，手动触发的工作流可以构建两个安装包并备好发布草稿）：基于 Electron 的 macOS（Apple 芯片与 Intel）和 Windows 应用，自行启动 studiod，并在主进程内运行现有网页宿主，界面包不改；内置 LGPL 版 ffmpeg 和字幕字体，以书面说明提供单独托管的源码，在用户 PATH 之后向 Agent 提供内置 ffmpeg 后备，并从登录 shell 读取 PATH，从访达启动时也能找到 Agent 命令行。步骤：studiod 运行前提、外壳、打包、未签名预览版（Windows 自动更新，macOS 提示有新版本），最后是签名并公证的正式版

## 致谢

visCreative 的大部分开发是在 [Orca](https://github.com/stablyai/orca)（[onorca.dev](https://www.onorca.dev/)）里完成的。Orca 是一个开源的多 Agent 并行开发环境：Claude Code 负责设计与审阅，多个 Codex 执行者在各自的 worktree 里实现任务。开发在私有仓库中进行，再以合并后的快照发布到本仓库；快照包含 Claude 或 Codex 参与编写的改动时，会用 `Co-Authored-By` 署名它们。每天这样协作的体验，直接影响了本项目的工作项设计：协调者派发给执行者，消息回流到收件箱，经过人的审阅才算完成。感谢 Orca 团队。

画布基于 [React Flow](https://reactflow.dev)（MIT 许可）。界面里隐藏了它的署名角标，所以在这里致谢。

## 许可证

[MIT](LICENSE) © 2026 aliuda

## 第三方商标声明

Codex、OpenAI、Claude、Anthropic、DeepSeek、MiniMax、CodeBuddy、腾讯（Tencent）、Antigravity 和 Google 是其各自所有者的商标或注册商标。visCreative 使用这些产品标志仅用于识别对应的产品，不代表与其所有者存在任何认可、赞助或关联关系。
