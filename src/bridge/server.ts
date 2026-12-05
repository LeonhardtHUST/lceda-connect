import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIP } from "node:net";
import { createConnection } from "node:net";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";

import {
  BRIDGE_ALLOWED_ORIGINS_ENV,
  BRIDGE_AUTH_ENV,
  BRIDGE_EDA_PATH,
  BRIDGE_EXECUTE_PATH,
  BRIDGE_HEALTH_PATH,
  BRIDGE_LISTEN_HOST,
  BRIDGE_MAX_BODY_BYTES,
  BRIDGE_MAX_CODE_BYTES,
  BRIDGE_MAX_PENDING_REQUESTS,
  BRIDGE_MAX_WS_PAYLOAD_BYTES,
  BRIDGE_PORT_END,
  BRIDGE_PORT_START,
  BRIDGE_REQUEST_TIMEOUT_MS,
  BRIDGE_RUNTIME_ENV,
  BRIDGE_SELECT_WINDOW_PATH,
  BRIDGE_SERVICE_ID,
  BRIDGE_STATUS_PATH,
  MAX_OPERATION_BUDGET_MS,
  OPERATION_DETAIL_TTL_MS,
  OPERATION_ID_RE,
  WRITE_RESTRICTION,
  argsHash,
  isBridgeReference,
  isFixedEditorRead,
  type OperationRecord,
  type TransportTargetRef,
  BRIDGE_TOKEN_ENV,
  BRIDGE_TOKEN_FILE_PREFIX,
  BRIDGE_TOKEN_FILE_SUFFIX,
  BRIDGE_TOKEN_HEADER,
  BRIDGE_WINDOWS_PATH,
  asBridgeMessage,
  rawDataText,
  sameTransportTarget,
  type BridgeClientType,
  type BridgeExecuteResponse,
  type BridgeHealthResponse,
  type BridgeWindowsResponse,
} from "./protocol.ts";

/**
 * 内置的 EasyEDA AI Bridge 服务。
 *
 * 协议、端口、路径、状态码与 easyeda-api-skill/scripts/bridge-server.mjs 保持一致，
 * 差别只有：状态不再放模块级（测试能反复起停）、日志写到 stderr（交给注入的 logger）、
 * 返回 {port, close()} 而不是直接 process.exit。
 */

export interface BridgeServerHandle {
  /** 实际监听端口（复用已有实例时是那个实例的端口）。 */
  port: number;
  host: string;
  /** true 表示命中已有实例，没有真的启动新服务。 */
  reused: boolean;
  close: () => Promise<void>;
}

export interface BridgeServerOptions {
  host?: string;
  portFirst?: number;
  portLast?: number;
  /** 固定端口，0 表示让系统挑；指定后不再扫描端口区间、也不复用已有实例（测试用）。 */
  port?: number;
  requestTimeoutMs?: number;
  logger?: (line: string) => void;
  /** 启动前先扫区间里有没有同款服务，默认 true；指定 port 时不扫。 */
  reuseExisting?: boolean;
  /** 仅供明确的远程部署使用；CLI 不暴露该开关。 */
  allowRemote?: boolean;
}

interface BridgeReadEntry {
  operation: OperationRecord & { target: TransportTargetRef };
  // Socket identity is retained only while a receipt could still arrive.
  socket?: WebSocket;
  documentGuard?: string;
  stopWaiting?: (response: BridgeExecuteResponse) => void;
  // Local wait expiry starts detail retention, not execution settlement.
  detailExpiresAt?: number;
  receipt?: { result?: unknown; error?: string };
  receiptBytes?: number;
}

const MAX_READ_RECORDS = 10_000;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

function defaultLogger(line: string): void {
  process.stderr.write(`${line}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    (isIP(normalized) === 4 && normalized.startsWith("127."))
  );
}

function requestHostMatches(req: IncomingMessage, port: number): boolean {
  const value = req.headers.host?.toLowerCase();
  return (
    value === `127.0.0.1:${port}` || value === `localhost:${port}` || value === `[::1]:${port}`
  );
}

function configuredOrigins(): Set<string> {
  return new Set(
    (process.env[BRIDGE_ALLOWED_ORIGINS_ENV] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );
}

function agentOriginAllowed(origin: string | undefined, allowlist: Set<string>): boolean {
  return origin === undefined || allowlist.has(origin);
}

function edaOriginAllowed(origin: string | undefined, allowlist: Set<string>): boolean {
  if (origin === undefined) return true;
  if (origin === "null") return false;
  if (allowlist.has(origin)) return true;
  try {
    const parsed = new URL(origin);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== "http:" && protocol !== "https:") return true;
    const hostname = parsed.hostname.toLowerCase();
    return (
      isLoopbackHost(hostname) ||
      hostname === "lceda.cn" ||
      hostname.endsWith(".lceda.cn") ||
      hostname === "easyeda.com" ||
      hostname.endsWith(".easyeda.com")
    );
  } catch {
    return false;
  }
}

function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const received = Buffer.from(provided);
  const wanted = Buffer.from(expected);
  return received.length === wanted.length && timingSafeEqual(received, wanted);
}

function authDisabled(): boolean {
  return process.env[BRIDGE_AUTH_ENV]?.toLowerCase() === "off";
}

function unauthorized(res: ServerResponse): void {
  replyJson(res, 401, {
    errorCode: "BRIDGE_UNAUTHORIZED",
    error: "bridge token required (set X-Lceda-Bridge-Token or LCEDA_BRIDGE_AUTH=off)",
  });
}

function forbidden(res: ServerResponse, status = 403): void {
  replyJson(res, status, { error: "Forbidden" });
}

function replyJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

class BodyTooLargeError extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const contentLength = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > BRIDGE_MAX_BODY_BYTES) {
    req.resume();
    throw new BodyTooLargeError("Request body exceeds 4 MiB limit");
  }
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk: Buffer) => {
      if (failed) return;
      size += chunk.length;
      if (size > BRIDGE_MAX_BODY_BYTES) {
        failed = true;
        chunks.length = 0;
        reject(new BodyTooLargeError("Request body exceeds 4 MiB limit"));
        return;
      }
      chunks.push(chunk);
    });
    req.once("end", () => {
      if (!failed) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.once("error", reject);
    req.once("aborted", () => reject(new Error("Request aborted")));
  });
}

/** 探测端口有没有人在监听（连得上就算占用，不管对面是什么服务）。 */
function isPortInUse(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ port, host });
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(300);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

/** 端口上是不是已经有一份同款 bridge（除了 /health 正常还要确认 service）。 */
async function isBridgeRunning(port: number, host: string): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}:${port}${BRIDGE_HEALTH_PATH}`, {
      signal: AbortSignal.timeout(800),
    });
    if (!response.ok) return false;
    const data = (await response.json()) as { service?: unknown };
    return data.service === BRIDGE_SERVICE_ID;
  } catch {
    return false;
  }
}

async function findExistingInstance(
  portFirst: number,
  portLast: number,
  host: string,
): Promise<number | null> {
  for (let port = portFirst; port <= portLast; port += 1) {
    if (await isBridgeRunning(port, host)) return port;
  }
  return null;
}

async function findAvailablePort(
  portFirst: number,
  portLast: number,
  host: string,
): Promise<number> {
  for (let port = portFirst; port <= portLast; port += 1) {
    if (!(await isPortInUse(port, host))) return port;
  }
  throw new Error(`端口区间 ${portFirst}-${portLast} 全被占用`);
}

function listenOnce(server: Server, port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/**
 * 启动 bridge 服务。
 *
 * - 默认先在 49620-49629 里找已有实例，命中就返回 `{ reused: true, close(): 空操作 }`；
 * - 否则从区间第一个空闲端口起监听，HTTP 与 WebSocket 共用同一个 server；
 * - `/eda` 是编辑器端，其它路径是 agent 端。
 */
export async function startBridgeServer(
  options: BridgeServerOptions = {},
): Promise<BridgeServerHandle> {
  const host = options.host ?? BRIDGE_LISTEN_HOST;
  const portFirst = options.portFirst ?? BRIDGE_PORT_START;
  const portLast = options.portLast ?? BRIDGE_PORT_END;
  const requestTimeoutMs = options.requestTimeoutMs ?? BRIDGE_REQUEST_TIMEOUT_MS;
  const logger = options.logger ?? defaultLogger;
  if (!options.allowRemote && !isLoopbackHost(host)) {
    throw new Error(
      `bridge 只能监听回环地址，收到 host=${host}；如确需远程部署请显式 allowRemote=true`,
    );
  }
  const allowlist = configuredOrigins();

  const edaClients = new Map<string, WebSocket>();
  const serverInstanceId = randomUUID();
  const windowEpochs = new Map<string, string>();
  const records = new Map<
    string,
    BridgeReadEntry | Pick<OperationRecord, "normalizedArgsHash" | "target">
  >();
  // Only active local HTTP waits count against BRIDGE_MAX_PENDING_REQUESTS.
  // Post-wait correlation lives in records (bounded by MAX_READ_RECORDS), not here.
  const pendingRequests = new Set<string>();
  let archiveBytes = 0;
  let closed = false;
  let activeEdaWindowId: string | null = null;
  let actualPort = 0;
  let token = "";
  let tokenFilePath: string | null = null;

  if (options.port === undefined && options.reuseExisting !== false) {
    const existing = await findExistingInstance(portFirst, portLast, host);
    if (existing !== null) {
      logger(`✅ 端口 ${existing} 上已经有 ${BRIDGE_SERVICE_ID} 在跑，不再重复启动。`);
      return { port: existing, host, reused: true, close: async () => {} };
    }
  }

  function readRefusal(errorCode: string, error: string): BridgeExecuteResponse {
    return { success: false, errorCode, error, dispatch: "not_started" };
  }

  function compactExpiredRead(id: string, entry: BridgeReadEntry, now: number): boolean {
    if (entry.detailExpiresAt === undefined || now < entry.detailExpiresAt) return false;
    archiveBytes -= entry.receiptBytes ?? 0;
    // Keep the binding for the lifetime of this instance, even without recoverable details.
    records.set(id, {
      normalizedArgsHash: entry.operation.normalizedArgsHash,
      target: entry.operation.target,
    });
    return true;
  }

  function compact(now: number): void {
    for (const [id, entry] of records) {
      if ("operation" in entry) compactExpiredRead(id, entry, now);
    }
  }

  function clearReadCorrelation(entry: BridgeReadEntry): void {
    entry.socket = undefined;
    entry.documentGuard = undefined;
  }

  function finishUnknownWait(entry: BridgeReadEntry, code: string): void {
    if (!entry.stopWaiting) return;
    const operation = entry.operation;
    operation.execution = "unknown";
    operation.errorCode = code;
    entry.detailExpiresAt = Date.now() + OPERATION_DETAIL_TTL_MS;
    entry.stopWaiting({
      success: false,
      errorCode: code,
      error: "Read completion not established; query the original operation.",
      windowId: operation.target.transportTargetId,
      operation: { ...operation },
    });
  }

  function detachRead(entry: BridgeReadEntry, reason: string): void {
    clearReadCorrelation(entry);
    entry.operation.recovery = ["status"];
    finishUnknownWait(entry, reason);
  }

  async function executeOnEda(
    input: Record<string, unknown>,
    receivedAt: number,
    waitSignal: AbortSignal,
  ): Promise<BridgeExecuteResponse> {
    const code = input.code;
    if (typeof code !== "string" || !isFixedEditorRead(code)) {
      return readRefusal("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION);
    }
    const id = input.operationId === undefined ? randomUUID() : input.operationId;
    if (typeof id !== "string" || !OPERATION_ID_RE.test(id))
      return readRefusal("OPERATION_ID_INVALID", "Invalid operationId");
    if (input.serverInstanceId !== undefined && input.serverInstanceId !== serverInstanceId) {
      return readRefusal("TARGET_CHANGED", "Bridge server instance changed before dispatch");
    }
    if (input.windowId !== undefined && !isBridgeReference(input.windowId, 256)) {
      return readRefusal("TARGET_INVALID", "Invalid windowId");
    }
    const connected = [...edaClients].filter(([, socket]) => socket.readyState === 1);
    const candidates = connected.filter(
      ([id]) => input.windowId === undefined || id === input.windowId,
    );
    if (!candidates.length) return readRefusal("NOT_CONNECTED", "No matching connected EDA window");
    if (candidates.length !== 1) {
      return {
        ...readRefusal("TARGET_AMBIGUOUS", "Select one explicit window"),
        candidates: candidates.map(([id]) => id),
      };
    }
    const [windowId, socket] = candidates[0];
    const sessionEpoch = windowEpochs.get(windowId)!;
    if (input.sessionEpoch !== undefined && input.sessionEpoch !== sessionEpoch) {
      return readRefusal("TARGET_CHANGED", "Window session changed before dispatch");
    }
    const supplied = input.remainingMs ?? requestTimeoutMs;
    if (
      typeof supplied !== "number" ||
      !Number.isInteger(supplied) ||
      supplied <= 0 ||
      supplied > MAX_OPERATION_BUDGET_MS
    ) {
      return readRefusal("DEADLINE_INVALID", "Invalid remaining dispatch budget");
    }
    const remaining = Math.floor(supplied - (performance.now() - receivedAt));
    if (remaining <= 0 || waitSignal.aborted || closed)
      return readRefusal("NOT_STARTED", "Budget expired or caller left before dispatch");

    const documentUuid = input.documentUuid;
    const documentType = input.documentType;
    if (
      (documentUuid !== undefined || documentType !== undefined) &&
      (!isBridgeReference(documentUuid, 128) ||
        typeof documentType !== "number" ||
        !Number.isInteger(documentType))
    ) {
      return readRefusal("TARGET_INVALID", "Document-bound reads require UUID and type");
    }
    const target: TransportTargetRef = {
      channel: "bridge",
      serverInstanceId,
      sessionEpoch,
      transportTargetId: windowId,
      documentUuid: documentUuid as string | undefined,
      documentType: documentType as number | undefined,
    };
    const normalizedArgsHash = argsHash(code);
    compact(Date.now());
    const prior = records.get(id);
    if (prior) {
      const binding = "operation" in prior ? prior.operation : prior;
      if (
        !binding.target ||
        !sameTransportTarget(binding.target, target) ||
        binding.target.documentUuid !== target.documentUuid ||
        binding.target.documentType !== target.documentType ||
        binding.normalizedArgsHash !== normalizedArgsHash
      ) {
        return readRefusal(
          "OPERATION_BINDING_CONFLICT",
          "Operation ID is bound to a different request",
        );
      }
      return readRefusal(
        "operation" in prior ? "OPERATION_ALREADY_RECORDED" : "OPERATION_EXPIRED",
        "Query the original operation; no redispatch",
      );
    }
    if (pendingRequests.size >= BRIDGE_MAX_PENDING_REQUESTS) {
      return readRefusal("BRIDGE_PENDING_LIMIT", "Active read wait capacity reached; no dispatch");
    }
    if (records.size >= MAX_READ_RECORDS) {
      return readRefusal("BRIDGE_PENDING_LIMIT", "Read binding capacity reached; no dispatch");
    }
    const operation: BridgeReadEntry["operation"] = {
      operationId: id,
      operationKind: "fixed_editor_read",
      normalizedArgsHash,
      target,
      deadlineAt: Date.now() + remaining,
      execution: "running",
      retrySafe: false,
      recovery: ["status", "wait"],
    };
    const documentGuard = documentUuid !== undefined ? randomUUID() : undefined;
    const entry: BridgeReadEntry = { operation, socket, documentGuard };
    const dispatchCode = documentGuard
      ? String.raw`
const guard = ${JSON.stringify(documentGuard)};
const identify = async () => {
  try {
    const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (d === null) return "changed";
    if (typeof d !== "object" || !d || Array.isArray(d) ||
        !Object.hasOwn(d, "uuid") || !Object.hasOwn(d, "documentType")) return "unavailable";
    const { uuid, documentType } = d;
    // Use the same identity bounds as document-bound read dispatch.
    if (typeof uuid !== "string" || uuid.length > 128 || uuid.trim() === "" ||
        /[\x00-\x1f\x7f\u2028\u2029]/u.test(uuid) || !Number.isInteger(documentType)) {
      return "unavailable";
    }
    return uuid === ${JSON.stringify(documentUuid)} && documentType === ${JSON.stringify(documentType)}
      ? "match" : "changed";
  } catch {
    return "unavailable";
  }
};
const before = await identify();
if (before !== "match") return { guard, [before]: true };
const result = await (async () => { ${code} })();
const after = await identify();
return after === "match" ? { guard, result } : { guard, [after]: true };`
      : code;
    return await new Promise<BridgeExecuteResponse>((resolve) => {
      const timeout = setTimeout(
        () => finishUnknownWait(entry, "WAIT_DEADLINE_EXCEEDED"),
        remaining,
      );
      const abandon = (): void => finishUnknownWait(entry, "WAIT_CANCELLED");
      entry.stopWaiting = (reply) => {
        clearTimeout(timeout);
        waitSignal.removeEventListener("abort", abandon);
        entry.stopWaiting = undefined;
        pendingRequests.delete(id);
        resolve(reply);
      };
      waitSignal.addEventListener("abort", abandon, { once: true });
      records.set(id, entry);
      pendingRequests.add(id);
      try {
        socket.send(
          JSON.stringify({
            type: "execute",
            id,
            code: dispatchCode,
            windowId,
            timestamp: Date.now(),
          }),
          (error) => {
            if (error && entry.socket) finishUnknownWait(entry, "SEND_UNCERTAIN");
          },
        );
      } catch {
        finishUnknownWait(entry, "SEND_UNCERTAIN");
      }
    });
  }

  function handleEdaMessage(
    message: Record<string, unknown>,
    windowId: string,
    socket: WebSocket,
  ): void {
    if (closed || edaClients.get(windowId) !== socket) return;
    if (message.type === "ping") {
      logger(`[WS] Ping received from ${windowId}, sending pong`);
      const client = edaClients.get(windowId);
      if (client && client.readyState === 1) {
        try {
          client.send(JSON.stringify({ type: "pong", id: message.id, timestamp: Date.now() }));
        } catch (error) {
          logger(`[WS] Failed to send pong to ${windowId}: ${errorMessage(error)}`);
        }
      } else {
        logger(`[WS] Cannot send pong: window ${windowId} not found or disconnected`);
      }
      return;
    }

    if (message.type === "pong") {
      logger(`[EDA] Pong received from window ${windowId} - connection healthy`);
      return;
    }

    if (message.type === "result" || message.type === "error") {
      const id = typeof message.id === "string" ? message.id : "";
      const entry = records.get(id);
      if (
        !entry ||
        !("operation" in entry) ||
        entry.socket !== socket ||
        entry.operation.target.transportTargetId !== windowId ||
        entry.operation.target.sessionEpoch !== windowEpochs.get(windowId)
      )
        return;
      const now = Date.now();
      if (compactExpiredRead(id, entry, now)) return;
      if (message.type === "error") {
        if (typeof message.error !== "string" || Object.hasOwn(message, "result")) return;
      } else if (
        !Object.hasOwn(message, "result") ||
        Object.hasOwn(message, "error") ||
        Object.hasOwn(message, "errorCode")
      ) {
        return;
      }
      let result = message.result;
      let changed = false;
      const guard = entry.documentGuard;
      if (guard && message.type === "result") {
        if (result === null || typeof result !== "object" || Array.isArray(result)) return;
        const wrapped = result as Record<string, unknown>;
        // Require the correlation key and exactly one of the three emitted branches.
        if (
          !Object.hasOwn(wrapped, "guard") ||
          wrapped.guard !== guard ||
          Object.keys(wrapped).length !== 2
        )
          return;
        if (Object.hasOwn(wrapped, "unavailable") && wrapped.unavailable === true) {
          // An unavailable identity is not a settled receipt. If the local wait
          // already ended, detachRead preserves that wait's recorded error.
          detachRead(entry, "DOCUMENT_IDENTITY_UNVERIFIED");
          return;
        }
        if (Object.hasOwn(wrapped, "changed") && wrapped.changed === true) {
          changed = true;
        } else if (Object.hasOwn(wrapped, "result")) {
          result = wrapped.result;
        } else {
          return;
        }
      }
      const success = message.type === "result" && !changed;
      const receipt = success
        ? { result }
        : { error: changed ? "Document changed during read" : (message.error as string) };
      const bytes = Buffer.byteLength(JSON.stringify(receipt), "utf8");
      // Payload storage is best-effort; an associated receipt still settles the record.
      if (archiveBytes + bytes <= MAX_ARCHIVE_BYTES) {
        entry.receipt = receipt;
        entry.receiptBytes = bytes;
        archiveBytes += bytes;
      }
      clearReadCorrelation(entry);
      entry.detailExpiresAt = now + OPERATION_DETAIL_TTL_MS;
      Object.assign(entry.operation, {
        execution: success ? "completed" : "failed",
        settledAt: now,
        receiptTrust: "legacy_socket",
        recovery: undefined,
        errorCode: success ? undefined : changed ? "TARGET_CHANGED" : "EDITOR_READ_FAILED",
      });
      entry.stopWaiting?.({ success, windowId, ...receipt, operation: { ...entry.operation } });
      return;
    }

    logger(`[EDA] Unknown message type: ${String(message.type)} from window: ${windowId}`);
  }

  function registerEdaWindow(windowId: string, client: WebSocket): void {
    const previous = edaClients.get(windowId);
    if (previous && previous !== client) {
      logger(`[WS] EDA window ${windowId} replaced by a new connection`);
      dropEdaWindow(windowId, previous, "TARGET_CHANGED");
    }
    if (previous !== client) windowEpochs.set(windowId, randomUUID());
    edaClients.set(windowId, client);
    if (edaClients.size === 1 || !activeEdaWindowId) activeEdaWindowId = windowId;
    logger(`[WS] EDA window registered: ${windowId}, total: ${edaClients.size}`);
  }

  function dropEdaWindow(
    windowId: string,
    client: WebSocket,
    reason = "WINDOW_DISCONNECTED",
  ): void {
    if (edaClients.get(windowId) !== client) return;
    edaClients.delete(windowId);
    windowEpochs.delete(windowId);
    if (activeEdaWindowId === windowId) {
      activeEdaWindowId = edaClients.keys().next().value ?? null;
    }
    compact(Date.now());
    for (const entry of records.values()) {
      if ("operation" in entry && entry.socket === client) detachRead(entry, reason);
    }
  }

  const httpServer = createServer((req, res) => {
    void handleHttp(req, res).catch((error: unknown) => {
      if (!res.headersSent) replyJson(res, 500, { error: errorMessage(error) });
      else res.end();
    });
  });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!requestHostMatches(req, actualPort)) {
      replyJson(res, 421, { error: "Misdirected Request" });
      return;
    }

    if (req.method === "OPTIONS") {
      forbidden(res);
      return;
    }

    if (req.method === "GET" && req.url === BRIDGE_HEALTH_PATH) {
      const health: BridgeHealthResponse = {
        service: BRIDGE_SERVICE_ID,
        status: "ok",
        edaConnected: edaClients.size > 0,
        edaWindowCount: edaClients.size,
        activeWindowId: activeEdaWindowId,
        pendingRequests: pendingRequests.size,
        serverInstanceId,
        documentWriteCapability: "restricted",
        timestamp: Date.now(),
      };
      replyJson(res, 200, health);
      return;
    }

    const origin = req.headers.origin;
    if (!agentOriginAllowed(origin, allowlist)) {
      logger(`[HTTP] Rejected agent Origin: ${origin ?? "(none)"}`);
      forbidden(res);
      return;
    }
    const tokenHeader = req.headers[BRIDGE_TOKEN_HEADER.toLowerCase()];
    const providedToken = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    if (!authDisabled() && !tokenMatches(providedToken, token)) {
      unauthorized(res);
      return;
    }

    if (req.method === "GET" && req.url === BRIDGE_WINDOWS_PATH) {
      const windows: BridgeWindowsResponse = {
        windows: [...edaClients.entries()].map(([windowId, client]) => ({
          windowId,
          connected: client.readyState === 1,
          active: windowId === activeEdaWindowId,
          sessionEpoch: windowEpochs.get(windowId),
        })),
        activeWindowId: activeEdaWindowId,
        count: edaClients.size,
        serverInstanceId,
      };
      replyJson(res, 200, windows);
      return;
    }

    if (req.method === "POST" && req.url === BRIDGE_SELECT_WINDOW_PATH) {
      let payload: unknown;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          replyJson(res, 413, { error: error.message });
          return;
        }
        replyJson(res, 400, { error: "Invalid request body" });
        return;
      }
      const windowId =
        typeof payload === "object" && payload !== null
          ? (payload as { windowId?: unknown }).windowId
          : undefined;
      if (typeof windowId !== "string" || !edaClients.has(windowId)) {
        replyJson(res, 404, { error: `EDA window "${String(windowId)}" not found` });
        return;
      }
      activeEdaWindowId = windowId;
      replyJson(res, 200, { success: true, activeWindowId: windowId });
      return;
    }

    if (req.method === "GET" && req.url?.startsWith(`${BRIDGE_STATUS_PATH}/`)) {
      // Do not publish receipts in compatibility auth-off mode without the actual token.
      if (!tokenMatches(providedToken, token)) return unauthorized(res);
      const url = new URL(req.url, "http://localhost");
      const id = url.pathname.slice(BRIDGE_STATUS_PATH.length + 1);
      if (closed || url.searchParams.get("serverInstanceId") !== serverInstanceId) {
        return replyJson(res, 409, { errorCode: "OPERATION_STATUS_UNAVAILABLE" });
      }
      compact(Date.now());
      const entry = records.get(id);
      if (!entry || !("operation" in entry))
        return replyJson(res, 404, {
          errorCode: entry ? "OPERATION_EXPIRED" : "OPERATION_NOT_FOUND",
        });
      return replyJson(res, 200, {
        operation: entry.operation,
        receipt: entry.receipt,
        receiptAvailability:
          entry.receipt !== undefined
            ? "stored"
            : entry.operation.settledAt === undefined
              ? "not_settled"
              : "not_stored",
      });
    }

    if (req.method === "POST" && req.url === BRIDGE_EXECUTE_PATH) {
      const receivedAt = performance.now();
      let payload: unknown;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          replyJson(res, 413, { error: error.message });
          return;
        }
        replyJson(res, 400, { error: "Invalid request body" });
        return;
      }
      const record =
        typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
      const code = record.code;
      if (typeof code !== "string" || code === "") {
        replyJson(res, 400, { error: 'Missing "code" field (string)' });
        return;
      }
      if (Buffer.byteLength(code, "utf8") > BRIDGE_MAX_CODE_BYTES) {
        replyJson(res, 413, { error: "BRIDGE_CODE_TOO_LARGE: code exceeds 1 MiB limit" });
        return;
      }
      const waiting = new AbortController();
      const stop = (): void => waiting.abort();
      res.once("close", stop);
      try {
        if (res.destroyed || req.aborted) waiting.abort();
        const body = await executeOnEda(record, receivedAt, waiting.signal);
        if (!res.destroyed)
          replyJson(res, body.success ? 200 : body.errorCode === "NOT_CONNECTED" ? 503 : 409, body);
      } finally {
        res.off("close", stop);
      }
      return;
    }

    replyJson(res, 404, { error: "Not found" });
  }

  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: BRIDGE_MAX_WS_PAYLOAD_BYTES,
    verifyClient: ({ req }, done) => {
      if (!requestHostMatches(req, actualPort)) {
        done(false, 421, "Misdirected Request");
        return;
      }
      const requestUrl = new URL(req.url ?? "/", "http://localhost");
      const isEda = requestUrl.pathname === BRIDGE_EDA_PATH;
      const origin = req.headers.origin;
      if (!(isEda ? edaOriginAllowed(origin, allowlist) : agentOriginAllowed(origin, allowlist))) {
        logger(`[WS] Rejected ${isEda ? "EDA" : "agent"} Origin: ${origin ?? "(none)"}`);
        done(false, 403, "Forbidden Origin");
        return;
      }
      const header = req.headers[BRIDGE_TOKEN_HEADER.toLowerCase()];
      const headerToken = Array.isArray(header) ? header[0] : header;
      const queryToken = requestUrl.searchParams.get("token") ?? undefined;
      if (
        !isEda &&
        !authDisabled() &&
        !tokenMatches(headerToken, token) &&
        !tokenMatches(queryToken, token)
      ) {
        done(false, 401, "BRIDGE_UNAUTHORIZED");
        return;
      }
      done(true);
    },
  });

  wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const requestUrl = new URL(req.url ?? "/", "http://localhost");
    const clientType: BridgeClientType = requestUrl.pathname === BRIDGE_EDA_PATH ? "eda" : "agent";
    logger(`[WS] New ${clientType} connection from ${req.socket.remoteAddress ?? "?"}`);

    ws.send(
      JSON.stringify({
        type: "handshake",
        service: BRIDGE_SERVICE_ID,
        clientType,
        timestamp: Date.now(),
      }),
    );

    if (clientType === "eda") {
      let registeredWindowId: string | null = null;

      ws.on("message", (raw) => {
        try {
          const message = asBridgeMessage(JSON.parse(rawDataText(raw)));
          if (!message) return;
          if (message.type === "register" && isBridgeReference(message.windowId, 256)) {
            if (registeredWindowId && registeredWindowId !== message.windowId) return;
            if (registeredWindowId && edaClients.get(registeredWindowId) !== ws) return;
            registeredWindowId = message.windowId;
            registerEdaWindow(message.windowId, ws);
            return;
          }
          if (registeredWindowId) handleEdaMessage(message, registeredWindowId, ws);
        } catch (error) {
          logger(`[WS] Failed to parse EDA message: ${errorMessage(error)}`);
        }
      });

      ws.on("close", (code, reason) => {
        logger(
          `[WS] EDA window disconnected: ${registeredWindowId ?? "?"} (${code} ${reason.toString()})`,
        );
        if (registeredWindowId) dropEdaWindow(registeredWindowId, ws);
      });

      ws.on("error", (error: Error) => {
        logger(`[WS] EDA client error: ${error.message}`);
      });
      return;
    }

    ws.on("message", (raw) => {
      try {
        const message = asBridgeMessage(JSON.parse(rawDataText(raw)));
        if (!message) return;
        if (message.type === "execute") {
          ws.send(
            JSON.stringify({
              type: "error",
              id: message.id,
              error:
                "AGENT_WS_EXECUTION_RESTRICTED: use the authenticated HTTP fixed-read interface",
              timestamp: Date.now(),
            }),
          );
        } else if (message.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", id: message.id, timestamp: Date.now() }));
        }
      } catch (error) {
        logger(`[WS] Failed to process agent message: ${errorMessage(error)}`);
      }
    });

    ws.on("close", () => {
      logger("[WS] Agent client disconnected");
    });
  });

  const candidates: number[] = [];
  if (options.port === undefined) {
    const available = await findAvailablePort(portFirst, portLast, host);
    for (let port = available; port <= portLast; port += 1) candidates.push(port);
  } else {
    candidates.push(options.port);
  }

  let lastError: Error | null = null;
  for (const candidate of candidates) {
    try {
      actualPort = await listenOnce(httpServer, candidate, host);
      break;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") {
        await new Promise<void>((resolve) => {
          wss.close(() => resolve());
        });
        throw lastError;
      }
    }
  }

  if (actualPort === 0) {
    throw lastError ?? new Error(`端口区间 ${portFirst}-${portLast} 全被占用`);
  }

  token = process.env[BRIDGE_TOKEN_ENV]?.trim() || randomBytes(32).toString("hex");
  const runtimeDir =
    process.env[BRIDGE_RUNTIME_ENV] ??
    path.join(
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "share"),
      "lceda-bridge",
    );
  tokenFilePath = path.join(
    runtimeDir,
    `${BRIDGE_TOKEN_FILE_PREFIX}${actualPort}${BRIDGE_TOKEN_FILE_SUFFIX}`,
  );
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(tokenFilePath, `${token}\n`, { encoding: "utf8", mode: 0o600 });

  logger(
    [
      "",
      "╔══════════════════════════════════════════════════════════════╗",
      "║         EasyEDA WebSocket Bridge Server（内置）              ║",
      "╠══════════════════════════════════════════════════════════════╣",
      `  端口        : ${actualPort}`,
      `  监听地址    : ${host} (localhost only)`,
      `  端口区间    : ${portFirst}-${portLast}`,
      `  Service ID  : ${BRIDGE_SERVICE_ID}`,
      `  HTTP API    : http://localhost:${actualPort}`,
      `  WS (EDA)    : ws://localhost:${actualPort}${BRIDGE_EDA_PATH}`,
      `  WS (Agent)  : ws://localhost:${actualPort}/agent`,
      "  Endpoints   : GET /health · GET /eda-windows",
      "                POST /eda-windows/select · POST /execute",
      "╚══════════════════════════════════════════════════════════════╝",
      "",
    ].join("\n"),
  );

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    for (const entry of records.values()) {
      if ("operation" in entry && entry.socket) detachRead(entry, "SERVER_CLOSED");
    }
    pendingRequests.clear();
    records.clear();
    archiveBytes = 0;
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    const done = new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    httpServer.closeAllConnections();
    await done;
    if (tokenFilePath) {
      try {
        await unlink(tokenFilePath);
      } catch {
        // token 文件可能已由外部清理
      }
    }
  }

  return { port: actualPort, host, reused: false, close };
}
