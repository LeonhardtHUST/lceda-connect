import { expect, test } from "vite-plus/test";

import {
  buildMcpHostPlan,
  decideClientStart,
  ensureClient,
  runMcpHost,
} from "../src/commands/mcpHost.ts";
import { createMemoryIo } from "../src/core/io.ts";
import type { InteropProbes } from "../src/core/windowsHost.ts";

const WINDOWS_SET = [
  "Path=C:\\Windows;C:\\Tools",
  "USERPROFILE=C:\\Users\\tester",
  "APPDATA=C:\\Users\\tester\\AppData\\Roaming",
].join("\r\n");

function probes(exists: (file: string) => boolean): InteropProbes {
  return {
    platform: "linux",
    exists,
    runText: (command, args) => {
      if (command !== "cmd.exe") return null;
      const joined = args.join(" ");
      if (joined === "/d /c set") return WINDOWS_SET;
      if (joined === "/d /c where node.exe") return "C:\\nodejs\\node.exe";
      if (joined === "/d /c pnpm root -g") return "C:\\pnpm\\global";
      return null;
    },
  };
}

const ENV = {
  LCEDA_ENV: "wsl2",
  LCEDA_CONFIG: "/mnt/d/proj/lceda.json",
  LCEDA_PRO_EXE: "/mnt/d/Program Files/lceda-pro/lceda-pro.exe",
};

test("buildMcpHostPlan 找到 Windows node 与全局安装入口，并翻译配置路径", () => {
  const built = buildMcpHostPlan({
    io: createMemoryIo(),
    env: ENV,
    probes: probes(
      (file) =>
        file === "/mnt/c/nodejs/node.exe" ||
        file === "/mnt/c/pnpm/global/lceda-connect/dist/cli-mcp.mjs",
    ),
  });
  expect(built.error).toBeNull();
  expect(built.plan?.node.wslPath).toBe("/mnt/c/nodejs/node.exe");
  expect(built.plan?.entry.winPath).toBe("C:\\pnpm\\global\\lceda-connect\\dist\\cli-mcp.mjs");
  expect(built.plan?.childEnv.LCEDA_CONFIG).toBe("D:\\proj\\lceda.json");
  expect(built.plan?.childEnv.Path).toBe("C:\\Windows;C:\\Tools");
});

test("buildMcpHostPlan 缺少 Windows 安装时给出可操作错误", () => {
  const built = buildMcpHostPlan({
    io: createMemoryIo(),
    env: {},
    probes: probes(() => false),
  });
  expect(built.plan).toBeNull();
  expect(built.error).toContain("node.exe");
});

test("--print-config 输出可直接粘贴的 stdio 配置", async () => {
  const io = createMemoryIo();
  const code = await runMcpHost({
    io,
    env: { ...ENV, WSLENV: "OTHER/u:lceda_cdp_port/p:LCEDA_CONFIG/p", LCEDA_CDP_PORT: "9222" },
    clientPort: 9333,
    printConfig: true,
    forwardArgs: ["--toolsets", "live"],
    probes: probes(
      (file) =>
        file === "/mnt/c/nodejs/node.exe" ||
        file === "/mnt/c/pnpm/global/lceda-connect/dist/cli-mcp.mjs",
    ),
  });
  expect(code).toBe(0);
  const config = JSON.parse(io.lines.join("\n")) as {
    mcpServers: {
      lceda: { type: string; command: string; args: string[]; env: Record<string, string> };
    };
  };
  expect(config.mcpServers.lceda.type).toBe("stdio");
  expect(config.mcpServers.lceda.command).toBe("/mnt/c/nodejs/node.exe");
  expect(config.mcpServers.lceda.args).toEqual([
    "C:\\pnpm\\global\\lceda-connect\\dist\\cli-mcp.mjs",
    "--toolsets",
    "live",
  ]);
  expect(config.mcpServers.lceda.env.LCEDA_CONFIG).toBe("D:\\proj\\lceda.json");
  expect(config.mcpServers.lceda.env.LCEDA_ENV).toBe("windows-native");
  expect(config.mcpServers.lceda.env).toMatchObject({
    LCEDA_CDP_PORT: "9333",
    LCEDA_HOST_CDP_PORT: "9333",
  });
  const mappings = config.mcpServers.lceda.env.WSLENV.split(":");
  expect(mappings).toContain("OTHER/u");
  expect(mappings).toContain("LCEDA_CONFIG/w");
  expect(mappings).not.toContain("LCEDA_CONFIG/p");
  expect(mappings.filter((item) => /^LCEDA_CDP_PORT\//i.test(item))).toEqual(["LCEDA_CDP_PORT/w"]);
});

test("print-config 不回填被移除的 WSL 内部路径，并把警告打到 stderr", async () => {
  const io = createMemoryIo();
  const code = await runMcpHost({
    io,
    env: { ...ENV, LCEDA_CONNECT_HOME: "/root/.lceda-connect", LCEDA_ALLOWED_ROOTS: "/mnt/d/work" },
    printConfig: true,
    probes: probes(
      (file) =>
        file === "/mnt/c/nodejs/node.exe" ||
        file === "/mnt/c/pnpm/global/lceda-connect/dist/cli-mcp.mjs",
    ),
  });
  expect(code).toBe(0);
  const config = JSON.parse(io.lines.join("\n")) as {
    mcpServers: { lceda: { env: Record<string, string> } };
  };
  expect(config.mcpServers.lceda.env.LCEDA_CONNECT_HOME).toBeUndefined();
  expect(config.mcpServers.lceda.env.LCEDA_ALLOWED_ROOTS).toBe("D:\\work");
  expect(io.errors.join("\n")).toContain("WSL 内部路径");
});

test("start-client 只复用已验证端点，不凭命令行参数跳过探测", () => {
  const instances = [1];
  const debugFlagged = [{ pid: 1, port: 9333 }];
  expect(decideClientStart({ instances, debugFlagged, port: null }, 9333).action).toBe("error");
  expect(decideClientStart({ instances, debugFlagged, port: 9333 }, 9333)).toMatchObject({
    action: "skip",
    runningPort: 9333,
  });
  expect(decideClientStart({ instances, port: 9333 }, 9222).action).toBe("error");
  expect(decideClientStart({ instances, port: null }, 9333).action).toBe("error");
  expect(decideClientStart({ instances, port: 49152, dynamic: true }, 9333)).toMatchObject({
    action: "skip",
    runningPort: 49152,
  });
  expect(decideClientStart({ instances: [], port: null }, 0).action).toBe("start");
  expect(decideClientStart(null, 9333).action).toBe("error");
});

function fakePlan() {
  const { plan } = buildMcpHostPlan({
    env: ENV,
    io: createMemoryIo(),
    probes: probes(
      (file) =>
        file === "/mnt/c/nodejs/node.exe" ||
        file === "/mnt/c/pnpm/global/lceda-connect/dist/cli-mcp.mjs",
    ),
  });
  if (!plan) throw new Error("没有测试启动计划");
  return plan;
}

test.each([0, 9222])("start-client 透传请求端口 %i，读取 Windows 实际端口", async (port) => {
  const calls: string[][] = [];
  const result = await ensureClient(fakePlan(), port, createMemoryIo(), async (_plan, args) => {
    calls.push([...args]);
    return {
      code: 0,
      stderr: "",
      stdout: JSON.stringify(
        args[1] === "status"
          ? { instances: [], port: null }
          : {
              ok: true,
              port: 49152,
              webSocketDebuggerUrl: "ws://127.0.0.1:49152/devtools/browser/test-uuid",
            },
      ),
    };
  });
  expect(calls).toEqual([
    ["cdp", "status", "--port", String(port), "--json"],
    ["cdp", "start", "--port", String(port), "--json"],
  ]);
  expect(result).toEqual({ port: 49152, uuid: "test-uuid" });
});

test("旧版、已有未验证实例及启动超时时均不补启", async () => {
  for (const status of [
    { instances: [] },
    { instances: [1], port: null },
    { instances: [], port: null },
  ]) {
    const calls: string[] = [];
    const result = await ensureClient(fakePlan(), 9333, createMemoryIo(), async (_plan, args) => {
      calls.push(args[1]);
      return args[1] === "start"
        ? { code: 124, stdout: "", stderr: "timeout" }
        : { code: 0, stdout: JSON.stringify(status), stderr: "" };
    });
    expect(result).toBeNull();
    expect(calls).toEqual(
      status.port === null && status.instances.length === 0 ? ["status", "start"] : ["status"],
    );
  }
});

test("没有 Windows 安装时 print-config 也失败并报错", async () => {
  const io = createMemoryIo();
  const code = await runMcpHost({
    io,
    env: {},
    printConfig: true,
    probes: probes(() => false),
  });
  expect(code).toBe(1);
  expect(io.errors.join("\n")).toContain("node.exe");
});
