import { isPublicOpaqueReference } from "../cdp/documentView.ts";
import { REDACTED, redact, redactDeep } from "../cdp/redact.ts";
import type { BoardState } from "./boardState.ts";
import { DOC_LIST_JS, DOC_PROBE_JS, NET_NAMES_JS } from "./payloads.ts";

export class FixedReadViewError extends Error {
  readonly read: "document" | "network_names";
  readonly viewReason: "malformed_result" | "identity_incomplete";
  readonly code = "BAD_RESPONSE";

  constructor(
    read: "document" | "network_names",
    viewReason: "malformed_result" | "identity_incomplete" = "malformed_result",
  ) {
    super(
      viewReason === "identity_incomplete"
        ? "固定文档读取缺少文档标识。"
        : read === "document"
          ? "固定文档读取返回了不符合约定的数据。"
          : "固定网络名称读取返回了不符合约定的数据。",
    );
    this.read = read;
    this.viewReason = viewReason;
    this.name = "FixedReadViewError";
  }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Interpret the fixed document probe without modifying its private identity. */
export function parseDocumentProbe(value: unknown): { type: number; uuid: string } | null {
  if (value === null) return null;
  const record = recordOf(value);
  if (!record) throw new FixedReadViewError("document");
  const typeField = Object.getOwnPropertyDescriptor(record, "type");
  const type = typeField && "value" in typeField ? typeField.value : undefined;
  if (typeof type !== "number" || !Number.isSafeInteger(type))
    throw new FixedReadViewError("document");
  const uuidField = Object.getOwnPropertyDescriptor(record, "uuid");
  if (uuidField && !("value" in uuidField)) throw new FixedReadViewError("document");
  const uuid = uuidField?.value;
  if (uuid == null || (typeof uuid === "string" && !uuid.trim())) {
    throw new FixedReadViewError("document", "identity_incomplete");
  }
  if (typeof uuid !== "string") throw new FixedReadViewError("document");
  return { type, uuid };
}

function publicUuid(uuid: string): string {
  return isPublicOpaqueReference(uuid) ? uuid : REDACTED;
}

/** Public view only. The raw UUID remains the private transport binding. */
export function documentProbeView(value: unknown): { type: number; uuid: string } | null {
  const identity = parseDocumentProbe(value);
  return identity === null ? null : { type: identity.type, uuid: publicUuid(identity.uuid) };
}

function networkNamesView(value: unknown) {
  const record = recordOf(value);
  if (!record) throw new FixedReadViewError("network_names");
  const fields = ["available", "count", "netNames"].map((key) =>
    Object.getOwnPropertyDescriptor(record, key),
  );
  if (fields.some((field) => !field || !("value" in field)))
    throw new FixedReadViewError("network_names");
  const [available, count, names] = fields.map((field): unknown => field?.value);
  if (available === false && count === null && names === null) {
    return { available: false, count: null, netNames: null };
  }
  if (available !== true || !Array.isArray(names) || count !== names.length) {
    throw new FixedReadViewError("network_names");
  }
  const netNames: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const field = Object.getOwnPropertyDescriptor(names, String(i));
    if (!field || !("value" in field) || typeof field.value !== "string") {
      throw new FixedReadViewError("network_names");
    }
    netNames.push(redact(field.value));
  }
  return { available: true, count: netNames.length, netNames };
}

function ownDataField(record: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(record, key);
  return field?.enumerable && "value" in field ? field.value : undefined;
}

function maskDiagnosticTarget(raw: unknown, projected: unknown): void {
  const view = recordOf(projected);
  const target = recordOf(raw);
  if (!view || !target || !Object.hasOwn(view, "documentUuid")) return;
  const channel = ownDataField(target, "channel");
  if (
    (channel !== "bridge" && channel !== "cdp") ||
    typeof ownDataField(target, "transportTargetId") !== "string"
  )
    return;
  const uuid = ownDataField(target, "documentUuid");
  // Only tighten the generic view. An accepted UUID may still be masked there (e.g. phone digits).
  if (uuid != null && !isPublicOpaqueReference(uuid)) view.documentUuid = REDACTED;
}

/** Display only: mask document references at known routing diagnostic slots, not arbitrary UUIDs. */
export function routingDiagnosticView(details: unknown): unknown {
  const projected = redactDeep(details);
  const raw = recordOf(details);
  const view = recordOf(projected);
  if (!raw || !view) return projected;

  maskDiagnosticTarget(ownDataField(raw, "target"), ownDataField(view, "target"));
  for (const slot of ["candidates", "documentProbes"]) {
    const rows = ownDataField(raw, slot);
    const viewRows = ownDataField(view, slot);
    if (!Array.isArray(rows) || !Array.isArray(viewRows)) continue;
    for (const key of Object.keys(viewRows)) {
      // Skip custom array properties; only actual rows are diagnostic slots.
      if (!/^(?:0|[1-9]\d*)$/u.test(key) || Number(key) >= viewRows.length) continue;
      const row = ownDataField(rows, key);
      const viewRow = ownDataField(viewRows, key);
      if (slot === "candidates") {
        maskDiagnosticTarget(row, viewRow);
      } else {
        const probe = recordOf(row);
        const viewProbe = recordOf(viewRow);
        if (probe && viewProbe)
          maskDiagnosticTarget(ownDataField(probe, "target"), ownDataField(viewProbe, "target"));
      }
    }
  }
  return projected;
}

/** Display only. Never use the projected names to identify or fingerprint a board. */
export function boardStateView(state: BoardState): BoardState {
  return { ...state, nets: redactDeep(state.nets) };
}

export function fixedReadValueView(code: string, value: unknown): unknown {
  if (code === DOC_PROBE_JS) return documentProbeView(value);
  if (code === NET_NAMES_JS) return networkNamesView(value);
  if (code !== DOC_LIST_JS) return redactDeep(value);
  // The legacy script clips exceptions at the source. The full diagnostic is not available
  // here, so do not attempt to expose a redacted form of a partial exception.
  if (value === null) return null;
  if (typeof value !== "object" || !Object.hasOwn(value, "documents")) return REDACTED;
  const documents = (value as { documents: unknown }).documents;
  if (!Array.isArray(documents)) return REDACTED;
  return {
    documents: documents.map((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return REDACTED;
      const row = item as Record<string, unknown>;
      if (row.kind === "error") {
        return {
          kind: "error",
          scope: row.scope === "pcb" || row.scope === "sch" ? row.scope : "unknown",
          message: "固定文档列表读取未能完成此部分。",
        };
      }
      if (row.kind !== "pcb" && row.kind !== "sch") return REDACTED;
      const out: Record<string, string | null> = { kind: row.kind };
      for (const field of ["name", "uuid", "project", row.kind === "pcb" ? "board" : "schematic"]) {
        const fieldValue = row[field];
        if (typeof fieldValue === "string") {
          out[field] = field === "uuid" ? publicUuid(fieldValue) : redact(fieldValue);
        } else if (fieldValue === null) out[field] = null;
      }
      return out;
    }),
  };
}
