# AgenticVerse — Agent Guidelines

Read [the architecture](docs/architecture.md), [implementation plan](docs/plan.md), and current milestone handoff before changing behavior. Keep roadmap and one-off task instructions out of this file. Record consequential choices in the architecture or an ADR; surface conflicts instead of silently changing adopted decisions.

## Architecture and ownership

- AgenticVerse owns agents, sessions, execution state, tool authorization and invocation records. El Capitan owns durable scheduling, leases, retries and backoff. Knowledge Park owns retrieval and long-term memory. The shared Artifact Store owns artifact bytes and metadata. Do not recreate those systems or access their databases directly.
- Organize business code by capability (src/agent/, src/run/, src/session/, src/tool/). Keep models, contracts, services and invariants in the owning capability. Use types/, repositories/ and adapters/ only when they have a concrete responsibility.
- Use lightweight Clean/Hexagonal layering: controller → service → repository or external adapter. Controllers own HTTP/DTO mapping, services own use cases and invariants, repositories own queries, transactions and persistence mapping, adapters own vendor SDK behavior. Infrastructure depends inward. Keep ORM rows, HTTP DTOs, SDK objects and domain values distinct when their semantics differ, without needless duplicate shapes.
- Place controllers under src/web-server/<feature>/, with common router composition and error middleware. Entrypoints assemble dependencies explicitly. API, coordinator and worker are separate process roles in one repo; add each role when its milestone requires it.
- Use interfaces for real dependency or ownership boundaries, e.g. AgentRepositoryInterface, RuntimeAdapter. Do not create an interface for every class. No generic base repositories, universal services, DI framework, service locator, reflection-heavy lifecycle, speculative meta-framework or plugin registry.
- Prefer instance-owned services, clients, pools and registries injected at composition time. Do not copy Cortex's lazy global singleton graph or request-time factory churn. A shared process logger is acceptable when initialized explicitly; never infer authorization from ambient logging context.
- Place shared technical infrastructure in narrowly named src/platform/ modules (config, database, logging, lifecycle as needed); narrow stateless utilities may live in src/lib/. Avoid catch-all common, utils, global types or ports packages. Use SDKs directly at their adapter boundary; avoid wrappers that only forward calls.
- Build, test, document and release independently. No required sibling repos, local absolute path dependencies, synchronized deployments or consuming-product configuration. Pin dependencies with a lockfile; use public, supported integration contracts.

## TypeScript coding conventions

Combine Cortex's TypeScript conventions with the El Capitan TypeScript SDK simplifications.

- Prefer cohesive classes and imperative code. Named handwritten production behavior belongs in instance or static methods; avoid loose/exported standalone functions. Narrow exceptions: framework/toolchain-required entrypoints, config/schema/decorator factories when needed, scripts and tests. Avoid utility classes with unrelated responsibilities.
- Apply single responsibility and a single level of abstraction. High-level methods show meaningful stages and decisions. Extract non-trivial validation, parsing, calculations, transformations, request construction, predicates, lifecycle stages and error classification into descriptive private methods of the owning class. Do not extract trivial expressions purely to reduce line count. No arbitrary method/file size limits.
- Prefer early returns, explicit loops for multi-stage transformations and straightforward branches. Use simple array operations when readable. Avoid dense map/filter/reduce chains, nested ternaries, currying, async IIFEs, functional composition and elaborate closures. Keep timer/event/framework callbacks short; delegate substantial work to named methods.
- Use minimal constructors and explicit static create(...) factories when they clarify construction or guarantee valid initialization. Private constructors when a factory enforces invariants. Synchronous construction stays synchronous. Network setup and background work belong in explicit lifecycle operations; never perform fallible I/O at import time.
- CamelCase methods describing operation and object: resolveAgentGraph, reserveNextSessionRun, commitRunOutcome. Distinguish find from require, read from mutation, validation from transformation. Preserve conventional create/start/run/close and SDK-required names. Rename contracts, implementations, callers, tests, scripts and docs together.
- PascalCase classes/interfaces/types; snake_case variables, parameters, properties, JSON fields and filenames; UPPER_SNAKE_CASE constants. Preserve external SDK/protocol names only at boundaries and map explicitly. Name files xyz.types.ts, xyz_interface.ts, xyz_service.ts, xyz_repository.ts, xyz.controller.ts when role suffix clarifies ownership. Use type imports and .js extensions in relative ESM imports.
- Two-space indentation, semicolons, single quotes, explicit braces and multiline bodies for branches/loops; one property per line for substantial multiline objects/types, one parameter/argument per line for substantial multiline calls/declarations. Keep small expressions compact. Separate logical stages with blank lines. No packed unrelated statements.
- Strict TypeScript: strict, exactOptionalPropertyTypes, noUncheckedIndexedAccess, verbatimModuleSyntax, NodeNext ESM. Prefer specific types, discriminated unions and short typed input objects over boolean flags and untyped bags. Use unknown at untrusted boundaries and narrow it. Any only for unavoidable interop with a reason. No unsafe assertions to silence compiler errors.
- Explicit units: timeout_ms, MAX_PAYLOAD_BYTES, Time.secondsToMs(5). Consistent AbortSignal/AbortController names with scope and _signal/_controller suffix (execution_signal, shutdown_signal); signal when unambiguous or SDK-required. Prefer narrow utility wrappers only when they centralize real policy/isolation. Use native Node APIs directly for obvious one-off operations.
- Prefer async/await and try/catch/finally, cleanup near acquisition. Narrow Promise patterns acceptable for synchronous assignment, coordination, cancellation or deliberate scheduling. Assign a named async helper rather than an IIFE. No unowned fire-and-forget work.
- Comments explain why, especially ownership, invariants, side effects, retry/cancellation and surprising SDK behavior, not obvious code.

## Validation, errors and persistence

- Zod at untrusted boundaries (config, HTTP, task inputs, SDK responses, persisted JSON when needed). Parse once and use parsed values including transforms/defaults; no duplicate validation decorator and middleware. Typed internal values; authoritative domain invariants apply regardless of entry point.
- Small consistent error taxonomy (invalid input, unauthenticated, forbidden, not found, conflict, transient/permanent failure, interrupted). Centralize HTTP translation and stable machine-readable codes. Preserve cause internally; no stack traces, secrets, error-string matching, or swallowed correctness failures.
- Repository operations express business/persistence guarantees. Keep Drizzle and pg in repository/database adapters. Explicit versioned migrations and committed migration metadata, never automatic schema mutation at application startup. Columns/constraints for ownership, identities, status/ordering; JSONB for genuinely variable data. No generic EAV table.
- Tenant ID from authenticated context. Every tenant-owned read/write scoped by tenant; validate cross-resource ownership and use tenant-aware foreign keys/unique constraints where appropriate. Subject ID is an identity attribute, not authentication proof. Never copy credentials into agent graphs, public responses, fixtures, or event/log payloads.
- Use short atomic transactions for related changes. Never hold row locks, transactions or DB connections across LLM, MCP, Artifact Store or El Capitan calls. Keep transaction ownership clear; no cross-system atomicity assumptions. Do not use in-memory state as source of truth.
- Store only necessary data. Large payloads may use shared Artifact Store references; no direct S3 dependency. Separate raw and canonical events; redact sensitive information and honor retention.

## Durable execution and concurrency

- El Capitan schedules/retries agenticverse.execute. Don't implement independent distributed scheduling, lease or RabbitMQ mechanisms in AgenticVerse. Use public SDK; don't invent capabilities or bypass exact JSON, bigint, cancellation and replay semantics.
- Domain admission, session FIFO, transitions and attempt fencing must be explicit. Atomically reserve eligibility; retries retain the session slot. Check current attempt identity for ownership-sensitive writes; replaced workers cannot overwrite newer state. Commit successful run/attempt, session state/active node and terminal event consistently.
- At-least-once delivery. Submission deduplication, dispatch idempotency, result commitment and external effects are distinct guarantees. Persist successful result before reporting task success; duplicate delivery returns stored result, not another agent execution. Never claim arbitrary external effects are exactly-once.
- Treat uncertain and non-idempotent effects conservatively, including completed effects a new reasoning loop might repeat. Managed tool wrappers must authorize and persist intent before dispatch. Observational SDK hooks are not authorization gates. Missing SDK visibility is a limit, not permission to fabricate records or enforcement.
- Don't mutate committed runtime state in place; isolate attempt state and commit only on successful run. Test actual cross-worker restoration before claiming portability.
- Bound concurrency, queues, timeouts, budgets, and payloads. Every timer/background task has an owner, error handling and shutdown path. Use monotonic time for elapsed durations; DB time for DB ownership decisions. Avoid CPU work blocking lease/heartbeat handling on Node's event loop.
- Persist canonical events before SSE; notifications are wake-up hints, not durable logs. Respect per-run ordering, batch text deltas and replay committed events. Disconnect is not cancellation.
- Test cancellation, recovery, ownership races and cleanup with real integration tests as behavior is introduced.

## Logging and testing

- Use Pino and one structured HTTP request envelope (e.g. pino-http). Snake_case fields, concise past-tense messages, explicit units and correlation. info for lifecycle/operation summaries, debug for detail, warn for recoverable anomalies, error with err for failures. Log at owning boundary, not every layer.
- Never log authorization headers, credentials, full prompts, tool arguments/results or model payloads by default. Explicit diagnostic payload policy and redaction. Avoid expensive per-log stack crawling and high-cardinality IDs in metric labels. No console logging except last-resort startup fallback.
- Unit-test domain decisions and meaningful seams; avoid mocks that reproduce implementation. Prefer node:test with TypeScript service tests and real PostgreSQL integration tests for constraints, transactions, ordering, concurrent claims, restart/recovery. Tests deterministic; use synchronization or bounded polling instead of arbitrary sleeps.
- Test tenant isolation, malformed inputs, credential redaction, cancellation, duplicate delivery, unsafe retries and partial failures incrementally. Paid model calls/live integration tests opt-in.
- Run npm ci, npm run typecheck, npm run build, npm test and documented integration/format checks appropriate to the change. Do not delete retained data/volumes as routine verification. Report actual checks as passed, failed or not run, with reasons; source review is not runtime proof.

## Change discipline

- Stay within milestone. Build smallest working vertical slice, then refactor concrete duplication. No speculative generated clients, generic abstraction layers, empty modules, excessive dependencies or framework churn.
- Align tests, docs, example config and migrations. Record consequential changes and preserve execution guarantees when refactoring. Prefer straightforward diffs and explicit failure modes.
- One-line imperative commit subject, ideally ≤72 characters, no body. Prefer type(scope): summary; types feat, fix, refactor, docs, test, chore, build, ci, perf, revert.
