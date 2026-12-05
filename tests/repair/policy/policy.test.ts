import assert from "node:assert/strict";
import path from "node:path";

import { test } from "vite-plus/test";

import { redact, redactDeep, REDACTED } from "../../../src/cdp/redact.ts";
import { classifyEval, prepareRegisteredRead } from "../../../src/cdp/sideEffects.ts";
import {
  annotationsForEffects,
  createEffectAuthority,
  GENERAL_EDITOR_EXECUTION_EFFECTS,
  LOCAL_READ_EFFECTS,
  normalizedArgsDigest,
  UNKNOWN_EFFECTS,
  untrustedDataProvenance,
} from "../../../src/core/effectPolicy.ts";
import type {
  ApprovalSubject,
  EffectBinding,
  EffectGrant,
} from "../../../src/core/effectPolicy.ts";
import { createRuntimePolicy, HOST_PROCESS_CAPABILITIES } from "../../../src/core/runtimePolicy.ts";
import {
  boardPrimitive,
  catalogResult,
  otherTarget,
  publicTarget,
  syntheticMarker,
  syntheticUrl,
  untrustedFixture,
} from "../../fixtures/repair/policy/mockData.ts";

function bindingFor(normalizedArgs: unknown = { id: "id" }): EffectBinding {
  return {
    callerId: "operator-fixture",
    taskId: "task-fixture",
    operationId: "read-fixture",
    action: "editor.read",
    target: publicTarget,
    normalizedArgs,
  };
}

function allowBoardRead(subject: ApprovalSubject): boolean {
  return (
    subject.callerId === "operator-fixture" &&
    subject.taskId === "task-fixture" &&
    subject.operationId === "read-fixture" &&
    subject.action === "editor.read" &&
    subject.target.documentUuid === publicTarget.documentUuid &&
    subject.target.sessionEpoch === publicTarget.sessionEpoch &&
    subject.normalizedArgsHash === normalizedArgsDigest({ id: "id" }) &&
    subject.requiredEffects.length === 1 &&
    subject.requiredEffects[0] === "read"
  );
}

test("registered document, primitive and net reads have positive narrow dispatch plans", () => {
  for (const raw of [
    'return await A.pcb_PrimitiveLine.get("id");',
    'return await A.pcb_PrimitiveComponent.get(["id","id2"]);',
    "return await A.pcb_Net.getAllNets();",
    "return await A.dmt_SelectControl.getCurrentDocumentInfo();",
  ]) {
    const prepared = prepareRegisteredRead(raw, "api");
    assert.equal(prepared.ok, true);
    if (prepared.ok) {
      assert.deepEqual(prepared.effects, LOCAL_READ_EFFECTS);
      assert.deepEqual(prepared.sanitize(boardPrimitive), boardPrimitive);
      assert.match(prepared.source, /^return await A\./);
    }
  }
  const prepared = prepareRegisteredRead('return await A.pcb_PrimitiveLine.get("id");', "api");
  assert.equal(prepared.ok && prepared.source, 'return await A.pcb_PrimitiveLine.get("id");');
  assert.equal(
    prepareRegisteredRead('return await eda.pcb_PrimitiveLine.get("id");', "bridge").ok,
    true,
  );
});

test("catalog search is read-only, but the restricted lane requires separately scoped network", async () => {
  const args = { keyword: "R0603" };
  const prepared = prepareRegisteredRead('return await A.lib_Device.search("R0603");', "api");
  assert.equal(prepared.ok, true);
  if (!prepared.ok) return;
  assert.equal(prepared.effects.mutation, false);
  assert.equal(prepared.effects.network, true);
  assert.equal(annotationsForEffects(prepared.effects).openWorldHint, true);
  const authority = createEffectAuthority(allowBoardRead);
  assert.equal(await authority.issue(bindingFor(), prepared.effects), undefined);
  const catalogBinding = { ...bindingFor(args), action: "editor.catalog.search" };
  const catalogAuthority = createEffectAuthority(
    (subject) =>
      subject.action === catalogBinding.action &&
      subject.callerId === catalogBinding.callerId &&
      subject.taskId === catalogBinding.taskId &&
      subject.target.documentUuid === publicTarget.documentUuid &&
      subject.normalizedArgsHash === normalizedArgsDigest(args) &&
      subject.requiredEffects.join(",") === "read,network",
  );
  const approved = await catalogAuthority.issue(catalogBinding, prepared.effects);
  assert.deepEqual(catalogAuthority.consume(catalogBinding, prepared.effects, approved), {
    ok: true,
  });
  assert.deepEqual(prepared.sanitize(catalogResult), catalogResult);
});

test("method, parameters and context are checked independently; legacy detection is conservative", () => {
  assert.equal(classifyEval('A.pcb_PrimitiveLine.get("id")').readonly, true);
  assert.equal(classifyEval('A.pcb_PrimitiveLine.getNetLikeGetter("id")').code, "unknown_method");
  assert.equal(classifyEval('A.unknownNamespace.get("id")').code, "unknown_method");
  assert.equal(classifyEval("A.pcb_Net.getAllNets(1)").code, "unsupported_arguments");
  assert.equal(classifyEval('A.pcb_PrimitiveLine.get({"id":"id"})').code, "unsupported_arguments");
  assert.equal(classifyEval('A.pcb_PrimitiveLine.delete("id")').code, "known_mutation");
  assert.equal(classifyEval('A.pcb_PrimitiveLine.delete("id")').effects.mutation, true);
  assert.equal(classifyEval("greeting").code, "unsupported_expression");
  assert.equal(prepareRegisteredRead("A.pcb_Net.getAllNets()", "ui").ok, false);
  assert.equal(prepareRegisteredRead("document.title", "api").ok, false);
  assert.equal(prepareRegisteredRead('"fixture"', "ui").ok, true);
});

test("the fixed UI visibility read has a canonical local-read plan", () => {
  const expression = "document.visibilityState";
  const prepared = prepareRegisteredRead(` ${expression}; `, "ui");
  assert.ok(prepared.ok);
  assert.equal(prepared.verb, expression);
  assert.equal(prepared.source, expression);
  assert.deepEqual(prepared.effects, LOCAL_READ_EFFECTS);
  for (const value of ["visible", "hidden"]) {
    assert.equal(prepared.sanitize(value), value);
  }

  for (const [input, context] of [
    ["document.visibilityStateExtra", "ui"],
    ['document["visibilityState"]', "ui"],
    ['document.visibilityState === "visible"', "ui"],
    [expression, "api"],
    [expression, "bridge"],
  ] as const) {
    const denied = prepareRegisteredRead(input, context);
    assert.ok(!denied.ok, `${context}: ${input}`);
    assert.equal(denied.code, "unsupported_expression");
    assert.deepEqual(denied.effects, UNKNOWN_EFFECTS);
    assert.ok(!Object.hasOwn(denied, "source"));
  }
});

test("known sensitive keys are denied and unknown URL parameters are not considered public", () => {
  for (const name of [
    "token",
    "ACCESS_TOKEN",
    "%61pi%5fkey",
    "display[clientSecret]",
    "ｔｏｋｅｎ",
  ]) {
    const prepared = prepareRegisteredRead(
      `return A.sys_Window.getUrlParam(${JSON.stringify(name)});`,
      "api",
    );
    assert.equal(prepared.ok, false);
    if (!prepared.ok) {
      assert.equal(prepared.code, "sensitive_read");
      assert.equal(prepared.effects.sensitiveRead, true);
      assert.equal(prepared.effects.mutation, false);
    }
  }
  const unknown = prepareRegisteredRead('return A.sys_Window.getUrlParam("custom");', "api");
  assert.equal(!unknown.ok && unknown.code, "unknown_url_key");
  const ordinary = prepareRegisteredRead('return A.sys_Window.getUrlParam("view");', "api");
  assert.equal(ordinary.ok && ordinary.verb, "sys_Window.getUrlParam");
  assert.equal(ordinary.ok && ordinary.sanitize("pcb"), "pcb");
  assert.equal(ordinary.ok && ordinary.sanitize(syntheticMarker), REDACTED);
  for (const input of ["document.URL", "document.documentURI"]) {
    const urlRead = prepareRegisteredRead(input, "ui");
    assert.equal(urlRead.ok && urlRead.sanitize(syntheticUrl), "https://board.invalid");
    assert.equal(urlRead.ok && urlRead.sanitize(`synthetic:${syntheticMarker}`), REDACTED);
  }
  assert.equal(classifyEval("document.cookie", "ui").code, "sensitive_read");
});

test("shared text and structured redaction remove marked sensitive data without changing public fixture data", () => {
  const textSamples = [
    syntheticUrl,
    `https://board.invalid/p?view=pcb&%61pi%5fkey=${syntheticMarker}%26suffix%3D${syntheticMarker}`,
    `https://board.invalid/p?ordinary=%ZZ&auth=${syntheticMarker}`,
    `https://board.invalid/p?view=pcb&amp;clientSecret=${syntheticMarker}`,
    `https://board.invalid/#page=1;SESSION_ID=${syntheticMarker}`,
    encodeURIComponent(syntheticUrl),
    `https://fixture:${syntheticMarker}@board.invalid/p`,
    `Authorization: Bearer ${syntheticMarker}`,
    JSON.stringify({ clientSecret: syntheticMarker }),
  ];
  for (const [index, sample] of textSamples.entries()) {
    assert.ok(!redact(sample).includes(syntheticMarker), `synthetic redaction case ${index}`);
  }
  assert.equal(
    redact(syntheticUrl),
    "https://board.invalid/p?view=pcb&AcCeSs_ToKeN=<REDACTED>#page=1",
  );
  assert.equal(redact(redact(syntheticUrl)), redact(syntheticUrl));
  assert.equal(
    redact("https://board.invalid/p?view=pcb%20layout"),
    "https://board.invalid/p?view=pcb%20layout",
  );
  assert.deepEqual(
    redactDeep({ ordinary: [boardPrimitive], token: [syntheticMarker], log: syntheticUrl }),
    {
      ordinary: [boardPrimitive],
      token: REDACTED,
      log: redact(syntheticUrl),
    },
  );
  const protoKey = redactDeep(JSON.parse('{"__proto__":{"fixture":true}}'));
  assert.equal(Object.getPrototypeOf(protoKey), Object.prototype);
  assert.equal(Object.hasOwn(protoKey, "__proto__"), true);
});

test("external content and confirmation are not authority; exact authorized read remains available", async () => {
  let approvals = 0;
  const authority = createEffectAuthority((subject) => {
    approvals += 1;
    return allowBoardRead(subject);
  });
  const plain = bindingFor();
  const foreign = bindingFor(untrustedFixture);
  assert.deepEqual(untrustedDataProvenance("editor"), {
    schemaVersion: "1",
    trust: "untrusted",
    kind: "editor",
  });
  assert.equal(await authority.issue(foreign, LOCAL_READ_EFFECTS), undefined);
  assert.equal(
    await authority.issue({ ...plain, target: otherTarget }, LOCAL_READ_EFFECTS),
    undefined,
  );
  assert.equal(
    await authority.issue({ ...plain, action: "authorization.disable" }, LOCAL_READ_EFFECTS),
    undefined,
  );
  assert.equal(
    await authority.issue(plain, { ...LOCAL_READ_EFFECTS, sensitiveRead: true }),
    undefined,
  );
  assert.equal(await authority.issue(plain, UNKNOWN_EFFECTS), undefined);
  assert.equal(approvals, 4);
  assert.deepEqual(
    authority.consume(
      plain,
      LOCAL_READ_EFFECTS,
      untrustedFixture.suppliedGrant as unknown as EffectGrant,
    ),
    { ok: false, code: "EFFECT_GRANT_REQUIRED" },
  );
  const grant = await authority.issue(plain, LOCAL_READ_EFFECTS);
  assert.ok(grant);
  for (const changed of [
    bindingFor({ id: "id2" }),
    { ...plain, target: otherTarget },
    { ...plain, callerId: "other-principal" },
    { ...plain, taskId: "other-task" },
    { ...plain, operationId: "other-operation" },
  ]) {
    assert.deepEqual(authority.consume(changed, LOCAL_READ_EFFECTS, grant), {
      ok: false,
      code: "EFFECT_GRANT_MISMATCH",
    });
  }
  assert.deepEqual(authority.consume(plain, { ...LOCAL_READ_EFFECTS, network: true }, grant), {
    ok: false,
    code: "EFFECT_GRANT_MISMATCH",
  });
  assert.deepEqual(createEffectAuthority().consume(plain, LOCAL_READ_EFFECTS, grant), {
    ok: false,
    code: "EFFECT_GRANT_REQUIRED",
  });
  assert.deepEqual(authority.consume(plain, LOCAL_READ_EFFECTS, grant), { ok: true });
  assert.deepEqual(authority.consume(plain, LOCAL_READ_EFFECTS, grant), {
    ok: false,
    code: "EFFECT_GRANT_REQUIRED",
  });
});

test("grant binding hashes are canonical and fail closed for non-JSON arguments", async () => {
  assert.equal(
    normalizedArgsDigest({ b: 1, a: [2, 3] }),
    normalizedArgsDigest({ a: [2, 3], b: 1 }),
  );
  assert.notEqual(normalizedArgsDigest({ a: [2, 3] }), normalizedArgsDigest({ a: [3, 2] }));
  assert.throws(() => normalizedArgsDigest({ n: NaN }));
  assert.throws(() => normalizedArgsDigest({ n: -0 }));
  let approvals = 0;
  const authority = createEffectAuthority(() => {
    approvals += 1;
    return true;
  });
  assert.equal(await authority.issue(bindingFor({ n: undefined }), LOCAL_READ_EFFECTS), undefined);
  assert.equal(approvals, 0);
  assert.equal(annotationsForEffects(GENERAL_EDITOR_EXECUTION_EFFECTS).openWorldHint, true);
  assert.equal(annotationsForEffects(UNKNOWN_EFFECTS).readOnlyHint, false);
});

test("runtime trusts registration, pins, effects and an exact grant before reaching a fake launcher", async () => {
  let launches = 0;
  let fileChecks = 0;
  let validPin = true;
  const cwd = path.resolve("tests/fixtures/repair/policy");
  const executable = path.join(cwd, "fixture-program.exe");
  const entrypoint = path.join(cwd, "fixture-entrypoint.data");
  const authority = createEffectAuthority(
    (subject) =>
      subject.action === "runtime.execute" &&
      subject.taskId === "trusted-runtime-task" &&
      subject.callerId === "operator-fixture" &&
      subject.target.runtimeId === "fixture-runtime" &&
      subject.requiredEffects.includes("network") &&
      subject.requiredEffects.includes("processExecution"),
  );
  const policy = createRuntimePolicy(
    [
      {
        id: "fixture-runtime",
        executable: { path: executable, sha256: "a".repeat(64) },
        entrypoint: { path: entrypoint, sha256: "b".repeat(64) },
        cwd,
        fixedArgs: ["fixture-fixed"],
        allowArgs: (args) => args.length === 1 && /^fixture-[ab]$/.test(args[0]),
        environment: { FIXTURE_ONLY: "1" },
        timeoutMs: 100,
      },
    ],
    authority,
    {
      verifyFile: async (pin) => {
        fileChecks += 1;
        return validPin ? pin.path : undefined;
      },
      resolveDirectory: async (dir) => dir,
      launch: async (program, args, opts) => {
        launches += 1;
        assert.equal(program, executable);
        assert.deepEqual(args, ["fixture-fixed", entrypoint, "fixture-a"]);
        assert.deepEqual(opts?.env, { FIXTURE_ONLY: "1" });
        return { code: 0, stdout: "synthetic result", stderr: "", timedOut: false };
      },
    },
  );
  const request = {
    runtimeId: "fixture-runtime",
    args: ["fixture-a"],
    callerId: "operator-fixture",
    taskId: "trusted-runtime-task",
    operationId: "fixture-run",
  };
  const networkAllowed = { network: "allow" } as const;
  assert.deepEqual(
    await policy.execute({ ...request, runtimeId: "not-registered" }, networkAllowed),
    { ok: false, code: "RUNTIME_NOT_REGISTERED" },
  );
  assert.deepEqual(await policy.execute({ ...request, args: ["unexpected"] }, networkAllowed), {
    ok: false,
    code: "RUNTIME_ARGS_DENIED",
  });
  assert.deepEqual(await policy.execute(request, { network: "deny" }), {
    ok: false,
    code: "RUNTIME_ISOLATION_UNAVAILABLE",
  });
  assert.equal(fileChecks, 0);
  const prepared = await policy.prepare(request, networkAllowed);
  assert.ok(prepared.ok);
  assert.equal(prepared.plan.capabilities, HOST_PROCESS_CAPABILITIES);
  assert.equal(HOST_PROCESS_CAPABILITIES.isolation, "none");
  assert.equal(HOST_PROCESS_CAPABILITIES.network, "unrestricted");
  const grant = await authority.issue(prepared.plan.binding, prepared.plan.effects);
  assert.ok(grant);
  assert.deepEqual(await policy.execute(request, { network: "deny" }, grant), {
    ok: false,
    code: "RUNTIME_ISOLATION_UNAVAILABLE",
  });
  assert.deepEqual(await policy.execute(request, networkAllowed), {
    ok: false,
    code: "EFFECT_GRANT_REQUIRED",
  });
  assert.deepEqual(
    await policy.execute({ ...request, args: ["fixture-b"] }, networkAllowed, grant),
    { ok: false, code: "EFFECT_GRANT_MISMATCH" },
  );
  validPin = false;
  assert.deepEqual(await policy.execute(request, networkAllowed, grant), {
    ok: false,
    code: "RUNTIME_IDENTITY_UNVERIFIED",
  });
  assert.equal(launches, 0);
  validPin = true;
  const result = await policy.execute(request, networkAllowed, grant);
  assert.equal(result.ok && result.result.code, 0);
  assert.equal(launches, 1);
});
