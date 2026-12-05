import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, vi } from "vite-plus/test";

import type { DiscoveryResult } from "../../../src/mcp/discoveryIndex.ts";
import { createServer } from "../../../src/mcp/server.ts";
import intents from "../../fixtures/repair/discovery/intents.json" with { type: "json" };

vi.mock(import("../../../src/core/config.ts"), async (importOriginal) =>
  (await import("./synthetic-config.ts")).syntheticConfig(await importOriginal()),
);

const entryName = "lceda_discover";
// Local regression budget for the JSON reference. No tokenizer is available in this environment,
// so the test does not claim a token count. It is still a conservative upper bound for the A27
// 1,500-token entry budget: ordinary tokens each cover at least one UTF-8 byte, so a serialized
// entry below 1,500 bytes cannot exceed 1,500 tokens for a byte-level tokenizer (o200k_base included).
const entryBudgetBytes = 1_500;
const emitReference = process.env.LCEDA_EMIT_DISCOVERY_REFERENCE === "1";

function emitReferenceFrame(frame: Record<string, unknown>): void {
  if (emitReference) console.info(`A27_REFERENCE_V1 ${JSON.stringify(frame)}`);
}

function jsonUtf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

async function withServer<T>(toolsets: "all" | "core", run: (client: Client) => Promise<T>) {
  const server = createServer({
    toolsets,
    // Do not inherit Host toolset or API-asset overrides. Using an existing regular file
    // as the home path also prevents result spill from writing if a response grows too large.
    env: { LCEDA_CONNECT_HOME: fileURLToPath(import.meta.url) },
  });
  const client = new Client({ name: "reference-cost-test", version: "1.0.0" });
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

async function measureList(client: Client) {
  const list = await client.listTools();
  expect(list.nextCursor, "reference must include the entire tools/list result").toBeUndefined();
  const entry = list.tools.find(({ name }) => name === entryName);
  const instructions = client.getInstructions();
  if (!entry || !instructions) throw new Error("missing discovery schema or server instructions");
  const entryList = { tools: [entry] };
  return {
    list,
    entry,
    instructions,
    bytes: {
      toolsList: jsonUtf8Bytes(list),
      instructions: jsonUtf8Bytes(instructions),
      toolsListWithInstructions: jsonUtf8Bytes({ ...list, instructions }),
      entryList: jsonUtf8Bytes(entryList),
      entryWithInstructions: jsonUtf8Bytes({ ...entryList, instructions }),
    },
  };
}

async function measureQuery(client: Client, toolsets: "all" | "core", query: string) {
  // Even intents naming editor actions are only strings passed to the discovery handler.
  const request = { name: entryName, arguments: { query } };
  const response = await client.callTool(request);
  expect(response.isError, query).toBeFalsy();
  const discovery = response.structuredContent as unknown as DiscoveryResult | undefined;
  if (!discovery) throw new Error(`missing discovery result for ${query}`);
  return {
    toolsets,
    query,
    discovery,
    requestBytes: jsonUtf8Bytes(request),
    // Count the whole SDK result, including both text and structuredContent when present.
    resultBytes: jsonUtf8Bytes(response),
    reference: emitReference
      ? { request: JSON.stringify(request), result: JSON.stringify(response) }
      : null,
  };
}

type Attempt = Awaited<ReturnType<typeof measureQuery>>;

function totals(attempts: Attempt[]) {
  const requestBytes = attempts.reduce((sum, row) => sum + row.requestBytes, 0);
  const resultBytes = attempts.reduce((sum, row) => sum + row.resultBytes, 0);
  return {
    count: attempts.length,
    requestBytes,
    resultBytes,
    totalBytes: requestBytes + resultBytes,
  };
}

test("W09 A27: real MCP discovery reference bytes and fixture coverage (not Host cost)", async () => {
  const disabledIntent = intents.positive.find(({ query }) => query === "查看当前文档");
  if (!disabledIntent) throw new Error("missing current-document control intent");

  const full = await withServer("all", async (client) => {
    const listing = await measureList(client);
    const positives: Attempt[] = [];
    const negatives: Attempt[] = [];
    for (const { query } of intents.positive)
      positives.push(await measureQuery(client, "all", query));
    for (const query of intents.negative) negatives.push(await measureQuery(client, "all", query));
    return { ...listing, positives, negatives };
  });
  const core = await withServer("core", async (client) => ({
    ...(await measureList(client)),
    disabled: await measureQuery(client, "core", disabledIntent.query),
  }));

  expect(full.entry.inputSchema).toMatchObject({
    type: "object",
    required: expect.arrayContaining(["query"]),
    properties: { query: { type: "string" } },
  });
  expect(full.instructions).toContain(entryName);
  expect(core.entry).toEqual(full.entry);
  expect(core.instructions).toEqual(full.instructions);
  expect(full.bytes.entryWithInstructions).toBeLessThanOrEqual(entryBudgetBytes);
  expect(full.bytes.entryWithInstructions).toBeLessThan(full.bytes.toolsListWithInstructions);

  const fullSchemas = new Map(full.list.tools.map((tool) => [tool.name, tool.inputSchema]));
  const coreNames = new Set(core.list.tools.map(({ name }) => name));
  const coveredQueries: Attempt[] = [];
  const coveredNames = new Set<string>();
  let expectedReferences = 0;
  let coveredReferences = 0;
  for (const [i, { query, primary, related }] of intents.positive.entries()) {
    const attempt = full.positives[i]!;
    const expectedNames = [...primary, ...related];
    const { discovery } = attempt;
    expect(discovery, query).toMatchObject({
      matchedBy: "intent_alias",
      registryKnown: true,
      registeredCount: fullSchemas.size,
      total: expectedNames.length,
    });
    expect(
      discovery.hits.map(({ toolName }) => toolName),
      query,
    ).toEqual(expectedNames);
    if (primary.length > 1) {
      expect(discovery.intentPrimaryCoverage, query).toEqual({
        total: primary.length,
        returned: primary.length,
      });
    } else {
      expect(discovery, query).not.toHaveProperty("intentPrimaryCoverage");
    }
    if (primary.includes("eda_read_board")) {
      expect(discovery.hits[0]).toMatchObject({
        preconditions: expect.arrayContaining(["unique_editor_target", "expected_pcb_identity"]),
        effectSpec: {
          knownEffects: ["read", "local_connection"],
          conditionalEffects: [
            {
              when: "outDir_supplied",
              knownEffects: ["file_write"],
              preconditions: ["authorized_output_path", "authorized_effects"],
            },
          ],
        },
        minimumExample: {},
      });
    }
    expectedReferences += expectedNames.length;
    const lookup = discovery.hits.filter((hit) => {
      const name = hit.toolName;
      expect(hit, query).toMatchObject({ hostExposure: "unknown" });
      expect(hit, query).not.toHaveProperty("loadAction");
      return (
        name !== null &&
        fullSchemas.has(name) &&
        hit.registered &&
        hit.availability === "available" &&
        hit.inputSchemaRef?.method === "tools/list" &&
        hit.inputSchemaRef.toolName === name
      );
    });
    coveredReferences += lookup.length;
    for (const hit of lookup) coveredNames.add(hit.toolName!);
    if (lookup.length === expectedNames.length) coveredQueries.push(attempt);
  }
  expect(coveredReferences).toBe(expectedReferences);
  expect(coveredQueries).toHaveLength(intents.positive.length);

  for (const { query, discovery } of full.negatives) {
    expect(discovery, query).toMatchObject({ matchedBy: "none", total: 0, hits: [] });
  }
  const excludedNames = [...disabledIntent.primary, ...disabledIntent.related];
  expect(core.disabled.discovery).toMatchObject({
    matchedBy: "intent_alias",
    registryKnown: true,
    registeredCount: coreNames.size,
    total: excludedNames.length,
  });
  expect(core.disabled.discovery.hits.map(({ toolName }) => toolName)).toEqual(excludedNames);
  for (const hit of core.disabled.discovery.hits) {
    expect(coreNames.has(hit.toolName!)).toBe(false);
    expect(hit).toMatchObject({
      availability: "disabled_by_toolset",
      hostExposure: "not_registered",
      registered: false,
      inputSchemaRef: null,
      minimumExample: null,
    });
    expect(hit).not.toHaveProperty("loadAction");
  }

  const attempts = [...full.positives, ...full.negatives, core.disabled];
  for (const { toolsets, query, discovery, requestBytes, resultBytes } of attempts) {
    console.info(
      "A27 attempt",
      JSON.stringify({
        toolsets,
        query,
        matchedBy: discovery.matchedBy,
        hits: discovery.hits.map(({ toolName, availability }) => [toolName, availability]),
        requestBytes,
        resultBytes,
      }),
    );
  }
  if (emitReference) {
    emitReferenceFrame({
      kind: "entry",
      entry: JSON.stringify({ tools: [full.entry], instructions: full.instructions }),
      full: JSON.stringify({ ...full.list, instructions: full.instructions }),
      core: JSON.stringify({ ...core.list, instructions: core.instructions }),
      attempts: attempts.length,
      coveredQueries: coveredQueries.length,
    });
    const coveredSet = new Set(coveredQueries);
    attempts.forEach((attempt, index) => {
      emitReferenceFrame({
        kind: "attempt",
        index,
        category: coveredSet.has(attempt)
          ? "covered"
          : attempt === core.disabled
            ? "disabled"
            : "miss",
        ...attempt.reference,
      });
    });
    emitReferenceFrame({ kind: "end" });
  }
  const all = totals(attempts);
  const covered = totals(coveredQueries);
  // A27 cost accounting must include every attempt (matches, misses and the disabled control).
  // Success-only totals are reported separately, so they cannot hide the real discovery cost.
  expect(attempts).toHaveLength(full.positives.length + full.negatives.length + 1);
  expect(all.count).toBe(attempts.length);
  expect(covered.count).toBe(intents.positive.length);
  expect(all.count).toBeGreaterThan(covered.count);
  expect(all.totalBytes).toBeGreaterThan(covered.totalBytes);
  console.info("A27 reference proxy (JSON UTF-8 bytes; not tokenizer or actual Host prompt cost)", {
    allTools: { count: full.list.tools.length, ...full.bytes },
    coreTools: { count: core.list.tools.length, ...core.bytes },
    // Projection of actual entries only; no Host filtering/loading or editor calls are simulated.
    coveredToolEntries: {
      count: coveredNames.size,
      jsonUtf8Bytes: jsonUtf8Bytes({
        tools: full.list.tools.filter(({ name }) => coveredNames.has(name)),
      }),
    },
    allAttempts: all,
    successfulDiscoveryRpc: { count: attempts.length, of: attempts.length },
    coveredServerQueries: {
      ...covered,
      of: attempts.length,
      positiveFixtures: full.positives.length,
    },
    coveredSchemaReferences: { count: coveredReferences, of: expectedReferences },
    misses: totals(full.negatives),
    disabled: totals([core.disabled]),
    allAttemptBytesPerCoveredQuery: all.totalBytes / covered.count,
    hostExposureVerified: false,
    editorToolCalls: 0,
  });
});
