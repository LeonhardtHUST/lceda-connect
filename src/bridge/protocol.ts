import { createHash } from "node:crypto";

import { BOARD_OBSERVE_JS, DOC_LIST_JS, DOC_PROBE_JS, NET_NAMES_JS } from "../eda/payloads.ts";

/**
 * EasyEDA AI Bridge 的协议常量与消息形状。
 *
 * 这些字段不是随便定的：已经装在编辑器里的扩展（`eda.sys_WebSocket.register()`）
 * 以及外部脚本都按这套契约说话，改名或改端口会让它们连不上。
 * 来源：easyeda-api-skill/scripts/bridge-server.mjs（sha 002a39d，见 assets/api-docs/SOURCE.md）。
 */

/** 端口区间：服务从 49620 起找第一个空闲端口。 */
export const BRIDGE_PORT_START = 49620;
export const BRIDGE_PORT_END = 49629;
/** 服务身份，`GET /health` 与 WS 握手都靠它确认「对面确实是 bridge」。 */
export const BRIDGE_SERVICE_ID = "easyeda-bridge";
/** 只监听回环地址。 */
export const BRIDGE_LISTEN_HOST = "127.0.0.1";

/** 编辑器端连接的 WebSocket 路径；其它路径都按 agent 端处理。 */
export const BRIDGE_EDA_PATH = "/eda";
export const BRIDGE_HEALTH_PATH = "/health";
export const BRIDGE_WINDOWS_PATH = "/eda-windows";
export const BRIDGE_SELECT_WINDOW_PATH = "/eda-windows/select";
export const BRIDGE_EXECUTE_PATH = "/execute";
export const BRIDGE_STATUS_PATH = "/operation-status";

/** 单条 HTTP 请求体上限（4 MiB）。 */
export const BRIDGE_MAX_BODY_BYTES = 4 * 1024 * 1024;
/** 单条 execute 代码上限（1 MiB，按 UTF-8 字节计算）。 */
export const BRIDGE_MAX_CODE_BYTES = 1 * 1024 * 1024;
/** WebSocket 单帧上限（16 MiB）。 */
export const BRIDGE_MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
/** 服务端同时等待的 execute 请求上限。 */
export const BRIDGE_MAX_PENDING_REQUESTS = 64;
/** agent 认证请求头。 */
export const BRIDGE_TOKEN_HEADER = "X-Lceda-Bridge-Token";
/** 运行态目录中的按端口 token 文件名格式。 */
export const BRIDGE_TOKEN_FILE_PREFIX = "token-";
export const BRIDGE_TOKEN_FILE_SUFFIX = ".txt";
/** 认证相关环境变量。 */
export const BRIDGE_TOKEN_ENV = "LCEDA_BRIDGE_TOKEN";
export const BRIDGE_RUNTIME_ENV = "LCEDA_BRIDGE_RUNTIME";
export const BRIDGE_AUTH_ENV = "LCEDA_BRIDGE_AUTH";
export const BRIDGE_ALLOWED_ORIGINS_ENV = "LCEDA_BRIDGE_ALLOWED_ORIGINS";

/** 单条 execute 请求的服务端超时（与原实现一致）。 */
export const BRIDGE_REQUEST_TIMEOUT_MS = 30_000;

export type BridgeClientType = "eda" | "agent";

/** 连接建立后服务端主动发的第一帧。 */
export interface BridgeHandshakeMessage {
  type: "handshake";
  service: string;
  clientType: BridgeClientType;
  timestamp: number;
}

/** 编辑器端注册窗口（扩展启动后发送）。 */
export interface BridgeRegisterMessage {
  type: "register";
  windowId: string;
}

export interface BridgeExecuteMessage {
  type: "execute";
  id: string;
  code: string;
  windowId: string;
  timestamp: number;
}

export interface BridgeResultMessage {
  type: "result";
  id: string;
  result: unknown;
  timestamp: number;
}

export interface BridgeErrorMessage {
  type: "error";
  id: string;
  error: string;
  timestamp: number;
}

export interface BridgePingMessage {
  type: "ping";
  id?: string;
  timestamp?: number;
}

export interface BridgePongMessage {
  type: "pong";
  id?: string;
  timestamp: number;
}

/** 双向消息的并集；解析外部 JSON 时先按 unknown 取 type 再收窄。 */
export type BridgeMessage =
  | BridgeHandshakeMessage
  | BridgeRegisterMessage
  | BridgeExecuteMessage
  | BridgeResultMessage
  | BridgeErrorMessage
  | BridgePingMessage
  | BridgePongMessage;

/** `GET /health` 的响应体，字段顺序与原实现一致。 */
export interface BridgeHealthResponse {
  service: string;
  status: "ok";
  edaConnected: boolean;
  edaWindowCount: number;
  activeWindowId: string | null;
  pendingRequests: number;
  timestamp: number;
  serverInstanceId?: string;
  documentWriteCapability?: "restricted";
}

/** Health advertisement only; actual use still requires matching instance and window epoch. */
export function bridgeAdvertisesPinnedReads(health: BridgeHealthResponse): boolean {
  return (
    typeof health.serverInstanceId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(health.serverInstanceId) &&
    health.documentWriteCapability === "restricted"
  );
}

export interface BridgeWindowInfo {
  windowId: string;
  connected: boolean;
  active: boolean;
  sessionEpoch?: string;
}

export interface BridgeWindowsResponse {
  windows: BridgeWindowInfo[];
  activeWindowId: string | null;
  count: number;
  serverInstanceId?: string;
}

/** `POST /execute` 的响应体：成功带 result，失败带 error。 */
export interface BridgeExecuteResponse {
  success: boolean;
  result?: unknown;
  windowId?: string;
  error?: string;
  errorCode?: string;
  operation?: OperationRecord;
  candidates?: string[];
  dispatch?: "not_started";
}

export interface BridgeSelectWindowResponse {
  success?: boolean;
  activeWindowId?: string;
  error?: string;
}

/** 把外部 JSON 收窄成带 type 的消息；不是对象或没有字符串 type 时返回 null。 */
export function asBridgeMessage(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  return typeof record.type === "string" ? record : null;
}

/** ws 的 RawData 统一转成 UTF-8 字符串（Buffer / Buffer[] / ArrayBuffer / string 都可能）。 */
export function rawDataText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return String(raw);
}

/** Legacy editors have neither write admission/identity enforcement nor trusted quiescence. */
export const WRITE_RESTRICTION =
  "Transport does not provide an authenticated document-bound executor and durable write recovery; writes are disabled.";

// Exact, locally maintained scripts only. Never trust a caller's readOnly flag, heuristic, or confirm.
export function isFixedEditorRead(code: string): boolean {
  // BOARD_READ_JS_V2 and its snapshot variant invoke DRC and must stay out of this gate.
  return (
    code === DOC_PROBE_JS ||
    code === DOC_LIST_JS ||
    code === NET_NAMES_JS ||
    code === BOARD_OBSERVE_JS
  );
}

export interface TransportTargetRef {
  channel: "bridge" | "cdp";
  serverInstanceId: string;
  sessionEpoch: string;
  transportTargetId: string;
  documentUuid?: string;
  documentType?: number;
}

export interface TargetRef extends TransportTargetRef {
  projectUuid: string;
  documentUuid: string;
  documentType: number;
  boardUuid?: string;
  expectedRevision?: string;
}

export type ExecutionState =
  | "not_started"
  | "running"
  | "unknown"
  | "completed"
  | "failed"
  | "cancelled";

export interface OperationRecord {
  operationId: string;
  operationKind: string;
  normalizedArgsHash: string;
  target: TransportTargetRef | TargetRef | null;
  deadlineAt: number;
  execution: ExecutionState;
  retrySafe: boolean;
  /** A bridge legacy socket correlation is not a trusted write receipt. */
  receiptTrust?: "legacy_socket" | "cdp_transport" | "authenticated_executor";
  recovery?: readonly ("status" | "readback" | "wait")[];
  errorCode?: string;
  settledAt?: number;
}

export const OPERATION_DETAIL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_OPERATION_BUDGET_MS = 600_000;
export const OPERATION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The same bounds apply at registration, dispatch and status decoding. */
export function isBridgeReference(value: unknown, maxLength: number): value is string {
  if (typeof value !== "string" || value.length > maxLength || value.trim() === "") return false;
  for (let index = 0; index < value.length; index++) {
    const rune = value.charCodeAt(index);
    if (rune < 32 || rune === 127 || rune === 0x2028 || rune === 0x2029) return false;
  }
  return true;
}

export function argsHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function makeDeadline(timeoutMs: number): { signal: AbortSignal; remaining: () => number } {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_OPERATION_BUDGET_MS) {
    throw new RangeError(`timeoutMs must be an integer between 1 and ${MAX_OPERATION_BUDGET_MS}`);
  }
  const end = performance.now() + timeoutMs;
  return {
    signal: AbortSignal.timeout(timeoutMs),
    remaining: () => Math.max(0, Math.ceil(end - performance.now())),
  };
}

export function documentLeaseKey(target: TargetRef): string {
  if (
    !target.projectUuid ||
    !target.documentUuid ||
    !target.sessionEpoch ||
    !target.serverInstanceId ||
    !target.transportTargetId ||
    !Number.isInteger(target.documentType) ||
    target.documentType <= 0 ||
    (target.documentType === 3 && !target.boardUuid)
  ) {
    throw new Error("TARGET_IDENTITY_INSUFFICIENT");
  }
  // Do not allow a differing board binding, new channel, or new epoch to partition one document's lease.
  return JSON.stringify([target.projectUuid, target.documentUuid]);
}

export function sameTransportTarget(a: TransportTargetRef, b: TransportTargetRef): boolean {
  return (
    a.channel === b.channel &&
    a.serverInstanceId === b.serverInstanceId &&
    a.sessionEpoch === b.sessionEpoch &&
    a.transportTargetId === b.transportTargetId
  );
}

export interface WriteBinding {
  operationId: string;
  operationKind: string;
  normalizedArgsHash: string;
  target: TargetRef;
  /** Local policy identity of the executor, not a caller or payload assertion. */
  executorOrigin: string;
}

export function sameBinding(a: WriteBinding, b: WriteBinding): boolean {
  return (
    a.operationId === b.operationId &&
    a.operationKind === b.operationKind &&
    a.normalizedArgsHash === b.normalizedArgsHash &&
    a.executorOrigin === b.executorOrigin &&
    sameTransportTarget(a.target, b.target) &&
    a.target.projectUuid === b.target.projectUuid &&
    a.target.documentUuid === b.target.documentUuid &&
    a.target.documentType === b.target.documentType &&
    a.target.boardUuid === b.target.boardUuid &&
    a.target.expectedRevision === b.target.expectedRevision
  );
}

export interface WriteJournalEntry {
  binding: WriteBinding;
  /** Null denotes a durable tombstone, never an executable ID. */
  record: OperationRecord | null;
}

export class OperationStateError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Pure write-journal transitions. A trusted executor must commit each returned snapshot in an
 * atomic durable transaction before dispatch or reporting status, sharing one journal across
 * channels. No shipped legacy transport is registered as such an executor.
 */
export function admitWrite(
  entries: readonly WriteJournalEntry[] | null,
  binding: WriteBinding,
  deadlineAt: number,
  now: number,
): WriteJournalEntry[] {
  if (!entries) throw new OperationStateError("OPERATION_STATUS_UNAVAILABLE");
  if (
    !OPERATION_ID_RE.test(binding.operationId) ||
    !binding.operationKind ||
    !/^[a-f0-9]{64}$/.test(binding.normalizedArgsHash) ||
    !binding.executorOrigin
  ) {
    throw new OperationStateError("OPERATION_BINDING_INVALID");
  }
  const key = documentLeaseKey(binding.target);
  const prior = entries.find((entry) => entry.binding.operationId === binding.operationId);
  if (prior) {
    if (!sameBinding(prior.binding, binding))
      throw new OperationStateError("OPERATION_BINDING_CONFLICT");
    throw new OperationStateError(
      prior.record ? "OPERATION_ALREADY_RECORDED" : "OPERATION_EXPIRED",
    );
  }
  if (
    entries.some(
      ({ binding: other, record }) =>
        (record?.execution === "unknown" || record?.execution === "running") &&
        documentLeaseKey(other.target) === key,
    )
  ) {
    throw new OperationStateError("DOCUMENT_WRITE_LEASE_HELD");
  }
  if (!Number.isFinite(deadlineAt) || deadlineAt <= now)
    throw new OperationStateError("DEADLINE_EXCEEDED");
  const frozen = structuredClone(binding);
  return [
    ...entries,
    {
      binding: frozen,
      record: {
        operationId: frozen.operationId,
        operationKind: frozen.operationKind,
        normalizedArgsHash: frozen.normalizedArgsHash,
        target: { ...frozen.target },
        deadlineAt,
        execution: "running", // reservation itself is dispatch-uncertain after a crash
        retrySafe: false,
        recovery: ["status", "readback", "wait"],
      },
    },
  ];
}

export function getWriteStatus(
  entries: readonly WriteJournalEntry[] | null,
  id: string,
): OperationRecord {
  if (!entries) throw new OperationStateError("OPERATION_STATUS_UNAVAILABLE");
  const entry = entries.find(({ binding }) => binding.operationId === id);
  if (!entry) throw new OperationStateError("OPERATION_NOT_FOUND");
  if (!entry.record) throw new OperationStateError("OPERATION_EXPIRED");
  return structuredClone(entry.record);
}

export function markWriteUncertain(
  entries: readonly WriteJournalEntry[],
  id?: string,
): WriteJournalEntry[] {
  return entries.map((entry) =>
    entry.record?.execution === "running" && (id === undefined || entry.binding.operationId === id)
      ? { ...entry, record: { ...entry.record, execution: "unknown" } }
      : entry,
  );
}

export function compactWriteJournal(
  entries: readonly WriteJournalEntry[],
  now: number,
): WriteJournalEntry[] {
  return entries.map((entry) =>
    entry.record?.settledAt !== undefined && now - entry.record.settledAt >= OPERATION_DETAIL_TTL_MS
      ? { ...entry, record: null }
      : entry,
  );
}

/** Call after transport authentication; the origin argument must come from that transport. */
export function settleWrite(
  entries: readonly WriteJournalEntry[],
  receipt: {
    binding: WriteBinding;
    execution: "completed" | "failed" | "cancelled";
    quiescent: boolean;
  },
  authenticatedOrigin: string,
  now: number,
  diagnostic?: (reason: "UNMATCHED_RECEIPT" | "CONTRADICTORY_RECEIPT") => void,
): WriteJournalEntry[] {
  const matching = entries.find(
    (entry) => entry.binding.operationId === receipt.binding.operationId,
  );
  if (
    !matching ||
    authenticatedOrigin !== matching.binding.executorOrigin ||
    !sameBinding(matching.binding, receipt.binding)
  ) {
    diagnostic?.("UNMATCHED_RECEIPT");
    return [...entries];
  }
  if (matching.record?.settledAt !== undefined) {
    if (matching.record.execution !== receipt.execution) diagnostic?.("CONTRADICTORY_RECEIPT");
    return [...entries];
  }
  return entries.map((entry) => {
    if (
      !entry.record ||
      receipt.quiescent !== true ||
      !["completed", "failed", "cancelled"].includes(receipt.execution) ||
      !Number.isFinite(now) ||
      authenticatedOrigin !== entry.binding.executorOrigin ||
      !sameBinding(entry.binding, receipt.binding) ||
      (entry.record.execution !== "running" && entry.record.execution !== "unknown")
    )
      return entry;
    return {
      ...entry,
      record: {
        ...entry.record,
        execution: receipt.execution,
        receiptTrust: "authenticated_executor",
        settledAt: now,
        recovery: undefined,
      },
    };
  });
}
