import { afterEach, expect, test, vi } from "vite-plus/test";

import { operationStatus, windows } from "../../../src/bridge/client.ts";
import { BRIDGE_TOKEN_HEADER, type OperationRecord } from "../../../src/bridge/protocol.ts";

const ref = { operationId: "status-test", serverInstanceId: "original-instance" };
const running: OperationRecord = {
  operationId: ref.operationId,
  operationKind: "fixed_editor_read",
  normalizedArgsHash: "a".repeat(64),
  target: {
    channel: "bridge",
    serverInstanceId: ref.serverInstanceId,
    sessionEpoch: "epoch",
    transportTargetId: "window",
  },
  deadlineAt: 2_000,
  execution: "running",
  retrySafe: false,
  recovery: ["status", "wait"],
};
const unknown = { ...running, execution: "unknown", errorCode: "WAIT_DEADLINE_EXCEEDED" };
const completed = {
  ...running,
  execution: "completed",
  settledAt: 1_500,
  receiptTrust: "legacy_socket",
  recovery: undefined,
};
const failed = { ...completed, execution: "failed", errorCode: "EDITOR_READ_FAILED" };

function stubStatus(body: unknown, status = 200) {
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetchMock);
  return () => {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0];
    const url = new URL(String(input));
    expect(url.origin).toBe("http://127.0.0.1:49620");
    expect(url.pathname).toBe(`/operation-status/${ref.operationId}`);
    expect(url.searchParams.get("serverInstanceId")).toBe(ref.serverInstanceId);
    expect(init?.method).toBe("GET");
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get(BRIDGE_TOKEN_HEADER)).toBe("mock-token");
  };
}

const readStatus = () => operationStatus(49620, ref, { token: "mock-token" });
afterEach(() => {
  vi.unstubAllGlobals();
});

test("Bridge window-list diagnostics keep status and length without echoing non-JSON", async () => {
  const body = "synthetic body fragment — not JSON";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(body, { status: 502 })),
  );
  await expect(windows(49620, { token: "mock-token" })).rejects.toMatchObject({
    code: "PROTOCOL",
    message: `响应不是 JSON（HTTP 502，${Buffer.byteLength(body, "utf8")} 字节）`,
  });
});

test("unauthorized Bridge response classification does not depend on JSON", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("synthetic gateway diagnostic", { status: 401 })),
  );
  await expect(windows(49620, { token: "mock-token" })).rejects.toMatchObject({
    code: "BRIDGE_UNAUTHORIZED",
  });
});

test.each([
  ["running without a payload", { operation: running, receiptAvailability: "not_settled" }],
  ["unknown without a payload", { operation: unknown, receiptAvailability: "not_settled" }],
  [
    "completion with a stored null result",
    {
      operation: completed,
      receiptAvailability: "stored",
      receipt: { result: null },
    },
  ],
  [
    "failure with a stored error",
    {
      operation: failed,
      receiptAvailability: "stored",
      receipt: { error: "Editor read failed" },
    },
  ],
  [
    "completion without a stored payload",
    { operation: completed, receiptAvailability: "not_stored" },
  ],
  ["failure without a stored payload", { operation: failed, receiptAvailability: "not_stored" }],
] as const)("returns %s", async (_name, body) => {
  const verifyRequest = stubStatus(body);
  expect(await readStatus()).toStrictEqual(JSON.parse(JSON.stringify(body)));
  verifyRequest();
});

const stored = { operation: completed, receiptAvailability: "stored", receipt: { result: null } };
const notStored = { operation: completed, receiptAvailability: "not_stored" };
const notSettled = { operation: running, receiptAvailability: "not_settled" };

test.each([
  ["legacy reply with a payload", { ...stored, receiptAvailability: undefined }],
  ["legacy reply without a payload", { operation: running }],
  ["unknown availability", { ...stored, receiptAvailability: "maybe" }],
  ["null availability", { ...stored, receiptAvailability: null }],
  ["stored payload missing", { ...stored, receipt: undefined }],
  ["stored receipt itself is null", { ...stored, receipt: null }],
  ["stored receipt is an array", { ...stored, receipt: [] }],
  ["stored receipt has no result or error", { ...stored, receipt: {} }],
  [
    "stored completion carries an error instead of a result",
    { ...stored, receipt: { error: "no result" } },
  ],
  [
    "stored completion carries both fields",
    { ...stored, receipt: { result: null, error: "conflict" } },
  ],
  ["stored failure carries a result", { ...stored, operation: failed }],
  [
    "stored failure carries a non-string error",
    { ...stored, operation: failed, receipt: { error: null } },
  ],
  [
    "stored failure carries both fields",
    { ...stored, operation: failed, receipt: { error: "conflict", result: null } },
  ],
  ["not_stored nevertheless carries a payload", { ...notStored, receipt: { result: null } }],
  ["not_settled nevertheless carries a payload", { ...notSettled, receipt: null }],
  ["unknown marked as stored", { ...stored, operation: unknown }],
  ["running marked as not_stored", { ...notStored, operation: running }],
  ["completed marked as not_settled", { ...notSettled, operation: completed }],
  [
    "completion lacks the settlement timestamp",
    { ...notStored, operation: { ...completed, settledAt: undefined } },
  ],
  [
    "completion has a non-numeric settlement timestamp",
    { ...stored, operation: { ...completed, settledAt: "1500" } },
  ],
  [
    "completion lacks legacy receipt correlation",
    { ...notStored, operation: { ...completed, receiptTrust: undefined } },
  ],
  [
    "unknown carries a settlement timestamp",
    { ...notSettled, operation: { ...unknown, settledAt: 1_500 } },
  ],
  [
    "running claims a trusted receipt",
    { ...notSettled, operation: { ...running, receiptTrust: "legacy_socket" } },
  ],
  [
    "completed operation has an error code",
    { ...stored, operation: { ...completed, errorCode: "EDITOR_READ_FAILED" } },
  ],
  ["unknown state enum member", { ...notSettled, operation: { ...running, execution: "done" } }],
  ["non-bridge read state", { ...notSettled, operation: { ...running, execution: "cancelled" } }],
  [
    "response claims redispatch is safe",
    { ...notSettled, operation: { ...running, retrySafe: true } },
  ],
  ["wrong operation ID", { ...stored, operation: { ...completed, operationId: "other" } }],
  [
    "unbound window ID",
    {
      ...notStored,
      operation: { ...completed, target: { ...completed.target, transportTargetId: undefined } },
    },
  ],
  [
    "unbound epoch",
    {
      ...notStored,
      operation: { ...completed, target: { ...completed.target, sessionEpoch: undefined } },
    },
  ],
  [
    "missing input hash",
    { ...notStored, operation: { ...completed, normalizedArgsHash: undefined } },
  ],
  [
    "incomplete document reference",
    {
      ...notStored,
      operation: { ...completed, target: { ...completed.target, documentUuid: "doc-id" } },
    },
  ],
  [
    "wrong instance ID",
    {
      ...stored,
      operation: { ...completed, target: { ...completed.target, serverInstanceId: "other" } },
    },
  ],
] as const)("rejects %s without redispatch", async (_name, body) => {
  const verifyRequest = stubStatus(body);
  await expect(readStatus()).rejects.toMatchObject({
    code: "OPERATION_STATUS_UNAVAILABLE",
    exitCode: 4,
  });
  verifyRequest();
});

test("a status envelope cannot prescribe an action or add target fields", async () => {
  const verifyRequest = stubStatus({
    ...notSettled,
    operation: {
      ...running,
      recovery: ["readback", "redispatch"],
      target: { ...running.target, suggestedSource: "marker" },
      marker: true,
    },
  });
  const status = await readStatus();
  expect(status.operation.recovery).toStrictEqual(["status"]);
  expect(status.operation).not.toHaveProperty("marker");
  expect(status.operation.target).not.toHaveProperty("suggestedSource");
  verifyRequest();
});

test("a server fault does not prove a record absent", async () => {
  const verifyRequest = stubStatus({ errorCode: "OPERATION_NOT_FOUND" }, 500);
  await expect(readStatus()).rejects.toMatchObject({ code: "OPERATION_STATUS_UNAVAILABLE" });
  verifyRequest();
});

test.each([
  [404, "OPERATION_NOT_FOUND"],
  [404, "OPERATION_EXPIRED"],
  [409, "OPERATION_STATUS_UNAVAILABLE"],
] as const)("preserves HTTP %i %s without redispatch", async (status, errorCode) => {
  const verifyRequest = stubStatus({ errorCode }, status);
  await expect(readStatus()).rejects.toMatchObject({ code: errorCode });
  verifyRequest();
});
