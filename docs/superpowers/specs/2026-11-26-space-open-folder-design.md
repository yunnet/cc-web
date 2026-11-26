# 空间菜单「Open folder」— 设计（2026-11-26）

状态：用户已确认（讨论 2026-11-26，方案经 DSH 源码 + 全网调研校准）。

## 意图

空间三点菜单加一项：打开空间对应目录的系统文件管理器（macOS Finder / Windows 资源管理器）。cc-web 是服务端架构，目录在服务器上；本机部署（32352 形态）时服务端 `open` 即用户眼前的管理器——这是 web 场景的业界标准做法（code-server/hermes-webui 同款），浏览器侧无任何 API 可开本机管理器，协议处理器（`vscode://`）需本机装伴侣程序，均不取。

## 方案对照（为何这样选）

- **选定：服务端 open**（`child_process.execFile`，按 `process.platform` 分派）。业界 canonical；细节照 DSH `native-command/path-opener.ts`：darwin `open -R <dir>`（Finder 定位选中）、win32 `explorer /select,`（exit 1 视为正常交接）、linux `xdg-open <dir>` 且需 DISPLAY/WAYLAND/WSL。
- 弃：浏览器 `file://`（安全模型直接拒绝）；`vscode://` 类协议（要装本机伴侣）；自建 web 文件管理器（不符"开系统管理器"）。
- **能力探测**（DSH `canOpenNativePath` 范式）：服务端启动算一次 `canOpenFolder`（平台恒真 darwin/win32；linux 看 DISPLAY/WAYLAND/WSL + 命令可用），随 spaces 列表下发；无能力则菜单项**不渲染**——不给点了没反应的按钮（Antigravity 对远程场景直接隐藏同类动作）。

## 目标 / 非目标

- 目标：空间所有者可从三点菜单一键打开 `space.dir`；失败有中文 toast；无能力时不可见。
- 非目标：打开单个文件/选中任务目录内的子路径（只开 `space.dir` 本身）；远程客户端的本机管理器；未分组（无目录）不支持。

## 约束与安全

- 仅空间所有者（actor 校验同 `PATCH /api/spaces/:id`）；路径一律取服务端存储的 `space.dir` realpath（非用户输入，无注入面）；`execFile` 数组参数、`detached: true, stdio: 'ignore'`、`unref()` fire-and-forget、超时不等待；Windows explorer exit 1 豁免（DSH 实测细节）。
- UI 文案英文（菜单邻居全英文）：`Open folder`（平台无关——网页只知道服务端平台）。

## 实现要点（留给实现者的锚点）

- `src/server.js`：`POST /api/spaces/:id/open`（asyncRoute，所有权 + `validatePath(space.dir)`；按平台分派；命令 spawn 失败 catch → 400 中文 message）。能力探测：启动时算一次存 `this.folderOpen`（`{ available, darwin|win32|linux }`），挂进 `GET /api/spaces` 响应的 `folderOpen` 字段。
- `src/public/spaces.js`：`openSpaceMenu` 里 Delete space 之前加 `Open folder`（`space` 存在且列表数据 `folderOpen.available` 才渲染；点击 `authFetch` POST → ok 则无动作（Finder 已弹）、失败 `showToast` 中文错误）。用列表缓存的 availability，不额外请求。
- FEATURES：SPACE-2x 新行（surfaces：`route:POST /api/spaces/:id/open`，菜单项 JS-built 登记「手工」——`addItem` 走 textContent 机器扫不到，同 Hibernate 先例）；同 commit。
- 测试：服务端路由测试（所有权 404、越界 400、平台分派 stub execFile、能力探测）；guard 读 spaces.js 断言菜单项存在；SMOKE 不加（无法在无头验证"弹出 Finder"，路由层已测）。

## 验证

`npm test` 全量（基线：仅 7 个已知历史项）；一次性实例实测：菜单项出现/隐藏两态、点击 200、Toast 错误路径（stub 坏命令）。
