import assert from "node:assert/strict";

import { test } from "vite-plus/test";

import {
  isSensitiveKey,
  redact,
  redactDeep,
  redactDocumentUrl,
  REDACTED,
} from "../../../src/cdp/redact.ts";

// Public fixtures only: no credentials or endpoints from a running process.
const HEADER = "X-LCEDA-Bridge-Token";
const MARKER = "PUBLIC_DIAGNOSTIC_TEST_MARKER";
const SOCKET = `ws://debug.invalid:49151/devtools/page/${MARKER}?view=pcb#fragment`;
const SECURE_SOCKET = `WSS://fixture:${MARKER}@[2001:db8::1]:49152/devtools/browser/fixture`;
const PAGE = {
  type: "page",
  id: "page-fixture",
  title: "PCB fixture",
  url: "https://board.invalid/editor?view=pcb%20layout&tab=layers",
};

test("raw header lines and explicit WebSocket addresses have no connectable details", () => {
  for (const name of [HEADER, "x-lceda-bridge-token", "X-Lceda-Bridge-Token", "X-API-Key"]) {
    assert.ok(isSensitiveKey(name));
    assert.equal(
      redact(`trace ${name}\t:  ${MARKER}\r\nX-Public-Field: unchanged`),
      `trace ${name}: ${REDACTED}\r\nX-Public-Field: unchanged`,
    );
  }
  assert.equal(redact(`Authorization: Bearer ${MARKER}`), `Authorization: ${REDACTED}`);
  for (const url of [SOCKET, SECURE_SOCKET]) {
    assert.equal(redact(url), REDACTED);
    assert.equal(redact(`endpoint ${url} type=page`), `endpoint ${REDACTED} type=page`);
    assert.equal(redact(encodeURIComponent(url)), REDACTED);
    assert.equal(redactDocumentUrl(url), REDACTED);
  }
  assert.equal(redactDocumentUrl(PAGE.url), "https://board.invalid");
});

test("bare values of quoted credential headers are masked through the end of the diagnostic line", () => {
  const publicLine = "X-Public-Field: unchanged";
  for (const newline of ["\n", "\r\n"]) {
    for (const [quote, name] of [
      [`"`, "Authorization"],
      ["'", HEADER],
    ]) {
      const field = `${quote}${name}${quote}: `;
      const clean = redact(`trace ${field}public words ${MARKER}${newline}${publicLine}`);
      assert.equal(clean, `trace ${field}${quote}${REDACTED}${quote}${newline}${publicLine}`);
      assert.equal(redact(clean), clean);
    }
  }
});

test("an unterminated quoted diagnostic header value does not consume the next line", () => {
  for (const lead of ["trace ", "trace, "]) {
    const clean = redact(
      `${lead}"Authorization": "public words ${MARKER}\nX-Public-Field: unchanged`,
    );
    assert.equal(clean, `${lead}"Authorization": "${REDACTED}"\nX-Public-Field: unchanged`);
    assert.equal(redact(clean), clean);
  }
});

test("structured JSON credential header values are masked without changing public siblings", () => {
  const log = {
    before: { label: "fixture" },
    Authorization: { entries: [MARKER, { value: "public words" }] },
    [HEADER]: [MARKER, { value: "public words" }],
    after: { ready: false, count: 0, value: null },
  };
  for (const indent of [0, 2]) {
    for (const value of [log.Authorization, MARKER, false, null, 1.5e21]) {
      const clean = redact(JSON.stringify({ ...log, Authorization: value }, null, indent));
      assert.deepEqual(JSON.parse(clean), { ...log, Authorization: REDACTED, [HEADER]: REDACTED });
      assert.equal(redact(clean), clean);
    }
  }
  assert.equal(
    redact(`"X-API-Key":  \r\nX-Public-Field: unchanged`),
    `"X-API-Key":  "${REDACTED}"\r\nX-Public-Field: unchanged`,
  );
});

test("JSON logs retain ordinary siblings, even with header lines inside string fields", () => {
  const log = {
    message: `trace ${HEADER}: ${MARKER}\r\nX-Public-Field: unchanged`,
    [HEADER]: [MARKER, { value: `${MARKER} with spaces and a quote \"` }],
    ...PAGE,
    headers: { "x-lceda-bridge-token": { value: MARKER }, "content-type": "application/json" },
    webSocketDebuggerUrl: SOCKET,
    endpointMessage: `CDP endpoint ${SECURE_SOCKET} reported`,
    ready: false,
    count: 0,
    value: null,
  };
  for (const indent of [0, 2]) {
    const prefix = "debug observation: ";
    const input = prefix + JSON.stringify(log, null, indent);
    const clean = redact(input);
    assert.ok(clean.startsWith(prefix));
    assert.equal(redact(clean), clean);
    assert.deepEqual(JSON.parse(clean.slice(prefix.length)), {
      ...log,
      message: `trace ${HEADER}: ${REDACTED}\r\nX-Public-Field: unchanged`,
      [HEADER]: REDACTED,
      headers: { "x-lceda-bridge-token": REDACTED, "content-type": "application/json" },
      webSocketDebuggerUrl: REDACTED,
      endpointMessage: `CDP endpoint ${REDACTED} reported`,
    });
  }

  const escaped = `{"X\\u002dLCEDA-Bridge-Token":"${MARKER}","kept":true}`;
  assert.deepEqual(JSON.parse(redact(escaped)), { [HEADER]: REDACTED, kept: true });
  const wrapped = JSON.stringify({ log: escaped, kept: "outer" });
  assert.deepEqual(JSON.parse(redact(wrapped)), {
    log: redact(escaped),
    kept: "outer",
  });
});

test("plain output data retains safe page fields and value types without reading accessors", () => {
  const headers = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(headers, HEADER, {
    enumerable: true,
    get: () => assert.fail("redaction must not invoke a getter"),
  });
  const input = {
    ...PAGE,
    nested: [headers, SOCKET, 3, false, null],
    webSocketDebuggerUrl: "fixture-without-a-scheme",
    metadata: { "x-lceda-bridge-token": MARKER, count: 2 },
  };
  assert.deepEqual(redactDeep(input), {
    ...PAGE,
    nested: [{ [HEADER]: REDACTED }, REDACTED, 3, false, null],
    webSocketDebuggerUrl: REDACTED,
    metadata: { "x-lceda-bridge-token": REDACTED, count: 2 },
  });
  assert.equal(input.nested[1], SOCKET);
});

test("known parameter redaction preserves neighboring public URL fields", () => {
  const suffix = "view=pcb%20layout&tab=layers";
  const base = "https://board.invalid/editor";
  assert.equal(redact(PAGE.url), PAGE.url);
  assert.equal(
    redact(`${base}?${suffix}&%61pi%5Fkey=${MARKER}%26x%3D${MARKER}#mode=normal`),
    `${base}?${suffix}&api_key=${REDACTED}#mode=normal`,
  );
  assert.equal(redact(`${base}%3Ftoken=${MARKER}`), `sensitive=${REDACTED}`);
  assert.equal(
    redact(`${base}?${suffix}#connect=${encodeURIComponent(SOCKET)}`),
    `${base}?${suffix}#${REDACTED}`,
  );
});

test("legacy fragment keys are masked without splitting a sensitive URL value at semicolons", () => {
  const legacy = `https://board.invalid/#page=1;SESSION_ID=${MARKER}&view=pcb`;
  const expected = "https://board.invalid/#page=1;SESSION_ID=<REDACTED>&view=pcb";
  assert.equal(redact(legacy), expected);
  assert.equal(redact(expected), expected);
  assert.deepEqual(JSON.parse(redact(JSON.stringify({ url: legacy, ready: true }))), {
    url: expected,
    ready: true,
  });
  assert.equal(
    redact(`https://board.invalid/?token=one;tail=${MARKER}&view=pcb`),
    "https://board.invalid/?token=<REDACTED>&view=pcb",
  );
});

test("literal apostrophes and quoted assignments do not split sensitive values", () => {
  const url = `https://board.invalid/?token=prefix'${MARKER}'suffix&view=pcb`;
  const clean = "https://board.invalid/?token=<REDACTED>&view=pcb";
  assert.equal(redact(url), clean);
  assert.equal(redact(clean), clean);
  assert.deepEqual(JSON.parse(redact(JSON.stringify({ url, ready: true }))), {
    url: clean,
    ready: true,
  });
  assert.equal(
    redact(`status=ready token='private ${MARKER}' view=pcb`),
    `status=ready token=${REDACTED} view=pcb`,
  );
  assert.equal(redact(`status=ready token=\"private ${MARKER}`), `status=ready token=${REDACTED}`);
  for (const endpoint of [
    `https://board.invalid/${MARKER}`,
    `https://board.invalid/public,${MARKER}`,
    `https://[2001:db8::1]:8080/public/${MARKER}`,
  ]) {
    assert.equal(redact(`token=${endpoint} view=pcb`), `token=${REDACTED} view=pcb`);
  }
  assert.equal(
    redact(`https://board.invalid/?token=prefix;${MARKER}&view=pcb`),
    "https://board.invalid/?token=<REDACTED>&view=pcb",
  );
});

test("size boundaries must be applied to sanitized content, not to raw field prefixes", () => {
  const longValue = `${MARKER}${"x".repeat(65_536)}`;
  const input = JSON.stringify({
    [HEADER]: { value: longValue },
    webSocketDebuggerUrl: `${SOCKET}/${longValue}`,
    ...PAGE,
  });
  const limit = input.indexOf(MARKER) + "PUBLIC_DIAG".length;
  assert.ok(input.slice(0, limit).includes("PUBLIC_DIAG"));
  const safe = redact(input);
  assert.ok(!safe.slice(0, limit).includes("PUBLIC_DIAG"));
  assert.deepEqual(JSON.parse(safe), {
    [HEADER]: REDACTED,
    webSocketDebuggerUrl: REDACTED,
    ...PAGE,
  });
  assert.equal(redact(`{"${HEADER}":"${longValue}`), `{"${HEADER}":"${REDACTED}"`);
});
