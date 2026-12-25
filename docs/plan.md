# AgenticVerse — implementation plan

This is the roadmap, not a request to implement all milestones at once. Read the current milestone handoff and root AGENTS.md.

| Milestone | Scope / exit evidence |
|---|---|
| M0 — Foundation | Independent Node/TypeScript service, validated config, Pino, explicit PostgreSQL/Drizzle migrations, runnable health/readiness, local dev and CI. Minimal tenant schema proves migration path. |
| M1 — Control plane | Tenant API keys/subjects/credentials, instruction policies, first-class tools, MCP registration/explicit refresh, local/global agents and immutable versions. Implicit import, explicit upgrade; tenant isolation and graph validation. |
| M2 — Execution foundation | Short transaction scopes, runs/attempts, coordinator/outbox, standalone El Capitan task submission, result idempotency, and a deterministic runtime injected in tests. Canonical/raw event infrastructure incrementally. Prove El Capitan identity and tenancy contracts before wiring. |
| M3 — OpenAI Agents runtime | OpenAI Agents SDK, same-runtime delegation, managed MCP tools, structured output, fenced invocation history, bounded recovery and tool-specific idempotency, cumulative limits and committed SSE replay. Overall timeout uses El Capitan SDK 0.2.0 and engine schema 12. Native handoffs are parked. |
| M4 — Sessions | Graph pinning, incremental conversation history, entry vs last-active policy, FIFO admission, pause after active failure, El Capitan durable admission wait, recovery and isolation across workers. |
| M5 — Codex runtime | Thread/sandbox lifecycle, cross-worker restoration, capability validation, observable native tools, cross-runtime agent-as-tool delegation. No cross-runtime handoff or separately scheduled child in V1. |
| M6 — Shared integrations | Knowledge Park hybrid retrieval and explicit memory writes, shared Artifact Store, MCP OAuth connection/refresh before execution. Narrow contracts where other products aren't ready; label fakes honestly. |
| M7 — Production hardening | Sustained load, retention/cleanup, reconciliation, failure injection, telemetry, deployment/release docs. Recovery, isolation and validation tested incrementally before M7. |

Milestones are not mandated separate PRs. Build an end-to-end standalone path first. Do not create all schemas, empty endpoints or adapter skeletons before they are needed.

## M0 implementation and verification

M0 established the API foundation. The [architecture baseline](architecture.md#implemented-in-m0) summarizes the API and minimal tenant schema available today. The [local development guide](local_development.md) covers startup, migrations and test commands.

On Node 22.24.0 and PostgreSQL 18.7, GitHub Actions passed a clean install, TypeScript typecheck, production build, seven fast tests and three integration tests. The integration tests verify explicit migration and safe reapplication, tenant constraints and defaults, persistence across API restart, readiness failure on a stalled connection and the shutdown deadline. Local smoke tests verified both start commands, liveness, readiness, dotenv loading and precedence for exported settings. [M0 CI run](https://github.com/vsinghania/agentic-verse/actions/runs/51072710124)

## M1 implementation and verification

M1 implements the nine-table control plane and the internal graph resolver. The [control-plane guide](m1_control_plane.md) documents tenant provisioning, credentials, discovery, graph selection and the HTTP contract.

The M1 verification suite covers clean installation, upgrades from M0 and initial M1, migration reapplication, tenant isolation, paginated SDK discovery, stale refresh races, concurrent publication and import, compiled startup and graceful shutdown, and trace isolation and exporter redaction. The unit suite also checks dependency boundaries across production TypeScript. See the [M1 pull request](https://github.com/vsinghania/agentic-verse/pull/2) for exact-head CI and local test results.

## M2 implementation and verification

The [M2 execution guide](m2_execution.md) covers standalone admission, the pinned SDK and execute definition, the coordinator and worker, and the test gate. API-originated runs submit one standalone task. Workers accept the first valid task association and fence subsequent writes using the durable attempt record. Production provider execution starts in later milestones.

## M3 implementation and verification

The [execution guide](m3_execution.md) covers the worker, SDK evidence, migration, API and limits. The isolated El Capitan suite verified overall deadlines, replay, cancellation and terminal reconciliation with SDK 0.2.0 and engine schema 12. The execute v1 definition retains its original defaults.

## M4 implementation and verification

The [session guide](m4_sessions.md) covers explicit creation, per-run context, FIFO, pause and resume, and immutable v1 and v2 routing. The real engine suite checks suspension, exact resume, acknowledgment, recovery and expiry. The remaining gate requires an independently updated El Capitan engine that excludes committed suspension from the overall timeout. Run the companion test before enabling timed external session waits.

## Early integration risk checks

- El Capitan: validate idempotent submission, stable task/attempt/fence identity, permanent failure, exact suspension/resume, cancellation and tenant-specific worker credentials. Current SDK supports one authenticated tenant per worker instance. Determine mapping/provisioning and bounded instance ownership before claiming one deployment supports arbitrary tenants.
- Codex: prove durable thread data/workspace restoration and attempt isolation, not merely thread ID persistence. SDK-native tool/model telemetry may differ; do not promise unsupported guarantees.
- OpenAI Agents: validate nested-run correlation, hook ordering, model-call visibility and awaited managed tool interception against pinned SDK.
- Shared products: independently released contracts, verified caller context and artifact IDs, not shared tables or unverified versions.
