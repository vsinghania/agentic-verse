# M2 standalone execution

Apply the explicit migrations before starting any role. The M2 migration adds five tables to the nine-table control plane.

| Table | Responsibility |
| --- | --- |
| `runs` | Tenant ownership, pinned graph and input, task association, attempt high-water pointer, final output and lifecycle |
| `run_attempts` | Local ordinal, actual El Capitan attempt, exact fence, worker identity, usage and failure |
| `dispatch_outbox` | One API dispatch obligation, database-clock reservation and submission backoff |
| `run_events` | Canonical lifecycle events sequenced per run in the corresponding state transaction |
| `raw_run_events` | Up to 256 adapter-supplied observation names and numeric counters per attempt under the current fence |

AgenticVerse generates its entity IDs with UUIDv7. El Capitan task, attempt, definition and workflow IDs are opaque strings. The tenant-aware constraints scope subjects, runs, attempts and event references. Terminal timestamps distinguish a successful JSON null output from a run awaiting a result.

## Dependency and El Capitan setup

The lockfile pins `el-capitan-sdk@0.1.0` to the GitHub Release asset. The asset SHA-256 is `2924573c3533f3d579787321be2c3770fff4d7c6b7480ddf0557133f4dc6ca62`. The lockfile SHA-512 is `sha512-EVdZKhKfWIgt9VrD1I5yk1rmQCbFZQx4IvL4BgViQn720TNeN4tFIPGqvXe5k5eU9FPEzgLS1jXYHQCcUbyRQw==`. Install via `npm ci`. [SDK release](https://github.com/vsinghania/el-capitan/releases/tag/typescript-sdk-v0.1.0)

1. Provision one dedicated El Capitan tenant for each participating AgenticVerse customer tenant. Issue tenant API credentials using El Capitan’s documented CLI or operator API. Provision a unique restricted RabbitMQ user for each tenant. Keep publisher, operator and tenant credentials separate. [El Capitan tenant and RabbitMQ provisioning](https://github.com/vsinghania/el-capitan/blob/a7cf90aafa216e1a803ed2582104c87c2901b0ab/api/administration-v1.md)
2. Inject the tenant credentials as `EL_CAPITAN_ENDPOINT` and `EL_CAPITAN_API_KEY` for `npm run el-capitan:provision`. The idempotent command registers or replays tenant-scoped `agenticverse.execute` v1, then checks the exact version, immutable schema and execution policy. Capture the returned `definition_version_id` and `content_hash` from the authenticated tenant’s setup.
3. Inject `EL_CAPITAN_TENANTS` as a JSON array into the coordinator and worker deployments. The trusted mapping links the AgenticVerse `tenant_id`, El Capitan `el_capitan_tenant_id`, pinned `definition_version_id` and `content_hash`, and `credentials` with `endpoint` and `api_key`. Workers also need `broker_url` and accept `concurrency` with a default of 1. The stable identity anchor is the configured tenant-scoped definition version ID returned by El Capitan. The SDK does not expose a tenant introspection method. Record the El Capitan tenant ID and credentials together during provisioning. Keep these values in secret-managed configuration.
4. Run the roles independently against the same AgenticVerse database.

```sh
npm ci
npm run db:migrate
npm run build
npm start
npm run start:coordinator
npm run start:worker
```

Remote endpoints require HTTPS and AMQPS. Plain HTTP and AMQP are accepted at loopback for development. Each worker SDK instance authenticates for one tenant, and worker IDs are generated per live instance. Each process allows up to 16 mappings, up to 8 executions per instance, and 32 in aggregate. SIGINT and SIGTERM stop intake and drain owned work within the configured shutdown deadline. Workers recreate the SDK instance with bounded delay after authentication loss. A queued run with no mapping remains pending, and the coordinator reports the missing mapping. Inject updated credentials and restart the processes when rotating them.

Production has two configured runtime kinds, OpenAI Agents and Codex. Both fail permanently with `runtime_unavailable` in M2. Only the test composition injects the deterministic adapter.

## HTTP contract

All four routes use the existing Bearer API key. Tenant identity comes from authentication. Run admission requires a customer tenant.

| Route | Contract |
| --- | --- |
| `POST /v1/runs` | Requires `Idempotency-Key` of 1–128 visible ASCII characters and body `{agent, input, subject_external_ref?}`. Returns 202 for new admission, 200 for same-request replay, or 409 when the key was used with a different normalized request. |
| `GET /v1/runs` | Uses `limit` and the exclusive run UUID `after` cursor |
| `GET /v1/runs/:id` | Returns the authorized run's state, references, timestamps and final output or safe error |
| `GET /v1/runs/:id/attempts` | Uses `limit` and the exclusive ordinal `after` cursor. Fences are decimal strings. |

The selector accepts registered local or global agents at an exact version or the current default, and accepts inline manifests. Graph pinning, implicit import, optional subject resolution, run creation, initial event and outbox commit together. Replay compares a fingerprint of the normalized request before resolving anything. The first pinned graph and input stay fixed through retries.

Input and output are JSON values limited to 32 KiB and 24 levels of nesting. The full SDK task input is limited to 64 KiB. Supported numbers are finite JavaScript numbers with safe integers. SDK lossless numeric tokens, unsafe integers and non-JSON values are rejected. Use strings for exact large identifiers and precision-sensitive data. Express parses HTTP JSON into JavaScript numbers, so some fractional precision can be lost before validation. Fences and definition versions are handled separately as bigint.

## Ownership and recovery

The coordinator reserves due rows with `FOR UPDATE SKIP LOCKED` and submits a standalone task using the run ID as the El Capitan idempotency key. Submission replays preserve the exact definition, task input and execution policy. The coordinator records a result only while it owns the reservation. It retries ambiguous submissions and reconciles terminal El Capitan state through the pinned SDK.

A worker can bind a pre-created API run before the coordinator confirms submission. The first valid task from the mapped tenant wins, including another valid task in that tenant that references the same run. The losing task never overwrites the association, and the coordinator reconciles only the winning task. A task created directly in El Capitan, including a workflow step, is associated by tenant and task ID and does not create an outbox entry.

Run states are `QUEUED`, `RUNNING`, `RETRYING`, `SUCCEEDED` and `FAILED`. Attempt states are `RUNNING`, `SUCCEEDED`, `FAILED` and `ABANDONED`. Admission and attempt-owned writes lock the run and compare the exact current identity. A newer fence can abandon a previous running attempt. Terminal output and events commit before SDK acknowledgement. A matching redelivery after success returns the stored result. El Capitan owns leases, execution retries and backoff. The local fence prevents writes by an earlier admitted attempt once a newer attempt takes over. Worker execution also honors the SDK abort signal.

Reconciliation preserves a committed success if El Capitan reports failure after lost acknowledgement. A successful El Capitan task without a local committed result is reported as a discrepancy. Events are private in M2. Cancellation, session admission, SSE and provider/tool execution remain deferred.

## Verification

Run the ordinary build, unit and PostgreSQL integration suites as described in [local development](local_development.md). The real transport test additionally needs an isolated El Capitan engine, its own PostgreSQL and RabbitMQ, two temporary tenants with restricted credentials, and fresh definitions provisioned with the command above. Supply `EL_CAPITAN_TEST_TENANTS` with two mapping objects in the format above, omitting `tenant_id` and `concurrency`. The test provisions independent AgenticVerse tenants and assigns those IDs itself.

```sh
npm run test:el-capitan
```

Set `TEST_DATABASE_URL` for the isolated AgenticVerse test database. For the lease recovery scenario, use an engine lease shorter than the 30-second task deadline. The verified setup used `EXECUTION_LEASE=4s`, `EXECUTION_HEARTBEAT_INTERVAL=1s`, and `EXECUTION_RECOVERY_INTERVAL=500ms`. This opt-in suite exercises the actual SDK, broker and engine and makes no paid model calls. The standard CI job continues to install once with `npm ci` and runs the PostgreSQL suite.

The local transport gate passed against El Capitan 0.1.0, image revision `d3c36e91a90b5780f9812a0bb41065cd9fdfd515`, RabbitMQ 4.4.1 and PostgreSQL 18.7. It covered API dispatch, external standalone and workflow-step admission, two restricted tenant mappings, retryable and permanent failures, exhaustion reconciliation, live lease expiry, worker replacement, and durable result replay after a worker stopped before acknowledging its committed success.
