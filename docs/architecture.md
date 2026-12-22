# AgenticVerse architecture

AgenticVerse owns agents, sessions, execution state, tool authorization and invocation records. El Capitan owns durable scheduling, leases, retries and backoff. Knowledge Park owns retrieval and long-term memory. The shared Artifact Store owns artifact bytes and metadata. Integrations use public, versioned contracts. Each project builds and releases independently and owns its data.

## Application boundaries

AgenticVerse is one native ESM TypeScript application with separate API, coordinator and worker process roles as the milestones introduce them. The API uses REST and JSON. Execution streaming will use SSE over committed canonical events. Express controllers map HTTP requests and responses. Capability services own use cases and invariants. Repositories and adapters own PostgreSQL queries and external SDK calls, respectively.

AgenticVerse uses PostgreSQL and Drizzle. Schema changes run through explicit, source-controlled migrations outside process startup. Future tenant-owned reads and writes use authenticated tenant context. Short transactions enforce ownership and update related state together. External calls run outside these transactions.

## M0 foundation

M0 implements the API process and owns one PostgreSQL 18 database. The initial `tenants` migration establishes UUID identity, a nonempty name, active or disabled status, JSON policy defaults and timestamps. Tenant names can repeat. Tenant provisioning, authorization and the full tenant contract begin in M1.

The server composes a logger, bounded database pool and Express app at startup. It can listen while PostgreSQL is unavailable. Liveness checks the process. Readiness executes a bounded `SELECT 1` against PostgreSQL and reports reachability. Deployments apply migrations as a separate step before serving traffic. Simultaneous readiness requests share the pending query to avoid a pool wait queue from probes.

HTTP completion logs carry a generated request ID, method, status and elapsed time. The API emits stable error codes and fixed messages. Log serializers omit request headers, URLs, bodies and response headers, and reduce errors to their type and a machine code where available. Shutdown drains HTTP before closing the pool. The process enforces an overall shutdown deadline.

## Execution architecture

El Capitan schedules the `agenticverse.execute` task. AgenticVerse owns admission, session FIFO and attempt fencing. A successful execution commits the run outcome, session state and terminal event together before acknowledging success. A duplicate delivery of a successful run returns the committed result. Managed tools require authorization and persisted intent before dispatch. Effects with uncertain outcomes require explicit handling before a retry can proceed.

The OpenAI Agents and Codex runtime adapters will isolate attempt state and expose capabilities based on what the SDKs can actually guarantee. Canonical events are persisted before streaming. Notifications only wake readers, and disconnecting an SSE client leaves the run active.

See the [implementation plan](plan.md) for milestone gates.
