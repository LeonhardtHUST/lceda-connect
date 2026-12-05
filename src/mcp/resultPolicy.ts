import type { ToolRegistrySnapshot } from "./types.ts";

export type RecoveryExecutionState =
  | "not_started"
  | "dispatched"
  | "running"
  | "completed"
  | "failed"
  | "unknown"
  | "cancelled";

export type RecoveryProblem =
  | "PAGE_SELECTION"
  | "BOARD_NOT_PCB"
  | "NO_TARGET_WINDOW"
  | "AUTHORIZATION_REQUIRED"
  | "AUTHENTICATION_REQUIRED"
  | "USER_INTERACTION_REQUIRED";

export interface RecoveryTarget {
  /** Opaque stable reference in the caller's authorized scope. Never a title, URL or positional index. */
  id: string;
  kind: "window" | "pcb" | "schematic";
  authorized: boolean;
}

/** Trusted producer state only. Never build this from result text, arbitrary error.details, or tool args. */
export interface RecoveryState {
  executionState?: RecoveryExecutionState;
  problem?: RecoveryProblem;
  /** Only an authoritative, scoped operation journal may supply this binding. */
  operationId?: string;
  /** Explicit evidence that the scope-checked observation resolves the original frozen identity. */
  originalReadback?: { targetId: string; toolName: "cdp_doc_active" | "eda_doc_info" };
  candidates?: readonly RecoveryTarget[];
  /** True only if the whole candidate search completed for the original scope. */
  candidatesComplete?: boolean;
  /** Prior explicit selection, bound to this operation by the caller/authorization layer. */
  selectedTargetId?: string;
}

export interface RecoveryContext {
  registry?: ToolRegistrySnapshot;
  platform?: NodeJS.Platform;
  /** Current scoped authorization for these exact actions. MCP annotations/confirm are not authorization.
   * The adapter must check target, args, Host exposure, expiry and leases again before dispatch.
   */
  authorizedTools?: ReadonlySet<string>;
  /** The adapter may bind the reserved status endpoint only after a scoped journal is implemented. */
  operationStatusTool?: typeof RECOVERY_STATUS_TOOL;
}

/** Reserved in policy only; no endpoint is registered here. */
export const RECOVERY_STATUS_TOOL = "lceda_operation_status";

export type RecoveryAction =
  | { kind: "query_status"; toolName: typeof RECOVERY_STATUS_TOOL; operationId: string }
  | { kind: "read_back"; toolName: "cdp_doc_active" | "eda_doc_info"; targetId: string }
  | { kind: "wait_for_confirmation" }
  | { kind: "inspect_targets"; toolName: "cdp_targets" | "bridge_windows" | "cdp_doc_list" }
  | { kind: "bind_target"; targetId: string }
  | { kind: "prepare_document"; toolName: "cdp_doc_open"; targetId: string };

type MissingContext =
  | "settled_execution"
  | "target_identity"
  | "pcb_document"
  | "authorization"
  | "authentication"
  | "user_interaction";
type ReasonCode =
  | RecoveryProblem
  | "EXECUTION_UNSETTLED"
  | "AMBIGUOUS_TARGET"
  | "RECOVERY_NOT_ESTABLISHED";

export interface RecoveryResult {
  executionState: RecoveryExecutionState;
  missingContext: MissingContext[];
  candidateTargets: RecoveryTarget[];
  /**
   * True when the display is capped. For service window selection, also true if the
   * enumeration was incomplete or an ID was discarded, even below the display cap.
   */
  candidateTargetsTruncated: boolean;
  nextActions: RecoveryAction[];
  requiresUserAction: boolean;
  reasonCode: ReasonCode;
}

/** IDs from a trusted predispatch enumeration. Never use diagnostic text. */
export interface PageSelectionEvidence {
  candidateIds: readonly (string | null)[];
  candidatesComplete: boolean;
}

export interface PageSelectionRecoveryResult extends RecoveryResult {
  nextActions: [];
  /** Service-side observation hint only; not Host exposure, readiness, or authorization. */
  inspectionTool?: "cdp_targets";
}

export interface BridgeWindowRecoveryResult extends RecoveryResult {
  nextActions: [];
  /** Service-side observation hint only; not Host exposure, readiness, or authorization. */
  inspectionTool?: "bridge_windows";
}

const STATES = new Set<RecoveryExecutionState>([
  "not_started",
  "dispatched",
  "running",
  "completed",
  "failed",
  "unknown",
  "cancelled",
]);
const MAX_INSPECTED_CANDIDATES = 64;
const MAX_REPORTED_CANDIDATES = 8;

function isReference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(value);
}

function registeredRecoveryTool(
  ctx: RecoveryContext,
  toolName: string,
  observation: boolean,
): boolean {
  const registry = ctx.registry;
  if (registry?.customRegistry !== false || Object.hasOwn(registry.excluded, toolName))
    return false;
  const tool = registry.registered.find((entry) => entry.name === toolName);
  return Boolean(
    tool &&
    tool.executionAvailability === undefined &&
    (observation
      ? tool.annotations?.readOnlyHint === true
      : tool.annotations?.readOnlyHint === false) &&
    (!tool.platforms || (ctx.platform !== undefined && tool.platforms.includes(ctx.platform))),
  );
}

function available(ctx: RecoveryContext, toolName: string, observation = true): boolean {
  return (
    ctx.authorizedTools?.has(toolName) === true &&
    registeredRecoveryTool(ctx, toolName, observation)
  );
}

/** Provide bounded hints only. Does not dispatch, retry, select by position, or clear a write lease. */
export function planRecovery(state: RecoveryState, ctx: RecoveryContext = {}): RecoveryResult {
  const executionState =
    state.executionState && STATES.has(state.executionState) ? state.executionState : "unknown";
  const result: RecoveryResult = {
    executionState,
    missingContext: [],
    candidateTargets: [],
    candidateTargetsTruncated: false,
    nextActions: [],
    requiresUserAction: false,
    reasonCode: "RECOVERY_NOT_ESTABLISHED",
  };

  if (
    executionState === "unknown" ||
    executionState === "running" ||
    executionState === "dispatched"
  ) {
    // Apply the same conservative gate to all unsettled operations, including unclassified effects.
    result.reasonCode = "EXECUTION_UNSETTLED";
    result.missingContext.push("settled_execution");
    if (
      isReference(state.operationId) &&
      ctx.operationStatusTool === RECOVERY_STATUS_TOOL &&
      available(ctx, RECOVERY_STATUS_TOOL)
    ) {
      result.nextActions.push({
        kind: "query_status",
        toolName: ctx.operationStatusTool,
        operationId: state.operationId,
      });
    }
    const readback = state.originalReadback;
    if (
      readback &&
      isReference(readback.targetId) &&
      (readback.toolName === "cdp_doc_active" || readback.toolName === "eda_doc_info") &&
      available(ctx, readback.toolName)
    ) {
      result.nextActions.push({
        kind: "read_back",
        toolName: readback.toolName,
        targetId: readback.targetId,
      });
    }
    result.nextActions.push({ kind: "wait_for_confirmation" });
    return result;
  }

  switch (state.problem) {
    case "AUTHORIZATION_REQUIRED":
    case "AUTHENTICATION_REQUIRED":
    case "USER_INTERACTION_REQUIRED":
      result.reasonCode = state.problem;
      result.missingContext.push(
        state.problem === "AUTHORIZATION_REQUIRED"
          ? "authorization"
          : state.problem === "AUTHENTICATION_REQUIRED"
            ? "authentication"
            : "user_interaction",
      );
      result.requiresUserAction = true;
      return result;
    case "PAGE_SELECTION":
    case "BOARD_NOT_PCB":
    case "NO_TARGET_WINDOW":
      break;
    default:
      return result;
  }

  result.reasonCode = state.problem;
  const pcbRequired = state.problem === "BOARD_NOT_PCB";
  result.missingContext.push(pcbRequired ? "pcb_document" : "target_identity");
  const inspectTool = pcbRequired
    ? "cdp_doc_list"
    : state.problem === "NO_TARGET_WINDOW"
      ? "bridge_windows"
      : "cdp_targets";
  const observed = state.candidates ?? [];
  const valid = new Map<string, RecoveryTarget>();
  let complete = state.candidatesComplete === true && observed.length <= MAX_INSPECTED_CANDIDATES;
  for (const candidate of observed.slice(0, MAX_INSPECTED_CANDIDATES)) {
    const { id, kind, authorized } = candidate;
    if (!isReference(id) || !["window", "pcb", "schematic"].includes(kind) || valid.has(id)) {
      complete = false;
      continue;
    }
    valid.set(id, { id, kind, authorized: authorized === true });
  }
  const candidates = [...valid.values()];
  result.candidateTargets = candidates.slice(0, MAX_REPORTED_CANDIDATES);
  result.candidateTargetsTruncated = observed.length > MAX_REPORTED_CANDIDATES;
  const eligible = candidates.filter(({ kind }) => kind === (pcbRequired ? "pcb" : "window"));
  const selected = complete
    ? state.selectedTargetId !== undefined
      ? eligible.find(({ id }) => id === state.selectedTargetId)
      : eligible.length === 1
        ? eligible[0]
        : undefined
    : undefined;

  const canPrepareDocument = pcbRequired && registeredRecoveryTool(ctx, "cdp_doc_open", false);
  if (complete && !selected && (eligible.length > 1 || state.selectedTargetId !== undefined)) {
    result.requiresUserAction = true;
    result.reasonCode = "AMBIGUOUS_TARGET";
    if (available(ctx, inspectTool))
      result.nextActions.push({ kind: "inspect_targets", toolName: inspectTool });
  } else if (selected && !selected.authorized) {
    if (!pcbRequired || (executionState === "not_started" && canPrepareDocument)) {
      result.requiresUserAction = true;
      result.reasonCode = "AUTHORIZATION_REQUIRED";
      result.missingContext.push("authorization");
    }
  } else if (selected && executionState === "not_started") {
    if (!pcbRequired) {
      result.nextActions.push({ kind: "bind_target", targetId: selected.id });
    } else if (available(ctx, "cdp_doc_open", false)) {
      result.nextActions.push({
        kind: "prepare_document",
        toolName: "cdp_doc_open",
        targetId: selected.id,
      });
    } else if (canPrepareDocument && !ctx.authorizedTools?.has("cdp_doc_open")) {
      result.requiresUserAction = true;
      result.reasonCode = "AUTHORIZATION_REQUIRED";
      result.missingContext.push("authorization");
    }
  } else if (available(ctx, inspectTool)) {
    result.nextActions.push({ kind: "inspect_targets", toolName: inspectTool });
  }
  return result;
}

function projectWindowSelection(
  evidence: PageSelectionEvidence,
  problem: "PAGE_SELECTION" | "NO_TARGET_WINDOW",
): RecoveryResult & { nextActions: [] } {
  const { candidateIds } = evidence;
  const candidates: RecoveryTarget[] = [];
  const seen = new Set<string>();
  let candidatesComplete =
    evidence.candidatesComplete && candidateIds.length <= MAX_INSPECTED_CANDIDATES;
  for (const id of candidateIds.slice(0, MAX_INSPECTED_CANDIDATES)) {
    if (!isReference(id) || seen.has(id)) {
      candidatesComplete = false;
      continue;
    }
    seen.add(id);
    candidates.push({ id, kind: "window", authorized: false });
  }
  const plan = planRecovery({
    executionState: "not_started",
    problem,
    candidates,
    candidatesComplete,
  });
  return {
    ...plan,
    candidateTargetsTruncated: plan.candidateTargetsTruncated || !candidatesComplete,
    nextActions: [],
  };
}

/** Describe a rejected pre-connection selection without authorizing or scheduling recovery. */
export function planPageSelectionRecovery(
  evidence: PageSelectionEvidence,
  registry?: ToolRegistrySnapshot,
  platform: NodeJS.Platform = process.platform,
): PageSelectionRecoveryResult {
  const result: PageSelectionRecoveryResult = projectWindowSelection(evidence, "PAGE_SELECTION");
  if (registeredRecoveryTool({ registry, platform }, "cdp_targets", true)) {
    result.inspectionTool = "cdp_targets";
  }
  return result;
}

/**
 * Describe a rejected predispatch Bridge window selection from lease-free enumeration only.
 * The caller must sanitize IDs and preserve unusable entries as null or mark evidence incomplete.
 */
export function planBridgeWindowRecovery(
  evidence: PageSelectionEvidence,
  registry?: ToolRegistrySnapshot,
  platform: NodeJS.Platform = process.platform,
): BridgeWindowRecoveryResult {
  const result: BridgeWindowRecoveryResult = projectWindowSelection(evidence, "NO_TARGET_WINDOW");
  if (registeredRecoveryTool({ registry, platform }, "bridge_windows", true)) {
    result.inspectionTool = "bridge_windows";
  }
  return result;
}
