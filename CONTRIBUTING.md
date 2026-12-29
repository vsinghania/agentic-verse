# Contributing to AgenticVerse

Follow the [code of conduct](CODE_OF_CONDUCT.md). Report suspected
vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Develop locally

Install the Node.js version in [.nvmrc](.nvmrc), npm 10 or later and Docker
with Compose v2. Follow the [local development guide](docs/local_development.md)
and [quickstart](docs/quickstart.md). The architecture and code conventions are
documented in [AGENTS.md](AGENTS.md) and [docs/architecture.md](docs/architecture.md).

Use capability-oriented modules and explicit controller, service, repository
and adapter boundaries. Keep scheduling and retry authority in El Capitan.
Open an issue to discuss consequential API, schema, security or architecture
changes before implementing them.

## Verify changes

From a clean checkout:

```sh
npm ci
npm run typecheck
npm run build
npm test
```

Run PostgreSQL integration tests with an isolated test server and a role
allowed to create databases:

```sh
make env infra-up
TEST_DATABASE_URL=postgresql://agenticverse:local-development@127.0.0.1:55439/postgres npm run test:integration
```

After changing the Dockerfile, a Compose file or the Makefile, run
`npm run test:compose`. It uses an isolated project and is not part of CI.

After changing a route, a request schema or the [Bruno collection](api/bruno/README.md),
run `npm run test:bruno` with the same `TEST_DATABASE_URL`. It is not part of CI.

For execution, fencing, dispatch, recovery or session changes, run the
[real El Capitan suite](docs/m4_sessions.md#verification) on isolated
infrastructure. The integration suites use controlled model fixtures; do not
require a paid provider key in CI. Live model tests are opt-in only.

Use `npm audit --audit-level=high` to check runtime and development
dependencies. For a secret scan, use a trusted Gitleaks installation with
redacted output from a checkout containing the relevant branch history:

```sh
gitleaks dir --redact=100 --no-banner
gitleaks git --redact=100 --no-banner --log-opts='--all --full-history -m'
```

Never include real secrets or production data in fixtures or reports. Do not
delete retained databases or volumes as a routine verification step.

## Pull requests

- Keep changes focused and include regression tests for changed behaviour.
- Document changes to API contracts, configuration, persisted state, migrations
  and execution invariants. Use explicit migrations and test relevant upgrade
  paths.
- Explain actual verification results, including checks not run and why.
- Keep the lockfile in sync. Upgrade the El Capitan SDK intentionally against
  a verified compatible engine release; do not add local sibling-repository
  dependencies.
- Use PRs for changes to `main`. The single CI verification job installs
  dependencies, checks types, builds, runs deterministic unit and PostgreSQL
  integration tests, and checks npm for high/critical vulnerabilities.
- Keep CI lean; do not add duplicate jobs or paid model calls. Use isolated,
  deliberate real-service tests where relevant.
