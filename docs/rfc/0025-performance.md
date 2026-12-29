# 0025 · 性能修复第一版：大画布渲染与 studiod 空闲开销

状态：已实现（2026-11-02）

日期：2026-11-01

依据 P1 测量报告（仓库外 `F:/workspace/perf-p1/P1-report.md`，脚本可重跑）。

## 背景

P1 只做测量，结论：

- **画布在 300 到 400 个节点之间卡死。** 300 个节点时平移和拖动都还流畅（103 / 136 FPS）；400、500、1000 个节点各测 5 次，全部卡死，浏览器连基本查询都不响应。500 个节点打开后的前 10 秒里，主线程几乎一直满载：react-markdown 占 45%（`CanvasView.tsx:996`），其余是 React 根节点更新和 React Flow 的尺寸回调。后端不是瓶颈：1000 个节点时 `canvas.get` 只要 18 ms。
- **studiod 空闲时也在消耗 CPU。** 不做任何操作、打开 3 个项目时，每分钟耗 2.9 秒 CPU，约占一个核的 5%。来源是三个每 100 ms 一次的轮询：`gateway.ts:626` 的 flushEvents（每次都重建收件箱和执行槽视图）、`script-batches.ts:350`（每个项目一个 pump）、`generation/src/service.ts:129`。
- **分镜表改一格，会发出约 110 KB 的 `slot.revised`。** 原因是事件里带了整份文档。延迟目前还能接受，这一项留到后续 RFC，因为要改协议。

## 目标与验收指标

用 P1 的测试数据（文本和图片各占一半，文本约 280 字）、P1 的脚本，在本机（20 线程、16 GB）上用普通终端测量：

| 指标 | 现在 | 目标 |
|---|---|---|
| 1000 个节点：打开到可交互 | 卡死 | ≤ 3 s |
| 1000 个节点：平移 / 拖动帧率（requestAnimationFrame 中位数） | 卡死 | ≥ 50 FPS |
| 1000 个节点：打开 5 秒后，10 秒内没有任何操作 | 主线程满载 | 没有超过 50 ms 的长任务，主线程 CPU < 10% |
| 300 个节点：平移 / 拖动 | 103 / 136 FPS | 不低于现在 |
| 空闲 studiod，打开 3 个项目，60 秒 | 2.9 s CPU | ≤ 0.5 s CPU |

功能和交互保持不变：Markdown 显示、双击编辑、选中、多选拖动、画框、连线、节点工具栏、整理画布都要照常工作。现有的 e2e 不改断言、全部通过。

## 不做

- 分镜表事件只携带改动的行（要改协议，留给后续 RFC）。
- 分镜编辑器内部的优化。
- 测试本身的超时和并行度（已经单独处理过：e2e 现在 4 个 worker）。

## 决定

### 1. 画布渲染（`packages/canvas/ui`）

按顺序做，每做完一步就用 P1 脚本复测一次，指标达到就停下：

1. **先找到持续重渲染的原因。** 现在画布没有任何操作时主线程也一直在忙，很可能是 React Flow 测量节点尺寸 → 写回 state → 又触发全部节点重渲染，形成回环。先用 trace 确认，再从根上断开，不要靠防抖掩盖。
2. **节点只在自己的数据变化时重渲染。**
   - `toFlowNode` 对未变化的节点复用上一次的对象（按 NodeView 引用、布局、选中状态、装饰比较）。
   - 节点组件用 `memo` 包起来。
   - 节点通过 context 读取的东西，拆成稳定的 actions 和会变的状态，避免任何一处变化都让全部节点重渲染。
   - 拖动时只替换被拖动的那些节点对象。
   - 连线只在节点的输入关系或选中状态变化时重算。
3. **Markdown 按正文缓存。** 同一段正文只解析一次。缓存可以按正文做 memo，也可以用一个容量有限的 LRU。正文不变时，重渲染不能再次解析 Markdown。
4. **缩小时降级显示。** 缩放低于某个阈值（实现时测量后确定，大约 0.4）时，文本节点只显示截断后的纯文本，不渲染 Markdown；放大后恢复。这一步不能让节点尺寸发生变化。
5. **只渲染视口内的节点**，即 React Flow 的 `onlyRenderVisibleElements`。前四步做完仍达不到指标时才启用。启用前要验证画框、连线、小地图和「整理画布」都正常。

### 2. studiod 空闲循环（`services/studiod`）

维护者 2026-11-01 确认：一起做，用保守的改法，不改成写入处逐一通知（漏一处界面就不刷新）。

- **flushEvents 保留定时器，先做便宜检查。** 每次 tick 先比较一个很便宜的变化信号（例如各已打开项目的事件 seq、全局库的变化、执行槽队列的版本、SQLite `PRAGMA data_version`），全部没变就直接返回，不重建收件箱、执行槽视图和工作卡片；有变化时行为和现在完全一样。信号必须覆盖现在所有会让输出变化的来源，包括连接与订阅的增减、槽位排队；拿不准的来源宁可当作有变化。
- **script batch 的 pump 按需运行。** 没有活动批次（pending_approval / running / paused）时停止定时器；批次发起、批准、拒绝、取消、恢复、生成任务状态变化和启动恢复时唤醒。审批过期仍要按时发生：有 pending_approval 批次时按最近的过期时间安排唤醒。
- **生成服务不动。** 它已按到期时间调度，空闲时每秒只醒一次。
- 行为不变：事件顺序、按 seq 去重、过期、重启后的恢复都和现在一样。现有测试全部通过；补测试验证空闲时 tick 不做重建、没有活动批次时 pump 不再安排定时器、有变化时照常推送。

## 实施拆分

两个 worker 并行。目录不重叠，都不改协议：

- **C1 画布**：`packages/canvas/ui`；如果确实需要，也可以改 `apps/web/src/client` 的 store。
- **C2 studiod 空闲**：`services/studiod`（`packages/generation` 只在确有必要时改）。

两个 worker 都把 P1 的测量脚本复制到自己 worktree 的 `artifacts/perf/` 下，报告里写清改动前后的数字。最终数字由协调者在空闲的机器上用普通终端复测。合并前按惯例跑 code-review medium，再跑 check、build 和两轮完整 e2e。

## First-measurement handle retention (2026-11-13)

Generation updates exposed a gap before the first React Flow dimensions callback reaches controlled node state. A node could already have measured handles internally while its controlled copy still omitted `measured`. An intervening content or decoration update then made React Flow clear the handle cache as a reinitialization; acknowledging dimensions afterward left a measured node without handles or an edge path. The browser already had the delivered asset, provenance and source edge. Viewport culling is disabled, and neither a canvas reread nor an animation was pending. Increasing an edge wait to ten seconds did not repair the missing handles.

`toFlowNode` now initializes an empty measurement record on creation and preserves it through content, decoration, selection and layout updates. React Flow remains responsible for filling its width and height. Handles stay unconditional. A deterministic browser regression holds dimension callbacks, reconciles a content update, then acknowledges the dimensions; cached handles and the exact relation-edge count must survive. The generation and manual-render e2e assertions retain their original waits.

## 实现时的补充（C1）

- `toFlowNode` 原先丢弃 `measured`，使 React Flow 清除连线端点缓存并重新注册 ResizeObserver；300 节点诊断中约 17 秒出现 23,702 次观察注册，尺寸始终未变。现在复用未变节点并保留测量结果，选择和拖动只替换变化的节点。
- 节点使用各自稳定的渲染快照；历史记录（包括时间线）按槽位独立订阅，并按该节点的 view 对象核对版本，新属性首次渲染就能读取对应历史，其他节点更新不会失效此节点的历史版本。动作回调在项目内稳定，会话选项和模型操作列表独立订阅；隐藏的工具栏不再订阅视口。连线按输入、来源、端点方向、选中状态和语言复用旧对象，不再序列化全部关系与布局。
- Markdown 仍由 React 组件渲染，使用 unified 公共 parser/run 插件钩子缓存转换后的 HAST（512 条 LRU）；重复挂载不再解析、执行 remark/rehype 转换或复制语法树，不调用 react-markdown 的组件实现函数。缩放低于 0.4 时显示最多 160 字符的摘要，保留占位符、比较表达式、文件名、代码原文和裸双反引号，节点尺寸和完整编辑内容保持不变。未启用视口裁剪。 (note 2026-11-09: the zoomed-out card shows a title — the node title, else a leading heading — above the summary, both sized by `1/zoom` so they stay readable on screen; the word-count bar is hidden. Card dimensions are unchanged. Superseded 2026-12-23: the summary now starts below 0.70 and the word-count bar still hides below 0.40; see "Readable zoom levels" below.)
- 复测沿用 P1 脚本、文本/图片各半的节点（320×240、文本约 280 字），浏览器视口 1600×1000、deviceScaleFactor 2；统计打开到首节点可见、3 秒平移/拖动的 rAF 帧率。P1 原始基线：300 节点打开约 773 ms、平移/拖动 103.33/135.79 FPS；1000 节点全部 5 次交互采样卡死。
- 2026-11-02 首轮代码审查修复后的 5 轮原脚本确认中位数：300 节点打开 395 ms、平移/拖动 169.50/170.13 FPS；1000 节点打开 779 ms、平移/拖动 69.57/165.31 FPS。1000 节点单次最慢打开 821 ms、平移最低 65.65 FPS，所有节点仍挂载，全部手势确实移动目标。
- 首轮空闲测量在打开后等待 5 秒，再观察 10 秒：300/1000 节点均无超过 50 ms 的任务、无尺寸回调、无浏览器错误，主线程任务占比分别约 0.13%/1.16%。占比来自 CDP TaskDuration 增量除以观察时长，是主线程活动代理值。
- 第二轮审查移除了边界 layout effect 内的 setState：现在直接提供本次渲染的不可变快照，不保留旧子树、不额外提交，也不遍历通知全部节点。每节点快照只保留相关编号、装饰、历史版本和选择状态；画框的运行标记按节点/装饰预计算，再读取布尔值。Profiler 回归测试验证一次更新仅提交一次，连续 120 次更新共 120 次提交且属性/选择值始终对应；旧边界会多提交，独立小测试未稳定复现生产环境的 React 185。
- 回调绑定和装饰/连线复用基线的 ref 写入移至 layout effect；挂起并丢弃渲染的测试验证未提交的绑定不会污染旧回调。装饰值统一递归比较普通对象和数组，覆盖嵌套字段相等和变化。
- 加速后暴露了「适应画布」后快速连续缩放的动画竞争：按钮现在按目标视口累计缩放，保留动画并遵循减少动态效果设置；原有提示词面板位置断言保持不变。
- 首轮性能复测的两次拖动未移动失败（其中一次捕获 React 185）保留为历史证据，不能归因于负载。第二轮审查修复了可确定复现的嵌套提交和未提交回调污染；全局历史 context 的中间方案曾使 1000 节点平移降至 16.76 FPS，因此改用按节点版本核对的稀疏订阅，诊断样本恢复至 68.42 FPS。最终仍由协调者在空闲机器普通终端复核。
- 第二轮审查最终各 5 轮：300 节点打开中位数/最大值 384.74/403.80 ms，平移中位数/最低值 169.40/169.18 FPS，拖动 170.11/170.07 FPS；1000 节点对应 810.87/833.29 ms、68.89/67.65 FPS、164.73/163.25 FPS。十次采样均验证平移与拖动目标实际移动，所有节点仍挂载，浏览器错误、console error、React 错误和无效拖动均为零。测量沿用 P1 夹具与手势，仅增加成功样本错误记录和拖动结束后 100 ms 错误观察。
- 第二轮最终代码的 `check`（1724 通过、14 跳过）、`build` 和构建后连续两轮完整 e2e 通过（每轮 171 通过、1 跳过，90.89/91.67 秒），无需单例重跑，未放宽断言。
- 第二轮最终空闲测量沿用等待 5 秒、观察 10 秒：300/1000 节点的主线程任务占比为 0.12%/0.78%，均无超过 50 ms 的任务、尺寸回调或浏览器错误；仍为 CDP TaskDuration 代理值。
- 第三轮审查把节点选择移到独立的小门面：context 更新只计算节点的浅层切片，未变切片复用 React 子树，只有变化的节点进入 `CanvasNode` 并构造局部 Map；React Flow 稍后同步的旧 `data` 不再触发重复内容渲染。删除节点时直接返回空子树，不再暂用旧 view。
- 历史记录不再从画布 layout effect 发布。普通属性路径同时携带节点与历史快照，memo 包含 `histories`；网页端直接订阅已经发布的 `SpaceConnection` 状态，每槽位读取自身数组，节点版本不匹配时保留 getter 上次返回的历史，直到对应 React 属性到达。这样不再读取被动 effect 写入的 `committed` ref，也不需要挂载后不更新的画布 store 或 `renderVersionState`。
- 历史 context 广播到全部选择门面的中间方案仍使 1000 节点平移降到 14–22 FPS，因此网页端使用现有客户端订阅源；不新增协议、服务通知或提交阶段发布。选中节点的未读标记直接按选中状态计算，更新已读基线不再额外刷新自身，历史响应只提交一次。
- 文本保存所读的最新版本 ref 改在 layout effect 更新；切分面板直接调用当前已提交事件闭包的分析函数。保留的动作绑定 ref 仅供事件与被动 effect 使用；检查了本地子组件及 React Flow 的选择通知路径，没有子 layout effect 直接调用这些回调，并在赋值处写明约束。
- 第三轮回归直接挂载 24 节点真实画布：单节点装饰与任务进度各只渲染该节点一次，选择切换只影响新旧选择节点，历史更新仅影响自身；网页订阅路径连选择门面也只唤醒该节点。两种历史路径连续 120 次更新均为 120 次非嵌套提交，挂起渲染不会污染文本版本或分析回调。原快照 store 的实现测试替换为真实组件行为与历史数组身份/节点版本测试，未放宽原有产品断言。
- 第三轮原终点检测的 5 轮中有两次 1000 节点拖动终点与起点相同，原数据完整保留；另 10 轮诊断复现四次相同判断失败，但每次实际记录了 94–97 次连续目标变换，说明节点移动后沿闭合轨迹回到了起点。协调者批准只修正临时测量脚本：观察手势期间目标的 transform，并另外保留终点比较；P1 原脚本、坐标、时长、FPS 采样和失败数据不变。独立浏览器检查验证不动及仅尺寸变化仍判无效，真实移动后返回起点则判有效，未修改产品行为来绕过测量。
- 第三轮最终各 5 轮：300 节点打开中位数/最大值 391.57/403.18 ms，平移中位数/最低值 169.27/169.11 FPS，拖动 170.13/169.80 FPS；1000 节点对应 782.32/791.16 ms、72.01/68.28 FPS、164.93/164.73 FPS。十次采样均保留全部节点并实际移动手势目标，React、浏览器和 console 错误及无效拖动均为零；其中一次 300 节点拖动终点返回原位，但观察到 100 次目标样式变化。
- 第三轮最终 `check`（1723 通过、14 跳过）、`build`、构建后连续两轮完整 e2e（每轮 174 通过、1 跳过，91.17/90.93 秒）均通过，无需重跑单例。打开后等待 5 秒、观察 10 秒的最终空闲测量中，300/1000 节点主线程任务占比均约 0.006%，均无超过 50 ms 的任务、尺寸回调或浏览器错误；占比仍为 CDP TaskDuration 代理值，最终由协调者在空闲机器普通终端复核。
- 合并前最后一轮 review 留下的已知问题（不影响正确性，后续性能迭代处理）：节点外的 NodePreview / Lightbox 仍在每次画布 context 变化时重渲染；每个媒体和时间线节点各自订阅一次客户端连接，任何连接更新都会唤醒约 N 个监听器（应改为画布级订阅、按槽位分发）；选择器闸门每次 context 变化仍为每个节点分配一个切片对象再做浅比较；useNodeVersions 仍在渲染期间写 ref；回调绑定在 layout effect 中更新，只靠注释约定子组件不在 layout effect 里调用它们；useCanvasSelector 的依赖参数已不起作用；histories prop 与 historySource 两条历史路径并存（prop 只用于独立渲染和 e2e）。
- 2026-11-02 将 `origin/main` 的 RFC 0024b/0024c（`d14d0f7`）合入 C1，仅处理集成：时间线编辑器的 `suspended` 经画布和节点快照传递，键盘隔离与选中状态保持主线行为；波形 `onPreview`、分镜组装和编辑器打开动作接入稳定回调，时间线历史仍按槽位读取。保留两边测试，补充相同挂起值不重复渲染及未提交时间线回调不污染当前绑定的回归检查；既有性能限制不在本次扩展修复。
- 主线集成后的 `check`（1837 通过、14 跳过）、`build` 和构建后连续两轮完整 e2e（均为 185 通过、1 跳过，93.67/94.08 秒，包含时间线编辑及分镜组装）通过，无需单例重跑。1000 节点单次确认：打开 777.97 ms、平移 70.95 FPS、拖动 164.59 FPS，全部节点挂载，浏览器和 console/React 错误均为零；沿用已批准的手势中 transform 观察，拖动有 94 次样式变化且终点返回原位。该次为共享机器的集成确认，不替代前述五轮及空闲窗口测量。

## 实现时的补充（C2）

- gateway 保留 100 ms 轮询；用各数据库的 `total_changes()` 和 `data_version` 同时覆盖本连接与外部连接写入，并检查连接/订阅版本、项目实例集合、跨日和工作卡片活动节流的到期时间。完整 flush 成功后才提交其执行前的版本快照，任一部分失败则保留待重试状态。跨日判断和工作卡片活动节流均使用 WorkService 同一个注入时钟。
- 第四轮复审恢复整个 flush 的单一异常隔离与全局退避，移除按阶段、项目及连接的失败映射和每连接收件箱/槽位快照，复用原收件箱汇总逻辑。重试期限使用单调时钟 `performance.now()`，间隔从 100 ms 倍增至 1 秒，完整成功后重置；退避期间的 RPC 只记录待执行的强制 flush，到期后补做，不按 RPC 频率重试。失败时保留原工作卡片活动期限，错误键仅保留最后一个；错误键转换和日志异常均被隔离，不能逸出定时器或 RPC 完成回调。
- 已知限制：持续失败的项目或连接会暂停所有项目和连接的推送，直到故障恢复；main 上同类故障会导致 studiod 崩溃。按项目隔离留待后续工作，本 RFC 不实现。
- script batch 仅在有 pending_approval / running 批次时安排下一次 pump；这些批次仍按 100 ms 保守轮询生成任务、媒体任务与脚本变更，审批临近过期时取更早的期限。paused 没有定时过期或自动恢复，等待显式 resume 唤醒；批准、拒绝、取消、恢复和启动恢复均重新安排调度，R3 的条件写入不变。
- pump 返回是否仍需轮询及最近审批期限，正常完成后不再扫描一次状态；异步等待期间的操作使快照失效时才重新读取，并保留立即唤醒请求。pump 或调度查询出错均记录错误；若等待期间收到立即唤醒请求，安排 0 ms 重试并消费该标志，否则安排 100 ms 重试。
- 便宜检查仍需读取已打开项目；其删除恢复记录也按全局库变化信号缓存，避免每次检查重复解码。gateway 和删除恢复共用 studiod 内的版本探针，每个连接复用语句；事务中不返回可缓存令牌，回滚不会留下未提交的删除状态；生成服务不改。
- 本 worker 环境下，使用未修改的 P1 `app.mjs idle` 脚本、Windows 进程 TotalProcessorTime 差值，3 个打开项目、每次约 60 秒、各跑 5 次：改前 CPU 中位数 6.672 秒，首轮改后 0.344 秒，复审修复后 0.266 秒（109.375 / 296.875 / 265.625 / 312.500 / 203.125 ms，5 次均低于 0.5 秒）。复审最终测量在 check/build 与两轮 e2e 结束后进行；后台负载和缓存未受控，最终仍由协调者在空闲机器复测。
- 复审后最终 `pnpm check`（1726 个测试通过）和 build 通过；完整浏览器 e2e 连续两轮通过（每轮 18 个文件、169 个测试通过、1 个跳过，91.80 / 89.53 秒）。协调者确认会话切换用例在 main 也有竞态，授权在首次发送后增加 composer 清空的条件等待；现有断言、超时和并行度不改。
- 第二轮复审补齐 flush 异常隔离、退避及日志去重、统一活动节流时钟和失败 pump 的立即唤醒回归测试；最终 `pnpm check`（1732 个测试通过）及 build 通过，完整 e2e 连续两轮通过（各 169 个通过、1 个跳过，92.02 / 89.11 秒）。验证结束后沿用上述方法测量 5 次，CPU 为 250.000 / 312.500 / 218.750 / 171.875 / 234.375 ms，中位数 0.234 秒，均低于 0.5 秒；仍需协调者在空闲机器复测。
- 第三轮复审的回归测试在旧 gateway 上重现 9 个失败，并恢复普通调度失败时 99 ms / 1 ms 的等待断言；最终 `pnpm check`（1742 个测试通过）和 build 通过，完整 e2e 连续两轮通过（各 169 个通过、1 个跳过，93.45 / 90.76 秒）。验证结束后同法测量 5 次，CPU 为 328.125 / 406.250 / 171.875 / 171.875 / 125.000 ms，中位数 0.172 秒，均低于 0.5 秒；后台负载仍未受控，由协调者在空闲机器复测。
- 第四轮复审的回归测试在 8095dc3 上重现 6 个失败及 1 个未处理的 RPC 拒绝，在第三轮实现上重现 4 个失败及 1 个未处理的 RPC 拒绝；恢复全局退避后，聚焦测试 67 个通过，完整 `pnpm check`（1741 个测试通过）和 build 通过，完整 e2e 连续两轮通过（各 169 个通过、1 个跳过，91.45 / 89.22 秒）。验证结束后同法测量 5 次，CPU 为 62.500 / 140.625 / 125.000 / 140.625 / 250.000 ms，中位数 0.141 秒，均低于 0.5 秒；本轮修改前另测 1 次为 281.250 ms，第三轮 5 次中位数为 171.875 ms，后台负载仍未受控，由协调者在空闲机器复测。
- 合并前 review 留下的小问题（不影响正确性，后续再处理）：退避期间欠下的强制推送要等下一次定时 tick 才补发，eventPollMs 大于退避时延迟会更长；推送中途失败时，已经发出的收件箱和执行槽通知会在重试时重复发送（幂等）；错误去重只记最后一条，交替出现的错误每次重试都会记日志（最多每秒一次）。

## Media previews on canvas cards (2026-12-18)

Live profiling of a real project (77 cards: 26 images including a 13,500×6,750 original and twelve 4080×2296 ones, 24 videos, 11 timelines, 13 texts) found pan and drag at 9–10 FPS. Image cards drew the original asset, so Chromium kept decoding a 91 MP image (170–211 ms per decode) and the compositor spent 14 of 15.8 seconds of a drag in `WaitForCommitCompletion`. Swapping that one image for a 960×480 preview restored 60 FPS.

- **Card images.** Image cards, version strips and the image first clip of a timeline card draw the cached `media.preview` thumbnail (at most 960 px on the long side). Only the main image of an image card upgrades: it switches to the original when a preview pixel would cover more than one device pixel (`max(w / previewWidth, h / previewHeight) × zoom × devicePixelRatio > 1`, using the preview's loaded size) and switches back below 0.8; only that boolean is subscribed, so pan and zoom frames that cross no threshold render nothing. If that upgraded original fails to load, the card returns to its loaded preview and stops upgrading for that preview and original. Version strip thumbnails and timeline stills always stay on the cached preview. Any preview that fails to load falls back to the original once. The full preview, download, media operations and exports keep the original. Hosts without previews (`thumbnailUrl` absent, or cloud projects without stored previews) keep drawing the original.
- **Alpha.** Thumbnails of images that can be transparent (alpha pixel formats and palettes) are PNGs that keep their alpha; other images and video posters stay JPEGs (alpha video posters keep their checkerboard). They are cached under a new `thumbnail` key, so the checkerboard JPEGs cached under the poster key are never served for them. The web host sends `image/png` for a cached `.png`. The `media.preview` contract is unchanged.
- **Orientation.** ffmpeg autorotates a still before scaling it, and a JPEG's EXIF orientation shows up only on its decoded first frame, so still-image thumbnails probe the first frame too (`-read_intervals %+#1`, `frame_side_data=rotation`, as the import probe does) and are sized upright: a portrait phone photo stored as 1280×960 with orientation 6 gets a 720×960 thumbnail. The thumbnail key carries its own version (`THUMBNAIL_VERSION`), bumped for this fix, so stale landscape thumbnails from earlier builds are never served while waveforms, filmstrips and posters stay cached.
- **Timeline cards** no longer subscribe to the viewport; only the selected toolbar reads zoom. Track layout, duration and clip counts are computed once per document, and node lookups use one shared index.
- **Selection.** The canvas selection lives in a small store outside App's state, so outside collaborative projects a click renders only the @ list. In collaborative projects App subscribes to the selection to feed the comments panel, so a click still renders App there. The script setting picker callback is stable, so App renders no longer render the memoized canvas.

Measured with `apps/web/perf/canvas-media.perf.ts` (`pnpm --filter @vis/web perf canvas-media`; synthetic 91 MP and 4K images, a transparent PNG, video posters and timelines; viewport 1600×1000 at device scale 2; Apple silicon with an integrated GPU). Before uses the 2026-12-17 client after viewport culling and before tiered image previews, with the same host and data:

| Scenario | Before: FPS, long tasks, commit wait | After |
|---|---|---|
| Drag-pan, fitted | 8.0 FPS, 180 long tasks, 38.2 s | 59.4 FPS, 0, 15 ms |
| Fast pan, fitted | 8.3 FPS, 119, 24.5 s | 60.0 FPS, 0, 9 ms |
| Drag the 91 MP card | 13.0 FPS, 63, 18.2 s | 60.0 FPS, 0, 8 ms |
| Select 8 cards in turn | 32.0 FPS, 5, 0.9 s | 60.0 FPS, 0, 1 ms |
| Pan at 400% over the 91 MP original | 6.9 FPS, 120, 26.2 s | 60.0 FPS, 0, 9 ms |

Image decodes over 100 ms fell from 358 to 0 in the fitted drag-pan. Fast zoom into the 91 MP card still decodes the original a few times while it crosses the threshold (4 decodes over 100 ms, at most about 156 ms, off the main thread; 60 FPS and no long tasks).

## Thumbnails in the Library (2026-12-23)

Dragging the edge of the right dock with the Library open ran at about 20 FPS in a photo project and stopped for up to 283 ms at a time. The section above moved canvas cards to cached previews, but the Library's image cards still drew the originals. Each new dock width changes the size of every card, so Chromium decoded the visible 9 MP photos again for frame after frame while the main thread waited for the commit. Scripts, layout and React were a small part of it.

- **Image cards** in the Media tab draw the same `media.preview` thumbnail as the canvas, through the optional `MediaHost.thumbnailUrl`. A card is far smaller than 960 px, so it never upgrades to the original. A thumbnail that fails to load is replaced by the original once. Video cards keep their posters; the detail view, version links and drag to canvas keep the original asset.
- **Hosts without thumbnails** (`thumbnailUrl` absent, or cloud projects without stored previews) keep drawing the original.
- The drag itself is unchanged: the panel still follows the pointer live and its grid reflows on the way.

Measured with `apps/web/perf/library-dock.perf.ts` (`pnpm --filter @vis/web perf library-dock`): 28 images, most of them 2296×4080 or 4080×2296, 43 videos and 2 sounds, all on the canvas too; viewport 2048×1192 at device scale 2; Apple M5 Pro, headless Chrome with the GPU. The pointer sweeps the dock between 320 and 560 px three times in 4.8 s and never waits for the page. Ranges are over six runs in two browser sessions; the last two rows come from one traced run each.

| | Before | After |
|---|---|---|
| Average FPS | 18.3 to 28.6 | 60.0 |
| Slowest half second | 5.9 to 10.0 FPS | 60.0 FPS |
| p95 frame | 150 to 200 ms | 16.8 ms |
| Longest frame | 283 ms | 16.8 ms |
| Long tasks per drag | 16 to 23, 3.1 to 4.0 s | 0 |
| Main thread waiting for commits | 3.5 s | 34 ms |
| Image decodes | 980, 4.4 s | 0 |

## Readable zoom levels (2026-12-23)

At 43%, a common fit zoom, a 14 px frame title was 6 px on screen, a card title under 5 px, and text cards still drew full Markdown at about 5 px. This replaces the single 0.4 threshold of decision 1.4. The rules live in `packages/canvas/ui/src/canvas-detail.ts`.

| What | Rule |
|---|---|
| Text cards show title and summary (`is-text-summary`) | from below 0.70 until the zoom is back at 0.73 |
| Word-count bar with **Open writing page**, source-copy strip (`is-low-detail`) | hidden below 0.40, as before |
| Frame title | held at 12 px, or up to 9% more, on screen below zoom 12/14 (about 0.857) |
| Card title, generation state and version count | held at 11 px, or up to 9% more, on screen below zoom 1 |
| Dimensions and duration above a card | hidden while the card is under 140 px wide on screen |

- **Two thresholds.** The bar stays above 0.40 because it holds the only visible button that opens the writing page.
- **One state per canvas.** The gap between 0.70 and 0.73 needs memory. `useCanvasDetail` keeps it once and text cards read it from context; cards that each kept their own would disagree after being unmounted off screen. Crossing a threshold renders the canvas once; other zoom ticks do not render it.
- **No renders for scaling.** Frame headers used to render on every zoom tick below 0.35. Headers, card labels and summary bodies now read `--vis-zoom`, which `zoom-scale.ts` writes only on those elements, only where they scale, and floors at 0.2. Below that floor titles shrink with the canvas.
- **Steps, not every frame.** `--vis-zoom` takes the next eighth of an octave below the zoom (`zoomStep`), so text is never smaller than its target. Following the zoom exactly lays out the text of every visible card on each frame of a pinch: with 400 text cards and a CPU slowed 4 times, zooming between 69% and 45% used 28 to 38% more main-thread time than before this section and lost 8 to 10% of the frames. In steps it uses about 20% less than before.
- **Room above.** Headers and labels grow up from their bottom left corner and never get wider than their frame or card. They give up spare height as they grow. A label stays inside a 40 px gap (canvas units, the smallest that automatic placement leaves) down to zoom 0.42, and inside the 80 px gap of Organize canvas down to 0.2. A header rises at most 40 px above its frame down to zoom 0.23, and at most 53 px below that. Closer to 0.2, a label shown over a 40 px gap covers up to 8 screen px of the card above.
- **Zoomed in too (2026-12-29).** Above 100% card labels, the **+** handles and connection lines also keep their size on screen, so only the work grows. Connection lines keep their width below 100% as well: at 25% a 1 px line was a quarter of a pixel. React Flow's edge layer reads the same stepped `--vis-zoom`; `vector-effect: non-scaling-stroke` does nothing here, because the canvas is scaled by a CSS transform outside the SVG.
- Card titles still appear only on hover, selection or focus. Card size, `layoutRevision` and editing do not change, and nothing animates at a switch.

`apps/web/e2e/canvas-zoom-text.e2e.ts` checks these on screen at zoom 0.20, 0.43, 0.69, 0.72, 0.85 and 1.00. The performance reports above predate this change.
