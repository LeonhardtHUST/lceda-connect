import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, vi } from "vite-plus/test";

import type { DiscoveryResult } from "../../../src/mcp/discoveryIndex.ts";
import { allTools, type ToolsetSelection } from "../../../src/mcp/registry.ts";
import { createServer } from "../../../src/mcp/server.ts";

// Keep server initialization from inspecting the real OS/network or installed editor paths.
vi.mock(import("../../../src/core/config.ts"), async (importOriginal) =>
  (await import("./synthetic-config.ts")).syntheticConfig(await importOriginal()),
);

const entryName = "lceda_discover";
const fixturePath = fileURLToPath(import.meta.url);
// A path that is not an assets directory: the optional API docs are then genuinely absent.
const missingAssets = `${fixturePath}.no-assets`;
const catalog = allTools();

async function withServer<T>(
  toolsets: ToolsetSelection,
  env: NodeJS.ProcessEnv,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createServer({ toolsets, env });
  const client = new Client({ name: "registry-exactness-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function exact(client: Client, query: string): Promise<DiscoveryResult> {
  const response = await client.callTool({
    name: entryName,
    arguments: { query, limit: 1 },
  });
  expect(response.isError, query).toBeFalsy();
  if (!response.structuredContent) throw new Error(`missing discovery result for ${query}`);
  return response.structuredContent as unknown as DiscoveryResult;
}

function listedNames(tools: readonly { name: string }[]): string[] {
  return tools.map(({ name }) => name);
}

test("every tool the server actually registers is exactly discoverable with accurate availability", async () => {
  await withServer("all", { LCEDA_CONNECT_HOME: fixturePath }, async (client) => {
    const { tools, nextCursor } = await client.listTools();
    expect(nextCursor).toBeUndefined();
    const listed = listedNames(tools);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed).toEqual(expect.arrayContaining(["cdp_doc_open", "cdp_input"]));

    const seen = new Set<string>();
    for (const name of listed) {
      const definition = catalog.find((tool) => tool.name === name);
      if (!definition) throw new Error(`registered tool ${name} is missing from the local catalog`);
      const platformBlocked =
        definition.platforms !== undefined && !definition.platforms.includes(process.platform);
      const found = await exact(client, name);
      expect(found, name).toMatchObject({
        matchedBy: "exact_name",
        registryKnown: true,
        registeredCount: listed.length,
        total: 1,
        hits: [
          {
            toolName: name,
            registered: true,
            // A registered tool is available at the service unless this platform excludes it, even
            // though no Host exposure or loading evidence exists in this process. The service-side
            // execution declaration is reported separately and never changes exposure.
            availability: platformBlocked ? "missing_dependency" : "available",
            hostExposure: "unknown",
            inputSchemaRef: { method: "tools/list", toolName: name },
          },
        ],
      });
      const hit = found.hits[0]!;
      if (platformBlocked) expect(hit.preconditions, name).toContain("supported_platform");
      expect(hit, name).not.toHaveProperty("loadAction");
      // No Host loading mechanism is observed here, so a not_loaded status must not appear.
      expect(hit.availability, name).not.toBe("not_loaded");
      seen.add(name);
    }
    expect([...seen].sort()).toEqual([...listed].sort());
  });
});

test("toolset exclusion is reported per actual catalog entry, not by the static ledger", async () => {
  await withServer("core", { LCEDA_CONNECT_HOME: fixturePath }, async (client) => {
    const { tools } = await client.listTools();
    const listed = new Set(listedNames(tools));
    expect(listed.has(entryName)).toBe(true);
    const excluded = catalog.map(({ name }) => name).filter((name) => !listed.has(name));
    expect(excluded.length).toBeGreaterThan(0);
    expect(excluded).toEqual(expect.arrayContaining(["cdp_doc_open", "cdp_input"]));

    for (const name of excluded) {
      const found = await exact(client, name);
      expect(found, name).toMatchObject({
        matchedBy: "exact_name",
        registeredCount: listed.size,
        hits: [
          {
            toolName: name,
            registered: false,
            availability: "disabled_by_toolset",
            hostExposure: "not_registered",
            inputSchemaRef: null,
            minimumExample: null,
            preconditions: expect.arrayContaining([
              "registered_schema",
              "server_toolset_configuration",
            ]),
          },
        ],
      });
      expect(found.hits[0], name).not.toHaveProperty("loadAction");
      // Being excluded by toolset is not evidence that a Host can load the schema later.
      expect(found.hits[0]!.availability, name).not.toBe("not_loaded");
    }
  });
});

test("a missing optional dependency is reported as missing_dependency for the actual registry", async () => {
  await withServer(
    "all",
    { LCEDA_CONNECT_HOME: fixturePath, LCEDA_CONNECT_ASSETS: missingAssets },
    async (client) => {
      const { tools } = await client.listTools();
      const listed = new Set(listedNames(tools));
      const apiTools = catalog.filter(({ toolset }) => toolset === "api").map(({ name }) => name);
      expect(apiTools.length).toBeGreaterThan(0);
      for (const name of apiTools) {
        expect(listed.has(name), name).toBe(false);
        const found = await exact(client, name);
        expect(found, name).toMatchObject({
          matchedBy: "exact_name",
          registeredCount: listed.size,
          hits: [
            {
              toolName: name,
              registered: false,
              availability: "missing_dependency",
              hostExposure: "not_registered",
              inputSchemaRef: null,
              minimumExample: null,
              preconditions: expect.arrayContaining(["registered_schema", "dependency"]),
            },
          ],
        });
        expect(found.hits[0], name).not.toHaveProperty("loadAction");
      }
      // The tools whose optional assets are present still report available.
      const firstReadable = [...listed][0]!;
      expect((await exact(client, firstReadable)).hits[0]).toMatchObject({
        availability: "available",
        registered: true,
      });
    },
  );
});

test.each(["all", "core", "live", "offline", "cdp"] as const)(
  "the core discovery entry stays registered with trusted instructions under toolset %s",
  async (toolsets) => {
    await withServer(toolsets, { LCEDA_CONNECT_HOME: fixturePath }, async (client) => {
      const { tools } = await client.listTools();
      const entry = tools.find(({ name }) => name === entryName);
      expect(entry).toBeDefined();
      expect(entry!.inputSchema).toMatchObject({
        type: "object",
        required: expect.arrayContaining(["query"]),
      });
      expect(client.getInstructions()).toContain(entryName);
      // The entry answers a natural-language intent even when the target tool is excluded.
      const found = await exact(client, "切换文档");
      expect(found.matchedBy).toBe("intent_alias");
      expect(found.hits.map(({ toolName }) => toolName)).toEqual(["cdp_doc_open"]);
    });
  },
);

test("a documented ledger verb stays documented_only and never becomes a registration", async () => {
  // This id is present in the 124-verb capability ledger but is not an MCP tool name.
  const ledgerOnly = "read_board_state";
  expect(catalog.some(({ name }) => name === ledgerOnly)).toBe(false);
  await withServer("all", { LCEDA_CONNECT_HOME: fixturePath }, async (client) => {
    const found = await exact(client, ledgerOnly);
    expect(found).toMatchObject({
      matchedBy: "legacy_id",
      registryKnown: true,
      hits: [
        {
          capabilityId: ledgerOnly,
          toolName: null,
          availability: "documented_only",
          registered: false,
          hostExposure: "not_registered",
          inputSchemaRef: null,
          minimumExample: null,
        },
      ],
    });
    expect(found.hits[0]).not.toHaveProperty("loadAction");
  });
});
