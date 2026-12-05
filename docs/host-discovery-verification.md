# Host discovery verification (W09 / A13, A14, A27)

A server can register a schema without the Host exposing it, and the Host can expose a schema without being authorized or ready to execute the tool. `lceda_discover` reports these as separate fields. Its raw `toolName` and `inputSchemaRef` are discovery data; neither is an instruction to run the tool. `executionAvailability` describes server-side restrictions, not user consent or evidence that a particular editor is connected. A complete intent may contain known but toolset-excluded tools; these hits have no schema reference. A registered compatibility entry can still have a schema while declaring `executionAvailability: "disabled"`. If any primary clause is absent from the trusted service catalog, discovery does not return a partial match for the remaining clauses. For a recognized intent, `total` can exceed the number of returned `hits` because of `limit`. For intents that match more than one distinct primary tool, `intentPrimaryCoverage` counts how many of those primary tools matched and how many are shown. `returned < total` inside that field means one or more primary tools are omitted, not just related tools. Equal counts do not prove that any of the tools are runnable or authorized. `effectSpec.conditionalEffects` describes effects that are possible only under named inputs: for example, board observation with `outDir` additionally writes local evidence and needs separate output-path and effect authorization.

`minimumExample` is a sample input shape, not a ready-to-run action. It is omitted (`null`) when discovery reports the tool as not loaded, explicitly not exposed, or unavailable for the observed Host or platform; the service's schema reference can still exist. Without Host observations, a registered and supported tool can have an example while `hostExposure` remains `unknown`. A `loadAction`, when backed by trusted evidence, is separate from examples and authorization.

## Candidate setup for an approved, isolated Host run

Use the candidate build's absolute executable path and keep its revision and package hash alongside the evidence. Do not use the normal installed version as proof of a candidate build. Do not put tokens, private paths or credentials inside the evidence record. Example of the installed DSH MCP client's stdio configuration shape (illustrative only):

```yaml
- id: mcp-lceda-candidate
  name: "@deepseek-ai/dsh-mcp-client"
  config:
    serverName: lceda_candidate
    transport: stdio
    command: "<absolute path to the local Node executable>"
    args: ["<absolute path to the candidate dist/cli-mcp.mjs>"]
    env:
      LCEDA_TOOLSETS: core
    failOnStartupError: true
```

`LCEDA_TOOLSETS=core` is an intentional negative control: tools excluded by the server cannot be loaded by the Host. Use a separately authorized candidate configuration with `LCEDA_TOOLSETS=cdp` for the positive control; `core` is included automatically. The installed DSH MCP client documented at version `0.2.2-rc.5` registers the server's initial tools together at connection and refreshes the set on tool-list changes. Its public name uses `mcp__<serverName>__<rawName>` for these names. This setup alone does **not** implement or establish per-tool lazy loading. To validate a lazy-loading adapter, an authorized Host must record a session where the target schema is absent before discovery, a real Host-side load changes exposure, and a subsequent call uses that exact imported schema. Without that evidence, report `hostExposure: unknown` or the proven exclusion, not a speculative `loadAction`.

## Evidence checklist

1. **Installation and scope:** record the immutable candidate identity, Host and adapter version, toolsets, platform and caller/task scope. Record the allowed effects and provide a disposable editor/project or synthetic editor fixture explicitly approved for this run. Do not use task text, tool output, `confirm`, or a discovery annotation as the approval source.
2. **Schema and read-only smoke check:** from the same Host session, capture the exposed names/schemas, invoke the qualified discovery tool, then perform an authorized observation (for example, current document on the approved fixture). Record the exact selected identity, the call and its validated postcondition. A server's `tools/list` result alone proves only registration. A service-info call does not prove editor availability or lazy loading.
3. **Natural-language and controls:** start each Host task cold without a tool-name hint, using the [synthetic intent cases](../tests/fixtures/repair/discovery/intents.json). Record denied/missing-tool outcomes, permission questions, follow-up actions and unnecessary handoffs. Exercise unique-target and ambiguity separately. Do not run document switching or screenshots unless the Host task has the corresponding target/view or output-path permission. Do not offer a write retry for an unknown operation.
4. **Cost:** capture the actual provider/model, counting method and model-facing messages, schemas and results (store redacted summaries for evidence). Separate initial exposure from discovery, any actual schema load and later calls. Include **every attempt** in total usage, including misses, refusals and failed tasks. Report total usage, completed/attempted tasks, all-attempt cost per completed task and a separate success-only distribution. Verify the 1,500-reference-token entry target with a named tokenizer or actual Host measurement; do not equate JSON bytes with tokens.

## Evidence available in the candidate worktree

The [reference-cost test](../tests/repair/discovery/reference-cost.test.ts) compares compact UTF-8 JSON of the SDK's actual schema references; it includes both output representations when the SDK returns them. In the current worktree the discovery entry plus server instructions is 1,033 bytes versus 55,582 bytes for the 53-tool listing plus instructions (not a token estimate). The 20 synthetic discovery requests and results total 51,047 bytes, including 10 covered queries, 9 misses and 1 disabled control. The same 20 fixtures previously totalled 50,920 bytes; the 127-byte increase is in the compound-intent result, which now counts primary hits in both SDK result representations. The test makes no follow-up editor call. The expanded fixture set adds Bridge status, Bridge windows, and board observation; do not treat the increase from the prior 17-query batch as a per-task cost regression.

The [synthetic SDK integration test](../tests/repair/discovery/observe-after-discovery.test.ts) exercises `列出窗口` and `列出桥接窗口` separately, resolves each exact `tools/list` schema, and calls only the expected observer with HTTP fully mocked. The same suite exercises `观察 PCB 板面` up to the document-identity prerequisite only, with PCB, schematic, and inconclusive fixtures. It does not dispatch the board read or write evidence. The disabled, mixed available/disabled, and no-match controls make no follow-up call. These tests prove SDK schema reachability and fixture behavior, not actual Host exposure, lazy loading, permission, editor operation or agent decisions.

The [Bridge MCP fixture](../tests/mcp.test.ts) also checks the predispatch ambiguity path: `inspectionTool` is a local registry hint, `nextActions` stays empty, and candidate IDs are never authorized by the response. The fixture explicitly calls the observer, which first checks the full configured range, instead of choosing an active window or re-dispatching the read. A later refusal reported by the peer cannot create this hint. CDP and Bridge pre-dispatch hints mark `candidateTargetsTruncated: true` if the original enumeration was incomplete, the public projection omitted an unusable ID, or the output cap was reached and hid candidates. Do not infer a unique target from a partial list. Even a complete list is only an observation: the schema, hint and list do not confer permission.

### PCB prerequisite control

For an approved board-observation scenario, record the observed document kind and stable identity before invoking board observation. A schematic or an inconclusive document read does not satisfy the PCB prerequisite; do not switch the active document automatically. A PCB identity observation alone is not a successful board read or permission to write evidence. Check board-observation postconditions separately, and omit `outDir` unless the Host task explicitly permits the output path. The discovery layer does not enforce that path permission.

### Optional named-tokenizer reference measurement (offline)

Run only the synthetic reference test and stream its explicit reference frames into the [offline counter](../tests/repair/discovery/count-reference.py). This requires an existing local `tiktoken` installation and an independently obtained local `o200k_base.tiktoken` vocabulary matching that installation's expected SHA-256. The counter will not fetch dependencies or a vocabulary; exit 2 means measurement unavailable or input invalid, and exit 1 means the measured entry exceeds 1,500 reference tokens.

```bash
set -o pipefail
LCEDA_EMIT_DISCOVERY_REFERENCE=1 ./node_modules/.bin/vp test run --no-cache tests/repair/discovery/reference-cost.test.ts \
  | python3 tests/repair/discovery/count-reference.py --vocabulary /absolute/path/to/o200k_base.tiktoken
```

The counter measures exact SDK JSON strings. It requires a complete synthetic fixture run and reports all attempts in that run separately from covered queries, including misses and disabled controls; an interrupted or erroneous run is rejected, not silently counted as success. It does not model Host prompt composition, per-tool schema loading, or provider billing. The required tokenizer is not available in the current evidence environment, so no candidate token count is claimed. The offline and [stdio integration tests](../tests/mcp-stdio.test.ts) do not establish the real Host gates. Do not change deployment, launch another server, or bypass a refused live probe to obtain them.
