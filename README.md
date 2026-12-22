# AgenticVerse

AgenticVerse is a backend for agent execution and its control plane. M0 ships the API process, PostgreSQL connectivity and the initial tenant migration. The API exposes `GET /healthz` for liveness and `GET /readyz` for database reachability.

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

For the compiled server, run `npm run build` and `npm start`. See the [local development guide](docs/local_development.md) for configuration, tests, migrations and shutdown. The [architecture](docs/architecture.md) and [plan](docs/plan.md) cover external ownership and the gates for the tenant control plane and durable execution.
