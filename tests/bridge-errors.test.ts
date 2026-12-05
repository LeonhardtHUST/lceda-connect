import { expect, test, vi } from "vite-plus/test";

import {
  BridgeClient,
  BridgeClientError,
  discoverCandidates,
  health,
} from "../src/bridge/client.ts";
import { runBridgeClientCommand } from "../src/bridge/cli.ts";
import { BRIDGE_PORT_START, BRIDGE_PORT_END, BRIDGE_SERVICE_ID } from "../src/bridge/protocol.ts";
import { createMemoryIo } from "../src/core/io.ts";
import { DefaultBridgeChannel, runRouted } from "../src/eda/exec.ts";
import { DOC_PROBE_JS } from "../src/eda/payloads.ts";

for (const [transportCode, expectedCode] of [
  ["ECONNREFUSED", "NO_BRIDGE"],
  ["ECONNRESET", "PROTOCOL"],
  ["EHOSTUNREACH", "PROTOCOL"],
  ["ENOTFOUND", "PROTOCOL"],
  ["EACCES", "PROTOCOL"],
]) {
  test(`bridge health 对 ${transportCode} 返回 ${expectedCode}`, async () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("transport failed"), { code: transportCode }),
    });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
    try {
      const result = await health(49620).catch((caught: unknown) => caught);
      expect(result).toBeInstanceOf(BridgeClientError);
      expect((result as BridgeClientError).code).toBe(expectedCode);
    } finally {
      vi.unstubAllGlobals();
    }
  });
}

test("Bridge health does not treat mixed multi-address failures as refusal", async () => {
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  const unreachable = Object.assign(new Error("unreachable"), { code: "EHOSTUNREACH" });
  const transport = (errors: Error[]) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new AggregateError(errors), { code: "ECONNREFUSED" }),
    });
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(transport([refused, unreachable]))
    .mockRejectedValueOnce(transport([refused, refused]));
  vi.stubGlobal("fetch", fetch);
  try {
    await expect(health(49620)).rejects.toMatchObject({ code: "PROTOCOL" });
    await expect(health(49620)).rejects.toMatchObject({ code: "NO_BRIDGE" });
  } finally {
    vi.unstubAllGlobals();
  }
});

const healthy = {
  service: BRIDGE_SERVICE_ID,
  edaConnected: true,
  edaWindowCount: 1,
  serverInstanceId: "fixture-instance",
  documentWriteCapability: "restricted",
};
const refused = () =>
  new TypeError("synthetic connection refused", {
    cause: Object.assign(new Error("synthetic transport"), { code: "ECONNREFUSED" }),
  });
const cdpRoutes = [
  { channel: "bridge", priority: 1 },
  { channel: "cdp", priority: 2 },
] as const;
const runDoc = (first: number, last: number, fallback: () => Promise<unknown>) =>
  runRouted(
    "doc_info",
    { code: DOC_PROBE_JS },
    {
      routes: cdpRoutes,
      bridge: new DefaultBridgeChannel({ portFirst: first, portLast: last }),
      cdp: { evalApi: fallback },
    },
  );

const unresolvedCases = [
  {
    label: "401",
    code: "BRIDGE_UNAUTHORIZED",
    reply: () => new Response("synthetic body", { status: 401 }),
  },
  { label: "403", code: "PROTOCOL", reply: () => new Response(null, { status: 403 }) },
  { label: "404", code: "PROTOCOL", reply: () => new Response(null, { status: 404 }) },
  { label: "503", code: "PROTOCOL", reply: () => Response.json(healthy, { status: 503 }) },
  { label: "bad body", code: "PROTOCOL", reply: () => new Response("unparsed marker") },
  {
    label: "wrong service",
    code: "PROTOCOL",
    reply: () => Response.json({ ...healthy, service: "other" }),
  },
  {
    label: "missing availability",
    code: "PROTOCOL",
    reply: () => Response.json({ ...healthy, edaConnected: undefined }),
  },
  {
    label: "contradictory availability",
    code: "PROTOCOL",
    reply: () => Response.json({ ...healthy, edaConnected: false }),
  },
  {
    label: "timeout",
    code: "TIMEOUT",
    reply: () => {
      throw new DOMException("fixture request", "TimeoutError");
    },
  },
  {
    label: "reset",
    code: "PROTOCOL",
    reply: () => {
      throw Object.assign(new Error("fixture reset"), { code: "ECONNRESET" });
    },
  },
];

test.each(unresolvedCases)(
  "Bridge candidate $label remains unresolved and blocks fallback",
  async ({ code, reply }) => {
    const used: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = new URL(String(input));
      used.push(`${init?.method} ${url.port}${url.pathname}`);
      if (url.port === "49620") throw refused();
      return reply();
    });
    const fallback = vi.fn(async () => ({ type: 3 }));
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(runDoc(49620, 49621, fallback)).rejects.toMatchObject({
        code: "BRIDGE_DISCOVERY_INCOMPLETE",
        details: { unresolved: [{ port: 49621, reasonCode: code }] },
      });
      expect(used.sort()).toEqual(["GET 49620/health", "GET 49621/health"]);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

test("fully observed Bridge absence permits one unbound fixed read on CDP", async () => {
  const fallback = vi.fn(async () => ({ type: 3 }));
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    throw refused();
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const result = await runDoc(49620, 49621, fallback);
    expect(result).toMatchObject({ channel: "cdp", result: { type: 3 } });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fallback).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});

test("known health plus confirmed refusal is a complete discovery; unknown siblings are not", async () => {
  let unknown = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.port === "49620") return Response.json(healthy);
    if (unknown) return new Response(null, { status: 503 });
    throw refused();
  });
  vi.stubGlobal("fetch", fetch);
  const range = { portFirst: 49620, portLast: 49621 };
  try {
    expect(await discoverCandidates(range)).toEqual([
      { port: 49620, host: "127.0.0.1", health: healthy },
    ]);
    unknown = true;
    await expect(BridgeClient.discover(range)).rejects.toMatchObject({
      code: "BRIDGE_DISCOVERY_INCOMPLETE",
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

test("Bridge CLI auto discovery does not reconnect to a healthy sibling after an unresolved probe", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(init?.method).toBe("GET");
    expect(url.pathname).toBe("/health");
    if (url.port === String(BRIDGE_PORT_START)) return Response.json(healthy);
    if (url.port === String(BRIDGE_PORT_START + 1)) return new Response(null, { status: 503 });
    throw refused();
  });
  vi.stubGlobal("fetch", fetch);
  try {
    const io = createMemoryIo();
    expect(await runBridgeClientCommand(["exec", "--code", DOC_PROBE_JS], io, {})).toBe(4);
    expect(io.errors.join("\n")).toContain("未能完整核验");
    expect(fetch).toHaveBeenCalledTimes(BRIDGE_PORT_END - BRIDGE_PORT_START + 1);
    expect(fetch.mock.calls.every(([input]) => new URL(String(input)).pathname === "/health")).toBe(
      true,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a cancelled Bridge discovery never treats an unstarted enumeration as absence", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    const controller = new AbortController();
    controller.abort();
    await expect(discoverCandidates({ signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

for (const name of ["TimeoutError", "AbortError"]) {
  test(`bridge health 保留 ${name} 的超时语义`, async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("deadline", name)));
    try {
      const result = await health(49620).catch((caught: unknown) => caught);
      expect(result).toBeInstanceOf(BridgeClientError);
      expect((result as BridgeClientError).code).toBe("TIMEOUT");
    } finally {
      vi.unstubAllGlobals();
    }
  });
}
