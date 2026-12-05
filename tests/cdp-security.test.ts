import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";

import { expect, test, vi } from "vite-plus/test";

import { bridgeExecuteTool } from "../src/bridge/mcpTools.ts";
import { BRIDGE_MAX_CODE_BYTES } from "../src/bridge/protocol.ts";
import { runCdpClientCommand } from "../src/cdp/cli.ts";
import {
  cdpDiscoverTool,
  cdpEvalTool,
  cdpScreenshotTool,
  cdpTargetsTool,
} from "../src/cdp/mcpTools.ts";
import { redact, SENSITIVE_PARAMS } from "../src/cdp/redact.ts";
import { CdpSession } from "../src/cdp/session.ts";
import {
  classifyEval,
  prepareRegisteredRead,
  stripJavaScriptLiterals,
} from "../src/cdp/sideEffects.ts";
import { decodeWsFrame, encodeWsFrame, WS_OPCODE, WsClient } from "../src/cdp/wsClient.ts";
import { runCdpAction, writePidRecord } from "../src/commands/cdp.ts";
import { loadConfig } from "../src/core/config.ts";
import { createMemoryIo } from "../src/core/io.ts";
import { invokeTool } from "../src/mcp/server.ts";
import { ToolError } from "../src/mcp/types.ts";

const processMocks = vi.hoisted(() => ({
  isPidAlive: vi.fn(() => true),
  terminateProcess: vi.fn(),
  run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
}));

vi.mock("../src/core/windows.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/windows.ts")>()),
  isPidAlive: processMocks.isPidAlive,
  terminateProcess: processMocks.terminateProcess,
}));

vi.mock("../src/core/exec.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/exec.ts")>()),
  run: processMocks.run,
}));

test("分类与派发分开：未登记 API 即使确认也不连接", async () => {
  const expression = "A.fixture.getUnknownValue()";
  const classification = classifyEval(expression, "api");
  expect(classification).toMatchObject({ readonly: false, code: "unknown_method" });
  expect(classification.reasons).not.toHaveLength(0);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not discover"));
  try {
    for (const confirm of [false, true]) {
      const result = await invokeTool(
        cdpEvalTool,
        { expression, confirm },
        { cfg: loadConfig({}), env: {} },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: "TRANSPORT_WRITE_RESTRICTED" });
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("分类器仅识别登记的方法与字面值，文档 URL 必须经过投影", () => {
  for (const expression of [
    "document.title",
    "document.readyState",
    "return await A.pcb_Net.getAllNets();",
    "await A.pcb_Net.getAllNets()",
    "123",
    "true",
    "null",
    '{"a":1}',
    '[1,"x"]',
    '"plain string"',
  ]) {
    expect(classifyEval(expression).readonly, expression).toBe(true);
  }
  for (const expression of ["document.URL", "document.documentURI"]) {
    expect(classifyEval(expression, "ui")).toMatchObject({
      readonly: false,
      code: "registered_read",
    });
    const plan = prepareRegisteredRead(expression, "ui");
    expect(plan).toMatchObject({ ok: true, verb: expression });
    if (!plan.ok) throw new Error("missing registered read");
    expect(plan.sanitize("https://example.test/editor?token=SYNTHETIC_TOKEN&view=pcb")).toBe(
      "https://example.test",
    );
  }
  expect(classifyEval('A.fixture.getValue("quoted value")', "api")).toMatchObject({
    readonly: false,
    code: "unknown_method",
  });
  expect(classifyEval("eda.pcb_Net.getAllNets()", "api")).toMatchObject({
    readonly: false,
    code: "unsupported_expression",
  });
});

test("注释剥离仅用于诊断，不扩大分类器的受限读取语法", () => {
  const expression = `
    // fetch('/bad')
    /* document.cookie */
    return await A.pcb_Net.getAllNets();
  `;
  expect(classifyEval(expression).readonly).toBe(false);
  expect(stripJavaScriptLiterals(expression)).not.toContain("fetch");
  expect(classifyEval("return await A.pcb_Net.getAllNets();", "api").readonly).toBe(true);
  expect(classifyEval("A.pcb_Net.getAllNets().length", "api").readonly).toBe(false);

  // 字符串语句 + return await 是多语句，旧实现的宽容口径不再放行。
  const multiStatement = `
    // fetch('/bad')
    "location = 'x'";
    /* document.cookie */
    return await A.pcb_Net.getAllNets();
  `;
  expect(classifyEval(multiStatement).readonly).toBe(false);

  for (const code of ["a=1", "a+=1", "a++", "a--", "a<<=1", "a>>=1", "a&&=1", "a??=1"]) {
    expect(classifyEval(code).readonly, code).toBe(false);
  }
  for (const code of ["a==b", "a===b", "a!=b", "a!==b", "a<=b", "a>=b", "()=>1"]) {
    expect(classifyEval(code).readonly, code).toBe(false);
  }
  expect(classifyEval('`${fetch("/x")}`').readonly).toBe(false);
});

test("诊断保留 Unicode 行终止符后的表达式，分类器拒绝多语句", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("must not discover"));
  try {
    for (const terminator of ["\u2028", "\u2029"]) {
      const expression = `document.title // comment${terminator};document.readyState`;
      expect(classifyEval(expression, "ui").readonly).toBe(false);
      expect(stripJavaScriptLiterals(expression)).toContain("document.readyState");
      const response = await invokeTool(
        cdpEvalTool,
        { context: "ui", expression },
        { cfg: loadConfig({}), env: {} },
      );
      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({ error: "TRANSPORT_WRITE_RESTRICTED" });
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
  }
});

test("redact 大小写不敏感、先解码并覆盖扩展敏感名单", () => {
  for (const parameter of SENSITIVE_PARAMS) {
    const encoded = encodeURIComponent(parameter.toUpperCase());
    expect(redact(`https://x.test/?${encoded}=s%65cret&ok=1`)).toContain(
      `${parameter.toUpperCase()}=<REDACTED>`,
    );
  }
  expect(redact("https://x.test/?%61pi%5fkey=hidden&ok=1")).toBe(
    "https://x.test/?api_key=<REDACTED>&ok=1",
  );
});

test("CDP discover、targets 的 MCP 和 CLI 都只公开白名单并脱敏 URL", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const requestUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(requestUrl).pathname;
    const body =
      pathname === "/json/list"
        ? [
            {
              id: "page",
              type: "page",
              title: "board",
              url: "https://x/?AUTH=secret",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/page?Token=hidden",
              devtoolsFrontendUrl: "https://x/?token=never",
              extra: "never",
            },
          ]
        : {
            Browser: "Test",
            "Protocol-Version": "1.3",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/browser?Token=hidden",
            devtoolsFrontendUrl: "https://x/?token=never",
            extra: "never",
          };
    return new Response(JSON.stringify(body));
  });
  try {
    const ctx = { cfg: loadConfig({}), env: {} };
    const discovered = JSON.stringify(await cdpDiscoverTool.run({ port: 9222 }, ctx));
    const targets = JSON.stringify(await cdpTargetsTool.run({ port: 9222 }, ctx));
    const cliViews: string[] = [];
    for (const verb of ["discover", "targets"]) {
      for (const json of [false, true]) {
        const io = createMemoryIo();
        expect(
          await runCdpClientCommand([verb, "--port", "9222", ...(json ? ["--json"] : [])], io, {}),
        ).toBe(0);
        const rendered = io.lines.join("\n");
        expect(rendered).toContain("9222");
        if (json) cliViews.push(JSON.stringify(JSON.parse(rendered)));
        else expect(rendered).not.toMatch(/ws:\/\/|hidden|never|secret/);
      }
    }
    for (const output of [discovered, targets, ...cliViews]) {
      expect(output).not.toContain("devtoolsFrontendUrl");
      expect(output).not.toContain("extra");
      expect(output).not.toContain("secret");
      expect(output).not.toContain("hidden");
      expect(output).toContain('"webSocketDebuggerUrl":"<REDACTED>"');
      expect(output).not.toContain("ws://127.0.0.1:9222");
    }
    expect(targets).toContain("AUTH=<REDACTED>");
  } finally {
    fetchMock.mockRestore();
  }
});

test("CLI frames 文本和 JSON 投影不回显对端标签、URL 中的敏感值", async () => {
  const port = 9222;
  const marker = "synthetic-frame-view-marker";
  const socket = `ws://127.0.0.1:${port}/devtools/page/PAGE-1`;
  const url = `https://example.test/pcb?view=pcb&token=${marker}`;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    return new URL(String(input)).pathname === "/json/list"
      ? Response.json([
          {
            type: "page",
            id: "PAGE-1",
            title: "Public project",
            url,
            webSocketDebuggerUrl: socket,
          },
        ])
      : Response.json({ Browser: "Fixture", "Protocol-Version": "1.3" });
  });
  const close = vi.fn();
  const call = vi.fn(async (method: string) =>
    method === "Page.getFrameTree" ? { frameTree: { frame: { name: `Board ${url}`, url } } } : {},
  );
  const connect = vi
    .spyOn(CdpSession, "connect")
    .mockResolvedValue({ call, close } as unknown as CdpSession);
  try {
    for (const json of [false, true]) {
      const io = createMemoryIo();
      expect(
        await runCdpClientCommand(
          ["frames", "--port", String(port), "--match", "Public", ...(json ? ["--json"] : [])],
          io,
          {},
        ),
      ).toBe(0);
      const rendered = io.lines.join("\n");
      expect(rendered).not.toContain(marker);
      expect(rendered).toContain("Board https://example.test/pcb?view=pcb&token=<REDACTED>");
      if (json)
        expect(JSON.parse(rendered)).toMatchObject({
          page: { title: "Public project" },
          frames: [{ depth: 0 }],
        });
    }
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledWith(socket);
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      "Page.enable",
      "Page.getFrameTree",
      "Page.enable",
      "Page.getFrameTree",
    ]);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    connect.mockRestore();
    fetch.mockRestore();
  }
});

test("cdp_screenshot 先校验 resolveWritePath，越界不连接 CDP", async () => {
  const result = await invokeTool(
    cdpScreenshotTool,
    { outPath: "../outside.png" },
    {
      cfg: loadConfig({}),
      env: {},
      resolveWritePath: async () => {
        throw new ToolError("PATH_NOT_ALLOWED", "越界路径");
      },
    },
  );
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain("PATH_NOT_ALLOWED");
});

test("bridge_execute 提前拒绝超限代码", async () => {
  await expect(
    bridgeExecuteTool.run(
      { code: "return '" + "x".repeat(BRIDGE_MAX_CODE_BYTES) + "';", confirm: true },
      {
        cfg: loadConfig({}),
        env: {},
      },
    ),
  ).rejects.toMatchObject({ code: "CODE_TOO_LARGE" });
});

class FakeSocket extends EventEmitter {
  writable = true;
  writes: Buffer[] = [];
  destroyed = false;
  write(buffer: Buffer): boolean {
    this.writes.push(buffer);
    return true;
  }
  end(): this {
    return this;
  }
  destroy(): this {
    this.destroyed = true;
    return this;
  }
}

function clientFixture(): { client: WsClient; socket: FakeSocket } {
  const socket = new FakeSocket();
  const Constructor = WsClient as unknown as new (socket: Socket, leftover: Buffer) => WsClient;
  return { client: new Constructor(socket as unknown as Socket, Buffer.alloc(0)), socket };
}

function closeCode(socket: FakeSocket): number | undefined {
  const close = socket.writes
    .map((buffer) => decodeWsFrame(buffer)?.frame)
    .find((frame) => frame?.opcode === WS_OPCODE.close);
  return close?.payload.length === 2 ? close.payload.readUInt16BE(0) : undefined;
}

test("WebSocket 恶意帧以 1002 关闭并 reject 待决调用", async () => {
  const rsv = encodeWsFrame(WS_OPCODE.text, Buffer.from("x"));
  rsv[0] |= 0x40;
  const cases = [
    rsv,
    encodeWsFrame(WS_OPCODE.ping, Buffer.alloc(0), { fin: false }),
    encodeWsFrame(WS_OPCODE.ping, Buffer.alloc(126)),
    encodeWsFrame(WS_OPCODE.continuation, Buffer.alloc(0)),
    Buffer.concat([
      encodeWsFrame(WS_OPCODE.text, Buffer.from("x"), { fin: false }),
      encodeWsFrame(WS_OPCODE.text, Buffer.from("y")),
    ]),
    encodeWsFrame(0x3, Buffer.from("x")),
  ];
  for (const malicious of cases) {
    const { client, socket } = clientFixture();
    const result = expect(client.recvText()).rejects.toMatchObject({ code: "WS_PROTOCOL" });
    socket.emit("data", malicious);
    await result;
    expect(closeCode(socket)).toBe(1002);
    expect(socket.destroyed).toBe(true);
  }
});

test("WebSocket 分片累计超过 64 MiB 时关闭并 reject", async () => {
  const { client, socket } = clientFixture();
  const result = expect(client.recvText()).rejects.toMatchObject({ code: "WS_PROTOCOL" });
  const payload = Buffer.alloc(32 * 1024 * 1024);
  socket.emit("data", encodeWsFrame(WS_OPCODE.text, payload, { fin: false }));
  socket.emit("data", encodeWsFrame(WS_OPCODE.continuation, payload, { fin: false }));
  socket.emit("data", encodeWsFrame(WS_OPCODE.continuation, Buffer.from("x")));
  await result;
  expect(closeCode(socket)).toBe(1002);
});

test("WebSocket 未消费消息队列超过 1024 条时断开", async () => {
  const { client, socket } = clientFixture();
  const frame = encodeWsFrame(WS_OPCODE.text, Buffer.from("x"));
  socket.emit("data", Buffer.concat(Array.from({ length: 1025 }, () => frame)));
  await expect(client.recvText()).rejects.toMatchObject({ code: "WS_PROTOCOL" });
  expect(closeCode(socket)).toBe(1002);
});

test("CDP 协议诊断不回显非 JSON 帧原文", async () => {
  const { client, socket } = clientFixture();
  const connect = vi.spyOn(WsClient, "connect").mockResolvedValue(client);
  const marker = "PUBLIC_PROTOCOL_TEST_MARKER";
  try {
    const session = await CdpSession.connect("ws://127.0.0.1:9222/page");
    const message = `not-json ${marker}`;
    const read = session.call("Page.enable").catch((error: unknown) => error);
    socket.emit("data", encodeWsFrame(WS_OPCODE.text, Buffer.from(message)));
    const error = await read;
    expect(error).toMatchObject({ code: "CDP_PROTOCOL" });
    expect((error as Error).message).toContain(`${message.length} 字节`);
    expect((error as Error).message).not.toContain(marker);
    session.close();
  } finally {
    connect.mockRestore();
  }
});

test("CDP 正在等待的求值被取消时立即返回 ToolError CANCELLED", async () => {
  const { client } = clientFixture();
  const connect = vi.spyOn(WsClient, "connect").mockResolvedValue(client);
  const controller = new AbortController();
  try {
    const session = await CdpSession.connect("ws://127.0.0.1:9222/page", {
      signal: controller.signal,
    });
    const result = expect(
      session.call("Runtime.evaluate", { expression: "pending()" }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
    controller.abort();
    await result;
    session.close();
  } finally {
    connect.mockRestore();
  }
});

test("cdp stop 对 imagePath=null 拒绝结束进程并保留 pid 文件", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lceda-stop-security-"));
  const cfg = loadConfig({ LCEDA_CONNECT_HOME: directory });
  const io = createMemoryIo();
  try {
    writePidRecord(cfg.cdp.pidFile, { pid: 12345, exe: "C:\\lceda.exe" });
    const exit = await runCdpAction(
      "stop",
      { json: true, yes: true, force: false, waitOnlineSec: 0, keepProxyEnv: true },
      { cfg, io, env: {} },
    );
    expect(exit).toBe(2);
    expect(io.lines.join("\n")).toContain("--force");
    expect(fs.existsSync(cfg.cdp.pidFile)).toBe(true);
    expect(processMocks.terminateProcess).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
