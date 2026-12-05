import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { z } from "zod";

import { argsHash, BRIDGE_SERVICE_ID } from "../../../src/bridge/protocol.ts";
import { cdpTargetsTool } from "../../../src/cdp/mcpTools.ts";
import { CdpSession } from "../../../src/cdp/session.ts";
import * as pathPolicy from "../../../src/core/pathPolicy.ts";
import { edaDocInfoTool, edaReadBoardTool } from "../../../src/eda/mcpTools.ts";
import type { DiscoveryResult } from "../../../src/mcp/discoveryIndex.ts";
import { createServer } from "../../../src/mcp/server.ts";
import intents from "../../fixtures/repair/discovery/intents.json" with { type: "json" };

// Keep server initialization from inspecting the real OS/network or installed editor paths.
vi.mock(import("../../../src/core/config.ts"), async (importOriginal) =>
  (await import("./synthetic-config.ts")).syntheticConfig(await importOriginal()),
);

const entryName = "lceda_discover";
const windowIntent = "列出窗口";
const port = 49184;
const endpoint = `http://127.0.0.1:${port}`;
const targetId = "synthetic-window";
const fakeDebuggerUrl = `ws://127.0.0.1:${port}/devtools/page/${targetId}`;
const fixturePath = fileURLToPath(import.meta.url);
const bridgePort = 49620;
const bridgeEndpoint = `http://127.0.0.1:${bridgePort}`;
const bridgeId = "synthetic-bridge-instance";
const bridgeWindowIntent = "列出桥接窗口";
const boardIntent = "观察 PCB 板面";
const bridgeTarget = {
  channel: "bridge",
  serverInstanceId: bridgeId,
  sessionEpoch: "synthetic-epoch",
  transportTargetId: "synthetic-win",
} as const;
const documentFixtures = [
  { name: "pcb", type: 3, uuid: "11111111-1111-4111-8111-111111111111" },
  { name: "schematic", type: 1, uuid: "22222222-2222-4222-8222-222222222222" },
  { name: "unknown", type: null, uuid: null },
] as const;
type DocumentFixture = (typeof documentFixtures)[number];

// The stub never evaluates code: it recognizes only this exact fixed identity probe.
const documentProbe = `
const d=await eda.dmt_SelectControl.getCurrentDocumentInfo();
if(d===null) return null;
if(!d || typeof d!=="object" || Array.isArray(d)) throw new Error("Document probe unavailable");
return {type:d.documentType,uuid:d.uuid};
`;
const identityRequest = z.strictObject({
  code: z.literal(documentProbe),
  windowId: z.literal(bridgeTarget.transportTargetId),
  serverInstanceId: z.literal(bridgeTarget.serverInstanceId),
  sessionEpoch: z.literal(bridgeTarget.sessionEpoch),
  operationId: z.string().min(1),
  remainingMs: z.number().int().positive(),
});

afterEach(() => vi.restoreAllMocks());

async function withSdk(
  toolsets: "cdp" | "core" | "bridge" | "eda",
  run: (fixture: {
    client: Client;
    httpRequests: string[];
    toolRequests: () => unknown[];
  }) => Promise<void>,
  document?: DocumentFixture,
) {
  const httpRequests: string[] = [];
  // All replies are in memory; a document fixture has no CDP routes or fallback fetch.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const url = input instanceof Request ? input.url : String(input);
    const request = `${method} ${url}`;
    httpRequests.push(request);
    if (!document && request === `GET ${endpoint}/json/version`) {
      return Response.json({ Browser: "Synthetic-CDP", "Protocol-Version": "1.3" });
    }
    if (!document && request === `GET ${endpoint}/json/list`) {
      return Response.json([
        {
          id: targetId,
          type: "page",
          title: "Synthetic editor window",
          url: "https://editor.invalid/board",
          webSocketDebuggerUrl: fakeDebuggerUrl,
        },
      ]);
    }
    if (request === `GET ${bridgeEndpoint}/health`) {
      return Response.json({
        service: BRIDGE_SERVICE_ID,
        edaConnected: true,
        edaWindowCount: 1,
        serverInstanceId: bridgeId,
        ...(document && { documentWriteCapability: "restricted" }),
      });
    }
    if (request === `GET ${bridgeEndpoint}/eda-windows`) {
      return Response.json({
        serverInstanceId: bridgeId,
        count: 1,
        activeWindowId: bridgeTarget.transportTargetId,
        windows: [
          {
            windowId: bridgeTarget.transportTargetId,
            connected: true,
            active: true,
            sessionEpoch: bridgeTarget.sessionEpoch,
          },
        ],
      });
    }
    if (document && request === `POST ${bridgeEndpoint}/execute`) {
      const { operationId, remainingMs } = identityRequest.parse(JSON.parse(String(init?.body)));
      return Response.json({
        success: true,
        operation: {
          operationId,
          operationKind: "fixed_editor_read",
          normalizedArgsHash: argsHash(documentProbe),
          target: bridgeTarget,
          deadlineAt: Date.now() + remainingMs,
          execution: "completed",
          retrySafe: false,
          receiptTrust: "legacy_socket",
        },
        result: document.type === null ? null : { type: document.type, uuid: document.uuid },
      });
    }
    throw new Error(`Unexpected synthetic HTTP request: ${request}`);
  });
  const connect = vi.spyOn(CdpSession, "connect").mockRejectedValue(new Error("No editor session"));
  const server = createServer({
    toolsets,
    // Use a regular file as the base so neither profile lookup nor result spill has a directory.
    env: {
      HOME: fixturePath,
      LOCALAPPDATA: fixturePath,
      LCEDA_CONNECT_HOME: fixturePath,
      LCEDA_BRIDGE_PORT_FIRST: String(bridgePort),
      LCEDA_BRIDGE_PORT_LAST: String(bridgePort),
    },
  });
  const client = new Client({ name: "observe-after-discovery-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const send = vi.spyOn(clientTransport, "send");
  const toolRequests = () =>
    send.mock.calls.flatMap(([message]) =>
      "method" in message && (message.method === "tools/call" || message.method === "tools/list")
        ? [{ method: message.method, ...("params" in message && { params: message.params }) }]
        : [],
    );
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run({ client, httpRequests, toolRequests });
  } finally {
    await client.close();
    await server.close();
    expect(connect).not.toHaveBeenCalled();
  }
}

async function discover(client: Client, query: string, limit?: number) {
  const { tools } = await client.listTools();
  const entry = tools.find(({ name }) => name === entryName);
  if (!entry) throw new Error("Missing registered discovery entry");
  const result = await client.callTool({
    name: entry.name,
    arguments: { query, ...(limit !== undefined && { limit }) },
  });
  expect(result.isError).toBeFalsy();
  expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
  if (!result.structuredContent) throw new Error("Missing structured discovery result");
  return result.structuredContent as unknown as DiscoveryResult;
}

function discoveryRequests(query: string, limit?: number) {
  return [
    { method: "tools/list" },
    {
      method: "tools/call",
      params: { name: entryName, arguments: { query, ...(limit !== undefined && { limit }) } },
    },
  ];
}

test("synthetic SDK schema reachability: Chinese window intent reaches one mocked built-in read", async () => {
  await withSdk("cdp", async ({ client, httpRequests, toolRequests }) => {
    const discovery = await discover(client, windowIntent);
    expect(discovery).toMatchObject({ registryKnown: true, matchedBy: "intent_alias", total: 1 });
    expect(discovery.hits).toHaveLength(1);
    const [hit] = discovery.hits;
    expect(hit).toMatchObject({
      registered: true,
      availability: "available",
      hostExposure: "unknown",
    });
    expect(hit).not.toHaveProperty("loadAction");
    const ref = hit.inputSchemaRef;
    if (!ref) throw new Error("Missing schema reference");
    expect(ref.method).toBe("tools/list");
    expect(ref.toolName).toBe(hit.toolName);

    const list = await client.listTools();
    expect(list.nextCursor).toBeUndefined();
    const matches = list.tools.filter(({ name }) => name === ref.toolName);
    expect(matches).toHaveLength(1);
    const [tool] = matches;
    // Pin the only handler permitted by this fixture independently of discovery/effect metadata.
    expect(tool.name).toBe("cdp_targets");
    expect(tool.inputSchema).toEqual(
      z.toJSONSchema(z.object(cdpTargetsTool.input), { target: "draft-7", io: "input" }),
    );
    expect(httpRequests).toEqual([]);

    const args = { port };
    const result = await client.callTool({ name: tool.name, arguments: args });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
    expect(result.structuredContent).toMatchObject({
      port,
      endpoint,
      browser: "Synthetic-CDP",
      targets: [{ id: targetId, type: "page", title: "Synthetic editor window" }],
    });
    expect(JSON.stringify(result)).not.toContain(fakeDebuggerUrl);
    expect(toolRequests()).toEqual([
      ...discoveryRequests(windowIntent),
      { method: "tools/list" },
      { method: "tools/call", params: { name: tool.name, arguments: args } },
    ]);
    expect(httpRequests).toEqual([`GET ${endpoint}/json/version`, `GET ${endpoint}/json/list`]);
  });
});

test("synthetic Bridge window intent reaches only a local inventoried observation", async () => {
  await withSdk("bridge", async ({ client, httpRequests, toolRequests }) => {
    const discovery = await discover(client, bridgeWindowIntent);
    expect(discovery).toMatchObject({ matchedBy: "intent_alias", registryKnown: true, total: 1 });
    expect(discovery.hits).toHaveLength(1);
    const hit = discovery.hits[0]!;
    expect(hit).toMatchObject({
      toolName: "bridge_windows",
      availability: "available",
      hostExposure: "unknown",
      inputSchemaRef: { method: "tools/list", toolName: "bridge_windows" },
      preconditions: expect.arrayContaining(["unique_bridge_endpoint"]),
    });
    expect(hit).not.toHaveProperty("loadAction");
    expect(httpRequests).toEqual([]);
    const { tools, nextCursor } = await client.listTools();
    expect(nextCursor).toBeUndefined();
    const observers = tools.filter(({ name }) => name === hit.inputSchemaRef?.toolName);
    expect(observers).toHaveLength(1);
    const observer = observers[0]!;
    // The fixture allows this exact observer independently of discovery metadata.
    expect(observer.name).toBe("bridge_windows");
    expect(observer.inputSchema).toMatchObject({ type: "object", properties: {} });
    const observed = await client.callTool({ name: observer.name, arguments: {} });
    expect(observed.isError).toBeFalsy();
    expect(observed.structuredContent).toMatchObject({
      port: bridgePort,
      instanceVerified: true,
      windows: [{ windowId: "synthetic-win", connected: true }],
    });
    expect(toolRequests()).toEqual([
      ...discoveryRequests(bridgeWindowIntent),
      { method: "tools/list" },
      { method: "tools/call", params: { name: observer.name, arguments: {} } },
    ]);
    expect(httpRequests).toEqual([
      `GET ${bridgeEndpoint}/health`,
      `GET ${bridgeEndpoint}/eda-windows`,
    ]);
  });
});

test.each(documentFixtures)(
  "synthetic SDK PCB intent ($name) stops at document identity",
  async (document) => {
    const resolveWritePath = vi
      .spyOn(pathPolicy, "resolveMcpWritePath")
      .mockRejectedValue(new Error("This fixture does not authorize an output path"));

    await withSdk(
      "eda",
      async ({ client, httpRequests, toolRequests }) => {
        const discovery = await discover(client, boardIntent);
        expect(discovery).toMatchObject({
          registryKnown: true,
          matchedBy: "intent_alias",
          total: 2,
        });
        expect(discovery.hits.map(({ toolName }) => toolName)).toEqual([
          "eda_read_board",
          "eda_doc_info",
        ]);
        const [board, identity] = discovery.hits;
        expect(board.preconditions).toEqual([
          "registered_schema",
          "host_exposure_unverified",
          "unique_editor_target",
          "expected_pcb_identity",
        ]);
        expect(board.effectSpec).toEqual({
          source: "discovery_metadata",
          knownEffects: ["read", "local_connection"],
          conditionalEffects: [
            {
              when: "outDir_supplied",
              knownEffects: ["file_write"],
              preconditions: ["authorized_output_path", "authorized_effects"],
            },
          ],
        });

        const { tools, nextCursor } = await client.listTools();
        expect(nextCursor).toBeUndefined();
        for (const [hit, definition] of [
          [board, edaReadBoardTool],
          [identity, edaDocInfoTool],
        ] as const) {
          expect(hit).toMatchObject({
            registered: true,
            availability: "available",
            hostExposure: "unknown",
            minimumExample: {},
          });
          expect(hit).not.toHaveProperty("loadAction");
          expect(hit.inputSchemaRef).toEqual({ method: "tools/list", toolName: definition.name });
          const matches = tools.filter(({ name }) => name === hit.inputSchemaRef?.toolName);
          expect(matches).toHaveLength(1);
          expect(matches[0].inputSchema).toEqual(
            z.toJSONSchema(z.object(definition.input), { target: "draft-7", io: "input" }),
          );
          if (definition.name === "eda_read_board") {
            expect(matches[0].inputSchema.properties?.outDir).toMatchObject({ type: "string" });
            expect(matches[0].inputSchema.required ?? []).not.toContain("outDir");
          } else {
            expect(matches[0].inputSchema.properties).not.toHaveProperty("outDir");
          }
        }
        expect(httpRequests).toEqual([]);

        // Discovery is not an execution plan or grant. Pin the only approved SDK call and
        // target independently. Even a PCB match is identity evidence, not a board observation.
        const observer = {
          name: "eda_doc_info",
          arguments: { windowId: bridgeTarget.transportTargetId },
        };
        const observed = await client.callTool(observer);
        expect(observed.isError).toBeFalsy();
        const expectedIdentity = {
          channel: "bridge",
          attempts: [{ channel: "bridge", priority: 1, ok: true }],
          doc_type: document.type,
          doc_type_name: document.name,
          uuid: document.uuid,
        };
        expect(observed.structuredContent).toEqual(expectedIdentity);
        expect(observed.content).toEqual([{ type: "text", text: expect.any(String) }]);
        expect(JSON.parse((observed.content as { text: string }[])[0].text)).toEqual(
          expectedIdentity,
        );
        // Exact traces exclude board/open/route calls, output arguments, and grant traffic.
        expect(toolRequests()).toEqual([
          ...discoveryRequests(boardIntent),
          { method: "tools/list" },
          { method: "tools/call", params: observer },
        ]);
        expect(httpRequests).toEqual([
          `GET ${bridgeEndpoint}/health`,
          `GET ${bridgeEndpoint}/eda-windows`,
          `POST ${bridgeEndpoint}/execute`,
        ]);
        expect(resolveWritePath).not.toHaveBeenCalled();
      },
      document,
    );
  },
);

test("synthetic SDK mixed control reports both registered and disabled parts without dispatch", async () => {
  const query = `${bridgeWindowIntent}，然后截屏`;
  await withSdk("bridge", async ({ client, httpRequests, toolRequests }) => {
    const discovery = await discover(client, query);
    expect(discovery).toMatchObject({ matchedBy: "intent_alias", registryKnown: true });
    expect(discovery.hits.map(({ toolName, availability }) => [toolName, availability])).toEqual([
      ["bridge_windows", "available"],
      ["cdp_screenshot", "disabled_by_toolset"],
      ["cdp_targets", "disabled_by_toolset"],
    ]);
    for (const hit of discovery.hits.slice(1)) {
      expect(hit).toMatchObject({
        inputSchemaRef: null,
        minimumExample: null,
        hostExposure: "not_registered",
      });
      expect(hit).not.toHaveProperty("loadAction");
    }
    expect(discovery.intentPrimaryCoverage).toEqual({ total: 2, returned: 2 });

    const capped = await discover(client, query, 1);
    expect(capped).toMatchObject({
      total: 3,
      intentPrimaryCoverage: { total: 2, returned: 1 },
      hits: [{ toolName: "bridge_windows", availability: "available", hostExposure: "unknown" }],
    });
    expect(toolRequests()).toEqual([...discoveryRequests(query), ...discoveryRequests(query, 1)]);
    expect(httpRequests).toEqual([]);
  });
});

test("synthetic SDK core control: disabled intent has no schema and dispatches no read", async () => {
  await withSdk("core", async ({ client, httpRequests, toolRequests }) => {
    const discovery = await discover(client, windowIntent);
    expect(discovery).toMatchObject({
      registryKnown: true,
      matchedBy: "intent_alias",
      total: 1,
      hits: [
        {
          toolName: "cdp_targets",
          availability: "disabled_by_toolset",
          registered: false,
          hostExposure: "not_registered",
          inputSchemaRef: null,
          minimumExample: null,
        },
      ],
    });
    const [hit] = discovery.hits;
    expect(hit).not.toHaveProperty("loadAction");
    const list = await client.listTools();
    expect(list.nextCursor).toBeUndefined();
    expect(list.tools.some(({ name }) => name === hit.toolName)).toBe(false);
    expect(toolRequests()).toEqual([...discoveryRequests(windowIntent), { method: "tools/list" }]);
    expect(httpRequests).toEqual([]);
  });
});

test("synthetic SDK unresolved control: a negative intent dispatches no follow-up", async () => {
  const query = intents.negative.find((intent) => intent === "不要打开原理图");
  if (!query) throw new Error("Missing negated intent fixture");
  await withSdk("cdp", async ({ client, httpRequests, toolRequests }) => {
    expect(await discover(client, query)).toMatchObject({
      matchedBy: "none",
      total: 0,
      hits: [],
    });
    expect(toolRequests()).toEqual(discoveryRequests(query));
    expect(httpRequests).toEqual([]);
  });
});
