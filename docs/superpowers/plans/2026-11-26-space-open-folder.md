# Space "Open folder" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 空间三点菜单新增 `Open folder`：服务端按平台（`open -R` / `explorer /select,` / `xdg-open`）打开 `space.dir`；无桌面能力的环境菜单项整个不渲染。

**Architecture:** 服务端新增能力探测（启动算一次，darwin/win32 恒真、linux 需 DISPLAY/WAYLAND/WSL）随 `GET /api/spaces` 下发；新路由 `POST /api/spaces/:id/open`（所有权 + `validatePath` + 平台分派 `execFile` detached fire-and-forget）；客户端菜单项按列表缓存的 availability 渲染。

**Tech Stack:** 现有栈——Express + `child_process.execFile`、无框架前端、Mocha（`test/space-store.test.js` 与 pty-repaint 的服务端 stub 模式）、vm 源码级客户端 guard。

**Spec:** `docs/superpowers/specs/2026-11-26-space-open-folder-design.md`（已确认）。

## Global Constraints

- node 由 pnpm 管理：命令用 `~/Library/pnpm/bin/node node_modules/mocha/bin/mocha.js <files>`（在 repo 根跑）。
- `execFile` 数组参数、`detached: true`、`stdio: 'ignore'`、`unref()`——永不等待、永不 shell 拼接。
- Windows `explorer` exit 1 视为成功（DSH 实测：正常交接也返回 1）。
- 失败消息中文（`{ error, message }` 双字段，同 spaces 路由现状）。
- 菜单项文案 `Open folder`（平台无关，不按客户端 OS 变化）。
- 菜单项 JS-built（`addItem`/`textContent`）→ FEATURES 登记为「手工」，同 commit 入库（Hibernate 先例）。
- Conventional Commits + `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`。

## Review Focus

1. **非所有者探测他人空间**（跨租户）→ Task 1 测试：别人的 space id → 404。
2. **`space.dir` 指向已删除/越界路径**（创建后目录被移走）→ Task 1 测试：`validatePath` 不过 → 400/403，不 spawn。
3. **spawn 失败静默**（命令不存在、无桌面）→ Task 1 测试：stub execFile 报错 → 400 带 `message`，非 200 无声。
4. **headless Linux 误显示菜单项** → Task 1 能力探测测试：无 DISPLAY/WAYLAND 且非 WSL → `available: false`。
5. **客户端在 availability 未到达时点菜单**（列表未刷新）→ Task 2 测试：无 `folderOpen` 数据 → 菜单项不渲染（保守缺省）。

---

### Task 1: 服务端 — 能力探测 + open 路由

**Files:**
- Modify: `src/server.js`（构造区 ~105 附近加探测；`GET /api/spaces` ~1569 加字段；`PATCH /api/spaces/:id` ~1626 后加新路由）
- Test: `test/space-open-folder.test.js`（新建，harness 照抄 `test/pty-repaint.test.js`：`new ClaudeCodeWebServer({ noAuth: true, folderMode: false })` + `useTempDataDir`）

**Interfaces:**
- Produces: `server.folderOpenCapability()` → `{ available: boolean, platform: 'darwin'|'win32'|'linux' }`（纯函数，平台/env 可注入便于测试：`folderOpenCapability({ platform, env, hasCommand })`，缺省读 `process`）；`GET /api/spaces` 响应加 `folderOpen: this.folderOpenCapability()`；`POST /api/spaces/:id/open` → 200 `{ success: true }` | 404 space 不存在 | 400 `{ error, message }`。
- 探测规则：darwin/win32 → available（命令名内建：`open`/`explorer`）；linux → `(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME || /microsoft/i.test(env.PROC_VERSION||''))` 且 truthy。
- 分派表：darwin → `execFile('open', ['-R', dir])`；win32 → `execFile('explorer', ['/select,', dir])`，exit 1 视为成功；linux → `execFile('xdg-open', [dir])`。

- [ ] **Step 1: 写失败测试**（用例：①探测 darwin 恒真、linux 无 env 为假、linux 有 DISPLAY 为真、win32 恒真；②`GET /api/spaces` 带 `folderOpen` 字段；③ POST 打开自己的空间 → spawn 以正确命令+参数被调（stub `child_process.execFile`，断言 args 与 `detached:true, stdio:'ignore'`）；④别人的 space → 404 且不 spawn；⑤stub 报错（含 exit 1 on win32）→ win32 exit 1 得 200，其余得 400 带 message）

- [ ] **Step 2: 跑测试确认失败**

Run: `~/Library/pnpm/bin/node node_modules/mocha/bin/mocha.js test/space-open-folder.test.js`
Expected: FAIL（`folderOpenCapability is not a function` / 路由 404）

- [ ] **Step 3: 实现**——模块级 `folderOpenCapability({ platform, env } = {})` 纯函数（导出供测试）；构造区 `this.folderOpen = folderOpenCapability()`；`GET /api/spaces` 响应改 `{ spaces, folderOpen: this.folderOpen }`；新路由（`asyncRoute`，所有权 findIndex 同 PATCH、`validatePath(space.dir, req.user)`、按 `process.platform` 从分派表取命令、`execFile` 回调里 err 且非 (win32 && code===1) → 400 `{ error: 'Could not open folder', message: '打开目录失败：' + err.message }`，成功 `res.json({ success: true })`）。

- [ ] **Step 4: 跑测试确认通过**

Run: `~/Library/pnpm/bin/node node_modules/mocha/bin/mocha.js test/space-open-folder.test.js`
Expected: PASS

- [ ] **Step 5: Commit** `feat(spaces): server-side open of a space folder in the OS file manager`

### Task 2: 客户端菜单项 + FEATURES/guards

**Files:**
- Modify: `src/public/spaces.js`（`reloadSpaces` ~297 存 `this.folderOpen`；`openSpaceMenu` ~1107 Delete space 之前加项）
- Modify: `FEATURES.md`（SPACE-2x 新行）
- Test: `test/spaces-collapse.test.js` 追加 describe

**Interfaces:**
- Consumes: Task 1 的 `GET /api/spaces` → `folderOpen.available`。
- Produces: `SpacesSidebar.folderOpen`（boolean，缺省 false——availability 未到达时菜单项不渲染）。

- [ ] **Step 1: 写失败测试**（源码级：①`reloadSpaces` 把 `data.folderOpen.available` 存到 `this.folderOpen`；②`openSpaceMenu` 含 `addItem('Open folder'` 且以 `this.folderOpen && space` 为渲染条件、位于 Delete space 之前；③点击调 `authFetch(…'/open', { method:'POST' })`，失败 `showToast(…, true)`）

- [ ] **Step 2: 跑测试确认失败** Expected: FAIL ×1 describe

- [ ] **Step 3: 实现**——`reloadSpaces` 里 `this.folderOpen = !!(data.folderOpen && data.folderOpen.available);`；菜单块：
  `if (space && this.folderOpen) { addItem('Open folder', async () => { const res = await this.app.authFetch(`/api/spaces/${space.id}/open`, { method: 'POST' }); if (!res.ok) { const d = await res.json().catch(() => ({})); this.app.showToast(d.message || 'Could not open folder', true); } }); }`（成功无动作——Finder 已弹）；位置 Delete space 之前。
  FEATURES 新行（SPACE-2x 取下一个空号）：`| SPACE-2x | 空间三点菜单「Open folder」…（服务端按平台 open -R / explorer /select,（exit 1 豁免）/ xdg-open 打开 space.dir；能力探测 darwin/win32 恒真、linux 需 DISPLAY/WAYLAND/WSL，无能力不渲染菜单项；仅空间所有者，路径取服务端存储 dir | route:POST /api/spaces/:id/open | 手工+`test/space-open-folder.test.js` |`。

- [ ] **Step 4: 跑测试确认通过**

Run: `~/Library/pnpm/bin/node node_modules/mocha/bin/mocha.js test/spaces-collapse.test.js test/space-open-folder.test.js test/features.test.js`
Expected: PASS（含 features 双向核对）

- [ ] **Step 5: Commit** `feat(spaces): Open folder in the space menu (capability-gated)`

### Task 3: 全量验证 + 一次性实例实测

**Files:** 无新文件

- [ ] **Step 1: 全量测试**（基线：仅余 7 个已知历史项）

Run: `~/Library/pnpm/bin/node node_modules/mocha/bin/mocha.js test/*.test.js --exit`
Expected: 1044+ 过 / ≤8 挂（7 历史 + 至多 statusline）

- [ ] **Step 2: 一次性实例实测**（`CCW_DATA_DIR=<tmp> --disable-auth --port 32354`）：macOS 上菜单出现 `Open folder`；点击 200 且 Finder 弹出并选中该目录；篡改 stub 让 spawn 报错 → 中文 toast；构造 linux 无 env 探测（node -e 直接调纯函数）→ available false。跑完杀实例删目录。

- [ ] **Step 3: Commit**（若有实测发现的修补；无则跳过）
