import assert from "node:assert/strict";
import path from "node:path";

import { test } from "vite-plus/test";

import { createEffectAuthority } from "../../../src/core/effectPolicy.ts";
import type { EffectAuthority } from "../../../src/core/effectPolicy.ts";
import type { RunOptions } from "../../../src/core/exec.ts";
import { createRuntimePolicy } from "../../../src/core/runtimePolicy.ts";

const cwd = path.resolve("synthetic-runtime-cancel-fixture");
const executable = path.join(cwd, "fixture.exe");
const entrypoint = path.join(cwd, "fixture.data");
const request = {
  runtimeId: "fixture-runtime",
  args: ["fixture-arg"],
  callerId: "fixture-operator",
  taskId: "fixture-task",
  operationId: "fixture-operation",
};
const allowed = { network: "allow" } as const;
const notStarted = { ok: false, code: "CANCELLED", execution: "not_started" };
const result = { code: 0, stdout: "synthetic", stderr: "", timedOut: false };
const stages = ["executable", "entrypoint", "cwd"] as const;
type Stage = (typeof stages)[number];

function fixture(
  check: (stage: Stage, value: string) => Promise<string> = async (_stage, value) => value,
  onLaunch: (options?: RunOptions) => void = () => {},
) {
  const calls: string[] = [];
  const authority = createEffectAuthority(() => true);
  const consume: EffectAuthority["consume"] = (...args) => {
    calls.push("consume");
    return authority.consume(...args);
  };
  const policy = createRuntimePolicy(
    [
      {
        id: request.runtimeId,
        executable: { path: executable, sha256: "a".repeat(64) },
        entrypoint: { path: entrypoint, sha256: "b".repeat(64) },
        cwd,
        allowArgs: (args) => {
          calls.push("args");
          return args.length === 1 && args[0] === "fixture-arg";
        },
        timeoutMs: 100,
      },
    ],
    { issue: authority.issue, consume },
    {
      verifyFile: (pin) => {
        const stage = pin.path === executable ? "executable" : "entrypoint";
        calls.push(stage);
        return check(stage, pin.path);
      },
      resolveDirectory: (dir) => {
        calls.push("cwd");
        return check("cwd", dir);
      },
      launch: async (_program, _args, options) => {
        calls.push("launch");
        onLaunch(options);
        return result;
      },
    },
  );
  async function issueGrant() {
    const prepared = await policy.prepare(request, allowed);
    assert.ok(prepared.ok);
    const grant = await authority.issue(prepared.plan.binding, prepared.plan.effects);
    assert.ok(grant);
    calls.length = 0;
    return grant;
  }
  return { calls, issueGrant, policy };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const method of ["prepare", "execute"] as const) {
  test(`${method} does not inspect a request that was already aborted`, async () => {
    const { calls, policy } = fixture();
    const unreadable = new Proxy(request, {
      get: (_, key) => assert.fail(`Unexpected request read: ${String(key)}`),
    });
    assert.deepEqual(
      await policy[method](unreadable, { ...allowed, signal: AbortSignal.abort() }),
      notStarted,
    );
    assert.deepEqual(calls, []);
  });

  for (const [index, stage] of stages.entries()) {
    test(`${method} stops before dispatch when aborted during ${stage} verification`, async () => {
      const controller = new AbortController();
      const entered = deferred<string>();
      const checked = deferred<string>();
      let pause = false;
      const { calls, issueGrant, policy } = fixture((current, value) => {
        if (!pause || current !== stage) return Promise.resolve(value);
        entered.resolve(value);
        return checked.promise;
      });
      const grant = method === "execute" ? await issueGrant() : undefined;
      pause = true;
      const pending = policy[method](request, { ...allowed, signal: controller.signal }, grant);
      const value = await entered.promise;
      controller.abort();
      checked.resolve(value);

      assert.deepEqual(await pending, notStarted);
      assert.deepEqual(calls, ["args", ...stages.slice(0, index + 1)]);
      if (method === "execute") {
        pause = false;
        assert.deepEqual(await policy.execute(request, allowed, grant), { ok: true, result });
      }
    });
  }
}

test("execute rechecks cancellation after verification resolves and before consuming the grant", async () => {
  const controller = new AbortController();
  const entered = deferred<string>();
  const checked = deferred<string>();
  let pause = false;
  const { calls, issueGrant, policy } = fixture((stage, value) => {
    if (!pause || stage !== "cwd") return Promise.resolve(value);
    entered.resolve(value);
    return checked.promise;
  });
  const grant = await issueGrant();
  pause = true;
  const pending = policy.execute(request, { ...allowed, signal: controller.signal }, grant);
  checked.resolve(await entered.promise);
  // The resolver continuation can finish before this abort; the execute continuation cannot.
  queueMicrotask(() => controller.abort());
  assert.deepEqual(await pending, notStarted);
  assert.deepEqual(calls, ["args", ...stages]);
});

test("execute preserves the launcher's cancellation rejection once dispatched", async () => {
  const controller = new AbortController();
  const cancellation = Object.assign(new Error("Synthetic launcher cancellation"), {
    name: "AbortError",
    code: "CANCELLED",
  });
  const { calls, issueGrant, policy } = fixture(undefined, (options) => {
    assert.equal(options?.signal, controller.signal);
    assert.equal(controller.signal.aborted, false);
    controller.abort();
    throw cancellation;
  });
  const grant = await issueGrant();
  await assert.rejects(
    policy.execute(request, { ...allowed, signal: controller.signal }, grant),
    (error: unknown) => error === cancellation,
  );
  assert.deepEqual(calls, ["args", ...stages, "consume", "launch"]);
});
