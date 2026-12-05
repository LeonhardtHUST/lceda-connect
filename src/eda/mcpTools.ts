import { z } from "zod";

import { WRITE_RESTRICTION, isFixedEditorRead } from "../bridge/protocol.ts";
import { redactDeep } from "../cdp/redact.ts";
import { boardStateView, routingDiagnosticView } from "./readView.ts";
import { ToolError, defineTool, type ToolContext, type ToolDef } from "../mcp/types.ts";
import { capabilitySummary, lookupCapability } from "./capabilities.ts";
import { liveStrategy } from "../core/environment.ts";
import { checkEnvironment } from "./channels.ts";
import { EdaVerbError, createDefaultExecContext, type ExecContext } from "./exec.ts";
import {
  boardDigestState,
  docInfo,
  evalApi,
  readBoardState,
  routeNets,
  routeNetsPreview,
  runDrc,
} from "./verbs.ts";

/**
 * 编辑器动词层的 MCP 工具。
 *
 * 固定读取优先使用 Bridge；只有尚未绑定目标且确认未派发的发现失败才可换路。
 * 保留旧工具名称及输入字段，但当前不放行编辑器写入。
 */

function fail(error: unknown): never {
  if (error instanceof ToolError) throw error;
  if (error instanceof EdaVerbError) {
    throw new ToolError(error.code, error.message, routingDiagnosticView(error.details));
  }
  const code = (error as { code?: unknown } | null)?.code;
  const details = (error as { details?: unknown } | null)?.details;
  throw new ToolError(
    typeof code === "string" ? code : "EDA_ERROR",
    error instanceof Error ? error.message : String(error),
    details,
  );
}

interface CommonArgs {
  match?: string;
  windowId?: string;
  timeoutMs?: number;
}

/** 用 AppConfig 的端口区间与 CDP 端口组装执行上下文。 */
function execContext(args: CommonArgs, ctx: ToolContext): ExecContext {
  return createDefaultExecContext({
    env: ctx.env,
    cdpPort: ctx.cfg.cdp.port,
    cdpHosts: ctx.cfg.cdp.hosts,
    bridgeHost: ctx.cfg.bridge.host,
    allowedHosts: ctx.cfg.cdp.hosts,
    bridgePortFirst: ctx.cfg.bridge.portFirst,
    bridgePortLast: ctx.cfg.bridge.portLast,
    match: args.match,
    windowId: args.windowId,
    timeoutMs: args.timeoutMs,
    signal: ctx.signal,
  });
}

const MATCH_FIELD = z
  .string()
  .optional()
  .describe("CDP 选页用的窗口标题 / URL 子串；多窗口时命中不唯一会报错停手");

const WINDOW_FIELD = z
  .string()
  .optional()
  .describe("bridge 目标窗口 id；省略时要求唯一合格候选，不以活动窗口消歧");

const TIMEOUT_FIELD = z
  .number()
  .int()
  .min(1_000)
  .max(600_000)
  .optional()
  .describe("单次执行超时（毫秒）；DRC 与自动布线本身就要数秒到数十秒");

const OUT_DIR_FIELD = z
  .string()
  .optional()
  .describe("可选：把 result.json 与 evidence.md 写到该目录（证据包）");

export const lcedaStatusTool = defineTool({
  name: "lceda_status",
  description:
    "双通道环境自检（只读）：先报告执行环境（windows-native / wsl2 / linux-native / macos-native、" +
    "WSL 网络模式、客户端实例位置 host/vm、Windows 宿主地址、客户端可执行文件），再检查 bridge 服务与 CDP 端点，" +
    "返回 channel_state 四态（both / bridge-only / cdp-only / none）、逐项 checks（含 reason_code 与 hint）、" +
    "live_strategy 与 next_action。WSL2 NAT 下 bridge 跨命名空间不可达会报 cross_os_loopback 并给出可执行建议。" +
    "只做探测，不安装、不登录、不改配置、不启动进程。退出码口径：0 双通道 / 1 单通道 / 2 都不可用。" +
    "结论来自实际探测，不是猜测；某条通道报告 partial 时不要把它当作可用通道继续写操作。",
  input: {},
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (_args, ctx) => {
    try {
      const report = await checkEnvironment({
        env: ctx.env,
        environment: ctx.cfg.environment,
        strategy: liveStrategy(ctx.cfg.environment),
        clientExe: ctx.cfg.client.exe,
        cdpHosts: ctx.cfg.cdp.hosts,
        bridgeHost: ctx.cfg.bridge.host,
      });
      return { ...report, capability_map: capabilitySummary() };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaDocInfoTool = defineTool({
  name: "eda_doc_info",
  description:
    "读取当前编辑器文档的类型与 uuid（只读）：走 dmt_SelectControl.getCurrentDocumentInfo()，" +
    "documentType 映射为 pcb(3) / schematic(1) / project(5) / pcb-2d-preview(12) / pcb-3d-preview(15)。" +
    "先确认文档类型再读板：停在原理图页调用读板类工具会得到「八计数全 0 且无报错」的假读数，" +
    "Bridge 优先；尚未绑定目标且明确未派发时才允许改用 CDP。选定目标后不会因失败换路，尝试记录在 attempts。",
  input: {
    match: MATCH_FIELD,
    windowId: WINDOW_FIELD,
    timeoutMs: TIMEOUT_FIELD,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args, ctx) => {
    try {
      const result = await docInfo(execContext(args, ctx));
      return {
        channel: result.channel,
        attempts: redactDeep(result.attempts),
        doc_type: result.doc_type,
        doc_type_name: result.doc_type_name,
        uuid: result.uuid,
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaReadBoardTool = defineTool({
  name: "eda_read_board",
  description:
    "观察 PCB 板面：回读几何计数、网络、元件与丝印，不执行 DRC、不产生 DRC 标记。" +
    "元件与丝印只返回哈希与件数，不返回逐件坐标或位号。DRC 为空表示未采集，不代表 0 项错误；" +
    "整板覆盖或比较结果以 available / comparable 和 reasons 为准。非 PCB 文档直接拒绝。" +
    "如指定 outDir，还会写入本地证据文件。",
  input: {
    match: MATCH_FIELD,
    windowId: WINDOW_FIELD,
    timeoutMs: TIMEOUT_FIELD,
    outDir: OUT_DIR_FIELD,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      await ctx.progress(0, 3, "读取 PCB 板面状态");
      const result = await readBoardState(execContext(args, ctx), {
        outDir: args.outDir === undefined ? undefined : await ctx.resolveWritePath(args.outDir),
        timeoutMs: args.timeoutMs,
      });
      await ctx.progress(3, 3, "PCB 板面状态读取完成");
      return {
        channel: result.channel,
        attempts: redactDeep(result.attempts),
        raw_doc_type: result.raw_doc_type,
        state: boardStateView(result.state),
        evidence: result.evidence?.folder ?? null,
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaRunDrcTool = defineTool({
  name: "eda_run_drc",
  executionAvailability: "disabled",
  description:
    "兼容入口，当前无法运行 PCB DRC：检查可能留下编辑器标记，缺少受信任的执行和恢复能力。" +
    "如只需观察几何、网络与丝印，用 eda_read_board；该读数不包含 DRC，不能当作 DRC 通过。",
  input: {
    match: MATCH_FIELD,
    windowId: WINDOW_FIELD,
    timeoutMs: TIMEOUT_FIELD,
    outDir: OUT_DIR_FIELD,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      const result = await runDrc(execContext(args, ctx), {
        outDir: args.outDir === undefined ? undefined : await ctx.resolveWritePath(args.outDir),
        command: "eda_run_drc",
        timeoutMs: args.timeoutMs,
      });
      return {
        channel: result.channel,
        attempts: redactDeep(result.attempts),
        total: result.total,
        categories: result.categories,
        drc: result.drc,
        drc_cat: result.drc_cat,
        drc_sub: result.drc_sub,
        cats: result.cats,
        readback: result.readback,
        data_trustworthy: result.data_trustworthy,
        evidence: result.evidence?.folder ?? null,
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaBoardDigestTool = defineTool({
  name: "eda_board_digest",
  description:
    "读取 PCB 的元件和丝印等指纹，不执行 DRC。" +
    "当前缺少 DRC 探针，整板指纹比较为 unjudgeable；不是通过，也不是失败。" +
    "基线格式兼容原有读数 JSON 或 snapshot_key。如指定 outDir，还会写入本地证据文件。",
  input: {
    match: MATCH_FIELD,
    windowId: WINDOW_FIELD,
    timeoutMs: TIMEOUT_FIELD,
    outDir: OUT_DIR_FIELD,
    baseline: z
      .string()
      .optional()
      .describe("可选：baseline 文件路径或 snapshot_key；用来判断 pass/fail/unjudgeable"),
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      const result = await boardDigestState(execContext(args, ctx), {
        outDir: args.outDir === undefined ? undefined : await ctx.resolveWritePath(args.outDir),
        command: "eda_board_digest",
        timeoutMs: args.timeoutMs,
        baseline: args.baseline,
      });
      return {
        channel: result.channel,
        attempts: redactDeep(result.attempts),
        digest: result.digest,
        comparison: result.comparison,
        evidence: result.evidence?.folder ?? null,
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaRouteNetsTool = defineTool({
  name: "eda_route_nets",
  executionAvailability: "preview_only",
  description:
    "兼容入口：可预览指定网络的自动布线影响，不会写入。" +
    "当前缺少受信任的目标绑定执行与恢复，confirm: true 也不能启用自动布线。",
  input: {
    nets: z.array(z.string().min(1)).min(1).describe('要布线的网络名列表，如 ["GND", "VCC"]'),
    confirm: z
      .boolean()
      .optional()
      .describe("仅为兼容保留；省略时返回预览，设为 true 也不能执行自动布线。"),
    match: MATCH_FIELD,
    windowId: WINDOW_FIELD,
    timeoutMs: TIMEOUT_FIELD,
    outDir: OUT_DIR_FIELD,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      const nets = args.nets.map((item) => item.trim()).filter((item) => item !== "");
      if (args.confirm !== true) {
        throw new ToolError(
          "CONFIRM_REQUIRED",
          "当前仅支持预览；confirm: true 也不能执行自动布线。",
          {
            preview: {
              ...routeNetsPreview(nets),
              impact: "仅列出指定网络；未派发布线、未修改 PCB，也未回读布线结果。",
              rollback: "本次没有写入，无需回滚。",
              confirm_hint: "不要以 confirm: true 重试；该字段不能启用自动布线。",
            },
          },
        );
      }
      const result = await routeNets(execContext(args, ctx), {
        nets,
        confirm: true,
        outDir: args.outDir === undefined ? undefined : await ctx.resolveWritePath(args.outDir),
        timeoutMs: args.timeoutMs,
      });
      await ctx.progress(3, 3, "自动布线与回读完成");
      return {
        channel: result.channel,
        attempts: redactDeep(result.attempts),
        nets: result.nets,
        before: result.before,
        after: result.after,
        delta: result.delta,
        lines_added: result.lines_added,
        readback_ok: result.readback_ok,
        changed: result.changed,
        ok: result.ok,
        warning: result.warning ?? null,
        auto_route: result.auto_route,
        evidence: result.evidence?.folder ?? null,
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaEvalApiTool = defineTool({
  name: "eda_eval_api",
  executionAvailability: "restricted",
  description:
    "兼容入口，只接受与内置脚本完全匹配的固定读取；confirm 不会放开任意 JS。" +
    "常规调用请使用 eda_read_board 或 eda_doc_info；如指定 outDir，还会写入本地证据文件。",
  input: {
    code: z.string().min(1).describe("内置受审计脚本的完整固定源码"),
    confirm: z.boolean().optional().describe("固定读取兼容确认；不改变权限"),
    outDir: OUT_DIR_FIELD,
    timeoutMs: TIMEOUT_FIELD,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    try {
      if (!isFixedEditorRead(args.code)) {
        throw new ToolError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION);
      }
      if (args.confirm !== true) {
        throw new ToolError("CONFIRM_REQUIRED", "固定只读脚本的兼容入口需要 confirm: true。");
      }
      const result = await evalApi(execContext(args, ctx), {
        code: args.code,
        confirm: true,
        outDir: args.outDir === undefined ? undefined : await ctx.resolveWritePath(args.outDir),
        command: "eda_eval_api",
        timeoutMs: args.timeoutMs,
      });
      return {
        channel: result.channel,
        attempts: redactDeep(result.attempts),
        value: result.value,
        evidence: result.evidence?.folder ?? null,
      };
    } catch (error) {
      fail(error);
    }
  },
});

export const edaCapabilityLookupTool = defineTool({
  name: "eda_capability_lookup",
  description:
    "检索编辑器动词台账（capability-map，124 个动词，只读）：查某个动词的路由、入口、失败信号、" +
    "菜单路径与实测记录。多个关键词按 AND 匹配；零命中返回空数组与提示，绝不按相似度编造条目。" +
    "用来回答「这个动作有没有可靠的 API 入口」「该走 bridge 还是 CDP」「失败长什么样」，" +
    "查不到就说明本层没有该动词的实测记录。",
  input: {
    query: z.string().min(1).describe("动词 id 或意图关键词，如 read_board_state、DRC、自动布线"),
    limit: z.number().int().min(1).max(50).optional().describe("返回条数上限，默认 10"),
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async (args) => {
    try {
      return lookupCapability(args.query, { limit: args.limit });
    } catch (error) {
      fail(error);
    }
  },
});

/** 注册到 MCP 注册表的全部编辑器动词工具。 */
export const edaTools: ToolDef[] = [
  lcedaStatusTool,
  edaDocInfoTool,
  edaReadBoardTool,
  edaRunDrcTool,
  edaBoardDigestTool,
  edaRouteNetsTool,
  edaEvalApiTool,
  edaCapabilityLookupTool,
];
