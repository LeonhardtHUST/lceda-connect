import type { ActiveDocument, DocumentListResult, OpenDocumentResult } from "./docs.ts";
import { REDACTED, isSensitiveKey, redact, redactDeep } from "./redact.ts";

export function isOpaqueReference(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(value);
}

/** Reference fields bypass ordinary phone-number masking for protocol IDs, not header masking. */
export function isPublicOpaqueReference(value: unknown): value is string {
  if (!isOpaqueReference(value)) return false;
  const colon = value.indexOf(":");
  return colon < 0 || (!isSensitiveKey(value.slice(0, colon)) && redact(value) === value);
}

function reference(value: string): string;
function reference(value: string | null): string | null;
function reference(value: string | null): string | null {
  return value === null || isPublicOpaqueReference(value) ? value : REDACTED;
}

function label(value: string | null): string | null {
  return value === null ? null : redact(value);
}

/** Keep only public fields from the fixed active-document observer. */
export function documentView(document: ActiveDocument): ActiveDocument {
  const { via, project } = document;
  return {
    kind: document.kind,
    name: label(document.name),
    uuid: reference(document.uuid),
    ...(project !== undefined && { project: label(project) }),
    via: via === "getCurrentPcbInfo" || via === "getCurrentSchematicPageInfo" ? via : null,
  };
}

export function documentListView(list: DocumentListResult): DocumentListResult {
  return {
    documents: list.documents.map(({ kind, name, uuid, project, board, schematic }) => ({
      kind,
      name: label(name),
      uuid: reference(uuid),
      ...(project !== undefined && { project: label(project) }),
      ...(board !== undefined && { board: label(board) }),
      ...(schematic !== undefined && { schematic: label(schematic) }),
    })),
    ...(list.errors && {
      errors: list.errors.map(({ scope }) => ({
        kind: "error" as const,
        ...(scope === "pcb"
          ? { scope, message: "pcb-list-unavailable" }
          : scope === "sch"
            ? { scope, message: "schematic-list-unavailable" }
            : { scope: "unknown", message: "document-list-unavailable" }),
      })),
    }),
  };
}

export function openedDocumentView(opened: OpenDocumentResult): OpenDocumentResult {
  return {
    ...redactDeep(opened),
    uuid: reference(opened.uuid),
    ...(opened.active_after ? { active_after: documentView(opened.active_after) } : {}),
  };
}
