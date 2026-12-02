# 定向 CDP 输入

优先使用嘉立创 EDA 编辑器 API。只有 API 不适用时，才用 `lceda-connect cdp input`（或 `lceda-cdp input`）和 MCP 工具 `cdp_input`，向已运行的指定 PCB 页面单次派发点击、有限按键或文本。

1. 用 `lceda-connect cdp targets --port PORT --json` 确认精确的 page target ID。用 `lceda-connect cdp docs active --port PORT --match TITLE --json` 核对当前 PCB UUID；标题命中不唯一时先停止，不猜目标。
2. `input` 必须显式提供端口、精确 target、当前 PCB UUID 和确认。点击坐标是目标顶层页面的视口 CSS 像素，不是 Windows 桌面坐标或板上坐标。

```text
lceda-connect cdp input click --port PORT --target TARGET --document PCB_UUID --x 600 --y 330 --confirm --json
lceda-connect cdp input key --port PORT --target TARGET --document PCB_UUID --key Escape --confirm --json
lceda-connect cdp input text --port PORT --target TARGET --document PCB_UUID --text 示例 --confirm --json
```

MCP 示例（`confirm` 必须为 `true`）：

```json
{
  "port": 9222,
  "target": "PAGE_TARGET_ID",
  "documentUuid": "PCB_UUID",
  "action": { "kind": "click", "x": 600, "y": 330 },
  "confirm": true
}
```

- 输入仅使用定向的 CDP。工具不启动客户端、不主动激活 Windows 窗口或移动系统指针，也不调用系统键鼠。点击须命中同源画布 iframe 内的 `canvas`；键盘要求画布已有合适的页面内焦点，文本要求其中已有普通可编辑控件的焦点。不满足时停止，不拉前台或静默改走其他通道。客户端收到输入后的窗口行为仍需真机核验。
- 模态框、目标身份变化等可能使操作被拒绝。输入守卫检查顶层和同源画布中的原生对话框、ARIA 对话框及已知 EDA 模态容器；类名含 `modal` 或 `dialog` 的普通控件不是模态证据。该检查不代表能检测 Windows 原生窗口或其他应用的弹窗。确认表示允许派发输入；请勿同时在同一 PCB 页面手工操作或从其他进程并发派发。
- 页面报告 `hidden` 时，模态守卫依据元素样式与尺寸，不用 `checkVisibility()` 的否定结果排除模态。这是派发前的保护，不代表支持在最小化窗口中派发输入。
- `protocol-acknowledged` 表示协议确认接收，不等于所需操作生效。请按动作回读 EDA 状态，例如选区、界面状态或截图。收到 `CDP_INPUT_UNCERTAIN` 时，先查结果，不要盲目重试。
- 客户端版本、页面焦点、被遮挡或最小化均可能影响输入是否生效。本功能不承诺这些状态下都可以操作，也不替代尚未移植的专用布局、布线或规则编辑流程。

## 隔离真机复验

使用已授权的测试会话和可弃用 PCB。先选择能安全回读效果的动作，然后在同一 Windows 桌面让另一应用保持前台。记录派发期间的前台窗口与系统指针位置，检查 EDA 回读已变化、Windows 前台窗口和指针未被工具改变。把「CDP 返回成功」「EDA 实际变化」和「Windows 前台未改变」分别记录；只有三者都有证据才算该场景通过。不要在用户日常工程上验证。

## 诊断：端点、页面状态和派发结果分开看

CLI 用 `--json`，MCP 看错误的 `details`。原错误码和 CLI 退出码不变；不要仅凭错误码决定重试。

| `details.stage`                              | 含义                                                                                                              | 下一步                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `endpoint`                                   | 无法取得有效 `/json/list`；`reason` 区分请求失败、超时、HTTP 错误和无效响应                                       | 在 EDA 所在系统检查回环端口；WSL NAT 下优先在 Windows 侧跑 MCP |
| `target-selection` / `connect`               | 目标缺失、歧义或身份无效；或已选中目标但 WebSocket 握手失败                                                       | 重新核对端口、精确 target 和活动 PCB；不要切到别的窗口兜底     |
| `pre-guard`                                  | 未发送输入；`reason` 指向文档、模态、页面内焦点等，`causeCode=CDP_TIMEOUT` 表示守卫求值超时，而不是已证实端口失联 | 保留现场，按原因回读；焦点指页面内画布状态，不是系统前台       |
| `dispatch` / `between-clicks` / `post-guard` | 已尝试输入，`delivery=unknown`；`dispatched` 是已获 CDP 确认的事件数，零也不能证明没有收到事件                    | 先从目标回读实际结果，不自动补发、重发或改走其他通道           |

`cdp_ui_state` 的 `pageObservation` 以及守卫拒绝时可能附带的 `details.pageObservation` 是页面观测：`visibility` 为 `visible` 或 `hidden`，`documentHasFocus` 是 DOM 焦点读数（`null` 为未取得）。观测缺失不等于不可见，`hidden` 不等于端点失联，DOM 焦点也不能证明 HWND 在 Windows 前台。若外部安装流程明确要求原生前台，须按该流程验证真实 Win32 状态；这两个字段不解除任何门禁。
