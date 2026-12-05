import { expect, test } from "vite-plus/test";

import type { TransportTargetRef } from "../../../src/bridge/protocol.ts";
import { REDACTED, redactDeep } from "../../../src/cdp/redact.ts";
import { routingDiagnosticView } from "../../../src/eda/readView.ts";

const cdpTarget = {
  channel: "cdp",
  transportTargetId: "page-fixture",
  serverInstanceId: "browser-fixture",
  sessionEpoch: "epoch-fixture",
  documentType: 3,
} satisfies TransportTargetRef;
const bridgeTarget = {
  ...cdpTarget,
  channel: "bridge",
  transportTargetId: "win-fixture",
  serverInstanceId: "bridge-fixture",
} satisfies TransportTargetRef;

for (const documentUuid of [
  "fixture document label",
  "fixture/project-id",
  "Authorization:fixture-header",
  "X-LCEDA-Bridge-Token:fixture-header",
  "credential:fixture-header",
  "https://board.invalid/fixture-document?token=fixture-token",
  "https://board.invalid/fixture-document",
]) {
  test(`masks the entire non-public document UUID at each diagnostic slot: ${documentUuid}`, () => {
    const target = Object.freeze({ ...cdpTarget, documentUuid } satisfies TransportTargetRef);
    const candidate = Object.freeze({ ...bridgeTarget, documentUuid } satisfies TransportTargetRef);
    const probe = Object.freeze({ operationId: "probe-fixture", target, result: null });
    const details = Object.freeze({
      operationId: "operation-fixture",
      execution: "unknown",
      retrySafe: false,
      target,
      candidates: Object.freeze([candidate]),
      documentProbes: Object.freeze([probe]),
    });
    const maskedTarget = { ...target, documentUuid: REDACTED };
    expect(routingDiagnosticView(details)).toEqual({
      ...details,
      target: maskedTarget,
      candidates: [{ ...candidate, documentUuid: REDACTED }],
      documentProbes: [{ ...probe, target: maskedTarget }],
    });
    expect(target.documentUuid).toBe(documentUuid);
    expect(candidate.documentUuid).toBe(documentUuid);
  });
}

test("preserves public fields, nulls, and candidate and error order in a detached copy", () => {
  const publicTarget = { ...cdpTarget, documentUuid: "page:rev-1" } satisfies TransportTargetRef;
  const publicCandidate = {
    ...bridgeTarget,
    documentUuid: "pcb-fixture",
  } satisfies TransportTargetRef;
  const details = {
    target: null,
    candidates: [publicCandidate, publicTarget, { port: 49152, serverInstanceId: "other-server" }],
    documentProbes: [
      { operationId: "first-probe", target: publicCandidate, result: null },
      {
        operationId: "second-probe",
        target: { ...bridgeTarget, documentUuid: null },
        result: null,
      },
      { operationId: "third-probe", target: bridgeTarget, result: null },
    ],
    doc_type: null,
    retrySafe: false,
    recovery: ["readback"],
    errors: [
      { ok: false, message: "Authorization: Bearer fixture-trace" },
      { ok: true, message: "next observation" },
    ],
  };
  const view = routingDiagnosticView(details);
  expect(view).toEqual({
    ...details,
    errors: [{ ok: false, message: `Authorization: ${REDACTED}` }, details.errors[1]],
  });
  expect(view).not.toBe(details);
  const copy = view as typeof details;
  expect(copy.candidates).not.toBe(details.candidates);
  expect(copy.candidates[0]).not.toBe(publicCandidate);
  expect(copy.documentProbes[0]?.target).not.toBe(publicCandidate);
  expect(copy.errors[1]).not.toBe(details.errors[1]);
  expect(routingDiagnosticView(null)).toBeNull();
  expect(routingDiagnosticView(undefined)).toBeUndefined();
});

test("keeps ordinary diagnostic masking for numeric references and unrelated diagnostic text", () => {
  const documentUuid = "13000000000";
  const target = { ...cdpTarget, documentUuid } satisfies TransportTargetRef;
  const details = {
    target,
    candidates: [target],
    documentProbes: [{ target, result: null }],
    message: "trace https://board.invalid/view?token=fixture-token&view=pcb",
    unrelated: { uuid: "fixture/project-id", documentUuid, credential: "fixture-credential" },
  };
  const maskedTarget = { ...target, documentUuid: REDACTED };
  expect(routingDiagnosticView(details)).toEqual({
    target: maskedTarget,
    candidates: [maskedTarget],
    documentProbes: [{ target: maskedTarget, result: null }],
    message: `trace https://board.invalid/view?token=${REDACTED}&view=pcb`,
    unrelated: { uuid: "fixture/project-id", documentUuid: REDACTED, credential: REDACTED },
  });
});

test("leaves non-target records and unrecognized slots under generic masking only", () => {
  const documentUuid = "fixture/project-id";
  const target = { ...cdpTarget, documentUuid } satisfies TransportTargetRef;
  const details = {
    target: { channel: "cdp", documentUuid },
    candidates: [
      { channel: "cdp", documentUuid },
      { channel: "other", transportTargetId: "fixture", documentUuid },
      { host: "fixture.invalid", port: 49152, id: "browser-fixture", documentUuid },
      { target },
    ],
    documentProbes: [{ channel: "cdp", transportTargetId: "page-fixture", documentUuid }],
    uuid: documentUuid,
    documentUuid,
    nested: { target, candidates: [target], documentProbes: [{ target }] },
  };
  expect(routingDiagnosticView(details)).toEqual(redactDeep(details));
  expect(routingDiagnosticView({ target: { ...target, uuid: documentUuid } })).toEqual({
    target: { ...target, documentUuid: REDACTED, uuid: documentUuid },
  });
});

test("does not invoke accessors while locating diagnostic target slots", () => {
  const target = {
    ...cdpTarget,
    get documentUuid(): string {
      throw new Error("UUID getter must not run");
    },
  } satisfies TransportTargetRef;
  const details = {
    target,
    candidates: [target],
    documentProbes: [
      {
        get target(): TransportTargetRef {
          throw new Error("target getter must not run");
        },
      },
    ],
  };
  expect(routingDiagnosticView(details)).toEqual({
    target: { ...cdpTarget, documentUuid: REDACTED },
    candidates: [{ ...cdpTarget, documentUuid: REDACTED }],
    documentProbes: [{ target: REDACTED }],
  });
});
