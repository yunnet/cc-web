# 会话状态图标 + 手动休眠 — 设计（2026-11-20）

状态：已批准（2026-11-20 用户批准 5 项决定 + 唤醒策略；同日按 builder 审查修订）。讨论见会话（2026-11-19/20）：两层状态模型分析 → 图标补全 → 尺寸统一 → 手动休眠。

## 意图（为什么）

用户在用 cc-web 管理多任务时发现三个问题：

1. **进程层状态在任务行上没有视觉区分**。两层状态模型里，第二层（工作中旋转球 / 完成 ✓ / 待批准琥珀）都有标记；第一层进程状态（未启动 / 休眠 / 已退出 / 已停止）全是同一种圆点（TAB-13 只有 绿脉冲/蓝呼吸/红 三种）。后台任务被服务端休眠后，不点开终端根本不知道——终端里那行灰色 `[Hibernated]` 只有正在看的人能读到。
2. **完成 ✓ 被裁切**：`✓` 以 `font-size: calc(12px × ui-scale)` 画在写死 10px 的框里（`style.css:4629` 一带），字符比框宽，左右溢出；状态图标是 `.tab-content`（`overflow: hidden`）最左元素，左溢出被齐边裁掉。`ui-scale` 调大后裁得更多（字随缩放、框不随）。
3. **旋转球（10px）小于字号（12px）**，用户要求至少与字体一致（2026-11-20：「旋转球是不是可以大点，至少和字体大小一致」）。

另外：**目前 UI 没有任何手动停止类入口**（WS 协议有 `stop` 但无控件发送它）。用户要手动休眠以省内存——实测（2026-11-07）每个常驻 Claude ≈ 1.3 GB（11 任务 = 209 进程 / 14 GB）；休眠立即释放，代价是恢复 2.4–4.2 s + prompt cache 失效 + MCP 冷启动。几小时不碰的任务、跑大构建前、内存吃紧时值得手动休眠。

## 目标

1. `docs/session-states.md`（中文）：两层状态模型参考文档——状态表、流转图、判别字段/消息、图标对照、休眠策略与环境变量、手动休眠。
2. **状态图标体系统一**：`.tab-status` 框统一为 `calc(12px × ui-scale)`（= 字号）；旋转球放大占满框；✓ 不再裁切；新增三个进程层图标：休眠月牙、已停止电源符、未启动空心圆。
3. **手动休眠**：任务右键菜单 `Hibernate` 项 → 服务端复用 `hibernateClaude`（reason `manual`），终端灰字、tab 月牙标记、聚焦恢复，与自动休眠完全一致。

## 非目标 / 反目标

- 不改休眠策略本身（阈值、扫描、豁免规则都不动）。
- 已退出（/exit、崩溃）与已停止**合并**为一个 ⏻ 图标（用户 2026-11-20 定：「合并吧」）。
- 不加 Stop 菜单项（这次只做休眠；Stop 语义以后单独议）。
- 侧栏收起轨道的空间徽标（SPACE-17）不动；`.crumb-dot` 只补新状态配色。
- 不删/不改弱任何现有功能（FEATURES.md 规则）；重写 TAB-13 描述属于措辞更新，gate 脚本会打印但不阻塞。

## 约束

- 新入口（菜单项）必须**同 commit** 写入 FEATURES.md；`test/features.test.js` 经 feature-surfaces 校验 JS-built controls。
- 图标实现沿用 **data-* 属性 + CSS** 模式（`updateTabStatus` 会整体重写 className，所以标记必须是属性）。
- 样式跟邻居一致（CLAUDE.md 2026-11-11 规则）：线宽、颜色、悬停取现有变量；完成前截图与邻居并排对比。
- 用户可见文案：菜单英文（该菜单现有项全英文）、终端灰字英文（现有 `[Hibernated]` 行英文）、docs 中文。代码注释英文。
- 稳定实例 32352 是活用户会话，不动；开发在 32353。

## 方案（approaches）

**状态图标尺寸**，三选：

- **A（选定）**：`.tab-status` 框统一 `calc(12px × ui-scale)`；普通圆点/待批准点改为 `::before` 画小圆（8/9px）居中，视觉不变粗；球、✓、新图标占满框。一次杀掉裁切根因（框 < 字符）和状态切换时 8↔10px 的布局抖动。
- B：只放大球和 ✓ 的框。diff 最小，但保留 8/9/10/12 混排与抖动，ui-scale 下仍可能裁。
- C：每行状态位换成内联 SVG 图标集（同 `.tab-menu` 按钮）。最灵活，但偏离 CSS 标记约定、DOM 变重、每行都要改 HTML。

**手动休眠通道**，三选：

- **A（选定）**：新 WS 消息 `hibernate`，完全镜像 `stop` 的 owner/attach 守卫 → `hibernateClaude(session, { reason: 'manual', idleMs: 0 })`。进程控制本就在 WS 域（`start_claude`/`stop`）。
- B：REST `POST /api/sessions/:id/hibernate`。也能做，但把进程控制劈到两个域。
- C：复用 `stop` 消息加 `{ hibernate: true }` flag。语义混淆，弃。

## 决定细节

1. **框与尺寸**：`.tab-status { width/height: calc(12px * var(--ui-scale, 1)); }`。普通/待批准点的 `background`、unread 的 `box-shadow` 环、`pulse` 动画迁到 `::before`；球的框满占、border 1.5px→2px（截图对比后定）。✓ 维持 12px 字符，进 12px 框后字形宽约 0.8em ≈ 9.6px，不再溢出。
2. **新标记**（属性名沿用现有风格）：
   - `data-hibernated`：CSS 月牙——满框底色圆 + 行背景色偏移圆遮出月牙（配色参考球的 `--ball-hollow` / `color-mix` 法，保证 plain/hover/active 三种底都成立）；色调用蓝灰（次要文本色系），意会「睡眠」。
   - `data-stopped`：⏻ 电源符——带上缺口的环 + 中间竖线，`currentColor`，灰色（`--text-secondary`）。已退出与已停止共用（用户定）。
   - `data-fresh`：○ 空心圆，1.5px 边，灰。
   - **CSS 优先级（高→低）**：`awaiting > working > done > hibernated > stopped > fresh > unread`。死状态（后三者）与运行组（前三）互斥；死标记盖过 unread（更稀有、更具体）。
3. **置/清时机**（builder 审查修订：⏻/○ 是**状态**不是通知，看过不会自己消失）：
   - `claude_hibernated` → 置 `data-hibernated`，同时把 splits.js:469 的 `updateTabStatus('idle')` 换成该标记（注意保持 `session.status` 非 `'active'` 的语义不变，`resumeIfHibernated` 的"已在别处恢复"检查依赖它）；
   - `exit` / `claude_stopped` → 置 `data-stopped`；`session_joined` 带 `claudeStarted: false` → 置 `data-fresh`；`reconcileSessions`/`addTab` 从列表数据恢复时也要置这两个标记；
   - **清**：三个进程标记**一律只在 `claude_started` 时清**，都不进 `clearSeenMarks`（规划时修正：手动休眠的 🌙 必须在"正看着但睡着"时保持——查看不清除；自动休眠若通知到达时页面隐藏，用户回来看时任务仍睡着，🌙 也不该被"看过"清掉）。
4. **服务端**：`startClaude` 成功分支清 `session.hibernatedAt = null`（现在 `hibernateClaude` 设了永不清，server.js:2653）。`session_joined` 与 `GET /api/sessions/list` 增加 `hibernatedAt`（内存值，**不持久化**——服务器重启后显示 ⏻，文档写明这是有意的）与 `claudeStarted`，让刷新后的页面也能画 🌙/○。
5. **手动休眠**：
   - 菜单项 `Hibernate`，位置在 Hand-offs 之后、Pin 之前；恒可见（与 `stop` 守卫一致：服务端仅 `session.active` 时执行，否则 no-op）。WS 消息走该会话自己的 socket（`app.views`，app.js:513）。
   - 运行中、等权限、跑着命令都**允许**——用户显式动作，与将来的 Stop 同级；不加确认弹窗（菜单里只有 Delete 有确认）。
   - **唤醒策略（用户 2026-11-20 定：「真睡，回头再叫醒」）**：`reason: 'manual'` 时**抑制**"休眠通知到达时可见即自动恢复"的两个分支（app.js ~2105、splits.js ~476）——手动休眠对正看着的任务也生效，月亮保持，内存真省下。唤醒 = 切走再切回该任务、或在该任务里敲键盘。**页面刷新后也保持休眠**：`hibernatedAt` 抑制 START-06 的"活动 tab 非运行即自动拉起"（例外写进 START-19 行，不改 START-06 原行文）。
   - 终端灰字 `reason: 'manual'` 分支，两个视图各一份（builder 审查提醒措辞不同）：splits.js:470 `[Hibernated] stopped by you to save memory. The conversation resumes when you focus this pane.`；app.js 主视图对应处用 "when you switch back to this task"。
6. **FEATURES.md**：新行——TAB-1x（状态图标体系：统一字号框、球放大、✓ 不裁、🌙⏻○ 三新图标、优先级）、**START-19**（手动休眠：菜单项、WS `hibernate`、reason `manual`、真睡不自动唤醒、刷新后保持休眠即 START-06 例外、聚焦/切回恢复）。重写 TAB-13（新尺寸/新状态集）。**菜单项登记为「手工」**（builder 审查核实：`control:` 只扫 HTML 的 `id=`，该菜单现有项 Close Others/Pin/Delete task 全是手工登记，`addItem` 走 `textContent` 机器扫不到；不为一个标签去动共享的 feature-surfaces.js）。
7. **测试**：
   - `test/manual-hibernate.test.js`（或并入相邻 WS 测试文件）：WS `hibernate` → `hibernateClaude` 以 reason `manual` 被调；未运行时 no-op。
   - `test/feature-guards.test.js` 钉两条：「status marks share one box size」（读 style.css，`.tab-status` 主规则只有一个 width/height 值）+ 读 session-manager.js 源码断言菜单项 `Hibernate` 存在。
   - `test/SMOKE.md` 加一行量化截图检查：球/✓/月牙/电源/空心并排 + `ui-scale` 放大验证 ✓ 不裁。
   - `test/hibernation.test.js` 不动（纯策略未变）。
8. **`docs/session-states.md`**（中文，交付物）：两层模型表、流转图（未启动→启动中→运行中⇄工作层；休眠/已退出/已停止→点击恢复）、判别字段与 WS 消息表、图标对照表、休眠策略（1h/6 个/豁免）与环境变量（`CCW_HIBERNATE_IDLE_MIN`、`CCW_MAX_RUNNING_CLAUDE`）、手动休眠说明、重启后休眠标记退化为 ⏻ 的说明。

## 留给实现者的

- 月牙/电源符的具体 CSS（两个伪元素内画完），线宽截图对比邻居后微调。
- `.crumb-dot` 补 `data-hibernated`/`data-stopped` 配色（style.css:198 一带，镜像当前任务点）。
- 侧栏搜索结果行（SPACE-11）自动继承 `.tab-status`，截图确认即可。
- 球的 border 1.5px vs 2px、月牙偏移量——以截图为准。
