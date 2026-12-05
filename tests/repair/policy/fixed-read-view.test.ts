import { expect, test, vi } from "vite-plus/test";

import { REDACTED } from "../../../src/cdp/redact.ts";
import { CdpSession } from "../../../src/cdp/session.ts";
import { DefaultCdpChannel } from "../../../src/eda/exec.ts";
import { DOC_LIST_JS, DOC_PROBE_JS, NET_NAMES_JS } from "../../../src/eda/payloads.ts";
import { fixedReadValueView, parseDocumentProbe } from "../../../src/eda/readView.ts";
import { docInfo } from "../../../src/eda/verbs.ts";

const document = (value: unknown) => fixedReadValueView(DOC_PROBE_JS, value);
const documentList = (value: unknown) => fixedReadValueView(DOC_LIST_JS, value);
const nets = (value: unknown) => fixedReadValueView(NET_NAMES_JS, value);

const publicIds = ["fixture-id", "13000000000", "page:rev-1"];
const nonPublicIds = [
  "https://example.test/?token=fixture-document-id",
  "fixture document id",
  "fixture/project-id",
  "Authorization:fixture-token",
  "X-LCEDA-Bridge-Token:fixture-token",
];

test("document read distinguishes explicit null and ordinary or unfamiliar document types", () => {
  expect(document(null)).toBeNull();
  for (const type of [-1, 0, 3, 74]) {
    expect(document({ type, uuid: "fixture-id", note: "unclassified" })).toEqual({
      type,
      uuid: "fixture-id",
    });
  }
});

test("public document probe projects UUIDs without changing private identity parsing", () => {
  expect(parseDocumentProbe(null)).toBeNull();
  for (const uuid of publicIds) {
    expect(document({ type: 3, uuid })).toEqual({ type: 3, uuid });
  }
  for (const uuid of nonPublicIds) {
    const received = { type: 3, uuid, note: "drop" };
    expect(document(received)).toEqual({ type: 3, uuid: REDACTED });
    expect(parseDocumentProbe(received)).toEqual({ type: 3, uuid });
    expect(received.uuid).toBe(uuid);
  }
});

test("public document list projects known rows and applies opaque reference rules only to UUIDs", () => {
  expect(documentList(null)).toBeNull();
  const documents = [
    ...publicIds.map((uuid) => ({ kind: "pcb", uuid, name: "Main PCB", board: "Controller" })),
    ...nonPublicIds.map((uuid) => ({ kind: "sch", uuid, name: "Power", schematic: "Main" })),
    {
      kind: "pcb",
      uuid: null,
      name: "Main PCB",
      project: "project?token=fixture-project",
      board: null,
      schematic: "wrong row kind",
      extra: "drop",
    },
    { kind: "sch", uuid: 42, name: "Power", schematic: null },
    { kind: "error", scope: "sch", message: "drop diagnostic", uuid: "drop" },
    { kind: "unknown", uuid: "drop" },
  ];
  expect(documentList({ documents, extra: "drop" })).toEqual({
    documents: [
      ...publicIds.map((uuid) => ({ kind: "pcb", uuid, name: "Main PCB", board: "Controller" })),
      ...nonPublicIds.map(() => ({
        kind: "sch",
        uuid: REDACTED,
        name: "Power",
        schematic: "Main",
      })),
      {
        kind: "pcb",
        uuid: null,
        name: "Main PCB",
        project: `project?token=${REDACTED}`,
        board: null,
      },
      { kind: "sch", name: "Power", schematic: null },
      { kind: "error", scope: "sch", message: "固定文档列表读取未能完成此部分。" },
      REDACTED,
    ],
  });
});

test("bad document data is never an empty observation or an authority to retry", () => {
  for (const value of [
    "null",
    '{"type":3}',
    [],
    {},
    { type: 3.5, uuid: "x" },
    { type: 3, uuid: 42 },
  ]) {
    expect(() => document(value)).toThrow(
      expect.objectContaining({ code: "BAD_RESPONSE", viewReason: "malformed_result" }),
    );
  }
  for (const value of [{ type: 3 }, { type: 3, uuid: null }, { type: 3, uuid: " " }]) {
    expect(() => document(value)).toThrow(
      expect.objectContaining({ code: "BAD_RESPONSE", viewReason: "identity_incomplete" }),
    );
  }
  const getter = vi.fn(() => "not a data property");
  expect(() => document(Object.defineProperty({ type: 3 }, "uuid", { get: getter }))).toThrow();
  expect(getter).not.toHaveBeenCalled();
});

test("network names preserve availability, count, order, Unicode and duplicates", () => {
  const empty = { available: true, count: 0, netNames: [] };
  const unavailable = { available: false, count: null, netNames: null };
  expect(nets(empty)).toEqual(empty);
  expect(nets(unavailable)).toEqual(unavailable);
  const received = {
    available: true,
    count: 3,
    netNames: ["电源", "电源", "https://example.test/?token=fixture-net"],
    note: "drop",
  };
  expect(nets(received)).toEqual({
    available: true,
    count: 3,
    netNames: ["电源", "电源", "https://example.test/?token=<REDACTED>"],
  });
  expect(received.netNames[2]).toContain("fixture-net");
});

test("fixed EDA CDP read keeps explicit null and treats a description-only result as unknown", async () => {
  const port = 49184;
  const endpoint = `http://127.0.0.1:${port}`;
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url === `${endpoint}/json/version`) {
      return Response.json({
        Browser: "Fixture",
        "Protocol-Version": "1.3",
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fixture-instance`,
      });
    }
    if (url === `${endpoint}/json/list`)
      return Response.json([
        {
          id: "fixture-page",
          type: "page",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/fixture-page`,
        },
      ]);
    throw new Error("unexpected mock-fetch route");
  });
  const ownNull = {
    result: { type: "object", value: null, description: "synthetic-description-marker" },
  };
  const missingValue = { result: { type: "object", description: "synthetic-description-marker" } };
  const call = vi.fn();
  const close = vi.fn();
  const connect = vi
    .spyOn(CdpSession, "connect")
    .mockResolvedValue({ call, close, sessionEpoch: "fixture-epoch" } as unknown as CdpSession);
  try {
    const cdp = new DefaultCdpChannel({ port, env: {} });
    call.mockResolvedValueOnce(ownNull).mockResolvedValueOnce(ownNull);
    await expect(docInfo({ cdp })).resolves.toMatchObject({ doc_type: null, uuid: null });
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[0]?.[1].expression).toContain("Editor API unavailable");

    call.mockClear().mockResolvedValueOnce(ownNull).mockResolvedValueOnce(missingValue);
    const unknown = await docInfo({ cdp }).catch((error: unknown) => error);
    expect(unknown).toMatchObject({
      code: "OPERATION_UNKNOWN",
      details: { execution: "unknown", retrySafe: false },
    });
    expect(JSON.stringify(unknown)).not.toContain("synthetic-description-marker");
    expect(call).toHaveBeenCalledTimes(2);

    call.mockClear().mockResolvedValueOnce({ result: null });
    await expect(docInfo({ cdp })).rejects.toMatchObject({ code: "CDP_FIXED_READ_INVALID" });
    expect(call).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(3);
  } finally {
    connect.mockRestore();
    fetch.mockRestore();
  }
});

test("malformed network arrays, counters and availability do not produce partial results", () => {
  const sparse = new Array(1);
  for (const value of [
    null,
    { available: true, count: 0, netNames: ["GND"] },
    { available: false, count: 0, netNames: [] },
    { available: true, count: 1, netNames: [9] },
    { available: true, count: 1, netNames: sparse },
  ]) {
    expect(() => nets(value)).toThrow(
      expect.objectContaining({ code: "BAD_RESPONSE", viewReason: "malformed_result" }),
    );
  }
  const getter = vi.fn(() => ["doesn't run"]);
  expect(() =>
    nets(Object.defineProperty({ available: true, count: 1 }, "netNames", { get: getter })),
  ).toThrow();
  expect(getter).not.toHaveBeenCalled();
});
