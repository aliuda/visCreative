# 0020 · 界面打磨（第二批）：统一弹层与图标、卡片减框、节点按素材比例

状态：已实现（2026-10-30）

日期：2026-10-30

接续 [0019](0019-ui-polish-batch1.md)。改版前截图沿用 0019 改版后的 `/tmp/vis-ui-review/after/`。

## 背景

第一批解决了「吵」和「没有主色」。剩下的问题是「同一类东西长得不一样」：

- 8 个对话框用了 6 种遮罩（`#0008`、`#0009` 加模糊、`rgb(0 0 0 / 55%)`、`rgba(0,0,0,.5)`、`--vis-minimap-mask`、透明），有的弹出层也压暗了整页。
- 关闭按钮、展开箭头用文字字符（`×` `✕` `▾` `▸` `▶`），分散在 14 个组件里，大小和基线各不相同。
- 会话列表和看板卡片是框里套框，还有一个不表达任何状态的灰点。
- 生成结果写回已有节点时，节点不跟素材比例走：方形图片节点放进 16:9 的结果，靠 `object-fit: cover` 裁掉了一大块。

## 决定

### 1. 弹层分两类，样式统一

| 类 | 例子 | 遮罩 | 关闭 |
|---|---|---|---|
| 对话框（模态，要做决定或填表） | 设置、新建工作、新建项目、Skill 管理、确认删除、快捷键 | 统一 `--vis-scrim: rgb(0 0 0 / 55%)`，不加模糊 | 右上角关闭按钮、Esc、点遮罩（有未保存输入时点遮罩不关） |
| 浮层（非模态，看一眼就走） | 通知收件箱、今日用量、卡片菜单、项目菜单、@ 选择器 | 无遮罩，只有阴影 | Esc、点外面 |

- `ui-kit/theme.css` 新增 `--vis-scrim`，以及共享的 `dialog.vis-dialog` 外壳（圆角 12、`--vis-panel` 底、`--vis-shadow`、标题行 + 内容 + 底部按钮行，内边距 20/24）。各包删掉自己的 `::backdrop` 和外壳写法，只保留尺寸。
- 今日用量从对话框改成浮层（0019 已改成图标按钮，点开就近显示）。
- 出现动画只用透明度 120ms；`prefers-reduced-motion` 下没有动画。

### 2. 图标统一

`@vis/ui-kit` 新增 `icons.tsx`，里面是内联 SVG 组件，16px，`stroke: currentColor`，线宽 1.5：

- `CloseIcon`、`ChevronDownIcon`、`ChevronRightIcon`、`PlayIcon`；
- `RunningIcon`：顶栏「运行中」不再用播放三角（看起来像「点了开始播放」）；改成三点脉动或旋转弧线，运行数为 0 时是静止的灰色；
- `IconButton`：方形 28px，透明底，悬停时 `--vis-node` 底，必须传 `aria-label`（类型上强制）。

14 处文字字符全部换掉。e2e 按 `aria-label` 定位的不受影响；按字符定位的改成按 `aria-label` 定位。

### 3. 设置导航

设置左侧从平铺按钮改成分组列表：

- **通用**：语言、外观（占位，亮色主题以后做）、安全与额度（只有一项，不单独成组；维护者 2026-10-30 确认）；
- **生成服务**：各服务商，每项右侧有状态点（已配置是绿色，未配置是灰色）；
- **数据**：最近删除。

Revised 2026-12-29. The list grew with every service, and two pages showed the same limits. The sidebar now holds sections only and fits without scrolling. **Generation services** opens a list of services with their state in words; one service opens its own page with three cards, for basics and models, the key and connection test, and the proxy, and a way back. **Defaults and limits** replaces both limit pages, and Language and Appearance are rows of General. Each Save keeps its own scope: the configuration, one key, one proxy rule, one project's run limit. An unsaved proxy address stays with its service while the author looks elsewhere. A typed key or password is never kept on a hidden page, so leaving asks first. A deleted service can be restored until the configuration is saved. At 640 px and below the sections become one scrolling row.

当前项用 `--vis-accent-soft` 底和主色文字；分组标题是小号 `--vis-text-faint` 大写字母。

### 4. 卡片减框

- 会话列表项与看板卡片只保留一层：卡片本身有 `--vis-node` 底和细边框，内部元素不再各自加框。
- 删除会话列表与看板卡片上不表达状态的灰点。状态点只在有意义时出现：运行中（主色脉动）、需要处理（警告色）、出错（危险色）。
- 看板「已固定」区：去掉虚线大框，改成列顶的一行「已固定」小标题加卡片；没有固定项时整块不显示；拖动卡片时在列顶临时出现一条「拖到这里固定」的放置区，保留拖入固定的入口。

### 5. 节点按素材比例（后端）

素材写进已有节点时，由后端顺带调整节点尺寸。这样 Agent 和异步生成写回时都不会给用户插入撤销步骤（`canvas.apply` 只为 `actor.kind === 'user'` 记录撤销）。

- **触发**：
  - 生成结果交付到已有节点的 `main` 槽位（`deliverOutput` 的 slot 分支）；
  - 以 Agent 身份执行 `slot.setAsset`；
  - 用户自己执行 `slot.setAsset`，例如恢复历史版本。这时调整和换素材在同一个操作里，撤销时一起还原。
- 新建节点（上传、`new_node` 交付）已经按素材尺寸建，不变。`node.create` 带素材但没给 `h` 时，同样按素材比例算高度（实现时发现原来用的是默认尺寸，一并修正）。
- 默认尺寸里媒体节点的短边至少 80px：极窄或极扁的素材原来会建出几像素宽、点不中的节点，内容靠 `object-fit: cover` 裁切。
- **规则**：宽度不变，高度 = `round(w × height / width)`，并夹在 `[80, 4 × w]` 之间。只对图片、视频节点生效，音频和文本不变。素材缺宽高信息时不调整。比例已一致（高度差不超过 2px）时不写。
- **事件**：沿用 `node.updated`，`layoutRevision + 1`。和槽位写入在同一事务、同一 `operationId` 里，界面不用改就能收到新尺寸。
- **重叠**：变高后可能压住下面的节点。按 0016 的约定，Agent 写入时避开重叠，用户手动布局不受干预。这里只调整高度，不移动其他节点。框内成员变高时，沿用框自动撑大的现有逻辑。
- **协议**：方法签名不变，只改语义。`canvas.apply` 和 `generation` 的文档注释写明「写入媒体素材会把节点高度调整到素材比例」。Agent 提示词（`prompt.ts`）加一句，说明这件事不需要它再调 `node.layout`。
- 0019 的「按素材比例调整」菜单项保留，用于旧节点和用户手动拉过的节点。

**手动改过尺寸的节点**：维护者 2026-10-30 选定每次都调整。内容换了，框就跟着走，宽度保留。不新增「锁定尺寸」字段；想要别的高度，生成后再手动拉。

## 实现时的补充

- 点遮罩关闭：`WorkDialog` 增加 `hasUnsavedInput`，调用方传入「有输入或正在提交」的状态，为真时点遮罩不关。
- 收件箱和运行槽位用原生 popover，卡片菜单不再用 `showModal`。
- `IconButton` 的悬停提示是 `title ?? label`，保留调用方带快捷键的提示；`aria-label` 固定为 `label`。
- 设置里的「护栏」改名为「安全与额度」。
- 看板：去掉底部常驻的操作提示（拖动时出现的放置区和卡片菜单「移到…」已经说明）；列不再描边，只靠浅底色区分，拖动时的可放置 / 悬停状态仍显示边框。

## Amendment: undo and redo controls (2026-12-23)

Undo and redo had only keyboard shortcuts and said nothing when they worked. They now have buttons and a short notice.

- **Two histories, kept apart.** The canvas history lives on the server (`canvas.undo` / `canvas.redo`). The timeline editor undoes its own draft and never calls those methods.
- **Canvas:** two buttons in their own panel at the top left. They are always clickable, because the client cannot know whether anything is left. Roles that cannot edit a cloud project get no buttons. Canvas error messages start below the panel.
- **Timeline:** the first group of the toolbar. A button with nothing to do uses `aria-disabled`, not `disabled`, so the last undo keeps the keyboard focus. Both are off during a save conflict and while a read-only version is compared.
- **Notice:** "Undone" or "Redone" for 2.4 seconds, with one button for the way back. Quick steps replace the same notice. "Nothing to undo" has no button.
- **Order:** canvas steps run one at a time, so notices follow the results. The server's description of a step is always Chinese and is not shown.
- **Way back:** it does nothing after the project changed or the editor closed. On the timeline it also does nothing after a later edit. On the canvas, a later edit makes Redo answer "Nothing to redo", but Undo reverts that later edit.
- Local and cloud projects share `useCanvasHistory`. `Notice` has optional `action` and `durationMs`.

## Amendment: quiet surfaces (2026-12-29)

An audit compared the canvas and the dock with the refreshed Settings. The surface ladder, the accent and the text tokens of [RFC 0019](0019-ui-polish-batch1.md) stay as they are; this amendment removes boxes that the ladder already made unnecessary.

- **Controls at rest have no box; raised surfaces are micro-lit.** Buttons in the header, the dock and the session header are glyphs or words. Hover and the open or selected state bring a white fill, `--vis-fill-hover` (6%) or `--vis-fill-active` (10%), which lightens any surface. Bordered buttons stay for forms and dialogs and use a neutral top-edge highlight and subtle top-down gradient (`button`, `button.is-primary`) that dims on press. Floating islands (the creation dock, Undo/Redo, the zoom bar, node toolbars and the Organize proposal bar) use a micro-lit dark surface (`--vis-island`, `--vis-island-shadow`); their tool icons lift into a small key on hover (`--vis-key`) and sink on press (`--vis-key-pressed`), the toolbar divider is a carved groove, and the zoom bar uses inline SVG glyphs rather than punctuation.
- **Segmented switchers sit in a recessed track with one raised thumb.** The Canvas / Board switch (`--vis-track-floating`), the dock's Library / Sessions tabs (`--vis-track`) and the Library's tabs show the open tab as a micro-lit thumb (`--vis-thumb`, `--vis-thumb-shadow`) and resting tabs as text. The header's Library button is a glyph: the dock tab below it already says the name.
- **A session is a hairline-structured two-line row, not a boxed card.** Root families are separated by subtle hairlines (`border-top` / `border-bottom` in `--vis-border-chrome`) with no card frame at rest; hovering lifts a row with a micro-lit neutral gradient and pressing sinks it. Line 1 holds the status mark, title (`min-width: 72px`), unread badge (`--vis-fill-active`), and the age of the last activity (replaced by the `⋯` menu on hover/focus, and kept beside `⋯` on coarse-pointer touch screens). A colored dot keeps its meaning (running, needs you or failed); everything else is at rest and gets a gray ring that fills up with its status (to do, in progress, in review, done), so the row no longer says "In progress" and "Idle" at once. Line 2 (`.vis-unit-line`, aligned with the title edge) shows up to two Agent icons (`13px`) and either live activity, waiting or failure text, or at rest the Agent names (or `+N` overflow beyond two) paired with the status label in words. A third, fainter line (`.vis-unit-preview`) shows the last words of the conversation when there are any ([RFC 0009](0009-ui-spec.md#last-words-in-the-session-list-2026-12-29)). The status is also in the row's accessible name and the mark's tooltip. Children hang from under the parent row on a tree guide line turning into each child's title line (`--vis-unit-center: 21px`), and folded child previews use the same two-line layout. This replaces the card frames of section 4 for the session list; board cards keep theirs.
- **The process is one outline.** Thinking and tool calls sit on a single guide and differ by indentation only. References in a sent message are 36 px and show their source mark on hover.
- **The Library gives its height to media.** A kind with nothing in it is one line, categories have a row of their own that fades at an edge with more behind it and brings a category reached with the keyboard clear of the fade, and Organize with Agent is not a primary button.
- **Floating islands are opaque** and share one radius, `--vis-radius`. The organize suggestion lost its translucency: the build dropped its blur, so text from the cards showed through.
- **A floating dock does not bury the canvas controls.** Below 1040 px the open dock covers part of the canvas, which keeps its full width. `canvasUnderDock` works out what stays in view; the Team inbox stands between the two, so the dock covers that first. `RightDock` writes the covered width to `--vis-dock-inset` and names the layout steps in `data-canvas-room`: under 725 px in view the toolbar keeps its main tools and More, under 486 the zoom bar shortens, under 340 the groups stack along the left edge, under 220 More holds every tool, and under 160 the controls are hidden until the dock closes. Anything placed by script (card toolbars, the prompt panel, the **+** menu, the Organize overview) measures `.vis-canvas-visible` instead of the canvas.
- **A card's toolbar steps aside** during a drag, under a context menu and under a dialog. The **+** menu opens in the toolbar layer, above neighboring cards, and over its own card when there is no room beside it. Focus moves into it, returns to the **+** on Escape, and a press anywhere else closes it.

## 不做

- 亮色主题。
- 画布节点自动避让（整理功能已有）。

## 分工（按目录）

| worker | 范围 |
|---|---|
| core | `packages/canvas/core`、`packages/generation`（交付时调整尺寸）、`packages/workbench/*/src/prompt.ts` 的一句说明、单元测试 |
| ui-kit + workbench | `packages/ui-kit`（`--vis-scrim`、`vis-dialog`、`icons.tsx`、`IconButton`）先提交；然后是 `packages/workbench/ui`：对话框、关闭和箭头、会话列表、看板卡片、「已固定」区、运行中图标 |
| canvas + web | `packages/canvas/ui`、`apps/web`：对话框与图标替换、设置导航、今日用量改浮层、e2e。等 ui-kit 提交后合入 |

## 验收

- `pnpm check`、`pnpm build`、完整 e2e 连续两轮通过；不放宽断言。
- 新增单元测试：
  - 生成交付到方形图片节点后变成 16:9，且不产生撤销记录；
  - 用户恢复版本时尺寸随撤销一起还原；
  - 缺宽高或比例已一致时不写；
  - 高度夹在上下限之间。
- 新增 e2e：
  - 所有对话框的遮罩颜色一致；
  - 收件箱打开时页面没有遮罩；
  - 设置导航按分组显示；
  - 方形节点生成 16:9 结果后节点高度变化。
- `grep` 确认 tsx 里不再有 `×` `✕` `▾` `▸` `▶` 字符。
- 中文截图与 `/tmp/vis-ui-review/after/` 逐张对照，交维护者过目。
