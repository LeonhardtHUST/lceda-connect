# 更新日志

本项目较重要的变更都记在这里。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号按 [语义化版本](https://semver.org/lang/zh-CN/) 走。

## [0.4.6] - 2026-12-02

- `mcp host` 自动查找 Windows 全局安装时，在发现的候选中优先选择包名匹配且版本最高的稳定版，减少 pnpm 升级后残留目录导致启动旧版 MCP 的情况。显式指定的入口仍优先。
- 加固 `cdp input` / `cdp_input` 的模态检查：页面报告 `hidden` 时，根据元素样式和尺寸判断，不以 `checkVisibility()` 的否定结果单独排除模态。实测 EDA Pro 4.1.105 / Chromium 146 的内置「设计规则」在最小化前后均被新旧守卫识别；未复现历史漏判，也不承诺最小化时可派发输入。

## [0.4.5] - 2026-12-01

- `cdp input` / `cdp_input` 不再把类名含 `modal` / `dialog` 的普通控件当成打开的模态框：守卫只识别原生 `dialog[open]`、ARIA 对话框语义和完整的 `lc_modal` 容器类，避免前台也拒发输入。确认位、文档身份、派发前后复查与结果未知不重发均保持不变。

## [0.4.4] - 2026-11-29

- `cdp input` / `cdp_input` 区分端点探测、目标匹配、WebSocket 握手、派发前守卫和派发后结果未知；保留已有错误码和退出码，错误详情说明是否已尝试发送。结果未知时先回读，不自动重试。
- `cdp_ui_state` 新增页面可见性和 DOM 焦点观测，不把它们当成 Windows 前台证据。既有输入门禁与客户端启动参数不变。

## [0.4.3] - 2026-11-29

- 修复 WSL `mcp host --port` 未跨系统传递的问题，并让 `--print-config` 包含必要的 `WSLENV` 映射。
- `cdp start` 探测到固定端口不可绑定时，启动前退避到 Chromium 动态分配；Windows 上验证端口归属而不是把其它浏览器当成 EasyEDA。
- `mcp host --start-client --port 0` 保留动态分配语义，并把 Windows CLI 验证的实际端口及 browser UUID 交给 MCP；不自动关停已有客户端。

## [0.4.2] - 2026-11-27

- 统一 CLI 调用约定：文档以 `lceda-connect` 为主体，明确免安装用 `npx -y lceda-connect`、全局安装后直接 `lceda-connect`；全局安装提供 `lceda-connect` / `lceda-cdp` / `lceda-bridge` / `lceda-mcp` 四个入口。
- 帮助输出补齐：全局帮助新增调用方式、安装命令、`help <命令组>` 与四个入口；新增 `help <命令组>` 路由，帮助优先于配置文件加载；MCP 帮助补充免安装写法。

## [0.4.1] - 2026-11-27

- 修正默认组 `env` 路由测试对 bridge 自检退出码的假设，使 0.4.x 能在 CI 上通过并发布。

## [0.4.0] - 2026-11-27

- 新增 MCP Streamable HTTP 传输：`lceda-mcp http` 默认只绑 `127.0.0.1:3939/mcp`，支持 `--host wsl`（自动取 WSL 虚拟网卡地址）、`--token`（Bearer）、`--stateless`、`/health` 与配置文件 `mcp.http`。
- 新增 `lceda-connect mcp host`：在 WSL 里以 stdio 拉起 Windows 侧 lceda-connect MCP（自动发现 Windows node 与全局安装、翻译 `/mnt` 配置路径、构造干净 Windows 环境），并提供 `--print-config` 输出可直接粘贴的客户端配置。实测 WSL 客户端握手成功，`lceda_info` 返回 `platform: win32`。
- MCP 传输层重构：`mcp/server.ts` 只保留组装核心与 `createServerFactory`，stdio→`mcp/transports/stdio.ts`、Streamable HTTP→`mcp/transports/http.ts`，`commands/mcp.ts` 作为 CLI composition root；新增 `McpServerFactory`/`TransportStartOptions`/`TransportHandle` 契约与适配器测试，新增 [架构说明](docs/architecture.md)。
- `mcp host` 新增 `--start-client`：委托 Windows 侧 `lceda-cdp status/start` 确保 EasyEDA 带调试端口运行；已在其它端口/无调试端口时只报错不杀进程，启动后轮询端点最多 45 秒。
- `lceda_status` 增加 CDP 应用识别：端口上是其它 Electron 应用（如思源笔记）时报 `wrong_application`，避免把任意 `/json/version` 当成嘉立创EDA。
- 安全加固：HTTP 服务只能由 `mcp http` 显式启动；其它动作即使带 `--host/--port/--token` 或 `LCEDA_HTTP_*` 也只告警不监听；非回环绑定强制要求 Bearer token（CLI 与传输层双重校验）。
- HTTP 传输补齐规范与安全细节：Host/Origin 校验、未知 session 404、stateless GET/DELETE 405、413 请求体上限、401 `WWW-Authenticate`、会话 30 分钟空闲回收（上限 64）；`mcp host` 支持 `--print-config` 告警、`LCEDA_ALLOWED_ROOTS` 翻译与 `PATH/Path` 兼容。
- 实测并记录 WSL NAT 边界：Windows 侧仅绑 `127.0.0.1` 的服务从 WSL 不可达（走宿主 IP 也超时）；绑 `0.0.0.0` 或 WSL 虚拟网卡地址才可达。HTTP 默认值因此保持回环，跨 OS 需显式 `--host wsl`。
- 新增执行环境自适应：只读自动发现 `windows-native` / `wsl2` / `linux-native` / `macos-native`，WSL2 再区分客户端在 Windows 宿主（`host`，默认）还是 WSL 虚拟机（`vm`）；`--env` 显式指定时跳过自动发现。
- 新增客户端可执行文件自动发现：Windows 安装目录/PATH，WSL2 + host 扫描 `/mnt` 并自动转换 Windows 路径，macOS 支持 `.app` 展开；显式 `--exe` 找不到时不回退。
- 新增配置优先级：显式参数 > 配置文件 > `.env` > 环境变量 > 默认；`--config`、`--env-file`、`--lceda-in`、`--windows-host` 对 CLI 与 MCP stdio 同时生效，`lceda env --json` 可查每项来源。
- 在线通道探测改为按环境展开地址：WSL2 NAT + 客户端在宿主时报 `cross_os_loopback` 并给出「Windows 侧跑 MCP / mirrored / 客户端装进 VM」三条路径；`cdp start` 在该组合下直接失败而不是空等 60 秒。
- `lceda_status` / `lceda_info` / `lceda-connect env` 增加环境、客户端路径、live strategy 与证据字段；新增 `env` 命令组。
- README 更正桌面端名称：Codex Desktop (ChatGPT Desktop)。
- MCP 客户端示例默认加载全部工具（含 CDP/Bridge/EDA），`--toolsets offline` 改为可选；DSH 的 args 改为逐行示例。

## [0.3.0] - 2026-11-25

- 新增 `extension inspect` 离线预检，以及 Windows 嘉立创 EDA 专业版 4.1.105 中文界面的实验性安装、卸载命令；写操作须 `--confirm` 与 `--isolated-profile`，拒绝 `--headless`。
- 已在 4.1.105 的弱隔离环境中完成安装/回读、权限关闭与开启、卸载及 N1–N8 负例演练；独立操作系统用户或虚拟机的 §4.1 验收仍未完成，保持“实验性”定位。
- 仓库新增 DeepSeek Harness 的 WSL 本地 MCP 集成（`integrations/dsh-local-mcp`，不随 npm 包发布）。

## [0.2.0] - 2026-11-20

- 新增实验性的 `cdp input` 和 MCP `cdp_input`，可向指定 PCB 页面派发点击、有限按键和文本。请求需显式确认并通过页面、文档与焦点检查；工具不主动将窗口切到前台，也不调用系统键鼠。已通过模拟回归，真实客户端后台输入仍待验证。
- 兼容嘉立创 EDA 专业版 4.1.105：启动时不再传入该版本不识别的 `--remote-debugging-address` 参数。

## [0.1.1] - 2026-11-19

- 更新 npm 安装说明和公开源码链接。此补丁不改运行时代码，用于验证 GitHub Actions 的 npm Trusted Publishing。

## npm 首发与合并版本更新

### 破坏性变化

- bridge 的 agent 端（`/execute`、`/eda-windows`、`/eda-windows/select` 和 `/eda` 以外的 WebSocket）现在需要 token。本工具的 CLI 和 MCP 客户端自动读取；旧的外部脚本（如直接调 `/execute` 的 Python）要带请求头 `X-Lceda-Bridge-Token`，或在启动 bridge 的环境里设 `LCEDA_BRIDGE_AUTH=off`。已装的编辑器扩展不受影响。

### 新增

- README 新增 Codex、DeepSeek Harness、Claude Code 的 stdio Quick Start；打包检查覆盖本地 tarball 安装与两个 npx 入口。
- 新增 npm 发布工作流和 Trusted Publisher 配置手册；自动发布默认关闭。
- bridge 启动时生成 token，写入 `LCEDA_BRIDGE_RUNTIME` 下的 `token-<端口>.txt`，也可用 `LCEDA_BRIDGE_TOKEN` 指定；`/health` 免 token。
- `LCEDA_BRIDGE_ALLOWED_ORIGINS` 用来放行带 Origin 的 agent 端来源。
- 客户端 token 无效时报 `BRIDGE_UNAUTHORIZED`。
- MCP 对象结果同时返回 `structuredContent`。
- 超过 64 KiB 的 MCP 结果完整落盘到 `~/.lceda-connect/results/`（受 `LCEDA_CONNECT_HOME` 影响，保留最近 50 个），返回 JSON 摘要和 `resource_link`，用 `lceda://results/{id}` 读回。
- `lceda-connect mcp --toolsets` 与 `LCEDA_TOOLSETS` 可按 `core` / `offline` / `live` 或具体领域裁剪工具，`core` 总是保留。
- MCP 支持请求取消（报 `CANCELLED`）；`sim_run`、`eprj3_gates` 等长任务发送进度通知。
- MCP 写路径策略：只允许客户端 roots、`LCEDA_ALLOWED_ROOTS` 和默认根（当前目录、系统临时目录、connect home），越界报 `PATH_NOT_ALLOWED`；`LCEDA_ALLOWED_ROOTS=*` 关闭限制，读路径不受限。
- GitHub Actions：Windows / Linux × Node 22、24 跑 check、test、pack 和包体积门禁；Node 20.11 job 用 Node 24 构建后运行同一份 dist 产物（CLI、MCP 工具清单、MCP stdio 握手、库入口）；单独一个 job 跑真实 ngspice。Node 20.11 上不跑 vite-plus，因为 `vite-plus@1.6` 的 engines 是 `^22.18.0 || ^24.11.0 || >=26.0.0`。

### 变更

- pnpm 版本改由 `package.json` 的 `packageManager`（`pnpm@12.21.0`）声明，`pnpm-lock.yaml` 同步写入包管理器解析结果；CI 不再单独传 pnpm 版本，直接从 `packageManager` 读取。
- `exports["."]` 改为条件导出 `{ "types": "./dist/index.d.mts", "default": "./dist/index.mjs" }`。
- skills 资源改为模板 `lceda://skills/{+path}`。
- 超限的 MCP 结果不再截断，改为落盘加摘要（此前是截断并在 `_meta` 注明大小）。
- `cdp_eval` 改为保守的只读判定：只有形如 `getX` / `isX` / `hasX` / `listX` / `findX` / `queryX` / `searchX` 的命名空间调用和普通 DOM 读取直接执行，其余都要 `confirm: true`；`allowSideEffects` 保留为弃用别名。
- 子进程超时或取消时清理整棵进程树，每路输出上限 8 MiB。
- Python 自动探测跳过 `.bat` / `.cmd` 壳；显式指定批处理解释器时，含 shell 元字符的参数会被拒绝。
- 默认 npm 包的分发范围：不包含 `assets/api-docs/`（含检索索引）和 `assets/skills/easyeda-api/` 原文；官方 CLI 文档副本（`docs/vendor/`）本来就不随包发布。只装包时离线 API 文档检索需要 `LCEDA_CONNECT_ASSETS` 指向自备资产，格式校验不受影响。
- 更新第三方致谢与许可说明：easyeda-api-skill 快照 `002a39d` 没有独立 LICENSE，只有 `SKILL.md` 的 front matter 声明 MIT，不推广到全仓素材与脚本；内置 Bridge 服务的移植实现许可范围仍待核对。
- 首个 npm 发行版为 [`0.1.0`](https://www.npmjs.com/package/lceda-connect/v/0.1.0)，于 2026-11-19 发布。

### 安全

- bridge 只接受回环 Host（其他返回 421），去掉通配 CORS。
- agent 端带 Origin 的请求默认返回 403；`/eda` 拒绝 null Origin，防止沙箱 iframe/data 页面冒充编辑器连接。旧连接关闭时不会删除已重连的新窗口映射。
- 请求体 4 MiB、`code` 1 MiB、WebSocket 载荷 16 MiB、待决请求 64 个的上限，超出分别返回 413 / 503。
- `bridge stop` 只结束经确认属于本工具的进程。

- 构建关闭自动重写 exports，`vp pack` 保留项目声明的 types/default 条件导出。
- 超限结果按完整原文归档，POSIX 新目录/文件以 0700/0600 创建；文档明确说明未自动脱敏，写路径策略不隔离不可信的脚本与仿真输入。

## [0.1.0] - 2026-11-17

首个合并版本。9 个 EasyEDA / LCEDA 源仓库按 [合并方案](docs/merge-plan.md) 的处置表并进本仓库，处置方式是 TS 移植、assets 数据、sidecar 封装三类混用。

### 新增

- MCP stdio 服务（`lceda-mcp`，也可以用 `lceda-connect mcp` 启动），共 51 个工具，分连接、编辑器动词、API 文档、格式、工程文件、仿真、知识文档几组注册。
- CLI 命令组共 9 个：原有的 `cdp`、`bridge`，新增的 `api`、`format`、`epro2`、`eprj3`、`sim`、`eda`，以及 `mcp`。`cdp`、`bridge` 原有的动作和选项没动。
- 内置 AI Bridge 服务：`lceda-bridge` 找不到外部 `bridge-server.mjs` 时改用内置版本，端口和字段与源仓库保持一致。
- `assets/` 随 npm 包发布，包括格式 schema 与图元文档、各技能的 SKILL.md、仿真模型库和 sidecar 脚本；API 参考与 easyeda-api 技能原文不随 npm 包发布。运行时通过 `new URL(..., import.meta.url)` 定位。
- `.epro2` 工程解析：ZIP 解包（GBK 成员名）、记录归约、库表、原理图连通性、PCB 网表与几何、两版 diff、六段报告。
- `.eprj3` 记录层：解析与格式化、按 ticket 归约、工程检视、格式门、网表导出。
- ngspice 仿真：网表与 deck 生成、raw 解析、指标计算、叠层估算。没装 ngspice 时相关用例走跳过分支。
- 格式校验与文档检索：297 个 JSON Schema 配一个无依赖校验器，API 文档在构建期生成检索索引。

### 已知问题

- ngspice-sim 的 override、行为级模型、IBIS 三层暂未移植，走 sidecar 过渡；网表生成遇到没有模型的 IC 会排除掉，strict 模式报 `UNMAPPED_IC`。
- eprj3 的 `eval.js`、`make-board.js` 依赖源仓库的 `test/capture`，没有随 sidecar 收进来，已从白名单排除。
- easyeda-connect 的离线布局布线求解器、丝印系列、规则门禁未移植，原因和后续路线见 `assets/skills/easyeda-connect/SOURCE.md`。
