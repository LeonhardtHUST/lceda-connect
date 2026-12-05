import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import { documentListView, documentView } from "../../../src/cdp/documentView.ts";
import { DocumentError, listDocuments, selectDocument } from "../../../src/cdp/docs.ts";
import { REDACTED } from "../../../src/cdp/redact.ts";

const marker = "SYNTHETIC_DOCUMENT_MARKER";
const headerShapedId = `X-LCEDA-Bridge-Token:${marker}`;
const activePcb = {
  kind: "pcb",
  uuid: headerShapedId,
  name: "Board A",
  via: "getCurrentPcbInfo",
  peerMetadata: marker,
} as const;

test("document observers mask header-shaped UUIDs but preserve ordinary protocol identifiers", () => {
  assert.deepEqual(documentView(activePcb), {
    kind: "pcb",
    uuid: REDACTED,
    name: "Board A",
    via: "getCurrentPcbInfo",
  });
  assert.equal(documentView({ ...activePcb, uuid: `clientSecret:${marker}` }).uuid, REDACTED);
  const rows = [
    { kind: "pcb", name: "Board A", uuid: headerShapedId, peerMetadata: marker },
    { kind: "pcb", name: "Board B", uuid: "pcb:doc-01" },
    { kind: "sch", name: null, uuid: "13812345678", project: "13812345678" },
  ];
  const list = documentListView({
    documents: rows,
    errors: [
      { kind: "error", scope: "pcb", message: marker },
      { kind: "error", scope: marker, message: marker },
    ],
  });
  assert.deepEqual(list, {
    documents: [
      { kind: "pcb", name: "Board A", uuid: REDACTED },
      { kind: "pcb", name: "Board B", uuid: "pcb:doc-01" },
      { kind: "sch", name: null, uuid: "13812345678", project: REDACTED },
    ],
    errors: [
      { kind: "error", scope: "pcb", message: "pcb-list-unavailable" },
      { kind: "error", scope: "unknown", message: "document-list-unavailable" },
    ],
  });
  assert.equal(rows[0]?.uuid, headerShapedId);
  assert.equal(selectDocument(rows, { uuid: "pcb:doc-01" }), rows[1]);
  assert.deepEqual(documentView({ kind: "none", name: null, uuid: null, via: marker }), {
    kind: "none",
    name: null,
    uuid: null,
    via: null,
  });
});

test("document selection diagnostics carry counts rather than raw names and UUID prefixes", () => {
  const rows = [
    { kind: "pcb", name: marker, uuid: headerShapedId },
    { kind: "pcb", name: marker, uuid: "public-fixture" },
  ];
  for (const [name, code] of [
    [marker, "DOC_AMBIGUOUS"],
    [marker.slice(0, -1), "DOC_AMBIGUOUS"],
    ["unmatched", "DOC_NOT_FOUND"],
  ]) {
    assert.throws(
      () => selectDocument(rows, { name }),
      (error) =>
        error instanceof DocumentError &&
        error.code === code &&
        /2/.test(error.message) &&
        !error.message.includes(marker.slice(0, 8)) &&
        !error.message.includes(headerShapedId.slice(0, 8)),
    );
  }
});

test("malformed document evaluation does not expose unstructured data in error text", async () => {
  await assert.rejects(listDocuments({ api: async () => `not json ${marker}` }), {
    code: "DOC_EVAL",
    message: "文档求值未返回 JSON 对象。",
  });
});
