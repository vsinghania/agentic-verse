# AgenticVerse

AgenticVerse provides the M1 control plane for a multi-tenant agent runtime. The `/v1` API manages tenant keys, credentials, instruction policies, MCP server and tool catalogues, and versioned agents. The internal graph resolver pins agent versions and imports portable global definitions. Agent execution is a later milestone.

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

For the compiled server, run `npm run build` and `npm start`. See the [local development guide](docs/local_development.md) for configuration, tests, migrations and shutdown. See the [M1 control-plane guide](docs/m1_control_plane.md) for provisioning and API examples. The [architecture](docs/architecture.md) and [plan](docs/plan.md) cover external ownership and the gates for the tenant control plane and durable execution.
