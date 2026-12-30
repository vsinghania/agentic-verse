# Local development

Use Node 22.24.0 from `.nvmrc` with npm 10 or newer. AgenticVerse supports Node 22.12 through the end of the Node 22 release line. This guide runs the processes on the host and only PostgreSQL 18.7 in Docker, on loopback with a named data volume. To run everything in containers, see [local deployment](local_deployment.md). The API starts with only its database configuration and local npm dependencies.

## Start the API

```sh
make env infra-up
npm ci
npm run db:migrate
npm run dev
```

`make env` creates `.env` with a new encryption key and keeps an existing file. `make infra-up` waits for the PostgreSQL health check. Change `POSTGRES_PORT` and the port in `DATABASE_URL` together if the default port is in use. The example values are for local development.

Both guides use the same database volume. `make up` replaces the PostgreSQL container with one that has no host port, and `make infra-up` publishes the port again.

```sh
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
```

The liveness response is `{"status":"ok"}`. Readiness returns `{"status":"ready"}` after PostgreSQL answers `SELECT 1`, or HTTP 503 with `database_unavailable`. Apply migrations before starting an environment that needs the schema. Readiness measures database reachability.

Run `npm run build` followed by `npm start` for the compiled entrypoint. The API, migration CLI and integration tests load `.env` through `dotenv` at startup. By default, exported environment values take precedence.

## Configuration

| Setting | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Required | PostgreSQL URL with a host and database name. Percent-encode special characters in credentials. |
| `HOST` | `127.0.0.1` | Address to bind. |
| `PORT` | `3000` | HTTP port from 0 to 65535. Set 0 to have the OS select a port. |
| `NODE_ENV` | `development` | `development`, `test`, or `production`. |
| `LOG_LEVEL` | `info` | Pino level, including `silent`. |
| `DB_POOL_MAX` | `5` | Pool connection limit from 1 to 50. |
| `DB_CONNECT_TIMEOUT_MS` | `1000` | Pool wait and connection establishment limit from 1 to 10000 ms. |
| `DB_QUERY_TIMEOUT_MS` | `1000` | Readiness client wait and PostgreSQL statement limit from 1 to 10000 ms. |
| `TENANT_MAPPING_REFRESH_MS` | `5000` | How often the coordinator and worker reread the [tenant mappings](tenant_mappings.md), from 100 to 60000 ms. |
| `EL_CAPITAN_ALLOWED_ENDPOINTS` | Empty | API only. Up to 16 El Capitan base URLs, separated by commas, that [provisioning](tenant_administration.md#provision-a-tenant) and [credential refresh](tenant_mappings.md#rotate-or-refresh-credentials) may use. Both are off over HTTP while empty. |
| `EL_CAPITAN_ENDPOINT` | Unset | El Capitan base URL that [provisioning](tenant_administration.md#default-endpoint) uses if the request names none. It must also be in `EL_CAPITAN_ALLOWED_ENDPOINTS`. `npm run el-capitan:provision` reads it too. |
| `ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT` | `false` | Permits plain HTTP and AMQP to El Capitan's two names on the [local Compose network](local_deployment.md#plain-http-and-amqp). Refused in production. Host processes do not need it. |
| `MCP_ALLOW_LOOPBACK` | `false` | Permits approved literal loopback MCP origins. Always off in production. |
| `MCP_DISCOVERY_TIMEOUT_MS` | `5000` | MCP discovery deadline from 100 to 10000 ms. |
| `MCP_TOOL_TIMEOUT_MS` | `10000` | Worker deadline for one MCP tool call from 100 to 60000 ms. |
| `OTEL_SERVICE_NAME` | `agenticverse` | OpenTelemetry service identity. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Unset | Trusted HTTP(S) OTLP trace endpoint, including its path. |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Total shutdown deadline from 1 to 60000 ms. |

Compose requires `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB` to initialize a new volume. The initial port mapping defaults to `55439`. A retained volume keeps its existing roles and databases across restarts.

SIGINT and SIGTERM stop accepting HTTP work, drain active requests, then close the database pool and flush tracing within the process deadline. Clean shutdown exits with status 0. Configuration errors, HTTP startup failures, cleanup failures and exceeded shutdown deadlines exit with status 1. The readiness client timeout limits how long the application waits. PostgreSQL applies its own statement timeout.

Use `docker compose stop` to stop the local database while retaining data and `make infra-up` to resume it.

## Control plane

The [M1 control-plane guide](m1_control_plane.md) covers the versioned tenant API, encryption, MCP origin approval and tool idempotency. MCP origins and per-tool settings live in PostgreSQL. A new database denies all MCP connections until an operator approves an origin. [Tenant administration](tenant_administration.md) covers operator keys and customer tenants. Test credentials are generated in memory. Integration tests use a local protocol fixture and never require a hosted MCP server.

## Execution

The API can register standalone runs and session turns with only PostgreSQL. See the [M4 guide](m4_sessions.md) for session routes and execute v2 setup. The coordinator and worker start without El Capitan mappings and pick them up once you [provision a tenant](tenant_administration.md#provision-a-tenant). See the [M2 execution guide](m2_execution.md) for role startup and security settings and the [M3 guide](m3_execution.md) for the current SDK, engine and timeout verification.

## HTTP tracing

The API uses the OpenTelemetry Node tracing SDK and W3C Trace Context. Initializing tracing before loading the Express application gives both tsx and compiled ESM the same request behavior. The Express tracing middleware emits method, matched route pattern when available, and response status. It excludes health probes, raw targets and query strings, all headers and bodies, and exception payloads. Pino correlates logs with active span IDs and retains the separate `X-Request-Id`. External MCP connections do not propagate trace context or baggage.

The OTLP exporter is inactive by default. To enable export, configure an endpoint such as `http://127.0.0.1:4318/v1/traces` for a collector you operate. Integration tests verify export against a local fixture. [OpenTelemetry JavaScript instrumentation](https://opentelemetry.io/docs/languages/js/instrumentation/)

## Migrations and tests

Generate a migration after changing the Drizzle schema, review the SQL and include the migration metadata in the change.

```sh
npm run db:generate -- --name=describe_change
npm run db:migrate
```

The migration command reads `DATABASE_URL` and records applied migrations. Invoke it explicitly in development, CI and deployment.

```sh
npm run typecheck
npm run build
npm test

TEST_DATABASE_URL=postgresql://agenticverse:local-development@127.0.0.1:55439/postgres npm run test:integration
```

Use a test server and a role with permission to create databases for `TEST_DATABASE_URL`. The suite creates isolated, randomly named databases, exercises a clean install and M0, M1, M3 and M4 upgrades and reapplication, and checks retained IDs and provenance. Ordinary HTTP tests use in-process app listeners. Focused subprocess tests cover startup, graceful and forced shutdown, and the compiled API. Run the build first to exercise the compiled API path. Failure cases use a separate local TCP endpoint that stalls connection establishment. Tests need no model credentials. The [M3 guide](m3_execution.md) describes the worker configuration, deterministic SDK and MCP tests, isolated El Capitan verification and opt-in provider smoke command.

`npm test` also compares the [Bruno collection](../api/bruno/README.md) with the routes and schemas. `npm run test:bruno` runs it with the Bruno CLI against a disposable API and needs the same `TEST_DATABASE_URL`. It is not part of CI.
