import path from "node:path";
import { expect, test } from "vite-plus/test";

import { discoverView, frameRowsView, targetView } from "../../../src/cdp/endpointView.ts";

const marker = "fixture_endpoint_marker";
const url = `https://example.test/editor?view=pcb&token=${marker}`;
const debuggerUrl = `ws://127.0.0.1:9222/devtools/page/${marker}`;

test("public CDP discovery preserves public diagnostics, not the profile path or socket", () => {
  const profile = path.join(marker, "profile", "cache.x64.3", "DevToolsActivePort");
  const view = discoverView({
    port: 9222,
    source: "DevToolsActivePort",
    profile,
    cdp: true,
    uuidMatch: true,
    version: {
      Browser: `Fixture ${url}`,
      "Protocol-Version": "1.3",
      webSocketDebuggerUrl: debuggerUrl,
      extra: marker,
    },
  });
  expect(JSON.stringify(view)).not.toContain(marker);
  expect(view).toMatchObject({
    port: 9222,
    profile: "profile/cache.x64.3",
    uuidMatch: true,
    version: { "Protocol-Version": "1.3", webSocketDebuggerUrl: "<REDACTED>" },
  });
  expect(view.version).not.toHaveProperty("extra");
});

test("target IDs remain usable, and targets and frame labels omit unknown or sensitive data", () => {
  expect(
    targetView({
      id: "PAGE-1",
      type: "page",
      title: "Board",
      url,
      webSocketDebuggerUrl: debuggerUrl,
      extra: marker,
    }),
  ).toEqual({
    id: "PAGE-1",
    type: "page",
    title: "Board",
    url: "https://example.test/editor?view=pcb&token=<REDACTED>",
    webSocketDebuggerUrl: "<REDACTED>",
  });
  const labeled = targetView({ id: `X-LCEDA-Bridge-Token:${marker}`, type: "worker", title: url });
  expect(labeled).not.toHaveProperty("id");
  expect(JSON.stringify(labeled)).not.toContain(marker);
  expect(targetView({ id: `X-API-Key:${marker}` })).not.toHaveProperty("id");
  expect(targetView({ id: "page:fixture-1" })).toHaveProperty("id", "page:fixture-1");
  const frames = frameRowsView([{ depth: 1, name: `frame ${url}`, url }]);
  expect(JSON.stringify(frames)).not.toContain(marker);
  expect(frames[0]).toMatchObject({ depth: 1, name: expect.stringContaining("view=pcb") });
});
