import { z } from "zod";

import { planPageSelectionRecovery } from "../mcp/resultPolicy.ts";
import {
  ToolError,
  defineTool,
  withToolErrorReferences,
  type ToolContext,
  type ToolDef,
} from "../mcp/types.ts";
import { Board, detectState, normalizeState, readBoardSelectionEvidence } from "./board.ts";
import {
  discover,
  endpointUrl,
  parsePortRange,
  resolveEndpoint,
  versionBrowser,
  versionWebSocketUrl,
  type DiscoverResult,
} from "./discover.ts";
import { activeDocument, listDocuments, openDocument } from "./docs.ts";
import { documentListView, documentView, openedDocumentView } from "./documentView.ts";
import { discoverView, isPublicTargetId, targetView } from "./endpointView.ts";
import { evaluateInContext, prepareFixedUiEval } from "./eval.ts";
import { sendCdpInput } from "./input.ts";
import { cdpInputActionSchema } from "./inputSchema.ts";
import { parsePageObservation } from "./pageObservation.ts";
import { REDACTED, redact, redactDeep } from "./redact.ts";
import { screenshotToFile } from "./screenshot.ts";
import { listTargetSnapshot } from "./targets.ts";
import { asCdpError } from "./errors.ts";

/**
 * CDP 连接层的 MCP 工具。
 *
 * 前置条件（每个工具的描述里都写了）：客户端必须用 `lceda-connect cdp start`
 * 带 `--remote-debugging-port` 启动；已运行的实例无法事后追加调试端口。
 * 只连回环地址，不读 cookie / 凭据。
 */

const HOST = "127.0.0.1";

/** 把任意领域异常转成 ToolError（保留 code / details）。 */
function fail(error: unknown): never {
  if (error instanceof ToolError) throw error;
  const cdpError = asCdpError(error);
  const code = /^[A-Z][A-Z0-9_]{0,63}$/u.test(cdpError.code) ? cdpError.code : "CDP_ERROR";
  throw new ToolError(code, redact(cdpError.message), redactDeep(cdpError.details));
}

function portArg(args: { port?: number }, ctx: ToolContext): number | undefined {
  return args.port ?? ctx.cfg.cdp.port;
}

function requireEndpoint(endpoint: DiscoverResult | null, fallback: string): DiscoverResult {
  if (!endpoint) {
    throw new ToolError(
      "CDP_NOT_FOUND",
      `没有可用的 CDP 端点（${fallback}）。先跑 cdp_discover；` +
        "若客户端不是用 `lceda-connect cdp start` 启动的，请彻底退出后重新带调试端口启动。",
    );
  }
  return endpoint;
}

async function openBoard(
  ctx: ToolContext,
  options: {
    port?: number;
    match?: string;
    index?: number;
    docType?: string | readonly string[] | null;
  },
): Promise<Board> {
  try {
    return await Board.open({
      host: HOST,
      port: options.port ?? ctx.cfg.cdp.port,
      match: options.match,
      index: options.index,
      docType: options.docType ?? null,
      env: ctx.env,
      signal: ctx.signal,
    });
  } catch (error) {
    // Trust only Board's local preflight marker, never arbitrary CDP error details.
    const evidence = readBoardSelectionEvidence(error);
    if (!evidence) throw error;
    const candidateIds = evidence.candidateIds.map((id) => (isPublicTargetId(id) ? id : null));
    const recovery = planPageSelectionRecovery(
      {
        candidateIds,
        candidatesComplete: evidence.candidatesComplete && candidateIds.every((id) => id !== null),
      },
      ctx.registrySnapshot,
    );
    const diagnostic = new ToolError(
      "PAGE_SELECTION",
      "未唯一选中编辑器窗口；未连接目标页面，也未派发操作。",
      {
        port: evidence.port,
        recovery,
      },
    );
    throw withToolErrorReferences(
      diagnostic,
      recovery.candidateTargets.map(({ id }, index) => ({
        path: ["recovery", "candidateTargets", String(index), "id"],
        value: id,
      })),
    );
  }
}

const PORT_FIELD = z
  .number()
  .int()
  .min(1)
  .max(65535)
  .optional()
  .describe("CDP 调试端口；省略时先读 profile 的 DevToolsActivePort，再试配置端口");

const MATCH_FIELD = z
  .string()
  .optional()
  .describe("窗口标题或 URL 的子串，用于在多窗口里选一个 page；命中不唯一会报错停手");

export const cdpDiscoverTool = defineTool({
  name: "cdp_discover",
  description:
    "发现并验证本机立创EDA专业版的 CDP 端点（只读）。前置条件：客户端必须用 " +
    "`lceda-connect cdp start` 带调试端口启动（已运行的实例无法事后追加端口）。" +
    "判定标准是 /json/version 同时返回 Browser 与 Protocol-Version；" +
    "uuidMatch 表示 profile 端口文件里的 browser uuid 与当前实例是否一致，优先使用 uuid 匹配的端点。" +
    "调试 WebSocket 地址作为敏感数据遮蔽；请用 endpoint 和工具本身定位，不直接连接调试地址。" +
    "没有任何可用端点时返回 CDP_NOT_FOUND 错误，details 里带各候选端口的诊断明细。",
  input: {
    port: PORT_FIELD,
    scan: z.string().optional().describe("附加扫描的端口区间，形如 9200-9300（一般不需要）"),
    host: z
      .string()
      .optional()
      .describe("探测地址；默认取当前环境推导（WSL2 下通常是 Windows 宿主地址）"),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const hosts = args.host ? [args.host] : ctx.cfg.cdp.hosts;
      let host = hosts[0] ?? "127.0.0.1";
      let output = await discover(host, {
        port: portArg(args, ctx),
        scan: parseScan(args.scan),
        env: ctx.env,
        signal: ctx.signal,
        allowedHosts: ctx.cfg.cdp.hosts,
      });
      for (const candidate of hosts.slice(1)) {
        if (output.usable.length > 0) break;
        host = candidate;
        output = await discover(host, {
          port: portArg(args, ctx),
          scan: parseScan(args.scan),
          env: ctx.env,
          signal: ctx.signal,
          allowedHosts: ctx.cfg.cdp.hosts,
        });
      }
      const best = output.usable[0] ?? null;
      if (!best) {
        throw new ToolError(
          "CDP_NOT_FOUND",
          `候选地址（${hosts.join(" → ")}）的端口都不响应 /json/version：不像 CDP，或端口文件已经过期。` +
            "请确认客户端是用 `lceda-connect cdp start` 带调试端口启动的。",
          {
            livePorts: output.livePorts,
            hosts,
            results: output.results.map(discoverView),
          },
        );
      }
      return {
        found: true,
        host,
        endpoint: endpointUrl(host, best.port),
        browser: redact(versionBrowser(best.version)) || null,
        webSocketDebuggerUrl: versionWebSocketUrl(best.version) ? REDACTED : null,
        livePorts: output.livePorts,
        results: output.results.map(discoverView),
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpTargetsTool = defineTool({
  name: "cdp_targets",
  description:
    "列出本机立创EDA专业版的 CDP target（page / iframe / worker / service_worker），只读。" +
    "前置条件：客户端用 `lceda-connect cdp start` 启动。标题与 URL 已脱敏（账号字段替换为 <REDACTED>）。" +
    "PCB / 原理图是主页面里的 iframe，不是独立窗口；文档列表与当前焦点请用 cdp_doc_list / cdp_doc_active。",
  input: { port: PORT_FIELD },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const endpoint = requireEndpoint(
        await resolveEndpoint(HOST, {
          port: portArg(args, ctx),
          env: ctx.env,
          signal: ctx.signal,
        }),
        "端口自动发现失败",
      );
      const { targets, complete } = await listTargetSnapshot(
        HOST,
        endpoint.port,
        undefined,
        ctx.signal,
      );
      if (!complete) {
        throw new ToolError(
          "CDP_TARGET_LIST_INCOMPLETE",
          "CDP 未返回完整的目标列表；这不等于没有窗口。",
          {
            port: endpoint.port,
          },
        );
      }
      return {
        port: endpoint.port,
        endpoint: endpointUrl(HOST, endpoint.port),
        browser: redact(versionBrowser(endpoint.version)) || null,
        targets: targets.map(targetView),
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpEvalTool = defineTool({
  name: "cdp_eval",
  executionAvailability: "restricted",
  description:
    "受限 CDP 读取。当前只执行顶层 UI 的 document.readyState 或 document.visibilityState。" +
    "未指定 index 时要求唯一编辑器窗口；指定时按序号选页。其他表达式、通用 API 和换路不开放。" +
    "confirm 不能绕过限制。" +
    "编辑器状态与设计数据优先使用专用只读工具。",
  input: {
    expression: z.string().min(1).describe("固定顶层 UI 只读属性"),
    context: z.enum(["api", "ui"]).optional().describe("固定读取必须指定 ui；api 不支持"),
    match: MATCH_FIELD,
    index: z.number().int().min(0).optional().describe("显式 page 序号"),
    allowSideEffects: z.boolean().optional().describe("已弃用；不会放开其它表达式"),
    confirm: z.boolean().optional().describe("旧版兼容字段，不会放开其它表达式"),
    port: PORT_FIELD,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const plan = prepareFixedUiEval({ context: args.context, expression: args.expression });
      const board = await openBoard(ctx, {
        port: args.port,
        match: args.match,
        index: args.index,
        docType: plan.wantDocType,
      });
      try {
        const outcome = await evaluateInContext(board.session, plan, ctx.signal);
        return {
          context: plan.context,
          page: redact(board.title),
          port: board.port,
          value: outcome.value,
          type: outcome.type,
        };
      } finally {
        board.close();
      }
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpScreenshotTool = defineTool({
  name: "cdp_screenshot",
  description:
    "截取立创EDA专业版当前页面可视区并保存为 PNG（写文件，不改设计数据）。" +
    "前置条件：客户端用 `lceda-connect cdp start` 启动。" +
    "可选 fit 先缩放到板框、hideLayers 临时隐藏层（截完自动恢复）。" +
    "截图可能含账号、工程名、器件编号，外发前请自行确认。选页命中数不等于 1 时报错。",
  input: {
    outPath: z.string().min(1).describe("PNG 输出路径（必填；相对路径按当前工作目录解析）"),
    fit: z.boolean().optional().describe("截图前缩放到板框（PCB 文档）"),
    hideLayers: z
      .array(z.number().int().min(0))
      .optional()
      .describe("截前临时隐藏的层 id；截完自动恢复"),
    match: MATCH_FIELD,
    index: z.number().int().min(0).optional().describe("显式 page 序号"),
    port: PORT_FIELD,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      const outputPath = await ctx.resolveWritePath(args.outPath);
      const board = await openBoard(ctx, {
        port: args.port,
        match: args.match,
        index: args.index,
      });
      try {
        const result = await screenshotToFile(board.session, outputPath, {
          fit: args.fit,
          hideLayers: args.hideLayers,
        });
        return { ...result, page: redact(board.title), port: board.port };
      } finally {
        board.close();
      }
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpDocListTool = defineTool({
  name: "cdp_doc_list",
  description:
    "列出当前工程内可打开的 PCB 与原理图页（含 uuid），只读。前置条件：客户端用 " +
    "`lceda-connect cdp start` 启动，且已打开一个工程。走编辑器 API，不用坐标点击。",
  input: { match: MATCH_FIELD, port: PORT_FIELD },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const board = await openBoard(ctx, { port: args.port, match: args.match });
      try {
        const listed = await listDocuments(board);
        return {
          page: redact(board.title),
          port: board.port,
          ...documentListView(listed),
        };
      } finally {
        board.close();
      }
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpDocActiveTool = defineTool({
  name: "cdp_doc_active",
  description:
    "读取当前拥有输入焦点的文档（PCB / 原理图页），只读。前置条件：客户端用 " +
    "`lceda-connect cdp start` 启动。按焦点接口判定，via 字段说明是哪条接口给出的答案；" +
    "没有活动文档时 kind=none。",
  input: { match: MATCH_FIELD, port: PORT_FIELD },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const board = await openBoard(ctx, { port: args.port, match: args.match });
      try {
        const active = await activeDocument(board);
        return { page: redact(board.title), port: board.port, active: documentView(active) };
      } finally {
        board.close();
      }
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpDocOpenTool = defineTool({
  name: "cdp_doc_open",
  description:
    "按名字或 uuid 打开工程内文档并切换焦点（不改设计数据）。前置条件：客户端用 " +
    "`lceda-connect cdp start` 启动，且已打开一个工程。name 与 uuid 必须且只能给一个；" +
    "名称多义会报错并给出候选数量；用 cdp_doc_list 查看文档。openDocument 只建标签页，activateDocument 才换焦点，" +
    "因此默认会激活并回读 active_after 校验：焦点没落到目标文档就报 DOC_FOCUS_MISMATCH。" +
    "waitForDocumentReady 在 V4.1.78 恒为 false（alpha 接口），ready.note 会说明，不要把 ready:false 当失败。",
  input: {
    name: z.string().optional().describe("文档名（PCB 名或原理图页名），与 uuid 二选一"),
    uuid: z.string().optional().describe("文档 UUID，与 name 二选一"),
    kind: z.enum(["pcb", "sch", "auto"]).optional().describe("限定文档类型，默认 auto"),
    activate: z.boolean().optional().describe("打开后是否切换焦点，默认 true"),
    wait: z.boolean().optional().describe("激活后是否等就绪，默认 true"),
    timeoutMs: z
      .number()
      .int()
      .min(0)
      .max(300_000)
      .optional()
      .describe("就绪等待毫秒数，默认 30000"),
    match: MATCH_FIELD,
    port: PORT_FIELD,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      // 先做参数校验，避免为了一个用法错误去连客户端
      if (Boolean(args.name) === Boolean(args.uuid)) {
        throw new ToolError("DOC_USAGE", "需要 name 或 uuid 且只能给一个");
      }
      const board = await openBoard(ctx, { port: args.port, match: args.match });
      try {
        const opened = await openDocument(board, {
          name: args.name,
          uuid: args.uuid,
          kind: args.kind,
          activate: args.activate,
          wait: args.wait,
          timeoutMs: args.timeoutMs,
        });
        return {
          page: redact(board.title),
          port: board.port,
          ...openedDocumentView(opened),
        };
      } finally {
        board.close();
      }
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpUiStateTool = defineTool({
  name: "cdp_ui_state",
  description:
    "只读读取编辑器状态：是否处于历史预览态、是否有可见模态对话框、当前工程与文档类型，" +
    "并给出 writable / blocked 结论（历史预览态或模态框存在时写操作会静默失败，必须先处理）。" +
    "页面可见性和页面焦点仅供诊断，不代表 Windows 前台。" +
    "前置条件：客户端用 `lceda-connect cdp start` 启动。modal 项带可点句柄；blocked 文案分成" +
    "「安全关闭」与「提交类（勿点）」两栏，不要把提交类按钮当关闭用。",
  input: {
    match: MATCH_FIELD,
    index: z.number().int().min(0).optional().describe("显式 page 序号"),
    port: PORT_FIELD,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const board = await openBoard(ctx, {
        port: args.port,
        match: args.match,
        index: args.index,
      });
      try {
        const raw = await detectState(board);
        const state = normalizeState(raw);
        const pageObservation = parsePageObservation(raw.pageObservation);
        return {
          page: redact(board.title),
          port: board.port,
          state: redactDeep(state),
          ...(pageObservation ? { pageObservation } : {}),
        };
      } finally {
        board.close();
      }
    } catch (error) {
      fail(error);
    }
  },
});

export const cdpInputTool = defineTool({
  name: "cdp_input",
  description:
    "向本机指定 PCB 页面派发一次鼠标点击、有限按键或文本，不启动客户端或拉前台。" +
    "仅在编辑器 API 不适用时使用；必须确认并指定端口、精确 target 和当前 PCB UUID。" +
    "结果仅代表 CDP 确认，须另行回读实际效果；结果不确定时不要自动重试。",
  input: {
    port: z.number().int().min(1).max(65535),
    target: z.string().min(1).max(128).describe("cdp_targets 返回的精确页面 target ID"),
    documentUuid: z.string().min(1).max(128).describe("预期的当前 PCB 文档 UUID"),
    action: cdpInputActionSchema,
    confirm: z.boolean().optional(),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      return await sendCdpInput(args, { signal: ctx.signal });
    } catch (error) {
      fail(error);
    }
  },
});

function parseScan(value: string | undefined): readonly [number, number] | undefined {
  if (!value) return undefined;
  const range = parsePortRange(value);
  if (!range) {
    throw new ToolError("INVALID_SCAN", "端口区间格式应为 LOW-HIGH。");
  }
  return range;
}

/** 注册到 MCP 注册表的全部 CDP 工具。 */
export const cdpTools: ToolDef[] = [
  cdpDiscoverTool,
  cdpTargetsTool,
  cdpEvalTool,
  cdpScreenshotTool,
  cdpDocListTool,
  cdpDocActiveTool,
  cdpDocOpenTool,
  cdpUiStateTool,
  cdpInputTool,
];
