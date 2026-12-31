# Local deployment with Docker Compose

`make up` runs PostgreSQL, the API, the coordinator and the worker in containers. It needs Docker with Compose v2 and Make, and no Node.js. It is for one local machine and not for production. To run the processes on the host instead, see [local development](local_development.md).

## First start

```sh
make env
make up
curl -fsS http://127.0.0.1:3000/readyz
```

`make env` writes `.env` with a new encryption key and never changes an existing file. `make up` creates the shared Docker network `dark-platform` if it is missing, builds the images, applies the migrations and waits until the API is ready. No tenant, El Capitan mapping or model key is needed to start.

| Command | Effect |
| --- | --- |
| `make up` | Builds and starts everything. Running it again changes only what is out of date. It fails if the containers are not ready within two minutes, or if the coordinator or the worker does not keep running |
| `make ps`, `make logs` | Shows the containers, follows the logs |
| `make down` | Removes the containers and keeps the data |
| `make reset` | Deletes this project's containers **and its data** after you type the project name. Without a terminal it needs `CONFIRM=agentic-verse` |
| `make infra-up` | Starts only PostgreSQL, for [development on the host](local_development.md) |

No command removes `dark-platform` or touches another project.

## Settings

Compose reads these from `.env` or the shell. The other settings in `.env` apply to host processes only.

| Setting | Default | Purpose |
| --- | --- | --- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | From `.env.example` | Stored when the volume is first created. Use only letters, digits, `-`, `.`, `_` and `~`, because they become part of a URL |
| `CREDENTIAL_ENCRYPTION_KEY`, `CREDENTIAL_ENCRYPTION_KEY_ID` | Generated, `local-v1` | [Encrypts stored credentials](#the-encryption-key) |
| `AGENTICVERSE_PORT` | `3000` | Loopback port of the API |
| `POSTGRES_PORT` | `55439` | Loopback port of PostgreSQL |
| `OPENAI_API_KEY` | Unset | Passed to the worker only. Real model calls can incur charges |
| `LOG_LEVEL`, `TENANT_MAPPING_REFRESH_MS` | `info`, `5000` | As in [local development](local_development.md#configuration) |

### The encryption key

Every role and command uses the same key, and stored credentials cannot be read without it. Back it up and keep it for as long as the database exists.

If your `.env` is older and has no key, `make up` stops. Add the key you have been using so far. Only if the database holds no credentials yet, generate one:

```sh
printf 'CREDENTIAL_ENCRYPTION_KEY=%s\n' "$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')" >> .env
```

## Containers and networks

| Service | Networks | Health |
| --- | --- | --- |
| `postgres` | Private, as `agentic-verse-private-postgres` | `pg_isready` |
| `migrate` | Private | Runs once per start and must exit with 0 before any role starts |
| `agentic-verse` | Private, `dark-platform` | `/readyz`, which checks the database |
| `agentic-verse-coordinator`, `agentic-verse-worker` | Private, `dark-platform` | None. They exit if they cannot run, and Docker restarts them. `make up` checks that both run for five seconds without a restart |

The containers use the private database name, because `postgres` could also be another product's container on `dark-platform`.

Only the API and PostgreSQL are published, on `127.0.0.1`. Other products reach the API at `http://agentic-verse:3000`. PostgreSQL is not on `dark-platform`, but Docker Desktop lets any container reach its published port through `host.docker.internal`.

The three roles run one image as a non-root user. A second image, `tools`, adds the development dependencies for migrations and operator commands.

## Operator commands

Every [operator command](tenant_administration.md#operator-keys) runs in the `tools` container:

```sh
docker compose run --rm -T tools npm --silent run operator-key -- create --label 'Local operator'
docker compose run --rm -T tools npm --silent run tenant:provision -- customer 'Example'
docker compose run --rm -T tools npm --silent run tenant-mapping -- list
```

The first two print a key once. Pipe JSON input to standard input, for example `... tenant-mapping -- create < mapping.json`.

## Connect El Capitan

This needs an El Capitan stack that joins `dark-platform` under the names `el-capitan` and `el-capitan-rabbitmq`. In a checkout of [El Capitan v0.7.0](https://github.com/vsinghania/el-capitan/tree/v0.7.0) or newer, `make env up` starts one.

Containers and host tools use different addresses for the same service:

| From | El Capitan API | RabbitMQ |
| --- | --- | --- |
| The host, for operator requests | `http://127.0.0.1:8080` | Not published |
| AgenticVerse containers, **and so every stored mapping** | `http://el-capitan:8080` | `amqp://<user>:<password>@el-capitan-rabbitmq:5672/<vhost>` |

1. Create the El Capitan tenant with an operator request from the host, as in the [quickstart](quickstart.md#2-create-an-el-capitan-tenant). Create the operator key with `docker compose exec -T el-capitan el-capitan operator-key create --name local`, and let the tenant's first key read broker credentials.
2. [Provision the AgenticVerse tenant](tenant_administration.md#provision-a-tenant) at `http://127.0.0.1:3000` with the API key. Leave out `endpoint`, because Compose sets `EL_CAPITAN_ENDPOINT` to `http://el-capitan:8080`. AgenticVerse reads the broker URL from El Capitan, whose `WORKER_BROKER_URL` must therefore name `el-capitan-rabbitmq:5672`.

Running roles pick the tenant up without a restart. They also reconnect by themselves after El Capitan or RabbitMQ restarts.

A mapping that was created for host processes stores a loopback address, which means something else inside a container. The endpoint of a mapping [cannot be changed](tenant_mappings.md#what-is-stored), so provision a new local tenant for the containers. Do not edit the row, because its credentials are bound to the endpoint.

### Plain HTTP and AMQP

Compose sets `ALLOW_INSECURE_LOCAL_COMPOSE_TRANSPORT=true`. It permits exactly `http://el-capitan:8080` and `amqp://…@el-capitan-rabbitmq:5672`, for El Capitan mappings only. The El Capitan SDK refuses plain HTTP on its own, and gets an exception for that one address only. It is off by default and refused with `NODE_ENV=production`, which is the default of the image. If you turn it off, stored mappings with these addresses stop working and can only be disabled. Other mappings are unaffected. MCP servers are unaffected.

## Upgrade

`make up` applies new migrations while the previous containers are still running. If the release notes or a migration guide ask you to stop every process first, as migrations 0013 and 0014 do, run `make down` before you update the checkout. Back up the database first. There is no zero-downtime guarantee.

A database that `npm run db:migrate` created on the host works unchanged. Both use the same migrations, volume and history.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Port 3000 is already allocated | Set `AGENTICVERSE_PORT` in `.env` |
| Port 55439 is already allocated | Set `POSTGRES_PORT` in `.env`, and the same port in `DATABASE_URL` |
| `all predefined address pools have been fully subnetted` | Docker has no address range left for a new network. Remove networks you no longer need |
| `did not keep running` | The lines below it are the end of that role's log. Fix the setting they name and run `make up` again |
| `migrate` exited with 1 | `drizzle-kit` hides the reason. See `docker compose logs postgres`. A changed `POSTGRES_PASSWORD` does not reach an existing volume |

## Verify a change

`npm run test:compose` builds the images and checks startup, networks, published ports, a second `postgres` on the shared network, persistence, a failing migration, a failing role, the [MCP fixture](../api/bruno/README.md#mcp-fixture) of the Bruno collection and `make reset`. It takes one to two minutes, uses its own project, network and volume, and calls no provider. It is not part of CI.
