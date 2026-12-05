import { isApprovalIdentity, ownDataRecord, ownIdentityTarget } from "./approvalData.ts";
import {
  createEffectAuthority,
  EFFECT_KEYS,
  normalizedArgsDigest,
  snapshotClassifiedEffects,
} from "./effectPolicy.ts";
import type {
  ApprovalSubject,
  EffectAuthority,
  EffectDecision,
  EffectKey,
} from "./effectPolicy.ts";

type ClassifiedEffects = Readonly<Record<EffectKey, boolean>>;

/** Trusted Host configuration for one exact action; never construct this from tool inputs. */
export interface TaskScopeSpec extends Pick<
  ApprovalSubject,
  "callerId" | "taskId" | "action" | "target" | "normalizedArgsHash"
> {
  readonly effects: ClassifiedEffects;
}

export interface TaskScopePolicy {
  readonly authority: EffectAuthority;
  /** Irreversible for this instance. Does not cancel work already dispatched. */
  revoke(): void;
}

function noGrant(): EffectDecision {
  return { ok: false, code: "EFFECT_GRANT_REQUIRED" };
}

/**
 * Create a fresh, unshared authority after the Host authorizes a task. The Host must supply
 * trusted binding identities and classified effects, and consume immediately before dispatch.
 * The scope fixes the action, not an operation ID: individual grants still bind that ID and
 * are single-use. Deduplicating dispatch is the operation journal's responsibility.
 */
export function createTaskScopePolicy(spec: TaskScopeSpec): TaskScopePolicy {
  const record = ownDataRecord(spec);
  if (!record || Object.keys(record).length !== 6) throw new TypeError("Invalid task scope");
  const { callerId, taskId, action, normalizedArgsHash } = record;
  const authorizedEffects = snapshotClassifiedEffects(record.effects);
  if (
    !isApprovalIdentity(callerId) ||
    !isApprovalIdentity(taskId) ||
    !isApprovalIdentity(action) ||
    typeof normalizedArgsHash !== "string" ||
    normalizedArgsHash.length !== 64 ||
    !/^[a-f0-9]{64}$/u.test(normalizedArgsHash) ||
    !authorizedEffects
  ) {
    throw new TypeError("Invalid task scope");
  }
  const target = ownIdentityTarget(record.target);
  if (!target) throw new TypeError("Invalid task scope target");
  const targetHash = normalizedArgsDigest(target);
  const requiredEffects = EFFECT_KEYS.filter((key) => authorizedEffects[key]);
  let revoked = false;
  const inner = createEffectAuthority(
    (subject) =>
      !revoked &&
      subject.callerId === callerId &&
      subject.taskId === taskId &&
      subject.action === action &&
      subject.normalizedArgsHash === normalizedArgsHash &&
      normalizedArgsDigest(subject.target) === targetHash &&
      subject.requiredEffects.length === requiredEffects.length &&
      subject.requiredEffects.every((key, index) => key === requiredEffects[index]),
  );
  const authority: EffectAuthority = {
    async issue(binding, effects) {
      if (revoked) return undefined;
      // The inner authority snapshots/validates both records. Never return a grant after revocation.
      const grant = await inner.issue(binding, effects);
      return revoked ? undefined : grant;
    },
    consume(binding, effects, grant) {
      if (revoked) return noGrant();
      const decision = inner.consume(binding, effects, grant);
      return revoked ? noGrant() : decision;
    },
  };
  return Object.freeze({
    authority: Object.freeze(authority),
    revoke() {
      revoked = true;
    },
  });
}
