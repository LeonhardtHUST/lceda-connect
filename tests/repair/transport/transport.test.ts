import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { test } from "vite-plus/test";

import { runBridgeClientCommand } from "../../../src/bridge/cli.ts";
import { BridgeClient, executeWithReceipt, operationStatus } from "../../../src/bridge/client.ts";
import { createMemoryIo } from "../../../src/core/io.ts";
import {
  BRIDGE_SERVICE_ID,
  OPERATION_DETAIL_TTL_MS,
  admitWrite,
  argsHash,
  compactWriteJournal,
  getWriteStatus,
  isFixedEditorRead,
  markWriteUncertain,
  settleWrite,
  type BridgeWindowInfo,
  type OperationRecord,
  type TransportTargetRef,
  type WriteBinding,
} from "../../../src/bridge/protocol.ts";
import { evaluateInContext, planEval } from "../../../src/cdp/eval.ts";
import type { CdpSession } from "../../../src/cdp/session.ts";
import { UI_SHELL_MARKERS } from "../../../src/cdp/uiShell.ts";
import { pickPage } from "../../../src/cdp/pickPage.ts";
import {
  ChannelError,
  DefaultBridgeChannel,
  EdaVerbError,
  runRouted,
} from "../../../src/eda/exec.ts";
import {
  BOARD_OBSERVE_JS,
  BOARD_READ_JS_V2,
  BOARD_READ_JS_V2_SNAPSHOT,
  DOC_PROBE_JS,
} from "../../../src/eda/payloads.ts";

const binding: WriteBinding = {
  operationId: "op-one",
  operationKind: "synthetic",
  normalizedArgsHash: argsHash("normalized arguments"),
  executorOrigin: "synthetic-executor",
  target: {
    channel: "bridge",
    serverInstanceId: "instance-1",
    sessionEpoch: "session-1",
    transportTargetId: "target-a",
    projectUuid: "project",
    documentUuid: "doc",
    documentType: 3,
    boardUuid: "pcb",
  },
};

test("journal recovery preserves unresolved document leases across epochs, entry points and transports", () => {
  const active = admitWrite([], binding, 100, 0);
  const recovered = markWriteUncertain(structuredClone(active));
  const lease = getWriteStatus(recovered, binding.operationId);
  assert.equal(lease.execution, "unknown");
  assert.equal(lease.retrySafe, false);
  assert.deepEqual(lease.target, binding.target);
  assert.equal(lease.deadlineAt, 100);
  const other: WriteBinding = {
    ...binding,
    operationId: "op-two",
    operationKind: "other",
    target: {
      ...binding.target,
      channel: "cdp",
      serverInstanceId: "instance-2",
      sessionEpoch: "session-2",
      transportTargetId: "target-b",
    },
  };
  assert.throws(
    () =>
      admitWrite(
        compactWriteJournal(recovered, 10 * OPERATION_DETAIL_TTL_MS),
        other,
        10 * OPERATION_DETAIL_TTL_MS + 10,
        10 * OPERATION_DETAIL_TTL_MS,
      ),
    /DOCUMENT_WRITE_LEASE_HELD/,
  );
  assert.throws(() => admitWrite(null, other, 110, 101), /OPERATION_STATUS_UNAVAILABLE/);
  assert.throws(() => getWriteStatus(null, binding.operationId), /OPERATION_STATUS_UNAVAILABLE/);
  assert.throws(() => getWriteStatus(recovered, "never-recorded"), /OPERATION_NOT_FOUND/);
});

test("wait expiry is not cancellation; late terminal evidence must match the original binding", () => {
  const expired = markWriteUncertain(admitWrite([], binding, 100, 0), binding.operationId);
  assert.deepEqual(
    settleWrite(
      expired,
      { binding, execution: "cancelled", quiescent: false },
      binding.executorOrigin,
      150,
    ),
    expired,
  );
  const wrongEpoch = { ...binding, target: { ...binding.target, sessionEpoch: "different" } };
  assert.deepEqual(
    settleWrite(
      expired,
      { binding: wrongEpoch, execution: "completed", quiescent: true },
      binding.executorOrigin,
      151,
    ),
    expired,
  );
  assert.deepEqual(
    settleWrite(
      expired,
      { binding, execution: "completed", quiescent: true },
      "different origin",
      151,
    ),
    expired,
  );
  const terminal = settleWrite(
    expired,
    { binding, execution: "completed", quiescent: true },
    binding.executorOrigin,
    151,
  );
  assert.equal(getWriteStatus(terminal, binding.operationId).execution, "completed");
  assert.equal(
    getWriteStatus(
      settleWrite(
        expired,
        { binding, execution: "cancelled", quiescent: true },
        binding.executorOrigin,
        152,
      ),
      binding.operationId,
    ).execution,
    "cancelled",
  );
  assert.deepEqual(
    settleWrite(
      terminal,
      { binding, execution: "cancelled", quiescent: true },
      binding.executorOrigin,
      155,
    ),
    terminal,
  );
  const another = { ...binding, operationId: "op-next" };
  assert.equal(admitWrite(terminal, another, 300, 200).length, 2);
  assert.equal(
    getWriteStatus(
      compactWriteJournal(terminal, OPERATION_DETAIL_TTL_MS + 150),
      binding.operationId,
    ).execution,
    "completed",
  );
  const tombstone = compactWriteJournal(terminal, OPERATION_DETAIL_TTL_MS + 151);
  assert.throws(() => getWriteStatus(tombstone, binding.operationId), /OPERATION_EXPIRED/);
  assert.throws(() => admitWrite(tombstone, binding, 300, 200), /OPERATION_EXPIRED/);
  assert.throws(
    () => admitWrite(tombstone, { ...binding, operationKind: "different" }, 300, 200),
    /OPERATION_BINDING_CONFLICT/,
  );
  assert.deepEqual(
    settleWrite(
      tombstone,
      { binding, execution: "completed", quiescent: true },
      binding.executorOrigin,
      155,
    ),
    tombstone,
  );
});

test("positive bridge fixed read carries the original target, ID, and remaining deadline; status is GET", async () => {
  const original = globalThis.fetch;
  const target = {
    channel: "bridge",
    serverInstanceId: "server",
    sessionEpoch: "epoch",
    transportTargetId: "window",
  } as const;
  let operation: unknown;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(`${init?.method} ${url.pathname}`);
    if (url.pathname === "/execute") {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.operationId, "positive-read");
      assert.equal(body.windowId, target.transportTargetId);
      assert.equal(body.serverInstanceId, target.serverInstanceId);
      assert.equal(body.sessionEpoch, target.sessionEpoch);
      assert.ok(body.remainingMs > 30_000 && body.remainingMs <= 45_000);
      operation = {
        operationId: body.operationId,
        operationKind: "fixed_editor_read",
        normalizedArgsHash: argsHash(DOC_PROBE_JS),
        target,
        deadlineAt: Date.now() + body.remainingMs,
        execution: "completed",
        retrySafe: false,
        settledAt: Date.now(),
        receiptTrust: "legacy_socket",
      };
      return Response.json({ success: true, operation, result: { type: 3, uuid: "doc" } });
    }
    assert.equal(url.searchParams.get("serverInstanceId"), target.serverInstanceId);
    return Response.json({
      operation,
      receiptAvailability: "stored",
      receipt: { result: { type: 3, uuid: "doc" } },
    });
  };
  try {
    const reply = await executeWithReceipt(49620, DOC_PROBE_JS, {
      target,
      token: "mock",
      operationId: "positive-read",
      timeoutMs: 45_000,
    });
    assert.deepEqual(reply.result, { type: 3, uuid: "doc" });
    const status = await operationStatus(
      49620,
      { operationId: "positive-read", serverInstanceId: "server" },
      { token: "mock" },
    );
    assert.deepEqual(status.operation, operation);
    assert.equal(status.receiptAvailability, "stored");
    assert.deepEqual(status.receipt, { result: { type: 3, uuid: "doc" } });
    assert.deepEqual(calls, ["POST /execute", "GET /operation-status/positive-read"]);
  } finally {
    globalThis.fetch = original;
  }
});

type BridgeReadRequest = {
  code: string;
  operationId: string;
  serverInstanceId: string;
  windowId: string;
  sessionEpoch: string;
  documentUuid?: string;
  documentType?: number;
};

const emptyWindow = {
  windowId: "empty",
  sessionEpoch: "empty-epoch",
  connected: true,
  active: true,
};
const pcbWindow = { windowId: "pcb", sessionEpoch: "pcb-epoch", connected: true, active: false };
const instance = "synthetic-instance";

function readReceipt(request: BridgeReadRequest): OperationRecord {
  return {
    operationId: request.operationId,
    operationKind: "fixed_editor_read",
    normalizedArgsHash: argsHash(request.code),
    target: {
      channel: "bridge",
      serverInstanceId: instance,
      transportTargetId: request.windowId,
      sessionEpoch: request.sessionEpoch,
      documentUuid: request.documentUuid,
      documentType: request.documentType,
    },
    deadlineAt: Date.now() + 1_000,
    execution: "completed",
    retrySafe: false,
    receiptTrust: "legacy_socket",
  };
}

async function withSyntheticBridge(
  windows: (Omit<BridgeWindowInfo, "sessionEpoch"> & { sessionEpoch?: unknown })[],
  reply: (request: BridgeReadRequest, operation: OperationRecord) => Response,
  verify: (
    run: (selection?: {
      windowId?: string;
      target?: TransportTargetRef;
      docProbe?: boolean;
    }) => ReturnType<typeof runRouted>,
    calls: BridgeReadRequest[],
  ) => Promise<void>,
  listing?: {
    status?: number;
    count?: number;
    instanceId?: string | null;
    changeAfterProbe?: boolean;
  },
): Promise<void> {
  const original = globalThis.fetch;
  const port = 49620;
  const calls: BridgeReadRequest[] = [];
  let fallback = 0;
  globalThis.fetch = async (input, init) => {
    assert.ok(typeof input === "string");
    const url = new URL(input);
    assert.equal(url.port, String(port));
    switch (`${init?.method} ${url.pathname}`) {
      case "GET /health":
        return Response.json({
          service: BRIDGE_SERVICE_ID,
          edaConnected: true,
          serverInstanceId:
            listing?.changeAfterProbe && calls.length > 0 ? "replacement-after-probe" : instance,
          documentWriteCapability: "restricted",
        });
      case "GET /eda-windows":
        return Response.json(
          {
            windows,
            activeWindowId: windows.find(({ active }) => active === true)?.windowId ?? null,
            count: listing?.count ?? windows.length,
            serverInstanceId:
              listing?.instanceId === null ? undefined : (listing?.instanceId ?? instance),
          },
          { status: listing?.status ?? 200 },
        );
      case "POST /execute": {
        assert.ok(typeof init?.body === "string");
        const request = JSON.parse(init.body) as BridgeReadRequest;
        calls.push(request);
        const window = windows.find(({ windowId }) => windowId === request.windowId);
        assert.ok(window, "expected an explicitly selected window");
        assert.equal(request.serverInstanceId, instance);
        assert.ok(request.sessionEpoch);
        assert.equal(request.sessionEpoch, window.sessionEpoch);
        return reply(request, readReceipt(request));
      }
      default:
        return assert.fail("unexpected bridge request");
    }
  };
  try {
    await verify(
      ({ windowId, target, docProbe = true } = {}) =>
        runRouted(
          docProbe ? "read_board_state" : "doc_info",
          {
            code: docProbe ? BOARD_OBSERVE_JS : DOC_PROBE_JS,
            operationId: "routed-board-read",
            windowId,
            target,
          },
          {
            routes: [
              { channel: "bridge", priority: 1 },
              { channel: "cdp", priority: 2 },
            ],
            bridge: new DefaultBridgeChannel({ portFirst: port, portLast: port }),
            cdp: {
              evalApi: async () => {
                fallback++;
                return assert.fail("unexpected CDP fallback");
              },
            },
          },
        ),
      calls,
    );
    assert.equal(fallback, 0);
  } finally {
    globalThis.fetch = original;
  }
}

const pcbDocument = { type: 3, uuid: "synthetic-pcb" };

function documentReply(request: BridgeReadRequest, operation: OperationRecord): Response {
  assert.equal(request.code, DOC_PROBE_JS);
  return Response.json({
    success: true,
    operation,
    result: request.windowId === emptyWindow.windowId ? null : pcbDocument,
  });
}

test("discovered Bridge identity survives routed, SDK and CLI fixed reads", async () => {
  await withSyntheticBridge([pcbWindow], documentReply, async (run, calls) => {
    const routed = await run({ docProbe: false });
    assert.deepEqual(routed.result, pcbDocument);
    const sdk = await BridgeClient.discover({ portFirst: 49620, portLast: 49620 });
    assert.ok(sdk);
    assert.deepEqual(await sdk.execute(DOC_PROBE_JS), pcbDocument);
    await assert.rejects(
      sdk.execute(DOC_PROBE_JS, { expectedServerInstanceId: "different-instance" }),
      { code: "TARGET_CHANGED" },
    );
    const io = createMemoryIo();
    assert.equal(
      await runBridgeClientCommand(["exec", "--port", "49620", "--code", DOC_PROBE_JS], io, {}),
      0,
    );
    assert.deepEqual(JSON.parse(io.lines.join("\n")).result, pcbDocument);
    assert.equal(calls.length, 3);
    assert.ok(
      calls.every(
        (call) =>
          call.serverInstanceId === instance && call.sessionEpoch === pcbWindow.sessionEpoch,
      ),
    );
  });
});

for (const [listingInstance, code] of [
  ["different-instance", "TARGET_CHANGED"],
  [null, "TARGET_IDENTITY_INSUFFICIENT"],
] as const) {
  test(`Bridge discovery rejects ${listingInstance ?? "missing instance"} before any dispatch or fallback`, async () => {
    await withSyntheticBridge(
      [pcbWindow],
      () => assert.fail("unexpected dispatch"),
      async (run, calls) => {
        await assert.rejects(run(), { code });
        await assert.rejects(run({ docProbe: false }), { code });
        const sdk = await BridgeClient.discover({ portFirst: 49620, portLast: 49620 });
        assert.ok(sdk);
        await assert.rejects(sdk.execute(DOC_PROBE_JS), { code });
        const io = createMemoryIo();
        assert.notEqual(
          await runBridgeClientCommand(["exec", "--port", "49620", "--code", DOC_PROBE_JS], io, {}),
          0,
        );
        assert.equal(calls.length, 0);
      },
      { instanceId: listingInstance },
    );
  });
}

test("a correlated empty Bridge window does not block the only PCB; the read pins its document", async () => {
  const result = { reader_id: "BOARD_OBSERVE_JS@v1", doc_type: 3 };
  await withSyntheticBridge(
    [emptyWindow, pcbWindow],
    (request, operation) =>
      request.code === DOC_PROBE_JS
        ? documentReply(request, operation)
        : Response.json({ success: true, operation, result }),
    async (run, calls) => {
      const outcome = await run();
      assert.equal(outcome.channel, "bridge");
      assert.deepEqual(outcome.result, result);
      assert.deepEqual(
        calls.map(({ windowId, code }) => [windowId, code]),
        [
          ["empty", DOC_PROBE_JS],
          ["pcb", DOC_PROBE_JS],
          ["pcb", BOARD_OBSERVE_JS],
        ],
      );
      const read = calls[2];
      assert.equal(read.operationId, "routed-board-read");
      assert.equal(read.documentUuid, pcbDocument.uuid);
      assert.equal(read.documentType, pcbDocument.type);
    },
  );
});

const schematicWindow = { ...emptyWindow, windowId: "schematic", sessionEpoch: "schematic-epoch" };
const schematicDocument = { type: 1, uuid: "synthetic-schematic" };

test.each([
  ["non-PCB sibling missing UUID", { type: 1 }, "identity_incomplete"],
  ["non-PCB sibling with blank UUID", { type: 1, uuid: "" }, "identity_incomplete"],
  ["non-PCB sibling with nonstring UUID", { type: 1, uuid: 123 }, "malformed_result"],
  ["non-PCB sibling with overlong UUID", { type: 1, uuid: "s".repeat(129) }, "malformed_result"],
  [
    "non-PCB sibling with a control in its UUID",
    { type: 1, uuid: "sch\u0000id" },
    "malformed_result",
  ],
  ["PCB with whitespace-only UUID", { type: 3, uuid: " \t\n" }, "identity_incomplete"],
] as const)(
  "Bridge document classification rejects a %s before board dispatch",
  async (_label, malformedDocument, reasonCode) => {
    const pcbIsMalformed = malformedDocument.type === 3;
    const [valid, malformed] = pcbIsMalformed
      ? [schematicWindow, pcbWindow]
      : [pcbWindow, schematicWindow];
    const validDocument = pcbIsMalformed ? schematicDocument : pcbDocument;
    await withSyntheticBridge(
      [valid, malformed],
      (request, operation) => {
        const result =
          request.code === DOC_PROBE_JS
            ? request.windowId === valid.windowId
              ? validDocument
              : malformedDocument
            : { reader_id: "BOARD_OBSERVE_JS@v1", doc_type: 3 };
        return Response.json({ success: true, operation, result });
      },
      async (run, calls) => {
        await assert.rejects(run(), {
          code: "TARGET_IDENTITY_INSUFFICIENT",
          exitCode: 3,
          details: { reasonCode },
        });
        assert.deepEqual(
          calls.map(({ windowId, code }) => [windowId, code]),
          [
            [valid.windowId, DOC_PROBE_JS],
            [malformed.windowId, DOC_PROBE_JS],
          ],
        );
      },
    );
  },
);

test.each([
  ["overlong UUID", "p".repeat(129)],
  ["UUID with a control", "pcb\u007fid"],
] as const)("a bound Bridge PCB with an invalid %s fails classification", async (_label, uuid) => {
  await withSyntheticBridge(
    [pcbWindow],
    (request, operation) => {
      assert.equal(request.code, DOC_PROBE_JS);
      return Response.json({ success: true, operation, result: { type: 3, uuid } });
    },
    async (run, calls) => {
      await assert.rejects(
        run({
          target: {
            channel: "bridge",
            serverInstanceId: instance,
            transportTargetId: pcbWindow.windowId,
            sessionEpoch: pcbWindow.sessionEpoch,
            documentUuid: pcbDocument.uuid,
            documentType: pcbDocument.type,
          },
        }),
        {
          code: "TARGET_IDENTITY_INSUFFICIENT",
          exitCode: 3,
          details: { reasonCode: "malformed_result" },
        },
      );
      assert.deepEqual(
        calls.map(({ windowId, code }) => [windowId, code]),
        [[pcbWindow.windowId, DOC_PROBE_JS]],
      );
    },
  );
});

test("Bridge excludes a valid non-PCB sibling and binds the PCB to its unmodified UUID", async () => {
  const documentUuid = ` ${"p".repeat(126)} `;
  const result = { reader_id: "BOARD_OBSERVE_JS@v1", doc_type: 3 };
  await withSyntheticBridge(
    [schematicWindow, pcbWindow],
    (request, operation) => {
      const document =
        request.windowId === schematicWindow.windowId
          ? schematicDocument
          : { ...pcbDocument, uuid: documentUuid };
      return Response.json({
        success: true,
        operation,
        result: request.code === DOC_PROBE_JS ? document : result,
      });
    },
    async (run, calls) => {
      const outcome = await run();
      assert.equal(outcome.channel, "bridge");
      assert.deepEqual(outcome.result, result);
      assert.deepEqual(
        calls.map(({ windowId, code }) => [windowId, code]),
        [
          [schematicWindow.windowId, DOC_PROBE_JS],
          [pcbWindow.windowId, DOC_PROBE_JS],
          [pcbWindow.windowId, BOARD_OBSERVE_JS],
        ],
      );
      assert.equal(calls[2].documentUuid, documentUuid);
      assert.equal(calls[2].documentType, pcbDocument.type);
    },
  );
});

test("losing the pinned Bridge after document probe stops before board dispatch", async () => {
  await withSyntheticBridge(
    [pcbWindow],
    documentReply,
    async (run, calls) => {
      await assert.rejects(run(), { code: "TARGET_CHANGED" });
      assert.deepEqual(
        calls.map(({ code }) => code),
        [DOC_PROBE_JS],
      );
    },
    { changeAfterProbe: true },
  );
});

test("Bridge replaced after final health gets only a bound request, never read substitution", async () => {
  let acceptedByFixture = 0;
  await withSyntheticBridge(
    [pcbWindow],
    (request, operation) => {
      if (request.code === DOC_PROBE_JS) {
        acceptedByFixture++;
        return documentReply(request, operation);
      }
      assert.equal(request.code, BOARD_OBSERVE_JS);
      assert.equal(request.documentUuid, pcbDocument.uuid);
      assert.equal(request.documentType, pcbDocument.type);
      // Mock pre-dispatch rejection at a replacement service. The fixture validates the
      // outbound binding; it does not model a real editor or execute the request.
      return Response.json({ success: false, errorCode: "TARGET_CHANGED" }, { status: 409 });
    },
    async (run, calls) => {
      await assert.rejects(run(), (error: unknown) => {
        assert.ok(error instanceof EdaVerbError);
        assert.equal(error.code, "TARGET_CHANGED");
        const details = error.details as { retrySafe: boolean; target: TransportTargetRef };
        assert.equal(details.retrySafe, false);
        assert.deepEqual(details.target, {
          channel: "bridge",
          serverInstanceId: instance,
          transportTargetId: pcbWindow.windowId,
          sessionEpoch: pcbWindow.sessionEpoch,
          documentUuid: pcbDocument.uuid,
          documentType: pcbDocument.type,
        });
        return true;
      });
      assert.deepEqual(
        calls.map(({ code }) => code),
        [DOC_PROBE_JS, BOARD_OBSERVE_JS],
      );
      assert.equal(acceptedByFixture, 1);
    },
  );
});

test("all correlated empty Bridge windows give scoped no-PCB evidence without dispatching a board read", async () => {
  await withSyntheticBridge(
    [emptyWindow, pcbWindow],
    (request, operation) => {
      assert.equal(request.code, DOC_PROBE_JS);
      return Response.json({ success: true, operation, result: null });
    },
    async (run, calls) => {
      await assert.rejects(run(), (error: unknown) => {
        assert.ok(error instanceof EdaVerbError);
        assert.equal(error.code, "BOARD_NOT_PCB");
        assert.equal(error.exitCode, 3);
        assert.deepEqual(error.details, {
          channel: "bridge",
          doc_type: null,
          documentProbes: calls.map((request) => ({
            operationId: request.operationId,
            target: {
              channel: "bridge",
              serverInstanceId: instance,
              transportTargetId: request.windowId,
              sessionEpoch: request.sessionEpoch,
            },
            result: null,
          })),
        });
        return true;
      });
      assert.deepEqual(
        calls.map(({ windowId }) => windowId),
        ["empty", "pcb"],
      );
    },
  );
});

test.each([
  ["missing result", { success: true }, {}, "OPERATION_UNKNOWN"],
  [
    "editor failure",
    { success: false },
    { execution: "failed", errorCode: "EDITOR_READ_FAILED" },
    "PROTOCOL",
  ],
] as const)(
  "a Bridge probe with %s cannot complete all-empty evidence",
  async (_label, body, patch, code) => {
    await withSyntheticBridge(
      [emptyWindow, pcbWindow],
      (request, operation) => {
        assert.equal(request.code, DOC_PROBE_JS);
        return request.windowId === emptyWindow.windowId
          ? Response.json({ success: true, operation, result: null })
          : Response.json({ ...body, operation: { ...operation, ...patch } });
      },
      async (run, calls) => {
        await assert.rejects(run(), { code });
        assert.deepEqual(
          calls.map(({ windowId, code }) => [windowId, code]),
          [
            [emptyWindow.windowId, DOC_PROBE_JS],
            [pcbWindow.windowId, DOC_PROBE_JS],
          ],
        );
      },
    );
  },
);

test("an explicit empty Bridge window does not select another PCB or replace a pinned document", async () => {
  await withSyntheticBridge([emptyWindow, pcbWindow], documentReply, async (run, calls) => {
    await assert.rejects(run({ windowId: "not-listed" }), { code: "NO_TARGET_WINDOW" });
    await assert.rejects(run({ windowId: "empty" }), { code: "BOARD_NOT_PCB" });
    await assert.rejects(
      run({
        target: {
          channel: "bridge",
          serverInstanceId: instance,
          transportTargetId: "empty",
          sessionEpoch: emptyWindow.sessionEpoch,
          documentUuid: pcbDocument.uuid,
          documentType: pcbDocument.type,
        },
      }),
      { code: "TARGET_CHANGED" },
    );
    assert.deepEqual(
      calls.map(({ windowId, code }) => [windowId, code]),
      [
        ["empty", DOC_PROBE_JS],
        ["empty", DOC_PROBE_JS],
      ],
    );
  });
});

test("multiple PCBs stay ambiguous even with a correlated empty candidate", async () => {
  await withSyntheticBridge(
    [emptyWindow, pcbWindow, { ...pcbWindow, windowId: "other-pcb", sessionEpoch: "other-epoch" }],
    documentReply,
    async (run, calls) => {
      await assert.rejects(run(), { code: "TARGET_AMBIGUOUS" });
      assert.deepEqual(
        calls.map(({ windowId, code }) => [windowId, code]),
        [
          ["empty", DOC_PROBE_JS],
          ["pcb", DOC_PROBE_JS],
          ["other-pcb", DOC_PROBE_JS],
        ],
      );
    },
  );
});

test.each([
  ["missing result", { success: true }, {}, "OPERATION_UNKNOWN"],
  ["string null", { success: true, result: "null" }, {}, "TARGET_IDENTITY_INSUFFICIENT"],
  ["PCB missing UUID", { success: true, result: { type: 3 } }, {}, "TARGET_IDENTITY_INSUFFICIENT"],
  [
    "noninteger document type",
    { success: true, result: { type: 1.5 } },
    {},
    "TARGET_IDENTITY_INSUFFICIENT",
  ],
  [
    "contradictory completion",
    { success: true, result: null },
    { errorCode: "EDITOR_READ_FAILED" },
    "OPERATION_UNKNOWN",
  ],
  ["failed probe", { success: false, result: null }, { execution: "failed" }, "PROTOCOL"],
  ["wait expired", { success: false, result: null }, { execution: "unknown" }, "OPERATION_UNKNOWN"],
  [
    "untrusted receipt",
    { success: true, result: null },
    { receiptTrust: undefined },
    "OPERATION_UNKNOWN",
  ],
  [
    "different epoch",
    { success: true, result: null },
    { sessionEpoch: "different-epoch" },
    "OPERATION_UNKNOWN",
  ],
] as const)(
  "a Bridge probe with %s blocks the board read and fallback",
  async (_label, body, patch, code) => {
    await withSyntheticBridge(
      [pcbWindow, emptyWindow],
      (request, operation) => {
        assert.equal(request.code, DOC_PROBE_JS);
        if (request.windowId === pcbWindow.windowId) return documentReply(request, operation);
        const { sessionEpoch, ...overrides } = patch as Partial<OperationRecord> & {
          sessionEpoch?: string;
        };
        return Response.json({
          ...body,
          operation: {
            ...operation,
            ...overrides,
            target: { ...operation.target, sessionEpoch: sessionEpoch ?? request.sessionEpoch },
          },
        });
      },
      async (run, calls) => {
        await assert.rejects(run(), { code });
        assert.deepEqual(
          calls.map(({ windowId, code }) => [windowId, code]),
          [
            ["pcb", DOC_PROBE_JS],
            ["empty", DOC_PROBE_JS],
          ],
        );
      },
    );
  },
);

test.each([undefined, 123, "opaque epoch"])(
  "an invalid Bridge epoch (%s) prevents selection",
  async (epoch) => {
    await withSyntheticBridge(
      [pcbWindow, { ...emptyWindow, sessionEpoch: epoch }],
      () => assert.fail("unbound candidates must not dispatch probes"),
      async (run, calls) => {
        await assert.rejects(run(), { code: "TARGET_IDENTITY_INSUFFICIENT" });
        assert.deepEqual(calls, []);
      },
    );
  },
);

test.each([
  { label: "inconsistent count", sibling: emptyWindow, listing: { count: 3 } },
  { label: "non-success HTTP", sibling: emptyWindow, listing: { status: 503 } },
  { label: "duplicate window", sibling: { ...emptyWindow, windowId: pcbWindow.windowId } },
  { label: "malformed sibling row", sibling: { ...emptyWindow, connected: "unknown" } },
])(
  "invalid Bridge inventory stops before probing even with an explicit window ($label)",
  async ({ sibling, listing }) => {
    // The transport decoder observes JSON, not the synthetic producer's TypeScript types.
    await withSyntheticBridge(
      [pcbWindow, sibling as typeof emptyWindow],
      () => assert.fail("invalid inventory must not dispatch a probe"),
      async (run, calls) => {
        await assert.rejects(run({ windowId: pcbWindow.windowId }), { code: "PROTOCOL" });
        await assert.rejects(run(), { code: "PROTOCOL" });
        assert.deepEqual(calls, []);
      },
      listing,
    );
  },
);

test.each([
  ["editor failure", "failed", "EDITOR_READ_FAILED", "PROTOCOL"],
  ["document guard refusal", "failed", "TARGET_CHANGED", "TARGET_CHANGED"],
  ["wait expiry", "unknown", "WAIT_DEADLINE_EXCEEDED", "OPERATION_UNKNOWN"],
] as const)(
  "the selected Bridge PCB read does not retry after %s",
  async (_label, execution, errorCode, code) => {
    await withSyntheticBridge(
      [emptyWindow, pcbWindow],
      (request, operation) =>
        request.code === DOC_PROBE_JS
          ? documentReply(request, operation)
          : Response.json({ success: false, operation: { ...operation, execution, errorCode } }),
      async (run, calls) => {
        await assert.rejects(run(), (error: unknown) => {
          assert.ok(error instanceof EdaVerbError);
          assert.equal(error.code, code);
          assert.equal((error.details as OperationRecord).operationId, "routed-board-read");
          return true;
        });
        assert.deepEqual(
          calls.map(({ windowId, code }) => [windowId, code]),
          [
            ["empty", DOC_PROBE_JS],
            ["pcb", DOC_PROBE_JS],
            ["pcb", BOARD_OBSERVE_JS],
          ],
        );
      },
    );
  },
);

test("unbound discovery failure can progress to a single positive read on another channel", async () => {
  const seen: string[] = [];
  const result = await runRouted(
    "doc_info",
    { code: DOC_PROBE_JS, operationId: "safe-read" },
    {
      routes: [
        { channel: "bridge", priority: 1 },
        { channel: "cdp", priority: 2 },
      ],
      bridge: {
        execute: async () => {
          throw new ChannelError("bridge", "NO_BRIDGE", "no connection initiated", 2, {
            unboundPreflight: true,
          });
        },
      },
      cdp: {
        evalApi: async (_, options) => {
          seen.push(options?.operationId ?? "missing");
          return { type: 3 };
        },
      },
    },
  );
  assert.deepEqual(result.result, { type: 3 });
  assert.equal(result.channel, "cdp");
  assert.deepEqual(seen, ["safe-read"]);
});

test("an unclassified body is refused before either adapter, and page ambiguity is explicit", async () => {
  await assert.rejects(
    runRouted(
      "route_net",
      { code: "not an approved script", operationId: "refused" },
      {
        routes: [
          { channel: "bridge", priority: 1 },
          { channel: "cdp", priority: 2 },
        ],
        bridge: { execute: async () => assert.fail("unexpected bridge invocation") },
        cdp: { evalApi: async () => assert.fail("unexpected CDP invocation") },
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof EdaVerbError);
      assert.equal(error.code, "TRANSPORT_WRITE_RESTRICTED");
      const details = error.details as {
        operationId?: string;
        execution?: string;
        retrySafe?: boolean;
      };
      assert.equal(details.operationId, "refused");
      assert.equal(details.execution, "not_started");
      assert.equal(details.retrySafe, false);
      return true;
    },
  );
  const pages = [
    { type: "page", id: "one", webSocketDebuggerUrl: "ws://mock/1" },
    { type: "page", id: "two", webSocketDebuggerUrl: "ws://mock/2" },
  ];
  assert.throws(() => pickPage(pages), {
    code: "PAGE_SELECTION",
    details: { candidates: [{ targetId: "one" }, { targetId: "two" }] },
  });
});

test("direct CDP eval is locally admitted only for a fixed UI read and asks for a second readonly guard", async () => {
  const calls: Record<string, unknown>[] = [];
  const session = {
    call: async (method: string, params: Record<string, unknown>) => {
      assert.equal(method, "Runtime.evaluate");
      calls.push(params);
      if (calls.length === 1) return { result: { value: { markers: UI_SHELL_MARKERS } } };
      return { result: { value: "complete", type: "string" } };
    },
  } as unknown as CdpSession;
  await assert.rejects(evaluateInContext(session, planEval({ apiBody: "return 5;" })), {
    code: "TRANSPORT_WRITE_RESTRICTED",
  });
  assert.equal(calls.length, 0);
  const sample = await evaluateInContext(
    session,
    planEval({ context: "ui", expression: "document.readyState" }),
  );
  assert.equal(sample.value, "complete");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].expression, "document.readyState");
  assert.equal(calls[1].throwOnSideEffect, true);
});

test("the fixed document probe emits null only for explicit null from a mocked editor", async () => {
  const probe = (document: unknown): Promise<unknown> =>
    runInNewContext(
      `(async () => { ${DOC_PROBE_JS} })()`,
      { eda: { dmt_SelectControl: { getCurrentDocumentInfo: async () => document } } },
      { contextCodeGeneration: { strings: false, wasm: false } },
    );

  assert.equal(await probe(null), null);
  for (const invalid of [undefined, false, 0, NaN, "", "synthetic", []]) {
    await assert.rejects(probe(invalid), { message: "Document probe unavailable" });
  }
  assert.deepEqual(structuredClone(await probe({})), { type: undefined, uuid: undefined });
  assert.deepEqual(structuredClone(await probe({ documentType: 3, uuid: " synthetic-pcb " })), {
    type: 3,
    uuid: " synthetic-pcb ",
  });
});

test("fixed board observation returns available measurements without DRC on a synthetic editor", async () => {
  const eda = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: "doc" }) },
    pcb_PrimitiveLine: { getAll: async () => [{}] },
    pcb_PrimitiveVia: { getAll: async () => [] },
    pcb_PrimitiveComponent: { getAll: async () => [{ designator: "C1", x: 2, y: 3, rotation: 0 }] },
    pcb_PrimitivePour: { getAll: async () => [] },
    pcb_Net: { getAllNetsName: async () => ["GND"] },
    pcb_PrimitiveString: { getAll: async () => [{ text: "SAMPLE", x: 4, y: 5 }] },
    get pcb_Drc() {
      return assert.fail("fixed observation must not access DRC");
    },
  };
  let invoked = 0;
  const outcome = await runRouted(
    "read_board_state",
    { code: BOARD_OBSERVE_JS },
    {
      match: "synthetic-board",
      routes: [{ channel: "cdp", priority: 1 }],
      cdp: {
        evalApi: async (code, options) => {
          invoked++;
          assert.equal(code, BOARD_OBSERVE_JS);
          assert.deepEqual(options?.docTypes, [3]);
          return runInNewContext(`(async () => { ${BOARD_OBSERVE_JS} })()`, {
            eda,
            setTimeout: (callback: () => void) => callback(),
          });
        },
      },
    },
  );
  assert.equal(invoked, 1);
  assert.equal(outcome.ok, true);
  const value = structuredClone(outcome.result) as Record<string, unknown>;
  assert.equal(value.reader_id, "BOARD_OBSERVE_JS@v1");
  assert.equal(value.settled, true);
  assert.equal(value.lines, 1);
  assert.equal(value.vias, 0);
  assert.deepEqual(value.nets, ["GND"]);
  assert.equal(value.drc_leaves, null);
  assert.equal(value.eda_groups, null);
  assert.deepEqual(value.details, [{ id: "C1", x: 2, y: 3, rot: 0 }]);
});

test("legacy DRC readers and board observations with appended source are refused before dispatch", async () => {
  assert.equal(isFixedEditorRead(BOARD_OBSERVE_JS), true);
  for (const code of [
    BOARD_READ_JS_V2,
    BOARD_READ_JS_V2_SNAPSHOT,
    `${BOARD_OBSERVE_JS}\n/* synthetic suffix */`,
  ]) {
    assert.equal(isFixedEditorRead(code), false);
    await assert.rejects(
      runRouted(
        "read_board_state",
        { code },
        {
          routes: [
            { channel: "bridge", priority: 1 },
            { channel: "cdp", priority: 2 },
          ],
          bridge: { execute: async () => assert.fail("unexpected bridge invocation") },
          cdp: { evalApi: async () => assert.fail("unexpected CDP invocation") },
        },
      ),
      { code: "TRANSPORT_WRITE_RESTRICTED" },
    );
  }
});
