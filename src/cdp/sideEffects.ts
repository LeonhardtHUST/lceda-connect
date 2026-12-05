import { LOCAL_READ_EFFECTS, UNKNOWN_EFFECTS } from "../core/effectPolicy.ts";
import type { EffectSpec } from "../core/effectPolicy.ts";
import { isSensitiveKey, redactDeep, redactDocumentUrl, REDACTED } from "./redact.ts";

/** Legacy diagnostics only. These patterns do not authorize execution or prove an effect. */
export const SIDE_EFFECT_PATTERNS: readonly string[] = Object.freeze([
  String.raw`\.click\s*\(`,
  String.raw`\.dispatchEvent\s*\(`,
  String.raw`\.value\s*=(?!=)`,
  String.raw`\.submit\s*\(`,
  String.raw`\.remove\s*\(`,
  String.raw`\.appendChild\s*\(`,
  String.raw`innerHTML\s*=`,
  String.raw`document\.write`,
  String.raw`\bfetch\s*\(`,
  String.raw`XMLHttpRequest`,
  String.raw`\brequire\s*\(`,
  String.raw`localStorage\s*\.\s*set`,
  String.raw`sessionStorage\s*\.\s*set`,
  String.raw`\beval\s*\(`,
]);
const COMPILED = SIDE_EFFECT_PATTERNS.map((pattern) => new RegExp(pattern));

const MAX_EXPRESSION_LENGTH = 16_384;
const API_CALL = /^(A|eda)\.([A-Za-z][A-Za-z0-9_]*)\.([A-Za-z][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/;
const API_PREFIX = /^(?:return[^\S\r\n\u2028\u2029]+(?:await\s+)?|await\s+)/;
const DOCUMENT_PROPERTY = /^document\.(title|URL|documentURI|readyState|visibilityState)$/;

const NETWORK_READ: EffectSpec = Object.freeze({ ...LOCAL_READ_EFFECTS, network: true });
const SENSITIVE_READ: EffectSpec = Object.freeze({ ...LOCAL_READ_EFFECTS, sensitiveRead: true });
const MUTATION: EffectSpec = Object.freeze({ ...LOCAL_READ_EFFECTS, read: false, mutation: true });
const DESTRUCTIVE_MUTATION: EffectSpec = Object.freeze({ ...MUTATION, destructive: true });

/** A public name alone cannot make an arbitrary observed value public. */
const publicUrlRules: Readonly<Record<string, RegExp | null>> = Object.freeze({
  page: /^P?[0-9]{1,6}$/,
  view: /^(?:pcb|sch|schematic|board|list|grid|2d|3d)$/i,
  mode: /^(?:edit|editor|read|view|viewer|readonly)$/i,
  documentType: /^(?:pcb|sch|schematic|project|[0-9]{1,2})$/i,
  lang: /^[a-z]{2,3}(?:[-_][a-z]{2})?$/i,
  locale: /^[a-z]{2,3}(?:[-_][a-z]{2})?$/i,
  嘉立创示例_参数: /^演示值$/,
  嘉立创示例_不存在: null,
});
export const PUBLIC_URL_PARAM_KEYS = Object.freeze(Object.keys(publicUrlRules));

function publicUrlValue(name: string) {
  const rule = publicUrlRules[name];
  return (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    return typeof value === "string" && value.trim() === value && rule?.test(value)
      ? value
      : REDACTED;
  };
}

function boundedString(value: unknown, max = 256): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}

const noArgs = (args: unknown[]): boolean => args.length === 0;
const oneString = (args: unknown[]): boolean => args.length === 1 && boundedString(args[0]);
const oneKeyword = (args: unknown[]): boolean => args.length === 1 && boundedString(args[0], 128);
const ids = (args: unknown[]): boolean =>
  args.length === 1 &&
  (boundedString(args[0]) ||
    (Array.isArray(args[0]) &&
      args[0].length > 0 &&
      args[0].length <= 128 &&
      args[0].every((id: unknown) => boundedString(id))));

// Documented optional filters of the getAll family (shipped API reference). Each position is a
// scalar filter; JSON literals cannot express a JS `undefined` placeholder, so a later filter
// requires the documented leading defaults to be supplied explicitly.
const flag = (value: unknown): boolean => typeof value === "boolean";
const layerId = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const netName = (value: unknown): boolean => boundedString(value);
const padType = (value: unknown): boolean => value === 0 || value === 1 || value === 2;

function optionalFilters(
  ...allowed: ReadonlyArray<(value: unknown) => boolean>
): (args: unknown[]) => boolean {
  return (args: unknown[]): boolean =>
    args.length <= allowed.length &&
    args.every((value: unknown, index: number) => allowed[index]!(value) === true);
}

interface ReadRule {
  readonly validate: (args: unknown[]) => boolean;
  readonly effects: EffectSpec;
  readonly signature: string;
}

function readRule(
  signature: string,
  validate: ReadRule["validate"],
  effects = LOCAL_READ_EFFECTS,
): ReadRule {
  return Object.freeze({ signature, validate, effects });
}

// Subset of the shipped API reference, not a naming convention. Use conservative overloads.
// The lib_*.search APIs can query the system library; read-only does not mean offline.
export const AUDITED_API_READS: Readonly<Record<string, ReadRule>> = Object.freeze({
  "dmt_SelectControl.getCurrentDocumentInfo": readRule("()", noArgs),
  "dmt_Board.getCurrentBoardInfo": readRule("()", noArgs),
  "pcb_Net.getAllNets": readRule("()", noArgs),
  "pcb_Net.getNet": readRule("(name: string)", oneString),
  "sch_Net.getAllNets": readRule("()", noArgs),
  "sch_Net.getNet": readRule("(name: string)", oneString),
  "pcb_PrimitiveLine.get": readRule("(id: string | string[])", ids),
  "pcb_PrimitiveLine.getAll": readRule(
    "(net?: string, layer?: number, primitiveLock?: boolean)",
    optionalFilters(netName, layerId, flag),
  ),
  "pcb_PrimitiveComponent.get": readRule("(id: string | string[])", ids),
  "pcb_PrimitiveComponent.getAll": readRule(
    "(layer?: number, primitiveLock?: boolean)",
    optionalFilters(layerId, flag),
  ),
  "pcb_PrimitivePad.get": readRule("(id: string | string[])", ids),
  "pcb_PrimitivePad.getAll": readRule(
    "(layer?: number, net?: string, primitiveLock?: boolean, padType?: number)",
    optionalFilters(layerId, netName, flag, padType),
  ),
  "pcb_PrimitiveVia.get": readRule("(id: string | string[])", ids),
  "pcb_PrimitiveString.get": readRule("(id: string | string[])", ids),
  "sch_PrimitiveComponent.get": readRule("(id: string | string[])", ids),
  "sch_PrimitiveWire.get": readRule("(id: string | string[])", ids),
  "lib_Device.search": readRule("(keyword: string)", oneKeyword, NETWORK_READ),
  "lib_Footprint.search": readRule("(keyword: string)", oneKeyword, NETWORK_READ),
  "lib_Symbol.search": readRule("(keyword: string)", oneKeyword, NETWORK_READ),
  "sys_Window.getUrlParam": readRule("(publicKey: string)", oneString),
});

// These names are recognized for diagnostics only; the read adapter never dispatches them.
const KNOWN_MUTATIONS = new Map<string, EffectSpec>([
  ["pcb_PrimitiveLine.delete", DESTRUCTIVE_MUTATION],
  ["pcb_PrimitiveComponent.delete", DESTRUCTIVE_MUTATION],
  ["pcb_PrimitiveLine.modify", MUTATION],
  ["pcb_PrimitiveLine.create", MUTATION],
  ["pcb_Document.autoRouting", MUTATION],
  ["dmt_EditorControl.activateDocument", MUTATION],
  ["sys_Window.urlPushState", MUTATION],
  ["sys_Window.urlReplaceState", MUTATION],
]);

export type ReadEvalContext = "api" | "ui" | "bridge";
export type EvalReasonCode =
  | "registered_read"
  | "unsupported_expression"
  | "unknown_method"
  | "unsupported_arguments"
  | "known_mutation"
  | "sensitive_read"
  | "unknown_url_key";

export interface EvalClassification {
  /** Compatibility predicate: only a local read not requiring special output projection. */
  readonly: boolean;
  reasons: string[];
  stripped: string;
  code: EvalReasonCode;
  effects: EffectSpec;
}

interface Classified extends EvalClassification {
  /** Regenerated source. Never forward the original user string in the restricted lane. */
  plan?: {
    readonly verb: string;
    readonly source: string;
    readonly sanitize: (value: unknown) => unknown;
  };
}

/** Mask comment/string contents in legacy diagnostics, without using the result to approve code. */
export function stripJavaScriptLiterals(code: string): string {
  return code.replace(
    /\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`(?:\\[\s\S]|[^`\\])*(?:`|$)/gu,
    (part) => part.replace(/[^\r\n\u2028\u2029]/gu, " "),
  );
}

function safeSerializedValue(value: unknown): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function safeLiteral(value: unknown): string {
  // Preserve JSON semantics for standalone objects, not JS object literal semantics.
  return `JSON.parse(${safeSerializedValue(JSON.stringify(value))})`;
}

function classify(expression: string, context?: ReadEvalContext): Classified {
  const stripped =
    expression.length <= MAX_EXPRESSION_LENGTH ? stripJavaScriptLiterals(expression) : "";
  const refuse = (code: EvalReasonCode, reason: string, effects = UNKNOWN_EFFECTS): Classified => ({
    readonly: false,
    reasons: [reason],
    stripped,
    code,
    effects,
  });
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    return refuse("unsupported_expression", "expression exceeds the restricted lane size limit");
  }
  let core = expression.trim().replace(/;$/, "").trimEnd();
  if (context !== "ui") core = core.replace(API_PREFIX, "");
  const fromExpression = (value: string) =>
    context === "api" || context === "bridge" ? `return ${value};` : value;
  const accept = (
    verb: string,
    value: string,
    effects = LOCAL_READ_EFFECTS,
    sanitize: (value: unknown) => unknown = redactDeep,
  ): Classified => {
    const reasons = effects.network
      ? ["registered catalog read requires network capability"]
      : sanitize !== redactDeep
        ? ["registered URL read requires an output projection"]
        : [];
    return {
      readonly: reasons.length === 0,
      reasons,
      stripped,
      code: "registered_read",
      effects,
      plan: { verb, source: fromExpression(value), sanitize },
    };
  };

  if (core === "document.cookie")
    return refuse("sensitive_read", "document cookie access is sensitive", SENSITIVE_READ);
  if (context !== "api" && context !== "bridge") {
    const documentProperty = DOCUMENT_PROPERTY.exec(core)?.[1];
    if (documentProperty) {
      return accept(
        `document.${documentProperty}`,
        `document.${documentProperty}`,
        LOCAL_READ_EFFECTS,
        documentProperty === "URL" || documentProperty === "documentURI"
          ? redactDocumentUrl
          : redactDeep,
      );
    }
  }
  const call = API_CALL.exec(core);
  if (call && context !== "ui") {
    const [, root, namespace, method, literalArgs] = call;
    if ((context === "api" && root !== "A") || (context === "bridge" && root !== "eda")) {
      return refuse("unsupported_expression", "API root does not match the dispatch context");
    }
    const key = `${namespace}.${method}`;
    const mutation = KNOWN_MUTATIONS.get(key);
    if (mutation)
      return refuse("known_mutation", "registered mutation is not a restricted read", mutation);
    if (!Object.hasOwn(AUDITED_API_READS, key)) {
      return refuse("unknown_method", "method is not in the audited read registry");
    }
    const rule = AUDITED_API_READS[key];
    let args: unknown[];
    try {
      args = JSON.parse(`[${literalArgs}]`) as unknown[];
    } catch {
      return refuse(
        "unsupported_arguments",
        "arguments must be JSON literals matching the audited signature",
      );
    }
    if (!rule.validate(args))
      return refuse("unsupported_arguments", "arguments do not match the audited signature");
    let sanitize: (value: unknown) => unknown = redactDeep;
    if (key === "sys_Window.getUrlParam") {
      const name = args[0] as string;
      if (isSensitiveKey(name))
        return refuse("sensitive_read", "URL parameter is sensitive", SENSITIVE_READ);
      if (!Object.hasOwn(publicUrlRules, name))
        return refuse("unknown_url_key", "URL parameter is not registered as public");
      sanitize = publicUrlValue(name);
    }
    // All argument rules above accept only scalars or arrays of strings. The source contains no
    // caller-selected property access, callbacks, environment selectors or executable fragments.
    const invocation = `${root}.${namespace}.${method}(${args.map(safeSerializedValue).join(",")})`;
    return accept(key, context ? `await ${invocation}` : invocation, rule.effects, sanitize);
  }

  try {
    return accept("literal", safeLiteral(JSON.parse(core)));
  } catch {
    return refuse("unsupported_expression", "expression is not a registered read form");
  }
}

/** Conservative legacy interface. Use prepareRegisteredRead for restricted adapter dispatch. */
export function classifyEval(expression: string, context?: ReadEvalContext): EvalClassification {
  const { readonly, reasons, stripped, code, effects } = classify(expression, context);
  return { readonly, reasons, stripped, code, effects };
}

/** Canonical dispatch plus its mandatory output projection, or a stable refusal without source. */
export function prepareRegisteredRead(
  expression: string,
  context: ReadEvalContext,
):
  | {
      readonly ok: true;
      readonly effects: EffectSpec;
      readonly verb: string;
      readonly source: string;
      readonly sanitize: (value: unknown) => unknown;
    }
  | {
      readonly ok: false;
      readonly code: EvalReasonCode;
      readonly effects: EffectSpec;
      readonly reasons: readonly string[];
    } {
  const result = classify(expression, context);
  if (!result.plan)
    return { ok: false, code: result.code, effects: result.effects, reasons: result.reasons };
  return Object.freeze({ ok: true, effects: result.effects, ...result.plan });
}

export function hasSideEffects(expression: string): boolean {
  return !classifyEval(expression).readonly;
}

export function firstSideEffectPattern(expression: string): string | null {
  const result = classifyEval(expression);
  for (const [index, pattern] of COMPILED.entries()) {
    if (pattern.test(result.stripped)) return SIDE_EFFECT_PATTERNS[index] ?? null;
  }
  return result.reasons[0] ?? null;
}
