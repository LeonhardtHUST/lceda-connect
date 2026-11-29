import { spawn } from "node:child_process";

import { browserUuid } from "../cdp/discover.ts";
import { HOST_CDP_PORT_ENV, HOST_CDP_UUID_ENV, isCdpPort, parseCdpPort } from "../core/cdpPort.ts";
import { DEFAULT_CDP_PORT } from "../core/config.ts";

import {
  resolveWindowsEnvironment,
  resolveWindowsMcpEntry,
  resolveWindowsNode,
  windowsInteropEnv,
  type InteropProbes,
  type WindowsExecutable,
} from "../core/windowsHost.ts";
import type { Io } from "../core/io.ts";
import { paint } from "../core/term.ts";

/**
 * `lceda-connect mcp host`：在 WSL 里用 stdio 拉起 **Windows 侧**的 lceda-connect MCP。
 *
 * 为什么不是普通代理：WSL 的 stdio 客户端直接 spawn `/mnt/c/.../node.exe Windows\dist\cli-mcp.mjs`
 * 就能工作（已实测），但路径/环境需要人来翻。这个命令把「找 Windows node、找 Windows
 * 安装入口、翻译 /mnt 配置路径、构造干净的 Windows 环境」收成一条命令，MCP 客户端
 * 仍按 stdio 标准调用。`--print-config` 则直接输出可粘贴的客户端配置。
 */

export const HOST_CONFIG_ENV_KEYS: readonly string[] = [
  "LCEDA_ENV",
  "LCEDA_ENV_SOURCE",
  "LCEDA_LEDA_IN",
  "LCEDA_LEDA_IN_SOURCE",
  "LCEDA_WINDOWS_HOST",
  "LCEDA_CDP_HOST",
  "LCEDA_CDP_PORT",
  HOST_CDP_PORT_ENV,
  HOST_CDP_UUID_ENV,
  "LCEDA_CDP_SCAN",
  "LCEDA_BRIDGE_HOST",
  "LCEDA_BRIDGE_PORT_FIRST",
  "LCEDA_BRIDGE_PORT_LAST",
  "LCEDA_PRO_EXE",
  "LCEDA_CONFIG",
  "LCEDA_ENV_FILE",
  "LCEDA_CONNECT_HOME",
  "LCEDA_CONNECT_ASSETS",
  "LCEDA_NODE",
  "LCEDA_BRIDGE_SCRIPT",
  "LCEDA_TOOLSETS",
  "LCEDA_ALLOWED_ROOTS",
  "EASYEDA_CDP_TIMEOUT",
];

export interface McpHostOptions {
  env?: NodeJS.ProcessEnv;
  io: Io;
  /** 透传给 Windows MCP 的参数（如 --toolsets offline）。 */
  forwardArgs?: readonly string[];
  nodePath?: string;
  scriptPath?: string;
  printConfig?: boolean;
  /** 启动 MCP 前，先通过 Windows 侧 CLI 确保 EasyEDA 带调试端口运行。 */
  startClient?: boolean;
  /** 客户端调试端口；缺省读 LCEDA_CDP_PORT，再缺省 9222。 */
  clientPort?: number;
  /** 测试注入。 */
  probes?: InteropProbes;
}

export interface WindowsClientStatus {
  instances?: number[];
  debugFlagged?: { pid: number; port: number }[];
  managed?: boolean;
  port: number | null;
  dynamic?: boolean;
}

export type ClientStartDecision = {
  action: "skip" | "start" | "error";
  reason: string;
  runningPort?: number;
};

/**
 * 纯决策：只复用已验证的目标端口或动态端口；不改参数，也不结束已有进程。
 * 这是“未保存工程确认”的工程化表达：只启动，不结束任何用户进程。
 */
export function decideClientStart(
  status: WindowsClientStatus | null,
  desiredPort: number,
): ClientStartDecision {
  if (!status) {
    return { action: "error", reason: "无法确认客户端状态；未启动客户端" };
  }
  const instances = status.instances ?? [];
  const activePort = status.port;
  if (isCdpPort(activePort) && (activePort === desiredPort || status.dynamic)) {
    return {
      action: "skip",
      reason: `复用已验证的客户端端口 ${activePort}`,
      runningPort: activePort,
    };
  }
  if (instances.length > 0 || status.managed) {
    const flagged = status.debugFlagged ?? [];
    const details =
      flagged.length > 0
        ? `（调试参数 ${flagged.map(({ port }) => port || "动态").join("/")}，未验证到所需端口）`
        : "（未验证到调试端口）";
    return {
      action: "error",
      reason: `客户端已在运行${details}；请先保存并手动退出客户端再重试（不会自动结束进程）`,
    };
  }
  return { action: "start", reason: `客户端未运行，请求端口 ${desiredPort || "自动分配"}` };
}

export interface McpHostPlan {
  node: WindowsExecutable;
  entry: WindowsExecutable;
  childEnv: NodeJS.ProcessEnv;
  wslEnv?: string;
  warnings: string[];
}

/** 构造启动计划；找不到 Windows node 或安装入口时返回错误字符串。 */
export function buildMcpHostPlan(
  options: McpHostOptions = { io: { out: () => {}, err: () => {} } },
): {
  plan: McpHostPlan | null;
  error: string | null;
} {
  const env = { ...(options.env ?? process.env) };
  if (options.nodePath) env.LCEDA_WINDOWS_NODE = options.nodePath;
  if (options.scriptPath) env.LCEDA_WINDOWS_MCP = options.scriptPath;
  if (options.clientPort !== undefined && !isCdpPort(options.clientPort, 0)) {
    return { plan: null, error: "--port 必须是 0–65535 的整数" };
  }
  const node = resolveWindowsNode(env, options.probes);
  if (!node) {
    return {
      plan: null,
      error:
        "找不到 Windows 的 node.exe。先在 Windows 装 Node 20+，或用 --node 'C:\\Program Files\\nodejs\\node.exe' 指定。",
    };
  }
  const entry = resolveWindowsMcpEntry(env, options.probes);
  if (!entry) {
    return {
      plan: null,
      error:
        "Windows 侧没有找到 lceda-connect 安装。先在 Windows 执行 `pnpm add -g lceda-connect`（或 npm），或用 --script 'D:\\path\\lceda-connect\\dist\\cli-mcp.mjs' 指定。",
    };
  }
  const windows = resolveWindowsEnvironment(env, options.probes);
  const configured = options.clientPort;
  if (configured !== undefined) {
    windows.env.LCEDA_CDP_PORT = String(configured);
    windows.env[HOST_CDP_PORT_ENV] = String(configured);
    delete windows.env[HOST_CDP_UUID_ENV];
  }
  const wslEnv = env.WSLENV ?? windows.env.WSLENV;
  return {
    plan: {
      node,
      entry,
      childEnv: windowsInteropEnv(windows.env, wslEnv),
      wslEnv,
      warnings: windows.warnings,
    },
    error: null,
  };
}

function cliEntryOf(plan: McpHostPlan): string | null {
  if (!/cli-mcp\.mjs$/i.test(plan.entry.winPath)) return null;
  return plan.entry.winPath.replace(/cli-mcp\.mjs$/i, "cli.mjs");
}

function parseJsonOutput(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface CliRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runWindowsCli(
  plan: McpHostPlan,
  args: readonly string[],
  timeoutMs: number,
): Promise<CliRunResult> {
  const cli = cliEntryOf(plan);
  if (!cli) {
    return Promise.resolve({
      code: 1,
      stdout: "",
      stderr: "当前 Windows 入口不是 cli-mcp.mjs，无法定位 cli.mjs 来启动客户端",
    });
  }
  return new Promise((resolve) => {
    const child = spawn(plan.node.wslPath, [cli, ...args], {
      env: plan.childEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ code: 124, stdout, stderr: `${stderr}\n超时（${timeoutMs}ms）` });
    }, timeoutMs);
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${error.message}` });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

interface ClientEndpoint {
  port: number;
  uuid: string;
}

export async function ensureClient(
  plan: McpHostPlan,
  desiredPort: number,
  io: Io,
  runCli = runWindowsCli,
): Promise<ClientEndpoint | null> {
  const statusRun = await runCli(
    plan,
    ["cdp", "status", "--port", String(desiredPort), "--json"],
    12_000,
  );
  const status = statusRun.code === 0 ? parseJsonOutput(statusRun.stdout) : null;
  if (
    !status ||
    !Array.isArray(status.instances) ||
    !status.instances.every(
      (pid: unknown) => typeof pid === "number" && Number.isInteger(pid) && pid > 0,
    ) ||
    !(status.port === null || isCdpPort(status.port))
  ) {
    io.err(
      paint.red(
        "  无法确认 Windows 客户端状态；未启动客户端。请检查 Windows 侧 lceda-connect 是否已更新。",
      ),
    );
    const detail = (statusRun.stderr || statusRun.stdout).trim().slice(0, 300);
    if (detail) io.err(paint.gray(`    ${detail}`));
    return null;
  }
  const flagged = Array.isArray(status.debugFlagged)
    ? status.debugFlagged.flatMap((row: unknown) => {
        if (!row || typeof row !== "object" || !("pid" in row) || !("port" in row)) return [];
        return typeof row.pid === "number" && isCdpPort(row.port, 0)
          ? [{ pid: row.pid, port: row.port }]
          : [];
      })
    : [];
  const decision = decideClientStart(
    {
      instances: status.instances,
      debugFlagged: flagged,
      managed: status.managed === true,
      port: status.port,
      dynamic: status.dynamic === true,
    },
    desiredPort,
  );
  if (decision.action === "error") {
    io.err(paint.red(`  ${decision.reason}`));
    return null;
  }
  if (decision.runningPort !== undefined) {
    const uuid = browserUuid(status);
    if (!uuid) {
      io.err(paint.red("  已运行的客户端未返回 browser UUID；未启动 MCP。"));
      return null;
    }
    io.err(paint.green(`  ${decision.reason}`));
    return { port: decision.runningPort, uuid };
  }

  io.err(paint.gray(`  ${decision.reason}…`));
  // Windows CLI 会脱离启动 GUI，并且只在验证了实际监听端口后返回 JSON。
  // 超时只结束该 CLI，不结束客户端，也不重试启动。
  const started = await runCli(
    plan,
    ["cdp", "start", "--port", String(desiredPort), "--json"],
    43_000,
  );
  const report = parseJsonOutput(started.stdout);
  const uuid = browserUuid(report);
  if (started.code !== 0 || report?.ok !== true || !isCdpPort(report.port) || !uuid) {
    const detail = typeof report?.reason === "string" ? report.reason : started.stderr.trim();
    io.err(
      paint.red(`  未验证到 EasyEDA 调试端点：${detail || `退出码 ${started.code}`}；未重试启动。`),
    );
    return null;
  }
  const note =
    desiredPort > 0 && report.port !== desiredPort
      ? `（请求 ${desiredPort}，实际 ${report.port}）`
      : "";
  io.err(paint.green(`  客户端已启动：127.0.0.1:${report.port}${note}`));
  return { port: report.port, uuid };
}

function envForPrintConfig(plan: McpHostPlan): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const key of HOST_CONFIG_ENV_KEYS) {
    const value = plan.childEnv[key];
    if (value === undefined || value === "") continue;
    picked[key] = value;
  }
  return { ...picked, WSLENV: windowsInteropEnv(picked, plan.wslEnv).WSLENV ?? "" };
}

function printClientConfig(io: Io, plan: McpHostPlan, args: readonly string[]): void {
  const config = {
    mcpServers: {
      lceda: {
        type: "stdio",
        command: plan.node.wslPath,
        args: [plan.entry.winPath, ...args],
        env: envForPrintConfig(plan),
      },
    },
  };
  io.out(JSON.stringify(config, null, 2));
}

export async function runMcpHost(options: McpHostOptions): Promise<number> {
  const { io } = options;
  const built = buildMcpHostPlan(options);
  if (!built.plan) {
    io.err(paint.red(`  ${built.error ?? "无法构造 Windows 启动计划"}`));
    return 1;
  }
  const { plan } = built;
  const forwardArgs = [...(options.forwardArgs ?? [])];

  if (options.printConfig) {
    for (const warning of plan.warnings) io.err(paint.yellow(`  ! ${warning}`));
    printClientConfig(io, plan, forwardArgs);
    return 0;
  }

  io.err(paint.gray(`  Windows node: ${plan.node.wslPath}（${plan.node.source}）`));
  io.err(paint.gray(`  Windows MCP:  ${plan.entry.winPath}（${plan.entry.source}）`));
  for (const warning of plan.warnings) io.err(paint.yellow(`  ! ${warning}`));

  if (options.startClient) {
    const desiredPort = parseCdpPort(plan.childEnv.LCEDA_CDP_PORT, 0) ?? DEFAULT_CDP_PORT;
    const active = await ensureClient(plan, desiredPort, io);
    if (!active) return 1;
    plan.childEnv.LCEDA_CDP_PORT = String(active.port);
    plan.childEnv[HOST_CDP_PORT_ENV] = String(active.port);
    plan.childEnv[HOST_CDP_UUID_ENV] = active.uuid;
    plan.childEnv = windowsInteropEnv(plan.childEnv, plan.wslEnv);
  }

  const child = spawn(plan.node.wslPath, [plan.entry.winPath, ...forwardArgs], {
    // 只接管 stdin（用于检测客户端 EOF），stdout/stderr 直接透传协议与日志。
    stdio: ["pipe", "inherit", "inherit"],
    env: plan.childEnv,
    windowsHide: true,
  });
  process.stdin.pipe(child.stdin);
  process.stdin.once("end", () => child.stdin?.end());

  let exiting = false;
  const forward = (signal: NodeJS.Signals): void => {
    if (exiting) return;
    exiting = true;
    child.kill(signal);
  };
  process.once("SIGINT", () => forward("SIGINT"));
  process.once("SIGTERM", () => forward("SIGTERM"));
  // stdio 客户端关闭输入时，避免 Windows 侧子进程变成孤儿。
  process.stdin.once("end", () => forward("SIGTERM"));

  return await new Promise<number>((resolve) => {
    child.once("error", (error) => {
      io.err(paint.red(`  启动 Windows MCP 失败：${error.message}`));
      resolve(1);
    });
    child.once("exit", (code, signal) => {
      if (signal) io.err(paint.gray(`  Windows MCP 因信号 ${signal} 退出`));
      resolve(code ?? (signal ? 1 : 0));
    });
  });
}
