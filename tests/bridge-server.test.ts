import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";

import { afterAll, expect, test, vi } from "vite-plus/test";
import WebSocket from "ws";
import { runBridgeClientCommand } from "../src/bridge/cli.ts";
import {
  BridgeClient,
  BridgeClientError,
  discover,
  execute,
  executeWithReceipt,
  health,
  operationStatus,
  requireConnected,
  requireEndpoint,
  selectWindow,
  windows,
} from "../src/bridge/client.ts";
import { createMemoryIo } from "../src/core/io.ts";
import {
  BRIDGE_MAX_BODY_BYTES,
  BRIDGE_MAX_CODE_BYTES,
  BRIDGE_MAX_PENDING_REQUESTS,
  BRIDGE_SERVICE_ID,
  BRIDGE_RUNTIME_ENV,
  BRIDGE_TOKEN_FILE_PREFIX,
  BRIDGE_TOKEN_FILE_SUFFIX,
  BRIDGE_TOKEN_HEADER,
  rawDataText,
  type BridgeExecuteResponse,
  type BridgeHealthResponse,
} from "../src/bridge/protocol.ts";
import { startBridgeServer, type BridgeServerHandle } from "../src/bridge/server.ts";
import { DOC_PROBE_JS, NET_NAMES_JS } from "../src/eda/payloads.ts";

// 集成测试：真的起 HTTP + WS 服务，用 ws 包模拟编辑器端。
// 端口用 0 让系统挑，避免和本机正在跑的 bridge 抢 49620-49629。

const previousRuntime = process.env.LCEDA_BRIDGE_RUNTIME;
const testRuntime = mkdtempSync(path.join(os.tmpdir(), "lceda-bridge-server-"));
process.env.LCEDA_BRIDGE_RUNTIME = testRuntime;
afterAll(() => {
  if (previousRuntime === undefined) delete process.env.LCEDA_BRIDGE_RUNTIME;
  else process.env.LCEDA_BRIDGE_RUNTIME = previousRuntime;
  rmSync(testRuntime, { recursive: true, force: true });
});

interface FakeEditor {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  waitMessage: (
    predicate: (msg: Record<string, unknown>) => boolean,
  ) => Promise<Record<string, unknown>>;
  send: (message: unknown) => void;
  close: () => void;
  /** 收到 execute 时怎么回；返回 null 表示不回（用来测超时）。 */
  onExecute: ((message: Record<string, unknown>) => Record<string, unknown> | null) | null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor<T>(probe: () => Promise<T | null> | T | null, timeoutMs = 4000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor 超时");
    await delay(20);
  }
}

const UNDICI_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 79, 87, 95, 101, 102, 103,
  104, 109, 110, 111, 113, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514,
  515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720,
  1723, 2049, 3659, 4045, 5060, 5061, 6000, 6697, 10080,
]);

function isUndiciBlockedPort(port: number): boolean {
  return UNDICI_BLOCKED_PORTS.has(port) || (port >= 6665 && port <= 6669);
}

async function startServer(
  options: Parameters<typeof startBridgeServer>[0] = {},
): Promise<BridgeServerHandle> {
  const autoPort = options.port === undefined || options.port === 0;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const server = await startBridgeServer({ port: 0, logger: () => {}, ...options });
    if (!autoPort || !isUndiciBlockedPort(server.port)) return server;
    await server.close();
  }
  throw new Error("Unable to allocate a port accepted by Undici");
}

async function connectEditor(port: number, windowId?: string): Promise<FakeEditor> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/eda`);
  const messages: Record<string, unknown>[] = [];
  const waiters: {
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
    timer: NodeJS.Timeout;
  }[] = [];

  const editor: FakeEditor = {
    ws,
    messages,
    onExecute: null,
    waitMessage: (predicate) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const seen = messages.find((message) => predicate(message));
        if (seen) {
          resolve(seen);
          return;
        }
        const timer = setTimeout(() => reject(new Error("等待 WS 消息超时")), 4000);
        waiters.push({ predicate, resolve, timer });
      }),
    send: (message) => {
      ws.send(JSON.stringify(message));
    },
    close: () => {
      ws.terminate();
    },
  };

  ws.on("message", (raw) => {
    const message = JSON.parse(rawDataText(raw)) as Record<string, unknown>;
    messages.push(message);
    for (const waiter of waiters.slice()) {
      if (!waiter.predicate(message)) continue;
      clearTimeout(waiter.timer);
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(message);
    }
    if (message.type === "execute" && editor.onExecute) {
      const reply = editor.onExecute(message);
      if (reply) ws.send(JSON.stringify(reply));
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const handshake = await editor.waitMessage((msg) => msg.type === "handshake");
  expect(handshake.service).toBe(BRIDGE_SERVICE_ID);
  expect(handshake.clientType).toBe("eda");
  if (windowId) editor.send({ type: "register", windowId });
  return editor;
}

function baseUrl(server: BridgeServerHandle): string {
  return `http://127.0.0.1:${server.port}`;
}

function tokenHeaders(url: string): Record<string, string> {
  const port = new URL(url).port;
  const runtimeDir =
    process.env[BRIDGE_RUNTIME_ENV] ??
    path.join(
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "share"),
      "lceda-bridge",
    );
  const token = readFileSync(
    path.join(runtimeDir, `${BRIDGE_TOKEN_FILE_PREFIX}${port}${BRIDGE_TOKEN_FILE_SUFFIX}`),
    "utf8",
  ).trim();
  return { [BRIDGE_TOKEN_HEADER]: token };
}

async function requestWithHost(
  port: number,
  pathName: string,
  headers: Record<string, string>,
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: pathName,
        method: "GET",
        headers,
      },
      (res) => {
        res.resume();
        res.once("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.once("error", reject);
    req.end();
  });
}

async function getJson<T>(url: string): Promise<{ status: number; headers: Headers; body: T }> {
  const response = await fetch(url, { headers: tokenHeaders(url) });
  return { status: response.status, headers: response.headers, body: (await response.json()) as T };
}

async function postJson<T>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...tokenHeaders(url) },
    body: JSON.stringify(payload),
  });
  return { status: response.status, body: (await response.json()) as T };
}

test("fixed reads release local wait slots without discarding correlated late results", async () => {
  const server = await startServer();
  const url = baseUrl(server);
  let editor: FakeEditor | undefined;
  try {
    editor = await connectEditor(server.port, "read-capacity");
    const endpoint = await waitFor(async () => {
      const state = (await getJson<BridgeHealthResponse>(`${url}/health`)).body;
      return state.edaConnected ? state : null;
    });
    const dispatch = (
      operationId: string,
      remainingMs: number,
      document?: { documentUuid: string; documentType: number },
    ) =>
      postJson<BridgeExecuteResponse>(`${url}/execute`, {
        code: DOC_PROBE_JS,
        windowId: "read-capacity",
        serverInstanceId: endpoint.serverInstanceId,
        operationId,
        remainingMs,
        ...document,
      });
    expect(endpoint.serverInstanceId).toBeDefined();
    const readStatus = (id: string) =>
      operationStatus(
        server.port,
        { operationId: id, serverInstanceId: endpoint.serverInstanceId! },
        {
          token: tokenHeaders(url)[BRIDGE_TOKEN_HEADER],
        },
      );
    for (let index = 0; index < BRIDGE_MAX_PENDING_REQUESTS; index += 8) {
      const batch = await Promise.all(
        Array.from({ length: 8 }, (_value, offset) => dispatch(`capacity-${index + offset}`, 100)),
      );
      for (const response of batch) {
        expect(response.body.operation).toMatchObject({ execution: "unknown", retrySafe: false });
      }
    }
    expect((await getJson<BridgeHealthResponse>(`${url}/health`)).body.pendingRequests).toBe(0);
    expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(
      BRIDGE_MAX_PENDING_REQUESTS,
    );

    const before = await readStatus("capacity-0");
    const original = before.operation;
    expect(original).toMatchObject({ execution: "unknown", retrySafe: false });
    expect(before.receiptAvailability).toBe("not_settled");
    const replay = await dispatch("capacity-0", 100);
    expect(replay.body).toMatchObject({
      errorCode: "OPERATION_ALREADY_RECORDED",
      dispatch: "not_started",
    });

    editor.onExecute = (message) => ({
      type: "result",
      id: message.id,
      result: { type: 3, uuid: "fresh" },
    });
    const next = await dispatch("fresh-read", 1000);
    expect(next.status).toBe(200);
    expect(next.body.operation).toMatchObject({
      operationId: "fresh-read",
      execution: "completed",
    });

    editor.send({
      type: "result",
      id: "capacity-0",
      result: { type: 3 },
      error: "synthetic contradiction",
    });
    editor.send({ type: "result", id: "capacity-0", result: null });
    const late = await waitFor(async () => {
      const entry = await readStatus("capacity-0");
      return entry.operation.execution === "completed" ? entry : null;
    });
    expect(late.operation.target).toEqual(original.target);
    expect(late.receipt).toEqual({ result: null });
    expect(late.receiptAvailability).toBe("stored");

    const dispatched = editor.messages.filter(({ type }) => type === "execute").length;
    const invalid = await dispatch("invalid-document", 1000, {
      documentType: 3,
      documentUuid: "bad\nref",
    });
    expect(invalid.body).toMatchObject({ dispatch: "not_started", errorCode: "TARGET_INVALID" });
    expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(dispatched);

    editor.onExecute = null;
    const guarded = dispatch("guarded-read", 1000, { documentType: 3, documentUuid: "fresh" });
    const frame = await editor.waitMessage(({ id }) => id === "guarded-read");
    const guard = String(frame.code).match(/const guard = "([\da-f-]+)"/u)?.[1];
    expect(guard).toBeDefined();
    editor.send({
      type: "result",
      id: "guarded-read",
      result: { guard, changed: "invalid", result: 42 },
    });
    editor.send({
      type: "result",
      id: "guarded-read",
      result: { guard, changed: true, result: 42 },
    });
    editor.send({
      type: "result",
      id: "guarded-read",
      result: { guard, unavailable: true, result: 42 },
    });
    editor.send({
      type: "result",
      id: "guarded-read",
      result: { guard, result: { type: 3, uuid: "fresh" } },
    });
    expect((await guarded).body).toMatchObject({
      success: true,
      result: { type: 3, uuid: "fresh" },
    });

    const expiredGuarded = dispatch("guarded-unavailable", 200, {
      documentType: 3,
      documentUuid: "fresh",
    });
    const delayed = await editor.waitMessage(({ id }) => id === "guarded-unavailable");
    const delayedGuard = String(delayed.code).match(/const guard = "([\da-f-]+)"/u)?.[1];
    expect(delayedGuard).toBeDefined();
    const expired = (await expiredGuarded).body.operation;
    expect(expired).toMatchObject({ execution: "unknown", errorCode: "WAIT_DEADLINE_EXCEEDED" });
    editor.send({
      type: "result",
      id: "guarded-unavailable",
      result: { guard: delayedGuard, unavailable: true },
    });
    const retained = await waitFor(async () => {
      const state = await readStatus("guarded-unavailable");
      return state.operation.recovery?.join(",") === "status" ? state : null;
    });
    expect(retained.operation).toEqual({ ...expired, recovery: ["status"] });
    expect(retained.receiptAvailability).toBe("not_settled");
    expect(retained).not.toHaveProperty("receipt");
  } finally {
    editor?.close();
    await server.close();
  }
});

test("document-bound reads distinguish failed identity checks from confirmed document changes", async () => {
  const server = await startServer();
  let editor: FakeEditor | undefined;
  try {
    editor = await connectEditor(server.port, "guard-fixture");
    const endpoint = await waitFor(async () => {
      const info = await health(server.port);
      return info.edaConnected ? info : null;
    });
    const match = { documentType: 3, uuid: "pcb-fixture" };
    const empty = null;
    const malformed = { documentType: 3 };
    const rejected = Symbol("synthetic getter rejection");
    const cases = [
      { docs: [undefined], execution: "unknown", code: "DOCUMENT_IDENTITY_UNVERIFIED", samples: 0 },
      { docs: [empty], execution: "failed", code: "TARGET_CHANGED", samples: 0 },
      {
        docs: [match, malformed],
        execution: "unknown",
        code: "DOCUMENT_IDENTITY_UNVERIFIED",
        samples: 1,
      },
      {
        docs: [match, rejected],
        execution: "unknown",
        code: "DOCUMENT_IDENTITY_UNVERIFIED",
        samples: 1,
      },
      {
        docs: [match, { ...match, uuid: "other-fixture" }],
        execution: "failed",
        code: "TARGET_CHANGED",
        samples: 1,
      },
      { docs: [match, match], execution: "completed", code: undefined, samples: 1 },
    ] as const;
    const net = "synthetic-guard-sample";
    let index = 0;
    for (const row of cases) {
      const operationId = `guard-fixture-${index++}`;
      const response = postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
        code: NET_NAMES_JS,
        windowId: "guard-fixture",
        documentUuid: match.uuid,
        documentType: match.documentType,
        serverInstanceId: endpoint.serverInstanceId,
        operationId,
        remainingMs: 700,
      });
      const sent = await editor.waitMessage(
        ({ type, id }) => type === "execute" && id === operationId,
      );
      let samples = 0;
      let identityCalls = 0;
      // Execute only the candidate server's exact fixed-read wrapper in a local VM with fake APIs.
      const result = await runInNewContext(`(async () => { ${sent.code} })()`, {
        eda: {
          dmt_SelectControl: {
            getCurrentDocumentInfo: async () => {
              if (identityCalls >= row.docs.length) throw new Error("unexpected identity probe");
              const doc = row.docs[identityCalls++];
              if (doc === rejected) throw new Error("synthetic getter exception");
              return doc;
            },
          },
          pcb_Net: {
            getAllNetsName: async () => {
              samples++;
              return [net];
            },
          },
        },
      });
      editor.send({ type: "result", id: operationId, result });
      const { body } = await response;
      expect(identityCalls).toBe(row.docs.length);
      expect(samples).toBe(row.samples);
      expect(body.operation).toMatchObject({
        operationId,
        execution: row.execution,
        retrySafe: false,
        target: { transportTargetId: "guard-fixture", documentUuid: match.uuid },
      });
      expect(body.operation?.errorCode).toBe(row.code);
      if (row.execution === "completed") {
        expect(body.result).toEqual({ available: true, count: 1, netNames: [net] });
      } else {
        expect(body).not.toHaveProperty("result");
        expect(JSON.stringify(body)).not.toContain(net);
        expect(JSON.stringify(body)).not.toContain("synthetic getter exception");
      }
    }
    expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(cases.length);
  } finally {
    editor?.close();
    await server.close();
  }
});

test("GET /health 字段与顺序、CORS、OPTIONS 与 404", async () => {
  const server = await startServer();
  try {
    const healthRes = await getJson<BridgeHealthResponse>(`${baseUrl(server)}/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(Object.keys(healthRes.body)).toEqual([
      "service",
      "status",
      "edaConnected",
      "edaWindowCount",
      "activeWindowId",
      "pendingRequests",
      "serverInstanceId",
      "documentWriteCapability",
      "timestamp",
    ]);
    expect(healthRes.body.service).toBe(BRIDGE_SERVICE_ID);
    expect(healthRes.body.status).toBe("ok");
    expect(healthRes.body.edaConnected).toBe(false);
    expect(healthRes.body.edaWindowCount).toBe(0);
    expect(healthRes.body.activeWindowId).toBeNull();
    expect(healthRes.body.pendingRequests).toBe(0);
    expect(healthRes.body.serverInstanceId).toMatch(/^[\da-f-]{36}$/u);
    expect(healthRes.body.documentWriteCapability).toBe("restricted");
    expect(typeof healthRes.body.timestamp).toBe("number");

    const optionsRes = await fetch(`${baseUrl(server)}/health`, { method: "OPTIONS" });
    expect(optionsRes.status).toBe(403);
    expect(optionsRes.headers.get("access-control-allow-methods")).toBeNull();

    const notFound = await getJson<{ error: string }>(`${baseUrl(server)}/nope`);
    expect(notFound.status).toBe(404);
    expect(notFound.body).toEqual({ error: "Not found" });
  } finally {
    await server.close();
  }
});

test("编辑器注册窗口、/eda-windows、切换窗口与 /execute 往返", async () => {
  const server = await startServer();
  const editorA = await connectEditor(server.port, "win-a");
  const editorB = await connectEditor(server.port, "win-b");
  try {
    await waitFor(async () => {
      const state = await health(server.port);
      return state.edaWindowCount === 2 ? state : null;
    });

    const list = await windows(server.port);
    expect(list).toEqual({
      windows: [
        { windowId: "win-a", connected: true, active: true, sessionEpoch: expect.any(String) },
        { windowId: "win-b", connected: true, active: false, sessionEpoch: expect.any(String) },
      ],
      activeWindowId: "win-a",
      count: 2,
      serverInstanceId: expect.any(String),
    });
    expect(list.windows[0].sessionEpoch).not.toBe(list.windows[1].sessionEpoch);

    const missing = await postJson<{ error: string }>(`${baseUrl(server)}/eda-windows/select`, {
      windowId: "nope",
    });
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'EDA window "nope" not found' });

    const selected = await postJson<{ success: boolean; activeWindowId: string }>(
      `${baseUrl(server)}/eda-windows/select`,
      { windowId: "win-b" },
    );
    expect(selected.status).toBe(200);
    expect(selected.body).toEqual({ success: true, activeWindowId: "win-b" });

    expect((await windows(server.port)).activeWindowId).toBe("win-b");
    const read = (code: string, windowId?: string) =>
      postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, { code, windowId });
    const ambiguity = await read(DOC_PROBE_JS);
    expect(ambiguity.status).toBe(409);
    expect(ambiguity.body).toMatchObject({
      errorCode: "TARGET_AMBIGUOUS",
      dispatch: "not_started",
    });
    const refused = await read("return 42;", "win-a");
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      errorCode: "TRANSPORT_WRITE_RESTRICTED",
      dispatch: "not_started",
    });
    for (const [index, editor] of [editorA, editorB].entries()) {
      const other = index === 0 ? editorB : editorA;
      const window = list.windows[index];
      const before = other.messages.filter(({ type }) => type === "execute").length;
      const result = { type: 3, uuid: `doc-${index}` };
      editor.onExecute = (message) => ({ type: "result", id: message.id, result });
      const reply = await read(DOC_PROBE_JS, window.windowId);
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({
        success: true,
        result,
        windowId: window.windowId,
        operation: {
          execution: "completed",
          retrySafe: false,
          receiptTrust: "legacy_socket",
          target: {
            serverInstanceId: list.serverInstanceId,
            sessionEpoch: window.sessionEpoch,
            transportTargetId: window.windowId,
          },
        },
      });
      expect(other.messages.filter(({ type }) => type === "execute")).toHaveLength(before);
      expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(1);
    }
  } finally {
    editorA.close();
    editorB.close();
    await server.close();
  }
});

test("未连接 / 缺 code / 非法 JSON 的状态码", async () => {
  const server = await startServer();
  try {
    const noWindow = await postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
    });
    expect(noWindow.status).toBe(503);
    expect(noWindow.body).toMatchObject({
      success: false,
      errorCode: "NOT_CONNECTED",
      dispatch: "not_started",
    });
    expect(noWindow.body.operation).toBeUndefined();

    const missingCode = await postJson<{ error: string }>(`${baseUrl(server)}/execute`, {});
    expect(missingCode.status).toBe(400);
    expect(missingCode.body).toEqual({ error: 'Missing "code" field (string)' });

    const badBody = await postJson<{ error: string }>(`${baseUrl(server)}/execute`, {
      code: 123,
    });
    expect(badBody.status).toBe(400);

    const badJson = await fetch(`${baseUrl(server)}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...tokenHeaders(`${baseUrl(server)}/execute`),
      },
      body: "{ 不是 json",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "Invalid request body" });

    // 指定一个不存在的窗口也是「未连接」语义
    const ghost = await postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
      windowId: "ghost",
    });
    expect(ghost.status).toBe(503);
    expect(ghost.body).toMatchObject({ errorCode: "NOT_CONNECTED", dispatch: "not_started" });
  } finally {
    await server.close();
  }
});

test("固定读取等待超时返回未知且释放本地等待槽", async () => {
  const server = await startServer({ requestTimeoutMs: 120 });
  const editor = await connectEditor(server.port, "win-slow");
  editor.onExecute = () => null;
  try {
    await waitFor(async () => {
      const state = await health(server.port);
      return state.edaConnected ? state : null;
    });
    const started = performance.now();
    const pending = postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
      operationId: "slow-read",
    });
    const frame = await editor.waitMessage(({ type }) => type === "execute");
    expect(frame).toMatchObject({ id: "slow-read", code: DOC_PROBE_JS });
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      success: false,
      errorCode: "WAIT_DEADLINE_EXCEEDED",
      operation: { operationId: "slow-read", execution: "unknown", retrySafe: false },
    });

    expect(performance.now() - started).toBeLessThan(5000);
    const state = await health(server.port);
    expect(state.pendingRequests).toBe(0);
    await expect(
      operationStatus(server.port, {
        operationId: "slow-read",
        serverInstanceId: state.serverInstanceId!,
      }),
    ).resolves.toMatchObject({
      receiptAvailability: "not_settled",
      operation: { execution: "unknown" },
    });
  } finally {
    editor.close();
    await server.close();
  }
});

test("编辑器断线时拒绝该窗口的 pending 请求，并重选激活窗口", async () => {
  const server = await startServer();
  const editorA = await connectEditor(server.port, "win-1");
  const editorB = await connectEditor(server.port, "win-2");
  editorA.onExecute = () => null;
  try {
    await waitFor(async () => {
      const state = await health(server.port);
      return state.edaWindowCount === 2 ? state : null;
    });

    const pending = postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
      operationId: "disconnect-read",
      windowId: "win-1",
    });
    // 等编辑器真的收到请求，再断线，确保走的是断线拒绝分支
    await editorA.waitMessage((message) => message.type === "execute");
    await waitFor(async () => {
      const state = await health(server.port);
      return state.pendingRequests === 1 ? state : null;
    });

    editorA.close();
    const result = await pending;
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({
      success: false,
      errorCode: "WINDOW_DISCONNECTED",
      operation: {
        operationId: "disconnect-read",
        execution: "unknown",
        retrySafe: false,
        recovery: ["status"],
        target: { transportTargetId: "win-1" },
      },
    });
    expect(editorB.messages.filter(({ type }) => type === "execute")).toHaveLength(0);

    const state = await waitFor(async () => {
      const current = await health(server.port);
      return current.activeWindowId === "win-2" ? current : null;
    });
    expect(state.edaWindowCount).toBe(1);
    expect(state.activeWindowId).toBe("win-2");
  } finally {
    editorA.close();
    editorB.close();
    await server.close();
  }
});

test("同 windowId 重连不继承旧操作，旧连接关闭不删除新映射", async () => {
  const logs: string[] = [];
  const server = await startServer({ requestTimeoutMs: 1000, logger: (line) => logs.push(line) });
  const oldEditor = await connectEditor(server.port, "win-reconnect");
  let newEditor: FakeEditor | null = null;
  try {
    oldEditor.onExecute = () => null;
    const original = await waitFor(async () => {
      const list = await windows(server.port);
      return list.windows[0]?.sessionEpoch ? list : null;
    });
    const epoch = original.windows[0].sessionEpoch;
    const pending = postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
      operationId: "original-read",
      windowId: "win-reconnect",
      sessionEpoch: epoch,
    });
    await oldEditor.waitMessage(({ id }) => id === "original-read");

    newEditor = await connectEditor(server.port, "win-reconnect");
    const replacement = newEditor;
    replacement.onExecute = (message) => ({
      type: "result",
      id: message.id,
      result: { type: 3, uuid: "new-document" },
    });
    const current = await waitFor(async () => {
      const list = await windows(server.port);
      return list.windows[0]?.sessionEpoch && list.windows[0]?.sessionEpoch !== epoch ? list : null;
    });

    oldEditor.close();
    await waitFor(() =>
      logs.some((line) => line.includes("EDA window disconnected: win-reconnect")) ? true : null,
    );
    const pendingResult = await pending;
    expect(pendingResult.status).toBe(409);
    expect(pendingResult.body).toMatchObject({
      errorCode: "TARGET_CHANGED",
      operation: { execution: "unknown", retrySafe: false, target: { sessionEpoch: epoch } },
    });
    const stale = await postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
      windowId: "win-reconnect",
      sessionEpoch: epoch,
    });
    expect(stale.body).toMatchObject({ errorCode: "TARGET_CHANGED", dispatch: "not_started" });
    expect(replacement.messages.filter(({ type }) => type === "execute")).toHaveLength(0);

    const executed = await postJson<BridgeExecuteResponse>(`${baseUrl(server)}/execute`, {
      code: DOC_PROBE_JS,
      operationId: "replacement-read",
      windowId: "win-reconnect",
      sessionEpoch: current.windows[0].sessionEpoch,
    });
    expect(executed.status).toBe(200);
    expect(executed.body).toMatchObject({
      result: { type: 3, uuid: "new-document" },
      operation: {
        operationId: "replacement-read",
        target: { sessionEpoch: current.windows[0].sessionEpoch },
      },
    });
    expect((await windows(server.port)).windows[0].sessionEpoch).toBe(
      current.windows[0].sessionEpoch,
    );
    await expect(
      operationStatus(server.port, {
        operationId: "original-read",
        serverInstanceId: original.serverInstanceId!,
      }),
    ).resolves.toMatchObject({
      receiptAvailability: "not_settled",
      operation: { execution: "unknown", retrySafe: false, target: { sessionEpoch: epoch } },
    });
  } finally {
    oldEditor.close();
    newEditor?.close();
    await server.close();
  }
});

test("已有实例时 startBridgeServer 直接复用，不重复监听", async () => {
  const first = await startServer();
  try {
    const second = await startBridgeServer({
      portFirst: first.port,
      portLast: first.port,
      logger: () => {},
    });
    expect(second.reused).toBe(true);
    expect(second.port).toBe(first.port);
    await second.close();

    const state = await health(first.port);
    expect(state.service).toBe(BRIDGE_SERVICE_ID);
  } finally {
    await first.close();
  }
});

test("client.ts 全流程：discover / health / windows / select / execute 与错误码", async () => {
  const server = await startServer();
  const editor = await connectEditor(server.port, "win-c");
  const fixtureDocument = { type: 3, uuid: "client-document" };
  editor.onExecute = ({ id }) => ({ type: "result", id, result: fixtureDocument });
  try {
    const found = await discover({ portFirst: server.port, portLast: server.port });
    expect(found?.port).toBe(server.port);
    expect(found?.health.service).toBe(BRIDGE_SERVICE_ID);

    // 绑定端口的客户端对象与函数式 API 等价
    const client = await BridgeClient.discover({ portFirst: server.port, portLast: server.port });
    expect(client?.port).toBe(server.port);
    expect((await client!.health()).service).toBe(BRIDGE_SERVICE_ID);
    expect(await client!.execute(DOC_PROBE_JS)).toEqual(fixtureDocument);

    const state = await requireConnected(server.port);
    expect(state.edaConnected).toBe(true);

    const list = await windows(server.port);
    expect(list.windows[0]).toMatchObject({ windowId: "win-c", connected: true, active: true });
    await selectWindow(server.port, "win-c");
    await expect(execute(server.port, DOC_PROBE_JS)).resolves.toEqual(fixtureDocument);
    await expect(
      executeWithReceipt(server.port, DOC_PROBE_JS, { operationId: "sdk-doc-read" }),
    ).resolves.toMatchObject({
      result: fixtureDocument,
      operation: {
        operationId: "sdk-doc-read",
        execution: "completed",
        receiptTrust: "legacy_socket",
        retrySafe: false,
        target: {
          serverInstanceId: list.serverInstanceId,
          transportTargetId: "win-c",
          sessionEpoch: list.windows[0].sessionEpoch,
        },
      },
    });
    await expect(execute(server.port, "return 42;")).rejects.toMatchObject({
      code: "TRANSPORT_WRITE_RESTRICTED",
      exitCode: 4,
    });
    expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(3);

    // 助记文案不等于连接状态；此错误帧属于原目标的已派发读取。
    editor.onExecute = ({ id }) => ({ type: "error", id, error: "window is not connected" });
    await expect(
      execute(server.port, DOC_PROBE_JS, { operationId: "sdk-doc-failure" }),
    ).rejects.toMatchObject({
      code: "PROTOCOL",
      exitCode: 4,
      details: { execution: "failed", errorCode: "EDITOR_READ_FAILED", retrySafe: false },
    });

    editor.onExecute = () => null;
    const pending = execute(server.port, DOC_PROBE_JS, {
      operationId: "sdk-doc-wait",
      timeoutMs: 300,
    }).catch((error: unknown) => error);
    await editor.waitMessage(({ id }) => id === "sdk-doc-wait");
    expect(await pending).toMatchObject({
      code: "OPERATION_UNKNOWN",
      exitCode: 5,
      details: { operationId: "sdk-doc-wait", execution: "unknown", retrySafe: false },
    });
    expect(editor.messages.filter(({ id }) => id === "sdk-doc-wait")).toHaveLength(1);
    editor.close();
    await waitFor(async () => ((await windows(server.port)).count === 0 ? true : null));
    await expect(execute(server.port, DOC_PROBE_JS)).rejects.toMatchObject({
      code: "NOT_CONNECTED",
      exitCode: 3,
    });
  } finally {
    editor.close();
    await server.close();
  }

  // 服务关掉后：discover 找不到，requireEndpoint 报 NO_BRIDGE
  const afterClose = await discover({ portFirst: server.port, portLast: server.port });
  expect(afterClose).toBeNull();
  const missing = await requireEndpoint({ portFirst: server.port, portLast: server.port }).catch(
    (caught: unknown) => caught,
  );
  expect(missing).toBeInstanceOf(BridgeClientError);
  expect((missing as BridgeClientError).code).toBe("NO_BRIDGE");
  expect((missing as BridgeClientError).exitCode).toBe(2);
});

test("agent 端 WS：ping/pong 保留，执行请求不会派发", async () => {
  const server = await startServer();
  const editor = await connectEditor(server.port, "win-ws");
  const agent = new WebSocket(`ws://127.0.0.1:${server.port}/agent`, {
    headers: tokenHeaders(`${baseUrl(server)}/agent`),
  });
  try {
    const frames: Record<string, unknown>[] = [];
    agent.on("message", (raw) => {
      frames.push(JSON.parse(rawDataText(raw)) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      agent.once("open", () => resolve());
      agent.once("error", reject);
    });
    await waitFor(() => (frames.length > 0 ? frames[0] : null));
    expect(frames[0]).toMatchObject({
      type: "handshake",
      service: BRIDGE_SERVICE_ID,
      clientType: "agent",
    });

    agent.send(JSON.stringify({ type: "ping", id: "p1" }));
    const pong = await waitFor(() => frames.find((frame) => frame.type === "pong") ?? null);
    expect(pong.id).toBe("p1");

    agent.send(JSON.stringify({ type: "execute", id: "e1", code: DOC_PROBE_JS }));
    const refused = await waitFor(() => frames.find((frame) => frame.type === "error") ?? null);
    expect(refused).toMatchObject({
      id: "e1",
      error: expect.stringContaining("AGENT_WS_EXECUTION_RESTRICTED"),
    });
    expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(0);
  } finally {
    agent.terminate();
    editor.close();
    await server.close();
  }
});

test("startBridgeServer 强制回环且 HTTP body/code 超限返回 413", async () => {
  await expect(startBridgeServer({ host: "0.0.0.0", port: 0, logger: () => {} })).rejects.toThrow(
    "只能监听回环地址",
  );
  const server = await startServer();
  try {
    const oversizedCode = await fetch(`${baseUrl(server)}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...tokenHeaders(`${baseUrl(server)}/execute`),
      },
      body: JSON.stringify({ code: "x".repeat(BRIDGE_MAX_CODE_BYTES + 1) }),
    });
    expect(oversizedCode.status).toBe(413);

    const oversizedBody = await fetch(`${baseUrl(server)}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...tokenHeaders(`${baseUrl(server)}/execute`),
      },
      body: JSON.stringify({ code: "x", padding: "x".repeat(BRIDGE_MAX_BODY_BYTES) }),
    });
    expect(oversizedBody.status).toBe(413);
  } finally {
    await server.close();
  }
});

test("agent HTTP 安全闸口：无 token 401、伪造 Host 421、跨源 Origin 403、AUTH=off 放行", async () => {
  const server = await startServer();
  const url = `${baseUrl(server)}/eda-windows`;
  const token = tokenHeaders(url);
  const previousAuth = process.env.LCEDA_BRIDGE_AUTH;
  try {
    const noToken = await fetch(url);
    expect(noToken.status).toBe(401);

    const forgedHost = await requestWithHost(server.port, "/eda-windows", {
      ...token,
      host: `example.test:${server.port}`,
    });
    expect(forgedHost).toBe(421);

    const crossOrigin = await fetch(url, {
      headers: { ...token, origin: "https://evil.example" },
    });
    expect(crossOrigin.status).toBe(403);

    process.env.LCEDA_BRIDGE_AUTH = "off";
    const authOff = await fetch(url);
    expect(authOff.status).toBe(200);
  } finally {
    if (previousAuth === undefined) delete process.env.LCEDA_BRIDGE_AUTH;
    else process.env.LCEDA_BRIDGE_AUTH = previousAuth;
    await server.close();
  }
});

test("固定读取等待槽耗尽时 HTTP 和 SDK 都确认未派发", async () => {
  const server = await startServer({ requestTimeoutMs: 12_000 });
  const editor = await connectEditor(server.port, "win-pending");
  editor.onExecute = () => null;
  const url = `${baseUrl(server)}/execute`;
  const pending: Promise<unknown>[] = [];
  try {
    const list = await waitFor(async () => {
      const snapshot = await windows(server.port);
      return snapshot.windows[0]?.sessionEpoch ? snapshot : null;
    });
    for (let index = 0; index < BRIDGE_MAX_PENDING_REQUESTS; index += 1) {
      pending.push(
        postJson<BridgeExecuteResponse>(url, {
          code: DOC_PROBE_JS,
          operationId: `capacity-${index}`,
        }).catch((error: unknown) => error),
      );
    }
    await waitFor(async () => {
      const healthState = await health(server.port);
      return healthState.pendingRequests === BRIDGE_MAX_PENDING_REQUESTS ? healthState : null;
    });
    const overflow = await postJson<BridgeExecuteResponse>(url, {
      code: DOC_PROBE_JS,
      operationId: "overflow-http",
    });
    expect(overflow.status).toBe(409);
    expect(overflow.body).toMatchObject({
      success: false,
      dispatch: "not_started",
      errorCode: "BRIDGE_PENDING_LIMIT",
    });
    expect(overflow.body).not.toHaveProperty("operation");
    await expect(
      executeWithReceipt(server.port, DOC_PROBE_JS, { operationId: "overflow-sdk" }),
    ).rejects.toMatchObject({
      code: "BRIDGE_PENDING_LIMIT",
      exitCode: 4,
      details: { operationId: "overflow-sdk", execution: "not_started", retrySafe: false },
    });
    for (const operationId of ["overflow-http", "overflow-sdk"]) {
      await expect(
        operationStatus(server.port, { operationId, serverInstanceId: list.serverInstanceId! }),
      ).rejects.toMatchObject({ code: "OPERATION_NOT_FOUND" });
    }
    expect(BRIDGE_MAX_PENDING_REQUESTS).toBe(64);
    const dispatched = editor.messages.filter(({ type }) => type === "execute").map(({ id }) => id);
    expect(dispatched).toHaveLength(64);
    expect(new Set(dispatched)).toEqual(
      new Set(Array.from({ length: 64 }, (_, index) => `capacity-${index}`)),
    );
  } finally {
    editor.close();
    await Promise.all(pending);
    await server.close();
  }
});

test("/eda Origin 策略允许扩展来源并拒绝普通网页", async () => {
  const server = await startServer();
  const open = (origin: string): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/eda`, { origin });
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });
  try {
    await expect(open("null")).rejects.toThrow();
    for (const origin of ["file://", "app://easyeda", "https://pro.lceda.cn"]) {
      const ws = await open(origin);
      ws.terminate();
    }
    await expect(open("https://evil.example")).rejects.toThrow();
  } finally {
    await server.close();
  }
});

test("Bridge CLI 窗口和切换输出隔离原始标签及附加字段", async () => {
  const label = "https://example.test/?view=pcb&token=fixture-label-marker";
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (new URL(String(input)).pathname.endsWith("/select")) {
      expect(JSON.parse(String(init?.body))).toEqual({ windowId: label });
      return Response.json({
        success: true,
        activeWindowId: label,
        unexpected: "fixture-extra-field",
      });
    }
    return Response.json({
      count: 1,
      activeWindowId: label,
      windows: [{ windowId: label, active: true, connected: true, sessionEpoch: "epoch" }],
      unexpected: "fixture-extra-field",
    });
  });
  try {
    for (const args of [["windows"], ["select", "--window", label]]) {
      const io = createMemoryIo();
      expect(await runBridgeClientCommand([...args, "--port", "49620"], io, {})).toBe(0);
      const text = io.lines.join("\n");
      expect(text).not.toMatch(/fixture-label-marker|fixture-extra-field/);
      expect(JSON.parse(text).activeWindowId).toBe(
        "https://example.test/?view=pcb&token=<REDACTED>",
      );
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    fetch.mockRestore();
  }
});

test("bridge 客户端 CLI：windows / select / exec 与参数校验", async () => {
  const server = await startServer();
  const editor = await connectEditor(server.port, "win-cli");
  editor.onExecute = (message) => ({
    type: "result",
    id: message.id,
    result: { type: 3, uuid: "cli-document" },
    timestamp: Date.now(),
  });
  const env = { ...process.env, LCEDA_BRIDGE_PORT: String(server.port) };
  try {
    const windowsIo = createMemoryIo();
    expect(await runBridgeClientCommand(["windows"], windowsIo, env)).toBe(0);
    const listed = JSON.parse(windowsIo.lines.join("\n")) as {
      port: number;
      count: number;
      windows: { windowId: string }[];
    };
    expect(listed.port).toBe(server.port);
    expect(listed.count).toBe(1);
    expect(listed.windows[0]?.windowId).toBe("win-cli");

    const selectIo = createMemoryIo();
    expect(await runBridgeClientCommand(["select", "--window", "win-cli"], selectIo, env)).toBe(0);
    expect(JSON.parse(selectIo.lines.join("\n"))).toMatchObject({ activeWindowId: "win-cli" });

    const execIo = createMemoryIo();
    expect(await runBridgeClientCommand(["exec", "--code", DOC_PROBE_JS], execIo, env)).toBe(0);
    expect(JSON.parse(execIo.lines.join("\n"))).toMatchObject({
      result: { type: 3, uuid: "cli-document" },
    });
    const refusedIo = createMemoryIo();
    expect(await runBridgeClientCommand(["exec", "--code", "return 7;"], refusedIo, env)).toBe(4);
    expect(refusedIo.errors.join("\n")).toContain("未派发");
    expect(editor.messages.filter(({ type }) => type === "execute")).toHaveLength(1);
    const help = createMemoryIo();
    await runBridgeClientCommand(["help"], help, env);
    expect(help.lines.join("\n")).toContain("不以激活窗口消歧");

    // 缺 code/file 是用法错误（退出码 1），不会打到服务端
    const usageIo = createMemoryIo();
    expect(await runBridgeClientCommand(["exec"], usageIo, env)).toBe(1);
    expect(usageIo.errors.join("\n")).toContain("--code 或 --file");

    // 服务关掉后按 NO_BRIDGE 退出码 2
    await server.close();
    // An in-process fetch pool can reuse a just-closed socket and see a protocol error
    // instead of connection refusal; separately test the CLI's definite-refusal mapping.
    const unavailable = vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError("fixture disconnected", {
        cause: Object.assign(new Error("fixture refused"), { code: "ECONNREFUSED" }),
      }),
    );
    try {
      const offlineIo = createMemoryIo();
      expect(await runBridgeClientCommand(["windows"], offlineIo, env)).toBe(2);
      expect(offlineIo.errors.join("\n")).toContain("没有发现运行中的 bridge");
      expect(unavailable).toHaveBeenCalledTimes(1);
    } finally {
      unavailable.mockRestore();
    }
  } finally {
    editor.close();
    await server.close();
  }
});
