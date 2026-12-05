import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

import { test } from "vite-plus/test";

import { createEffectAuthority, normalizedArgsDigest } from "../../../src/core/effectPolicy.ts";
import type { EffectBinding, EffectDecision, EffectSpec } from "../../../src/core/effectPolicy.ts";
import { createTaskScopePolicy } from "../../../src/core/taskScopePolicy.ts";
import type { TaskScopeSpec } from "../../../src/core/taskScopePolicy.ts";

const BINDING_INVALID = { ok: false, code: "EFFECT_BINDING_INVALID" } as const;
const UNCLASSIFIED = { ok: false, code: "EFFECT_UNCLASSIFIED" } as const;
const MISMATCH = { ok: false, code: "EFFECT_GRANT_MISMATCH" } as const;
const NO_GRANT = { ok: false, code: "EFFECT_GRANT_REQUIRED" } as const;

function fixtureEffects(): TaskScopeSpec["effects"] {
  return {
    read: true,
    mutation: false,
    sensitiveRead: false,
    processExecution: false,
    network: false,
    destructive: false,
  };
}

function fixtureBinding(): EffectBinding {
  return {
    callerId: "fixture-caller",
    taskId: "fixture-task",
    operationId: "fixture-operation",
    action: "fixture.read",
    target: { sessionEpoch: "fixture-epoch", documentUuid: "fixture-doc" },
    normalizedArgs: { view: "public", fields: ["marker", 2, false, null] },
  };
}

function fixtureScope(): TaskScopeSpec {
  const { callerId, taskId, action, target, normalizedArgs } = fixtureBinding();
  return {
    callerId,
    taskId,
    action,
    target,
    normalizedArgsHash: normalizedArgsDigest(normalizedArgs),
    effects: fixtureEffects(),
  };
}

function withField<T extends object>(fixture: T, key: keyof T, descriptor: PropertyDescriptor): T {
  return Object.create(Object.prototype, {
    ...Object.getOwnPropertyDescriptors(fixture),
    [key]: descriptor,
  }) as T;
}

function withInheritedField<T extends object>(fixture: T, key: keyof T): T {
  const { [key]: value, ...own } = fixture;
  return Object.create({ [key]: value }, Object.getOwnPropertyDescriptors(own)) as T;
}

function observationCounter() {
  let calls = 0;
  function unexpected(): never {
    calls += 1;
    throw new Error("A binding data fixture was observed");
  }
  return {
    accessor: { enumerable: true, get: unexpected },
    proxy<T extends object>(fixture: T): T {
      return new Proxy(fixture, {
        get: unexpected,
        has: unexpected,
        ownKeys: unexpected,
        getPrototypeOf: unexpected,
        getOwnPropertyDescriptor: unexpected,
      });
    },
    assertUnobserved(label: string) {
      assert.equal(calls, 0, label);
    },
  };
}

test("both authorities bind independently constructed plain data by value and consume once", async () => {
  for (const authority of [
    createEffectAuthority(() => true),
    createTaskScopePolicy(fixtureScope()).authority,
  ]) {
    const grant = await authority.issue(fixtureBinding(), fixtureEffects());
    assert.ok(grant);

    const equivalent: EffectBinding = {
      ...fixtureBinding(),
      target: { documentUuid: "fixture-doc", sessionEpoch: "fixture-epoch" },
      normalizedArgs: { fields: ["marker", 2, false, null], view: "public" },
    };
    for (const other of [
      { ...equivalent, callerId: "fixture-other-caller" },
      { ...equivalent, taskId: "fixture-other-task" },
      { ...equivalent, operationId: "fixture-other-operation" },
    ]) {
      assert.deepEqual(authority.consume(other, fixtureEffects(), grant), MISMATCH);
    }
    assert.deepEqual(authority.consume(equivalent, fixtureEffects(), grant), { ok: true });
    assert.deepEqual(authority.consume(equivalent, fixtureEffects(), grant), NO_GRANT);

    const next = { ...fixtureBinding(), operationId: "fixture-next-operation" };
    const nextGrant = await authority.issue(next, fixtureEffects());
    assert.ok(nextGrant);
    assert.deepEqual(
      authority.consume(
        { ...equivalent, operationId: next.operationId },
        fixtureEffects(),
        nextGrant,
      ),
      { ok: true },
    );
  }
});

test("both authorities reject observable or non-own binding fields without spending a grant", async () => {
  const seen = observationCounter();
  const binding = fixtureBinding();
  const effects = fixtureEffects();
  const malformedBindings: Array<[string, EffectBinding]> = [
    ["binding proxy", seen.proxy(binding)],
    ["caller accessor", withField(binding, "callerId", seen.accessor)],
    ["task accessor", withField(binding, "taskId", seen.accessor)],
    ["operation accessor", withField(binding, "operationId", seen.accessor)],
    ["action accessor", withField(binding, "action", seen.accessor)],
    ["inherited caller", withInheritedField(binding, "callerId")],
    ["non-enumerable caller", withField(binding, "callerId", { value: binding.callerId })],
    ["blank caller", { ...binding, callerId: " " }],
    ["proxy caller value", { ...binding, callerId: seen.proxy({}) as unknown as string }],
    ["target field accessor", withField(binding, "target", seen.accessor)],
    ["target proxy", { ...binding, target: seen.proxy(binding.target) }],
    [
      "target entry accessor",
      { ...binding, target: withField(binding.target, "documentUuid", seen.accessor) },
    ],
    [
      "inherited target entry",
      { ...binding, target: withInheritedField(binding.target, "documentUuid") },
    ],
    ["args field accessor", withField(binding, "normalizedArgs", seen.accessor)],
    ["args proxy", { ...binding, normalizedArgs: seen.proxy({ view: "public" }) }],
    [
      "nested args accessor",
      {
        ...binding,
        normalizedArgs: { fields: [withField({ marker: true }, "marker", seen.accessor)] },
      },
    ],
    ["nested array proxy", { ...binding, normalizedArgs: { fields: seen.proxy(["marker"]) } }],
    [
      "inherited args field",
      { ...binding, normalizedArgs: withInheritedField({ view: "public" }, "view") },
    ],
  ];
  const malformedEffects: Array<[string, EffectSpec]> = [
    ["effects proxy", seen.proxy(effects)],
    ["effect accessor", withField(effects, "read", seen.accessor)],
    ["inherited effect", withInheritedField(effects, "read")],
    ["non-enumerable effect", withField(effects, "read", { value: true })],
  ];
  let approvals = 0;
  const raw = createEffectAuthority(() => {
    approvals += 1;
    return true;
  });
  const scoped = createTaskScopePolicy(fixtureScope()).authority;

  for (const [name, authority] of [
    ["raw", raw],
    ["scoped", scoped],
  ] as const) {
    const grant = await authority.issue(binding, effects);
    assert.ok(grant, name);
    const reject = async (
      label: string,
      candidate: EffectBinding,
      requested: EffectSpec,
      denial: EffectDecision,
    ) => {
      const context = `${name}: ${label}`;
      assert.equal(await authority.issue(candidate, requested), undefined, context);
      assert.equal(approvals, 1, `${context}: trusted approval was called`);
      seen.assertUnobserved(`${context}: issue ran a getter or trap`);
      assert.deepEqual(authority.consume(candidate, requested, grant), denial, context);
      seen.assertUnobserved(`${context}: consume ran a getter or trap`);
    };
    for (const [label, candidate] of malformedBindings) {
      await reject(label, candidate, effects, BINDING_INVALID);
    }
    for (const [label, candidate] of malformedEffects) {
      await reject(label, binding, candidate, UNCLASSIFIED);
    }
    assert.deepEqual(
      authority.consume(fixtureBinding(), fixtureEffects(), grant),
      { ok: true },
      name,
    );
    assert.deepEqual(authority.consume(fixtureBinding(), fixtureEffects(), grant), NO_GRANT, name);
    assert.equal(approvals, 1);
  }
});

test("scope creation rejects malformed spec data without observing getters or traps", () => {
  const seen = observationCounter();
  const spec = fixtureScope();
  const cases: Array<[string, TaskScopeSpec]> = [
    ["spec proxy", seen.proxy(spec)],
    ["caller accessor", withField(spec, "callerId", seen.accessor)],
    ["inherited caller", withInheritedField(spec, "callerId")],
    ["non-enumerable caller", withField(spec, "callerId", { value: spec.callerId })],
    ["args hash accessor", withField(spec, "normalizedArgsHash", seen.accessor)],
    ["target field accessor", withField(spec, "target", seen.accessor)],
    ["target proxy", { ...spec, target: seen.proxy(spec.target) }],
    [
      "target entry accessor",
      { ...spec, target: withField(spec.target, "documentUuid", seen.accessor) },
    ],
    ["effects field accessor", withField(spec, "effects", seen.accessor)],
    ["effects proxy", { ...spec, effects: seen.proxy(spec.effects) }],
    ["effect accessor", { ...spec, effects: withField(spec.effects, "read", seen.accessor) }],
    ["inherited effect", { ...spec, effects: withInheritedField(spec.effects, "read") }],
  ];
  for (const [label, candidate] of cases) {
    assert.throws(() => createTaskScopePolicy(candidate), TypeError, label);
    seen.assertUnobserved(label);
  }
});

test("an expired grant stays unusable even with independently constructed valid data", async () => {
  const authority = createEffectAuthority(() => true, 1);
  const grant = await authority.issue(fixtureBinding(), fixtureEffects());
  assert.ok(grant);
  await delay(25);
  assert.deepEqual(authority.consume(fixtureBinding(), fixtureEffects(), grant), {
    ok: false,
    code: "EFFECT_GRANT_EXPIRED",
  });
  assert.deepEqual(authority.consume(fixtureBinding(), fixtureEffects(), grant), NO_GRANT);
});
