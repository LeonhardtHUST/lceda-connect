import { z } from "zod";

import { isOpaqueReference } from "../cdp/documentView.ts";
import { redact, redactDeep } from "../cdp/redact.ts";
import { publicWindowLabel, publicWindowsView } from "./publicView.ts";
import { FixedReadViewError, fixedReadValueView } from "../eda/readView.ts";
import { planBridgeWindowRecovery } from "../mcp/resultPolicy.ts";
import { ToolError, defineTool, type ToolDef, type ToolContext } from "../mcp/types.ts";
import {
  BridgeClientError,
  bridgeErrorHint,
  bridgeReadTargets,
  discover,
  discoverCandidates,
  discoverReadEndpoint,
  executeWithReceipt,
  selectWindow,
  windows,
} from "./client.ts";
import {
  BRIDGE_MAX_CODE_BYTES,
  BRIDGE_PORT_END,
  BRIDGE_PORT_START,
  BRIDGE_SERVICE_ID,
  WRITE_RESTRICTION,
  bridgeAdvertisesPinnedReads,
  isFixedEditorRead,
  makeDeadline,
} from "./protocol.ts";

/**
 * bridge 相关的 MCP 工具。
 *
 * 通过 HTTP 探测和选择窗口；执行入口只接受内置固定只读脚本。
 * 兼容确认不会授予任意代码执行权限。
 */

function portRange(ctx: ToolContext): [number, number] {
  return [ctx.cfg.bridge.portFirst, ctx.cfg.bridge.portLast];
}

function rethrow(error: unknown): never {
  if (error instanceof BridgeClientError) {
    throw new ToolError(error.code, redact(error.message), {
      hint: bridgeErrorHint(error.code),
      ...(error.details === undefined ? {} : { transport: redactDeep(error.details) }),
    });
  }
  throw error;
}

export const bridgeStatusTool = defineTool({
  name: "bridge_status",
  description:
    "查看本机 EasyEDA bridge 的运行状态：端口、EDA 窗口连接数、当前激活窗口、待处理请求数。" +
    "只读 HTTP 探测，不会启动服务。pinnedReadsAdvertised 只表示服务声明支持目标绑定读取，不代表已验证调用。" +
    "找不到服务时返回 running: false。",
  input: {},
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (_args, ctx) => {
    const [portFirst, portLast] = portRange(ctx);
    const endpoint = await discover({
      portFirst,
      portLast,
      host: ctx.cfg.bridge.host,
      signal: ctx.signal,
    });
    if (!endpoint) {
      return {
        running: false,
        service: BRIDGE_SERVICE_ID,
        portRange: [portFirst, portLast],
        hint: bridgeErrorHint("NO_BRIDGE"),
      };
    }
    const health = endpoint.health;
    return {
      running: true,
      port: endpoint.port,
      service: health.service,
      edaConnected: Boolean(health.edaConnected),
      edaWindowCount: Number(health.edaWindowCount ?? 0),
      activeWindowId: publicWindowLabel(health.activeWindowId),
      pendingRequests: Number(health.pendingRequests ?? 0),
      ...(Number.isFinite(health.timestamp) && { timestamp: health.timestamp }),
      pinnedReadsAdvertised: bridgeAdvertisesPinnedReads(health),
    };
  },
});

export const bridgeWindowsTool = defineTool({
  name: "bridge_windows",
  description:
    "核实发现范围只有一个 Bridge 端点后列出其 EasyEDA 窗口；多实例或未核实端口时停止。" +
    "instanceVerified 仅表示健康读数与列表的实例标识一致，不是目标读写授权。" +
    "可用显示未被脱敏的 ID 消除只读调用的歧义；脱敏标签不可作为目标。不要用另一个窗口重新派发结果未知的操作。",
  input: {},
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (_args, ctx) => {
    try {
      const [portFirst, portLast] = portRange(ctx);
      const endpoint = await discoverReadEndpoint({
        portFirst,
        portLast,
        host: ctx.cfg.bridge.host,
        signal: ctx.signal,
      });
      if (!endpoint) {
        throw new BridgeClientError(
          "NO_BRIDGE",
          `端口区间 ${portFirst}-${portLast} 里没有 ${BRIDGE_SERVICE_ID}`,
        );
      }
      const list = await windows(endpoint.port, {
        host: ctx.cfg.bridge.host,
        signal: ctx.signal,
      });
      const expected = endpoint.health.serverInstanceId;
      if (expected !== undefined && expected !== list.serverInstanceId) {
        throw new BridgeClientError(
          "TARGET_CHANGED",
          "Bridge 实例在窗口观察期间发生变化或无法复核。",
        );
      }
      return {
        port: endpoint.port,
        instanceVerified: typeof expected === "string" && expected.length > 0,
        ...publicWindowsView(list),
      };
    } catch (error) {
      rethrow(error);
    }
  },
});

export const bridgeSelectWindowTool = defineTool({
  name: "bridge_select_window",
  description:
    "把 bridge 的当前激活窗口切换成指定 windowId；不修改设计数据。" +
    "windowId 从 bridge_windows 取；有多个候选时，bridge_execute 仍须显式指定目标。",
  input: {
    windowId: z.string().min(1).describe("目标窗口 id，如 bridge_windows 返回的 win-abc"),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async ({ windowId }, ctx) => {
    try {
      const [portFirst, portLast] = portRange(ctx);
      const endpoint = await discover({
        portFirst,
        portLast,
        host: ctx.cfg.bridge.host,
        signal: ctx.signal,
      });
      if (!endpoint) {
        throw new BridgeClientError(
          "NO_BRIDGE",
          `端口区间 ${portFirst}-${portLast} 里没有 ${BRIDGE_SERVICE_ID}`,
        );
      }
      const result = await selectWindow(endpoint.port, windowId, {
        host: ctx.cfg.bridge.host,
        signal: ctx.signal,
      });
      return {
        port: endpoint.port,
        success: true,
        activeWindowId: publicWindowLabel(result.activeWindowId ?? windowId),
      };
    } catch (error) {
      rethrow(error);
    }
  },
});

export const bridgeExecuteTool = defineTool({
  name: "bridge_execute",
  executionAvailability: "restricted",
  description:
    "受限 Bridge 兼容入口，只允许与服务端内置只读脚本完全匹配的代码。" +
    "配置的端口范围内必须只发现一个 Bridge 实例，目标窗口必须唯一；无法确认执行结果时不会重发。" +
    "confirm 不会绕过服务端策略。" +
    "此兼容入口仍需 confirm；常规调用请使用专用文档或板面观察工具。",
  input: {
    code: z.string().min(1).describe("内置受审计脚本的完整固定源码"),
    windowId: z.string().optional().describe("目标窗口 id；不指定时仅接受唯一候选"),
    timeoutMs: z
      .number()
      .int()
      .min(1_000)
      .max(120_000)
      .optional()
      .describe("发现、选择与等待共用的时间预算（毫秒，默认 35000）"),
    confirm: z.boolean().optional().describe("兼容确认字段，不代表服务端授权"),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  handler: async ({ code, windowId, timeoutMs, confirm }, ctx) => {
    if (Buffer.byteLength(code, "utf8") > BRIDGE_MAX_CODE_BYTES) {
      throw new ToolError("CODE_TOO_LARGE", `code 超过 ${BRIDGE_MAX_CODE_BYTES} 字节上限。`);
    }
    if (!isFixedEditorRead(code)) {
      throw new ToolError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION);
    }
    if (confirm !== true) {
      throw new ToolError("CONFIRM_REQUIRED", "固定只读脚本的兼容入口需要 confirm: true。", {
        preview: {
          tool: "bridge_execute",
          windowId: windowId === undefined ? "(unique)" : redact(windowId),
        },
      });
    }
    const deadline = makeDeadline(timeoutMs ?? 35_000);
    const signal = AbortSignal.any([ctx.signal, deadline.signal]);
    const host = ctx.cfg.bridge.host;
    try {
      const [portFirst, portLast] = portRange(ctx);
      const endpoints = await discoverCandidates({ portFirst, portLast, host, signal });
      if (endpoints.length === 0) {
        throw new BridgeClientError(
          "NO_BRIDGE",
          `端口区间 ${portFirst}-${portLast} 里没有 ${BRIDGE_SERVICE_ID}`,
        );
      }
      if (endpoints.length !== 1) {
        throw new BridgeClientError(
          "TARGET_AMBIGUOUS",
          "发现多个 Bridge 实例，请缩小已配置的端口范围。",
          {
            ports: endpoints.map(({ port }) => port),
          },
        );
      }
      const endpoint = endpoints[0]!;
      if (!bridgeAdvertisesPinnedReads(endpoint.health)) {
        throw new ToolError(
          "BRIDGE_READ_PROTOCOL_UNSUPPORTED",
          "该 Bridge 未声明支持目标绑定读取。请使用兼容版本，不要降级执行协议。",
          { port: endpoint.port },
        );
      }
      const remainingForList = deadline.remaining();
      signal.throwIfAborted();
      if (!remainingForList) throw new BridgeClientError("TIMEOUT", "窗口选择前已耗尽读取预算。");
      const listed = await windows(endpoint.port, { host, signal, timeoutMs: remainingForList });
      const targets = bridgeReadTargets(listed, endpoint.health.serverInstanceId).filter(
        (target) => windowId === undefined || target.transportTargetId === windowId,
      );
      if (targets.length !== 1) {
        // Only this guard has the original complete enumeration. Never derive hints by parsing errors.
        const candidateIds = targets.map(({ transportTargetId }) =>
          isOpaqueReference(transportTargetId) &&
          publicWindowLabel(transportTargetId) === transportTargetId
            ? transportTargetId
            : null,
        );
        const recovery = planBridgeWindowRecovery(
          {
            candidateIds,
            candidatesComplete: candidateIds.every((id) => id !== null),
          },
          ctx.registrySnapshot,
        );
        throw new ToolError(
          targets.length === 0 ? "NOT_CONNECTED" : "TARGET_AMBIGUOUS",
          targets.length === 0
            ? "没有匹配的已连接 Bridge 窗口；未派发读取。"
            : "未唯一选中 Bridge 窗口；未派发读取。",
          { port: endpoint.port, observedCandidateCount: targets.length, recovery },
        );
      }
      const remainingForRead = deadline.remaining();
      signal.throwIfAborted();
      if (!remainingForRead) throw new BridgeClientError("TIMEOUT", "派发前已耗尽读取预算。");
      const pinned = targets[0]!;
      const receipt = await executeWithReceipt(endpoint.port, code, {
        target: pinned,
        timeoutMs: remainingForRead,
        host,
        signal,
      });
      return {
        port: endpoint.port,
        windowId: publicWindowLabel(pinned.transportTargetId),
        result: fixedReadValueView(code, receipt.result),
      };
    } catch (error) {
      // Presentation errors report no valid readout, not permission to retry.
      if (error instanceof FixedReadViewError) {
        throw new ToolError(error.code, error.message, {
          read: error.read,
          reasonCode: error.viewReason,
          retrySafe: false,
        });
      }
      // Client cancellation is not proof that a dispatched operation stopped.
      if (error instanceof BridgeClientError) rethrow(error);
      if (ctx.signal.aborted) throw new ToolError("CANCELLED", "bridge 请求在派发前已取消。");
      if (deadline.signal.aborted) throw new ToolError("TIMEOUT", "派发前已耗尽读取预算。");
      throw error;
    }
  },
});

export const bridgeTools: ToolDef[] = [
  bridgeStatusTool,
  bridgeWindowsTool,
  bridgeSelectWindowTool,
  bridgeExecuteTool,
];

/** 供初始化信息展示：默认端口区间。 */
export const BRIDGE_DEFAULT_PORT_RANGE: readonly [number, number] = [
  BRIDGE_PORT_START,
  BRIDGE_PORT_END,
];
