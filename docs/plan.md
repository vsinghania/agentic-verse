# AgenticVerse implementation plan

## M0 Foundation

Run a standalone API process on Node 22 with Express 5, PostgreSQL 18, Drizzle, Zod and Pino. The first migration creates the minimal tenant table. The process exposes `/healthz` and `/readyz` and handles startup failure, termination signals and bounded shutdown.

Acceptance requires a clean dependency install, typecheck, production build, fast tests and real PostgreSQL integration tests. Integration tests apply and reapply the first migration on an isolated database, assert its constraints and defaults, and verify readiness, unavailability and service restart. The [local development guide](local_development.md) covers the commands and the [architecture](architecture.md) records ownership and design decisions.

## M1 Tenant control plane

Extend the initial tenant schema and define provisioning, tenant-scoped authentication and subject lifecycle. Establish tenant-aware keys and the relevant isolation tests when implementing tenant-owned resources.

## M2 Durable execution

Introduce the coordinator and worker roles when wiring El Capitan scheduling. Confirm the public TypeScript SDK and pin a reproducible release or build. Verify the documented single-tenant worker instance contract, cancellation, suspend and resume behavior, and exact JSON and numeric encoding before depending on those capabilities. Exercise real duplicate delivery, attempt fencing and cross-worker state restoration before claiming recovery guarantees.

Later increments add the remaining agent, session, run, event and tool capabilities, runtime adapters and managed tool authorization, SSE replay, and the Knowledge Park and shared Artifact Store integrations.
