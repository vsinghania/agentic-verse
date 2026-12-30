# M4 sessions

A session fixes a tenant, an optional subject and the complete transitive agent graph. Registered versions, inline placements and implicit global imports resolve at creation. Tools retain stable IDs. Each execution checks current availability, schemas, permissions and credentials. A session can span workflows and interactive requests. Each turn retains its own origin.

## API

Use the tenant Bearer key on every request. Create a session with an [agent selector](m1_control_plane.md) and optional `subject_external_ref`. Creation returns 201 and starts no run or task.

```http
POST /v1/sessions
Content-Type: application/json

{"agent":{"kind":"registered","id":"01954bfd-4089-79f8-9a47-0bd39ca77b31"},"subject_external_ref":"customer-1","continuation_policy":"last_active"}
```

The default `entry_agent` uses the pinned entry. `last_active` uses the last successful controlling placement, falling back to entry. Native delegation returns to the root in M4, so both policies select the same node.

Use the returned session ID in a separate request. A session turn accepts only `session_id` and `input`. The [standalone body](m3_execution.md) remains available.

```http
POST /v1/runs
Idempotency-Key: customer-1-question-1
Content-Type: application/json

{"session_id":"01954bfd-4089-79f8-9a47-0bd39ca77b32","input":"Which items are available?"}
```

Registration returns 202. An exact key replay returns 200 with the existing run. Reusing the key with changed input or session returns 409. A foreign session returns 404. The session subject and graph cannot be overridden.

- `GET /v1/sessions?limit=25&after=<uuid>` lists sessions. `GET /v1/sessions/:id` returns the entry agent identity, continuation policy, last active node, status, active and pausing run IDs and timestamps.
- `GET /v1/sessions/:id/runs?limit=25&after=1` returns ordered run details with input and output, including failed and queued turns. Use the decimal string `next_cursor` for the next page. Run views expose `session_id` and `session_sequence`, both null for standalone runs. Entry identity can be null before admission.
- `POST /v1/sessions/:id/resume` reopens a paused session. Repeating it on an open session returns the current state. It clears the pause marker and leaves the failed turn terminal.
- Existing run detail, attempt, invocation and SSE routes work for both origins. Pinned instructions and runtime context stay private to execution.

## Admission and recovery

Migration `0010_m4_sessions` adds one table. Session runs reference its graph. Each successful session run owns one incremental `runs.runtime_context` contribution. The database constrains sequence, graph ownership, terminal context and active and pausing run references by tenant and session.

Registration allocates one sequence under the session lock with the run and initial event. FIFO follows local registration order. Lock session, then run, then attempt or outbox. Transactions end before network calls. An `OPEN` session may have an active run. The oldest queued turn acquires the slot only when the session is open and idle. A reserved run can still be `QUEUED`. Retries retain the slot and fixed entry.

The coordinator admits API turns and writes the outbox in one transaction. The pinned entry supplies the scheduling policy. All API submissions use execute v1 and the original run ID key, including uncertain replays. A worker cannot bind an unadmitted API turn.

External tasks register once by tenant and task ID. The worker can admit the head immediately. A busy or paused session returns a durable suspension without starting a local attempt. The checkpoint, request and resume input carry the same `session_admission` marker with session and run IDs. The coordinator verifies the exact persisted wait before reserving the slot, then resumes outside the transaction. Its stable key derives from run, task and suspension IDs. A replacement can rediscover the wait after reservation. If the engine already resumed, the coordinator observes the new task state. The worker verifies the marker and slot and acknowledges pending input with a fenced checkpoint. This checkpoint carries no reasoning state.

Success atomically commits output, context, attempt, terminal event, controlling node and slot release before the worker reports success. Duplicate delivery returns the stored output. A terminal active failure, including definitive submission rejection or exhausted retries, clears the slot and pauses admission. A pre-admission failure retires only that queued turn. New work can queue while paused. Late observations preserve committed results and subsequent owners.

If El Capitan confirms success for a nonterminal session run with no committed result, reconciliation records engine success and fails the run with `missing_local_result`. It follows the [shared transition](m2_execution.md#ownership-and-recovery) and applies the same slot ownership rule in the terminal transaction. Earlier context remains available after explicit resume.

## Conversation limits

The OpenAI Agents adapter stores the original user message and current root-visible SDK output items. These include assistant text, function calls, matching results and the final reply. Delegation contributes the parent-visible result. Child dialogue, provider metadata, static instructions and recovery facts stay outside the contribution. Structured replies retain the SDK text and validated run output. The worker uses `store: false`.

For session reasoning, the root requests `reasoning.encrypted_content` and the SDK omits reasoning IDs. The Responses API can use the opaque value to continue a tool exchange with storage disabled. The existing `openai_agents.v1` format supports these ordered items and text arrays returned by MCP tools. Only the bounded encrypted value is retained for reasoning, with an empty summary. Model inspection and recovery records retain only the item type. Private reasoning text, summaries and unrelated provider fields stay out of persisted history and diagnostics. Missing or malformed encrypted continuation fails validation.

Each attempt loads every earlier successful turn in sequence and checks the stored format, correlations and input/output consistency. Empty history is valid for a first successful turn. A missing turn, unsupported format or inconsistent history fails with `invalid_runtime_result`. Failed turns remain visible to clients. Retries restore the same committed history and add scoped recovery facts from the current run.

History is read in pages of eight. Each contribution and the combined serialized history are bounded at 128 KiB. The actual model input snapshot also has a 128 KiB limit including instructions, tools, output schema, new input and recovery data. The [M3 budgets](m3_execution.md) apply per run across attempts and descendants. The conservative token estimate and snapshot bound can reject a request before dispatch with `runtime_limit_exceeded`. There is no lifetime turn count cap or automatic trimming. Compaction is deferred.

## Provisioning and rollout

Drain older roles before applying `npm run db:migrate`. Deploy the new coordinator and workers before permitting session traffic. Use the [M2 tenant setup](m2_execution.md) and [M3 worker configuration](m3_execution.md). Tenants [provisioned over HTTP](tenant_administration.md#provision-a-tenant) already have both definitions. For a mapping without v2, keep the existing v1 mapping. With the same tenant credentials, provision the exact versions in order.

```sh
npm run el-capitan:provision
npm run el-capitan:provision -- --sessions
```

The second command registers or replays execute v2 under the same name. Add the returned v2 identity to the tenant's mapping. Include it in the input of `tenant-mapping create`, or send it to `tenant-mapping update <mapping_id>` for an existing mapping. See [tenant mappings](tenant_mappings.md). The v2 subscription has its own slots, so adding it doubles the [capacity](tenant_mappings.md#capacity) the mapping uses.

```json
{
  "session_definition": {
    "definition_version_id": "<tenant v2 ID>",
    "content_hash": "<v2 hash>"
  }
}
```

Both roles verify the configured IDs, hashes, references, schemas and defaults. A worker registers a separate handler instance for each version, and each refuses tasks of the other. Version 1 remains the API submission contract with zero suspensions. Version 2 retains the v1 input shapes and adds the external session variant with one default suspension. Existing-run execution requires v1. Use the exact tenant-scoped v2 reference for the following task or workflow node input.

```json
{"kind":"session","session_id":"01954bfd-4089-79f8-9a47-0bd39ca77b32","input":"Continue the conversation"}
```

The task policy controls external retries and timeouts. A busy turn with no suspension allowance fails permanently. Optional `session_definition.suspension_timeout_ms` sets a separate wait expiry in milliseconds from 1 through 9,223,372,036,854. Omission leaves the wait indefinite. API queue time precedes task submission. For external tasks, El Capitan counts ordinary queue time, admission work, execution and backoff. Committed suspension pauses the budget. Resume continues the remaining time. AgenticVerse adds no deadline timer.

## Verification

Run the [local checks](local_development.md) including clean and M3 upgrade migrations, reapplication and schema drift. For the real suite supply `TEST_DATABASE_URL` and two isolated tenant mappings with both definitions in `EL_CAPITAN_TEST_TENANTS` as described in M2. Use the pinned El Capitan SDK 0.7.0 and a v0.7.0 engine on schema 17 with isolated PostgreSQL and RabbitMQ. Build the engine from the `v0.7.0` tag, which has no published binary or image.

```sh
npm run test:el-capitan
```

The suite runs every test without an opt-in flag. It covers seven execution and session cases, two [tenant mapping](tenant_mappings.md) lifecycles, two [capacity](tenant_mappings.md#capacity) cases one [provisioning and suspension](tenant_administration.md) case and one [credential refresh](tenant_mappings.md#rotate-or-refresh-credentials) case. The last two need engine v0.7.0, and the API keys in `EL_CAPITAN_TEST_TENANTS` need `can_read_broker_credentials`. The capacity cases read the broker's queues to prove that a full worker leaves tasks there, that a second replica with room takes them, and that definitions and tenants do not share slots. Set `EL_CAPITAN_TEST_ROTATION` to `{"api_key","broker_url"}` with a second API key and broker user of the second tenant to include credential rotation. Without it that part is skipped. Set `EL_CAPITAN_TEST_OPERATOR` to `{"endpoint","api_key"}` with an El Capitan operator key to include the refresh case, which creates a tenant and rotates its broker user. The overall deadline test requires schema 13 or later and fails on older engines.

With SDK 0.7.0 and credential discovery the whole suite passed with rotation, refresh and no skips on an engine built from the `v0.7.0` tag. Before discovery was added it also passed on the `v0.6.0` tag.

With SDK 0.6.0 the whole suite passed with rotation and no skips on an engine built from the `v0.6.0` tag, PostgreSQL 18.7 and RabbitMQ 4.4.1 with a three-hour acknowledgement timeout.

With SDK 0.5.0 the whole suite passed with rotation and no skips on an engine built from the `v0.5.0` tag, PostgreSQL 18.7 and RabbitMQ 4.4.1 with a three-hour acknowledgement timeout.

With SDK 0.4.0 the whole suite, 12 tests with rotation, passed twice in a row on the released v0.3.0 linux/arm64 binary, PostgreSQL 18.7 and RabbitMQ 4.4.1 with a three-hour acknowledgement timeout. The first capacity case fails on SDK 0.3.0, so it does detect the former prefetching.

Before that, the six M4 tests passed with no skips on the released v0.3.0 linux/arm64 binary, PostgreSQL 18.7 and RabbitMQ 4.4.1. The engine database was first provisioned and exercised on schema 13 at commit `5fd45cdff16f5ec3f53cba9af6819bc7ffe4a033`, then upgraded in place to schema 14. The same tests passed with SDK 0.2.0 and 0.3.0 on both schemas. A separate manual check kept a live coordinator, workers and a suspended session task running across the schema 14 upgrade. The task resumed and succeeded with its deadline shifted by the full wait.

The 2,500 ms task remained suspended for 3,168 ms without a local reasoning attempt, and its deadline shifted by the same 3,168 ms. The same task acknowledged resume and succeeded with less than the original budget available. A separate slow resumed task received cancellation and reconciled to `task_timeout`, pausing its session. The suite also verified finite suspension expiry, retry deadlines and replay. It uses deterministic providers.
