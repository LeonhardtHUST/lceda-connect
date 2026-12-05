import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

import {
  OPERATION_DETAIL_TTL_MS,
  type WriteBinding,
  type WriteJournalEntry,
} from "../../../src/bridge/protocol.ts";
import { openWriteJournal, provisionWriteJournal } from "../../../src/bridge/writeJournal.ts";

const supported = process.platform === "linux" && fs.statfsSync(tmpdir()).type === 0xef53;
const fixtureTest = test.runIf(supported);
let root: string | undefined;

beforeEach(() => {
  if (supported) root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "lceda-write-journal-"));
});

afterEach(() => {
  vi.restoreAllMocks();
  if (root !== undefined) {
    const resolved = fs.realpathSync(root);
    expect(resolved).toBe(root);
    expect(dirname(resolved)).toBe(fs.realpathSync(tmpdir()));
    expect(basename(resolved)).toMatch(/^lceda-write-journal-[a-z0-9]+$/i);
    fs.rmSync(resolved, { recursive: true });
    root = undefined;
  }
});

const first: WriteBinding = {
  operationId: "original-id",
  operationKind: "synthetic-mutation",
  normalizedArgsHash: "a".repeat(64),
  executorOrigin: "executor-a",
  target: {
    channel: "bridge",
    serverInstanceId: "instance-1",
    sessionEpoch: "epoch-1",
    transportTargetId: "window-1",
    projectUuid: "project-a",
    documentUuid: "document-a",
    documentType: 3,
    boardUuid: "board-1",
    expectedRevision: "rev-1",
  },
};
const moved: WriteBinding = {
  ...first,
  operationId: "later-id",
  executorOrigin: "executor-b",
  target: {
    ...first.target,
    channel: "cdp",
    sessionEpoch: "epoch-2",
    serverInstanceId: "instance-2",
    transportTargetId: "window-2",
    boardUuid: "board-2",
    expectedRevision: "rev-2",
  },
};
const receipt = { binding: first, execution: "completed", quiescent: true } as const;

function newJournal() {
  const dir = join(root!, "state");
  const journalId = provisionWriteJournal(dir);
  const reopen = () => openWriteJournal(dir, journalId);
  return { dir, path: join(dir, "journal-v1.json"), journalId, journal: reopen(), reopen };
}

fixtureTest("open never initializes a missing journal; provisioning is exclusive", () => {
  const dir = join(root!, "empty");
  const journalId = "a".repeat(64);
  expect(() => openWriteJournal(dir, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(fs.existsSync(dir)).toBe(false);
  fs.mkdirSync(dir, { mode: 0o700 });
  expect(() => openWriteJournal(dir, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(fs.readdirSync(dir)).toEqual([]);
  expect(() => provisionWriteJournal(dir)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(fs.readdirSync(dir)).toEqual([]);

  const state = newJournal();
  state.journal.admit(first, 2_000, 1_000);
  const bytes = fs.readFileSync(state.path);
  expect(() => provisionWriteJournal(state.dir)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(fs.readFileSync(state.path)).toEqual(bytes);
});

test.runIf(supported && Number.parseInt(process.versions.node, 10) >= 22)(
  "a fresh Node process preserves the original unresolved document lease",
  () => {
    const { dir, journal, journalId } = newJournal();
    const source = new URL("../../../src/bridge/writeJournal.ts", import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `
      const { openWriteJournal } = await import(${JSON.stringify(source)});
      const [directory, journalId, raw] = process.argv.slice(1);
      const bound = JSON.parse(raw);
      const result = openWriteJournal(directory, journalId).admit(bound, 2000, 1000);
      if (result.execution !== "running") process.exitCode = 1;
    `,
        dir,
        journalId,
        JSON.stringify(first),
      ],
      {
        encoding: "utf8",
        timeout: 6000,
        env: {},
      },
    );
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    expect(journal.status(first.operationId, first)).toMatchObject({ execution: "running" });
    const restarted = openWriteJournal(dir, journalId);
    expect(restarted.status(first.operationId, first)).toMatchObject({
      execution: "unknown",
      retrySafe: false,
    });
    expect(() => restarted.admit(moved, 4_000, 3_000)).toThrow("DOCUMENT_WRITE_LEASE_HELD");
  },
);

fixtureTest("opening or admitting uses the previously enrolled journal identity", () => {
  const { dir, path, journal, journalId } = newJournal();
  expect(journalId).toMatch(/^[a-f0-9]{64}$/u);
  journal.admit(first, 2_000, 1_000);
  const original = fs.readFileSync(path);
  const foreign = join(root!, "foreign");
  const foreignId = provisionWriteJournal(foreign);
  expect(foreignId).not.toBe(journalId);
  expect(() => openWriteJournal(dir, undefined as unknown as string)).toThrow(
    "OPERATION_STATUS_UNAVAILABLE",
  );
  expect(() => openWriteJournal(foreign, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  fs.copyFileSync(join(foreign, "journal-v1.json"), path);
  expect(() => openWriteJournal(dir, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(() => journal.admit(moved, 4_000, 3_000)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  fs.writeFileSync(path, original);
  const reopened = openWriteJournal(dir, journalId);
  expect(reopened.status(first.operationId, first)).toMatchObject({ execution: "unknown" });
  expect(() => reopened.admit(moved, 4_000, 3_000)).toThrow("DOCUMENT_WRITE_LEASE_HELD");
});

fixtureTest("refuses corruption and contention, including through an already-open handle", () => {
  const { dir, path, journal, journalId } = newJournal();
  const lock = join(dir, "journal-v1.lock");
  fs.mkdirSync(lock, { mode: 0o700 });
  expect(() => openWriteJournal(dir, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(() => journal.admit(first, 2_000, 1_000)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  expect(fs.statSync(lock).isDirectory()).toBe(true);

  const state = join(root!, "other");
  const otherId = provisionWriteJournal(state);
  const damaged = openWriteJournal(state, otherId);
  const otherPath = join(state, "journal-v1.json");
  const valid = fs.readFileSync(otherPath, "utf8");
  for (const invalid of [
    "{",
    valid.replace('"version":2', '"version":1'),
    valid.replace('"entries":[]', '"entries":[null]'),
    " ".repeat(1024 * 1024 + 1),
  ]) {
    fs.writeFileSync(otherPath, invalid);
    expect(() => openWriteJournal(state, otherId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
    expect(() => damaged.admit(first, 2_000, 1_000)).toThrow("OPERATION_STATUS_UNAVAILABLE");
    expect(fs.readFileSync(otherPath, "utf8")).toBe(invalid);
  }
  expect(fs.statSync(path).isFile()).toBe(true);
});

fixtureTest(
  "rejects duplicate persisted IDs and overlapping leases even with valid checksums",
  () => {
    const { dir, path, journal, journalId } = newJournal();
    journal.admit(first, 2_000, 1_000);
    const [entry] = (JSON.parse(fs.readFileSync(path, "utf8")) as { entries: WriteJournalEntry[] })
      .entries;
    const colliding = {
      binding: moved,
      record: { ...entry.record, operationId: moved.operationId, target: moved.target },
    };
    for (const entries of [
      [entry, entry],
      [entry, colliding],
    ]) {
      const body = { version: 2, journalId, entries };
      const sha256 = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      fs.writeFileSync(path, JSON.stringify({ ...body, sha256 }));
      expect(() => openWriteJournal(dir, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
    }
  },
);

fixtureTest(
  "reopen preserves the original uncertain lease across deadlines, channel and epoch",
  () => {
    const { dir, path, journal, journalId } = newJournal();
    expect(journal.admit(first, 2_000, 1_000)).toMatchObject({
      execution: "running",
      retrySafe: false,
    });
    expect(fs.readFileSync(path, "utf8")).toContain('"execution":"running"');
    const reopened = openWriteJournal(dir, journalId);
    expect(reopened.status(first.operationId, first)).toMatchObject({
      execution: "unknown",
      target: first.target,
      retrySafe: false,
      recovery: ["status", "readback", "wait"],
    });
    expect(fs.readFileSync(path, "utf8")).toContain('"execution":"unknown"');
    const later = 2 * OPERATION_DETAIL_TTL_MS;
    expect(reopened.compact(later)).toBe(0);
    expect(() => reopened.admit(moved, later + 1, later)).toThrow("DOCUMENT_WRITE_LEASE_HELD");
    expect(() => reopened.admit(first, later + 1, later)).toThrow("OPERATION_ALREADY_RECORDED");
    const rebound = { ...moved, operationId: first.operationId };
    expect(() => reopened.admit(rebound, later + 1, later)).toThrow("OPERATION_BINDING_CONFLICT");
    expect(() => reopened.status(first.operationId, rebound)).toThrow("OPERATION_BINDING_CONFLICT");
    expect(() => reopened.status("never-seen")).toThrow("OPERATION_NOT_FOUND");
  },
);

fixtureTest(
  "only correlated, authenticated, quiescent late status releases the lease durably",
  () => {
    const { dir, journal, journalId } = newJournal();
    journal.admit(first, 2_000, 1_000);
    expect(journal.markUncertain(first.operationId)).toMatchObject({ execution: "unknown" });
    const late = 4_000;
    const reopened = openWriteJournal(dir, journalId);
    expect(reopened.settleAuthenticated(receipt, moved.executorOrigin, late)).toEqual({
      outcome: "ignored",
      reason: "UNMATCHED_RECEIPT",
    });
    expect(
      reopened.settleAuthenticated(
        { ...receipt, binding: { ...first, target: moved.target } },
        first.executorOrigin,
        late,
      ),
    ).toEqual({
      outcome: "ignored",
      reason: "UNMATCHED_RECEIPT",
    });
    expect(
      reopened.settleAuthenticated(
        { ...receipt, execution: "cancelled", quiescent: false },
        first.executorOrigin,
        late,
      ),
    ).toEqual({
      outcome: "ignored",
      reason: "NOT_QUIESCENT",
    });
    expect(() => reopened.admit(moved, late + 100, late)).toThrow("DOCUMENT_WRITE_LEASE_HELD");
    expect(reopened.settleAuthenticated(receipt, first.executorOrigin, late)).toMatchObject({
      outcome: "settled",
      record: {
        execution: "completed",
        settledAt: late,
        receiptTrust: "authenticated_executor",
        target: first.target,
      },
    });
    const next = openWriteJournal(dir, journalId);
    expect(next.status(first.operationId, first)).toMatchObject({
      execution: "completed",
      settledAt: late,
    });
    expect(next.settleAuthenticated(receipt, first.executorOrigin, late)).toEqual({
      outcome: "ignored",
      reason: "DUPLICATE_RECEIPT",
    });
    expect(
      next.settleAuthenticated({ ...receipt, execution: "failed" }, first.executorOrigin, late),
    ).toEqual({ outcome: "ignored", reason: "CONTRADICTORY_RECEIPT" });
    expect(next.admit(moved, late + 100, late)).toMatchObject({ execution: "running" });

    const expiry = late + OPERATION_DETAIL_TTL_MS;
    expect(next.compact(expiry - 1)).toBe(0);
    expect(next.compact(expiry)).toBe(1);
    const compacted = openWriteJournal(dir, journalId);
    expect(() => compacted.status(first.operationId, first)).toThrow("OPERATION_EXPIRED");
    expect(() => compacted.admit(first, expiry + 1, expiry)).toThrow("OPERATION_EXPIRED");
    expect(() =>
      compacted.admit({ ...first, normalizedArgsHash: "b".repeat(64) }, expiry + 1, expiry),
    ).toThrow("OPERATION_BINDING_CONFLICT");
    expect(compacted.settleAuthenticated(receipt, first.executorOrigin, expiry)).toEqual({
      outcome: "ignored",
      reason: "OPERATION_EXPIRED",
    });
    expect(compacted.status(moved.operationId)).toMatchObject({ execution: "unknown" });
  },
);

fixtureTest.each([
  ["admission", '"execution":"running"'],
  ["settlement", '"execution":"completed"'],
  ["tombstone", '"record":null'],
] as const)(
  "uncertain %s publication is not reported and leaves the journal locked",
  (step, marker) => {
    const { dir, path, journal, journalId } = newJournal();
    const admit = () => journal.admit(first, 2_000, 1_000);
    const settle = () => journal.settleAuthenticated(receipt, first.executorOrigin, 4_000);
    const compact = () => journal.compact(4_000 + OPERATION_DETAIL_TTL_MS);
    if (step !== "admission") admit();
    if (step === "tombstone") settle();
    const fsync = fs.fsyncSync;
    const fault = vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      // Fail the directory sync after rename, not the lock or temp-file sync.
      if (fs.fstatSync(fd).isDirectory() && fs.readFileSync(path, "utf8").includes(marker)) {
        throw new Error("synthetic post-rename fsync fault");
      }
      fsync(fd);
    });
    const action = { admission: admit, settlement: settle, tombstone: compact }[step];
    expect(action).toThrow("OPERATION_STATUS_UNAVAILABLE");
    expect(fs.readFileSync(path, "utf8")).toContain(marker);
    fault.mockRestore();
    expect(() => journal.status(first.operationId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
    expect(() => openWriteJournal(dir, journalId)).toThrow("OPERATION_STATUS_UNAVAILABLE");
    expect(() => journal.admit(moved, 5_000, 4_000)).toThrow("OPERATION_STATUS_UNAVAILABLE");
  },
);
