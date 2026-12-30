# M2 standalone execution

This guide describes the M2 baseline. See the [M3 guide](m3_execution.md) for the worker and [M4 guide](m4_sessions.md) for sessions and execute v2. Apply the explicit migrations before starting any role. Migration `0007_m2_execution` adds five tables to the nine-table control plane. Migration `0008_m2_terminal_observation` adds a nullable engine terminal observation and a partial index for unconfirmed bound runs. Existing run identities, associations and counts are retained.

| Table | Responsibility |
| --- | --- |
| `runs` | Tenant ownership, pinned graph and input, task association, attempt high-water pointer, final output, local lifecycle and one terminal engine observation |
| `run_attempts` | Local ordinal, actual El Capitan attempt, exact fence, worker identity, usage and failure |
| `dispatch_outbox` | One API dispatch obligation, database-clock reservation, prepared-submission count and submission backoff |
| `run_events` | Canonical lifecycle events sequenced per run in the corresponding state transaction |
| `raw_run_events` | Up to 256 adapter-supplied observations per attempt under the current fence, across single and batched writes |

AgenticVerse generates its entity IDs with UUIDv7. El Capitan task, attempt, definition and workflow IDs are opaque strings. The tenant-aware constraints scope subjects, runs, attempts and event references. Terminal timestamps distinguish a successful JSON null output from a run awaiting a result.

## Dependency and El Capitan setup

M2 pinned `el-capitan-sdk@0.1.0` to the GitHub Release asset. The [M3 guide](m3_execution.md) specifies the current SDK and engine requirements. The asset SHA-256 is `2924573c3533f3d579787321be2c3770fff4d7c6b7480ddf0557133f4dc6ca62`. The lockfile SHA-512 is `sha512-EVdZKhKfWIgt9VrD1I5yk1rmQCbFZQx4IvL4BgViQn720TNeN4tFIPGqvXe5k5eU9FPEzgLS1jXYHQCcUbyRQw==`. Install via `npm ci`. [SDK release](https://github.com/vsinghania/el-capitan/releases/tag/typescript-sdk-v0.1.0)

With El Capitan v0.7.0, [one operator request](tenant_administration.md#provision-a-tenant) performs steps 2 and 3. The commands below remain for [adoption and repair](tenant_mappings.md#adopt-or-repair-with-the-command).

1. Provision one dedicated El Capitan tenant for each participating AgenticVerse customer tenant. Issue tenant API credentials using El Capitan’s documented CLI or operator API. Provision a unique restricted RabbitMQ user for each tenant. Keep publisher, operator and tenant credentials separate. [El Capitan tenant and RabbitMQ provisioning](https://github.com/vsinghania/el-capitan/blob/v0.5.0/api/administration-v1.md)
2. Inject the tenant credentials as `EL_CAPITAN_ENDPOINT` and `EL_CAPITAN_API_KEY` for `npm run el-capitan:provision`. The idempotent command registers or replays tenant-scoped `agenticverse.execute` v1, then checks the exact version, immutable schema and execution policy. Capture the returned `definition_version_id` and `content_hash` from the authenticated tenant’s setup.
3. Store the mapping with the [`tenant-mapping` command](tenant_mappings.md). It links the AgenticVerse tenant, the El Capitan tenant, the pinned definition version and hash, and the tenant's API and broker credentials. The definition version ID returned by El Capitan is the stable identity anchor, because the SDK had no tenant introspection method before 0.5.0. Record the El Capitan tenant ID and credentials together. Deployments that used the former `EL_CAPITAN_TENANTS` setting need the [move to stored mappings](tenant_mappings.md#move-from-el_capitan_tenants).
4. Run the roles independently against the same AgenticVerse database.

```sh
npm ci
npm run db:migrate
npm run build
npm start
npm run start:coordinator
npm run start:worker
```

Remote endpoints require HTTPS and AMQPS. Plain HTTP and AMQP are accepted at loopback for development, and at El Capitan's two names in a [local Compose deployment](local_deployment.md#plain-http-and-amqp). Each worker SDK instance authenticates for one tenant, and worker IDs are generated per live instance. Each process allows up to 16 mappings, up to 8 executions per definition of a mapping, and [32 in aggregate](tenant_mappings.md#capacity). SIGINT and SIGTERM stop intake and drain owned work within the configured shutdown deadline. Workers recreate the SDK instance with bounded delay after authentication loss. A queued run with no mapping remains pending, and the coordinator reports the missing mapping. Credentials are [rotated](tenant_mappings.md#how-changes-take-effect) while the processes run.

Production has two configured runtime kinds, OpenAI Agents and Codex. A worker runs a kind only when its [runtime registry](architecture.md#runtime-registry) has an adapter for it. Any other kind fails permanently with `runtime_unavailable`. M2 registered none. Tests inject deterministic adapters at composition.

## HTTP contract

All four routes use the existing Bearer API key. Tenant identity comes from authentication. Run admission requires a customer tenant.

| Route | Contract |
| --- | --- |
| `POST /v1/runs` | Requires `Idempotency-Key` of 1–128 visible ASCII characters and body `{agent, input, subject_external_ref?}`. Returns 202 for new admission, 200 for same-request replay, or 409 when the key was used with a different normalized request. |
| `GET /v1/runs` | Uses `limit` and the exclusive run UUID `after` cursor |
| `GET /v1/runs/:id` | Returns the authorized run's state, references, timestamps, final output or safe error, original `input`, pinned entry agent identity and engine terminal observation |
| `GET /v1/runs/:id/attempts` | Uses `limit` and the exclusive ordinal `after` cursor. Fences are decimal strings. |

Run detail exposes `entry_agent_id`, `entry_agent_version_id` and `entry_agent_version` from the pinned entry node. These fields are null for inline entries. The `input` field preserves the submitted JSON value, including JSON null. The list and admission responses use the original summary fields. The detail response keeps the pinned graph, instructions and request fingerprint private.

The selector accepts registered local or global agents at an exact version or the current default, and accepts inline manifests. Graph pinning, implicit import, optional subject resolution, run creation, initial event and outbox commit together. Replay compares a fingerprint of the normalized request before resolving anything. The first pinned graph and input stay fixed through retries.

Input and output are JSON values limited to 32 KiB and 24 levels of nesting. The full SDK task input is limited to 64 KiB. Supported numbers are finite JavaScript numbers with safe integers. SDK lossless numeric tokens, unsafe integers and non-JSON values are rejected. Use strings for exact large identifiers and precision-sensitive data. Express parses HTTP JSON into JavaScript numbers, so some fractional precision can be lost before validation. Fences and definition versions are handled separately as bigint.

## Ownership and recovery

The coordinator reserves due rows with `FOR UPDATE SKIP LOCKED`. Under the run and reservation locks, preparation increments the durable submission count once, then commits before the network call. Expiry before preparation leaves the count unchanged. After a crash following preparation, the coordinator may have sent the request and lost the response. Counts carried forward from the old schema are treated conservatively because earlier reservations could already have submitted.

Each submission uses the run ID as the El Capitan idempotency key. Replays use the same mapped tenant and preserve the exact definition, input and execution policy. Finish requires the matching unexpired reservation and prepared count. The first definitive protocol rejection can fail an unbound run. A definitive `409 idempotency_conflict` can also fail it after earlier preparation because El Capitan reserves that error for a key bound to different content. A later ordinary rejection after a possible submission keeps the run recoverable and records `rejected_after_uncertainty` for diagnosis. An established binding takes priority over every submission response.

A worker can bind a pre-created API run before the coordinator confirms submission. The first valid task from the mapped tenant wins, including another valid task in that tenant that references the same run. The losing task never overwrites the association, and the coordinator reconciles only the winning task. A task created directly in El Capitan, including a workflow step, is associated by tenant and task ID and does not create an outbox entry.

Run states are `QUEUED`, `RUNNING`, `RETRYING`, `SUCCEEDED` and `FAILED`. Attempt states are `RUNNING`, `SUCCEEDED`, `FAILED` and `ABANDONED`. Admission and attempt-owned writes lock the run and compare the exact current identity. A newer fence can abandon a previous running attempt. Terminal output and events commit before SDK acknowledgement. A matching redelivery after success returns the stored result. El Capitan owns leases, execution retries and backoff. The local fence prevents writes by an earlier admitted attempt once a newer attempt takes over. Worker execution also honors the SDK abort signal.

Run detail exposes `el_capitan_terminal_status`. Null means AgenticVerse has yet to confirm an engine terminal status, including runs without a bound task. The coordinator records `succeeded`, `failed` or `skipped` once under the bound run lock. Transient responses and stale observations leave the run eligible. Confirmed runs leave the scan, including locally failed runs awaiting engine acknowledgement. Local run status remains authoritative for the application. An engine failure preserves a locally committed success and its output. Engine success against a locally failed run records a `terminal_divergence` discrepancy and leaves the run unchanged. Mismatches log once when the observation commits.

Engine success for a nonterminal run with no committed result fails the run with `missing_local_result`. This applies to queued, running and retrying runs, standalone or in a session. One transaction records engine status `succeeded`, abandons a running attempt, marks its unfinished invocations `UNKNOWN`, and appends `*.unknown`, `attempt.abandoned` and `run.failed` in that order. The output stays empty because no result was committed. External effects may already have occurred. Later writes from the attempt fail the ownership check. A [session run](m4_sessions.md#admission-and-recovery) also releases its slot and pauses the session.

Before the [M4 checkpoint](architecture.md#checkpoint-after-m4), a standalone run in that state kept its nonterminal status after the observation was recorded. Such rows left the scan and are not repaired automatically. This read-only query finds them.

```sql
SELECT tenant_id, id, source, status, active_attempt_id, el_capitan_task_id, updated_at
FROM runs
WHERE el_capitan_terminal_status = 'succeeded'
  AND session_id IS NULL
  AND status IN ('QUEUED', 'RUNNING', 'RETRYING')
ORDER BY tenant_id, id;
```

An empty result needs no action. For any row, compare the El Capitan task and the run's invocations before deciding on a repair. No repair tool or migration is provided.

Raw events are best-effort diagnostics. An attempt retains its first 256 across every model, tool and runtime. A batch that crosses the limit keeps the part that fits, and later events are dropped without advancing the sequence. Reaching the limit used to fail single observations with `invalid_runtime_result` and never applied to batches. It now leaves the execution running. Lost ownership and database errors still fail the write. An attempt already past the limit keeps its rows and gains none.

Dispatch, reconciliation and worker execution use local OpenTelemetry spans. Logs carry trace and span IDs when active and serialize errors through the shared safe formatter. These background spans stay within the originating process. Runtime adapters own their error codes, and execution translates them into safe run errors. M3 adds SSE and managed execution. M4 adds session admission.

## Verification

Run the ordinary build, unit and PostgreSQL integration suites as described in [local development](local_development.md). The real transport test additionally needs an isolated El Capitan engine, its own PostgreSQL and RabbitMQ, two temporary tenants with restricted credentials, and fresh definitions provisioned with the command above. Supply `EL_CAPITAN_TEST_TENANTS` with an array of two mapping objects in the [mapping format](tenant_mappings.md#commands), omitting `tenant_id` and `concurrency_per_subscription`. Apply the [acknowledgement timeout](tenant_mappings.md#rabbitmq-acknowledgement-timeout) to the test broker first, and use tenants that have no other workers or queued tasks. Include the [v2 mapping](m4_sessions.md) for session tests. The test provisions independent AgenticVerse tenants and assigns those IDs itself. The provisioning test connects the same two El Capitan tenants through the admin API. It needs engine v0.7.0 and API keys with `can_read_broker_credentials`.

```sh
npm run test:el-capitan
```

Set `TEST_DATABASE_URL` for the isolated AgenticVerse test database. For the lease recovery scenario, use an engine lease shorter than the 30-second task deadline. The verified setup used `EXECUTION_LEASE=4s`, `EXECUTION_HEARTBEAT_INTERVAL=1s`, and `EXECUTION_RECOVERY_INTERVAL=500ms`. This opt-in suite exercises the actual SDK, broker and engine and makes no paid model calls. The standard CI job continues to install once with `npm ci` and runs the PostgreSQL suite.

The local transport gate passed against El Capitan 0.1.0, image revision `d3c36e91a90b5780f9812a0bb41065cd9fdfd515`, RabbitMQ 4.4.1 and PostgreSQL 18.7. It covered API dispatch, external standalone and workflow-step admission, two restricted tenant mappings, a matching submission replay after the original acceptance was lost, definitive same-tenant idempotency conflict after a previously prepared submission, retryable and permanent failures, terminal observation, exhaustion reconciliation, live lease expiry, worker replacement, and durable result replay after a worker stopped before acknowledging its committed success.
