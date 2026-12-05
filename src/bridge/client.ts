import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BRIDGE_LISTEN_HOST,
  BRIDGE_STATUS_PATH,
  OPERATION_ID_RE,
  WRITE_RESTRICTION,
  argsHash,
  bridgeAdvertisesPinnedReads,
  isBridgeReference,
  isFixedEditorRead,
  makeDeadline,
  sameTransportTarget,
  type BridgeExecuteResponse,
  type OperationRecord,
  type TransportTargetRef,
  BRIDGE_PORT_END,
  BRIDGE_PORT_START,
  BRIDGE_RUNTIME_ENV,
  BRIDGE_SERVICE_ID,
  BRIDGE_TOKEN_ENV,
  BRIDGE_TOKEN_FILE_PREFIX,
  BRIDGE_TOKEN_FILE_SUFFIX,
  BRIDGE_TOKEN_HEADER,
  type BridgeHealthResponse,
  type BridgeSelectWindowResponse,
  type BridgeWindowsResponse,
} from "./protocol.ts";

/**
 * bridge 的 HTTP 客户端（对应 leonskill-easyeda-connect 的 scripts/bridge_client.py）。
 *
 * 只连回环地址；服务身份必须是 easyeda-bridge；不做端口转发。
 * Python 版用退出码表示失败类别，这里换成错误码，CLI 再映射回退出码：
 *   NO_BRIDGE=2 / NOT_CONNECTED=3 / PROTOCOL=4 / TIMEOUT=5
 */

export type BridgeErrorCode =
  | "NO_BRIDGE"
  | "NOT_CONNECTED"
  | "PROTOCOL"
  | "TIMEOUT"
  | "BRIDGE_UNAUTHORIZED"
  | "BRIDGE_PENDING_LIMIT"
  | "BRIDGE_DISCOVERY_INCOMPLETE"
  | "TRANSPORT_WRITE_RESTRICTED"
  | "TARGET_AMBIGUOUS"
  | "TARGET_CHANGED"
  | "TARGET_IDENTITY_INSUFFICIENT"
  | "OPERATION_STATUS_UNAVAILABLE"
  | "OPERATION_NOT_FOUND"
  | "OPERATION_EXPIRED"
  | "OPERATION_ALREADY_RECORDED"
  | "OPERATION_BINDING_CONFLICT"
  | "OPERATION_UNKNOWN";

const EXIT_CODES: Record<BridgeErrorCode, number> = {
  NO_BRIDGE: 2,
  NOT_CONNECTED: 3,
  PROTOCOL: 4,
  TIMEOUT: 5,
  BRIDGE_UNAUTHORIZED: 6,
  BRIDGE_PENDING_LIMIT: 4,
  BRIDGE_DISCOVERY_INCOMPLETE: 4,
  TRANSPORT_WRITE_RESTRICTED: 4,
  TARGET_AMBIGUOUS: 4,
  TARGET_CHANGED: 4,
  TARGET_IDENTITY_INSUFFICIENT: 4,
  OPERATION_STATUS_UNAVAILABLE: 4,
  OPERATION_NOT_FOUND: 4,
  OPERATION_EXPIRED: 4,
  OPERATION_ALREADY_RECORDED: 4,
  OPERATION_BINDING_CONFLICT: 4,
  OPERATION_UNKNOWN: 5,
};

export class BridgeClientError extends Error {
  readonly code: BridgeErrorCode;
  /** 与 bridge_client.py 对齐的退出码（0 成功 / 2 没服务 / 3 未连接 / 4 协议 / 5 超时）。 */
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(code: BridgeErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "BridgeClientError";
    this.code = code;
    this.exitCode = EXIT_CODES[code];
    this.details = details;
  }
}

/** 发现失败时给调用方的可执行建议。 */
export function bridgeErrorHint(code: BridgeErrorCode): string {
  switch (code) {
    case "NO_BRIDGE":
      return "没有发现运行中的 bridge：先跑 lceda-bridge start（或 lceda-bridge doctor 看原因）。";
    case "NOT_CONNECTED":
      return "bridge 在跑，但没有 EDA 窗口连接：到 EasyEDA Pro 里点扩展的「重新连接」。";
    case "TIMEOUT":
      return "读取等待超时；如已派发，请查询原操作，不要重发。";
    case "PROTOCOL":
      return "协议/HTTP 错误：检查 bridge 版本与本工具是否一致，必要时 lceda-bridge restart。";
    case "BRIDGE_UNAUTHORIZED":
      return "bridge 拒绝了请求：读取 token 文件或设置 LCEDA_BRIDGE_TOKEN。";
    case "TRANSPORT_WRITE_RESTRICTED":
      return "使用专用文档或板面观察工具；当前不能执行任意代码或编辑器写入。";
    case "BRIDGE_PENDING_LIMIT":
      return "Bridge 已拒绝本次派发；检查活跃读取和实例容量，不要用状态查询代替容量诊断。";
    case "BRIDGE_DISCOVERY_INCOMPLETE":
      return "候选端口未能完整核验；先检查原端点的健康状态或授权，不能把未知当成没有 Bridge。";
    default:
      return "操作未获确认：检查结构化目标或原操作状态；不要重新派发未知操作。";
  }
}

export interface BridgeClientOptions {
  host?: string;
  /** 单次 HTTP 请求超时。 */
  timeoutMs?: number;
  /** 与超时信号合并的外部取消信号。 */
  signal?: AbortSignal;
  /** 显式 token；缺省自动读环境变量或运行态文件。 */
  token?: string;
}

export interface BridgeDiscoveryOptions extends BridgeClientOptions {
  portFirst?: number;
  portLast?: number;
}

export interface BridgeEndpoint {
  port: number;
  host: string;
  health: BridgeHealthResponse;
}

export interface BridgeExecuteOptions extends BridgeClientOptions {
  windowId?: string;
  operationId?: string;
  /** A pinned read target from the same endpoint. */
  target?: TransportTargetRef;
  /** When discovery already identified an instance, do not select a window in its replacement. */
  expectedServerInstanceId?: string;
}

const PROBE_TIMEOUT_MS = 800;
const DEFAULT_EXECUTE_TIMEOUT_MS = 35_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

function bridgeToken(port: number, explicit?: string): string | undefined {
  if (explicit) return explicit;
  const fromEnv = process.env[BRIDGE_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  const runtimeDir =
    process.env[BRIDGE_RUNTIME_ENV] ??
    path.join(
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), ".local", "share"),
      "lceda-bridge",
    );
  const tokenPath = path.join(
    runtimeDir,
    `${BRIDGE_TOKEN_FILE_PREFIX}${port}${BRIDGE_TOKEN_FILE_SUFFIX}`,
  );
  try {
    const value = readFileSync(tokenPath, "utf8").trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

function endpointUrl(host: string, port: number, pathName: string): string {
  const normalized = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${normalized}:${port}${pathName}`;
}

interface HttpResult {
  status: number;
  data: unknown;
}

function errorCause(error: unknown): { code?: string; name?: string; message: string } {
  const err = error as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    cause?: unknown;
  } | null;
  const cause = err?.cause as { code?: unknown; message?: unknown } | undefined;
  return {
    code:
      typeof cause?.code === "string"
        ? cause.code
        : typeof err?.code === "string"
          ? err.code
          : undefined,
    name: typeof err?.name === "string" ? err.name : undefined,
    message:
      (typeof cause?.message === "string" && cause.message) ||
      (typeof err?.message === "string" ? err.message : String(error)),
  };
}

/** A multi-address connection is absent only if all attempted addresses refused. */
function connectionRefused(error: unknown, code?: string): boolean {
  if (code !== "ECONNREFUSED") return false;
  const failure = error as { cause?: unknown; errors?: unknown } | null;
  const cause = failure?.cause as { errors?: unknown } | null;
  const attempts = cause?.errors ?? failure?.errors;
  return (
    attempts === undefined ||
    (Array.isArray(attempts) &&
      attempts.length > 0 &&
      attempts.every(
        (item: unknown) => (item as { code?: unknown } | null)?.code === "ECONNREFUSED",
      ))
  );
}

async function request(
  port: number,
  method: "GET" | "POST",
  pathName: string,
  options: BridgeClientOptions & { payload?: unknown; timeoutMs?: number },
): Promise<HttpResult> {
  const host = options.host ?? BRIDGE_LISTEN_HOST;
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const headers = new Headers({ accept: "application/json" });
  const token = bridgeToken(port, options.token);
  if (token) headers.set(BRIDGE_TOKEN_HEADER, token);
  const init: RequestInit = {
    method,
    signal,
    headers,
    redirect: "error",
  };
  if (options.payload !== undefined) {
    headers.set("content-type", "application/json");
    init.body = JSON.stringify(options.payload);
  }

  let response: Response | undefined;
  let text: string;
  try {
    response = await fetch(endpointUrl(host, port, pathName), init);
    if (response.status === 401) {
      throw new BridgeClientError(
        "BRIDGE_UNAUTHORIZED",
        "bridge token 无效或缺失（请设置 LCEDA_BRIDGE_TOKEN，或读取运行态 token 文件）",
      );
    }
    text = await response.text();
  } catch (error) {
    if (error instanceof BridgeClientError) throw error;
    const cause = errorCause(error);
    if (cause.name === "TimeoutError" || cause.name === "AbortError") {
      throw new BridgeClientError("TIMEOUT", `请求 ${pathName} 超时（${timeoutMs}ms）`);
    }
    if (response === undefined && connectionRefused(error, cause.code)) {
      throw new BridgeClientError(
        "NO_BRIDGE",
        `端口 ${port} 没有可用的 bridge（${cause.message}）`,
      );
    }
    throw new BridgeClientError(
      "PROTOCOL",
      `无法确认 ${host}:${port}${pathName} 的连接状态：${cause.message}`,
    );
  }

  let data: unknown = null;
  if (text.trim() !== "") {
    try {
      data = JSON.parse(text);
    } catch {
      throw new BridgeClientError(
        "PROTOCOL",
        `响应不是 JSON（HTTP ${response.status}，${Buffer.byteLength(text, "utf8")} 字节）`,
      );
    }
  }
  return { status: response.status, data };
}

function asRecord(data: unknown): Record<string, unknown> | null {
  return typeof data === "object" && data !== null && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
}

/** 按端口区间逐端口探测，返回第一个 `service === easyeda-bridge` 的实例。 */
export async function discover(
  options: BridgeDiscoveryOptions = {},
): Promise<BridgeEndpoint | null> {
  const portFirst = options.portFirst ?? BRIDGE_PORT_START;
  const portLast = options.portLast ?? BRIDGE_PORT_END;
  for (let port = portFirst; port <= portLast; port += 1) {
    if (options.signal?.aborted) break;
    try {
      const state = await health(port, {
        ...options,
        timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      });
      return { port, host: options.host ?? BRIDGE_LISTEN_HOST, health: state };
    } catch {
      // 该端口没有同款服务，继续下一个
    }
  }
  return null;
}

function hasValidWindowAvailability(state: BridgeHealthResponse): boolean {
  return (
    typeof state.edaConnected === "boolean" &&
    (state.edaWindowCount === undefined ||
      (Number.isInteger(state.edaWindowCount) &&
        state.edaWindowCount >= 0 &&
        state.edaConnected === state.edaWindowCount > 0))
  );
}

/** Cover the whole configured range. Unresolved probes cannot prove absence or uniqueness. */
export async function discoverCandidates(
  options: BridgeDiscoveryOptions = {},
): Promise<BridgeEndpoint[]> {
  const portFirst = options.portFirst ?? BRIDGE_PORT_START;
  const portLast = options.portLast ?? BRIDGE_PORT_END;
  if (
    !Number.isInteger(portFirst) ||
    !Number.isInteger(portLast) ||
    portFirst < 1 ||
    portLast > 65_535 ||
    portLast < portFirst ||
    portLast - portFirst >= 32
  ) {
    throw new BridgeClientError("PROTOCOL", "Invalid bridge discovery range (1–32 ports required)");
  }
  const host = options.host ?? BRIDGE_LISTEN_HOST;
  options.signal?.throwIfAborted();
  type Probe = { endpoint: BridgeEndpoint } | { port: number; code: BridgeErrorCode };
  const results = await Promise.all(
    Array.from({ length: portLast - portFirst + 1 }, async (_, index): Promise<Probe> => {
      const port = portFirst + index;
      try {
        const state = await health(port, {
          ...options,
          timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
        });
        if (!hasValidWindowAvailability(state)) return { port, code: "PROTOCOL" };
        return { endpoint: { host, port, health: state } };
      } catch (error) {
        return { port, code: error instanceof BridgeClientError ? error.code : "PROTOCOL" };
      }
    }),
  );
  options.signal?.throwIfAborted();
  const endpoints: BridgeEndpoint[] = [];
  const unresolved: { port: number; reasonCode: BridgeErrorCode }[] = [];
  for (const result of results) {
    if ("endpoint" in result) endpoints.push(result.endpoint);
    else if (result.code !== "NO_BRIDGE")
      unresolved.push({ port: result.port, reasonCode: result.code });
  }
  if (unresolved.length) {
    throw new BridgeClientError(
      "BRIDGE_DISCOVERY_INCOMPLETE",
      "无法完整核验 Bridge 候选端口；不能据此派发读取或切换通道。",
      { unresolved },
    );
  }
  return endpoints;
}

/** Strict selection for fixed-read callers; the status-only `discover` is best-effort. */
export async function discoverReadEndpoint(
  options: BridgeDiscoveryOptions = {},
): Promise<BridgeEndpoint | null> {
  const endpoints = await discoverCandidates(options);
  if (endpoints.length > 1) {
    throw new BridgeClientError("TARGET_AMBIGUOUS", "发现多个 Bridge 实例，请指定唯一端口。", {
      ports: endpoints.map(({ port }) => port),
    });
  }
  return endpoints[0] ?? null;
}

/** 读 `/health` 并校验服务身份。 */
export async function health(
  port: number,
  options: BridgeClientOptions = {},
): Promise<BridgeHealthResponse> {
  const { status, data } = await request(port, "GET", "/health", options);
  if (status !== 200) {
    throw new BridgeClientError("PROTOCOL", `GET /health 返回 HTTP ${status}`);
  }
  const record = asRecord(data);
  if (record === null || record.service !== BRIDGE_SERVICE_ID) {
    throw new BridgeClientError(
      "PROTOCOL",
      `端口 ${port} 的响应不能证明服务身份是 ${BRIDGE_SERVICE_ID}`,
    );
  }
  return record as unknown as BridgeHealthResponse;
}

/** 列出已连接的 EDA 窗口。 */
export async function windows(
  port: number,
  options: BridgeClientOptions = {},
): Promise<BridgeWindowsResponse> {
  const { status, data } = await request(port, "GET", "/eda-windows", options);
  const record = asRecord(data);
  const malformed = () =>
    new BridgeClientError("PROTOCOL", `GET /eda-windows 返回结构异常（HTTP ${status}）`);
  if (
    status !== 200 ||
    !record ||
    !Array.isArray(record.windows) ||
    record.count !== record.windows.length
  ) {
    throw malformed();
  }
  const { activeWindowId, serverInstanceId } = record;
  if (
    (activeWindowId !== null && !isBridgeReference(activeWindowId, 256)) ||
    (serverInstanceId !== undefined &&
      (!isBridgeReference(serverInstanceId, 128) || !OPERATION_ID_RE.test(serverInstanceId)))
  )
    throw malformed();
  const seen = new Set<string>();
  const windows: BridgeWindowsResponse["windows"] = [];
  for (const value of record.windows as unknown[]) {
    const row = asRecord(value);
    const { windowId, connected, active, sessionEpoch } = row ?? {};
    if (
      !isBridgeReference(windowId, 256) ||
      seen.has(windowId) ||
      typeof connected !== "boolean" ||
      active !== (windowId === activeWindowId)
    ) {
      throw malformed();
    }
    if (
      sessionEpoch !== undefined &&
      (!isBridgeReference(sessionEpoch, 128) || !OPERATION_ID_RE.test(sessionEpoch))
    ) {
      throw new BridgeClientError("TARGET_IDENTITY_INSUFFICIENT", "Invalid Bridge window epoch");
    }
    seen.add(windowId);
    windows.push({
      windowId,
      connected,
      active,
      ...(sessionEpoch !== undefined && { sessionEpoch }),
    });
  }
  if (activeWindowId !== null && !seen.has(activeWindowId)) throw malformed();
  return {
    windows,
    activeWindowId,
    count: windows.length,
    ...(serverInstanceId !== undefined && { serverInstanceId }),
  };
}

/** 切换当前激活窗口。 */
export async function selectWindow(
  port: number,
  windowId: string,
  options: BridgeClientOptions = {},
): Promise<BridgeSelectWindowResponse> {
  const { status, data } = await request(port, "POST", "/eda-windows/select", {
    ...options,
    payload: { windowId },
  });
  const record = asRecord(data);
  if (record === null) {
    throw new BridgeClientError(
      "PROTOCOL",
      `POST /eda-windows/select 返回结构异常（HTTP ${status}）`,
    );
  }
  if (status === 404) {
    throw new BridgeClientError(
      "NOT_CONNECTED",
      typeof record.error === "string" ? record.error : `窗口 ${windowId} 不存在`,
    );
  }
  if (record.success !== true) {
    throw new BridgeClientError("PROTOCOL", `切换窗口失败：${JSON.stringify(record)}`);
  }
  return record as unknown as BridgeSelectWindowResponse;
}

export function requirePinnedReadInstance(state: BridgeHealthResponse): string {
  if (!bridgeAdvertisesPinnedReads(state) || !state.serverInstanceId) {
    throw new BridgeClientError(
      "TARGET_IDENTITY_INSUFFICIENT",
      "Selected Bridge does not advertise instance-bound reads",
    );
  }
  return state.serverInstanceId;
}

/** Resolve from a full connected candidate set; never use the active window as a tie-breaker. */
export function bridgeReadTargets(
  listed: BridgeWindowsResponse,
  expectedServerInstanceId?: string,
): TransportTargetRef[] {
  const id = listed.serverInstanceId;
  const connected = listed.windows.filter((item) => item.connected === true);
  if (!id || connected.some((item) => !item.sessionEpoch || !item.windowId)) {
    throw new BridgeClientError(
      "TARGET_IDENTITY_INSUFFICIENT",
      "Bridge does not advertise pinned read targets",
    );
  }
  if (expectedServerInstanceId !== undefined && id !== expectedServerInstanceId) {
    throw new BridgeClientError(
      "TARGET_CHANGED",
      "Bridge instance changed before window selection",
    );
  }
  return connected.map((item) => ({
    channel: "bridge",
    serverInstanceId: id,
    sessionEpoch: item.sessionEpoch!,
    transportTargetId: item.windowId,
  }));
}

export async function executeWithReceipt(
  port: number,
  code: string,
  options: BridgeExecuteOptions = {},
): Promise<BridgeExecuteResponse & { operation: OperationRecord }> {
  if (!isFixedEditorRead(code))
    throw new BridgeClientError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION);
  const operationId = options.operationId ?? randomUUID();
  if (!OPERATION_ID_RE.test(operationId))
    throw new BridgeClientError("PROTOCOL", "Invalid operationId");
  const timeout = options.timeoutMs ?? DEFAULT_EXECUTE_TIMEOUT_MS;
  const deadline = makeDeadline(timeout);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  let target = options.target && { ...options.target };
  if (!target) {
    const candidates = bridgeReadTargets(
      await windows(port, { ...options, signal, timeoutMs: timeout }),
      options.expectedServerInstanceId,
    ).filter(
      (item) => options.windowId === undefined || item.transportTargetId === options.windowId,
    );
    if (candidates.length === 0)
      throw new BridgeClientError("NOT_CONNECTED", "No matching bridge window");
    if (candidates.length !== 1)
      throw new BridgeClientError("TARGET_AMBIGUOUS", "Select one explicit window", { candidates });
    [target] = candidates;
  }
  if ("projectUuid" in target || "boardUuid" in target || "expectedRevision" in target) {
    throw new BridgeClientError(
      "TARGET_IDENTITY_INSUFFICIENT",
      "Legacy bridge verifies a transport/document read handle only",
    );
  }
  if (
    target.channel !== "bridge" ||
    (options.expectedServerInstanceId !== undefined &&
      options.expectedServerInstanceId !== target.serverInstanceId) ||
    (options.windowId !== undefined && options.windowId !== target.transportTargetId)
  ) {
    throw new BridgeClientError(
      "TARGET_CHANGED",
      "Bridge target does not match the requested window",
    );
  }
  const remainingMs = deadline.remaining();
  if (remainingMs === 0 || signal.aborted)
    throw new BridgeClientError("TIMEOUT", "Budget expired before execute request");
  const expected: OperationRecord = {
    operationId,
    operationKind: "fixed_editor_read",
    normalizedArgsHash: argsHash(code),
    target,
    deadlineAt: Date.now() + remainingMs,
    execution: "unknown",
    retrySafe: false,
    recovery: ["status", "wait"],
  };
  const unknown = (message: string): BridgeClientError =>
    new BridgeClientError("OPERATION_UNKNOWN", message, expected);
  let result: HttpResult;
  try {
    result = await request(port, "POST", "/execute", {
      ...options,
      signal,
      timeoutMs: remainingMs,
      payload: {
        code,
        operationId,
        remainingMs,
        windowId: target.transportTargetId,
        serverInstanceId: target.serverInstanceId,
        sessionEpoch: target.sessionEpoch,
        documentUuid: target.documentUuid,
        documentType: target.documentType,
      },
    });
  } catch {
    // After handing the request to fetch, even a client-layer failure is not proof of no dispatch.
    throw unknown("Bridge execute response unavailable; query the original operation and instance");
  }
  const { status, data } = result;
  const outer = asRecord(data);
  const receipt = asRecord(outer?.operation);
  const receiptTarget = asRecord(receipt?.target) as TransportTargetRef | null;
  if (
    receipt?.operationId === operationId &&
    receipt.operationKind === expected.operationKind &&
    receipt.normalizedArgsHash === expected.normalizedArgsHash &&
    receiptTarget &&
    sameTransportTarget(receiptTarget, target) &&
    receiptTarget.documentUuid === target.documentUuid &&
    receiptTarget.documentType === target.documentType &&
    receipt.retrySafe === false &&
    typeof receipt.deadlineAt === "number" &&
    (receipt.execution === "unknown" ||
      ((receipt.execution === "completed" || receipt.execution === "failed") &&
        receipt.receiptTrust === "legacy_socket"))
  ) {
    const operation = receipt as unknown as OperationRecord;
    if (operation.execution === "completed") {
      // JSON null is a valid fixed-read result, for example when no document is open.
      // An absent result or contradictory terminal response cannot prove completion.
      if (
        status !== 200 ||
        outer?.success !== true ||
        !Object.hasOwn(outer, "result") ||
        Object.hasOwn(outer, "error") ||
        Object.hasOwn(outer, "errorCode") ||
        Object.hasOwn(receipt, "errorCode")
      ) {
        throw unknown(
          "Missing result or contradictory completion from the original Bridge instance",
        );
      }
      return { success: true, windowId: target.transportTargetId, result: outer.result, operation };
    }
    if (operation.execution === "unknown") {
      // Correlation is not authority to forward peer-authored recovery instructions.
      throw unknown(
        "Bridge read outcome remains unknown; query the original operation and instance",
      );
    }
    const changed = operation.errorCode === "TARGET_CHANGED";
    const failed: OperationRecord = {
      operationId: expected.operationId,
      operationKind: expected.operationKind,
      normalizedArgsHash: expected.normalizedArgsHash,
      target,
      deadlineAt: expected.deadlineAt,
      execution: "failed",
      retrySafe: false,
      receiptTrust: "legacy_socket",
      errorCode: changed
        ? "TARGET_CHANGED"
        : operation.errorCode === "EDITOR_READ_FAILED"
          ? "EDITOR_READ_FAILED"
          : "BRIDGE_READ_FAILED",
    };
    throw new BridgeClientError(
      changed ? "TARGET_CHANGED" : "PROTOCOL",
      "Bridge read did not complete successfully",
      failed,
    );
  }
  // An explicitly configured capacity refusal does not create an operation to query.
  if (
    status === 409 &&
    outer?.success === false &&
    outer.dispatch === "not_started" &&
    outer.errorCode === "BRIDGE_PENDING_LIMIT" &&
    !Object.hasOwn(outer, "operation")
  ) {
    throw new BridgeClientError(
      "BRIDGE_PENDING_LIMIT",
      "Bridge did not dispatch due to read capacity",
      {
        operationId,
        target,
        execution: "not_started",
        retrySafe: false,
      },
    );
  }
  // Recognized preflight refusals are useful diagnostics, but never authorize a cross-target retry.
  if (status === 409 || status === 503) {
    switch (outer?.errorCode) {
      case "NOT_CONNECTED":
      case "TARGET_CHANGED":
      case "TARGET_AMBIGUOUS":
      case "TRANSPORT_WRITE_RESTRICTED":
      case "OPERATION_ALREADY_RECORDED":
      case "OPERATION_EXPIRED":
      case "OPERATION_BINDING_CONFLICT": {
        // Peer-supplied alternatives are not evidence from this bound selection.
        throw new BridgeClientError(outer.errorCode, "Bridge refused the bound execute request", {
          operationId,
          target,
          retrySafe: false,
        });
      }
    }
  }
  throw unknown("No correlated bridge execute receipt; query the original operation and instance");
}

/** Legacy result projection. No fallback or resubmission is performed here. */
export async function execute(
  port: number,
  code: string,
  options: BridgeExecuteOptions = {},
): Promise<unknown> {
  return (await executeWithReceipt(port, code, options)).result;
}

export async function operationStatus(
  port: number,
  ref: { operationId: string; serverInstanceId: string },
  options: BridgeClientOptions = {},
): Promise<{
  operation: OperationRecord;
  receipt?: unknown;
  receiptAvailability: "stored" | "not_settled" | "not_stored";
}> {
  if (!OPERATION_ID_RE.test(ref.operationId) || !ref.serverInstanceId) {
    throw new BridgeClientError(
      "PROTOCOL",
      "Status requires operationId and original serverInstanceId",
    );
  }
  const { status, data } = await request(
    port,
    "GET",
    `${BRIDGE_STATUS_PATH}/${ref.operationId}?${new URLSearchParams({ serverInstanceId: ref.serverInstanceId })}`,
    options,
  );
  const result = asRecord(data);
  if (status !== 200) {
    const code = result?.errorCode;
    throw new BridgeClientError(
      status === 404 && (code === "OPERATION_EXPIRED" || code === "OPERATION_NOT_FOUND")
        ? code
        : "OPERATION_STATUS_UNAVAILABLE",
      "No operation detail on the original bridge instance",
    );
  }
  const operation = asRecord(result?.operation);
  const target = asRecord(operation?.target);
  if (
    !result ||
    operation?.operationId !== ref.operationId ||
    target?.serverInstanceId !== ref.serverInstanceId
  ) {
    throw new BridgeClientError("OPERATION_STATUS_UNAVAILABLE", "Uncorrelated status response");
  }
  const { receiptAvailability } = result;
  if (
    receiptAvailability !== "stored" &&
    receiptAvailability !== "not_settled" &&
    receiptAvailability !== "not_stored"
  ) {
    // Legacy replies without this field do not provide the current status contract.
    throw new BridgeClientError(
      "OPERATION_STATUS_UNAVAILABLE",
      "Unrecognized receipt availability",
    );
  }
  const { execution, settledAt, receiptTrust, deadlineAt, normalizedArgsHash, errorCode } =
    operation;
  const { transportTargetId, sessionEpoch, documentUuid, documentType } = target;
  const terminal = execution === "completed" || execution === "failed";
  const unsettled = execution === "running" || execution === "unknown";
  const hasReceipt = Object.hasOwn(result, "receipt");
  if (
    target.channel !== "bridge" ||
    operation.operationKind !== "fixed_editor_read" ||
    operation.retrySafe !== false ||
    !isBridgeReference(transportTargetId, 256) ||
    typeof sessionEpoch !== "string" ||
    !OPERATION_ID_RE.test(sessionEpoch) ||
    typeof normalizedArgsHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(normalizedArgsHash) ||
    typeof deadlineAt !== "number" ||
    !Number.isSafeInteger(deadlineAt) ||
    deadlineAt <= 0 ||
    ((documentUuid !== undefined || documentType !== undefined) &&
      (!isBridgeReference(documentUuid, 128) ||
        typeof documentType !== "number" ||
        !Number.isInteger(documentType))) ||
    (errorCode !== undefined &&
      (typeof errorCode !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(errorCode))) ||
    (!terminal && !unsettled) ||
    (terminal &&
      (typeof settledAt !== "number" ||
        !Number.isFinite(settledAt) ||
        receiptTrust !== "legacy_socket")) ||
    (unsettled &&
      (Object.hasOwn(operation, "settledAt") || Object.hasOwn(operation, "receiptTrust"))) ||
    (execution === "completed" && Object.hasOwn(operation, "errorCode")) ||
    (receiptAvailability === "not_settled") !== unsettled ||
    (receiptAvailability === "stored") !== hasReceipt
  ) {
    throw new BridgeClientError(
      "OPERATION_STATUS_UNAVAILABLE",
      "Inconsistent read status response",
    );
  }
  const receipt = asRecord(result.receipt);
  if (
    hasReceipt &&
    (!receipt ||
      Object.hasOwn(receipt, "errorCode") ||
      (execution === "completed"
        ? !Object.hasOwn(receipt, "result") || Object.hasOwn(receipt, "error")
        : typeof receipt.error !== "string" || Object.hasOwn(receipt, "result")))
  ) {
    throw new BridgeClientError("OPERATION_STATUS_UNAVAILABLE", "Inconsistent stored read receipt");
  }
  const projected: OperationRecord = {
    operationId: ref.operationId,
    operationKind: "fixed_editor_read",
    normalizedArgsHash,
    target: {
      channel: "bridge",
      serverInstanceId: ref.serverInstanceId,
      sessionEpoch,
      transportTargetId,
      ...(typeof documentUuid === "string" && typeof documentType === "number"
        ? { documentUuid, documentType }
        : {}),
    },
    deadlineAt,
    execution,
    retrySafe: false,
    ...(terminal && typeof settledAt === "number"
      ? { settledAt, receiptTrust: "legacy_socket" }
      : {}),
    ...(unsettled
      ? {
          recovery:
            Array.isArray(operation.recovery) && operation.recovery.includes("wait")
              ? ["status", "wait"]
              : ["status"],
        }
      : {}),
    ...(typeof errorCode === "string" ? { errorCode } : {}),
  };
  return {
    operation: projected,
    receiptAvailability,
    ...(receipt
      ? {
          receipt:
            execution === "completed" ? { result: receipt.result } : { error: receipt.error },
        }
      : {}),
  };
}

/** 一次拿到端口 + 健康状态；拿不到时按 python 版语义报 NO_BRIDGE。 */
export async function requireEndpoint(
  options: BridgeDiscoveryOptions = {},
): Promise<BridgeEndpoint> {
  const endpoint = await discover(options);
  if (!endpoint) {
    throw new BridgeClientError(
      "NO_BRIDGE",
      `端口区间 ${options.portFirst ?? BRIDGE_PORT_START}-${options.portLast ?? BRIDGE_PORT_END} 里没有 ${BRIDGE_SERVICE_ID}`,
    );
  }
  return endpoint;
}

/** 确认至少有一个 EDA 窗口连着；否则按 NOT_CONNECTED 报错。 */
export async function requireConnected(
  port: number,
  options: BridgeClientOptions = {},
): Promise<BridgeHealthResponse> {
  const state = await health(port, options);
  if (!hasValidWindowAvailability(state)) {
    throw new BridgeClientError("PROTOCOL", "Bridge 未提供一致的窗口连接状态");
  }
  if (!state.edaConnected) {
    throw new BridgeClientError("NOT_CONNECTED", "bridge 在跑，但没有 EDA 窗口连接");
  }
  return state;
}

/**
 * 绑定某个端口的客户端对象。方法名与 bridge_client.py 一致：
 * `discover()` 找端口，之后 `health() / windows() / selectWindow() / execute(code, {windowId, timeoutMs})`。
 */
export class BridgeClient {
  readonly port: number;
  readonly host: string;
  private readonly defaultTimeoutMs: number | undefined;
  private readonly defaultToken: string | undefined;
  private discoveredReadBinding?: { readonly instanceId: string | null };

  constructor(port: number, options: BridgeClientOptions = {}) {
    this.port = port;
    this.host = options.host ?? BRIDGE_LISTEN_HOST;
    this.defaultTimeoutMs = options.timeoutMs;
    this.defaultToken = options.token;
  }

  static async discover(options: BridgeDiscoveryOptions = {}): Promise<BridgeClient | null> {
    const endpoint = await discoverReadEndpoint(options);
    if (!endpoint) return null;
    const client = new BridgeClient(endpoint.port, {
      host: endpoint.host,
      timeoutMs: options.timeoutMs,
      token: options.token,
    });
    client.discoveredReadBinding = {
      instanceId: bridgeAdvertisesPinnedReads(endpoint.health)
        ? (endpoint.health.serverInstanceId ?? null)
        : null,
    };
    return client;
  }

  private options(): BridgeClientOptions {
    return {
      host: this.host,
      ...(this.defaultTimeoutMs ? { timeoutMs: this.defaultTimeoutMs } : {}),
      ...(this.defaultToken ? { token: this.defaultToken } : {}),
    };
  }

  async health(): Promise<BridgeHealthResponse> {
    return await health(this.port, this.options());
  }

  async windows(): Promise<BridgeWindowsResponse> {
    return await windows(this.port, this.options());
  }

  async selectWindow(windowId: string): Promise<BridgeSelectWindowResponse> {
    return await selectWindow(this.port, windowId, this.options());
  }

  async execute(code: string, options: BridgeExecuteOptions = {}): Promise<unknown> {
    if (!isFixedEditorRead(code))
      throw new BridgeClientError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION);
    const binding = this.discoveredReadBinding;
    if (binding?.instanceId === null)
      throw new BridgeClientError(
        "TARGET_IDENTITY_INSUFFICIENT",
        "Discovered Bridge did not advertise instance-bound reads",
      );
    if (
      binding &&
      ((options.host !== undefined && options.host !== this.host) ||
        (options.expectedServerInstanceId !== undefined &&
          options.expectedServerInstanceId !== binding.instanceId))
    ) {
      throw new BridgeClientError(
        "TARGET_CHANGED",
        "Cannot change the binding of a discovered Bridge client",
      );
    }
    return await execute(this.port, code, {
      ...options,
      host: options.host ?? this.host,
      expectedServerInstanceId: binding?.instanceId ?? options.expectedServerInstanceId,
      token: options.token ?? this.defaultToken,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
    });
  }
}
