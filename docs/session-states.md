# 会话状态模型参考

> 任务（会话）的状态分两层：**进程层**（Claude 进程在不在）与**工作层**（进程活着时它在干嘛）。
> 两层叠加才是任务行的完整状态；「运行完成」属于工作层，进程并不退出。
> 本文同时是任务行状态图标的对照说明（TAB-13 / TAB-26 / START-17 / START-19）。

## 进程层（服务端真值）

状态记录在服务端 `claudeSessions` 的会话对象上，没有单一枚举字段，由以下字段组合判定：

| 状态 | 判据 | 说明 |
|---|---|---|
| 未启动 | `claudeStarted: false` | 任务已建、Claude 从未跑过；首次 start 用 `--session-id` 绑定会话 id |
| 启动中 | `_starting: true` | 短暂态；并发的第二次 start 只挂 waiter，不报错 |
| 运行中 | `active: true` | 广播 `claude_started`；子标记 `awaitingPermission`（等权限确认，永不被休眠） |
| 休眠 | 被 `hibernateClaude` 停掉：内存中 `hibernatedAt` + `hibernatedReason`（`idle` / `cap` / `manual`） | 广播 `claude_hibernated`（带 reason 与 idleMinutes）；对话不丢，恢复走 `--resume` |
| 已退出 | `active: false` + 收到 `exit {code, signal}` | 用户敲 `/exit` 或 Claude 崩溃；12 秒内非零退出会喂熔断器 |
| 已停止 | `active: false` + 收到 `claude_stopped` | Stop 路径（含账号被禁 `endUserAccess`） |
| 熔断 | `_startFails.count >= 3` 且 20 秒内 | 反复秒退时拒绝自动重启，提示新建任务 |

**休眠 / 已退出 / 已停止在 `/api/sessions/list` 里都表现为 `active: false`**，区分靠：
`claudeStarted`、`hibernatedAt`、`hibernatedReason` 三个字段（`session_joined` 消息同样携带）。
三者殊途同归——只要 `claudeStarted: true`，点击任务都是 `startClaude` → `--resume` 拉回对话。

### 流转图

```
create_session
    ↓
[未启动] ──start_claude──> [启动中] ──成功──> [运行中] ⇄ 每轮: 工作层状态
                          │                ├── 空闲 1h / 超并发上限 ──> [休眠] ──切回/敲键──> 启动中(--resume)
                          │ 失败×3/20s      ├── /exit、崩溃 ─────────> [已退出] ─┐
                          ↓                ├── Stop ─────────────────> [已停止] ─┼─ 再次 start → 启动中(--resume)
                       [熔断]              └── 账号被禁 endUserAccess ──────────┘
```

## 工作层（进程活着时的细分，任务行标记）

| 状态 | 标记 | 信号来源 |
|---|---|---|
| 工作中 | `data-working`（旋转球） | 终端标题 OSC 的 `◐/◑` 前缀（`claude-title.js`） |
| 完成 | `data-done`（绿 ✓） | Stop hook（`turnFinished`）为精确信号；兜底为 `✳` 标题 + 8 秒宽限 |
| 待批准 | `data-awaiting`（琥珀 + 徽章） | `permission_prompt` Notification hook；同时置服务端 `awaitingPermission` |
| 未读 | `unread`（蓝点 + 环） | 后台任务产生了输出/完成，切回即清 |

运行中还有两个**派生态**，不显示、只影响休眠决策：
- **被观看**（viewed）：有连接且在前台（上报了终端尺寸）→ 刷新 `lastViewedAt`，永不休眠
- **忙**（busy）：Claude 启动 60 秒后才 fork 出的子进程存在（在跑构建 / dev server）→ 拦截休眠

## 任务行图标对照

所有状态共用一个与行字号一致的方框（`12px × ui-scale`，TAB-26）：

| 图标 | 进程层/工作层 | 属性 |
|---|---|---|
| ● 绿（脉冲） | 运行中 | `.tab-status.active` |
| ● 蓝（呼吸） | 空闲（运行中） | `.tab-status.idle` |
| ● 红 | 断开 / 出错 | `.tab-status.disconnected` / `.error` |
| 旋转球 | 工作中 | `data-working` |
| ✓ 绿 | 完成 | `data-done` |
| ● 琥珀（慢脉冲）+ 徽章 | 待批准 | `data-awaiting` |
| 🌙 月牙（灰蓝） | 休眠 | `data-hibernated` |
| ⏻ 电源符（灰） | 已停止（退出/停止/崩溃共用） | `data-stopped` |
| ○ 空心圆（灰） | 未启动 | `data-fresh` |
| ● 蓝 + 环 | 未读 | `.tab-status.unread` |

优先级（高 → 低）：待批准 > 工作球 > ✓ > 月牙 > 电源 > 空心 > 未读。
三个进程层标记只在 `claude_started` 时清除（它们是状态不是通知）；面包屑圆点同步镜像（`spaces.js` 复制属性）。

## 休眠

### 自动（START-17）

服务端每 60 秒扫一次（`src/hibernation.js`）：

| 规则 | 默认 | 说明 |
|---|---|---|
| idle | 60 分钟 | 无输出、无输入、无人观看（后台标签不算观看） |
| cap | 最多 6 个 | 超出时停最久未用、且已安静 ≥2 分钟的 |

豁免：正被观看的、等权限确认的、子进程在跑命令的。停止方式 SIGTERM → 5 秒后 SIGKILL。
环境变量：`CCW_HIBERNATE_IDLE_MIN`（分钟，0 关闭）、`CCW_MAX_RUNNING_CLAUDE`（0 不限）。
动机（2026-11-07 实测）：每个常驻 Claude ≈ 1.3 GB（11 任务 = 209 进程 / 14 GB，MCP 不共享）；冷恢复 2.4–4.2 秒。

### 手动（START-19）

任务右键菜单 `Hibernate` → WS 消息 `hibernate` → 服务端复用 `hibernateClaude`（reason `manual`），
效果与自动休眠一致（终端灰字、月牙标记）。**真睡**（2026-11-20 用户定）：

- 不因「正看着」而自动唤醒（自动休眠的可见即恢复分支被 `reason !== 'manual'` 门控）
- 刷新页面后不自动拉起（START-06 对手动休眠的例外：`session_joined` 按 `hibernatedReason === 'manual'` 跳过自动启动）
- 唤醒 = 切走再切回该任务，或在任务里敲键盘

### 已知边界

- 休眠标记（`hibernatedAt` / `hibernatedReason`）只在服务端内存，**不持久化**：服务器重启后所有休眠任务退化为 ⏻ 已停止（行为不变，点击恢复）。
- 手动休眠需要该任务在本浏览器已建立视图（后台运行中的任务由 START-18 的回连机制自动具备）；从未打开过的标签上点 Hibernate 无效果（服务端本就会因无连接而拒绝）。

## 判别速查（调试 / 二次开发）

| 想知道什么 | 看哪里 |
|---|---|
| 进程在不在 | `/api/sessions/list` 的 `active`；`session_joined` 同 |
| 为什么不在 | 同上两个来源的 `claudeStarted` / `hibernatedAt` / `hibernatedReason` |
| 它在干嘛 | 任务行标记（上表属性）；服务端 hook 事件流 |
| 谁停的 | `claude_hibernated`（`reason: idle/cap/manual`）、`claude_stopped`、`exit {code}` |
| 恢复何时发生 | `claude_started`；客户端 `resumeHibernated` / `resumeIfHibernated` / TERM-36 输入自动重启 |
