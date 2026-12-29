# AgenticVerse

An independently usable, multi-tenant agent runtime for durable AI execution. Define agents and tools, execute standalone runs or multi-turn sessions, and inspect their durable state. AgenticVerse delegates task scheduling, leases, retry policy and backoff to [El Capitan](https://github.com/vsinghania/el-capitan).

[![CI](https://github.com/vsinghania/agentic-verse/actions/workflows/ci.yml/badge.svg)](https://github.com/vsinghania/agentic-verse/actions/workflows/ci.yml) [![Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

## Why AgenticVerse?

- **Versioned agents:** reusable registered and inline agents, immutable versions, pinned transitive agent graphs and instruction policies.
- **Durable execution:** submit asynchronous runs through HTTP or as El Capitan task/workflow nodes. Persist attempts, recover from interrupted work and replay committed results without re-executing successful runs.
- **Sessions:** explicit conversation sessions, a pinned agent graph, ordered turns, one active run per session, and pause/resume after terminal failure.
- **Managed reasoning and tools:** OpenAI Agents SDK, same-runtime agent-as-tool delegation, structured outputs, MCP catalogues, tenant- and subject-scoped credentials and authorization, and cumulative execution limits.
- **Inspection:** canonical run events and server-sent events (SSE), agent/model/tool invocation records, model usage, bounded raw diagnostics, health/readiness, structured logs and optional OpenTelemetry traces.

## Architecture

```mermaid
flowchart LR
    Client["HTTP clients"] -->|"Tenant-authenticated REST / SSE"| API["AgenticVerse API"]
    API --> DB[("AgenticVerse PostgreSQL")]
    Coordinator["AgenticVerse coordinator"] <--> DB
    Coordinator -->|"Submit / reconcile / resume"| Engine["El Capitan"]
    Engine -->|"Tenant-scoped notifications"| Broker["RabbitMQ"]
    Broker --> Worker["AgenticVerse worker"]
    Worker -->|"Claim / renew / complete"| Engine
    Worker <--> DB
    Worker --> Model["OpenAI Agents SDK"]
    Worker --> MCP["Authorized MCP tools"]
```

The API, coordinator and worker are separate process roles in one TypeScript repository. AgenticVerse owns agent definitions, version pinning, permissions, run and session state, invocation history and committed results. El Capitan owns durable task/workflow scheduling and execution authority. Its workers consume AgenticVerse's registered execute task definitions directly; there is no intermediary integration worker or shared database.

TypeScript on Node.js 22, Express, PostgreSQL and Drizzle ORM, Zod, Pino, OpenTelemetry, the El Capitan TypeScript SDK and the OpenAI Agents SDK.

## Quick start

With Docker, Compose v2 and Make, from a clean checkout:

```sh
make env
make up
```

```sh
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
```

This starts PostgreSQL, the API, the coordinator and the worker in containers, without a tenant or a model key. The [local deployment guide](docs/local_deployment.md) covers settings, data, operator commands and the current limit on connecting El Capitan to the containers. To run the processes on the host, see [local development](docs/local_development.md).

For a complete local execution, follow the [standalone run and session quickstart](docs/quickstart.md). It provisions one customer tenant over HTTP, starts the coordinator and worker with El Capitan v0.5.0 (schema 15) and its TypeScript SDK 0.5.0, and submits real runs. A real model call requires your own OpenAI API key and may incur provider charges.

## Documentation

| Guide | Contents |
| --- | --- |
| [Quickstart](docs/quickstart.md) | Local setup, standalone run and session turns |
| [Architecture](docs/architecture.md) | Ownership, process roles, execution and storage contracts |
| [Local deployment](docs/local_deployment.md) | The full stack in Docker Compose, shared network, operator commands and reset |
| [Local development](docs/local_development.md) | Configuration, migrations, testing and shutdown |
| [Control plane](docs/m1_control_plane.md) | Agents, versions, credentials, MCP origins, tools and API routes |
| [Tenant administration](docs/tenant_administration.md) | Operator keys, provisioning, suspending and recovering tenants, and the `/v1/admin` routes |
| [Tenant mappings](docs/tenant_mappings.md) | How tenants are connected to El Capitan, capacity, rotation, disabling and the `tenant-mapping` command |
| [Execution foundation](docs/m2_execution.md) | El Capitan provisioning, task identity, reconciliation and inspection |
| [OpenAI runtime](docs/m3_execution.md) | Managed model/tool calls, delegation, recovery and run limits |
| [Sessions](docs/m4_sessions.md) | FIFO admission, continuation, pause/resume and suspension |
| [Roadmap](docs/plan.md) | Implemented milestones and deferred work |

## Project status

Early-stage engineering preview, checkpointed through M4: control plane, standalone execution, OpenAI Agents runtime and sessions are implemented. Codex, cross-runtime handoffs, shared artifact and context integrations, user-requested cancellation and production retention/scale hardening are deferred.

The repository is verified with deterministic model fixtures, PostgreSQL integration tests and an opt-in test suite using the real El Capitan engine and RabbitMQ. Live model smoke tests are opt-in. See the [M4 verification notes](docs/m4_sessions.md#verification). Do not assume exactly-once external model or tool effects: a failed or interrupted invocation may have taken effect, and retry safety depends on the tool and its idempotency contract.

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md), the [code of conduct](CODE_OF_CONDUCT.md) and [SECURITY.md](SECURITY.md) for private vulnerability reporting.

AgenticVerse is licensed under the [Apache License 2.0](LICENSE).
