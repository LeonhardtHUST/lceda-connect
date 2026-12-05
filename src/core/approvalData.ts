import { types } from "node:util";

/** In-process approval metadata is data, not JavaScript property lookup. */
export function ownDataRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (value === null || typeof value !== "object" || types.isProxy(value) || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const keys = Reflect.ownKeys(value);
  if (keys.length > 100_000) return undefined;
  const record: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
    record[key] = descriptor.value;
  }
  return Object.freeze(record);
}

export function isApprovalIdentity(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function ownIdentityTarget(value: unknown): Readonly<Record<string, string>> | undefined {
  const record = ownDataRecord(value);
  if (!record) return undefined;
  const identities = Object.values(record);
  if (!identities.length || !identities.every(isApprovalIdentity)) return undefined;
  return record as Readonly<Record<string, string>>;
}
