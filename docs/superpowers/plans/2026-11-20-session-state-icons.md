# 会话状态图标 + 手动休眠 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 任务行状态图标体系统一到字号大小（修 ✓ 裁切、放大旋转球、补 🌙⏻○ 三个进程层图标），并新增任务右键菜单「Hibernate」手动休眠（真睡：不自动唤醒、刷新后保持）。

**Architecture:** 服务端加一条 WS 消息 `hibernate`（复用 `hibernateClaude`，reason `manual`）并在 `session_joined`/列表接口暴露进程状态字段；客户端 `SessionTabManager` 新增 `setTabProcessState` 以 data-* 属性驱动三枚新图标，唤醒路径按 `reason === 'manual'` 门控；CSS 把 `.tab-status` 框统一为 `calc(12px × ui-scale)`。

**Tech Stack:** 现有栈——Node CommonJS 服务端、无框架前端、Mocha + node:assert、vm 源码级客户端 guard 测试（`test/split-views.test.js` 的 `methodSrc` 模式）。

**Spec:** `docs/plan-session-state-icons-2026-11-20.md`（已批准，含 builder 审查修订；执行者须先读它）。

## Global Constraints

- 稳定实例 32352 是活用户会话，**禁止编辑/重启**；开发用 32353；SMOKE 用临时实例（`CCW_DATA_DIR` 指向临时目录，端口 32354）。
- **`src/public/app.js` 被 grep 判为 binary，必须 `grep -a`**（本会话实测：无 `-a` 时明明存在的 `claude_hibernated` 匹配不到）。
- 新入口同 commit 写入 FEATURES.md；菜单项登记为**手工**（`control:` 只扫 HTML `id=`，扫不到 JS 菜单——builder 审查核实）。
- 代码注释/CSS 注释英文、跟邻居风格；用户可见文案：菜单英文、终端灰字英文、docs 中文。
- Conventional Commits（`feat:`/`fix:`）；每条 commit 信息末尾加：
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`
- 2 空格缩进、单引号、分号（仓库无 linter，diff 最小）。
- 用户可见文案的固定串（逐字）：菜单项 `Hibernate`；手动休眠终端行 splits 版 `[Hibernated] stopped by you to save memory. The conversation resumes when you focus this pane.`、app 版同句但结尾 `when you switch back to this task.`。

## Review Focus

1. **手动休眠正看着的任务被即时拉回**（app.js:2106 / splits.js:474 的"可见即恢复"分支）→ Task 4 源码断言两处分支都带 `reason !== 'manual'` 门。
2. **刷新后手动休眠的活动 tab 被 START-06 自动拉起**（app.js:2036 else 分支）→ Task 4 断言该分支被 `hibernatedReason === 'manual'` 跳过。
3. **ui-scale > 1 时 ✓ 仍裁切**（框若写死像素）→ Task 3 guard 断言 `.tab-status` 主规则的 width/height 是 `calc(12px * var(--ui-scale, 1))` 且全文件该选择器只有一个尺寸值。
4. **claude_started 后标记残留**（⏻/🌙/○ 没在所有视图路径清掉）→ Task 2 断言 app.js `claude_started` 分支与 splits.js 对应分支都调 `setTabProcessState(id, null)`。
5. **对未运行会话发 `hibernate`**（菜单连点/竞态）→ Task 1 测试：`session.active` 为假时 no-op、不抛错、不广播。

---

### Task 1: 服务端 — WS `hibernate`、reason 记忆、payload 字段

**Files:**
- Modify: `src/server.js`（`stop` case 之后 ~2010、`hibernateClaude` ~2650、`startClaude` 成功块 ~2504、`session_joined` 发送 ~2252、`/api/sessions/list` ~1097）
- Test: `test/manual-hibernate.test.js`（新建）

**Interfaces:**
- Produces（后续任务依赖）: WS 消息 `{type:'hibernate'}`；session 字段 `hibernatedAt`（已有）、`hibernatedReason`（新，`'manual'|'idle'|'cap'`，`hibernateClaude` 里随 `hibernatedAt` 一起设、`startClaude` 成功分支一起清 `null`）；`session_joined` 与 `/api/sessions/list` 每项新增 `claudeStarted: !!session.claudeStarted, hibernatedAt: session.hibernatedAt || null, hibernatedReason: session.hibernatedReason || null`。

- [ ] **Step 1: 写失败测试**（harness 照抄 `test/pty-repaint.test.js` 的 beforeEach：`new ClaudeCodeWebServer({ noAuth: true, folderMode: false })`、seed `claudeSessions`、stub `server.sendToWebSocket`、stub `server.claudeBridge.stopSession`；调 `server.handleMessage(data, wsInfo)` 的方式和该文件一致——先读它确认调用形）

```javascript
// 三个用例：
// 1. 'hibernate on a running session calls hibernateClaude with reason manual'
//    seed active session + wsInfo 已 join；发 {type:'hibernate'}；
//    断言 stub 掉的 this.hibernateClaude 收到 (session, {reason:'manual', idleMs:0})
//    （stub：server.hibernateClaude = async (s, p) => calls.push([s.id, p])）
// 2. 'hibernate on a non-running session is a no-op'
//    active:false；发消息；断言 hibernateClaude 未被调、无异常
// 3. 'session_joined and list carry process-state fields'
//    seed claudeStarted:true, hibernatedAt:<ts>, hibernatedReason:'manual'；
//    调 joinClaudeSession；断言捕获的 session_joined 消息含三个字段且值正确
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx mocha test/manual-hibernate.test.js`
Expected: FAIL（`case 'hibernate'` 不存在 / 字段缺失）

- [ ] **Step 3: 实现**——`stop` case 后加 `case 'hibernate'`（同样的 owner/attach 守卫，`if (session && session.connections.has(wsId) && session.active)` 才 `await this.hibernateClaude(session, { reason: 'manual', idleMs: 0 })`）；`hibernateClaude` 里 `session.hibernatedAt = Date.now()` 旁加 `session.hibernatedReason = pick.reason`；`startClaude` 成功块 `session.hibernating = false` 一组清理里加 `session.hibernatedAt = null; session.hibernatedReason = null;`；`session_joined` 与 `/api/sessions/list` 的 map 加 Interfaces 所列三字段。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx mocha test/manual-hibernate.test.js`
Expected: PASS ×3

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/manual-hibernate.test.js
git commit -m "feat(server): WS hibernate message + process-state fields in session_joined/list"
```

### Task 2: 客户端标记引擎 — `setTabProcessState` + 全部置/清接线

**Files:**
- Modify: `src/public/session-manager.js`（`setTabWorking` ~1108 旁加新方法；`loadSessions` ~632、`reconcileSessions`、`addTab` ~652 后调用）
- Modify: `src/public/app.js`（`session_joined` ~1951 早段、`claude_started` ~2071、`claude_hibernated` ~2088、`exit` ~2138、`claude_stopped` ~2108、`session_created` ~1939）
- Modify: `src/public/splits.js`（`claude_hibernated` case ~462-476、`claude_stopped`/`exit` 对应处）
- Test: `test/tab-process-marks.test.js`（新建，vm + `methodSrc` 模式照抄 `test/split-views.test.js` 头部）

**Interfaces:**
- Consumes: Task 1 的 payload 字段（`claudeStarted`/`hibernatedAt`/`hibernatedReason`）与 WS 消息。
- Produces: `SessionTabManager.setTabProcessState(sessionId, state)`，`state ∈ 'hibernated'|'stopped'|'fresh'|null`——设/删 tab 元素的 `data-hibernated`/`data-stopped`/`data-fresh`，互斥（设一个先删另两个；null 全删）。静态助手 `SessionTabManager.processStateFrom(record)`：`record.claudeStarted === false → 'fresh'`；`record.hibernatedAt → 'hibernated'`；`record.active === false && record.claudeStarted → 'stopped'`；否则 `null`。

- [ ] **Step 1: 写失败测试**（源码级断言 + vm 行为断言）

```javascript
// A. methodSrc(MANAGER, 'setTabProcessState') 存在且：
//    - 三个属性名 data-hibernated/data-stopped/data-fresh 都出现
//    - 'fresh' 分支先 removeAttribute 另两个（互斥）
// B. methodSrc(MANAGER, 'processStateFrom') 按上表四行断言（构造四条 record 字面量）
// C. code(methodSrc(APP, 'handleMessage')) 含：
//    - claude_started 分支调 setTabProcessState(<id>, null)
//    - claude_hibernated 分支调 setTabProcessState(<id>, 'hibernated') 且保留 updateTabStatus(<id>, 'idle')
//    - exit 与 claude_stopped 分支调 setTabProcessState(<id>, 'stopped')
//    - session_created 分支置 setTabProcessState(<id>, 'fresh')
//    - session_joined 分支含 view.hibernated = 赋值自 message.hibernatedAt，且 loadSessions 侧
//      （methodSrc(MANAGER, 'loadSessions')）对每行调 processStateFrom
// D. vm 跑 setTabProcessState：假 tab 元素（Map 存 attribute）验证互斥与 null 全清
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx mocha test/tab-process-marks.test.js`
Expected: FAIL（方法不存在）

- [ ] **Step 3: 实现**——`setTabProcessState`/`processStateFrom` 按 Interfaces；接线：app.js `session_joined` 在 `if (view) view.sessionId = ...`（~1951）旁加 `if (view) view.hibernated = !!message.hibernatedAt;`（在 `if (!forActive) break;` 之前，后台视图也要）；`claude_hibernated` 保留 `updateTabStatus(hid, 'idle')` 再加 `setTabProcessState(hid, 'hibernated')`；`claude_started`/`exit`/`claude_stopped`/`session_created`（新会话置 `'fresh'`）如测试 C；splits.js `claude_hibernated`（~469）同样保留 idle 再加 hibernated；`loadSessions`/`reconcileSessions` 对每个 session 调 `processStateFrom` 并 `setTabProcessState`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npx mocha test/tab-process-marks.test.js`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/public/session-manager.js src/public/app.js src/public/splits.js test/tab-process-marks.test.js
git commit -m "feat(tabs): process-state marks (hibernated/stopped/fresh) on session tabs"
```

### Task 3: CSS — 统一框、球放大、✓ 修裁、三枚新图标、crumb-dot

**Files:**
- Modify: `src/public/style.css`（`.tab-status` ~940-990、`[data-working]` ~4539、`[data-done]` ~4629、`[data-awaiting]` ~4668 之后加新块、`.crumb-dot` ~198）
- Test: `test/feature-guards.test.js`（追加 describe）

**Interfaces:**
- Consumes: Task 2 的 `data-hibernated`/`data-stopped`/`data-fresh` 属性。
- Produces: 无代码接口；视觉契约——所有状态共用一个框。

- [ ] **Step 1: 写失败 guard**（`test/feature-guards.test.js` 末尾追加，read() 助手该文件已有）

```javascript
// describe('status marks share one box size (user 2026-11-20)')
// - style.css 里 /^\.tab-status \{/../^\}/m 的主规则块断言：
//   width 与 height 都是 calc(12px * var(--ui-scale, 1))，且块内无其他 px 尺寸
// - 全文件 /\.tab-status[^{]*\{[^}]*\b(width|height):/g 收集：凡出现尺寸处，
//   [data-working]/[data-done]/[data-awaiting]/新三个属性的规则不得再写 width/height
//   （统一框后标记规则只改颜色/伪元素，尺寸只属于主规则）
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx mocha test/feature-guards.test.js`
Expected: 新 describe FAIL

- [ ] **Step 3: 实现 CSS**——主规则 `.tab-status` 尺寸改 `calc(12px * var(--ui-scale, 1))`，普通点改 `::before`（absolute 居中 8px 圆，`active/idle/disconnected/error` 的 `background-color` 与 `pulse`/unread 环迁到 `::before`）；`[data-working]` 去掉自己的 width/height、border 1.5→2px、内部伪元素几何按满框重算（相对百分比，无需改）；`[data-done]` 去掉 width/height（✓ 字号已是 12px·scale，进 12px 框自然不裁）；`[data-awaiting]` 点改 `::before` 9px；新增三块（跟邻居同注释风格，各画在框内伪元素里）：
  - `[data-hibernated]`：月牙——`::before` 满框底色圆（蓝灰，`color-mix(in srgb, currentColor 30%, var(--bg-tertiary))` 系），`::after` 行背景色圆右偏遮出月牙（参考 `--ball-hollow` 配色法，plain/hover/active 三底都成立）；
  - `[data-stopped]`：电源符——`::before` 带上缺口环（border + `border-top-color: transparent`），`::after` 居中竖线，`currentColor` 灰；
  - `[data-fresh]`：空心圆——`::before` 1.5px 边框透明底；
  - 规则顺序保证优先级 `awaiting > working > done > hibernated > stopped > fresh > unread`（新三块排在 done 之后，unread 规则加 `:not([data-hibernated]):not([data-stopped]):not([data-fresh])` 或靠顺序+specificity，取后者则注释写明）；
  - `.crumb-dot[data-hibernated]`/`[data-stopped]` 补配色（~198 一带）。

- [ ] **Step 4: 跑 guard + 全量确认通过**

Run: `npm test`
Expected: 全绿（含既有测试——重点 `test/features.test.js` 未受影响）

- [ ] **Step 5: Commit**

```bash
git add src/public/style.css test/feature-guards.test.js
git commit -m "feat(tabs): status marks at font size in one box; add hibernated/stopped/fresh icons"
```

### Task 4: 手动休眠入口 + 真睡门控

**Files:**
- Modify: `src/public/session-manager.js`（`openTabContextMenu` ~1019-1055，Hand-offs 之后、Pin 之前加项）
- Modify: `src/public/app.js`（`resumeHibernated` ~1835 旁加 `sendHibernate`；`claude_hibernated` ~2106 门控；`session_joined` else 分支 ~2036 门控；手动版终端行）
- Modify: `src/public/splits.js`（~474 门控；~470 的 `why` 加 manual 分支）
- Test: `test/manual-hibernate.test.js`（追加客户端源码断言 describe）

**Interfaces:**
- Consumes: Task 1 的 `case 'hibernate'`、Task 2 的 `setTabProcessState`。
- Produces: `app.sendHibernate(sessionId)`——找到 `sessionId` 对应 view（`view.sessionId === sessionId`，无则 active view）后 `this.sendOn(view, { type: 'hibernate' })`。

- [ ] **Step 1: 写失败测试**（追加到 `test/manual-hibernate.test.js`，源码级）

```javascript
// describe('manual hibernate truly sleeps (user 2026-11-20)')
// - code(APP) 的 claude_hibernated 分支：可见即恢复那行（resumeHibernated(view)）
//   必须包在 message.reason !== 'manual' 条件里
// - code(SPLITS) 同断言（resumeIfHibernated() 那行）
// - session_joined 的 auto-start else 分支前有 hibernatedReason === 'manual' 跳过
// - code(APP) 含 'stopped by you to save memory' 且含 'when you switch back to this task'
// - code(SPLITS) 的 why 串含 'manual' 分支与 'when you focus this pane'
// - methodSrc(MANAGER, 'openTabContextMenu') 含 addItem('Hibernate'
// - methodSrc(APP, 'sendHibernate') 存在且发 { type: 'hibernate' }
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npx mocha test/manual-hibernate.test.js`
Expected: 新 describe FAIL

- [ ] **Step 3: 实现**——菜单项 `menu.appendChild(addItem('Hibernate', () => this.claudeInterface.sendHibernate(sessionId)));`（位置：Hand-offs 块后、Pin 前）；app.js `sendHibernate` 按 Interfaces；`claude_hibernated` 的 `why` 计算 `msg.reason === 'manual' ? '' : …`（manual 版整行用 Global Constraints 的固定串）；~2106 行改为 `if (message.reason !== 'manual' && forActive && view && document.visibilityState === 'visible') this.resumeHibernated(view);`；splits.js ~474 同理（`msg.reason !== 'manual' &&`）；splits.js `why` 加 `msg.reason === 'manual'` 分支；app.js `session_joined` else 分支（~2036）改为先判 `if (message.hibernatedReason === 'manual') { /* replay 已含 [Hibernated] 行，view.hibernated 已置，切回/敲键唤醒 */ } else { …原 auto-start… }`。

- [ ] **Step 4: 跑测试确认通过 + 手动验证**

Run: `npx mocha test/manual-hibernate.test.js && npm test`
Expected: 全绿。然后在 32353 开发实例手工过一遍：后台任务休眠→月亮；正看着的任务 Hibernate→月亮保持、Claude 不复活；切走切回→恢复；刷新→仍睡、不自动拉起。

- [ ] **Step 5: Commit**

```bash
git add src/public/session-manager.js src/public/app.js src/public/splits.js test/manual-hibernate.test.js
git commit -m "feat(hibernate): manual Hibernate menu item; manual sleeps until you come back"
```

### Task 5: FEATURES.md、SMOKE.md、全量绿

**Files:**
- Modify: `FEATURES.md`（TAB-13 ~83 重写；TAB 区末尾加 TAB-26；START 区末尾加 START-19）
- Modify: `test/SMOKE.md`（追加一节）

**Interfaces:**
- Consumes: Task 1-4 的全部行为。
- Produces: 无。

- [ ] **Step 1: 写三行**（中文，句式照邻居；`手工` 登记菜单项与图标）

```markdown
| TAB-26 | 任务行状态图标体系：状态框统一为字号大小（12px×ui-scale），工作中旋转球、完成 ✓（不再被左缘裁切，ui-scale 放大同样成立）、待批准琥珀共用一个框；新增进程层图标——休眠月牙（灰蓝）、已停止电源符（/exit、崩溃、停止共用）、未启动空心圆；状态切换不再引起行布局抖动；优先级 待批准>工作球>✓>月牙>电源>空心>未读 | 手工 | `test/feature-guards.test.js` |
| START-19 | 手动休眠：任务右键菜单 Hibernate（英文，与邻居一致）→ 服务端停掉该 Claude（reason manual），终端写一行灰色 [Hibernated] stopped by you…，任务行显月牙；真睡——不因正看着而自动唤醒、刷新后不自动拉起（START-06 对手动休眠例外），切走再切回或敲键即 --resume 恢复 | 手工 | `test/manual-hibernate.test.js` |
```

（TAB-13 重写为：`标签状态圆点：统一字号框，运行中绿色脉冲、空闲蓝色呼吸、断开或出错红色、休眠月牙、已停止电源符、未启动空心圆（尺寸与优先级见 TAB-26）`，保留原行其余格式。）

- [ ] **Step 2: SMOKE.md 加节**（照该文件既有条目格式）：临时实例上并排截图 球/✓/月牙/电源/空心 五种状态 + ui-scale=1.5 下 ✓ 不裁；两图存入该节所引路径。

- [ ] **Step 3: 全量验证**

Run: `npm test && node scripts/feature-surfaces.js --file src/public/style.css && node scripts/feature-surfaces.js --file src/public/app.js`
Expected: 测试全绿；surfaces 无未登记新入口告警。

- [ ] **Step 4: Commit**

```bash
git add FEATURES.md test/SMOKE.md
git commit -m "docs(features): TAB-26/START-19 + TAB-13 reword; SMOKE checks for state icons"
```

### Task 6: docs/session-states.md + 邻居对比截图

**Files:**
- Create: `docs/session-states.md`
- Modify: 无代码

**Interfaces:**
- Consumes: 设计文档第 8 节大纲 + 本次实现的最终行为。
- Produces: 交付物参考文档。

- [ ] **Step 1: 写文档**（中文）——两层模型（进程层 7 态表 + 工作层表）、流转图（文字版，照设计文档第 8 节）、判别速查（字段/WS 消息/API 字段表）、图标对照表（含截图内联图）、休眠策略与 `CCW_HIBERNATE_IDLE_MIN`/`CCW_MAX_RUNNING_CLAUDE`、手动休眠与"真睡"语义、重启后退化为 ⏻ 的说明。全部行号引用写成函数/消息名（不写死行号，文档活得久）。

- [ ] **Step 2: 截图对比**（CLAUDE.md 2026-11-11 规则）：32353 上把任务行五种状态并排截图，与改动前的截图（git stash 或对照 FEATURES.md 旧描述）确认风格一致（线宽、颜色变量、悬停）。

- [ ] **Step 3: Commit**

```bash
git add docs/session-states.md
git commit -m "docs: session state model reference (two layers, icons, hibernation)"
```
