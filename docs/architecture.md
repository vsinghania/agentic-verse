# AgenticVerse — architecture baseline (V1)

Planning decisions through 19 Dec 2026. This is a design baseline, not an assertion that any feature has shipped. Table details express responsibilities/invariants; consolidate exact DDL in each milestone. Preserve the adopted decisions and flag changes for review.

## Implemented in M0

The API role runs independently on Node 22 with Express 5, PostgreSQL 18.7, Drizzle, Zod and Pino. The API startup and migration CLI load local configuration with dotenv. The API validates configuration at startup and creates an instance-owned database pool. The [local development guide](local_development.md) describes setup and configuration.

- The initial `tenants` migration establishes UUID identity, a nonempty name, a status, JSON object policy defaults and timestamps. Tenant names can repeat. Apply migrations explicitly before serving workloads that need the schema.
- `GET /healthz` reports process liveness. `GET /readyz` checks database reachability with a bounded `SELECT 1` and returns HTTP 503 when PostgreSQL is unavailable. Concurrent readiness requests share the pending probe. The API can listen while PostgreSQL is unavailable.
- HTTP completion logs include the generated request ID, method, status and elapsed time. Responses use fixed error messages and stable codes. The request logger omits URLs, headers and payloads, and error logs retain only safe type and code fields.
- SIGINT and SIGTERM stop admission, drain active HTTP requests and close the database pool. The process forces exit if shutdown exceeds its deadline.

## Implemented in M1

The tenant-authenticated `/v1` API adds API keys, subjects, encrypted static credentials, instruction policies, MCP servers, tools, agents and immutable agent versions. Forward migrations extend the M0 tenant schema and preserve existing entity IDs. The generic database handle remains schema-independent. Capability schemas compose through the Drizzle migration entry point.

- Bootstrap assembles capability dependencies, App composes HTTP routes, HttpListener owns the listener and ProcessLifecycle owns shutdown. The protected router authenticates once. Typed Express locals carry tenant identity and parsed validation output. Transport-independent named errors map to the stable HTTP envelope at one boundary.
- One process Pino logger adds active OpenTelemetry trace and span IDs to request logs. The HTTP boundary emits a small set of safe span attributes and extracts W3C Trace Context. Export is optional and bounded by shutdown. MCP connections carry only their configured connection credentials.
- New entity IDs are UUIDv7, using PostgreSQL 18 defaults or the shared generator for preallocated IDs. Existing UUIDs and agent version ordinals remain valid. Lists use bounded, tenant-scoped keyset queries.
- Provisioning creates the initial key atomically and is reserved for [operators](#tenant-administration). The reserved platform tenant shares the same tenant and agent schema as customers. Tenant-scoped application queries and composite foreign keys enforce owned relationships.
- A configured AES-256-GCM key protects static credential secrets and authenticates their binding identity. MCP discovery scopes credentials to the endpoint origin and designated tenant or subject binding. Discovery uses an operator-managed origin registry, connection-time address checks, bounded requests and redirect rejection.
- Catalogue snapshots reconcile by server revision and native tool name. Tools retain stable IDs and administrator-managed retry classification and enabled state. Idempotency support survives only an unchanged input schema and connection.
- Graph resolution validates complete configuration and pins distinct placements, instructions and tool IDs. Graph pinning, version publication and global imports share a tenant row lock. The lock covers ownership and allocation, including the first import before any local agent exists. Revisit lock granularity if measured session admission throughput warrants it. A deferred pointer constraint allows atomic record creation, and database triggers protect immutable versions and provenance. Imports support portable graphs and preserve dependency defaults.

The [Agent slice](../src/agent/agent_service_interface.ts) is the control-plane reference for service and repository contracts, plain models and boundary schemas. The internal graph entry point decodes raw selectors once, then uses typed traversal with tenant-scoped repositories. Agent version reads that return configuration decode persisted JSON in the repository. Invalid client input maps to validation errors, while corrupt storage fails closed as an internal error.

The [M1 control-plane guide](m1_control_plane.md) describes the API, deployment configuration and exact supported selection semantics.

Sections 1–10 describe the V1 target. The coordinator, worker roles and remaining application tables are scheduled in the [M0–M7 roadmap](plan.md).

## Implemented in M2

M2 adds standalone execution admission, five execution tables, and independent coordinator and worker roles. The API pins the graph and writes the run, initial event and dispatch outbox with the optional subject and any implicit imports in a single transaction. Production workers return an explicit permanent runtime-unavailable outcome for OpenAI Agents and Codex. The real El Capitan integration suite supplies a deterministic runtime through test composition.

Tenant-locked publication, run admission, tenant provisioning and MCP catalogue writes share an instance-scoped, database-independent transaction manager through injected contracts. Its Drizzle driver delegates commit and rollback to PostgreSQL. Nested scopes join with rollback-only propagation, and closed scopes reject access. Tenant locking remains an explicit operation. Discovery, scheduler communication and runtime execution occur outside transactions.

Every worker uses trusted credentials for one mapped customer tenant. The coordinator and worker may both establish the first valid task association for an eligible run. They preserve the winner once bound, including when a different valid task from the same tenant arrives first. This identifies the task that owns the run. Coordinator origin is inferred from API admission and the task reference, and M2 has no service-origin attestation within a tenant.

The coordinator reserves a due outbox row, durably prepares one submission, and releases database locks before contacting El Capitan. An unknown response preserves the exact run-keyed request for replay. A definitive terminal observation is recorded once under the bound run lock and retires the run from future scans. Run detail exposes the original input, pinned entry agent identity, and the terminal observation separately from local execution status.

Runtime adapters share the bounded JSON contract and own their error codes. Execution translates those errors into durable run state. Dispatch, reconciliation and worker execution create local active spans through the shared OpenTelemetry provider.

The [M2 execution guide](m2_execution.md) defines the routes, schema, ownership, configuration and verification commands. The [M4 guide](m4_sessions.md) extends this foundation to sessions.

## M3 standalone execution

Migration 0009 brings the implemented inventory to 17 business tables. The [M3 guide](m3_execution.md) documents the worker contract, defaults and limits. The [M2 guide](m2_execution.md) describes the original execution foundation.

The entry agent controls final output. Graph pins retain optional delegation descriptions and strict JSON output schemas. OpenAI Agents runs the reasoning loop and same-runtime agent-as-tool calls. The worker rejects handoff edges, Codex and mixed runtimes before provider dispatch. Deterministic orchestration belongs in El Capitan workflows.

API admission snapshots the entry scheduling policy in the outbox. The original task key, input, definition and policy survive uncertain submission. Existing El Capitan tasks supply their own scheduling policy. The worker enforces cumulative root and placement budgets across attempts and delegates. Native turn limits apply per SDK execution. The worker reserves estimated input and capped output before dispatch, including concurrent siblings, then settles the reservation against observed usage. An optional entry run timeout becomes the El Capitan task deadline. The SDK supplies the capped attempt signal. Reconciliation maps engine failure code `task_timeout` to the run error and terminal event while preserving committed results.

A new attempt receives scoped facts from durable invocation records and a recovery instruction. Unfinished work becomes unknown on takeover or abandonment. Zero durable starts and zero invocation rows permit empty recovery facts. A discrepancy blocks dispatch. The model can select a new action or deliberately retry a supported prior operation. External effects can duplicate. A stable key only helps when the remote implementation honors it. Standalone recovery uses no checkpoint table.

## M4 sessions

Migration 0010 adds the eighteenth business table. A session pins its graph and subject once. API turns and workflow tasks share a sequence allocated at registration. A session can span multiple workflows and interactive turns. Each run retains its own origin. The [session guide](m4_sessions.md) describes provisioning, state transitions, limits and the engine deadline contract.

### Checkpoint after M4

These amendments apply to the M2–M4 behavior described above.

- Reconciliation treats standalone and session runs alike. Engine success for a nonterminal run with no committed result fails the run with `missing_local_result` and keeps the engine observation. The [M2 guide](m2_execution.md#ownership-and-recovery) covers the transition and older rows.
- `RunAttemptFinalizationService` owns the policy for ending an attempt. Success, failure, takeover and reconciliation all use it inside the caller's transaction and run lock. The attempt repository only performs the guarded update.
- Each attempt retains at most 256 raw events across single and batched writes. A full attempt drops later diagnostics and continues. Canonical events, invocations, usage and output have no dependency on raw events.
- MCP schema checks use a validator that lives for one check. Ajv holds every schema it compiles by object identity, including after `removeSchema`, and each load decodes a new object. The validators inside one execution attempt stay attempt-local.

### MCP trust configuration

Migration 0011 adds the nineteenth business table and replaces two environment lists. Mutable trust decisions live in PostgreSQL. Process configuration keeps only infrastructure limits and the development loopback switch.

- `mcp_egress_origins` is a global registry of exact origins, managed only by [operators](#tenant-administration). Tenants cannot grant themselves egress. An empty, disabled or unreadable registry denies the connection.
- The API and workers read approval at the point of use, with no snapshot or cache. A worker checks the origin and the tool contract and resolves the credential again after the durable intent and before connecting. This adds a few indexed reads per call and lets revocation reach every replica. A revocation does not recall a call in flight.
- `tools.idempotency_key_supported` records the owning tenant's attestation about one remote contract. It is independent of `retry_safety` and is never derived from remote metadata. It is part of the tool definition hash, so a change invalidates definitions a worker already loaded.
- Reconciliation resets the attestation in the same transaction that changes the schema or connection. Enabling validates the stored contract, then locks the server row at the validated revision. Either order of a concurrent refresh leaves no consent for a different contract.
- One schema policy decides both whether support can be enabled and whether a worker can execute the tool.

### Tenant administration

Migration 0014 adds the twenty-first and twenty-second business tables and an operator plane under `/v1/admin`. The [tenant administration guide](tenant_administration.md) covers the routes, errors and rollout.

- **Two separate identities.** Operator keys live in `operator_api_keys`, belong to no tenant and authenticate only `/v1/admin`. Tenant keys authenticate everything else. `AdminPlane` is mounted first and answers every path below it, so a request never falls through to the other authentication. The platform tenant owns shared agents and is not an operator. Operator keys are created with database access only, so an operator key cannot create another one.
- **Existing El Capitan tenants.** The operator supplies an API key of a tenant that El Capitan has already created, and an endpoint if it is not the deployment's default. `ElCapitanTenantGateway` discovers the tenant and its current broker URL with that key. A mapping is refreshed the same way, only on request and only within its tenant. AgenticVerse never rotates credentials in El Capitan. AgenticVerse holds no El Capitan operator or broker administrator credentials.
- **Three steps.** `TenantProvisioningService` commits a reservation, talks to El Capitan outside any transaction, then commits the active tenant, its first key and its mapping together. The El Capitan requests are idempotent, so the same request resumes after any failure and concurrent requests converge on one commit. A reserved tenant has no key and admits nothing.
- **Checks before writes.** The tenant and its broker credentials are read and checked before any definition is registered, so a key that cannot complete a mapping changes nothing in El Capitan. A broker URL from El Capitan must pass the same address rules as one from an operator. The deployment lists the endpoints that may receive a key. `EndpointPolicy` applies the list to provisioning and to a refresh, so no request, default or stored mapping chooses freely. The default is resolved before the request is fingerprinted and checked, and the mapping stores the result.
- **No stored request.** The reservation keeps an HMAC of the request under a purpose-bound key derived from the encryption key. A plain hash of a body with credentials could be tested against guesses. Discovered values are not part of it, so a repeat may find newer broker credentials.
- **Suspension is an admission rule.** A tenant is `provisioning`, `active` or `suspended`. Every operation that accepts or changes something checks the status under the tenant row lock, so nothing is accepted once a suspension has committed. Runs accepted earlier are dispatched, executed and reconciled as usual. A new external task is refused permanently, because a retry would only use up its attempts. The mapping does not change, and El Capitan is not told.

### Local Compose transport

[Local containers](local_deployment.md) reach El Capitan over a shared Docker network without TLS. `MappingTransport` owns this exception. The decoders recognize two exact addresses besides loopback, `http://el-capitan:8080` and `el-capitan-rabbitmq:5672`, and never a host pattern or an address range. The deployment's opt-in then decides whether they may be used. It is checked before a change reaches El Capitan and again whenever a stored mapping is read, so withdrawing it stops existing mappings. Production configuration refuses the opt-in. The SDK applies its own rule after this one. `MappingTransport.resolveAccess` builds the options of every SDK client and worker, and names the one HTTP origin that the SDK may use only when the opt-in is on and the endpoint is that origin. The exception is never stored with a mapping.

## Execution path

This section follows one run from delivery to its committed result. The code uses the same names. It describes structure only. The milestone guides define the guarantees.

### Processes

Each `main.ts` reads top to bottom: load configuration, start tracing, open the database, compose, run, close. `ProcessLifecycle` owns SIGINT and SIGTERM, one abort signal, one shutdown deadline and the exit code. It closes resources in the order each role passes them.

| Role | Composition | What runs |
| --- | --- | --- |
| API | `ApiBootstrap`, `App` | `HttpListener` serves until shutdown, then drains requests |
| Coordinator | `CoordinatorBootstrap` | `Coordinator` polls: admit queued turns, dispatch one run, reconcile a batch |
| Worker | `WorkerBootstrap` | `WorkerSupervisor` runs one `ElCapitanTenantWorker` per active tenant mapping |

An unavailable tenant is retried on its own and does not affect its siblings. An unexpected error in one `ElCapitanTenantWorker` stops all of them. The supervisor waits for every worker to drain before the process closes the shared database.

### Tenant mappings

A tenant mapping gives the coordinator and worker access to one tenant's El Capitan account. The [tenant mapping guide](tenant_mappings.md) covers its format, commands and rollout.

- `src/tenant_mapping/` stores mappings for any product. It owns identity, status, revisions and encryption, and knows nothing about El Capitan. `src/el_capitan/` owns what an El Capitan mapping means, the rules across mappings and verification with the engine.
- PostgreSQL is the source of truth. Both roles reread the mappings on an interval. `WorkerSupervisor` replaces a worker when its revision changes and starts the next one only after the previous one has drained. `TaskGatewayDirectory` keeps one verified gateway per revision for the coordinator.
- A write verifies with the engine first, outside any transaction. It then takes a lock for the product, checks the rules against every stored mapping and updates the row only if its revision is unchanged.
- The refresh interval limits staleness and is not the authority for new work. The coordinator reads the mapping again before each submission and resume. The worker reads it again for each assignment, to stop intake as soon as it changed.
- Identities, endpoint and definitions of a mapping never change, so a task assigned under an older revision still runs. A disabled mapping also only stops intake, because the engine counts a returned task as a failed attempt. A [suspended tenant](#tenant-administration) keeps its workers, and only tasks that would create a new run are refused.
- Retiring a worker gives its running attempts the SDK's longest drain. Only process shutdown applies the shorter shutdown limit.
- `MappingSubscriptions` lists the definitions a mapping subscribes to. The worker registers one `AgentRunTaskHandler` instance for each entry, which accepts only that entry's version, definition ID and content hash, and `MappingSetPolicy` counts slots from it. Each subscription has its own `concurrency_per_subscription` slots, and the active mappings can use [32 in total](tenant_mappings.md#capacity). This limits configuration per process. It is not a shared semaphore, a cluster quota or session admission.
- If the mappings cannot be read, no process assumes that the last known set is still allowed. Workers drain and the coordinator dispatches nothing.

### Responsibilities

| Class | Owns |
| --- | --- |
| `ElCapitanMappingService` | Changes to El Capitan mappings, and the decrypted mappings for both roles |
| `TenantProvisioningService` | One provisioning request, from its reservation to the final commit |
| `ElCapitanProvisioningService` | Which El Capitan connections are acceptable, and preparing one for a mapping |
| `WorkerSupervisor` | Which tenant workers run, and when each is retried or replaced |
| `ElCapitanTenantWorker` | One mapping revision: its El Capitan credentials, task definitions and one SDK worker |
| `AgentRunTaskHandler` | One pinned subscription as an SDK `TaskHandler`: checking an assignment, choosing the scenario, and turning domain errors into task outcomes. It keeps no state of a single task, because the SDK overlaps calls on one instance |
| `RunService` | Registering runs, pinning graphs and allocating session turns |
| `RunExecutor` | One attempt: admit, resolve the runtime, execute, commit |
| `RuntimeRegistry` | The adapters this process can run, keyed by runtime kind |
| `RunAttemptService` | Attempt transactions: admission, takeover, result and failure commits |
| `RunAttemptOwnershipGuard` | The fence. Every execution write checks it under the run lock |
| `RunAttemptInvocationRecorder` | Durable intent and observed outcome of model, tool and delegation calls |
| `OpenAiRuntime`, `OpenAiExecution` | The provider, and the SDK agents of one attempt |
| `RuntimeExecutionControl` | Stopping one attempt: its first fatal error, its limits and its unfinished operations |

### Service boundaries

`ControlPlaneDependencies` assembles one set of tenant, tool, agent and subject services for each process role. It is a composition object, not a runtime registry. A capability reaches another through that capability's service contract. `AgentRunTaskHandler` and `TaskGatewayDirectory` check a tenant and its mapping through `ElCapitanMappingLookup`, which `ElCapitanMappingService` implements. `McpToolProvider` loads tools through `ExecutableToolLookup`, which `ToolService` implements.

Direct access to another capability's repository remains only where one transaction needs it:

- Admission and publication take the tenant row lock through `TenantLockInterface` in the caller's transaction.
- Agent publication checks its tool and policy references in the transaction that stores the version.
- Server registration and refresh reconcile the server row and its tool catalogue together.

### Three deliveries

`AgentRunTaskHandler` checks the assignment, decodes the input once and loads the mapped tenant. The tenant always comes from the worker's trusted mapping. The input kind then selects one path.

**API run (`existing_run`).** `RunService` has already committed the run and its outbox row. `Coordinator` reserves the row, records preparation, then submits the task outside any transaction. The handler goes straight to `RunExecutor`.

**External agent task (`agent`).** A workflow created the task, so no local run exists yet. The handler reads the task back from El Capitan to confirm it, and `RunService.admitExternalRun` registers the run or returns the existing one for that task. Execution follows.

**External session turn (`session`).** Confirmation and registration work the same way, and registration also allocates the turn's place in the session.

- If the turn cannot run yet, because an earlier turn is unfinished or the session is paused, `SessionAdmissionSuspension` suspends the task. The worker is free and no attempt has started. When the turn is next, `Coordinator` reserves the slot in a transaction and then resumes the task. The redelivered task passes through the same path.
- If the turn holds the slot, `SessionAdmissionSuspension` acknowledges any resume and execution follows.

### One attempt

1. `RunAttemptService.admitAttempt` locks the run, then returns a stored result or grants a fenced attempt. A duplicate delivery of a finished run ends here.
2. `RunExecutor` resolves the adapter for the pinned entry agent's runtime kind, loads the committed turns of a session and calls the runtime outside any transaction.
3. `OpenAiExecution` builds the agents and lets the SDK run the reasoning loop. `OpenAiManagedModel` and `OpenAiMcpToolAdapter` reserve budget and record intent before each external call, then record its outcome.
4. `RunAttemptService.commitSuccess` stores the output, session context and terminal event together, and only then does the handler report success. If the commit response is lost, `RunExecutor` reads the committed result back.

A runtime failure is committed before the handler reports it. A cancelled or replaced attempt commits no outcome and leaves the run to its next owner.

### Runtime registry

`WorkerBootstrap` builds one `RuntimeRegistry` per worker process and registers each runtime whose provider is configured. The set is fixed after construction, and registering a kind twice fails startup. A worker with no registered runtime still starts.

The kind comes from the pinned entry agent, never from the latest agent version, the task payload or a default. The lookup happens after attempt admission, so a duplicate delivery of a finished run returns its stored result even when no adapter is registered. A missing kind fails the run permanently with `runtime_unavailable`. Nothing falls back to another runtime.

An adapter is shared by concurrent attempts. Graphs, agents, budgets, history, tool definitions and signals belong to one attempt. Each adapter still rejects graphs it cannot run, including mixed-runtime graphs.

The registry is a fixed map of adapters in this repository. It is not a plugin framework, it loads no code dynamically, and it adds no cross-runtime delegation. Codex is a valid configured kind with no adapter yet.

### Two acknowledgements and two signals

The El Capitan SDK completes tasks and then acknowledges their broker messages, after the attempt has ended. AgenticVerse only commits its own result first. Those are separate steps, and a crash between the commit and the completion causes a new attempt that returns the stored result. A message that is delivered again starts nothing by itself, because the engine decides who owns a task. Holding the message during the attempt is what keeps a full worker from taking more, and it needs a longer [broker timeout](tenant_mappings.md#rabbitmq-acknowledgement-timeout).

The shutdown signal asks a worker to stop taking work and drain. The execution signal belongs to one assignment and comes from the SDK, which aborts it on lease loss, cancellation, deadline or an expired drain. The two are never connected directly.

## 1. Deployment and boundaries

AgenticVerse is an independently usable, multi-tenant agent runtime. TypeScript/Node.js, Express, PostgreSQL/Drizzle, Zod, Pino, incremental OpenTelemetry. One repo with API, coordinator and worker process roles, independently scalable. Use one universal worker type initially; specialize only when needed.

- El Capitan: generic durable workflow/task scheduling, delivery, leases/heartbeats/fencing, retries/backoff, checkpoint/suspend/resume. AgenticVerse's own workers directly consume one custom task type, agenticverse.execute. No first-party intermediary integration workers or nested workflows inside an existing El Capitan workflow.
- AgenticVerse: registry, immutable versions/graph pinning, tenant/subject context, permission enforcement, run/session state, admission, adapters, invocation/events, retry safety and result idempotency.
- Knowledge Park: context engineering, sources/workspaces, retrieval, long-term memory and vector/graph/search. Hybrid configured pre-run context plus on-demand MCP retrieval; explicit memory writes V1, no automatic conversation ingestion. No AgenticVerse vector DB/embeddings/graph.
- Dark: separate common UI and management plane with a Go BFF and an SPA. It orchestrates the public APIs of the products and never reads their databases. It does not own agent execution and is not the software factory product.
- Shared Artifact Store: independent module across all products, owns storage, metadata, authorization, retention. Store only artifact IDs/references, e.g. { "type": "artifact", "artifact_id": "..." } in structured payloads. Dedicated reference column needs only ID. Batch metadata lookup for UI; no duplicate artifact table or direct S3 dependency. Coordinate shared tenant/access and reference lifecycle.
- Model Gateway: shared abstraction in future; use supported SDK provider APIs initially. Do not force SDKs through an unvalidated gateway.
- Evaluation: not an independently deployed V1 dependency; revisit domain-owned evaluation and gateway integration later.
- Runtime owns sandbox/workspace lifecycle; no centrally managed sandbox. Enforce supported policies, reject unsupported critical controls.

Products communicate via public contracts, never shared tables. Preserve verified tenant/subject/service identity. One deployment per product; each El Capitan tenant and its credentials are linked explicitly by a [tenant mapping](#tenant-mappings).

## 2. Agent definitions, versions and graphs

Registered and inline agents. Agents are reusable identities; agent_versions are immutable execution configs (instructions, runtime, model, selected tool IDs/permissions, handoff and delegation relationships). Initial creation publishes v1, execution changes publish a new version; metadata-only changes update agents. No drafts. Latest resolves at pinning, not each session turn.

Resolve entire transitive graph at session creation or standalone run creation; store pinned graph JSONB on owner. Stable node IDs identify configured graph placements, including inline agents; registered nodes reference immutable version IDs. Resolve execution-affecting configs and typed graph edges; no copied secrets. Tool IDs are pinned but tool definitions are live (unversioned). Credential and security-policy checks stay live. No execution-snapshots table; session runs reference owning graph, standalone runs store their graph. Final controlling node ID identifies continuation, not agent ID or individual invocation.

Reserved platform tenant hosts global registry. First global reference implicitly imports tenant-local identity and version/dependencies; idempotent concurrency-safe copy, provenance source_agent_id/source_agent_version_id, local version numbering independent. Existing copy used thereafter; no explicit import endpoint or automatic upgrades. Explicit upgrade makes a new local version, no impact on pinned sessions. Never copy platform secrets; bind tenant credentials/permissions. Validate graph and resource access, bound cycles as supported by runtimes.

M3 supports same-runtime agent tools. Native handoffs are parked. Cross-runtime delegation is deferred to M5. Native delegation returns control to the root, so both session continuation policies currently select it.

## 3. Tenancy, tools and credentials

Tenant-wide API keys initially; scoped keys future additive. Separate subjects table provides tenant-owned execution identities; provision/resolve under trusted tenant context. Client-supplied subject identifier alone isn't authentication. Tenant-aware guards, queries and constraints. Current per-tool permissions independent of provider credential scopes. No secret in graph, events, responses or fixtures.

MCP-first external integrations, built-in tools as supported. Tools are first-class, unversioned, stable IDs. Discover at registration or explicit refresh; no periodic discovery. Upsert by MCP server and native name within tenant, update schema/description in place, missing tool marked unavailable not erased if referenced; newly discovered tool does not grant access. Agent version selects tool IDs/per-tool permissions. In-flight run retains loaded definitions, later runs (including existing sessions) load latest. Check current status, access and credentials at execution. Remote implementation/schema may drift. Schema/availability event notifications later. Agent-as-tool delegation is graph edge, not necessarily registry row. Runtime-native tool invocation may have no tool ID.

Credential binding at MCP server/connection level; tenant service credentials or subject-specific credentials. Resolve live, never silently fall back from missing subject credential to tenant credential. Secure encrypted secret storage/reference, rotation/revocation. None/static bearer or API key first, pre-execution OAuth consent/refresh later, no mid-run interactive consent or own OAuth authorization server. Discover with appropriate credential scope (don't expose subject-specific access to another subject).

Tool retry_safety: read_only, idempotent, non_idempotent, unknown default. Built-ins classified by implementation; trusted tenant admin config for MCP; don't blindly trust external annotations. Snapshot effective classification on invocation. Recovery includes completed and uncertain effects. A trusted per-tool contract, attested by the owning tenant, and matching original arguments and binding are required for key reuse. Runtime native tools require SDK/sandbox controls; reject unsupported permissions, track actual visibility.

## 4. Data model — 22 business tables

PostgreSQL primary V1, separate owned DB. JSONB for variable graph/config/policies/payload/usage; relational keys for ownership, identity, state and order. Logical separation of event plane, same DB initially; minimal event indexes. Partition/archive or add event storage only when measured. Explicit schema migrations. Target inventory, not all M0 DDL.

| # | Table | Responsibility / fields |
|---|---|---|
| 1 | tenants | Tenant state (provisioning, active, suspended), identity, limits and retention config. |
| 2 | tenant_api_keys | Hashed/revocable tenant keys, metadata; no plaintext storage. |
| 3 | subjects | Tenant-owned execution identities, stable references. |
| 4 | agents | Definition metadata, state, latest version, source provenance. |
| 5 | agent_versions | Immutable numbered execution config, version refs, tool IDs, permissions, source version provenance. |
| 6 | credentials | Tenant/subject, provider/mechanism, encrypted secrets or secure reference, lifecycle/expiry. |
| 7 | mcp_servers | Tenant endpoint/transport/auth binding and discovery state/time; no duplicated catalogue. |
| 8 | instruction_policies | Tenant/platform instruction policy config; resolve execution-facing instructions, enforce current security policy. |
| 9 | sessions | Subject, pinned graph, entry/last active node, continuation policy, status, active_run_id, paused_by_run_id, next_run_sequence. |
| 10 | runs | Request/response, nullable session/sequence, entry/final node, standalone graph, input/output, incremental runtime_context on successful session runs, status, source, workflow/task refs, submission idempotency, execution options, error/times. |
| 11 | run_attempts | Run/attempt identity/ordinal, El Capitan identity/fence correlation, status, usage, error/times. |
| 12 | agent_invocations | Attempt, parent invocation and delegated tool linkage, node/version nullable inline, entry/delegation, status, input/output/error/times. |
| 13 | tool_invocations | Agent invocation, nullable tool ID for native/agent tool, native call ref, kind/name/server, args/result, effective retry safety, stable operation ID, status/error/times. |
| 14 | run_events | Canonical ordered events, run/sequence unique, tenant/attempt, type/payload/time. |
| 15 | raw_run_events | Native events, attempt/sequence unique, tenant/runtime/type, redacted payload/time, independent retention. |
| 16 | dispatch_outbox | API-originated eligibility/dispatch, run/tenant, status/attempts/due time, reservation expiry/identity, last error/times. |
| 17 | tools | Stable tenant tool ID, MCP/built-in, server ref, name/description/schema, availability/retry safety/idempotency attestation/timestamps. |
| 18 | model_invocations | Attempt, owning agent invocation, model and response reference, bounded input/output, nullable usage, status/error/times. |
| 19 | mcp_egress_origins | Operator-managed exact MCP origins, enabled state/timestamps. No tenant ownership. |
| 20 | tenant_mappings | Customer tenant to external product tenant, status, non-secret configuration, encrypted credentials, revision/timestamps. |
| 21 | operator_api_keys | Hashed/revocable deployment operator keys, label/expiry. No tenant ownership. |
| 22 | tenant_provisionings | Idempotency key of one provisioning request, reserved tenant, keyed request hash, initial key ID, completion time. |

Enforce tenant-aware FKs, uniqueness for session sequence, external task identity, request idempotency, version, tool identity, import provenance. Entry node can be unset before queued run admission, fixed before first execution and across retries. Use actual runtime/provider correlation IDs scoped appropriately. Usage includes failed attempts; don't double-count inclusive parent totals and children. Individual model calls only when observable; else aggregate attempt usage. Cost estimates not billing.

No messages table; UI gets sessions + ordered run input/output, canonical event timeline/SSE, invocations for drilldown, authorized raw events for debugging. No snapshots or AgenticVerse artifacts table.

## 5. Run lifecycle and durability

One asynchronous path. POST /v1/sessions pins graph, no workflow or model execution. POST /v1/runs executes standalone or session-bound. Client-side sync/wait/stream convenience, GET /v1/runs/:id/events SSE with sequence replay; no webhooks V1. Disconnect doesn't cancel.

Standalone API admission creates the outbox with the run. For a session turn the coordinator creates the outbox when it reserves the slot. Both submit execute v1 with the stable run ID as the idempotency key. External tasks use the same tenant task type. Version 2 adds the explicit session input and one default suspension for admission. A waiting task releases its worker. The coordinator checks the exact persisted wait and reserves the slot before resuming. The same task continues after resume.

Runs move through QUEUED, RUNNING and RETRYING to SUCCEEDED or FAILED. Attempts end as SUCCEEDED, FAILED or ABANDONED. Lock session before run and attempt or outbox. Admission fixes the entry and reserves a single durable slot. Retries retain it. Success advances the controlling node. Terminal failure of the active run pauses the session. Failure before admission affects only the queued turn. Confirmed engine success without a committed result fails a standalone or session run under the same rules and retains the engine observation. Explicit resume reopens FIFO admission without retrying a failed turn.

El Capitan owns retry scheduling, backoff and lease authority. AgenticVerse owns fenced domain writes, recovery context and committed results. Persist run/attempt/session pointer/final node/terminal event consistently before reporting success. Duplicate task delivery returns prior output, never re-executes succeeded run. Reconcile exhausted, permanently failed or cancelled tasks into run state. A reassigned worker inspects previous invocations. It distinguishes known outcomes from uncertainty and gives the model a bounded recovery context. Previous attempts count toward runtime budgets. Tenant quotas are deferred.

## 6. Adapter, state and event contract

Minimal adapter interface: execute(request, context): Promise<RuntimeResult>. Request has typed graph/entry/input/committed state/limits/context. Shared services handle recording, managed tool execution and cancellation. Standalone results include output and final controlling node. SDKs own their reasoning loops and native delegation. Runtime adapters own serialization and validation of their continuation format. Reject unsupported critical configuration; record actual events only.

Managed tool execution awaits authorization/credential/budget checks and intent persistence, executes external effect, persists outcome, returns to SDK. Observation hooks are not execution gates. Correlate nested agent runs and originating tool/model calls. An interrupted external effect remains unknown until independently verified.

Redacted raw native events separately in raw_run_events, attempt-scoped, batches, best-effort up to 256 per attempt; canonical normalization may be many-to-one. Canonical lifecycle events persisted immediately, batch text deltas (~100–200 ms configurable), flush before subsequent lifecycle, persist before streaming. M3 uses bounded PostgreSQL polling and sequence replay. LISTEN/NOTIFY could provide future wake hints. Per-run ordering/fence checks and no silent cursor gaps. No Redis/Kafka requirement in V1.

Each successful session run owns one immutable contribution in runs.runtime_context. The worker reads all earlier successful contributions in order and restores the root dialogue with the original new input and any same-run recovery facts. Child history stays in its invocation records. A complete request must fit the supported limits before dispatch. Compaction is deferred. UI history comes from run input and output. The admission checkpoint carries only session and run identity.

## 7. APIs (versioned contract direction)

- Sessions: POST/list/get, ordered runs, resume after active failure.
- Runs: POST/get/events SSE/cancel/attempts, authorized inspection. Client SDK create-and-wait/stream convenience. Earlier examples used both agent_id and agent selector; standardize one typed shape in implementation rather than synonyms.
- Agents: POST/list/get/PATCH descriptive metadata, POST/GET versions, GET specific version. Global GET list/details, implicit import, POST tenant agent upgrade.
- MCP servers: POST/list/get/PATCH, list tools, explicit refresh. First-class ID in tool listing; management/permissions as needed. Credential endpoints do not return secret values. Tenant key authentication and trusted tenant/subject context. Bounded cursor pagination, consistent errors, idempotent relevant mutations; no endpoints purely for symmetry.
- REST/JSON and SSE, supported public service APIs/SDK for integration; no speculative new transport.

## 8. Retention and observability

Raw diagnostic trail default 7 days tenant-configurable (initial assumption, not benchmark). Canonical events and invocations retained with run/session. Agent versions stay while referenced; completed outbox short retention, state while needed for continuation. Coordinator bounded periodic cleanup; Artifact Store owns artifact retention with coordinated references. Configurable model input/output retention and redaction; authorized inspection. Pino/metrics/traces, no high-cardinality run ID metric labels. Measure throughput/latency/disk/WAL before partitioning or secondary analytical DB. No Kafka/ClickHouse upfront.

## 9. Explicitly deferred

Webhooks, centrally managed sandbox, cross-runtime handoffs, separately scheduled child agent tasks, mid-run human input/OAuth consent, independent evaluation product, scoped API keys, tool versioning and periodic discovery, tool change notification bus, automated memory consolidation, full usage analytics/warehouse. No UI or speculative SDK/code generation in M0.

## 10. Reference repositories and evidence

Reviewed GitHub default branches on 19 Dec 2026 (source inspection, not runtime test or vendored source):
- [Cortex AGENTS.md](https://github.com/vsinghania/cortex/blob/main/AGENTS.md), [patterns](https://github.com/vsinghania/cortex/blob/main/docs/patterns.md)
- [Cortex agent service](https://github.com/vsinghania/cortex/blob/main/src/agent_svc/agent_svc.ts), [controller](https://github.com/vsinghania/cortex/blob/main/src/web-server/agent/agent.controller.ts), [validation middleware](https://github.com/vsinghania/cortex/blob/main/src/common/middlewares/validate.ts), [logger](https://github.com/vsinghania/cortex/blob/main/src/common/logger.ts)
- [El Capitan root AGENTS.md](https://github.com/vsinghania/el-capitan/blob/main/AGENTS.md), [TypeScript SDK AGENTS.md](https://github.com/vsinghania/el-capitan/blob/main/sdk/typescript/AGENTS.md)
- [SDK README](https://github.com/vsinghania/el-capitan/blob/main/sdk/typescript/README.md), [package](https://github.com/vsinghania/el-capitan/blob/main/sdk/typescript/package.json), [tsconfig](https://github.com/vsinghania/el-capitan/blob/main/sdk/typescript/tsconfig.json), [public exports](https://github.com/vsinghania/el-capitan/blob/main/sdk/typescript/src/index.ts)

Apply lessons, not copied complexity. Cortex patterns identifies duplicate validators discarding parsed transforms, mixed lifecycle and lazy singleton registries; use one validation path and explicit injection. El Capitan SDK emphasizes narrow operations, strict types, short callbacks, exact wire contracts and ownership. Currently documents worker instance single tenant, success/suspend outcomes, PermanentTaskError, checkpoint revisions and exact suspension ID resume. Validate integration against pinned released package or reproducible tarball, not main-branch assumptions.
