import { attributionOf, profileLabel, versionBrowser, type DiscoverResult } from "./discover.ts";
import { isPublicOpaqueReference } from "./documentView.ts";
import { REDACTED, redact } from "./redact.ts";
import type { FrameRow } from "./targets.ts";

export function publicVersionView(version: unknown): Record<string, unknown> | null {
  if (version === null || typeof version !== "object" || Array.isArray(version)) return null;
  const record = version as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const field of ["Browser", "Protocol-Version", "User-Agent", "V8-Version"]) {
    if (typeof record[field] === "string") output[field] = redact(record[field]);
  }
  if (typeof record.webSocketDebuggerUrl === "string") output.webSocketDebuggerUrl = REDACTED;
  return output;
}

/** Public diagnostics use a short human label, not the profile file path or debugger address. */
export function discoverView(item: DiscoverResult) {
  return {
    port: item.port,
    source: item.source,
    profile: redact(profileLabel(item.profile)),
    cdp: item.cdp,
    uuidMatch: item.uuidMatch,
    browser: redact(versionBrowser(item.version)) || null,
    attribution: attributionOf(item),
    version: publicVersionView(item.version),
  };
}

/** Preserve ordinary protocol IDs, but never exempt a header-shaped ID from content masking. */
export function isPublicTargetId(id: unknown): id is string {
  return isPublicOpaqueReference(id);
}

export function targetView(target: Record<string, unknown>) {
  const output: {
    id?: string;
    type?: string;
    title?: string;
    url?: string;
    webSocketDebuggerUrl?: string;
  } = {};
  const { id } = target;
  if (isPublicTargetId(id)) output.id = id;
  for (const field of ["type", "title", "url"] as const) {
    if (typeof target[field] === "string") output[field] = redact(target[field]);
  }
  if (typeof target.webSocketDebuggerUrl === "string") output.webSocketDebuggerUrl = REDACTED;
  return output;
}

export function frameRowsView(rows: readonly FrameRow[]): FrameRow[] {
  return rows.map(({ depth, name, url }) => ({ depth, name: redact(name), url: redact(url) }));
}
