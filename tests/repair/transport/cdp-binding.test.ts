import { fileURLToPath } from "node:url";

import { expect, test, vi } from "vite-plus/test";

import {
  BRIDGE_SERVICE_ID,
  BRIDGE_TOKEN_ENV,
  BRIDGE_TOKEN_HEADER,
  type BridgeHealthResponse,
  type TransportTargetRef,
} from "../../../src/bridge/protocol.ts";
import { CdpDispatchError, CdpSession } from "../../../src/cdp/session.ts";
import { DefaultBridgeChannel, DefaultCdpChannel, runRouted } from "../../../src/eda/exec.ts";
import { DOC_PROBE_JS, NET_NAMES_JS } from "../../../src/eda/payloads.ts";
import { ToolError } from "../../../src/mcp/types.ts";

const port = 49185;
const endpoint = `127.0.0.1:${port}`;
const browserSocket = `ws://${endpoint}/devtools/browser/fixture-browser`;
const bridgeHost = "bridge-fixture.invalid";
const bridgePort = 49186;
const siblingBridgePort = bridgePort + 1;
const bridgeHealthUrl = `http://${bridgeHost}:${bridgePort}/health`;
const siblingBridgeHealthUrl = `http://${bridgeHost}:${siblingBridgePort}/health`;
const bridgeToken = "synthetic-fixture-token";

function page(id: string, label = "Board") {
  return {
    id,
    type: "page",
    title: label,
    url: "https://editor.invalid/board",
    webSocketDebuggerUrl: `ws://${endpoint}/devtools/page/${id}`,
  };
}

const pcb = { type: 3, uuid: "fixture-board" };
const names = { available: true, count: 1, netNames: ["GND"] };
const byValue = (value: unknown) => ({ result: { type: "object", value } });
type ValueReply = ReturnType<typeof byValue>;
type MockCall = { signal?: AbortSignal; requestId: number; sessionEpoch: string };
type MockReply = ValueReply | ((call: MockCall) => Promise<ValueReply>);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(
  rows: unknown,
  sequences: Record<string, MockReply[]> = {},
  browser = browserSocket,
  redirectPath?: "/json/version" | "/json/list",
  bridgeHealth?: ReadonlyMap<string, Response>,
) {
  // A regular file cannot contain profiles on any platform; avoid the real home fallback.
  const noProfiles = fileURLToPath(import.meta.url);
  const channel = new DefaultCdpChannel({
    port,
    env: { HOME: noProfiles, USERPROFILE: noProfiles, LOCALAPPDATA: noProfiles },
  });
  const probeCounts: Record<string, number> = {};
  const close = vi.fn<(id: string) => void>();
  const evaluations: { sessionEpoch: string; expression: string }[] = [];
  // The Bridge client checks process.env before looking for a token file.
  if (bridgeHealth) vi.stubEnv(BRIDGE_TOKEN_ENV, bridgeToken);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const health = bridgeHealth?.get(String(input));
    const headers = new Headers(init?.headers);
    if (health) return health;
    expect(headers.has(BRIDGE_TOKEN_HEADER)).toBe(false);
    expect([...headers.values()].some((value) => value.includes(bridgeToken))).toBe(false);
    expect(init?.redirect).toBe("manual");
    if (redirectPath && String(input) === `http://${endpoint}${redirectPath}`) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://other.invalid/unused-fixture" },
      });
    }
    if (String(input) === `http://${endpoint}/json/version`) {
      return Response.json({
        Browser: "CDP-Fixture",
        "Protocol-Version": "1.3",
        webSocketDebuggerUrl: browser,
      });
    }
    if (String(input) === `http://${endpoint}/json/list`) return Response.json(rows);
    throw new Error("unexpected mock-fetch route");
  });
  const connect = vi.spyOn(CdpSession, "connect").mockImplementation(async (url) => {
    const id = new URL(url).pathname.split("/").at(-1)!;
    const sessionEpoch = `fixture-${id}`;
    const call = vi.fn(
      async (method: string, { expression }: { expression: string }, signal?: AbortSignal) => {
        expect(method).toBe("Runtime.evaluate");
        evaluations.push({ sessionEpoch, expression });
        const index = probeCounts[id] ?? 0;
        probeCounts[id] = index + 1;
        const reply = sequences[id]?.[index];
        if (!reply) throw new Error("unexpected mock evaluation");
        return typeof reply === "function"
          ? reply({ signal, requestId: index + 1, sessionEpoch })
          : reply;
      },
    );
    return { call, close: () => close(id), sessionEpoch } as unknown as CdpSession;
  });
  return {
    channel,
    probeCounts,
    close,
    connect,
    evaluations,
    get expressions() {
      return evaluations.map(({ expression }) => expression);
    },
    fetch,
    checkedRequestTrace() {
      return fetch.mock.calls.map(([url, init]) => {
        if (bridgeHealth?.has(String(url))) {
          // Check outside fetch: a thrown assertion in the mock could itself become PROTOCOL.
          expect(init?.redirect).toBe("error");
          expect(init?.body).toBeUndefined();
          expect(new Headers(init?.headers).get(BRIDGE_TOKEN_HEADER)).toBe(bridgeToken);
        }
        return `${init?.method ?? "GET"} ${String(url)}`;
      });
    },
    restore() {
      connect.mockRestore();
      fetch.mockRestore();
      if (bridgeHealth) vi.unstubAllEnvs();
    },
  };
}

const disconnectedHealth = {
  service: BRIDGE_SERVICE_ID,
  status: "ok",
  edaConnected: false,
  edaWindowCount: 0,
  activeWindowId: null,
  pendingRequests: 0,
  timestamp: 1,
  serverInstanceId: "fixture-bridge",
  documentWriteCapability: "restricted",
} satisfies BridgeHealthResponse;
const bridgeTarget: TransportTargetRef = {
  channel: "bridge",
  serverInstanceId: disconnectedHealth.serverInstanceId,
  transportTargetId: "fixture-window",
  sessionEpoch: "fixture-bridge-window",
  documentUuid: pcb.uuid,
  documentType: pcb.type,
};
const routedOperationId = "fixture-routed-net-names";

function routedFixture(bridgeHealth: Response, siblingHealth?: Response) {
  const healthReplies = new Map([[bridgeHealthUrl, bridgeHealth]]);
  if (siblingHealth) healthReplies.set(siblingBridgeHealthUrl, siblingHealth);
  const f = fixture(
    [page("empty"), page("pcb")],
    { empty: [byValue(null)], pcb: [byValue(pcb), byValue(names), byValue(pcb)] },
    browserSocket,
    undefined,
    healthReplies,
  );
  return {
    f,
    run: (target?: TransportTargetRef) =>
      runRouted(
        "read_board_state",
        { code: NET_NAMES_JS, operationId: routedOperationId, target },
        {
          bridge: new DefaultBridgeChannel({
            host: bridgeHost,
            portFirst: bridgePort,
            portLast: siblingHealth ? siblingBridgePort : bridgePort,
          }),
          cdp: f.channel,
        },
      ),
  };
}

test("an unbound disconnected Bridge allows exactly one bookended CDP sample", async () => {
  const { f, run } = routedFixture(Response.json(disconnectedHealth));
  try {
    const outcome = await run();
    expect(outcome).toMatchObject({
      ok: true,
      channel: "cdp",
      result: names,
      operation: {
        operationId: routedOperationId,
        execution: "completed",
        retrySafe: false,
        receiptTrust: "cdp_transport",
        target: {
          channel: "cdp",
          serverInstanceId: "fixture-browser",
          transportTargetId: "pcb",
          sessionEpoch: "fixture-pcb",
          documentUuid: pcb.uuid,
          documentType: pcb.type,
        },
      },
    });
    expect(outcome.attempts).toEqual([
      {
        priority: 1,
        channel: "bridge",
        ok: false,
        detail: expect.stringMatching(/^NOT_CONNECTED:/),
        exitCode: 2,
      },
      { priority: 2, channel: "cdp", ok: true },
    ]);
    expect(f.checkedRequestTrace()).toEqual([
      `GET ${bridgeHealthUrl}`,
      `GET http://${endpoint}/json/version`,
      `GET http://${endpoint}/json/list`,
    ]);
    expect(f.connect.mock.calls.map(([url]) => url)).toEqual([
      page("empty").webSocketDebuggerUrl,
      page("pcb").webSocketDebuggerUrl,
    ]);
    const documentProbe = expect.stringContaining("getCurrentDocumentInfo()");
    expect(f.evaluations).toEqual([
      { sessionEpoch: "fixture-empty", expression: documentProbe },
      { sessionEpoch: "fixture-pcb", expression: documentProbe },
      { sessionEpoch: "fixture-pcb", expression: expect.stringContaining(NET_NAMES_JS) },
      { sessionEpoch: "fixture-pcb", expression: documentProbe },
    ]);
    expect(f.expressions[3]).toBe(f.expressions[1]);
    expect(f.expressions.filter((expression) => expression.includes(NET_NAMES_JS))).toHaveLength(1);
    expect(f.close.mock.calls).toEqual([["empty"], ["pcb"]]);
  } finally {
    f.restore();
  }
});

test.each([
  {
    label: "disconnected health with a pinned target",
    health: () => Response.json(disconnectedHealth),
    target: bridgeTarget,
    error: { code: "TARGET_CHANGED", exitCode: 3 },
  },
  {
    label: "inconsistent window availability",
    health: () => Response.json({ ...disconnectedHealth, edaWindowCount: 1 }),
    error: {
      code: "BRIDGE_DISCOVERY_INCOMPLETE",
      exitCode: 4,
      details: { unresolved: [{ port: bridgePort, reasonCode: "PROTOCOL" }] },
    },
  },
  {
    label: "health authentication failure",
    health: () => new Response(null, { status: 401 }),
    error: {
      code: "BRIDGE_DISCOVERY_INCOMPLETE",
      exitCode: 4,
      details: { unresolved: [{ port: bridgePort, reasonCode: "BRIDGE_UNAUTHORIZED" }] },
    },
  },
])("$label forbids CDP discovery and socket use", async ({ health, target, error }) => {
  const { f, run } = routedFixture(health());
  try {
    await expect(run(target)).rejects.toMatchObject(error);
    expect(f.checkedRequestTrace()).toEqual([`GET ${bridgeHealthUrl}`]);
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.evaluations).toEqual([]);
    expect(f.close).not.toHaveBeenCalled();
  } finally {
    f.restore();
  }
});

test("a disconnected Bridge does not hide an unauthorized sibling in the configured scan", async () => {
  const { f, run } = routedFixture(
    Response.json(disconnectedHealth),
    new Response(null, { status: 401 }),
  );
  try {
    await expect(run()).rejects.toMatchObject({
      code: "BRIDGE_DISCOVERY_INCOMPLETE",
      details: { unresolved: [{ port: siblingBridgePort, reasonCode: "BRIDGE_UNAUTHORIZED" }] },
    });
    expect(f.checkedRequestTrace().sort()).toEqual(
      [`GET ${bridgeHealthUrl}`, `GET ${siblingBridgeHealthUrl}`].sort(),
    );
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.evaluations).toEqual([]);
  } finally {
    f.restore();
  }
});

test.each([
  { label: "no rows", rows: [], code: "CDP_NO_PAGE", match: undefined },
  { label: "not an inventory", rows: null, code: "CDP_TARGET_LIST_INCOMPLETE", match: undefined },
  {
    label: "malformed sibling",
    rows: [page("a"), null],
    code: "CDP_TARGET_LIST_INCOMPLETE",
    match: undefined,
  },
  {
    label: "duplicate page",
    rows: [page("a"), page("a")],
    code: "CDP_TARGET_LIST_INCOMPLETE",
    match: undefined,
  },
  {
    label: "indeterminate match",
    rows: [page("a"), { ...page("b", "Other"), url: undefined }],
    code: "CDP_TARGET_LIST_INCOMPLETE",
    match: "Board",
  },
  {
    label: "disagreeing sibling socket",
    rows: [
      page("a"),
      { ...page("b"), webSocketDebuggerUrl: `ws://127.0.0.1:${port + 1}/devtools/page/b` },
    ],
    code: "TARGET_CHANGED",
    match: undefined,
  },
])("$label cannot connect a CDP page", async ({ rows, code, match }) => {
  const f = fixture(rows);
  try {
    await expect(f.channel.evalApi(DOC_PROBE_JS, { match })).rejects.toMatchObject({ code });
    expect(f.connect).not.toHaveBeenCalled();
  } finally {
    f.restore();
  }
});

test.each(["/json/version", "/json/list"] as const)(
  "CDP discovery refuses a redirect from %s",
  async (path) => {
    const f = fixture([page("a")], {}, browserSocket, path);
    try {
      const error = await f.channel.evalApi(DOC_PROBE_JS).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "CDP_REDIRECT_REFUSED" });
      expect(JSON.stringify(error)).not.toContain("other.invalid");
      expect(f.fetch.mock.calls.map(([url]) => String(url))).toEqual(
        path === "/json/version"
          ? [`http://${endpoint}${path}`]
          : [`http://${endpoint}/json/version`, `http://${endpoint}${path}`],
      );
      expect(f.connect).not.toHaveBeenCalled();
    } finally {
      f.restore();
    }
  },
);

test("a mismatched browser route stops before list and socket use", async () => {
  const f = fixture([page("a")], {}, `ws://127.0.0.1:${port + 1}/devtools/browser/fixture-browser`);
  try {
    await expect(f.channel.evalApi(DOC_PROBE_JS)).rejects.toMatchObject({ code: "TARGET_CHANGED" });
    expect(f.connect).not.toHaveBeenCalled();
    expect(f.fetch.mock.calls.map(([url]) => String(url))).toEqual([
      `http://${endpoint}/json/version`,
    ]);
  } finally {
    f.restore();
  }
});

test("a verified empty page is excluded for PCB reads, not confused with an unreadable sibling", async () => {
  const f = fixture([page("empty"), page("pcb")], {
    empty: [byValue(null)],
    pcb: [byValue(pcb), byValue(names), byValue(pcb)],
  });
  try {
    const result = await f.channel.evalApiWithReceipt(NET_NAMES_JS, { docTypes: [3] });
    expect(result).toMatchObject({
      result: names,
      operation: {
        execution: "completed",
        target: { transportTargetId: "pcb", documentUuid: pcb.uuid, documentType: 3 },
      },
    });
    expect(f.probeCounts).toEqual({ empty: 1, pcb: 3 });
    expect(f.expressions[0]).toContain("if(d===null) return null;");
    expect(
      f.expressions.filter((expression) => expression.includes("getAllNetsName")),
    ).toHaveLength(1);
    expect(f.close).toHaveBeenCalledTimes(2);
  } finally {
    f.restore();
  }
});

test("an unreadable sibling stops even after a matching PCB was observed", async () => {
  const f = fixture([page("pcb"), page("unreadable")], {
    pcb: [byValue(pcb)],
    unreadable: [byValue({ type: 3 })],
  });
  try {
    await expect(f.channel.evalApi(NET_NAMES_JS, { docTypes: [3] })).rejects.toMatchObject({
      code: "TARGET_IDENTITY_INSUFFICIENT",
      details: { reasonCode: "identity_incomplete" },
    });
    expect(f.probeCounts).toEqual({ pcb: 1, unreadable: 1 });
    expect(f.expressions.some((expression) => expression.includes("getAllNetsName"))).toBe(false);
    expect(f.close).toHaveBeenCalledTimes(2);
  } finally {
    f.restore();
  }
});

test.each([
  {
    label: "another valid document",
    readback: { type: 3, uuid: "other" },
    code: "TARGET_CHANGED",
    execution: "failed",
  },
  { label: "an empty document", readback: null, code: "TARGET_CHANGED", execution: "failed" },
  {
    label: "malformed document",
    readback: { type: 3 },
    code: "OPERATION_UNKNOWN",
    execution: "unknown",
  },
])(
  "$label at recheck discards the CDP net sample without retry",
  async ({ readback, code, execution }) => {
    const f = fixture([page("pcb")], { pcb: [byValue(pcb), byValue(names), byValue(readback)] });
    try {
      await expect(f.channel.evalApi(NET_NAMES_JS, { docTypes: [3] })).rejects.toMatchObject({
        code,
        details: { execution, retrySafe: false, target: { documentUuid: pcb.uuid } },
      });
      expect(f.probeCounts).toEqual({ pcb: 3 });
      expect(f.connect).toHaveBeenCalledTimes(1);
      expect(f.close).toHaveBeenCalledTimes(1);
    } finally {
      f.restore();
    }
  },
);

test.each([
  {
    phase: "candidate-probe",
    calls: ["DOC_PROBE"],
    code: "NOT_STARTED",
    execution: "not_started",
  },
  {
    phase: "net-names-sample",
    calls: ["DOC_PROBE", "NET_NAMES"],
    code: "OPERATION_UNKNOWN",
    execution: "unknown",
  },
  {
    phase: "document-recheck",
    calls: ["DOC_PROBE", "NET_NAMES", "DOC_PROBE"],
    code: "OPERATION_UNKNOWN",
    execution: "unknown",
  },
])("cancelling at $phase yields $code without another sample", async (testCase) => {
  const { phase, calls, code, execution } = testCase;
  const caller = new AbortController();
  const entered = deferred<MockCall>();
  const release = deferred<void>();
  const requestId = calls.length;
  const operationId = `fixture-cancel-${phase}`;
  const values = [byValue(pcb), byValue(names), byValue(pcb)];
  const replies: MockReply[] = [...values];
  const gatedReply = values[requestId - 1];
  replies[requestId - 1] = async (call) => {
    entered.resolve(call);
    await release.promise;
    // Let the candidate probe return valid data despite cancellation. For the
    // later calls, model losing the local response, not stopping a remote read.
    if (phase !== "candidate-probe" && call.signal?.aborted) {
      throw new CdpDispatchError(
        "unknown",
        call.requestId,
        call.sessionEpoch,
        new ToolError("CANCELLED", "Synthetic local cancellation"),
      );
    }
    return gatedReply;
  };

  const f = fixture([page("pcb")], { pcb: replies });
  const read = f.channel.evalApiWithReceipt(NET_NAMES_JS, {
    docTypes: [3],
    operationId,
    signal: caller.signal,
  });
  try {
    const call = await Promise.race([
      entered.promise,
      read.then(() => {
        throw new Error(`Read completed before the ${phase} gate`);
      }),
    ]);
    expect(call.signal?.aborted).toBe(false);
    caller.abort();
    expect(call.signal?.reason).toBe(caller.signal.reason);
    release.resolve();

    const error = await read.then(
      () => {
        throw new Error("Cancelled CDP read surfaced a result");
      },
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({
      code,
      details: {
        errorCode: code,
        execution,
        operationId,
        retrySafe: false,
        target: {
          channel: "cdp",
          transportTargetId: "pcb",
          sessionEpoch: "fixture-pcb",
          documentUuid: pcb.uuid,
          documentType: pcb.type,
        },
      },
    });
    expect(error).not.toHaveProperty("result");
    expect(error).not.toHaveProperty("details.result");
    if (execution === "unknown") {
      expect(error).toMatchObject({
        cause: { code: "CANCELLED", dispatch: "unknown", requestId, sessionEpoch: "fixture-pcb" },
        details: { recovery: ["readback"] },
      });
    }
    expect(f.expressions).toEqual(
      calls.map((call) =>
        expect.stringContaining(call === "NET_NAMES" ? NET_NAMES_JS : "getCurrentDocumentInfo()"),
      ),
    );
    expect(f.probeCounts).toEqual({ pcb: calls.length });
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(f.close).toHaveBeenCalledTimes(1);
  } finally {
    caller.abort();
    release.resolve();
    await read.catch(() => undefined);
    f.restore();
  }
});
