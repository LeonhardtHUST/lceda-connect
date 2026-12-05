import { afterEach, expect, test, vi } from "vite-plus/test";

import {
  argsHash,
  BRIDGE_SERVICE_ID,
  BRIDGE_TOKEN_ENV,
  BRIDGE_TOKEN_HEADER,
  type TransportTargetRef,
} from "../../../src/bridge/protocol.ts";
import { DefaultBridgeChannel, runRouted } from "../../../src/eda/exec.ts";
import { DOC_PROBE_JS } from "../../../src/eda/payloads.ts";

const host = "fixed-read-fixture.invalid";
const port = 49620;
const origin = `http://${host}:${port}`;
const token = "synthetic-fixture-token";
const health = `GET ${origin}/health`;
const inventory = `GET ${origin}/eda-windows`;
const execute = `POST ${origin}/execute`;
const target: TransportTargetRef = {
  channel: "bridge",
  serverInstanceId: "synthetic-instance",
  sessionEpoch: "synthetic-session",
  transportTargetId: "synthetic-window",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function windowInventory() {
  return Response.json({
    serverInstanceId: target.serverInstanceId,
    activeWindowId: target.transportTargetId,
    count: 1,
    windows: [
      {
        windowId: target.transportTargetId,
        sessionEpoch: target.sessionEpoch,
        connected: true,
        active: true,
      },
    ],
  });
}

type MockRequest = (request: RequestInit) => Response | Promise<Response>;

function fixture(overrides: { listWindows?: MockRequest; postExecute?: MockRequest }) {
  const calls: string[] = [];
  const fallback = vi.fn(async () => {
    throw new Error("Unexpected CDP fallback");
  });
  // DefaultBridgeChannel delegates auth to the client, which checks this env var before disk.
  vi.stubEnv(BRIDGE_TOKEN_ENV, token);
  vi.stubGlobal("fetch", (async (input, init) => {
    const route = `${init?.method} ${String(input)}`;
    calls.push(route);
    if (!init) throw new Error(`Missing request init: ${route}`);
    expect(new Headers(init.headers).get(BRIDGE_TOKEN_HEADER)).toBe(token);
    switch (route) {
      case health:
        return Response.json({
          service: BRIDGE_SERVICE_ID,
          edaConnected: true,
          edaWindowCount: 1,
          serverInstanceId: target.serverInstanceId,
          documentWriteCapability: "restricted",
        });
      case inventory:
        return overrides.listWindows?.(init) ?? windowInventory();
      case execute:
        if (overrides.postExecute) return overrides.postExecute(init);
        break;
    }
    throw new Error(`Unexpected mock-fetch route: ${route}`);
  }) satisfies typeof fetch);
  return {
    calls,
    fallback,
    run: (operationId: string, signal: AbortSignal) =>
      runRouted(
        "doc_info",
        { code: DOC_PROBE_JS, operationId, signal },
        {
          routes: [
            { channel: "bridge", priority: 1 },
            { channel: "cdp", priority: 2 },
          ],
          bridge: new DefaultBridgeChannel({ host, portFirst: port, portLast: port }),
          cdp: { evalApi: fallback },
        },
      ),
  };
}

function waitForRequest<T>(entered: Promise<T>, routed: ReturnType<typeof runRouted>) {
  return Promise.race([
    entered,
    routed.then(() => {
      throw new Error("Read completed before reaching the expected mock request");
    }),
  ]);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("abort during Bridge inventory cannot dispatch a fixed read or fall back", async () => {
  const entered = deferred<RequestInit>();
  const response = deferred<Response>();
  const caller = new AbortController();
  const bridge = fixture({
    listWindows: (request) => {
      entered.resolve(request);
      // Deliberately allow the inventory response to arrive after local cancellation.
      return response.promise;
    },
  });

  const routed = bridge.run("synthetic-before-dispatch", caller.signal);
  const request = await waitForRequest(entered.promise, routed);
  caller.abort();
  response.resolve(windowInventory());

  await expect(routed).rejects.toMatchObject({ code: "TIMEOUT", details: undefined });
  expect(request.signal?.aborted).toBe(true);
  expect(bridge.calls).toEqual([health, inventory]);
  expect(bridge.fallback).not.toHaveBeenCalled();
});

test("abort after mock admission leaves the original fixed read unknown and not retryable", async () => {
  const admitted = deferred<RequestInit>();
  const caller = new AbortController();
  const operationId = "synthetic-after-admission";
  const bridge = fixture({
    postExecute: (request) => {
      const signal = request.signal;
      if (!signal || signal.aborted) throw new Error("Expected a live POST signal at admission");
      const pending = new Promise<Response>((_, reject) => {
        // This models loss of the local response, not cancellation of a remote read.
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      admitted.resolve(request);
      return pending;
    },
  });

  const routed = bridge.run(operationId, caller.signal);
  const request = await waitForRequest(admitted.promise, routed);
  caller.abort();
  await expect(routed).rejects.toEqual(
    expect.objectContaining({
      code: "OPERATION_UNKNOWN",
      details: {
        operationId,
        operationKind: "fixed_editor_read",
        normalizedArgsHash: argsHash(DOC_PROBE_JS),
        target,
        deadlineAt: expect.any(Number),
        execution: "unknown",
        retrySafe: false,
        recovery: ["status", "wait"],
      },
    }),
  );
  expect(request.signal?.reason).toBe(caller.signal.reason);
  expect(JSON.parse(String(request.body))).toMatchObject({
    code: DOC_PROBE_JS,
    operationId,
    serverInstanceId: target.serverInstanceId,
    sessionEpoch: target.sessionEpoch,
    windowId: target.transportTargetId,
  });
  expect(bridge.calls).toEqual([health, inventory, execute]);
  expect(bridge.fallback).not.toHaveBeenCalled();
});
