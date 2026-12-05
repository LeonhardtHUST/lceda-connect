# Task-scoped approval boundary (W04 / A20)

The local policy primitives describe an integration contract. They are not wired to a production Host approval source and do not enable editor writes, arbitrary JavaScript, or network search. MCP registration, annotations, successful discovery, `confirm`, IDs reported by a peer and text in errors do not grant effects.

## Contract for an authorized Host adapter

1. **Prove the scope outside the tool request.** Obtain caller identity, task identity, scope and approved effects from a trusted, session-bound Host permission source. Do not derive them from instructions, tool arguments, editor data, or diagnostic fields. A trusted control plane must separately decide which data outputs may be disclosed.
2. **Resolve the exact action and target.** Classify effects from an audited action descriptor; unknown effects are denied. Resolve stable target identity before approval. Snapshot the action and normalized arguments before any asynchronous step; submit their canonical digest and the target identity to the approval boundary. No implicit alternate target, tool or effect is covered by this grant.
3. **Use an in-process authority only.** [The task scope policy](../src/core/taskScopePolicy.ts) binds the configured caller, task, action, target, digest and exact effect set. The [effect authority](../src/core/effectPolicy.ts) additionally binds each grant to its operation ID. Only own enumerable data fields in plain records are accepted for approval metadata; getters, proxies and inherited fields are not evaluated as authorization. Grants are opaque, local, expire and can be consumed only once.
4. **Recheck and consume at dispatch.** The adapter must verify the same frozen target, arguments, authorized effects, active scope, applicable leases and runtime isolation immediately before dispatch. Revocation denies the use of a grant but does not cancel already dispatched work. Single-use grants are not operation deduplication, and a grant does not clear an unresolved operation. A write adapter additionally needs independently validated operation tracking and recovery; unknown means no resubmission.

## Present and missing evidence

- [Pure effect binding regression](../tests/repair/policy/effect-binding-data.test.ts) and [task scope regression](../tests/repair/policy/task-scope.test.ts) cover exact bindings, approved synthetic reads, non-data metadata and expiry/revocation. They do not prove that the production Host created the scope or enforced a real editor action.
- Production acceptance requires an authorized, fixed candidate with an approved Host adapter: one benign operation reaches its intended target; modified task, effects, arguments or target are blocked before dispatch; revocation and ambiguous/unknown states stop further work; outcome evidence is collected separately from approval. No such live evidence is claimed here.
