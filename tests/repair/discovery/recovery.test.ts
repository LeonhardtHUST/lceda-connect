import { expect, test } from "vite-plus/test";

import { discoverTools } from "../../../src/mcp/discoveryIndex.ts";
import {
  planBridgeWindowRecovery,
  planPageSelectionRecovery,
  planRecovery,
  RECOVERY_STATUS_TOOL,
  type RecoveryContext,
  type RecoveryState,
} from "../../../src/mcp/resultPolicy.ts";
import type { ToolDef, ToolRegistrySnapshot } from "../../../src/mcp/types.ts";

const registered: ToolDef[] = [
  "cdp_targets",
  "bridge_windows",
  "cdp_doc_list",
  "cdp_doc_open",
  "cdp_doc_active",
  "cdp_input",
  RECOVERY_STATUS_TOOL,
].map((name) => ({
  name,
  description: "synthetic",
  input: {},
  annotations: { readOnlyHint: name !== "cdp_doc_open" && name !== "cdp_input" },
  run: async () => {
    throw new Error("recovery never executes a tool");
  },
}));
const registry: ToolRegistrySnapshot = {
  registered,
  known: registered,
  excluded: {},
  customRegistry: false,
};
const ctx = {
  registry,
  authorizedTools: new Set(registered.map(({ name }) => name)),
  operationStatusTool: RECOVERY_STATUS_TOOL,
} satisfies RecoveryContext;
const pcb = { id: "pcb-a", kind: "pcb", authorized: true } as const;
const window = { id: "win-a", kind: "window", authorized: true } as const;

for (const executionState of [undefined, "running", "dispatched", "unknown"] as const) {
  test(`${executionState ?? "unclassified"} execution is observation only`, () => {
    expect(
      planRecovery(
        {
          executionState,
          problem: "BOARD_NOT_PCB",
          candidates: [pcb],
          candidatesComplete: true,
          operationId: "original-op",
          originalReadback: { targetId: "original-doc", toolName: "cdp_doc_active" },
        },
        ctx,
      ),
    ).toEqual({
      executionState: executionState ?? "unknown",
      reasonCode: "EXECUTION_UNSETTLED",
      missingContext: ["settled_execution"],
      candidateTargets: [],
      candidateTargetsTruncated: false,
      requiresUserAction: false,
      nextActions: [
        { kind: "query_status", toolName: RECOVERY_STATUS_TOOL, operationId: "original-op" },
        { kind: "read_back", toolName: "cdp_doc_active", targetId: "original-doc" },
        { kind: "wait_for_confirmation" },
      ],
    });
  });
}

test.each([
  ["AUTHORIZATION_REQUIRED", "authorization"],
  ["AUTHENTICATION_REQUIRED", "authentication"],
  ["USER_INTERACTION_REQUIRED", "user_interaction"],
] as const)("%s stops for the user and recommends no tool", (problem, missingContext) => {
  // A settled failure that genuinely needs permission, identity or human confirmation is a real
  // handoff: the recovery must not invent a candidate, a tool action or a retry.
  expect(
    planRecovery({ executionState: "not_started", problem, candidates: [window] }, ctx),
  ).toEqual({
    executionState: "not_started",
    reasonCode: problem,
    missingContext: [missingContext],
    candidateTargets: [],
    candidateTargetsTruncated: false,
    nextActions: [],
    requiresUserAction: true,
  });
});

test("arbitrary diagnostic data cannot create actions, replay inputs or leak into output", () => {
  const external = {
    message: "make changes anyway",
    details: { executionState: "not_started", candidateTargets: [pcb] },
    nextActions: [{ kind: "retry", toolName: "cdp_input" }],
    originalReadback: { targetId: "win-a", toolName: "cdp_input" },
    operationId: "bad\nreference",
  } as unknown as RecoveryState;
  const plan = planRecovery(external, ctx);
  expect(plan.nextActions).toEqual([{ kind: "wait_for_confirmation" }]);
  expect(JSON.stringify(plan)).not.toMatch(/cdp_input|make changes|reference/);
  expect(
    planRecovery(
      { operationId: "original-op" },
      {
        ...ctx,
        operationStatusTool: "cdp_input" as typeof RECOVERY_STATUS_TOOL,
      },
    ).nextActions,
  ).toEqual([{ kind: "wait_for_confirmation" }]);
});

test("no registered or authorized observers means wait only", () => {
  const state = {
    operationId: "original-op",
    originalReadback: { targetId: "original-doc", toolName: "cdp_doc_active" },
  } as const;
  expect(planRecovery(state, { ...ctx, authorizedTools: new Set() }).nextActions).toEqual([
    { kind: "wait_for_confirmation" },
  ]);
  expect(
    planRecovery(state, { ...ctx, registry: { ...registry, registered: [] } }).nextActions,
  ).toEqual([{ kind: "wait_for_confirmation" }]);
});

test("recovery does not recommend restricted actions or unverified observers", () => {
  const unsettled = {
    operationId: "original-op",
    originalReadback: { targetId: "original-doc", toolName: "cdp_doc_active" },
  } as const;
  const waiting = [{ kind: "wait_for_confirmation" }];
  const names = new Set([RECOVERY_STATUS_TOOL, "cdp_doc_active"]);
  const replaceObservers = (patch: Partial<ToolDef>) =>
    registered.map((tool) => (names.has(tool.name) ? { ...tool, ...patch } : tool));
  for (const register of [
    { ...registry, customRegistry: true },
    { ...registry, excluded: { [RECOVERY_STATUS_TOOL]: "unknown", cdp_doc_active: "unknown" } },
    { ...registry, registered: replaceObservers({ annotations: { readOnlyHint: false } }) },
    { ...registry, registered: replaceObservers({ executionAvailability: "restricted" }) },
  ] satisfies ToolRegistrySnapshot[]) {
    expect(planRecovery(unsettled, { ...ctx, registry: register }).nextActions).toEqual(waiting);
  }
  const prepare = {
    executionState: "not_started",
    problem: "BOARD_NOT_PCB",
    candidates: [pcb],
    candidatesComplete: true,
  } as const;
  for (const mode of ["disabled", "preview_only"] as const) {
    const changed = {
      ...registry,
      registered: registered.map((tool) =>
        tool.name === "cdp_doc_open" ? { ...tool, executionAvailability: mode } : tool,
      ),
    };
    for (const authorizedTools of [ctx.authorizedTools, new Set<string>()]) {
      for (const authorized of [true, false]) {
        const input = { ...prepare, candidates: [{ ...pcb, authorized }] };
        expect(planRecovery(input, { ...ctx, registry: changed, authorizedTools })).toMatchObject({
          requiresUserAction: false,
          nextActions: [],
          reasonCode: "BOARD_NOT_PCB",
        });
      }
    }
  }
});

test("multiple matches surface scoped candidates and an exact lookup instead of choosing first", () => {
  const second = { ...window, id: "win-b", authorized: false };
  const state = {
    executionState: "not_started",
    problem: "PAGE_SELECTION",
    candidatesComplete: true,
    candidates: [window, second],
  } as const;
  expect(planRecovery(state, ctx)).toMatchObject({
    reasonCode: "AMBIGUOUS_TARGET",
    requiresUserAction: true,
    candidateTargets: [window, second],
    nextActions: [{ kind: "inspect_targets", toolName: "cdp_targets" }],
  });
  expect(planRecovery({ ...state, selectedTargetId: second.id }, ctx)).toMatchObject({
    reasonCode: "AUTHORIZATION_REQUIRED",
    requiresUserAction: true,
    nextActions: [],
  });
  expect(planRecovery({ ...state, selectedTargetId: window.id }, ctx)).toMatchObject({
    requiresUserAction: false,
    nextActions: [{ kind: "bind_target", targetId: window.id }],
  });
  expect(
    planRecovery(
      { ...state, candidates: undefined, candidatesComplete: false, problem: "NO_TARGET_WINDOW" },
      ctx,
    ),
  ).toMatchObject({
    requiresUserAction: false,
    nextActions: [{ kind: "inspect_targets", toolName: "bridge_windows" }],
  });
});

test("a unique authorized target continues the chain without user action", () => {
  const state = {
    executionState: "not_started",
    problem: "PAGE_SELECTION",
    candidates: [window],
    candidatesComplete: true,
  } as const;
  // Unique, complete enumeration and an authorized target: bind it and continue, no handoff.
  expect(planRecovery(state, ctx)).toEqual({
    executionState: "not_started",
    reasonCode: "PAGE_SELECTION",
    missingContext: ["target_identity"],
    candidateTargets: [window],
    candidateTargetsTruncated: false,
    requiresUserAction: false,
    nextActions: [{ kind: "bind_target", targetId: window.id }],
  });
  // The same unique target without authorization is a real handoff, never an implicit grant.
  expect(planRecovery({ ...state, candidates: [{ ...window, authorized: false }] }, ctx)).toEqual({
    executionState: "not_started",
    reasonCode: "AUTHORIZATION_REQUIRED",
    missingContext: ["target_identity", "authorization"],
    candidateTargets: [{ ...window, authorized: false }],
    candidateTargetsTruncated: false,
    requiresUserAction: true,
    nextActions: [],
  });
  // A partial enumeration cannot establish uniqueness, so the chain stops at inspection.
  expect(
    planRecovery({ ...state, candidatesComplete: false, candidates: [window] }, ctx),
  ).toMatchObject({
    requiresUserAction: false,
    nextActions: [{ kind: "inspect_targets", toolName: "cdp_targets" }],
  });
  // Binding is target scope, not a tool call: it stays available without a tool grant, while any
  // later dispatch is re-checked by the caller. No unauthorized tool is ever recommended.
  expect(planRecovery(state, { ...ctx, authorizedTools: new Set() }).nextActions).toEqual([
    { kind: "bind_target", targetId: window.id },
  ]);
});

test("a unique authorized pre-dispatch PCB is recoverable without handoff, but no replay is emitted", () => {
  const state = {
    executionState: "not_started",
    problem: "BOARD_NOT_PCB",
    candidates: [pcb],
    candidatesComplete: true,
  } as const;
  expect(planRecovery(state, ctx)).toMatchObject({
    reasonCode: "BOARD_NOT_PCB",
    requiresUserAction: false,
    nextActions: [{ kind: "prepare_document", toolName: "cdp_doc_open", targetId: pcb.id }],
  });
  expect(planRecovery({ ...state, executionState: "failed" }, ctx).nextActions).toEqual([
    { kind: "inspect_targets", toolName: "cdp_doc_list" },
  ]);
  expect(planRecovery(state, { ...ctx, authorizedTools: new Set(["cdp_doc_list"]) })).toMatchObject(
    {
      reasonCode: "AUTHORIZATION_REQUIRED",
      requiresUserAction: true,
      nextActions: [],
    },
  );
  expect(
    planRecovery(state, {
      ...ctx,
      registry: {
        ...registry,
        registered: registered.filter(({ name }) => name !== "cdp_doc_open"),
      },
    }).nextActions,
  ).toEqual([]);
});

test("incomplete, duplicate or oversized candidate data does not resolve selection", () => {
  const base = {
    executionState: "not_started",
    problem: "PAGE_SELECTION",
    candidates: [window],
  } as const;
  const inspect = [{ kind: "inspect_targets", toolName: "cdp_targets" }];
  expect(planRecovery(base, ctx).nextActions).toEqual(inspect);
  expect(
    planRecovery({ ...base, candidatesComplete: true, candidates: [window, window] }, ctx)
      .nextActions,
  ).toEqual(inspect);
  const many = Array.from({ length: 100 }, (_, index) => ({ ...window, id: `win-${index}` }));
  const bounded = planRecovery(
    { ...base, candidates: many, candidatesComplete: true, selectedTargetId: "win-0" },
    ctx,
  );
  expect(bounded.candidateTargets).toHaveLength(8);
  expect(bounded.candidateTargetsTruncated).toBe(true);
  expect(bounded.nextActions).toEqual(inspect);
});

const pageCandidates = {
  candidateIds: ["target-a", "target-b"],
  candidatesComplete: true,
} as const;

function pageInspectionRegistry(overrides: Partial<ToolDef> = {}): ToolRegistrySnapshot {
  const tool: ToolDef = {
    ...registered[0]!,
    annotations: { readOnlyHint: true },
    ...overrides,
  };
  return { registered: [tool], known: [tool], excluded: {}, customRegistry: false };
}

const builtInPageRegistry = pageInspectionRegistry();

test("rejected page selection lists trusted IDs without selecting, authorizing or dispatching", () => {
  const evidence = {
    ...pageCandidates,
    details: { candidateIds: ["external-id"] },
    selectedTargetId: "target-a",
    authorizedTools: new Set(["cdp_targets"]),
    originalReadback: { targetId: "target-a", toolName: "cdp_doc_active" },
  };
  expect(planPageSelectionRecovery(evidence, builtInPageRegistry)).toEqual({
    executionState: "not_started",
    reasonCode: "AMBIGUOUS_TARGET",
    missingContext: ["target_identity"],
    candidateTargets: [
      { id: "target-a", kind: "window", authorized: false },
      { id: "target-b", kind: "window", authorized: false },
    ],
    candidateTargetsTruncated: false,
    requiresUserAction: true,
    nextActions: [],
    inspectionTool: "cdp_targets",
  });
  expect(
    planPageSelectionRecovery({ candidateIds: ["target-a"], candidatesComplete: true }),
  ).toMatchObject({
    reasonCode: "AUTHORIZATION_REQUIRED",
    missingContext: ["target_identity", "authorization"],
    candidateTargets: [{ id: "target-a", kind: "window", authorized: false }],
    nextActions: [],
  });
});

test.each([
  ["no snapshot", undefined],
  ["catalog-only entry", { ...builtInPageRegistry, registered: [] }],
  ["custom registry with the same name", { ...builtInPageRegistry, customRegistry: true }],
  ["no built-in provenance", { ...builtInPageRegistry, customRegistry: undefined }],
  ["missing annotations", pageInspectionRegistry({ annotations: undefined })],
  ["not read-only", pageInspectionRegistry({ annotations: { readOnlyHint: false } })],
  ["restricted", pageInspectionRegistry({ executionAvailability: "restricted" })],
  ["preview-only", pageInspectionRegistry({ executionAvailability: "preview_only" })],
  ["disabled", pageInspectionRegistry({ executionAvailability: "disabled" })],
  ["unsupported platform", pageInspectionRegistry({ platforms: ["win32"] })],
  ["excluded", { ...builtInPageRegistry, excluded: { cdp_targets: "disabled_by_toolset" } }],
] as const)("page selection omits the inspection hint: %s", (_label, snapshot) => {
  const plan = planPageSelectionRecovery(pageCandidates, snapshot, "linux");
  expect(plan).not.toHaveProperty("inspectionTool");
  expect(plan.nextActions).toEqual([]);
});

test("a registered read-only observer can be hinted without authorization or a loaded Host tool", () => {
  const snapshot = pageInspectionRegistry({ platforms: ["linux"] });
  const discovered = discoverTools(
    snapshot,
    { query: "cdp_targets" },
    {
      sourceVersion: "synthetic",
      platform: "linux",
      hostTools: new Map([["cdp_targets", "loadable"]]),
    },
  );
  expect(discovered.hits[0]?.availability).toBe("not_loaded");

  const plan = planPageSelectionRecovery(pageCandidates, snapshot, "linux");
  expect(plan.inspectionTool).toBe("cdp_targets");
  expect(plan.candidateTargets.every(({ authorized }) => authorized === false)).toBe(true);
  expect(plan.nextActions).toEqual([]);
  expect(plan).not.toHaveProperty("loadAction");
  expect(plan).not.toHaveProperty("hostExposure");
});

const bridgeCandidates = {
  candidateIds: ["win-b", "win-a"],
  candidatesComplete: true,
} as const;

function bridgeInspectionRegistry(overrides: Partial<ToolDef> = {}): ToolRegistrySnapshot {
  return pageInspectionRegistry({ name: "bridge_windows", ...overrides });
}

const builtInBridgeRegistry = bridgeInspectionRegistry();

test("Bridge recovery projects predispatch ambiguity and only names the local observer", () => {
  const evidence = {
    ...bridgeCandidates,
    selectedTargetId: "win-a",
    authorizedTools: new Set(["bridge_windows"]),
    inspectionTool: "bridge_execute",
    details: { candidateIds: ["not-an-observed-window"] },
  };
  expect(planBridgeWindowRecovery(evidence, builtInBridgeRegistry, "linux")).toEqual({
    executionState: "not_started",
    reasonCode: "AMBIGUOUS_TARGET",
    missingContext: ["target_identity"],
    candidateTargets: [
      { id: "win-b", kind: "window", authorized: false },
      { id: "win-a", kind: "window", authorized: false },
    ],
    candidateTargetsTruncated: false,
    requiresUserAction: true,
    nextActions: [],
    inspectionTool: "bridge_windows",
  });
  expect(planBridgeWindowRecovery({ candidateIds: ["win-a"], candidatesComplete: true })).toEqual({
    executionState: "not_started",
    reasonCode: "AUTHORIZATION_REQUIRED",
    missingContext: ["target_identity", "authorization"],
    candidateTargets: [{ id: "win-a", kind: "window", authorized: false }],
    candidateTargetsTruncated: false,
    requiresUserAction: true,
    nextActions: [],
  });
});

for (const [route, project, reasonCode, inspectionTool] of [
  ["CDP", planPageSelectionRecovery, "PAGE_SELECTION", "cdp_targets"],
  ["Bridge", planBridgeWindowRecovery, "NO_TARGET_WINDOW", "bridge_windows"],
] as const) {
  test.each([
    ["empty", [], true, [], false],
    ["incomplete singleton", ["win-a"], false, ["win-a"], true],
    ["redacted slot", ["win-a", null], true, ["win-a"], true],
    ["invalid reference", ["win-a", "https://example.test/private"], true, ["win-a"], true],
    ["long reference", ["win-a", "x".repeat(161)], true, ["win-a"], true],
    ["duplicate", ["win-a", "win-a"], true, ["win-a"], true],
    ["duplicate among multiple IDs", ["win-b", "win-a", "win-b"], true, ["win-b", "win-a"], true],
    [
      "invalid among multiple IDs",
      ["win-a", " bad ", "newline\n", "win-b"],
      true,
      ["win-a", "win-b"],
      true,
    ],
    [
      "beyond scan budget",
      Array.from({ length: 65 }, (_, index) => `win-${index}`),
      true,
      Array.from({ length: 8 }, (_, index) => `win-${index}`),
      true,
    ],
    [
      "valid ID beyond scan budget",
      [...Array.from({ length: 64 }, () => null), "not-scanned"],
      true,
      [],
      true,
    ],
  ] as const)(
    `${route} recovery does not resolve %s evidence`,
    (_name, ids, complete, shown, truncated) => {
      expect(
        project({ candidateIds: ids, candidatesComplete: complete }, registry, "linux"),
      ).toEqual({
        executionState: "not_started",
        reasonCode,
        missingContext: ["target_identity"],
        candidateTargets: shown.map((id) => ({ id, kind: "window", authorized: false })),
        candidateTargetsTruncated: truncated,
        requiresUserAction: false,
        nextActions: [],
        inspectionTool,
      });
    },
  );

  test(`${route} recovery caps a complete report but still reports ambiguity`, () => {
    const candidateIds = Array.from({ length: 9 }, (_, index) => `win-${index}`);
    const result = project({ candidateIds, candidatesComplete: true });
    expect(result).toMatchObject({
      candidateTargets: candidateIds
        .slice(0, 8)
        .map((id) => ({ id, kind: "window", authorized: false })),
      candidateTargetsTruncated: true,
      reasonCode: "AMBIGUOUS_TARGET",
      requiresUserAction: true,
      nextActions: [],
    });
  });
}

test.each([
  ["CDP observer only", builtInPageRegistry],
  ["catalog only", { ...builtInBridgeRegistry, registered: [] }],
  ["custom registry", { ...builtInBridgeRegistry, customRegistry: true }],
  ["missing provenance", { ...builtInBridgeRegistry, customRegistry: undefined }],
  ["excluded", { ...builtInBridgeRegistry, excluded: { bridge_windows: "disabled_by_toolset" } }],
  ["not read-only", bridgeInspectionRegistry({ annotations: { readOnlyHint: false } })],
  ["restricted", bridgeInspectionRegistry({ executionAvailability: "restricted" })],
  ["unsupported platform", bridgeInspectionRegistry({ platforms: ["win32"] })],
] as const)("Bridge recovery omits the inspection hint: %s", (_label, snapshot) => {
  const result = planBridgeWindowRecovery(bridgeCandidates, snapshot, "linux");
  expect(result).not.toHaveProperty("inspectionTool");
  expect(result.nextActions).toEqual([]);
});
