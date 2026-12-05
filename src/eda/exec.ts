import { randomUUID } from "node:crypto";

import {
  BridgeClientError,
  bridgeReadTargets,
  discoverCandidates as discoverBridges,
  executeWithReceipt as executeBridgeWithReceipt,
  requirePinnedReadInstance,
  windows as bridgeWindows,
  type BridgeEndpoint,
} from "../bridge/client.ts";
import {
  BRIDGE_LISTEN_HOST,
  BRIDGE_PORT_END,
  BRIDGE_PORT_START,
  OPERATION_ID_RE,
  WRITE_RESTRICTION,
  argsHash,
  isBridgeReference,
  isFixedEditorRead,
  makeDeadline,
  sameTransportTarget,
  type OperationRecord,
  type TransportTargetRef,
} from "../bridge/protocol.ts";
import { DEFAULT_CDP_HOST, defaultPortFromEnv, resolveEndpoint } from "../cdp/discover.ts";
import { asCdpError } from "../cdp/errors.ts";
import { EvalError, evaluateExpression } from "../cdp/eval.ts";
import { CdpDispatchError, CdpSession } from "../cdp/session.ts";
import { hasCompleteMatchEvidence, listTargetSnapshot, type CdpTarget } from "../cdp/targets.ts";
import { routesOf, type CapabilityRoute } from "./capabilities.ts";
import { DOC_PROBE_JS, DOC_TYPE_PCB } from "./payloads.ts";
import { FixedReadViewError, parseDocumentProbe } from "./readView.ts";

/**
 * 统一执行器：按 capability-map 的 `routes[].priority` 选通道。
 *
 * 只有没有绑定/派发目标、且有明确未派发证据时，才可以尝试另一条路由。
 *
 * 退出码口径沿用源仓库：0 成功 / 1 部分成功 / 2 通道不可用 / 3 前置失败 /
 * 4 协议错误 / 5 超时。
 */

export const EXIT_OK = 0;
export const EXIT_PARTIAL = 1;
export const EXIT_NO_CHANNEL = 2;
export const EXIT_PRECHECK = 3;
export const EXIT_PROTOCOL = 4;
export const EXIT_TIMEOUT = 5;

/** 领域错误：带退出码与细节，CLI/MCP 各自映射。 */
export class EdaVerbError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(
    code: string,
    message: string,
    options: { exitCode?: number; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "EdaVerbError";
    this.code = code;
    this.exitCode = options.exitCode ?? EXIT_PROTOCOL;
    this.details = options.details;
  }
}

/** 通道级故障：路由器捕获后会尝试下一条路由。 */
export class ChannelError extends Error {
  readonly code: string;
  readonly channel: "bridge" | "cdp";
  readonly exitCode: number;
  readonly unboundPreflight: boolean;

  constructor(
    channel: "bridge" | "cdp",
    code: string,
    message: string,
    exitCode: number,
    options: { cause?: unknown; unboundPreflight?: boolean } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ChannelError";
    this.channel = channel;
    this.unboundPreflight = options.unboundPreflight === true;
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface RoutedTransportOptions {
  operationId?: string;
  target?: TransportTargetRef;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RoutedReceipt {
  result: unknown;
  operation: OperationRecord;
}

export interface BridgeChannel {
  executeWithReceipt?(
    code: string,
    options?: RoutedTransportOptions & { windowId?: string },
  ): Promise<RoutedReceipt>;
  execute(code: string, options?: RoutedTransportOptions & { windowId?: string }): Promise<unknown>;
  listWindows?(options?: { signal?: AbortSignal }): Promise<string[]>;
  resolveWindow?(
    docTypes: readonly number[],
    probeCode: string,
    options?: RoutedTransportOptions & { windowId?: string },
  ): Promise<string | TransportTargetRef | null>;
}

export interface CdpChannel {
  evalApiWithReceipt?(
    body: string,
    options?: RoutedTransportOptions & { docTypes?: readonly number[]; match?: string },
  ): Promise<RoutedReceipt>;
  evalApi(
    body: string,
    options?: RoutedTransportOptions & { docTypes?: readonly number[]; match?: string },
  ): Promise<unknown>;
}

export interface ExecContext extends RoutedTransportOptions {
  env?: NodeJS.ProcessEnv;
  bridge?: BridgeChannel;
  cdp?: CdpChannel;
  routes?: readonly CapabilityRoute[];
  windowId?: string;
  match?: string;
}

export interface RoutedPayload extends RoutedTransportOptions {
  code: string;
  docTypes?: readonly number[];
  windowId?: string;
}

export interface RoutedAttempt {
  priority: number | null;
  channel: string;
  ok: boolean;
  detail?: string;
  exitCode?: number;
  degrade?: string;
}

export type RoutedChannel = "bridge" | "cdp" | "none" | "degrade";

export interface RoutedOutcome<T = unknown> {
  ok: boolean;
  channel: RoutedChannel;
  attempts: RoutedAttempt[];
  result: T | null;
  operation?: OperationRecord;
  degrade?: string;
}

/** 源仓库 `PCB_VERBS`：这些动词在 bridge 通道要先挑一个 PCB 窗口。 */
export const PCB_VERBS: ReadonlySet<string> = new Set([
  "read_board_state",
  "run_drc",
  "route_net",
  "pour_create",
  "silk_annotate",
  "place_component",
  "manufacture_export",
  "aesthetic_lint",
  "modify_pcb_string",
  "set_board_stackup",
  "read_layer_stackup",
  "lock_layer",
  "configure_layer_appearance",
  "add_custom_layer",
  "select_active_layer",
]);

function timeoutExitCode(channel: "bridge" | "cdp", error: unknown): ChannelError {
  if (channel === "bridge" && error instanceof BridgeClientError) {
    const exitCode =
      error.code === "NO_BRIDGE"
        ? EXIT_NO_CHANNEL
        : error.code === "NOT_CONNECTED"
          ? EXIT_NO_CHANNEL
          : error.code === "TIMEOUT"
            ? EXIT_TIMEOUT
            : EXIT_PROTOCOL;
    return new ChannelError("bridge", error.code, error.message, exitCode, { cause: error });
  }
  const cdpError = asCdpError(error);
  const exitCode = cdpError.code.includes("TIMEOUT")
    ? EXIT_TIMEOUT
    : cdpError.exitCode === EXIT_NO_CHANNEL
      ? EXIT_NO_CHANNEL
      : EXIT_PROTOCOL;
  return new ChannelError(channel, cdpError.code, cdpError.message, exitCode, { cause: error });
}

/**
 * 按台账路由执行一个动词。
 *
 * 返回 `{ok, channel, attempts, result}`；通道全失败时 `ok=false`，由动词层决定
 * 报错还是降级。非通道级错误原样抛出，`attempts` 里保留失败记录。
 */
export async function runRouted(
  verb: string,
  payload: RoutedPayload,
  ctx: ExecContext = {},
): Promise<RoutedOutcome> {
  const operationId = payload.operationId ?? ctx.operationId ?? randomUUID();
  const requestedTarget = payload.target ?? ctx.target;
  const target = requestedTarget && { ...requestedTarget };
  const windowId = payload.windowId ?? ctx.windowId;
  const deadline = makeDeadline(payload.timeoutMs ?? ctx.timeoutMs ?? 35_000);
  const caller =
    payload.signal && ctx.signal
      ? AbortSignal.any([payload.signal, ctx.signal])
      : (payload.signal ?? ctx.signal);
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
  if (!OPERATION_ID_RE.test(operationId))
    throw new EdaVerbError("OPERATION_ID_INVALID", "Invalid operationId");
  if (!isFixedEditorRead(payload.code)) {
    const operation: OperationRecord = {
      operationId,
      operationKind: verb,
      normalizedArgsHash: argsHash(payload.code),
      target: target ?? null,
      deadlineAt: Date.now() + deadline.remaining(),
      execution: "not_started",
      retrySafe: false,
      errorCode: "TRANSPORT_WRITE_RESTRICTED",
    };
    throw new EdaVerbError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION, {
      exitCode: EXIT_PRECHECK,
      details: operation,
    });
  }
  if (
    windowId !== undefined &&
    (ctx.match !== undefined ||
      (target !== undefined &&
        (target.channel !== "bridge" || target.transportTargetId !== windowId)))
  ) {
    throw new EdaVerbError("TARGET_CONFLICT", "Bridge window, CDP match or exact target disagree", {
      exitCode: EXIT_PRECHECK,
    });
  }
  if (ctx.match !== undefined && target?.channel === "bridge") {
    throw new EdaVerbError("TARGET_CONFLICT", "A CDP match cannot select a bridge target", {
      exitCode: EXIT_PRECHECK,
    });
  }
  let routes: readonly CapabilityRoute[];
  try {
    routes = ctx.routes
      ? [...ctx.routes].sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
      : routesOf(verb);
  } catch (error) {
    throw new EdaVerbError(
      "VERB_NOT_FOUND",
      error instanceof Error ? error.message : String(error),
      { exitCode: EXIT_PRECHECK },
    );
  }
  const pinnedChannel =
    target?.channel ??
    (windowId !== undefined ? "bridge" : ctx.match !== undefined ? "cdp" : undefined);
  const docTypes = payload.docTypes ?? (PCB_VERBS.has(verb) ? [3] : undefined);
  const attempts: RoutedAttempt[] = [];
  const remaining = (): number => {
    const ms = deadline.remaining();
    if (signal.aborted || ms === 0)
      throw new EdaVerbError("NOT_STARTED", "Budget expired or caller cancelled before dispatch", {
        exitCode: EXIT_TIMEOUT,
      });
    return ms;
  };
  for (const route of routes) {
    remaining();
    const priority = route.priority ?? null;
    const channel = route.channel;
    if (channel !== "bridge" && channel !== "cdp") continue;
    if (pinnedChannel && channel !== pinnedChannel) continue;
    if (!(channel === "bridge" ? ctx.bridge : ctx.cdp)) continue;
    let selected = target;
    let selectedWindow = windowId;
    try {
      let result: unknown;
      let operation: OperationRecord | undefined;
      if (channel === "bridge") {
        const bridge = ctx.bridge!;
        if (docTypes?.length) {
          if (!bridge.resolveWindow)
            throw new EdaVerbError(
              "TARGET_IDENTITY_INSUFFICIENT",
              "Bridge adapter lacks document selection",
              { exitCode: EXIT_PRECHECK },
            );
          const resolved = await bridge.resolveWindow(docTypes, DOC_PROBE_JS, {
            windowId,
            target,
            timeoutMs: remaining(),
            signal,
          });
          if (!resolved)
            throw new EdaVerbError("NO_TARGET_WINDOW", "No matching document window", {
              exitCode: EXIT_PRECHECK,
            });
          if (typeof resolved === "string") {
            if (target || (windowId !== undefined && resolved !== windowId)) {
              throw new EdaVerbError(
                "TARGET_CHANGED",
                "Bridge resolver did not preserve the requested identity",
                { exitCode: EXIT_PRECHECK },
              );
            }
            selectedWindow = resolved;
          } else {
            if (
              (windowId !== undefined && windowId !== resolved.transportTargetId) ||
              (target && !sameTransportTarget(target, resolved))
            ) {
              throw new EdaVerbError(
                "TARGET_CHANGED",
                "Bridge resolver did not preserve the requested identity",
                { exitCode: EXIT_PRECHECK },
              );
            }
            selected = resolved;
            selectedWindow = resolved.transportTargetId;
          }
        }
        const options = {
          windowId: selectedWindow,
          target: selected,
          operationId,
          timeoutMs: remaining(),
          signal,
        };
        if (bridge.executeWithReceipt)
          ({ result, operation } = await bridge.executeWithReceipt(payload.code, options));
        else result = await bridge.execute(payload.code, options);
      } else {
        const cdp = ctx.cdp!;
        const options = {
          docTypes,
          match: ctx.match,
          target,
          operationId,
          timeoutMs: remaining(),
          signal,
        };
        if (cdp.evalApiWithReceipt)
          ({ result, operation } = await cdp.evalApiWithReceipt(payload.code, options));
        else result = await cdp.evalApi(payload.code, options);
      }
      attempts.push({ priority, channel, ok: true });
      return { ok: true, channel, attempts, result, ...(operation ? { operation } : {}) };
    } catch (error) {
      if (!(error instanceof ChannelError)) throw error;
      attempts.push({
        priority,
        channel,
        ok: false,
        detail: `${error.code}: ${error.message}`,
        exitCode: error.exitCode,
      });
      if (!error.unboundPreflight || pinnedChannel || selected || selectedWindow !== undefined) {
        const details = error.cause instanceof BridgeClientError ? error.cause.details : undefined;
        throw new EdaVerbError(error.code, error.message, {
          cause: error,
          exitCode: error.exitCode,
          details,
        });
      }
    }
  }
  const degrade = routes.find((route) => route.channel === null)?.degrade ?? "所有通道都失败";
  return { ok: false, channel: "none", attempts, result: null, degrade };
}

// ─── 真实通道适配器 ───────────────────────────────────────────────────

export interface BridgeChannelOptions {
  host?: string;
  portFirst?: number;
  portLast?: number;
  defaultTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** 绑定一台 bridge 的适配器；首次执行时才探测端口。 */
export class DefaultBridgeChannel implements BridgeChannel {
  private readonly host: string;
  private readonly portFirst: number;
  private readonly portLast: number;
  private readonly defaultTimeoutMs: number | undefined;

  constructor(options: BridgeChannelOptions = {}) {
    this.host = options.host ?? BRIDGE_LISTEN_HOST;
    this.portFirst = options.portFirst ?? BRIDGE_PORT_START;
    this.portLast = options.portLast ?? BRIDGE_PORT_END;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
  }

  private async endpoint(
    signal?: AbortSignal,
    target?: TransportTargetRef,
  ): Promise<BridgeEndpoint> {
    let endpoints: BridgeEndpoint[];
    try {
      endpoints = await discoverBridges({
        host: this.host,
        portFirst: this.portFirst,
        portLast: this.portLast,
        signal,
      });
    } catch (error) {
      if (!(error instanceof BridgeClientError)) throw error;
      throw timeoutExitCode("bridge", error);
    }
    const connected = endpoints.filter(
      (item) =>
        item.health.edaConnected === true &&
        (target === undefined || target.serverInstanceId === item.health.serverInstanceId),
    );
    if (connected.length > 1) {
      throw new EdaVerbError(
        "TARGET_AMBIGUOUS",
        "More than one bridge server has connected windows",
        {
          exitCode: EXIT_PRECHECK,
          details: {
            candidates: connected.map((item) => ({
              port: item.port,
              serverInstanceId: item.health.serverInstanceId,
            })),
          },
        },
      );
    }
    if (!connected.length && target)
      throw new EdaVerbError("TARGET_CHANGED", "Original bridge instance is not connected", {
        exitCode: EXIT_PRECHECK,
      });
    if (!connected.length)
      throw new ChannelError(
        "bridge",
        endpoints.length ? "NOT_CONNECTED" : "NO_BRIDGE",
        "No bridge with a connected editor window",
        EXIT_NO_CHANNEL,
        { unboundPreflight: true },
      );
    return connected[0];
  }

  private readInstance(endpoint: BridgeEndpoint): string {
    try {
      return requirePinnedReadInstance(endpoint.health);
    } catch (error) {
      throw timeoutExitCode("bridge", error);
    }
  }

  async execute(
    code: string,
    options: RoutedTransportOptions & { windowId?: string } = {},
  ): Promise<unknown> {
    return (await this.executeWithReceipt(code, options)).result;
  }

  async executeWithReceipt(
    code: string,
    options: RoutedTransportOptions & { windowId?: string } = {},
  ): Promise<RoutedReceipt> {
    if (!isFixedEditorRead(code))
      throw new EdaVerbError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION, {
        exitCode: EXIT_PRECHECK,
      });
    const deadline = makeDeadline(options.timeoutMs ?? this.defaultTimeoutMs ?? 35_000);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    const endpoint = await this.endpoint(signal, options.target);
    const port = endpoint.port;
    const expectedServerInstanceId = this.readInstance(endpoint);
    signal.throwIfAborted();
    const remaining = deadline.remaining();
    if (!remaining)
      throw new EdaVerbError("NOT_STARTED", "Bridge budget expired before dispatch", {
        exitCode: EXIT_TIMEOUT,
      });
    try {
      const response = await executeBridgeWithReceipt(port, code, {
        ...options,
        host: this.host,
        expectedServerInstanceId,
        timeoutMs: remaining,
        signal,
      });
      return { result: response.result, operation: response.operation };
    } catch (error) {
      throw timeoutExitCode("bridge", error);
    }
  }

  async listWindows(options: { signal?: AbortSignal } = {}): Promise<string[]> {
    const endpoint = await this.endpoint(options.signal);
    const instance = this.readInstance(endpoint);
    try {
      const listed = await bridgeWindows(endpoint.port, {
        host: this.host,
        signal: options.signal,
      });
      return bridgeReadTargets(listed, instance).map((item) => item.transportTargetId);
    } catch (error) {
      throw timeoutExitCode("bridge", error);
    }
  }

  async resolveWindow(
    docTypes: readonly number[],
    probeCode: string,
    options: RoutedTransportOptions & { windowId?: string } = {},
  ): Promise<TransportTargetRef | null> {
    const deadline = makeDeadline(options.timeoutMs ?? this.defaultTimeoutMs ?? 35_000);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    const endpoint = await this.endpoint(signal, options.target);
    const port = endpoint.port;
    const expectedServerInstanceId = this.readInstance(endpoint);
    if (
      options.target &&
      ("projectUuid" in options.target ||
        "boardUuid" in options.target ||
        "expectedRevision" in options.target)
    ) {
      throw new EdaVerbError(
        "TARGET_IDENTITY_INSUFFICIENT",
        "Legacy bridge cannot verify a full write target",
        { exitCode: EXIT_PRECHECK },
      );
    }
    let listed: TransportTargetRef[];
    try {
      listed = bridgeReadTargets(
        await bridgeWindows(port, { host: this.host, signal }),
        expectedServerInstanceId,
      );
    } catch (error) {
      throw timeoutExitCode("bridge", error);
    }
    if (
      listed.some(
        ({ serverInstanceId, sessionEpoch, transportTargetId }) =>
          typeof serverInstanceId !== "string" ||
          typeof sessionEpoch !== "string" ||
          typeof transportTargetId !== "string",
      )
    )
      throw new EdaVerbError("TARGET_IDENTITY_INSUFFICIENT", "Invalid Bridge transport binding", {
        exitCode: EXIT_PRECHECK,
      });
    const candidates = listed.filter(
      (item) => options.windowId === undefined || item.transportTargetId === options.windowId,
    );
    const relevant = options.target
      ? candidates.filter((item) => sameTransportTarget(item, options.target!))
      : candidates;
    if (options.target && !relevant.length)
      throw new EdaVerbError("TARGET_CHANGED", "Pinned bridge target no longer present", {
        exitCode: EXIT_PRECHECK,
      });
    const matched: TransportTargetRef[] = [];
    const emptyProbes: { operationId: string; target: TransportTargetRef; result: null }[] = [];
    for (const target of relevant) {
      const timeoutMs = deadline.remaining();
      if (signal.aborted || timeoutMs === 0)
        throw new EdaVerbError("NOT_STARTED", "Bridge budget expired before document probe", {
          exitCode: EXIT_TIMEOUT,
        });
      const { result: raw, operation } = await executeBridgeWithReceipt(port, probeCode, {
        host: this.host,
        timeoutMs,
        signal,
        target,
      });
      // The client verifies completion and correlates the receipt to this probe and socket epoch.
      // Only the exact document probe's explicit null is evidence of an empty window.
      if (probeCode === DOC_PROBE_JS && raw === null && operation.errorCode === undefined) {
        if (
          options.target?.documentUuid !== undefined ||
          options.target?.documentType !== undefined
        )
          throw new EdaVerbError("TARGET_CHANGED", "Pinned bridge document is no longer open", {
            exitCode: EXIT_PRECHECK,
          });
        emptyProbes.push({ operationId: operation.operationId, target, result: null });
        continue;
      }
      let info: NonNullable<ReturnType<typeof parseDocumentProbe>>;
      try {
        const parsed = parseDocumentProbe(raw);
        if (parsed === null || !isBridgeReference(parsed.uuid, 128))
          throw new FixedReadViewError("document");
        info = parsed;
      } catch (error) {
        if (!(error instanceof FixedReadViewError)) throw error;
        throw new EdaVerbError(
          "TARGET_IDENTITY_INSUFFICIENT",
          "Cannot classify every selected bridge document",
          { exitCode: EXIT_PRECHECK, details: { reasonCode: error.viewReason } },
        );
      }
      if (
        options.target?.documentUuid !== undefined &&
        (options.target.documentUuid !== info.uuid || options.target.documentType !== info.type)
      ) {
        throw new EdaVerbError("TARGET_CHANGED", "Bridge document UUID no longer matches", {
          exitCode: EXIT_PRECHECK,
        });
      }
      if (docTypes.includes(info.type)) {
        matched.push({ ...target, documentUuid: info.uuid, documentType: info.type });
      }
    }
    if (matched.length > 1)
      throw new EdaVerbError("TARGET_AMBIGUOUS", "Multiple bridge documents match", {
        exitCode: EXIT_PRECHECK,
        details: { candidates: matched },
      });
    if (
      docTypes.length === 1 &&
      docTypes[0] === DOC_TYPE_PCB &&
      emptyProbes.length > 0 &&
      emptyProbes.length === relevant.length
    )
      throw new EdaVerbError(
        "BOARD_NOT_PCB",
        "No PCB: every selected Bridge window has no open document",
        {
          exitCode: EXIT_PRECHECK,
          details: { channel: "bridge", doc_type: null, documentProbes: emptyProbes },
        },
      );
    return matched[0] ?? null;
  }
}

export interface CdpChannelOptions {
  host?: string;
  /** 按环境优先级排列的探测地址；给了就覆盖 host。 */
  hosts?: readonly string[];
  port?: number;
  env?: NodeJS.ProcessEnv;
  defaultTimeoutMs?: number;
  /** 允许连接的非回环地址（WSL2 宿主地址）。 */
  allowedHosts?: readonly string[];
}

function pageCandidates(targets: readonly CdpTarget[], match: string | undefined): CdpTarget[] {
  return targets.filter((target) => {
    if (target.type !== "page") return false;
    if (typeof target.webSocketDebuggerUrl !== "string" || target.webSocketDebuggerUrl === "") {
      return false;
    }
    if (!match) return true;
    return (
      (typeof target.url === "string" && target.url.includes(match)) ||
      (typeof target.title === "string" && target.title.includes(match))
    );
  });
}

function agreesWithCdpEndpoint(url: URL, endpoint: { host: string; port: number }): boolean {
  return (
    url.protocol === "ws:" &&
    url.hostname.replace(/^\[|\]$/g, "") === endpoint.host.replace(/^\[|\]$/g, "") &&
    Number(url.port) === endpoint.port &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  );
}

function boundPageSocket(page: CdpTarget, endpoint: { host: string; port: number }): string {
  const wsUrl = new URL(String(page.webSocketDebuggerUrl));
  if (!agreesWithCdpEndpoint(wsUrl, endpoint) || wsUrl.pathname !== `/devtools/page/${page.id}`) {
    throw new EdaVerbError("TARGET_CHANGED", "CDP page endpoint disagrees with discovery", {
      exitCode: EXIT_PRECHECK,
    });
  }
  return wsUrl.href;
}

function fixedCdpExpression(body: string): string {
  // Preserve the canonical CDP expression; a failed/undefined getter cannot certify an empty page.
  const source =
    body === DOC_PROBE_JS
      ? `const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
if(d===null) return null;
if(!d || typeof d!=="object" || Array.isArray(d)) throw new Error("Document probe unavailable");
return {type:d.documentType,uuid:d.uuid};`
      : body;
  return `(async()=>{const eda=globalThis._EXTAPI_ROOT_; if(!eda) throw new Error("Editor API unavailable");${source}\n})()`;
}

/** CDP 适配器：先完整探测候选，再通过同一已选会话求值。 */
export class DefaultCdpChannel implements CdpChannel {
  private readonly hosts: readonly string[];
  private readonly allowedHosts: readonly string[];
  private readonly portOption: number | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly defaultTimeoutMs: number | undefined;

  constructor(options: CdpChannelOptions = {}) {
    this.hosts =
      options.hosts && options.hosts.length > 0
        ? options.hosts
        : [options.host ?? DEFAULT_CDP_HOST];
    this.allowedHosts = options.allowedHosts ?? this.hosts;
    this.portOption = options.port;
    this.env = options.env ?? process.env;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
  }

  async evalApi(
    body: string,
    options: RoutedTransportOptions & { docTypes?: readonly number[]; match?: string } = {},
  ): Promise<unknown> {
    return (await this.evalApiWithReceipt(body, options)).result;
  }

  async evalApiWithReceipt(
    body: string,
    options: RoutedTransportOptions & { docTypes?: readonly number[]; match?: string } = {},
  ): Promise<RoutedReceipt> {
    if (!isFixedEditorRead(body))
      throw new EdaVerbError("TRANSPORT_WRITE_RESTRICTED", WRITE_RESTRICTION, {
        exitCode: EXIT_PRECHECK,
      });
    if (options.target) {
      // A CDP session is local to its open socket; no re-attaching an old handle.
      throw new EdaVerbError(
        "TARGET_IDENTITY_INSUFFICIENT",
        "CDP cannot resume a previously pinned session",
        { exitCode: EXIT_PRECHECK },
      );
    }
    const operationId = options.operationId ?? randomUUID();
    if (!OPERATION_ID_RE.test(operationId))
      throw new EdaVerbError("OPERATION_ID_INVALID", "Invalid operationId");
    const deadline = makeDeadline(options.timeoutMs ?? this.defaultTimeoutMs ?? 35_000);
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    const match = options.match;
    const docTypes = options.docTypes?.slice();
    const endpoint = await this.endpoint(signal);
    const snapshot = await listTargetSnapshot(
      endpoint.host,
      endpoint.port,
      undefined,
      signal,
      true,
    );
    if (!snapshot.complete || (match && !hasCompleteMatchEvidence(snapshot.targets, match))) {
      throw new EdaVerbError(
        "CDP_TARGET_LIST_INCOMPLETE",
        "CDP candidate coverage could not be confirmed; no page connected",
        {
          exitCode: EXIT_PRECHECK,
          details: { port: endpoint.port },
        },
      );
    }
    const pages = pageCandidates(snapshot.targets, match);
    if (!pages.length)
      throw new EdaVerbError("CDP_NO_PAGE", "No matching CDP page", { exitCode: EXIT_PRECHECK });
    if (pages.length > 32)
      throw new EdaVerbError(
        "TARGET_AMBIGUOUS",
        "Too many candidate pages; select an explicit match",
        { exitCode: EXIT_PRECHECK },
      );
    // Reject incompatible socket evidence before connecting or probing any candidate page.
    const routes = pages.map((page) => {
      if (typeof page.id !== "string") {
        throw new EdaVerbError("TARGET_IDENTITY_INSUFFICIENT", "CDP page has no target ID", {
          exitCode: EXIT_PRECHECK,
        });
      }
      return { id: page.id, socket: boundPageSocket(page, endpoint) };
    });
    const sessions: CdpSession[] = [];
    const candidates: Array<{
      session: CdpSession;
      target: TransportTargetRef;
      uuid: string | null;
      type: number | null;
    }> = [];
    const serverInstanceId = endpoint.id;
    try {
      for (const { id, socket } of routes) {
        signal.throwIfAborted();
        const session = await CdpSession.connect(socket, {
          env: this.env,
          timeoutMs: deadline.remaining(),
          signal,
          allowedHosts: this.allowedHosts,
        });
        sessions.push(session);
        const probe = await evaluateExpression(session, fixedCdpExpression(DOC_PROBE_JS), signal, {
          readOnly: true,
          requireOwnValue: true,
        });
        let info: ReturnType<typeof parseDocumentProbe>;
        try {
          info = parseDocumentProbe(probe.value);
        } catch (error) {
          if (!(error instanceof FixedReadViewError)) throw error;
          throw new EdaVerbError(
            "TARGET_IDENTITY_INSUFFICIENT",
            "Cannot classify every selected CDP document",
            {
              exitCode: EXIT_PRECHECK,
              details: { reasonCode: error.viewReason },
            },
          );
        }
        if (docTypes?.length && (!info || !docTypes.includes(info.type))) continue;
        const uuid = info?.uuid ?? null;
        const type = info?.type ?? null;
        candidates.push({
          session,
          type,
          uuid,
          target: {
            channel: "cdp",
            serverInstanceId,
            transportTargetId: id,
            sessionEpoch: session.sessionEpoch,
            ...(uuid !== null && type !== null ? { documentUuid: uuid, documentType: type } : {}),
          },
        });
      }
      if (candidates.length !== 1) {
        throw new EdaVerbError(
          candidates.length ? "TARGET_AMBIGUOUS" : "CDP_NO_DOC",
          "Expected exactly one compatible CDP page",
          {
            exitCode: EXIT_PRECHECK,
            details: { candidates: candidates.map(({ target }) => target) },
          },
        );
      }
      const { session, target, uuid, type } = candidates[0];
      const operation: OperationRecord = {
        operationId,
        operationKind: "fixed_editor_read",
        normalizedArgsHash: argsHash(body),
        target,
        deadlineAt: Date.now() + deadline.remaining(),
        execution: "completed",
        retrySafe: false,
      };
      const refusal = (
        errorCode: string,
        execution: OperationRecord["execution"],
        message: string,
        cause?: unknown,
      ): EdaVerbError =>
        new EdaVerbError(errorCode, message, {
          exitCode: execution === "not_started" ? EXIT_PRECHECK : EXIT_PROTOCOL,
          cause,
          details: {
            ...operation,
            execution,
            errorCode,
            ...(execution === "unknown" ? { recovery: ["readback"] } : {}),
          },
        });
      let sampled = false;
      try {
        if (signal.aborted || !deadline.remaining())
          throw refusal("NOT_STARTED", "not_started", "CDP deadline expired before dispatch");
        const result = await evaluateExpression(session, fixedCdpExpression(body), signal, {
          readOnly: true,
          requireOwnValue: true,
        });
        sampled = true;
        // DOC_PROBE itself is a bookend; other reads use a fresh probe after sampling.
        const reread =
          body === DOC_PROBE_JS
            ? result
            : await evaluateExpression(session, fixedCdpExpression(DOC_PROBE_JS), signal, {
                readOnly: true,
                requireOwnValue: true,
              });
        const current = parseDocumentProbe(reread.value);
        if ((current?.uuid ?? null) !== uuid || (current?.type ?? null) !== type) {
          throw refusal("TARGET_CHANGED", "failed", "CDP document changed; result discarded");
        }
        return {
          result: result.value,
          operation: { ...operation, settledAt: Date.now(), receiptTrust: "cdp_transport" },
        };
      } catch (error) {
        if (error instanceof EdaVerbError) throw error;
        if (!sampled && error instanceof CdpDispatchError && error.dispatch === "not_started") {
          throw refusal("NOT_STARTED", "not_started", "CDP did not dispatch the read", error);
        }
        if (!sampled && error instanceof EvalError) {
          throw refusal(
            "EDITOR_READ_FAILED",
            "failed",
            "CDP read returned a correlated evaluation exception",
            error,
          );
        }
        throw refusal(
          "OPERATION_UNKNOWN",
          "unknown",
          "CDP did not produce a bound, verified result; no fallback",
          error,
        );
      }
    } finally {
      for (const session of sessions) session.close();
    }
  }

  private async endpoint(
    signal?: AbortSignal,
  ): Promise<{ host: string; port: number; id: string }> {
    const found: Array<{ host: string; port: number; id: string }> = [];
    const port = this.portOption ?? defaultPortFromEnv(this.env);
    for (const host of new Set(this.hosts)) {
      signal?.throwIfAborted();
      const endpoint = await resolveEndpoint(host, {
        port,
        env: this.env,
        signal,
        rejectRedirect: true,
        allowedHosts: this.allowedHosts,
      });
      if (!endpoint) continue;
      const ws = (endpoint.version as { webSocketDebuggerUrl?: unknown } | null)
        ?.webSocketDebuggerUrl;
      let browser: URL | undefined;
      try {
        if (typeof ws === "string") browser = new URL(ws);
      } catch {
        // A missing or invalid advertised browser route is not an absent endpoint.
      }
      const id =
        browser && /^\/devtools\/browser\/([A-Za-z0-9_-]{1,128})$/.exec(browser.pathname)?.[1];
      if (!browser || !id)
        throw new EdaVerbError(
          "TARGET_IDENTITY_INSUFFICIENT",
          "CDP browser instance identity is invalid or missing",
          { exitCode: EXIT_PRECHECK },
        );
      if (!agreesWithCdpEndpoint(browser, { host, port: endpoint.port })) {
        throw new EdaVerbError("TARGET_CHANGED", "CDP browser endpoint disagrees with discovery", {
          exitCode: EXIT_PRECHECK,
        });
      }
      if (!found.some((item) => item.id === id)) found.push({ host, port: endpoint.port, id });
    }
    if (found.length > 1)
      throw new EdaVerbError("TARGET_AMBIGUOUS", "More than one CDP browser instance", {
        exitCode: EXIT_PRECHECK,
        details: { candidates: found },
      });
    if (!found.length)
      throw new ChannelError("cdp", "CDP_NOT_FOUND", "No CDP endpoint found", EXIT_NO_CHANNEL, {
        unboundPreflight: true,
      });
    return found[0];
  }
}

export interface DefaultExecContextOptions extends RoutedTransportOptions {
  env?: NodeJS.ProcessEnv;
  cdpPort?: number;
  /** 按环境优先级排列的 CDP 探测地址。 */
  cdpHosts?: readonly string[];
  /** bridge 探测地址（默认回环）。 */
  bridgeHost?: string;
  /** 允许连接的非回环地址（缺省等于 cdpHosts）。 */
  allowedHosts?: readonly string[];
  match?: string;
  bridgePortFirst?: number;
  bridgePortLast?: number;
  windowId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** CLI / MCP 共用的默认上下文：真 bridge + 真 CDP，首次执行才探测。 */
export function createDefaultExecContext(options: DefaultExecContextOptions = {}): ExecContext {
  const env = options.env ?? process.env;
  return {
    env,
    bridge: new DefaultBridgeChannel({
      host: options.bridgeHost,
      portFirst: options.bridgePortFirst,
      portLast: options.bridgePortLast,
      env,
    }),
    cdp: new DefaultCdpChannel({
      hosts: options.cdpHosts,
      port: options.cdpPort,
      env,
      allowedHosts: options.allowedHosts ?? options.cdpHosts,
    }),
    match: options.match,
    windowId: options.windowId,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    operationId: options.operationId,
    target: options.target,
  };
}
