import { REDACTED, redact } from "../cdp/redact.ts";
import type { BridgeWindowsResponse } from "./protocol.ts";

/** A validated binding is not permission to publish a peer-selected label. */
export function publicWindowLabel(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? redact(value) : REDACTED;
}

export function publicWindowsView(list: BridgeWindowsResponse) {
  return {
    count: list.count,
    ...(list.serverInstanceId !== undefined && { serverInstanceId: redact(list.serverInstanceId) }),
    activeWindowId: publicWindowLabel(list.activeWindowId),
    windows: list.windows.map(({ windowId, active, connected, sessionEpoch }) => ({
      windowId: redact(windowId),
      active,
      connected,
      ...(sessionEpoch !== undefined && { sessionEpoch: redact(sessionEpoch) }),
    })),
  };
}
