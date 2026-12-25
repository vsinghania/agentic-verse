# AgenticVerse

AgenticVerse runs multi-tenant agents in standalone runs and explicit sessions with El Capitan scheduling and the OpenAI Agents SDK. The `/v1` API manages tenant keys, credentials, instruction policies, MCP server and tool catalogues, and versioned agents. The internal graph resolver pins agent versions and imports portable global definitions. The worker supports managed MCP tools, delegation, structured output and recovery from durable invocation history.

## Run locally

Use Node 22.24.0 from `.nvmrc`, npm 10 or newer, and Docker with Compose v2 or newer.

```sh
cp .env.example .env
docker compose up -d --wait
npm ci
npm run db:migrate
npm run dev
```

```sh
curl -fsS http://127.0.0.1:3000/healthz
curl -fsS http://127.0.0.1:3000/readyz
```

For the compiled server, run `npm run build` and `npm start`. See the [local development guide](docs/local_development.md) for configuration, tests, migrations and shutdown. See the [M1 control-plane guide](docs/m1_control_plane.md) for provisioning and API examples. See the [M2 execution guide](docs/m2_execution.md) and [M3 runtime guide](docs/m3_execution.md) for coordinator and worker setup. The [M4 session guide](docs/m4_sessions.md) covers FIFO admission, conversation continuity and the El Capitan deadline gate. The [architecture](docs/architecture.md) and [plan](docs/plan.md) cover external ownership and the gates for the tenant control plane and durable execution.
