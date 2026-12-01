# 立项：页面 hidden 时输入守卫可能漏判真实模态

日期：2026-12-01。状态：离线修复完成，等待真机验收。

## 问题

定向输入（`cdp_input` / `cdp input`）在派发前用「打开的模态框」阻断输入。[守卫](../../src/cdp/input.ts#L569-L590) 原先对每个候选元素无条件调用 `el.checkVisibility()`：

```js
if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
  continue;
```

而[通用状态探针](../../src/cdp/modalProbe.ts#L18-L27)记录过 2026-11-11 的真机结论：窗口最小化或完全被遮挡时，`checkVisibility()` 对整页恒为 `false`，当时 5 个 1200×753 的对话框节点全被判为不可见。通用探针因此早就有「页面可见时才用 `checkVisibility`，否则退回几何判据」的分支，**输入守卫漏掉了这层保护**。

后果是安全方向的漏判：后台窗口里真的开着对话框时，守卫可能认为没有模态，从而放行一次点击/按键/文本。它不会让前台被误拦，但会让「模态存在时绝不派发」的承诺在后台下失效。

## 修复

`hasVisibleModal` 改为：

1. 先看元素自身的计算样式：`display: none`、`visibility: hidden` 或 `opacity: 0` 一律不算打开——这些判据在后台同样成立。
2. 只有当所在文档 `document.visibilityState === 'visible'` 时，才把 `checkVisibility()` 当作附加过滤（保留它对 `content-visibility`、`inert` 等情况的判断）。
3. 仍然要求 `width > 0 && height > 0`，并保留原有的语义/类名白名单（`dialog[open]`、ARIA 对话框、完整 `lc_modal` 类 token）。

iframe 内部文档的 `visibilityState` 跟随顶层页面，因此同一条逻辑对画布 iframe 里的模态同样适用。

## 离线验收

- `tests/cdp-input.test.ts`：页面 `hidden` 时，顶层与 iframe 内的真实模态对 click/key/text 都必须返回 `modal`；`hidden` 时 `display:none` 的容器不算打开；`visible` 时 `checkVisibility` 为 false 仍按原有语义跳过。
- [离线复现脚本](../reports/2026-11-30-cdp-modal-repro.mjs)：13 个场景全通过，含「等待编辑器 API 期间弹出模态」「双击中途弹出」两类时序用例。
- 定向输入测试 40/40，全量测试与静态检查通过。

## 真机中间结果（2026-12-01 23:2x，Chromium 146）

在被另一个窗口完全遮挡、但窗口未最小化（`IsIconic=false`、`IsWindowVisible=true`）时，页面 `visibilityState` 为 `hidden`。此时注入一个临时的 ARIA 对话框节点并即时移除，两套判据都命中 1：`checkVisibility()` **没有**对整页恒为 false——历史记录中的现象更可能对应最小化，而非单纯遮挡。

结论：这次修复对「遮挡」现状是等价的，不改变行为；它的实际价值在最小化（以及未来 Chromium 改变该 API 行为时）。因此真机验收必须覆盖**最小化**，不能只测遮挡。注入仅用于验证判据表达式，节点在同一次求值内移除，未派发任何输入。

## 真机验收结果（2026-12-01 23:5x）

用户授权后，用 `ShowWindow(SW_MINIMIZE)` 把 Blink 最小化（`IsIconic=true`），页面 `visibilityState=hidden`。在页面内注入一个 200×120 的 ARIA 对话框节点（同一次会话内注入、验证后移除），两套判据都命中 1：

| 判据                                                  | 最小化 + 模态节点 |
| ----------------------------------------------------- | ----------------- |
| 新规则（样式+几何，页面可见时才看 `checkVisibility`） | 命中 1            |
| 旧规则（无条件 `checkVisibility`）                    | 命中 1            |

`checkVisibility({visibilityProperty,opacityProperty})` 在最小化下仍返回 `true`，**2026-11-11「最小化后整页不可见」的现象在 EDA 4.1.105 / Chromium 146 上没有复现**。因此这次修改在本版本上是行为等价的防御性收紧，而不是修复一个可复现的当前缺陷。

工具级验证用当前源码构建的候选 MCP（暂存目录，未替换全局安装）对最小化页面调用 `cdp_input`：返回 `CDP_INPUT_GUARD`、`stage=pre-guard`、`reason=modal`、`delivery=not-sent`，选区读数 `0 → 0` 未变化。会话内 MCP 的同一次调用被决策引擎拦截（`plugin-consent-required`，要求先批准点击），未执行——这条路径没有产生任何派发。

收尾：移除探针节点、`ShowWindow` 还原窗口（`IsIconic=false`），测试副本 5 个文件指纹与基线一致。

## 真机验收（已按上节完成；下列步骤保留为复验清单）

需要一次「后台 + 打开对话框」的现场：

1. 在指定 Blink 副本上打开 `PCB1`，通过界面打开一个已知对话框（例如设计规则或差分对管理器）。
2. 保持对话框打开，把窗口最小化或让另一个窗口完全遮挡它。
3. 对该页面发一次 `cdp_input`（画布坐标），预期 `CDP_INPUT_GUARD`、`stage=pre-guard`、`reason=modal`、`delivery=not-sent`；独立回读确认选区未变化。
4. 关闭对话框后同样的窗口状态下再发一次，预期按几何命中判定（可能因最小化不可点击而被拒），记录实际结果。

验收只证明「后台 + 模态仍拦截」，不承诺最小化下的输入可用。

## 边界

- 不修改 G4、不自动抢前台、不启用系统输入。
- 不改变前台正常路径的行为；不放宽任何既有门禁。
- 发布与全局安装替换需另行批准。
