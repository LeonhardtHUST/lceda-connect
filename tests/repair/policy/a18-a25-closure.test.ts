import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { publicWindowsView } from "../../../src/bridge/publicView.ts";
import { documentListView, documentView } from "../../../src/cdp/documentView.ts";
import { frameRowsView, publicVersionView, targetView } from "../../../src/cdp/endpointView.ts";
import { REDACTED, redact, redactDocumentUrl } from "../../../src/cdp/redact.ts";
import {
  classifyEval,
  hasSideEffects,
  prepareRegisteredRead,
} from "../../../src/cdp/sideEffects.ts";
import { LOCAL_READ_EFFECTS, UNKNOWN_EFFECTS } from "../../../src/core/effectPolicy.ts";
import type { ReadEvalContext } from "../../../src/cdp/sideEffects.ts";
import { errorResult } from "../../../src/mcp/result.ts";
import { ToolError } from "../../../src/mcp/types.ts";
import {
  boardPrimitive,
  syntheticMarker,
  syntheticUrl,
} from "../../fixtures/repair/policy/mockData.ts";

// Deterministic L0 oracles for the W04 closure bullets (T-A18-01..03, T-A25-01..03).
// Nothing here reads a live client; the values are synthetic fixtures with a public marker.

const SOCKET = `ws://debug.invalid:49151/devtools/page/${syntheticMarker}?view=pcb`;

function assertNoSyntheticMarker(label: string, value: unknown): void {
  assert.ok(
    !JSON.stringify(value).includes(syntheticMarker),
    `${label}: synthetic sensitive marker leaked into an ordinary output path`,
  );
}

test("T-A18-01: synthetic sensitive URLs are redacted on ordinary projection and log paths", () => {
  // Diagnostic text: JSON log lines and raw messages both carry masked fields only.
  assertNoSyntheticMarker(
    "log line",
    redact(JSON.stringify({ endpoint: SOCKET, page: { url: syntheticUrl } })),
  );
  assertNoSyntheticMarker("raw log", redact(`page loaded ${syntheticUrl}`));

  // CDP page/target diagnostics and the /json/version projection.
  const target = targetView({
    id: "page-fixture",
    type: "page",
    title: "PCB",
    url: syntheticUrl,
    webSocketDebuggerUrl: SOCKET,
  });
  assertNoSyntheticMarker("target", target);
  assert.equal(target.webSocketDebuggerUrl, REDACTED);
  assert.equal(target.url, redact(syntheticUrl));
  assertNoSyntheticMarker(
    "version",
    publicVersionView({ Browser: "Fixture", webSocketDebuggerUrl: SOCKET }),
  );
  assertNoSyntheticMarker(
    "frames",
    frameRowsView([{ depth: 0, name: "fixture-frame", url: syntheticUrl }]),
  );

  // Editor documents and project names are observed data, so they are masked like any label.
  assertNoSyntheticMarker(
    "active document",
    documentView({ kind: "pcb", name: syntheticUrl, uuid: "opaque-1", via: null }),
  );
  assertNoSyntheticMarker(
    "document list",
    documentListView({
      documents: [{ kind: "pcb", name: "PCB", uuid: "opaque-1", project: syntheticUrl }],
    }),
  );

  // Bridge window listings publish masked labels only.
  assertNoSyntheticMarker(
    "bridge windows",
    publicWindowsView({
      count: 1,
      activeWindowId: "win-1",
      serverInstanceId: syntheticUrl,
      windows: [{ windowId: "win-1", connected: true, active: true }],
    }),
  );

  // Ordinary MCP error diagnostics: message and untrusted details are projected before output.
  const failure = errorResult(
    new ToolError("FIXTURE_FAILURE", `request failed at ${syntheticUrl}`, {
      endpoint: SOCKET,
      page: { url: syntheticUrl },
    }),
  );
  assertNoSyntheticMarker("mcp error", failure);
  assert.equal(failure.isError, true);

  // Fixed document URL reads project to an HTTP(S) origin only; sockets never survive.
  assert.equal(redactDocumentUrl(syntheticUrl), "https://board.invalid");
  assert.equal(redactDocumentUrl(SOCKET), REDACTED);
  // Masking must not erase the public part of the same URL.
  assert.ok(redact(syntheticUrl).startsWith("https://board.invalid/p?view=pcb"));
});

test("T-A18-02: getUrlParam rejects sensitive keys before any ordinary read dispatch", () => {
  for (const name of [
    "token",
    "ACCESS_TOKEN",
    "%61pi%5fkey",
    "display[clientSecret]",
    "ｔｏｋｅｎ",
    "refresh_token",
    "x-lceda-bridge-token",
  ]) {
    for (const context of ["api", "bridge"] as const) {
      const root = context === "api" ? "A" : "eda";
      const denied = prepareRegisteredRead(
        `return ${root}.sys_Window.getUrlParam(${JSON.stringify(name)});`,
        context,
      );
      assert.equal(denied.ok, false, `${context}: ${name}`);
      if (denied.ok) continue;
      assert.equal(denied.code, "sensitive_read", `${context}: ${name}`);
      assert.equal(denied.effects.sensitiveRead, true, `${context}: ${name}`);
      assert.equal(denied.effects.mutation, false, `${context}: ${name}`);
      assert.ok(!Object.hasOwn(denied, "source"), `${context}: ${name}`);
    }
  }
  // The cookie read stays a sensitive read, independent of the mutation dimension.
  assert.equal(classifyEval("document.cookie", "ui").code, "sensitive_read");
});

test("T-A18-03: ordinary public URL parameters and board data reads still succeed", () => {
  for (const [name, value] of [
    ["view", "pcb"],
    ["page", "P12"],
    ["mode", "edit"],
    ["lang", "zh-CN"],
    ["documentType", "pcb"],
  ] as const) {
    const prepared = prepareRegisteredRead(
      `return A.sys_Window.getUrlParam(${JSON.stringify(name)});`,
      "api",
    );
    assert.ok(prepared.ok, name);
    if (!prepared.ok) continue;
    assert.deepEqual(prepared.effects, LOCAL_READ_EFFECTS, name);
    assert.equal(prepared.sanitize(value), value, name);
    // The projection is a per-key allowlist value rule, not an effect of the key name.
    assert.equal(prepared.sanitize(syntheticMarker), REDACTED, name);
  }

  const board = prepareRegisteredRead('return await A.pcb_PrimitivePad.get("pad-1");', "api");
  assert.ok(board.ok);
  if (!board.ok) return;
  assert.deepEqual(board.effects, LOCAL_READ_EFFECTS);
  assert.deepEqual(board.sanitize(boardPrimitive), boardPrimitive);
  assert.deepEqual(board.sanitize({ ...boardPrimitive, secret: syntheticMarker }), {
    ...boardPrimitive,
    secret: REDACTED,
  });
});

test("T-A25-01: specified real read-only APIs pass under ordinary capability", () => {
  const cases: Array<[string, boolean]> = [
    ['return await A.pcb_PrimitiveLine.get("id");', false],
    ["return await A.pcb_PrimitiveComponent.getAll();", false],
    ["return await A.pcb_PrimitiveComponent.getAll(1);", false],
    ["return await A.pcb_PrimitiveComponent.getAll(1, false);", false],
    ['return await A.pcb_PrimitiveLine.getAll("GND", 1, true);', false],
    ['return await A.pcb_PrimitivePad.getAll(1, "GND", false, 0);', false],
    ["return await A.pcb_PrimitivePad.getAll();", false],
    ["return await A.pcb_Net.getAllNets();", false],
    ['return await A.pcb_Net.getNet("GND");', false],
    ["return await A.dmt_SelectControl.getCurrentDocumentInfo();", false],
    ['return await A.lib_Device.search("R0603");', true],
    ['return await A.lib_Footprint.search("R0603");', true],
    ['return await A.lib_Symbol.search("R0603");', true],
  ];
  for (const [raw, network] of cases) {
    const prepared = prepareRegisteredRead(raw, "api");
    assert.ok(prepared.ok, raw);
    if (!prepared.ok) continue;
    assert.equal(prepared.effects.read, true, raw);
    assert.equal(prepared.effects.mutation, false, raw);
    assert.equal(prepared.effects.destructive, false, raw);
    assert.equal(prepared.effects.sensitiveRead, false, raw);
    // Catalog search is a read whose network dimension is authorized separately.
    assert.equal(prepared.effects.network, network, raw);
    assert.deepEqual(prepared.sanitize(boardPrimitive), boardPrimitive, raw);
    assert.match(prepared.source, /^return await A\./, raw);
  }

  // The legacy name-based detector used to reject these ordinary reads; the registry does not.
  assert.equal(hasSideEffects('A.pcb_PrimitiveLine.get("id")'), false);
  assert.equal(hasSideEffects("A.pcb_PrimitiveComponent.getAll(1)"), false);
});

test("T-A25-02: unaudited getter-shaped names and general expressions stay unknown", () => {
  for (const raw of [
    'A.pcb_Net.getNetById("GND")',
    'A.pcb_PrimitiveLine.getByNet("GND")',
    "A.pcb_PrimitivePad.getAllExtra()",
    'A.sys_Window.getUrlParamValue("view")',
    'A.lib_Symbol.searchLike("R")',
    'A.mystery_Primitive.get("id")',
  ]) {
    const denied = prepareRegisteredRead(raw, "api");
    assert.equal(denied.ok, false, raw);
    if (denied.ok) continue;
    assert.equal(denied.code, "unknown_method", raw);
    assert.deepEqual(denied.effects, UNKNOWN_EFFECTS, raw);
    assert.ok(!Object.hasOwn(denied, "source"), raw);
  }

  // Everything outside the audited read grammar stays conservatively unknown.
  const conservative: Array<[string, ReadEvalContext]> = [
    ["A.pcb_Net.getAllNets", "api"],
    ['A.pcb_Net["getAllNets"]()', "api"],
    ["return eda.pcb_Net.getAllNets();", "api"],
    ["return await A.pcb_Net.getAllNets();", "ui"],
    ["greeting", "api"],
  ];
  for (const [raw, context] of conservative) {
    const denied = prepareRegisteredRead(raw, context);
    assert.equal(denied.ok, false, raw);
    if (denied.ok) continue;
    assert.equal(denied.code, "unsupported_expression", raw);
    assert.deepEqual(denied.effects, UNKNOWN_EFFECTS, raw);
  }
  for (const raw of [
    "A.pcb_Net.getAllNets(1)",
    'A.pcb_Net.getNet({"name":"GND"})',
    "A.pcb_Net.getAllNets().then((value) => value)",
    "A.pcb_PrimitiveComponent.getAll(-1)",
  ]) {
    const denied = prepareRegisteredRead(raw, "api");
    assert.equal(denied.ok, false, raw);
    if (denied.ok) continue;
    assert.equal(denied.code, "unsupported_arguments", raw);
    assert.deepEqual(denied.effects, UNKNOWN_EFFECTS, raw);
  }
});

test("T-A25-03: known writes and sensitive reads stay constrained with accurate reasons", () => {
  const mutations: Array<[string, boolean]> = [
    ['A.pcb_PrimitiveLine.delete("id")', true],
    ['A.pcb_PrimitiveComponent.delete("id")', true],
    ['A.pcb_PrimitiveLine.modify("id", {})', false],
    ['A.pcb_PrimitiveLine.create("GND", 1, 0, 0, 10, 0, 10, false)', false],
    ["A.pcb_Document.autoRouting()", false],
    ['A.dmt_EditorControl.activateDocument("tab-1")', false],
    ['A.sys_Window.urlPushState("?view=pcb")', false],
    ['A.sys_Window.urlReplaceState("?view=pcb")', false],
  ];
  for (const [raw, destructive] of mutations) {
    const denied = prepareRegisteredRead(raw, "api");
    assert.equal(denied.ok, false, raw);
    if (denied.ok) continue;
    assert.equal(denied.code, "known_mutation", raw);
    assert.equal(denied.effects.read, false, raw);
    assert.equal(denied.effects.mutation, true, raw);
    assert.equal(denied.effects.destructive, destructive, raw);
    assert.ok(!Object.hasOwn(denied, "source"), raw);
  }

  for (const [raw, context] of [
    ['return A.sys_Window.getUrlParam("refresh_token");', "api"],
    ['return eda.sys_Window.getUrlParam("sessionid");', "bridge"],
    ["document.cookie", "ui"],
  ] as const) {
    const denied = prepareRegisteredRead(raw, context);
    assert.equal(denied.ok, false, raw);
    if (denied.ok) continue;
    assert.equal(denied.code, "sensitive_read", raw);
    assert.equal(denied.effects.sensitiveRead, true, raw);
    assert.equal(denied.effects.mutation, false, raw);
  }

  // Non-effect refusals keep their own accurate reason instead of borrowing the write reason.
  const argumentMismatch = prepareRegisteredRead("return A.pcb_Net.getAllNets(1);", "api");
  assert.equal(!argumentMismatch.ok && argumentMismatch.code, "unsupported_arguments");
  const unknownKey = prepareRegisteredRead('return A.sys_Window.getUrlParam("custom");', "api");
  assert.equal(!unknownKey.ok && unknownKey.code, "unknown_url_key");

  // A policy that denies everything is not a pass: the authorized ordinary read still works.
  assert.equal(prepareRegisteredRead("return await A.pcb_Net.getAllNets();", "api").ok, true);
});
