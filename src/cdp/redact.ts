/** Shared data-boundary redaction. This is not arbitrary secret discovery in free-form data. */
export const REDACTED = "<REDACTED>";

// Keep in sync with the Bridge protocol header and CDP's version/target field.
const BRIDGE_TOKEN_HEADER = "x-lceda-bridge-token";
const DEBUGGER_URL_FIELD = "websocketdebuggerurl";

export const SENSITIVE_PARAMS: readonly string[] = Object.freeze([
  "username",
  "user_email",
  "email",
  "phone",
  "customer_code",
  "license",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "authorization",
  "key",
  "apikey",
  "api_key",
  "secret",
  "client_secret",
  "password",
  "passwd",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "code",
  "jwt",
  "session",
  "ticket",
  "cookie",
  "set_cookie",
  "credential",
  "credentials",
  "private_key",
  "login_token",
  DEBUGGER_URL_FIELD,
  BRIDGE_TOKEN_HEADER,
]);

const sensitiveCanonical = new Set(SENSITIVE_PARAMS.map(compactKey));
const MAX_DECODE_ROUNDS = 4;
const MAX_DEPTH = 64;

/** Decode percent byte runs independently; malformed escapes elsewhere must not prevent masking. */
function decodePercentRuns(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9a-f])/gi, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 16)),
      );
    }
  });
}

function decodeKey(value: string): string {
  let decoded = value.replace(/\+/g, " ");
  for (let i = 0; i < MAX_DECODE_ROUNDS; i += 1) {
    const next = decodePercentRuns(decoded);
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.normalize("NFKC").trim();
}

function compactKey(value: string): string {
  return value.toLowerCase().replace(/[\s_.-]/g, "");
}

/** Use the same key policy for request classification and output sanitization. */
export function isSensitiveKey(name: string): boolean {
  const decoded = decodeKey(name);
  const components = [decoded, ...decoded.split(/[.\[\]]/u)];
  return components.some((component) => {
    const key = compactKey(component);
    return (
      sensitiveCanonical.has(key) ||
      /(?:token|password|passwd|secret|credential|signature|apikey|privatekey|sessionid|authorization|cookie)$/.test(
        key,
      )
    );
  });
}

// Sensitive values are removed before any decoding of delimiters. Do not decode or re-encode
// ordinary URL components; a %26 inside a secret value belongs to that value.
const PARAM_RE = /(^|&amp;|[?&#;\s(])([^?&#;=\s<>"'()]{1,256})=(<REDACTED>|[^&#;\s"'<>)]*)/gi;
// In a URL, apostrophes and parentheses can be literal value characters, not quote boundaries.
const URL_KEY_RE = /(^|&amp;|[?&#;])([^?&#;=\s<>"]{1,256})=/gi;
const URL_VALUE_RE = /(?:<REDACTED>|[^&#\s"<>])*/y;
const ABSOLUTE_URL_VALUE_RE = /(?:https?|wss?):\/\/(?:<REDACTED>|[^\s<>"])+/iy;
const AUTHORITY_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^/?#\s<>"]*@(?=[^/?#\s<>"])/gi;
const SOCKET_RE = /\bwss?:\/\/[^\s<>"]*/gi;
const HEADER_NAMES = `authorization|proxy-authorization|cookie|set-cookie|x-api-key|${BRIDGE_TOKEN_HEADER}`;
const CREDENTIAL_HEADER_RE = new RegExp(`^(?:${HEADER_NAMES})$`, "i");
const DIAGNOSTIC_TOKEN_RE = new RegExp(
  String.raw`(?<assignPrefix>^|[?&#;\s(])(?<assignKey>[^?&#;=\s<>"'()]{1,256})(?<assignSeparator>[ \t]*=[ \t]*)(?=["']|(?:https?|wss?)://)|"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|(?<url>\b(?:https?|wss?)://(?:<REDACTED>|[^\s<>"])+)|(?<![\w.-])(?<header>${HEADER_NAMES})[ \t]*:[^\r\n]*`,
  "gi",
);
// Start at a local-part boundary; do not rescan every suffix of a long plain word.
const EMAIL_RE = /(?<![\w.+-])[\w.+-]+@[\w-]+\.[\w.-]+/g;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const PERCENT_ESCAPE_RE = /%[0-9a-f]{2}/i;

function publicKeySpelling(name: string): string {
  const decoded = decodeKey(name);
  return /^[\w.-]+$/.test(decoded) ? decoded : "sensitive";
}

/** Look for legacy semicolon keys without treating semicolons as safe inside a sensitive value. */
function maskUrlFields(text: string): string {
  const keys = new RegExp(URL_KEY_RE);
  const values = new RegExp(URL_VALUE_RE);
  const pieces: string[] = [];
  let cursor = 0;
  for (let match = keys.exec(text); match; match = keys.exec(text)) {
    const [, prefix, name] = match;
    if (!isSensitiveKey(name)) continue;
    pieces.push(text.slice(cursor, match.index), `${prefix}${publicKeySpelling(name)}=${REDACTED}`);
    values.lastIndex = keys.lastIndex;
    values.exec(text);
    cursor = keys.lastIndex = values.lastIndex;
  }
  if (!pieces.length) return text;
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

function maskUnquoted(
  text: string,
  depth: number,
  scanEncoded: boolean,
  absoluteUrl = false,
): string {
  const withoutTransport = text
    .replace(SOCKET_RE, REDACTED)
    .replace(AUTHORITY_RE, (_match, scheme: string) => `${scheme}${REDACTED}@`);
  const masked = (
    absoluteUrl
      ? maskUrlFields(withoutTransport)
      : withoutTransport.replace(PARAM_RE, (match, prefix: string, name: string) =>
          isSensitiveKey(name) ? `${prefix}${publicKeySpelling(name)}=${REDACTED}` : match,
        )
  )
    .replace(EMAIL_RE, REDACTED)
    .replace(PHONE_RE, REDACTED);
  if (!scanEncoded || !PERCENT_ESCAPE_RE.test(masked)) return masked;
  // Literal query delimiters already define independent fields. Probe each opaque component
  // without re-encoding it, so a masked field does not erase adjacent public parameters.
  return masked.replace(/[^\s<>"'?&;#()]+/g, (token) => {
    if (!PERCENT_ESCAPE_RE.test(token)) return token;
    let decoded = token;
    for (let i = 0; i < MAX_DECODE_ROUNDS; i += 1) {
      const next = decodePercentRuns(decoded);
      if (next === decoded) break;
      decoded = next;
      if (maskText(decoded, depth + 1, false) !== decoded) return REDACTED;
    }
    return token;
  });
}

/** Find the extent of a sensitive field value, including arrays and objects, before masking. */
function fieldValueEnd(text: string, start: number): number {
  const first = text[start];
  if (first !== '"' && first !== "'" && first !== "[" && first !== "{") {
    const scalar = /[^,}\]\s]*/y;
    scalar.lastIndex = start;
    return start + (scalar.exec(text)?.[0].length ?? 0);
  }
  const closing: string[] = [];
  let quote: string | undefined;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      closing.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      if (closing.pop() !== ch) break;
    }
    if (!quote && closing.length === 0) return i + 1;
  }
  // Incomplete or ambiguous sensitive values must not contribute a raw prefix to a preview.
  return text.length;
}

const JSON_SCALAR_FIELD_RE =
  /(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=\s*(?:}|,\s*"(?:[^"\\\r\n]|\\[^\r\n])*"\s*:))/y;

function followsObjectDelimiter(text: string, keyStart: number): boolean {
  let index = keyStart - 1;
  while (index >= 0 && /\s/u.test(text[index]!)) index--;
  return text[index] === "{" || text[index] === ",";
}

function maskText(text: string, depth: number, scanEncoded: boolean): string {
  if (depth > MAX_DEPTH) return REDACTED;
  // At each position quoted strings take precedence over header lines. In a JSON log, even
  // a raw header inside a message is then bounded by that string, not by the end of the log line.
  const tokens = new RegExp(DIAGNOSTIC_TOKEN_RE);
  const colon = /\s*:\s*/y;
  const headerColon = /[ \t]*:[ \t]*/y;
  const headerLine = /[^\r\n]*/y;
  const jsonScalarField = new RegExp(JSON_SCALAR_FIELD_RE);
  const jsonStringField = /"(?:[^"\\\r\n]|\\[^\r\n])*"/y;
  const absoluteValue = new RegExp(ABSOLUTE_URL_VALUE_RE);
  const out: string[] = [];
  let end = 0;
  for (let token = tokens.exec(text); token !== null; token = tokens.exec(text)) {
    out.push(maskUnquoted(text.slice(end, token.index), depth, scanEncoded));
    end = tokens.lastIndex;
    const groups = token.groups;
    if (groups?.header !== undefined) {
      out.push(`${groups.header}: ${REDACTED}`);
      continue;
    }
    if (groups?.assignKey !== undefined) {
      if (isSensitiveKey(groups.assignKey)) {
        const name = decodeKey(groups.assignKey);
        out.push(
          `${groups.assignPrefix}${/^[\w.-]+$/.test(name) ? name : "sensitive"}${groups.assignSeparator}${REDACTED}`,
        );
        absoluteValue.lastIndex = end;
        end = tokens.lastIndex = absoluteValue.test(text)
          ? absoluteValue.lastIndex
          : fieldValueEnd(text, end);
      } else {
        out.push(token[0]);
      }
      continue;
    }
    if (groups?.url !== undefined) {
      out.push(maskUnquoted(groups.url, depth, scanEncoded, true));
      continue;
    }

    const literal = token[0];
    const quote = literal[0];
    let value = literal.slice(1, -1);
    if (quote === '"' && value.includes("\\")) {
      try {
        value = JSON.parse(literal) as string;
      } catch {
        // Allow plain diagnostic quotes that aren't JSON strings.
      }
    }
    colon.lastIndex = end;
    if (colon.test(text) && isSensitiveKey(value)) {
      const key = maskText(value, depth + 1, scanEncoded);
      const safeKey = key === value ? literal : `${quote}${REDACTED}${quote}`;
      let valueStart = colon.lastIndex;
      let valueEnd: number | undefined;
      headerColon.lastIndex = end;
      if (CREDENTIAL_HEADER_RE.test(decodeKey(value)) && headerColon.test(text)) {
        const first = text[valueStart];
        jsonScalarField.lastIndex = valueStart;
        jsonStringField.lastIndex = valueStart;
        // Plausible JSON fields retain structured/primitive boundaries and public siblings.
        // A diagnostic header on an ordinary line masks even a bare or incomplete value.
        const objectValue =
          followsObjectDelimiter(text, token.index) &&
          (first === "[" ||
            first === "{" ||
            jsonStringField.test(text) ||
            jsonScalarField.test(text));
        if (!objectValue) {
          valueStart = headerColon.lastIndex;
          headerLine.lastIndex = valueStart;
          headerLine.exec(text);
          valueEnd = headerLine.lastIndex;
        }
      }
      out.push(safeKey, text.slice(end, valueStart), `${quote}${REDACTED}${quote}`);
      end = tokens.lastIndex = valueEnd ?? fieldValueEnd(text, valueStart);
    } else {
      const masked = maskText(value, depth + 1, scanEncoded);
      out.push(masked === value ? literal : quote === '"' ? JSON.stringify(masked) : `'${masked}'`);
    }
  }
  out.push(maskUnquoted(text.slice(end), depth, scanEncoded));
  return out.join("");
}

/** Mask known diagnostic syntax. Apply to the full text before taking any output preview. */
export function redact(text: string): string {
  return text ? maskText(text, 0, true) : text;
}

/** Project document URL reads to an HTTP(S) origin only, never to a WebSocket address. */
export function redactDocumentUrl(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return REDACTED;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return redact(url.origin);
    }
  } catch {
    // An opaque/malformed URL can still carry sensitive data.
  }
  return REDACTED;
}

/** Clone plain data without running getters or treating object keys as property setters. */
export function redactDeep<T>(value: T, stableReferences?: ReadonlyMap<string, string>): T {
  const stack = new Set<object>();
  const path: string[] = [];
  function visit(item: unknown, depth: number): unknown {
    if (typeof item === "string") {
      return stableReferences?.get(JSON.stringify(path)) === item ? item : redact(item);
    }
    if (
      item === null ||
      typeof item === "number" ||
      typeof item === "boolean" ||
      item === undefined
    )
      return item;
    if (typeof item !== "object" || depth > MAX_DEPTH || stack.has(item)) return REDACTED;
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (!array && prototype !== Object.prototype && prototype !== null) return REDACTED;
    stack.add(item);
    const out: Record<string, unknown> | unknown[] = array ? [] : {};
    for (const key of Object.keys(item)) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor) continue;
      const maskedKey = redact(key);
      path.push(key);
      const safeValue =
        isSensitiveKey(key) || !("value" in descriptor)
          ? REDACTED
          : visit(descriptor.value, depth + 1);
      path.pop();
      Object.defineProperty(out, maskedKey, {
        value: safeValue,
        configurable: true,
        writable: true,
        enumerable: true,
      });
    }
    stack.delete(item);
    return out;
  }
  return visit(value, 0) as T;
}
