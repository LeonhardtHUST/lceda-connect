import { expect, test } from "vite-plus/test";
import { z } from "zod";

import {
  DISCOVERY_DESCRIPTION,
  DISCOVERY_INSTRUCTIONS,
  DISCOVERY_LIMIT_MAX,
  DISCOVERY_QUERY_MAX,
  DISCOVER_TOOL_NAME,
  discoverTools,
} from "../../../src/mcp/discoveryIndex.ts";
import { allTools } from "../../../src/mcp/registry.ts";
import type { ToolDef, ToolRegistrySnapshot } from "../../../src/mcp/types.ts";
import intents from "../../fixtures/repair/discovery/intents.json" with { type: "json" };

const opts = { sourceVersion: "fixture-v1", platform: "linux" } as const;

function tool(name: string, platforms?: ToolDef["platforms"]): ToolDef {
  return {
    name,
    platforms,
    description: "fixture description, not intent or authority",
    input: {},
    run: async () => {
      throw new Error("discovery must not invoke tool handlers");
    },
  };
}

const catalog = [
  "cdp_targets",
  "cdp_doc_list",
  "cdp_doc_open",
  "cdp_doc_active",
  "cdp_screenshot",
  "cdp_input",
  "cdp_ui_state",
  "bridge_status",
  "bridge_windows",
  "eda_doc_info",
  "eda_read_board",
  "compare_designs",
  "custom_tool",
  DISCOVER_TOOL_NAME,
].map((name) => tool(name));
const live: ToolRegistrySnapshot = { registered: catalog, known: catalog, excluded: {} };

for (const { query, primary, related } of intents.positive) {
  test(`curated natural-language intent: ${query}`, () => {
    const found = discoverTools(live, { query }, opts);
    expect(found.matchedBy).toBe("intent_alias");
    expect(found.hits.map(({ toolName }) => toolName)).toEqual([...primary, ...related]);
    expect(found.hits.every(({ availability }) => availability === "available")).toBe(true);
    if (primary.length > 1) {
      expect(found.intentPrimaryCoverage).toEqual({
        total: primary.length,
        returned: primary.length,
      });
    } else {
      expect(found).not.toHaveProperty("intentPrimaryCoverage");
    }
  });
}

for (const query of intents.negative) {
  test(`no implicit intent: ${query}`, () => {
    const found = discoverTools(live, { query }, opts);
    expect(found).toMatchObject({ matchedBy: "none", total: 0, hits: [] });
    expect(found).not.toHaveProperty("intentPrimaryCoverage");
  });
}

test("every real service ToolDef is exact-searchable without invoking any handler", () => {
  const registered = allTools();
  const snapshot = { registered, known: registered, excluded: {} };
  expect(registered.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["cdp_doc_open", "cdp_input"]),
  );
  for (const tool of registered) {
    const found = discoverTools(
      snapshot,
      { query: ` ${tool.name} `, limit: 1 },
      {
        ...opts,
        legacyVerbs: [{ id: tool.name }],
      },
    );
    expect(found).toMatchObject({
      matchedBy: "exact_name",
      registeredCount: registered.length,
      total: 1,
      hits: [
        {
          toolName: tool.name,
          registered: true,
          inputSchemaRef: { method: "tools/list", toolName: tool.name },
        },
      ],
    });
    const hit = found.hits[0]!;
    if (tool.executionAvailability === undefined) {
      expect(hit).not.toHaveProperty("executionAvailability");
    } else {
      expect(hit.executionAvailability).toBe(tool.executionAvailability);
    }
    if (
      tool.executionAvailability === "disabled" ||
      tool.executionAvailability === "preview_only"
    ) {
      expect(hit.minimumExample).toBeNull();
    }
    if (hit.minimumExample !== null) {
      expect(z.object(tool.input).safeParse(hit.minimumExample).success).toBe(true);
    }
  }
});

test("local Bridge status and window aliases describe different prerequisites", () => {
  const found = discoverTools(
    live,
    { query: "请帮我查看本机 Bridge 状态，然后列出桥接窗口。" },
    opts,
  );
  expect(found.matchedBy).toBe("intent_alias");
  expect(found.hits.map((hit) => hit.toolName)).toEqual(["bridge_status", "bridge_windows"]);
  const [status, windows] = found.hits;
  expect(status!.preconditions).toEqual([
    "registered_schema",
    "host_exposure_unverified",
    "configured_bridge_discovery_scope",
  ]);
  expect(windows!.preconditions).toEqual([...status!.preconditions, "unique_bridge_endpoint"]);
  for (const hit of found.hits) {
    expect(hit.effectSpec).toEqual({
      source: "discovery_metadata",
      knownEffects: ["read", "local_connection"],
    });
  }
  expect(discoverTools(live, { query: "查看桥接状态，然后切换活动窗口" }, opts).hits).toEqual([]);
});

test("board observation alias describes optional local evidence writing separately", () => {
  const found = discoverTools(live, { query: "请帮我观察 ＰＣＢ 板面。" }, opts);
  expect(found.matchedBy).toBe("intent_alias");
  expect(found.hits.map((hit) => hit.toolName)).toEqual(["eda_read_board", "eda_doc_info"]);
  const board = found.hits[0]!;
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
  expect(board.minimumExample).toEqual({});
});

test("a recognized primary absent from the known catalog rejects the entire chain", () => {
  const board = tool("eda_read_board");
  const known = catalog.filter(({ name }) => name !== board.name);
  const query = "列出本机 Bridge 窗口，然后观察 PCB 板面";
  for (const registered of [known, [...known, board]]) {
    // Neither a bare exclusion record nor a registration outside the known catalog
    // can supply trusted built-in semantics for a missing primary.
    const snapshot: ToolRegistrySnapshot = {
      registered,
      known,
      excluded: { eda_read_board: "disabled_by_toolset" },
    };
    const found = discoverTools(snapshot, { query }, { ...opts, legacyVerbs: [{ id: query }] });
    expect(found).toMatchObject({ matchedBy: "none", total: 0, hits: [] });
    expect(found).not.toHaveProperty("intentPrimaryCoverage");
  }
});

test("a known disabled clause remains visible beside a registered observation", () => {
  const registered = catalog.filter(({ name }) => name !== "bridge_windows");
  const snapshot: ToolRegistrySnapshot = {
    registered,
    known: catalog,
    excluded: { bridge_windows: "disabled_by_toolset" },
  };
  const found = discoverTools(
    snapshot,
    { query: "查看桥接状态，然后列出本机 Bridge 窗口" },
    { ...opts, hostTools: new Map([["bridge_windows", "loadable"]]) },
  );
  expect(found).toMatchObject({
    matchedBy: "intent_alias",
    total: 2,
    hits: [
      { toolName: "bridge_status", registered: true, availability: "available" },
      {
        toolName: "bridge_windows",
        registered: false,
        availability: "disabled_by_toolset",
        hostExposure: "not_registered",
        inputSchemaRef: null,
        minimumExample: null,
      },
    ],
  });
  expect(found.hits[1]).not.toHaveProperty("loadAction");
});

test.each(["查看桥接状态", "打开原理图，然后截图"])(
  "an exact registry name wins even if it is also an intent: %s",
  (name) => {
    const tools = [...catalog, tool(name)];
    const found = discoverTools(
      { registered: tools, known: tools, excluded: {} },
      { query: name },
      opts,
    );
    expect(found.matchedBy).toBe("exact_name");
    expect(found.hits.map((hit) => hit.toolName)).toEqual([name]);
    expect(found).not.toHaveProperty("intentPrimaryCoverage");
  },
);

test("server exclusions, Host loading evidence and runtime prerequisites are distinct", () => {
  const registered = [
    tool("cdp_targets"),
    tool("cdp_doc_list"),
    tool("cdp_ui_state"),
    tool("win-only", ["win32"]),
  ];
  const snapshot: ToolRegistrySnapshot = {
    registered,
    known: [
      ...catalog.filter(({ name }) => name !== "cdp_input"),
      { ...tool("cdp_input"), executionAvailability: "disabled" },
      ...registered,
      tool("api_not_packaged"),
    ],
    excluded: {
      cdp_input: "disabled_by_toolset",
      api_not_packaged: "missing_dependency",
      cdp_doc_open: "unknown",
    },
  };
  const hostTools = new Map([
    ["cdp_targets", "loaded"],
    ["cdp_doc_list", "loadable"],
    ["cdp_input", "loadable"],
    ["cdp_ui_state", "unsupported_version"],
    ["cdp_doc_open", "loaded"],
  ] as const);
  const query = (name: string) =>
    discoverTools(snapshot, { query: name }, { ...opts, hostTools }).hits[0]!;
  expect(query("cdp_targets")).toMatchObject({ availability: "available", hostExposure: "loaded" });
  expect(query("cdp_doc_list")).toMatchObject({
    availability: "not_loaded",
    hostExposure: "loadable",
    loadAction: { kind: "load_registered_schema", toolName: "cdp_doc_list" },
  });
  expect(query("cdp_input")).toMatchObject({
    availability: "disabled_by_toolset",
    registered: false,
    hostExposure: "not_registered",
    inputSchemaRef: null,
    minimumExample: null,
  });
  expect(query("cdp_input")).not.toHaveProperty("loadAction");
  expect(query("cdp_input")).not.toHaveProperty("executionAvailability");
  expect(query("api_not_packaged")).toMatchObject({
    availability: "missing_dependency",
    registered: false,
    preconditions: ["registered_schema", "dependency"],
  });
  expect(query("cdp_ui_state")).toMatchObject({
    availability: "unsupported_version",
    registered: true,
  });
  expect(query("cdp_doc_open")).toMatchObject({ availability: "unknown", registered: false });
  expect(query("win-only")).toMatchObject({
    availability: "missing_dependency",
    preconditions: ["registered_schema", "supported_platform"],
  });
  expect(discoverTools(live, { query: "cdp_screenshot" }, opts).hits[0]).toMatchObject({
    availability: "available",
    hostExposure: "unknown",
    preconditions: expect.arrayContaining(["host_exposure_unverified", "authorized_output_path"]),
  });
  expect(discoverTools(live, { query: "cdp_screenshot" }, opts).hits[0]).not.toHaveProperty(
    "loadAction",
  );
});

test.each([
  {
    host: "not_exposed",
    platform: "linux",
    availability: "unknown",
    condition: "host_exposure_unverified",
  },
  {
    host: "unsupported_version",
    platform: "linux",
    availability: "unsupported_version",
    condition: "supported_host_version",
  },
  {
    host: "loadable",
    platform: undefined,
    availability: "unknown",
    condition: "supported_platform",
  },
  {
    host: "loadable",
    platform: "win32",
    availability: "missing_dependency",
    condition: "supported_platform",
  },
] as const)(
  "unavailable example with Host $host and platform $platform retains registration evidence",
  ({ host, platform, availability, condition }) => {
    const name = "cdp_doc_open";
    const def = tool(name, ["linux"]);
    const snapshot: ToolRegistrySnapshot = { registered: [def], known: [def], excluded: {} };
    const hostTools = new Map([[name, host]]);
    const { hits } = discoverTools(snapshot, { query: name }, { ...opts, platform, hostTools });
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit).toMatchObject({
      toolName: name,
      registered: true,
      availability,
      hostExposure: host,
      inputSchemaRef: { method: "tools/list", toolName: name },
      minimumExample: null,
    });
    expect(hit.preconditions).toContain(condition);
    expect(hit).not.toHaveProperty("loadAction");
  },
);

test.each([
  { executionAvailability: undefined, recommendExample: true, offerLoad: true },
  { executionAvailability: "restricted", recommendExample: true, offerLoad: true },
  { executionAvailability: "preview_only", recommendExample: false, offerLoad: true },
  { executionAvailability: "disabled", recommendExample: false, offerLoad: false },
] as const)(
  "execution declaration $executionAvailability is independent of registration and Host evidence",
  ({ executionAvailability, recommendExample, offerLoad }) => {
    const name = "cdp_doc_open";
    const def = {
      ...tool(name),
      ...(executionAvailability !== undefined && { executionAvailability }),
    };
    const snapshot: ToolRegistrySnapshot = { registered: [def], known: [def], excluded: {} };
    for (const host of [undefined, "loaded", "loadable"] as const) {
      const hostTools = host === undefined ? undefined : new Map([[name, host]]);
      const found = discoverTools(snapshot, { query: name }, { ...opts, hostTools });
      expect(found.registeredCount).toBe(1);
      const hit = found.hits[0]!;
      expect(hit).toMatchObject({
        registered: true,
        availability: host === "loadable" ? "not_loaded" : "available",
        hostExposure: host ?? "unknown",
        inputSchemaRef: { method: "tools/list", toolName: name },
        minimumExample:
          recommendExample && host !== "loadable" ? { uuid: "example-document-uuid" } : null,
      });
      expect(hit.preconditions).toContain("authorized_effects");
      if (executionAvailability === undefined) {
        expect(hit).not.toHaveProperty("executionAvailability");
      } else {
        expect(hit.executionAvailability).toBe(executionAvailability);
      }
      if (offerLoad && host === "loadable") {
        expect(hit.loadAction).toEqual({ kind: "load_registered_schema", toolName: name });
      } else {
        expect(hit).not.toHaveProperty("loadAction");
      }
    }
  },
);

test("custom registries and the old ledger neither fabricate registrations nor assign semantics", () => {
  expect(discoverTools(undefined, { query: "cdp_doc_open" }, opts)).toMatchObject({
    registryKnown: false,
    registeredCount: null,
    hits: [],
  });
  const name = "cdp_doc_open";
  const thirdParty = { ...tool("third_party"), executionAvailability: "preview_only" } as const;
  const custom = [tool(name), thirdParty];
  const customOpts = {
    ...opts,
    useBuiltinMetadata: false,
    legacyVerbs: [{ id: "compare_designs" }, { id: "cdp_doc_open" }],
  };
  const snapshot: ToolRegistrySnapshot = {
    registered: custom,
    known: [{ ...tool(name), executionAvailability: "disabled" }, thirdParty],
    excluded: {},
    customRegistry: true,
  };
  expect(discoverTools(snapshot, { query: "打开原理图" }, customOpts).hits).toEqual([]);
  const customHit = discoverTools(snapshot, { query: name }, customOpts).hits[0]!;
  expect(customHit).toMatchObject({
    registered: true,
    hostExposure: "unknown",
    intentAliases: [],
    effectSpec: { source: "unclassified" },
    minimumExample: null,
  });
  expect(customHit).not.toHaveProperty("executionAvailability");
  expect(discoverTools(snapshot, { query: thirdParty.name }, customOpts).hits[0]).toMatchObject({
    registered: true,
    executionAvailability: "preview_only",
  });
  const legacy = discoverTools(snapshot, { query: "compare_designs" }, customOpts);
  expect(legacy).not.toHaveProperty("intentPrimaryCoverage");
  expect(legacy).toMatchObject({
    matchedBy: "legacy_id",
    hits: [
      {
        toolName: null,
        capabilityId: "compare_designs",
        availability: "documented_only",
        inputSchemaRef: null,
      },
    ],
  });
  expect(discoverTools(snapshot, { query: "cdp_input" }, customOpts).hits).toEqual([]);
});

test("limits distinguish omitted primaries from omitted related hits", () => {
  const snapshot: ToolRegistrySnapshot = {
    ...live,
    registered: catalog.filter(({ name }) => name !== "cdp_doc_active"),
    excluded: { cdp_doc_active: "disabled_by_toolset" },
  };
  // The second primary is also related to the first, and the third clause repeats the first.
  const query = "打开原理图，然后查看当前文档，然后切换文档";
  const first = discoverTools(snapshot, { query, limit: 1 }, opts);
  const second = discoverTools(snapshot, { query, limit: 2 }, opts);
  expect(first).toMatchObject({
    matchedBy: "intent_alias",
    total: 4,
    intentPrimaryCoverage: { total: 2, returned: 1 },
    hits: [{ toolName: "cdp_doc_open", registered: true, availability: "available" }],
  });
  expect(second).toMatchObject({
    matchedBy: "intent_alias",
    total: 4,
    intentPrimaryCoverage: { total: 2, returned: 2 },
    hits: [
      first.hits[0],
      { toolName: "cdp_doc_active", registered: false, availability: "disabled_by_toolset" },
    ],
  });
});

test("multiple clauses for one distinct primary do not add coverage metadata", () => {
  const found = discoverTools(live, { query: "打开原理图，然后切换文档", limit: 1 }, opts);
  expect(found).toMatchObject({
    matchedBy: "intent_alias",
    total: 4,
    hits: [{ toolName: "cdp_doc_open" }],
  });
  expect(found).not.toHaveProperty("intentPrimaryCoverage");
});

test("rejected queries do not reflect arbitrary text or arguments", () => {
  const tooLong = "x".repeat(DISCOVERY_QUERY_MAX + 1);
  const arbitraryPath = "private.png";
  for (const [query, arbitrary] of [
    [tooLong, tooLong],
    [`打开原理图，然后截图 outPath="${arbitraryPath}"`, arbitraryPath],
  ] as const) {
    const rejected = discoverTools(live, { query }, opts);
    expect(rejected).toMatchObject({ matchedBy: "none", total: 0, hits: [] });
    expect(rejected).not.toHaveProperty("intentPrimaryCoverage");
    expect(JSON.stringify(rejected)).not.toContain(arbitrary);
  }
});

test("report static tools/list reference sizes (not Host token use)", () => {
  const catalog = allTools();
  const draftDiscover = {
    name: DISCOVER_TOOL_NAME,
    description: DISCOVERY_DESCRIPTION,
    input: {
      query: z.string().trim().min(1).max(DISCOVERY_QUERY_MAX),
      limit: z.number().int().min(1).max(DISCOVERY_LIMIT_MAX).optional(),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  };
  function size(
    definitions: readonly Pick<
      ToolDef,
      "name" | "description" | "input" | "output" | "annotations"
    >[],
  ) {
    const tools = definitions.map(({ name, description, input, output, annotations }) => ({
      name,
      description,
      annotations,
      inputSchema: z.toJSONSchema(z.object(input), { io: "input", unrepresentable: "any" }),
      outputSchema: output && z.toJSONSchema(z.object(output), { unrepresentable: "any" }),
    }));
    return { tools: tools.length, jsonUtf8Bytes: Buffer.byteLength(JSON.stringify({ tools })) };
  }
  const discoverOnly = size([draftDiscover]);
  const core = allTools("core");
  const report = {
    allStatic: size(catalog),
    coreStatic: size(core),
    coreWithDiscover: size([
      ...core.filter((tool) => tool.name !== DISCOVER_TOOL_NAME),
      draftDiscover,
    ]),
    discoverWithInstructionsUtf8Bytes:
      discoverOnly.jsonUtf8Bytes + Buffer.byteLength(DISCOVERY_INSTRUCTIONS),
  };
  console.info(
    "W09 static options (not serialized MCP traffic, tokenizer or model input):",
    report,
  );
  expect(report.discoverWithInstructionsUtf8Bytes).toBeLessThanOrEqual(1500);
});
