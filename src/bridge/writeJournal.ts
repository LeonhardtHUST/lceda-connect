import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute } from "node:path";

import {
  admitWrite,
  compactWriteJournal,
  documentLeaseKey,
  getWriteStatus,
  isBridgeReference,
  markWriteUncertain,
  OperationStateError,
  OPERATION_ID_RE,
  sameBinding,
  settleWrite,
  type OperationRecord,
  type TargetRef,
  type WriteBinding,
  type WriteJournalEntry,
} from "./protocol.ts";

// Keep the storage paths (including the interlock) stable across payload versions.
const JOURNAL = "journal-v1.json";
const LOCK = "journal-v1.lock";
const PENDING = "journal-v1.pending";
const VERSION = 2;
const JOURNAL_ID_BYTES = 32;
const MAX_BYTES = 1024 * 1024;
const MAX_ENTRIES = 4096;
// Every accepted unresolved entry must have room for its future terminal metadata.
const TERMINAL_RESERVE = 96;
const RECOVERY = ["status", "readback", "wait"];
const TERMINAL = ["completed", "failed", "cancelled"];
const EXT_FAMILY_MAGIC = 0xef53;

export type WriteJournalReceipt = Parameters<typeof settleWrite>[1];
export type WriteJournalSettlement =
  | { outcome: "settled"; record: OperationRecord }
  | {
      outcome: "ignored";
      reason:
        | "UNMATCHED_RECEIPT"
        | "CONTRADICTORY_RECEIPT"
        | "DUPLICATE_RECEIPT"
        | "OPERATION_EXPIRED"
        | "NOT_QUIESCENT";
    };

/** Trusted, synchronous storage only: no transport, dispatch, caller authorization or receipt authentication. */
export interface DurableWriteJournal {
  /** Return only after the admission/lease is durable. Host still checks the live dispatch budget and identity. */
  admit(binding: WriteBinding, deadlineAt: number, now: number): OperationRecord;
  status(operationId: string, expectedBinding?: WriteBinding): OperationRecord;
  markUncertain(operationId: string): OperationRecord;
  /** authenticatedOrigin is derived by the trusted host from the original executor, never from the receipt. */
  settleAuthenticated(
    receipt: WriteJournalReceipt,
    authenticatedOrigin: string,
    now: number,
  ): WriteJournalSettlement;
  /** Trusted clock in milliseconds, consistently shared with settleAuthenticated; no forward jumps. */
  compact(now: number): number;
}

const unavailable = () => new OperationStateError("OPERATION_STATUS_UNAVAILABLE");
const invalidBinding = () => new OperationStateError("OPERATION_BINDING_INVALID");

function shape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype &&
    required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}

function id(value: unknown): value is string {
  return isBridgeReference(value, 128) && OPERATION_ID_RE.test(value);
}

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function target(value: unknown): value is TargetRef {
  const names = [
    "serverInstanceId",
    "sessionEpoch",
    "transportTargetId",
    "projectUuid",
    "documentUuid",
  ];
  return (
    shape(value, ["channel", "documentType", ...names], ["boardUuid", "expectedRevision"]) &&
    (value.channel === "bridge" || value.channel === "cdp") &&
    names.every((key) => isBridgeReference(value[key], 256)) &&
    time(value.documentType) &&
    value.documentType > 0 &&
    ((value.boardUuid === undefined && value.documentType !== 3) ||
      isBridgeReference(value.boardUuid, 256)) &&
    (value.expectedRevision === undefined || isBridgeReference(value.expectedRevision, 256))
  );
}

function binding(value: unknown): value is WriteBinding {
  return (
    shape(value, [
      "operationId",
      "operationKind",
      "normalizedArgsHash",
      "target",
      "executorOrigin",
    ]) &&
    id(value.operationId) &&
    isBridgeReference(value.operationKind, 256) &&
    isBridgeReference(value.executorOrigin, 256) &&
    typeof value.normalizedArgsHash === "string" &&
    value.normalizedArgsHash.length === 64 &&
    /^[a-f0-9]{64}$/u.test(value.normalizedArgsHash) &&
    target(value.target)
  );
}

function validRecovery(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === RECOVERY.length &&
    RECOVERY.every((step, index) => value[index] === step)
  );
}

function record(value: unknown, bound: WriteBinding): value is OperationRecord {
  return (
    shape(
      value,
      [
        "operationId",
        "operationKind",
        "normalizedArgsHash",
        "target",
        "deadlineAt",
        "execution",
        "retrySafe",
      ],
      ["recovery", "receiptTrust", "settledAt"],
    ) &&
    value.operationId === bound.operationId &&
    value.operationKind === bound.operationKind &&
    value.normalizedArgsHash === bound.normalizedArgsHash &&
    target(value.target) &&
    sameBinding(bound, { ...bound, target: value.target }) &&
    time(value.deadlineAt) &&
    value.deadlineAt > 0 &&
    value.retrySafe === false &&
    (unresolved(value.execution)
      ? value.settledAt === undefined &&
        value.receiptTrust === undefined &&
        validRecovery(value.recovery)
      : typeof value.execution === "string" &&
        TERMINAL.includes(value.execution) &&
        time(value.settledAt) &&
        value.receiptTrust === "authenticated_executor" &&
        value.recovery === undefined)
  );
}

function unresolved(execution: unknown): boolean {
  return execution === "running" || execution === "unknown";
}

function validEntries(value: unknown): value is WriteJournalEntry[] {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return false;
  const ids = new Set<string>();
  const leases = new Set<string>();
  for (const entry of value as unknown[]) {
    if (!shape(entry, ["binding", "record"]) || !binding(entry.binding)) return false;
    if (ids.has(entry.binding.operationId)) return false;
    ids.add(entry.binding.operationId);
    if (entry.record === null) continue;
    if (!record(entry.record, entry.binding)) return false;
    if (unresolved(entry.record.execution)) {
      const key = documentLeaseKey(entry.binding.target);
      if (leases.has(key)) return false;
      leases.add(key);
    }
  }
  return true;
}

function fits(bytes: number, entries: WriteJournalEntry[]): boolean {
  return (
    bytes + TERMINAL_RESERVE * entries.filter((e) => unresolved(e.record?.execution)).length <=
    MAX_BYTES
  );
}

function encode(journalId: string, entries: WriteJournalEntry[]): string {
  if (!validEntries(entries)) throw unavailable();
  const body = { version: VERSION, journalId, entries };
  const sha256 = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  const text = JSON.stringify({ ...body, sha256 });
  if (!fits(Buffer.byteLength(text), entries)) throw unavailable();
  return text;
}

function load(path: string, expectedJournalId: string): WriteJournalEntry[] {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.geteuid?.() ||
      (stat.mode & 0o7777) !== 0o600 ||
      stat.size <= 0 ||
      stat.size > MAX_BYTES
    )
      throw unavailable();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== stat.size) throw unavailable();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, offset),
    );
    const data: unknown = JSON.parse(text);
    if (
      !shape(data, ["version", "journalId", "entries", "sha256"]) ||
      data.version !== VERSION ||
      data.journalId !== expectedJournalId ||
      !validEntries(data.entries) ||
      text !== encode(expectedJournalId, data.entries)
    )
      throw unavailable();
    return data.entries;
  } finally {
    fs.closeSync(fd);
  }
}

type DirectoryId = { dev: bigint; ino: bigint };
type Commit = (entries: WriteJournalEntry[], create?: boolean) => void;

function privateDirectory(dir: string): number {
  if (
    process.platform !== "linux" ||
    !isAbsolute(dir) ||
    fs.realpathSync(dir) !== dir ||
    fs.statfsSync(dir).type !== EXT_FAMILY_MAGIC
  )
    throw unavailable();
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const fd = fs.openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o700) {
      throw unavailable();
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function storage<T>(action: () => T): T {
  try {
    return action();
  } catch (error) {
    if (error instanceof OperationStateError) throw error;
    throw unavailable();
  }
}

function transaction<T>(
  dir: string,
  journalId: string,
  expected: DirectoryId | undefined,
  action: (path: string, commit: Commit, actual: DirectoryId) => T,
): T {
  return storage(() => {
    const dirFd = privateDirectory(dir);
    try {
      const { dev, ino } = fs.fstatSync(dirFd, { bigint: true });
      if (expected && (dev !== expected.dev || ino !== expected.ino)) throw unavailable();
      const path = `${dir}/${JOURNAL}`;
      const lock = `${dir}/${LOCK}`;
      const pending = `${dir}/${PENDING}`;
      // Exclusive creation: on contention never release a lock we didn't acquire.
      fs.mkdirSync(lock, { mode: 0o700 });
      let keepLock = false;
      try {
        return action(
          path,
          (entries, create = false) => {
            const text = encode(journalId, entries);
            keepLock = true;
            // Make the interlock durable *before* writing/staging a new snapshot.
            fs.fsyncSync(dirFd);
            const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
            const tempFd = fs.openSync(pending, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
            try {
              // Set exact private permissions even with a more restrictive process umask.
              fs.fchmodSync(tempFd, 0o600);
              fs.writeFileSync(tempFd, text);
              fs.fsyncSync(tempFd);
            } finally {
              fs.closeSync(tempFd);
            }
            if (create) {
              fs.linkSync(pending, path); // create-exclusive, including at the publish point
              fs.unlinkSync(pending);
            } else {
              fs.renameSync(pending, path);
            }
            fs.fsyncSync(dirFd);
            keepLock = false;
          },
          { dev, ino },
        );
      } finally {
        // An interrupted or failed commit may have published an unconfirmed snapshot.
        // Leave the durable lock in place across handles/restarts. Never guess or auto-clear.
        if (!keepLock) {
          fs.rmdirSync(lock);
          // A crash can bring this lock back if unlink wasn't persisted: safe loss of availability.
          fs.fsyncSync(dirFd);
        }
      }
    } finally {
      fs.closeSync(dirFd);
    }
  });
}

/**
 * One-time trusted provisioning, not recovery. Requires a NEW directory name under a canonical
 * 0700 parent. Never reuse the journal's identity/path after loss or point a host at a new empty
 * journal to bypass unresolved leases. Partial provisioning is not repaired here.
 */
export function provisionWriteJournal(directory: string): string {
  return storage(() => {
    const journalId = randomBytes(JOURNAL_ID_BYTES).toString("hex");
    const parent = dirname(directory);
    const fd = privateDirectory(parent);
    try {
      // Require a canonical spelling before creating anything (and treat EEXIST as unavailable).
      if (
        !isAbsolute(directory) ||
        `${parent}/${directory.split("/").at(-1)}` !== directory ||
        directory.endsWith("/") ||
        /(?:^|\/)\.{1,2}$/u.test(directory)
      )
        throw unavailable();
      fs.mkdirSync(directory, { mode: 0o700 });
      fs.chmodSync(directory, 0o700);
      fs.fsyncSync(fd);
      transaction(directory, journalId, undefined, (_path, commit) => commit([], true));
      return journalId;
    } finally {
      fs.closeSync(fd);
    }
  });
}

/**
 * Reopen an existing journal; turn any possibly dispatched reservation into durable unknown.
 * Use one fixed directory for every channel. All participants must cooperate. This adapter is
 * limited to Linux on a host-verified local ext4 mount with functioning file/directory fsync and
 * crash-safe storage; the filesystem magic check is only a coarse guard, not mount attestation.
 * Directory/path ancestors must be trusted and stable; no external edits, deletion, rename,
 * snapshot rollback, cross-user access or lock cleanup while a participant may be active.
 */
export function openWriteJournal(
  directory: string,
  expectedJournalId: string,
): DurableWriteJournal {
  // The trusted caller keeps this value outside the journal and never learns it from a
  // state file during recovery. Identity detects substitution, not same-ID snapshot rollback.
  if (
    typeof expectedJournalId !== "string" ||
    !/^[a-f0-9]{64}$/u.test(expectedJournalId) ||
    expectedJournalId.length !== 64
  ) {
    throw unavailable();
  }
  const actual = transaction(directory, expectedJournalId, undefined, (path, commit, actual) => {
    const entries = load(path, expectedJournalId);
    if (entries.some((entry) => entry.record?.execution === "running")) {
      commit(markWriteUncertain(entries));
    }
    return actual;
  });
  const withEntries = <T>(action: (entries: WriteJournalEntry[], commit: Commit) => T): T =>
    transaction(directory, expectedJournalId, actual, (path, commit) =>
      action(load(path, expectedJournalId), commit),
    );
  return {
    admit(bound, deadlineAt, now) {
      return withEntries((entries, commit) => {
        if (!binding(bound)) throw invalidBinding();
        if (!time(deadlineAt) || !time(now)) throw new OperationStateError("DEADLINE_EXCEEDED");
        const next = admitWrite(entries, bound, deadlineAt, now);
        commit(next);
        return getWriteStatus(next, bound.operationId);
      });
    },
    status(operationId, expectedBinding) {
      return withEntries((entries) => {
        if (!id(operationId)) throw invalidBinding();
        if (expectedBinding !== undefined && !binding(expectedBinding)) throw invalidBinding();
        const prior = entries.find((e) => e.binding.operationId === operationId);
        if (prior && expectedBinding && !sameBinding(prior.binding, expectedBinding)) {
          throw new OperationStateError("OPERATION_BINDING_CONFLICT");
        }
        return getWriteStatus(entries, operationId);
      });
    },
    markUncertain(operationId) {
      return withEntries((entries, commit) => {
        if (!id(operationId)) throw invalidBinding();
        const prior = getWriteStatus(entries, operationId);
        if (prior.execution !== "running") return prior;
        const next = markWriteUncertain(entries, operationId);
        commit(next);
        return getWriteStatus(next, operationId);
      });
    },
    settleAuthenticated(receipt, origin, now) {
      return withEntries((entries, commit) => {
        if (!binding(receipt.binding)) throw invalidBinding();
        if (!time(now) || !TERMINAL.includes(receipt.execution)) {
          throw new OperationStateError("OPERATION_RECEIPT_INVALID");
        }
        let diagnostic: "UNMATCHED_RECEIPT" | "CONTRADICTORY_RECEIPT" | undefined;
        const next = settleWrite(entries, receipt, origin, now, (reason) => {
          diagnostic = reason;
        });
        if (diagnostic) return { outcome: "ignored", reason: diagnostic };
        const index = entries.findIndex(
          (e) => e.binding.operationId === receipt.binding.operationId,
        );
        if (next[index] !== entries[index]) {
          commit(next);
          return { outcome: "settled", record: getWriteStatus(next, receipt.binding.operationId) };
        }
        const prior = entries[index]?.record;
        if (!prior) return { outcome: "ignored", reason: "OPERATION_EXPIRED" };
        return {
          outcome: "ignored",
          reason: unresolved(prior.execution) ? "NOT_QUIESCENT" : "DUPLICATE_RECEIPT",
        };
      });
    },
    compact(now) {
      return withEntries((entries, commit) => {
        if (!time(now)) throw new OperationStateError("OPERATION_TIME_INVALID");
        const next = compactWriteJournal(entries, now);
        const compacted = next.filter((entry, i) => entry !== entries[i]).length;
        if (compacted > 0) commit(next);
        return compacted;
      });
    },
  };
}
