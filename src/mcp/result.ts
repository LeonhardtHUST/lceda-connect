import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { REDACTED, redact, redactDeep } from "../cdp/redact.ts";
import { ToolError, readToolErrorReferences } from "./types.ts";

/** 单个工具结果文本的上限。超出时完整落盘并返回资源 URI。 */
export const MAX_RESULT_BYTES = 64 * 1024;
export const RESULT_PREVIEW_BYTES = 8 * 1024;
export const RESULT_RETENTION_COUNT = 50;

export type ResultContent =
  | { type: "text"; text: string }
  | { type: "resource_link"; uri: string; name: string; mimeType?: string; text?: undefined };

export interface CallToolResultShape {
  [key: string]: unknown;
  content: ResultContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface ResultOptions {
  env?: NodeJS.ProcessEnv;
  outputSchema?: boolean;
}

function serialize(data: unknown): string {
  if (typeof data === "string") return data;
  if (data === undefined) return "null";
  const encoded = JSON.stringify(data, null, 2);
  return encoded === undefined ? "null" : encoded;
}

/** 按 UTF-8 字节截断，并保证不切坏多字节字符。 */
export function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  // 回退到字符边界：UTF-8 续字节形如 10xxxxxx
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

function isStructuredValue(data: unknown): data is Record<string, unknown> | unknown[] {
  if (Array.isArray(data)) return true;
  if (data === null || typeof data !== "object") return false;
  const prototype = Object.getPrototypeOf(data);
  return prototype === Object.prototype || prototype === null;
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.USERPROFILE || env.HOME || os.homedir();
}

export function resultRoot(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.LCEDA_CONNECT_HOME || path.join(homeDir(env), ".lceda-connect"), "results");
}

const RESULT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;

export function isValidResultId(id: string): boolean {
  return RESULT_ID_RE.test(id) && !id.includes("..\\") && !id.includes("../");
}

function retainRecentResults(dir: string): void {
  const entries = readdirSync(dir)
    .filter((name) => RESULT_ID_RE.test(name))
    .map((name) => {
      const full = path.join(dir, name);
      return { name, mtime: statSync(full).mtimeMs };
    })
    .sort((left, right) => right.mtime - left.mtime);
  for (const entry of entries.slice(RESULT_RETENTION_COUNT)) {
    try {
      unlinkSync(path.join(dir, entry.name));
    } catch {
      // A concurrent cleanup/read should not make a tool result fail.
    }
  }
}

export function saveResult(
  data: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  id: string;
  path: string;
  uri: string;
} {
  const dir = resultRoot(env);
  // 归档保留完整原文；POSIX 限制为当前用户，Windows 权限由用户目录 ACL 决定。
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  const id = `${timestamp}-${randomBytes(6).toString("hex")}.json`;
  const filePath = path.join(dir, id);
  writeFileSync(filePath, data, { encoding: "utf8", mode: 0o600, flag: "wx" });
  retainRecentResults(dir);
  return { id, path: filePath, uri: `lceda://results/${id}` };
}

export function listSavedResults(env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = resultRoot(env);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => RESULT_ID_RE.test(name))
    .sort()
    .map((id) => `lceda://results/${id}`);
}

export function readSavedResult(id: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!isValidResultId(id)) throw new ToolError("NOT_FOUND", "结果资源标识无效。");
  const dir = resultRoot(env);
  const filePath = path.join(dir, id);
  const relative = path.relative(dir, filePath);
  if (!existsSync(filePath) || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new ToolError("NOT_FOUND", `没有找到结果资源 ${id}`);
  }
  if (!lstatSync(filePath).isFile() || lstatSync(filePath).isSymbolicLink()) {
    throw new ToolError("NOT_FOUND", "结果资源必须是普通文件，不能是符号链接。");
  }
  return readFileSync(filePath, "utf8");
}

function oversizedResult(
  full: string,
  maxBytes: number,
  env: NodeJS.ProcessEnv,
  outputSchema: boolean,
): CallToolResultShape {
  const originalBytes = Buffer.byteLength(full, "utf8");
  const stored = saveResult(full, env);
  const preview = truncateUtf8(full, RESULT_PREVIEW_BYTES).text;
  const payload = outputSchema
    ? {
        error: "RESULT_TOO_LARGE",
        message: "声明了 outputSchema 的工具结果超过 64 KiB，完整结果已落盘。",
        details: { originalBytes, resultUri: stored.uri, path: stored.path },
      }
    : {
        truncated: true,
        originalBytes,
        resultUri: stored.uri,
        path: stored.path,
        preview,
        hint: `完整结果已落盘；请读取 ${stored.uri}，或缩小查询范围。`,
      };
  const text = JSON.stringify(payload, null, 2);
  return {
    content: [
      { type: "text", text },
      { type: "resource_link", uri: stored.uri, name: stored.id, mimeType: "application/json" },
    ],
    isError: outputSchema || undefined,
    _meta: {
      truncated: true,
      originalBytes,
      maxBytes,
      resultUri: stored.uri,
      path: stored.path,
    },
  };
}

export function okResult(
  data: unknown,
  maxBytes = MAX_RESULT_BYTES,
  options: ResultOptions = {},
): CallToolResultShape {
  const full = serialize(data);
  const byteLength = Buffer.byteLength(full, "utf8");
  if (byteLength > maxBytes) {
    return oversizedResult(
      full,
      maxBytes,
      options.env ?? process.env,
      options.outputSchema ?? false,
    );
  }

  const result: CallToolResultShape = {
    content: [{ type: "text", text: full }],
  };
  if (isStructuredValue(data)) {
    result.structuredContent = Array.isArray(data) ? { items: data } : data;
  }
  return result;
}

export function errorResult(error: unknown, options: ResultOptions = {}): CallToolResultShape {
  const wrap = (diagnostic: Record<string, unknown>) => {
    const result = okResult(diagnostic, MAX_RESULT_BYTES, options);
    // structuredContent on a schema-bearing tool is the advertised success shape.
    // Diagnostics may remain structured only on legacy tools without a declared shape.
    if (options.outputSchema) delete result.structuredContent;
    return { ...result, isError: true };
  };
  if (error instanceof ToolError) {
    // Project the diagnostic before previewing or saving it, even when a domain adapter
    // supplied a ToolError directly. A code is a bounded discriminator, not display text.
    const code = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/u.test(error.code) ? error.code : "TOOL_ERROR";
    const payload: Record<string, unknown> = { error: code, message: redact(error.message) };
    if (error.details !== undefined) {
      try {
        const refs = readToolErrorReferences(error);
        const stable =
          refs && new Map(refs.map(({ path, value }) => [JSON.stringify(path), value]));
        payload.details = redactDeep(error.details, stable);
      } catch {
        // Non-data details must not bypass the sanitized error boundary.
        payload.details = REDACTED;
      }
    }
    return wrap(payload);
  }
  const message = error instanceof Error ? error.message : String(error);
  // 子进程 / fetch 被 MCP 请求的 signal 取消时抛 AbortError，统一报 CANCELLED，不当成内部错误。
  if (
    error instanceof Error &&
    (error.name === "AbortError" || (error as { code?: unknown }).code === "CANCELLED")
  ) {
    return wrap({ error: "CANCELLED", message: "请求已取消" });
  }
  return wrap({ error: "INTERNAL", message: redact(message) });
}
