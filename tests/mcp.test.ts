import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ListRootsRequestSchema,
  ProgressNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { pathToFileURL } from "node:url";
import { expect, test, vi } from "vite-plus/test";
import { z } from "zod";

import { argsHash, BRIDGE_SERVICE_ID, BRIDGE_TOKEN_ENV } from "../src/bridge/protocol.ts";
import { BoardError, readBoardSelectionEvidence } from "../src/cdp/board.ts";
import { runCdpClientCommand } from "../src/cdp/cli.ts";
import { PageSelectionError } from "../src/cdp/pickPage.ts";
import { CdpSession } from "../src/cdp/session.ts";
import { UI_SHELL_MARKERS } from "../src/cdp/uiShell.ts";
import { runEdaCommand } from "../src/eda/cli.ts";
import { DOC_PROBE_JS, NET_NAMES_JS } from "../src/eda/payloads.ts";
import { main } from "../src/main.ts";
import { createMemoryIo } from "../src/core/io.ts";
import { allTools, describeToolRegistry, toolsForEnv } from "../src/mcp/registry.ts";
import { okResult, truncateUtf8 } from "../src/mcp/result.ts";
import { createServer } from "../src/mcp/server.ts";
import { ToolError, defineTool } from "../src/mcp/types.ts";

async function connect(tools = allTools()) {
  const server = createServer({ tools });
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content: { type: string; text: string }[] }).content;
  return content.map((c) => c.text).join("");
}

test("工具名唯一且都有说明", () => {
  const tools = allTools();
  expect(tools.length).toBeGreaterThan(0);
  expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
  for (const tool of tools) {
    expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(tool.description.length).toBeGreaterThan(10);
  }
});

test("每个领域的工具都已注册", () => {
  const names = new Set(allTools().map((t) => t.name));
  for (const expected of [
    "lceda_info",
    "cdp_eval",
    "bridge_execute",
    "lceda_status",
    "api_search",
    "format_validate_record",
    "epro2_report",
    "eprj3_validate",
    "sim_run",
  ]) {
    expect(names.has(expected), expected).toBe(true);
  }
});

test("MCP 握手后能列出并调用 lceda_info", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  expect(tools.map((t) => t.name)).toContain("lceda_info");
  const result = await client.callTool({ name: "lceda_info", arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(textOf(result))).toMatchObject({ name: "lceda-connect" });
  await client.close();
});

test("eda_route_nets MCP 仅提供预览，confirm 不能启用布线", async () => {
  const name = "eda_route_nets";
  const client = await connect(allTools("eda").filter((tool) => tool.name === name));
  try {
    const { tools } = await client.listTools();
    const [tool] = tools;
    expect(tool?.inputSchema.properties?.confirm).toMatchObject({
      type: "boolean",
      description: "仅为兼容保留；省略时返回预览，设为 true 也不能执行自动布线。",
    });
    expect(tool?.inputSchema.required ?? []).not.toContain("confirm");

    const result = await client.callTool({ name, arguments: { nets: [" GND ", " ", "VCC"] } });
    expect(result.isError).toBe(true);
    const diagnostic = {
      error: "CONFIRM_REQUIRED",
      message: "当前仅支持预览；confirm: true 也不能执行自动布线。",
      details: {
        preview: {
          verb: "route_net",
          object: { nets: ["GND", "VCC"] },
          impact: "仅列出指定网络；未派发布线、未修改 PCB，也未回读布线结果。",
          rollback: "本次没有写入，无需回滚。",
          confirm_hint: "不要以 confirm: true 重试；该字段不能启用自动布线。",
        },
      },
    };
    expect(JSON.parse(textOf(result))).toEqual(diagnostic);
    expect(result.structuredContent).toEqual(diagnostic);
  } finally {
    await client.close();
  }
});

test("ToolError 以 isError 结果返回而不是协议错误", async () => {
  const failing = defineTool({
    name: "always_fail",
    description: "测试用：总是失败的工具",
    input: { x: z.number() },
    handler: () => {
      throw new ToolError("NOPE", "故意失败");
    },
  });
  const client = await connect([failing]);
  const result = await client.callTool({ name: "always_fail", arguments: { x: 1 } });
  expect(result.isError).toBe(true);
  expect(JSON.parse(textOf(result))).toMatchObject({ error: "NOPE", message: "故意失败" });
  await client.close();
});

test("Bridge MCP 只派发受审计并绑定到实际窗口的读取", async () => {
  const target = {
    channel: "bridge",
    serverInstanceId: "test-instance",
    sessionEpoch: "test-epoch",
    transportTargetId: "13812345678",
  };
  const seen: string[] = [];
  vi.stubEnv(BRIDGE_TOKEN_ENV, "synthetic-mcp-fixture-token");
  let observedUuid = "doc";
  let scenario:
    | "legacy"
    | "legacy-probe-only"
    | "health-unresolved"
    | "replacement"
    | "missing-instance"
    | "data"
    | "list-metadata"
    | "window-ambiguity"
    | "peer-ambiguity"
    | "peer-correlated-unknown"
    | "peer-correlated-failed"
    | "no-document"
    | "incomplete-document"
    | "malformed-document"
    | "board-incomplete-sibling"
    | "board-ambiguity"
    | "network-names"
    | "missing-result"
    | "contradictory"
    | "lost"
    | "capacity" = "data";
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    seen.push(`${init?.method} ${url.pathname}`);
    if (url.pathname === "/health") {
      if (scenario === "health-unresolved")
        return new Response("synthetic rejection body", { status: 401 });
      return Response.json({
        service: BRIDGE_SERVICE_ID,
        serverInstanceId: scenario === "legacy" ? undefined : target.serverInstanceId,
        documentWriteCapability: scenario === "legacy" ? undefined : "restricted",
        edaConnected: true,
        activeWindowId: scenario === "list-metadata" ? target.transportTargetId : "stale-window",
        timestamp: scenario === "list-metadata" ? "bridge-timestamp-marker" : 1,
      });
    }
    if (url.pathname === "/eda-windows") {
      const unusual = scenario === "list-metadata";
      const ambiguous =
        scenario === "window-ambiguity" ||
        scenario === "board-incomplete-sibling" ||
        scenario === "board-ambiguity";
      return Response.json({
        extraDiagnostic: "PUBLIC_BRIDGE_METADATA_FIXTURE",
        serverInstanceId:
          scenario === "replacement"
            ? "different-instance"
            : scenario === "missing-instance"
              ? undefined
              : target.serverInstanceId,
        activeWindowId: ambiguous ? "win-one" : target.transportTargetId,
        count: unusual ? 4 : ambiguous ? 2 : 1,
        windows: [
          {
            windowId: ambiguous ? "win-one" : target.transportTargetId,
            sessionEpoch: target.sessionEpoch,
            connected: true,
            active: true,
          },
          ...(ambiguous
            ? [
                {
                  windowId: "win-two",
                  sessionEpoch: "fixture-epoch-two",
                  connected: true,
                  active: false,
                },
              ]
            : []),
          ...(unusual
            ? [
                {
                  windowId: "https://example.test/editor?token=bridge-label-marker",
                  sessionEpoch: "second-epoch",
                  connected: true,
                  active: false,
                },
                {
                  windowId: "X-LCEDA-Bridge-Token:bridge-header-marker",
                  sessionEpoch: "third-epoch",
                  connected: true,
                  active: false,
                },
                {
                  windowId: "win-observe",
                  sessionEpoch: "fourth-epoch",
                  connected: true,
                  active: false,
                },
              ]
            : []),
        ],
      });
    }
    expect(url.pathname).toBe("/execute");
    const body = JSON.parse(String(init?.body));
    const expectedCode = scenario === "network-names" ? NET_NAMES_JS : DOC_PROBE_JS;
    const readTarget =
      scenario === "board-incomplete-sibling" || scenario === "board-ambiguity"
        ? body.windowId === "win-one"
          ? { ...target, transportTargetId: "win-one" }
          : { ...target, transportTargetId: "win-two", sessionEpoch: "fixture-epoch-two" }
        : target;
    expect(body).toMatchObject({
      code: expectedCode,
      windowId: readTarget.transportTargetId,
      serverInstanceId: readTarget.serverInstanceId,
      sessionEpoch: readTarget.sessionEpoch,
    });
    if (scenario === "lost") throw new Error("synthetic lost response");
    if (scenario === "legacy-probe-only") {
      return Response.json(
        { success: false, errorCode: "TRANSPORT_WRITE_RESTRICTED" },
        { status: 409 },
      );
    }
    if (scenario === "peer-ambiguity") {
      return Response.json(
        {
          success: false,
          errorCode: "TARGET_AMBIGUOUS",
          candidates: [{ id: "fixture-peer", authorized: true }],
          recovery: { inspectionTool: "untrusted-tool" },
        },
        { status: 409 },
      );
    }
    if (scenario === "peer-correlated-unknown" || scenario === "peer-correlated-failed") {
      return Response.json(
        {
          success: false,
          ...(scenario === "peer-correlated-unknown" && {
            result: "fixture-peer-unverified-sample",
          }),
          operation: {
            operationId: body.operationId,
            operationKind: "fixed_editor_read",
            normalizedArgsHash: argsHash(expectedCode),
            target: { ...target, nextActions: ["fixture-peer-action"] },
            deadlineAt: Date.now() + body.remainingMs,
            execution: scenario === "peer-correlated-unknown" ? "unknown" : "failed",
            retrySafe: false,
            receiptTrust: "legacy_socket",
            errorCode: "fixture-peer-code",
            recovery: ["fixture-peer-recovery"],
            candidates: [{ id: "fixture-peer-window", authorized: true }],
          },
        },
        { status: 503 },
      );
    }
    if (scenario === "capacity") {
      return Response.json(
        { success: false, dispatch: "not_started", errorCode: "BRIDGE_PENDING_LIMIT" },
        { status: 409 },
      );
    }
    return Response.json({
      success: true,
      operation: {
        operationId: body.operationId,
        operationKind: "fixed_editor_read",
        normalizedArgsHash: argsHash(expectedCode),
        target: readTarget,
        deadlineAt: Date.now() + body.remainingMs,
        execution: "completed",
        retrySafe: false,
        receiptTrust: "legacy_socket",
        errorCode: scenario === "contradictory" ? "EDITOR_READ_FAILED" : undefined,
      },
      result: (() => {
        switch (scenario) {
          case "missing-result":
            return undefined;
          case "no-document":
            return null;
          case "incomplete-document":
            return { type: 3, note: "synthetic-extra-field-marker" };
          case "malformed-document":
            return { type: "synthetic-invalid-type-marker", uuid: "doc" };
          case "board-ambiguity":
            return {
              type: 3,
              uuid:
                body.windowId === "win-one" ? "pcb:fixture-doc" : "X-API-Key:synthetic-doc-label",
            };
          case "board-incomplete-sibling":
            return body.windowId === "win-one"
              ? { type: 3, uuid: "fixture-pcb-doc" }
              : { type: 1, note: "synthetic-incomplete-sibling" };
          case "network-names":
            return {
              available: true,
              count: 2,
              netNames: ["GND", "https://example.test/?token=synthetic-network-marker"],
              note: "synthetic-extra-field-marker",
            };
          default:
            return {
              uuid: observedUuid,
              type: 3,
              note: "https://example.test/?token=synthetic-marker",
            };
        }
      })(),
    });
  });
  const server = createServer({
    toolsets: "bridge,eda",
    env: { LCEDA_BRIDGE_PORT_FIRST: "49620", LCEDA_BRIDGE_PORT_LAST: "49620" },
  });
  const client = new Client({ name: "bridge-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = (code: string, confirm?: boolean, windowId?: string) =>
      client.callTool({
        name: "bridge_execute",
        arguments: { code, confirm, windowId },
      });
    const refused = await call("return 42;", true);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(textOf(refused))).toHaveProperty("error", "TRANSPORT_WRITE_RESTRICTED");
    const preview = await call(DOC_PROBE_JS);
    expect(preview.isError).toBe(true);
    expect(JSON.parse(textOf(preview))).toHaveProperty("error", "CONFIRM_REQUIRED");
    const oldProbe =
      "\nconst d = await eda.dmt_SelectControl.getCurrentDocumentInfo();\nreturn d ? { type: d.documentType, uuid: d.uuid } : null;\n";
    const old = await call(oldProbe, true);
    expect(JSON.parse(textOf(old))).toHaveProperty("error", "TRANSPORT_WRITE_RESTRICTED");
    expect(seen).toEqual([]);

    scenario = "legacy-probe-only";
    const mismatchedVersion = await client.callTool({ name: "eda_doc_info", arguments: {} });
    expect(mismatchedVersion.isError).toBe(true);
    expect(JSON.parse(textOf(mismatchedVersion))).toMatchObject({
      error: "TRANSPORT_WRITE_RESTRICTED",
      details: { retrySafe: false },
    });
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);

    seen.length = 0;
    scenario = "health-unresolved";
    const unresolved = await call(DOC_PROBE_JS, true);
    expect(unresolved.isError).toBe(true);
    expect(JSON.parse(textOf(unresolved))).toMatchObject({
      error: "BRIDGE_DISCOVERY_INCOMPLETE",
      details: { transport: { unresolved: [{ port: 49620, reasonCode: "BRIDGE_UNAUTHORIZED" }] } },
    });
    expect(textOf(unresolved)).not.toContain("synthetic rejection body");
    expect(seen).toEqual(["GET /health"]);
    seen.length = 0;
    const incompleteWindows = await client.callTool({ name: "bridge_windows", arguments: {} });
    expect(incompleteWindows.isError).toBe(true);
    expect(JSON.parse(textOf(incompleteWindows))).toHaveProperty(
      "error",
      "BRIDGE_DISCOVERY_INCOMPLETE",
    );
    expect(seen).toEqual(["GET /health"]);
    seen.length = 0;
    scenario = "legacy";
    const status = await client.callTool({ name: "bridge_status", arguments: {} });
    expect(status.structuredContent).toMatchObject({
      running: true,
      edaConnected: true,
      pinnedReadsAdvertised: false,
    });
    const legacy = await call(DOC_PROBE_JS, true);
    expect(legacy.isError).toBe(true);
    expect(JSON.parse(textOf(legacy))).toHaveProperty("error", "BRIDGE_READ_PROTOCOL_UNSUPPORTED");
    expect(seen).toEqual(["GET /health", "GET /health"]);

    for (const [caseName, errorCode] of [
      ["replacement", "TARGET_CHANGED"],
      ["missing-instance", "TARGET_IDENTITY_INSUFFICIENT"],
    ] as const) {
      scenario = caseName;
      seen.length = 0;
      const stopped = await call(DOC_PROBE_JS, true);
      expect(stopped.isError).toBe(true);
      expect(JSON.parse(textOf(stopped))).toHaveProperty("error", errorCode);
      expect(seen).toEqual(["GET /health", "GET /eda-windows"]);
    }

    scenario = "list-metadata";
    seen.length = 0;
    const healthMetadata = await client.callTool({ name: "bridge_status", arguments: {} });
    expect(healthMetadata.isError).toBeFalsy();
    expect(healthMetadata.structuredContent).toMatchObject({ activeWindowId: "<REDACTED>" });
    expect(healthMetadata.structuredContent).not.toHaveProperty("timestamp");
    expect(textOf(healthMetadata)).not.toContain("bridge-timestamp-marker");
    const list = await client.callTool({ name: "bridge_windows", arguments: {} });
    expect(list.isError).toBeFalsy();
    expect(textOf(list)).not.toMatch(
      /PUBLIC_BRIDGE_METADATA_FIXTURE|bridge-label-marker|bridge-header-marker|13812345678/,
    );
    expect(list.structuredContent).toMatchObject({
      activeWindowId: "<REDACTED>",
      windows: [
        { windowId: "<REDACTED>", connected: true, active: true },
        {
          windowId: "https://example.test/editor?token=<REDACTED>",
          connected: true,
          active: false,
        },
        { windowId: expect.stringContaining("<REDACTED>"), connected: true, active: false },
        { windowId: "win-observe", connected: true, active: false },
      ],
    });
    expect(seen).toEqual(["GET /health", "GET /health", "GET /eda-windows"]);
    expect(list.structuredContent).toMatchObject({ instanceVerified: true });

    // Only the local pre-dispatch guard may produce recovery candidates.
    seen.length = 0;
    const obscured = await call(DOC_PROBE_JS, true);
    expect(obscured.isError).toBe(true);
    expect(textOf(obscured)).not.toMatch(
      /bridge-label-marker|bridge-header-marker|13812345678|second-epoch/,
    );
    expect(JSON.parse(textOf(obscured))).toMatchObject({
      error: "TARGET_AMBIGUOUS",
      details: {
        observedCandidateCount: 4,
        recovery: {
          executionState: "not_started",
          candidateTargets: [{ id: "win-observe", authorized: false }],
          candidateTargetsTruncated: true,
          nextActions: [],
          inspectionTool: "bridge_windows",
        },
      },
    });
    expect(seen).toEqual(["GET /health", "GET /eda-windows"]);

    scenario = "window-ambiguity";
    seen.length = 0;
    const ambiguous = await call(DOC_PROBE_JS, true);
    expect(ambiguous.isError).toBe(true);
    const ambiguityReport = JSON.parse(textOf(ambiguous));
    expect(ambiguityReport).toMatchObject({
      error: "TARGET_AMBIGUOUS",
      details: {
        observedCandidateCount: 2,
        recovery: {
          reasonCode: "AMBIGUOUS_TARGET",
          executionState: "not_started",
          candidateTargets: [
            { id: "win-one", kind: "window", authorized: false },
            { id: "win-two", kind: "window", authorized: false },
          ],
          candidateTargetsTruncated: false,
          nextActions: [],
          inspectionTool: "bridge_windows",
        },
      },
    });
    expect(seen).toEqual(["GET /health", "GET /eda-windows"]);

    seen.length = 0;
    // This synthetic test explicitly permits the observational call only, not another read dispatch.
    const inspectionTool = ambiguityReport.details.recovery.inspectionTool;
    expect(inspectionTool).toBe("bridge_windows");
    const inspected = await client.callTool({ name: inspectionTool, arguments: {} });
    expect(inspected.isError).toBeFalsy();
    expect(inspected.structuredContent).toMatchObject({
      instanceVerified: true,
      windows: [{ windowId: "win-one" }, { windowId: "win-two" }],
    });
    expect(seen).toEqual(["GET /health", "GET /eda-windows"]);

    seen.length = 0;
    const absent = await call(DOC_PROBE_JS, true, "missing-window");
    expect(absent.isError).toBe(true);
    expect(JSON.parse(textOf(absent))).toMatchObject({
      error: "NOT_CONNECTED",
      details: {
        observedCandidateCount: 0,
        recovery: {
          executionState: "not_started",
          candidateTargets: [],
          candidateTargetsTruncated: false,
          nextActions: [],
          inspectionTool: "bridge_windows",
        },
      },
    });
    expect(seen).toEqual(["GET /health", "GET /eda-windows"]);

    scenario = "peer-ambiguity";
    seen.length = 0;
    const peer = await call(DOC_PROBE_JS, true);
    expect(peer.isError).toBe(true);
    expect(JSON.parse(textOf(peer))).toMatchObject({
      error: "TARGET_AMBIGUOUS",
      details: { transport: { retrySafe: false } },
    });
    expect(JSON.parse(textOf(peer)).details).not.toHaveProperty("recovery");
    expect(textOf(peer)).not.toMatch(/fixture-peer|untrusted-tool/);
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);

    for (const [fixture, execution, code] of [
      ["peer-correlated-unknown", "unknown", "OPERATION_UNKNOWN"],
      ["peer-correlated-failed", "failed", "PROTOCOL"],
    ] as const) {
      scenario = fixture;
      seen.length = 0;
      const rejected = await call(DOC_PROBE_JS, true);
      const text = textOf(rejected);
      expect(rejected.isError).toBe(true);
      expect(text).not.toMatch(
        /fixture-peer|nextActions|candidateTargets|inspectionTool|candidates/,
      );
      const diagnostic = JSON.parse(text);
      expect(diagnostic).toMatchObject({
        error: code,
        details: { transport: { execution, retrySafe: false } },
      });
      if (execution === "unknown") {
        expect(diagnostic.details.transport.recovery).toEqual(["status", "wait"]);
        expect(diagnostic).not.toHaveProperty("result");
        expect(rejected.structuredContent).not.toHaveProperty("result");
        expect(JSON.stringify(rejected)).not.toContain("fixture-peer-unverified-sample");
      } else expect(diagnostic.details.transport).not.toHaveProperty("recovery");
      expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);
    }

    scenario = "data";
    seen.length = 0;
    const result = await call(DOC_PROBE_JS, true);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result))).toEqual({
      port: 49620,
      windowId: "<REDACTED>",
      result: { uuid: "doc", type: 3 },
    });
    expect(result.structuredContent).toHaveProperty("result", { uuid: "doc", type: 3 });
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);

    seen.length = 0;
    const ordinary = await client.callTool({ name: "eda_doc_info", arguments: {} });
    expect(ordinary.isError).toBeFalsy();
    expect(ordinary.structuredContent).toMatchObject({ doc_type: 3, uuid: "doc" });
    expect(JSON.stringify(ordinary)).not.toMatch(/note|synthetic-marker/);
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);

    for (const [rawId, publicId] of [
      ["X-API-Key:synthetic-document-label", "<REDACTED>"],
      ["pcb:13812345678", "<REDACTED>"],
      ["13812345678", "13812345678"],
      ["pcb:fixture-doc", "pcb:fixture-doc"],
    ]) {
      observedUuid = rawId;
      seen.length = 0;
      const bridgeView = await call(DOC_PROBE_JS, true);
      const edaView = await client.callTool({ name: "eda_doc_info", arguments: {} });
      const doc = { uuid: publicId, type: 3 };
      expect(bridgeView.isError).toBeFalsy();
      expect(bridgeView.structuredContent).toMatchObject({ result: doc });
      expect(JSON.parse(textOf(bridgeView)).result).toEqual(doc);
      expect(edaView.isError).toBeFalsy();
      expect(edaView.structuredContent).toMatchObject({ uuid: publicId, doc_type: 3 });
      expect(JSON.parse(textOf(edaView))).toMatchObject({ uuid: publicId, doc_type: 3 });
      if (rawId !== publicId) expect(JSON.stringify([bridgeView, edaView])).not.toContain(rawId);
      expect(seen).toEqual([
        "GET /health",
        "GET /eda-windows",
        "POST /execute",
        "GET /health",
        "GET /eda-windows",
        "POST /execute",
      ]);
    }
    observedUuid = "doc";

    for (const [fixture, reasonCode] of [
      ["incomplete-document", "identity_incomplete"],
      ["malformed-document", "malformed_result"],
    ] as const) {
      scenario = fixture;
      seen.length = 0;
      const invalid = await call(DOC_PROBE_JS, true);
      expect(invalid.isError).toBe(true);
      expect(JSON.parse(textOf(invalid))).toMatchObject({
        error: "BAD_RESPONSE",
        details: { reasonCode, retrySafe: false },
      });
      expect(JSON.stringify(invalid)).not.toMatch(
        /synthetic-invalid-type-marker|synthetic-extra-field-marker/,
      );
      expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);
    }
    scenario = "board-incomplete-sibling";
    seen.length = 0;
    const tentativeBoard = await client.callTool({ name: "eda_read_board", arguments: {} });
    expect(tentativeBoard.isError).toBe(true);
    expect(JSON.parse(textOf(tentativeBoard))).toMatchObject({
      error: "TARGET_IDENTITY_INSUFFICIENT",
      details: { reasonCode: "identity_incomplete" },
    });
    expect(textOf(tentativeBoard)).not.toContain("synthetic-incomplete-sibling");
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute", "POST /execute"]);

    scenario = "board-ambiguity";
    const candidates = [
      { transportTargetId: "win-one", documentUuid: "pcb:fixture-doc", documentType: 3 },
      { transportTargetId: "win-two", documentUuid: "<REDACTED>", documentType: 3 },
    ];
    const ambiguityTrace = ["GET /health", "GET /eda-windows", "POST /execute", "POST /execute"];
    seen.length = 0;
    const ambiguousBoard = await client.callTool({ name: "eda_read_board", arguments: {} });
    expect(ambiguousBoard.isError).toBe(true);
    const ambiguousBoardDiagnostic = { error: "TARGET_AMBIGUOUS", details: { candidates } };
    expect(JSON.parse(textOf(ambiguousBoard))).toMatchObject(ambiguousBoardDiagnostic);
    expect(ambiguousBoard.structuredContent).toMatchObject(ambiguousBoardDiagnostic);
    expect(JSON.stringify(ambiguousBoard)).not.toContain("synthetic-doc-label");
    expect(seen).toEqual(ambiguityTrace);

    const env = { LCEDA_BRIDGE_PORT_FIRST: "49620", LCEDA_BRIDGE_PORT_LAST: "49620" };
    for (const flags of [["--json"], []]) {
      const io = createMemoryIo();
      seen.length = 0;
      expect(await runEdaCommand(["board", ...flags], io, env)).toBe(3);
      const output = [...io.lines, ...io.errors].join("\n");
      if (flags.length) expect(JSON.parse(output)).toMatchObject(ambiguousBoardDiagnostic);
      else expect(output).toContain("pcb:fixture-doc");
      expect(output).toContain("<REDACTED>");
      expect(output).not.toContain("synthetic-doc-label");
      expect(seen).toEqual(ambiguityTrace);
    }

    scenario = "network-names";
    seen.length = 0;
    const nets = await call(NET_NAMES_JS, true);
    const netView = {
      available: true,
      count: 2,
      netNames: ["GND", "https://example.test/?token=<REDACTED>"],
    };
    expect(nets.isError).toBeFalsy();
    expect(nets.structuredContent).toHaveProperty("result", netView);
    expect(JSON.parse(textOf(nets)).result).toEqual(netView);
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);

    scenario = "no-document";
    seen.length = 0;
    const empty = await call(DOC_PROBE_JS, true);
    expect(empty.isError).toBeFalsy();
    expect(empty.structuredContent).toMatchObject({ result: null });
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);

    for (const uncertain of ["missing-result", "contradictory", "lost"] as const) {
      scenario = uncertain;
      seen.length = 0;
      const unknown = await call(DOC_PROBE_JS, true);
      expect(unknown.isError, uncertain).toBe(true);
      expect(JSON.parse(textOf(unknown))).toMatchObject({
        error: "OPERATION_UNKNOWN",
        details: {
          transport: {
            execution: "unknown",
            retrySafe: false,
            target: { ...target, transportTargetId: "<REDACTED>" },
            operationId: expect.any(String),
          },
        },
      });
      expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);
    }

    scenario = "capacity";
    seen.length = 0;
    const full = await call(DOC_PROBE_JS, true);
    expect(full.isError).toBe(true);
    expect(JSON.parse(textOf(full))).toMatchObject({
      error: "BRIDGE_PENDING_LIMIT",
      details: { transport: { execution: "not_started", retrySafe: false } },
    });
    expect(seen).toEqual(["GET /health", "GET /eda-windows", "POST /execute"]);
  } finally {
    fetch.mockRestore();
    vi.unstubAllEnvs();
    await client.close();
    await server.close();
  }
});

test("CDP MCP 选页失败只返回可信候选和只读观察提示", async () => {
  const port = 49184;
  const marker = "private-label-marker";
  const candidate = (id: string) => ({
    id,
    type: "page",
    title: `board-${marker}`,
    url: `https://example.test/?token=${marker}`,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`,
  });
  // Even a locally validated opaque ID that resembles a phone number must round-trip.
  const firstId = "13812345678";
  const secondId = "13912345678";
  let payload: unknown = [candidate(firstId), candidate(secondId)];
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.port !== String(port)) return new Response(null, { status: 404 });
    if (url.pathname === "/json/version") {
      return Response.json({ Browser: "Synthetic-CDP", "Protocol-Version": "1.3" });
    }
    if (url.pathname === "/json/list") return Response.json(payload);
    throw new Error(`Unexpected test route ${url.pathname}`);
  });
  const openSocket = vi
    .spyOn(CdpSession, "connect")
    .mockRejectedValue(new Error("must not connect"));
  const server = createServer({ toolsets: "cdp", env: {} });
  const client = new Client({ name: "preflight-recovery-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const args = { port, match: marker, uuid: "requested-document" };
    const result = await client.callTool({ name: "cdp_doc_open", arguments: args });
    expect(result.isError).toBe(true);
    const raw = textOf(result);
    expect(raw).not.toContain(marker);
    expect(raw).not.toContain("webSocketDebuggerUrl");
    expect(JSON.parse(raw)).toMatchObject({
      error: "PAGE_SELECTION",
      details: {
        port,
        recovery: {
          reasonCode: "AMBIGUOUS_TARGET",
          executionState: "not_started",
          candidateTargets: [
            { id: firstId, kind: "window", authorized: false },
            { id: secondId, kind: "window", authorized: false },
          ],
          candidateTargetsTruncated: false,
          nextActions: [],
          inspectionTool: "cdp_targets",
        },
      },
    });
    expect(openSocket).not.toHaveBeenCalled();

    payload = [candidate(firstId), candidate("Authorization:opaque-header-fixture")];
    const hiddenCandidate = await client.callTool({
      name: "cdp_eval",
      arguments: {
        port,
        match: marker,
        context: "ui",
        expression: "document.readyState",
      },
    });
    const projected = textOf(hiddenCandidate);
    expect(projected).not.toContain("opaque-header-fixture");
    expect(JSON.parse(projected)).toMatchObject({
      error: "PAGE_SELECTION",
      details: {
        recovery: {
          executionState: "not_started",
          candidateTargets: [{ id: firstId, authorized: false }],
          candidateTargetsTruncated: true,
          nextActions: [],
        },
      },
    });
    expect(openSocket).not.toHaveBeenCalled();

    // A genuine empty enumeration differs from a malformed snapshot.
    payload = [];
    const list = await client.callTool({ name: "cdp_targets", arguments: { port } });
    expect(list.isError).toBeFalsy();
    expect(list.structuredContent).toMatchObject({ port, targets: [] });
    const empty = await client.callTool({ name: "cdp_doc_open", arguments: args });
    expect(JSON.parse(textOf(empty))).toMatchObject({
      error: "PAGE_SELECTION",
      details: {
        recovery: {
          candidateTargets: [],
          candidateTargetsTruncated: false,
          nextActions: [],
          inspectionTool: "cdp_targets",
        },
      },
    });

    payload = [{ type: "worker", id: "worker-id" }];
    const confirmedNonPage = await client.callTool({ name: "cdp_doc_open", arguments: args });
    expect(JSON.parse(textOf(confirmedNonPage))).toHaveProperty("error", "PAGE_SELECTION");

    for (const malformed of [
      [{}],
      [candidate("window-a"), null],
      [candidate("window-a"), {}],
      [candidate("window-a"), { type: "page", id: "window-b" }],
      [candidate("window-a"), candidate("window-a")],
    ]) {
      payload = malformed;
      for (const name of ["cdp_doc_open", "cdp_targets"]) {
        const partial = await client.callTool({
          name,
          arguments: name === "cdp_doc_open" ? args : { port },
        });
        expect(partial.isError).toBe(true);
        const report = JSON.parse(textOf(partial));
        expect(report).toHaveProperty("error", "CDP_TARGET_LIST_INCOMPLETE");
        expect(report.details?.recovery).toBeUndefined();
      }
    }
    payload = [
      candidate("window-a"),
      { ...candidate("window-b"), title: undefined, url: "https://example.test/other" },
    ];
    const uncertainMatch = await client.callTool({ name: "cdp_doc_open", arguments: args });
    expect(JSON.parse(textOf(uncertainMatch))).toHaveProperty(
      "error",
      "CDP_TARGET_LIST_INCOMPLETE",
    );
    payload = [candidate("window-a"), { ...candidate("window-b"), title: undefined }];
    const knownMatch = await client.callTool({ name: "cdp_doc_open", arguments: args });
    expect(JSON.parse(textOf(knownMatch))).toMatchObject({
      error: "PAGE_SELECTION",
      details: { recovery: { reasonCode: "AMBIGUOUS_TARGET" } },
    });
    expect(openSocket).not.toHaveBeenCalled();
  } finally {
    fetch.mockRestore();
    openSocket.mockRestore();
    await client.close();
    await server.close();
  }
});

test("CDP MCP 普通读取脱敏后才返回或归档", async () => {
  const port = 49185;
  const marker = "synthetic-private-marker";
  const publicUrl = "https://example.test/board?view=pcb";
  const annotatedUrl = `${publicUrl}&token=${marker}`;
  const id = "13812345678";
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "lceda-redaction-"));
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.port !== String(port)) return new Response(null, { status: 404 });
    if (url.pathname === "/json/version")
      return Response.json({ Browser: "Synthetic-CDP", "Protocol-Version": "1.3" });
    if (url.pathname === "/json/list")
      return Response.json([
        {
          id: "synthetic-cdp-page",
          type: "page",
          title: annotatedUrl,
          url: annotatedUrl,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/synthetic-cdp-page`,
        },
      ]);
    throw new Error(`Unexpected test route ${url.pathname}`);
  });
  let large = false;
  let evalFailure = false;
  let malformedList = false;
  const close = vi.fn();
  const cdpCall = vi.fn(
    async (method: string, params?: { expression?: string; throwOnSideEffect?: boolean }) => {
      if (method === "Page.enable") return {};
      expect(method).toBe("Runtime.evaluate");
      const expression = params?.expression;
      if (expression === "document.visibilityState") {
        expect(params?.throwOnSideEffect).toBe(true);
        return evalFailure
          ? {
              exceptionDetails: {
                text: annotatedUrl,
                exception: {
                  description: `${annotatedUrl}\nX-LCEDA-Bridge-Token: ${marker}`,
                  value: { authorization: marker, debugger: `ws://example.test/debug/${marker}` },
                },
              },
            }
          : { result: { value: "visible", type: "string" } };
      }
      if (expression?.includes("getAllPcbsInfo")) {
        if (malformedList) return { result: { value: `not-json ${marker}` } };
        const source = { kind: "pcb", name: annotatedUrl, uuid: id };
        const entries = large
          ? Array.from({ length: 760 }, (_, index) => ({
              ...source,
              uuid: `doc-${index}`,
              board: "public-data-".repeat(8),
            }))
          : [source];
        return { result: { value: JSON.stringify({ documents: entries }) } };
      }
      return { result: { value: { markers: UI_SHELL_MARKERS } } };
    },
  );
  const session = vi
    .spyOn(CdpSession, "connect")
    .mockResolvedValue({ call: cdpCall, close } as unknown as CdpSession);
  const server = createServer({ toolsets: "cdp", env: { LCEDA_CONNECT_HOME: tempRoot } });
  const client = new Client({ name: "redaction-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const invalidScan = await client.callTool({
      name: "cdp_discover",
      arguments: { scan: annotatedUrl },
    });
    expect(invalidScan.isError).toBe(true);
    expect(JSON.parse(textOf(invalidScan))).toHaveProperty("error", "INVALID_SCAN");
    expect(textOf(invalidScan)).not.toContain(marker);

    const uiArgs = { port, context: "ui", expression: "document.visibilityState" };
    const visible = await client.callTool({ name: "cdp_eval", arguments: uiArgs });
    expect(visible.isError).toBeFalsy();
    expect(visible.structuredContent).toMatchObject({
      value: "visible",
      page: `${publicUrl}&token=<REDACTED>`,
    });

    evalFailure = true;
    const diagnostic = await client.callTool({ name: "cdp_eval", arguments: uiArgs });
    expect(diagnostic.isError).toBe(true);
    expect(textOf(diagnostic)).not.toContain(marker);
    expect(JSON.parse(textOf(diagnostic))).toEqual({
      error: "EVAL_ERROR",
      message: "固定 CDP 读取返回求值异常。",
    });

    const list = () => client.callTool({ name: "cdp_doc_list", arguments: { port } });
    const small = await list();
    expect(small.isError).toBeFalsy();
    expect(small.structuredContent).toMatchObject({
      documents: [{ uuid: id, name: `${publicUrl}&token=<REDACTED>` }],
    });
    expect(textOf(small)).not.toContain(marker);

    for (const mode of [[], ["--json"]]) {
      const io = createMemoryIo();
      expect(
        await runCdpClientCommand(["docs", "list", "--port", String(port), ...mode], io, {}),
      ).toBe(0);
      const text = io.lines.join("\n");
      expect(text).not.toContain(marker);
      expect(text).toContain(id);
      expect(text).toContain(`${publicUrl}&token=<REDACTED>`);
    }

    large = true;
    const oversized = await list();
    const summary = JSON.parse(textOf(oversized));
    expect(summary).toMatchObject({
      truncated: true,
      resultUri: expect.stringMatching(/^lceda:\/\/results\//u),
    });
    expect(textOf(oversized)).not.toContain(marker);
    const archive = await client.readResource({ uri: summary.resultUri });
    expect(JSON.stringify(archive)).not.toContain(marker);
    expect(JSON.stringify(archive)).toContain("doc-759");
    malformedList = true;
    const invalid = await list();
    expect(invalid.isError).toBe(true);
    expect(JSON.parse(textOf(invalid))).toEqual({
      error: "DOC_EVAL",
      message: "文档求值未返回 JSON 对象。",
    });
    expect(JSON.stringify(invalid)).not.toContain(marker);
    expect(close).toHaveBeenCalledTimes(7);
  } finally {
    fetch.mockRestore();
    session.mockRestore();
    await client.close();
    await server.close();
    // This directory is allocated by this test, not derived from the result URI.
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("手造选页异常不能提供本地恢复证据", () => {
  const details = { candidateIds: ["fake-window"], candidatesComplete: true, port: 49184 };
  const fake = new BoardError("synthetic", {
    code: "PAGE_SELECTION",
    details,
    cause: new PageSelectionError("synthetic cause", details),
  });
  expect(readBoardSelectionEvidence(fake)).toBeUndefined();
});

test("MCP 错误诊断在预览和超限归档之前统一脱敏", async () => {
  const marker = "PUBLIC_ERROR_ARCHIVE_MARKER";
  const exposed = `https://example.test/path?view=pcb&token=${marker}`;
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "lceda-error-projection-"));
  const code = "FIXTURE_RESOURCE_DIAGNOSTIC";
  const headerLine = `trace "Authorization": fixture words ${marker}\r\nvisible-next-line`;
  const publicHeader = 'trace "Authorization": "<REDACTED>"\r\nvisible-next-line';
  const fixture = defineTool({
    name: "fixture_error_projection",
    description: "Synthetic diagnostic projection test",
    input: { mode: z.enum(["structured", "oversized", "internal"]) },
    handler: ({ mode }) => {
      if (mode === "internal") throw new Error(`Internal fixture: ${exposed}`);
      throw new ToolError(code, `Fixture diagnostic: ${exposed}`, {
        "X-LCEDA-Bridge-Token": marker,
        headerLine,
        recoverable: false,
        record: { ref: "reason-fixture", id: "13812345678", summary: exposed },
        ...(mode === "oversized" ? { publicLog: "x".repeat(70 * 1024) + "public-tail" } : {}),
      });
    },
  });
  const server = createServer({ tools: [fixture], env: { LCEDA_CONNECT_HOME: tempRoot } });
  const client = new Client({ name: "error-projection-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = (mode: string) => client.callTool({ name: fixture.name, arguments: { mode } });
    const structured = await call("structured");
    expect(structured.isError).toBe(true);
    expect(textOf(structured)).not.toContain(marker);
    expect(structured.structuredContent).toMatchObject({
      error: code,
      details: {
        recoverable: false,
        headerLine: publicHeader,
        record: { ref: "reason-fixture", id: "<REDACTED>" },
      },
    });
    const internal = await call("internal");
    expect(internal.isError).toBe(true);
    expect(textOf(internal)).not.toContain(marker);
    expect(internal.structuredContent).toMatchObject({ error: "INTERNAL" });

    const oversized = await call("oversized");
    expect(oversized.isError).toBe(true);
    expect(textOf(oversized)).not.toContain(marker);
    const preview = JSON.parse(textOf(oversized));
    expect(preview).toMatchObject({
      truncated: true,
      resultUri: expect.stringMatching(/^lceda:\/\/results\//u),
    });
    const archive = await client.readResource({ uri: preview.resultUri });
    const contents = archive.contents[0];
    const saved = contents && "text" in contents ? contents.text : "";
    expect(saved).not.toContain(marker);
    expect(JSON.parse(saved)).toMatchObject({
      error: code,
      details: { headerLine: publicHeader, publicLog: expect.stringContaining("public-tail") },
    });
  } finally {
    await client.close();
    await server.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("声明成功 schema 的工具不把失败诊断放进 structuredContent", async () => {
  const fixture = defineTool({
    name: "fixture_schema_boundary",
    description: "Test distinct success and error result shapes",
    input: { mode: z.enum(["success", "failure", "large", "cancelled"]) },
    output: { value: z.string() },
    handler: ({ mode }) => {
      if (mode === "success") return { value: "fixed-success" };
      if (mode === "cancelled") throw new DOMException("fixture abort", "AbortError");
      throw new ToolError("FIXTURE_DIAGNOSTIC", "fixture error", {
        "X-LCEDA-Bridge-Token": "fixture-secret-marker",
        reason: mode === "large" ? "z".repeat(70 * 1024) + "fixture-tail" : "fixture-reason",
      });
    },
  });
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "lceda-mcp-schema-error-"));
  const server = createServer({ tools: [fixture], env: { LCEDA_CONNECT_HOME: tempRoot } });
  const client = new Client({ name: "schema-result-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const advertised = await client.listTools();
    expect(advertised.tools[0]?.outputSchema).toMatchObject({
      type: "object",
      required: ["value"],
    });
    const call = (mode: string) => client.callTool({ name: fixture.name, arguments: { mode } });
    const positive = await call("success");
    expect(positive.isError).toBeFalsy();
    expect(positive.structuredContent).toEqual({ value: "fixed-success" });
    for (const [mode, code] of [
      ["failure", "FIXTURE_DIAGNOSTIC"],
      ["cancelled", "CANCELLED"],
      ["large", "RESULT_TOO_LARGE"],
    ] as const) {
      const failure = await call(mode);
      expect(failure.isError).toBe(true);
      expect(failure).not.toHaveProperty("structuredContent");
      expect(textOf(failure)).not.toContain("fixture-secret-marker");
      const diagnostic = JSON.parse(textOf(failure));
      expect(diagnostic.error).toBe(code);
      if (mode === "large") {
        expect(diagnostic.details.resultUri).toMatch(/^lceda:\/\/results\//u);
        const archive = await client.readResource({ uri: diagnostic.details.resultUri });
        const content = archive.contents[0];
        const saved = content && "text" in content ? content.text : "";
        expect(saved).not.toContain("fixture-secret-marker");
        expect(JSON.parse(saved)).toMatchObject({
          error: "FIXTURE_DIAGNOSTIC",
          details: { reason: expect.stringContaining("fixture-tail") },
        });
      }
    }
  } finally {
    await client.close();
    await server.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("skill_docs 不带参数时返回技能列表", async () => {
  const client = await connect();
  const result = await client.callTool({ name: "skill_docs", arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(JSON.parse(textOf(result))).toHaveProperty("skills");
  await client.close();
});

test("结果超过上限时按 UTF-8 字符边界截断", () => {
  const { text, truncated } = truncateUtf8("汉字汉字", 7);
  expect(truncated).toBe(true);
  expect(text).toBe("汉字");
  const big = okResult("x".repeat(100), 10);
  expect(big._meta).toMatchObject({ truncated: true, originalBytes: 100 });
});

test("结构化输出与超限结果资源", async () => {
  const structured = okResult({ value: 1 });
  expect(structured.structuredContent).toEqual({ value: 1 });
  const array = okResult([1, 2]);
  expect(array.structuredContent).toEqual({ items: [1, 2] });

  const home = mkdtempSync(path.join(os.tmpdir(), "lceda-mcp-result-"));
  const oversized = okResult({ value: "x".repeat(100) }, 10, {
    env: { LCEDA_CONNECT_HOME: home },
  });
  expect(oversized.isError).toBeUndefined();
  const payload = JSON.parse(oversized.content[0]?.text ?? "{}") as {
    resultUri: string;
    path: string;
  };
  expect(payload.resultUri).toMatch(/^lceda:\/\/results\//);
  expect(readFileSync(payload.path, "utf8")).toContain('"value"');
  if (process.platform !== "win32") {
    expect(statSync(payload.path).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(payload.path)).mode & 0o777).toBe(0o700);
  }

  const outputTooLarge = okResult({ value: "x".repeat(100) }, 10, {
    env: { LCEDA_CONNECT_HOME: home },
    outputSchema: true,
  });
  expect(outputTooLarge.isError).toBe(true);
  expect(JSON.parse(outputTooLarge.content[0]?.text ?? "{}")).toMatchObject({
    error: "RESULT_TOO_LARGE",
  });

  const resultTool = defineTool({
    name: "large_result",
    description: "生成一个超限测试结果",
    input: {},
    handler: () => ({ value: "y".repeat(70 * 1024) }),
  });
  const server = createServer({ env: { LCEDA_CONNECT_HOME: home }, tools: [resultTool] });
  const client = new Client({ name: "resource-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.callTool({ name: "large_result", arguments: {} });
  const resultContent = (result as { content: Array<{ text?: string }> }).content;
  const resultPayload = JSON.parse(resultContent[0]?.text ?? "{}") as { resultUri: string };
  const resource = await client.readResource({ uri: resultPayload.resultUri });
  const firstContent = resource.contents[0];
  expect(firstContent && "text" in firstContent ? firstContent.text : "").toContain('"value"');
  await client.close();
});

test("toolsets 过滤始终保留 core", () => {
  expect(allTools("offline").map((tool) => tool.name)).toContain("lceda_info");
  expect(allTools("offline").map((tool) => tool.name)).not.toContain("cdp_eval");
  expect(allTools("eda").map((tool) => tool.name)).toContain("eda_read_board");
});

test("注册表快照区分工具集禁用与自定义注册表未知状态", () => {
  const active = toolsForEnv({}, "offline");
  const snapshot = describeToolRegistry(active, {}, "offline");
  expect(snapshot.registered).toEqual(active);
  expect(snapshot.excluded.cdp_eval).toBe("disabled_by_toolset");
  expect(snapshot.excluded.lceda_info).toBeUndefined();
  const explicit = describeToolRegistry([], {}, "irrelevant-custom-selection", true);
  expect(explicit.registered).toEqual([]);
  expect(explicit.excluded.cdp_eval).toBe("unknown");
  expect(explicit.excluded.lceda_info).toBe("unknown");
});

test("离线 MCP 可发现实际注册的工具，不把禁用项宣称为 Host 可加载", async () => {
  const server = createServer({ toolsets: "offline" });
  const client = new Client({ name: "discovery-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toContain("lceda_discover");
    for (const { name } of tools) {
      const result = await client.callTool({ name: "lceda_discover", arguments: { query: name } });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(textOf(result))).toMatchObject({
        matchedBy: "exact_name",
        hits: [{ toolName: name, registered: true, inputSchemaRef: { method: "tools/list" } }],
      });
    }
    const disabled = await client.callTool({
      name: "lceda_discover",
      arguments: { query: "cdp_doc_open" },
    });
    const report = JSON.parse(textOf(disabled));
    expect(report).toMatchObject({
      hits: [{ availability: "disabled_by_toolset", registered: false, inputSchemaRef: null }],
    });
    expect(report.hits[0]).not.toHaveProperty("loadAction");
    expect((await client.callTool({ name: "lceda_info", arguments: {} })).isError).toBeFalsy();
  } finally {
    await client.close();
  }
});

test("ToolContext progress 转发 progressToken，roots 转换 file URI", async () => {
  const progress: unknown[] = [];
  let rootsSeen: string[] = [];
  const tool = defineTool({
    name: "context_probe",
    description: "测试上下文扩展字段",
    input: {},
    handler: async (_args, ctx) => {
      await ctx.progress(1, 2, "working");
      rootsSeen = await ctx.roots();
      return { ok: true };
    },
  });
  const server = createServer({ tools: [tool] });
  const client = new Client(
    { name: "context-test", version: "0.0.0" },
    {
      capabilities: { roots: { listChanged: true } },
    },
  );
  client.setNotificationHandler(ProgressNotificationSchema, (notification) => {
    progress.push(notification.params);
  });
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: pathToFileURL(process.cwd()).toString() }],
  }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const result = await client.callTool({
    name: "context_probe",
    arguments: {},
    _meta: { progressToken: "progress-1" },
  });
  expect(result.isError).toBeFalsy();
  expect(progress).toContainEqual({
    progressToken: "progress-1",
    progress: 1,
    total: 2,
    message: "working",
  });
  expect(rootsSeen).toEqual([path.resolve(process.cwd())]);
  await client.close();
});

test("客户端取消会传播到 ToolContext.signal", async () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const entered = deferred<void>();
  const cancellationObserved = deferred<boolean>();
  const tool = defineTool({
    name: "cancel_probe",
    description: "测试取消信号传播",
    input: {},
    handler: async (_args, ctx) => {
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) resolve();
        else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        entered.resolve();
      });
      cancellationObserved.resolve(ctx.signal.aborted);
      return { aborted: ctx.signal.aborted };
    },
  });
  const server = createServer({ tools: [tool] });
  const client = new Client({ name: "cancel-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const controller = new AbortController();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = client.callTool({ name: tool.name, arguments: {} }, undefined, {
      signal: controller.signal,
    });
    const outcome = call.then(
      () => ({ rejected: false as const }),
      (error: unknown) => ({ rejected: true as const, error }),
    );
    expect(await Promise.race([entered.promise.then(() => "entered"), outcome])).toBe("entered");
    controller.abort();
    expect(await outcome).toMatchObject({ rejected: true, error: expect.anything() });
    await expect(cancellationObserved.promise).resolves.toBe(true);
  } finally {
    controller.abort();
    await client.close();
    await server.close();
  }
});
test("lceda-connect mcp tools 列出工具", async () => {
  const io = createMemoryIo();
  const code = await main({ argv: ["mcp", "tools"], io });
  expect(code).toBe(0);
  expect(io.lines.join("\n")).toContain("lceda_info");
});
