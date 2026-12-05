import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { GENERAL_EDITOR_EXECUTION_EFFECTS } from "./effectPolicy.ts";
import type { EffectAuthority, EffectBinding, EffectDenial, EffectGrant } from "./effectPolicy.ts";
import { run } from "./exec.ts";
import type { RunResult } from "./exec.ts";

export const HOST_PROCESS_EFFECTS = GENERAL_EDITOR_EXECUTION_EFFECTS;
export const HOST_PROCESS_CAPABILITIES = Object.freeze({
  isolation: "none",
  privilege: "high",
  network: "unrestricted",
  filesystem: "host_permissions",
  shell: false,
  inheritsEnvironment: false,
  requiresTrustedGrant: true,
} as const);

interface PinnedFile {
  readonly path: string;
  readonly sha256: string;
}

/** Trusted startup configuration, never constructed from MCP inputs or executable discovery alone. */
export interface RuntimeRegistration {
  readonly id: string;
  readonly executable: PinnedFile;
  /** For runtimes such as Python and Node. Flags preceding this path must be registered. */
  readonly entrypoint?: PinnedFile;
  readonly cwd: string;
  readonly fixedArgs?: readonly string[];
  /** Explicit environment only. Never merge request-controlled or ambient environment. */
  readonly environment?: Readonly<Record<string, string>>;
  /** Register a positive argument grammar per runtime. Validate referenced artifacts separately. */
  readonly allowArgs: (args: readonly string[]) => boolean;
  readonly timeoutMs: number;
}

export interface RuntimeRequest {
  readonly runtimeId: string;
  readonly args: readonly string[];
  readonly callerId: string;
  readonly taskId: string;
  readonly operationId: string;
}

type RuntimePolicyDenial =
  | "RUNTIME_NOT_REGISTERED"
  | "RUNTIME_ARGS_DENIED"
  | "RUNTIME_ISOLATION_UNAVAILABLE"
  | "RUNTIME_IDENTITY_UNVERIFIED"
  | EffectDenial;

const cancelledBeforeDispatch = Object.freeze({
  ok: false,
  code: "CANCELLED",
  execution: "not_started",
} as const);
type RuntimeRefusal =
  | { readonly ok: false; readonly code: RuntimePolicyDenial }
  | typeof cancelledBeforeDispatch;
export type RuntimeDenial = RuntimeRefusal["code"];

export interface RuntimePlan {
  readonly binding: EffectBinding;
  readonly effects: typeof HOST_PROCESS_EFFECTS;
  readonly capabilities: typeof HOST_PROCESS_CAPABILITIES;
}

export type RuntimePreparation = { readonly ok: true; readonly plan: RuntimePlan } | RuntimeRefusal;
export type RuntimeExecution = { readonly ok: true; readonly result: RunResult } | RuntimeRefusal;

interface RuntimeOptions {
  /** Comes from trusted task policy. Undefined also fails closed. */
  readonly network: "allow" | "deny";
  readonly signal?: AbortSignal;
}

/** Dependency hooks are for trusted bootstrap and pure boundary tests, not tool args. */
interface RuntimeDependencies {
  readonly verifyFile?: (file: Readonly<PinnedFile>) => Promise<string | undefined>;
  readonly resolveDirectory?: (cwd: string) => Promise<string | undefined>;
  readonly launch?: typeof run;
}

const sha256Pattern = /^[0-9a-f]{64}$/;
const idPattern = /^[a-z0-9][a-z0-9_.-]{0,95}$/;
const MAX_PIN_BYTES = 256 * 1024 * 1024;
const MAX_ARG_COUNT = 256;
const MAX_ARG_CHARS = 16_384;

function absolutePath(value: string): boolean {
  if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0")) return false;
  // No UNC, drive-relative/root-relative, or device namespace process launch on Windows.
  return process.platform !== "win32" || /^[a-z]:[/\\]/i.test(value);
}

function validArg(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_ARG_CHARS && !value.includes("\0");
}

function executablePath(value: string): boolean {
  return absolutePath(value) && (process.platform !== "win32" || /\.exe$/i.test(value));
}

function snapshotPin(file: PinnedFile): Readonly<PinnedFile> {
  if (!absolutePath(file.path) || !sha256Pattern.test(file.sha256)) {
    throw new TypeError("Invalid runtime file registration");
  }
  return Object.freeze({ path: file.path, sha256: file.sha256 });
}

async function verifyPinnedFile(pin: PinnedFile): Promise<string | undefined> {
  const canonicalPath = await realpath(pin.path);
  if (!absolutePath(canonicalPath)) return undefined;
  const metadata = await stat(canonicalPath, { bigint: true });
  if (!metadata.isFile() || metadata.size > MAX_PIN_BYTES) return undefined;
  const handle = await open(canonicalPath, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.ino !== metadata.ino || before.dev !== metadata.dev)
      return undefined;
    const hash = createHash("sha256");
    let read = 0;
    const buffer = Buffer.alloc(65_536);
    for (;;) {
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) break;
      read += bytesRead;
      if (read > MAX_PIN_BYTES) return undefined;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const after = await handle.stat({ bigint: true });
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      BigInt(read) !== after.size ||
      hash.digest("hex") !== pin.sha256
    )
      return undefined;
    const resolvedAgain = await realpath(pin.path);
    if (resolvedAgain !== canonicalPath) return undefined;
    const current = await stat(canonicalPath, { bigint: true });
    if (current.ino !== after.ino || current.dev !== after.dev || current.ctimeNs !== after.ctimeNs)
      return undefined;
    return canonicalPath;
  } finally {
    await handle.close();
  }
}

async function resolveDirectory(cwd: string): Promise<string | undefined> {
  const canonicalPath = await realpath(cwd);
  return absolutePath(canonicalPath) && (await stat(canonicalPath)).isDirectory()
    ? canonicalPath
    : undefined;
}

export interface RuntimePolicy {
  prepare(request: RuntimeRequest, opts: RuntimeOptions): Promise<RuntimePreparation>;
  /** Rechecks the program identity and consumes the exact grant before launch. */
  execute(
    request: RuntimeRequest,
    opts: RuntimeOptions,
    grant?: EffectGrant,
  ): Promise<RuntimeExecution>;
}

/**
 * No auto-registering discovered programs, implicit PATH lookup, shell or fallback launcher.
 * This is a trusted-program runner, not a sandbox. Registrations must name operator-controlled
 * files, working directory, and dependencies; a hash does not close the OS check/exec race.
 */
export function createRuntimePolicy(
  registrations: readonly RuntimeRegistration[],
  authority: EffectAuthority,
  deps: RuntimeDependencies = {},
): RuntimePolicy {
  const entries = new Map<string, Readonly<RuntimeRegistration>>();
  const verify = deps.verifyFile ?? verifyPinnedFile;
  const cwdFor = deps.resolveDirectory ?? resolveDirectory;
  const launch = deps.launch ?? run;
  for (const item of registrations) {
    const fixedArgs = Object.freeze([...(item.fixedArgs ?? [])]);
    const environment = Object.freeze({ ...(item.environment ?? {}) });
    if (
      !idPattern.test(item.id) ||
      entries.has(item.id) ||
      !executablePath(item.executable.path) ||
      !absolutePath(item.cwd) ||
      fixedArgs.length > MAX_ARG_COUNT ||
      !fixedArgs.every(validArg) ||
      typeof item.allowArgs !== "function" ||
      !Number.isSafeInteger(item.timeoutMs) ||
      item.timeoutMs <= 0 ||
      Object.entries(environment).some(
        ([key, value]) => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(key) || !validArg(value),
      )
    )
      throw new TypeError("Invalid runtime registration");
    entries.set(
      item.id,
      Object.freeze({
        ...item,
        executable: snapshotPin(item.executable),
        entrypoint: item.entrypoint && snapshotPin(item.entrypoint),
        fixedArgs,
        environment,
      }),
    );
  }

  type LaunchPlan = {
    plan: RuntimePlan;
    executable: string;
    args: readonly string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  };
  async function resolve(
    request: RuntimeRequest,
    opts: RuntimeOptions,
    signal: AbortSignal | undefined,
  ): Promise<LaunchPlan | RuntimeDenial> {
    if (signal?.aborted) return "CANCELLED";
    const { runtimeId, callerId, taskId, operationId } = request;
    const entry = entries.get(runtimeId);
    if (!entry) return "RUNTIME_NOT_REGISTERED";
    if (opts.network !== "allow") return "RUNTIME_ISOLATION_UNAVAILABLE";
    if (!Array.isArray(request.args) || request.args.length > MAX_ARG_COUNT)
      return "RUNTIME_ARGS_DENIED";
    const dynamicArgs = Object.freeze([...request.args]);
    try {
      if (!dynamicArgs.every(validArg) || entry.allowArgs(dynamicArgs) !== true)
        return "RUNTIME_ARGS_DENIED";
    } catch {
      return "RUNTIME_ARGS_DENIED";
    }
    if (signal?.aborted) return "CANCELLED";
    try {
      const executable = await verify(entry.executable);
      if (signal?.aborted) return "CANCELLED";
      const script = entry.entrypoint ? await verify(entry.entrypoint) : undefined;
      if (signal?.aborted) return "CANCELLED";
      const cwd = await cwdFor(entry.cwd);
      if (signal?.aborted) return "CANCELLED";
      if (
        !executable ||
        !executablePath(executable) ||
        !cwd ||
        !absolutePath(cwd) ||
        (entry.entrypoint && (!script || !absolutePath(script)))
      )
        return "RUNTIME_IDENTITY_UNVERIFIED";
      const args = Object.freeze([
        ...(entry.fixedArgs ?? []),
        ...(script ? [script] : []),
        ...dynamicArgs,
      ]);
      const env = Object.freeze({ ...entry.environment });
      const binding = Object.freeze({
        callerId,
        taskId,
        operationId,
        action: "runtime.execute",
        target: Object.freeze({ runtimeId, executable, executableSha256: entry.executable.sha256 }),
        normalizedArgs: Object.freeze({
          args,
          cwd,
          env,
          timeoutMs: entry.timeoutMs,
          entrypointSha256: entry.entrypoint?.sha256 ?? null,
        }),
      });
      return {
        plan: Object.freeze({
          binding,
          effects: HOST_PROCESS_EFFECTS,
          capabilities: HOST_PROCESS_CAPABILITIES,
        }),
        executable,
        args,
        cwd,
        env,
        timeoutMs: entry.timeoutMs,
      };
    } catch {
      return "RUNTIME_IDENTITY_UNVERIFIED";
    }
  }

  return Object.freeze({
    async prepare(request: RuntimeRequest, opts: RuntimeOptions): Promise<RuntimePreparation> {
      const signal = opts.signal;
      const resolved = await resolve(request, opts, signal);
      if (signal?.aborted || resolved === "CANCELLED") return cancelledBeforeDispatch;
      return typeof resolved === "string"
        ? { ok: false, code: resolved }
        : { ok: true, plan: resolved.plan };
    },
    async execute(
      request: RuntimeRequest,
      opts: RuntimeOptions,
      grant?: EffectGrant,
    ): Promise<RuntimeExecution> {
      const signal = opts.signal;
      const resolved = await resolve(request, opts, signal);
      if (signal?.aborted || resolved === "CANCELLED") return cancelledBeforeDispatch;
      if (typeof resolved === "string") return { ok: false, code: resolved };
      if (opts.network !== "allow") return { ok: false, code: "RUNTIME_ISOLATION_UNAVAILABLE" };
      if (signal?.aborted) return cancelledBeforeDispatch;
      const decision = authority.consume(resolved.plan.binding, resolved.plan.effects, grant);
      if (!decision.ok) return decision;
      if (signal?.aborted) return cancelledBeforeDispatch;
      // Once the launcher has been called, preserve its result or rejection unchanged.
      const result = await launch(resolved.executable, resolved.args, {
        cwd: resolved.cwd,
        env: resolved.env,
        timeoutMs: resolved.timeoutMs,
        signal,
      });
      return { ok: true, result };
    },
  });
}
