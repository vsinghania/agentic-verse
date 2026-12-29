# Quickstart: standalone run and session

This guide runs the API, coordinator and worker on a local workstation.
Use a fresh development database and non-production credentials. The
control plane alone needs no model credentials; the execution examples call
OpenAI and can incur provider charges. Never copy production keys into
examples or issue reports.

## 1. Start AgenticVerse's database

Use Node.js 22.24.0, npm 10+, Docker with Compose v2, curl and jq. In Bash,
from a checkout of AgenticVerse:

```sh
cp .env.example .env # On a fresh checkout only; preserve an existing .env.
docker compose up -d --wait
npm ci
npm run db:migrate
npm run build
```

El Capitan credentials are stored encrypted. Use the encryption key from your
existing `.env` if it has one. Otherwise generate one for this shell and keep
it in your local secret store, because the stored credentials cannot be read
without it:

```sh
export CREDENTIAL_ENCRYPTION_KEY="$(node -p \
  'require("node:crypto").randomBytes(32).toString("base64url")')"
```

Provision a customer tenant. The command returns its initial key once. Capture
it without printing it or enabling shell tracing:

```sh
tenant_json="$(npm --silent run tenant:provision -- customer Quickstart)"
export AV_TENANT_ID="$(jq -er .tenant_id <<< "$tenant_json")"
export AGENTICVERSE_API_KEY="$(jq -er .api_key <<< "$tenant_json")"
unset tenant_json
```

## 2. Start and provision El Capitan

AgenticVerse works with the independently deployed
[El Capitan v0.3.0 engine](https://github.com/vsinghania/el-capitan/releases/tag/v0.3.0)
on schema 14. The El Capitan TypeScript SDK 0.4.0 is already in our lockfile.

Use a running compatible engine or follow the
[El Capitan configuration guide](https://github.com/vsinghania/el-capitan/blob/v0.3.0/docs/configuration.md#run-the-server-in-docker-compose)
to start a separate development engine with PostgreSQL and RabbitMQ.
The documented Compose setup uses a checkout of the `v0.3.0` tag and
`make env`, followed by `docker compose up -d --build --wait`.

Follow its [tenant and RabbitMQ administration guide](https://github.com/vsinghania/el-capitan/blob/v0.3.0/api/administration-v1.md):
create a dedicated El Capitan tenant for the AgenticVerse customer tenant,
issue that tenant an API key, and create a unique restricted RabbitMQ worker
user for it. Do not use the engine's publisher or operator credentials for
AgenticVerse.

Before the worker connects, let RabbitMQ wait longer for acknowledgements. In the
El Capitan checkout, run its
[timeout script](https://github.com/vsinghania/el-capitan/blob/v0.4.0/scripts/worker-ack-timeout.sh)
from the `v0.4.0` tag inside the broker container:

```sh
git show v0.4.0:scripts/worker-ack-timeout.sh |
  docker compose exec -T rabbitmq sh -s -- / 10800000
```

[Tenant mappings](tenant_mappings.md#rabbitmq-acknowledgement-timeout) explains
the value.

In the AgenticVerse Bash shell, set the following environment variables
from those provisioning results. The default local engine endpoint is shown;
adjust it if you changed the Compose port. Read the real secrets from your
local secret store rather than embedding them in shell history:

```sh
export EL_CAPITAN_ENDPOINT=http://127.0.0.1:8080
read -r -p 'El Capitan tenant ID: ' EL_CAPITAN_TENANT_ID
read -r -s -p 'El Capitan tenant API key: ' EL_CAPITAN_API_KEY; printf '\n'
read -r -s -p 'Tenant RabbitMQ URL: ' EL_CAPITAN_BROKER_URL; printf '\n'
export EL_CAPITAN_TENANT_ID EL_CAPITAN_API_KEY EL_CAPITAN_BROKER_URL
```

The RabbitMQ URL uses the restricted worker account and correct virtual host,
with URL-encoded credentials. Loopback development uses AMQP; remote
deployments require HTTPS and AMQPS.

Register the immutable execute v1 and session execute v2 task definitions in
that order. These commands are idempotent:

```sh
v1="$(npm --silent run el-capitan:provision)"
v2="$(npm --silent run el-capitan:provision -- --sessions)"

jq -cn --argjson v1 "$v1" --argjson v2 "$v2" '
  {
    tenant_id: env.AV_TENANT_ID,
    el_capitan_tenant_id: env.EL_CAPITAN_TENANT_ID,
    definition_version_id: $v1.definition_version_id,
    content_hash: $v1.content_hash,
    credentials: {
      endpoint: env.EL_CAPITAN_ENDPOINT,
      api_key: env.EL_CAPITAN_API_KEY
    },
    broker_url: env.EL_CAPITAN_BROKER_URL,
    concurrency_per_subscription: 1,
    session_definition: {
      definition_version_id: $v2.definition_version_id,
      content_hash: $v2.content_hash
    }
  }' | npm --silent run tenant-mapping -- create | jq .
unset v1 v2 EL_CAPITAN_API_KEY EL_CAPITAN_BROKER_URL
```

The command checks the definitions with El Capitan and stores the mapping. Its
output contains no credentials. See [tenant mappings](tenant_mappings.md) for
the format, the limits and how to rotate, disable or add mappings later.

## 3. Start the execution roles

Supply a valid OpenAI key only to the processes that need it. For this
single-shell local example, start the API and coordinator before injecting
the model key and launching the worker:

```sh
node --enable-source-maps dist/web-server/server.js &
api_pid=$!
node --enable-source-maps dist/coordinator/main.js &
coordinator_pid=$!

read -r -s -p 'OpenAI API key: ' OPENAI_API_KEY; printf '\n'
export OPENAI_API_KEY
node --enable-source-maps dist/worker/main.js &
worker_pid=$!
unset OPENAI_API_KEY
```

Wait for `Tenant mapping loaded` from the coordinator and `Tenant worker
started` from the worker. A `Tenant worker was unavailable` warning names the
reason and is retried. API readiness checks database reachability. It does
not prove that a worker is available.

```sh
curl -fsS http://127.0.0.1:3000/readyz

# Supply the tenant Bearer header over stdin, not in process arguments.
api() {
  printf 'header = "Authorization: Bearer %s"\n' "$AGENTICVERSE_API_KEY" |
    curl -fsS --config - "$@"
}
request_key() {
  node -e 'process.stdout.write(require("node:crypto").randomUUID())'
}
base=http://127.0.0.1:3000
api "$base/v1/api-keys?limit=1" | jq .
```

## 4. Execute a standalone run

Choose an OpenAI model your key can access (the example uses
`gpt-4.1-mini`). The agent uses no MCP tools and has bounded execution
limits. To use MCP tools, first
[approve the server's origin](m1_control_plane.md#approved-mcp-origins).
The request is asynchronous.

```sh
agent='{
  "kind": "inline",
  "config": {
    "runtime": {"kind": "openai_agents", "model": "gpt-4.1-mini"},
    "instructions": "Answer the user concisely.",
    "limits": {"max_attempts": 1, "max_model_invocations": 2, "run_timeout_ms": 60000},
    "tools": [],
    "instruction_policy_ids": [],
    "edges": []
  }
}'

key="$(request_key)"
run_body="$(jq -cn --argjson agent "$agent" '{agent: $agent, input: "Give a one-sentence greeting."}')"
run_id="$(api -H "Idempotency-Key: $key" -H 'Content-Type: application/json' \
  --data-binary "$run_body" "$base/v1/runs" | jq -er .id)"
api "$base/v1/runs/$run_id" | jq '{id, status, output, error}'
```

Repeat the last GET until the status is `SUCCEEDED` or `FAILED`; do not
submit a new run just to poll its state. Replaying the identical POST with
the same key returns the original run. To observe committed events and model
invocations:

```sh
api -N "$base/v1/runs/$run_id/events"
api "$base/v1/runs/$run_id/model-invocations" | jq .
```

SSE streams committed events and can reconnect using `Last-Event-ID`.
Disconnecting the stream does not cancel the run.

## 5. Execute two turns in one session

Create a session using the same inline agent. Session creation pins the
graph and does not execute a model call:

```sh
session_id="$(api -H 'Content-Type: application/json' \
  --data-binary "$(jq -cn --argjson agent "$agent" '{agent: $agent}')" \
  "$base/v1/sessions" | jq -er .id)"

turn() {
  api -H "Idempotency-Key: $(request_key)" -H 'Content-Type: application/json' \
    --data-binary "$(jq -cn --arg session_id "$session_id" --arg input "$1" \
      '{session_id: $session_id, input: $input}')" "$base/v1/runs" | jq -er .id
}

first="$(turn 'Remember that the project codename is Maple.')"
api "$base/v1/runs/$first" | jq '{status, output, error}'
```

After the first run succeeds, submit the next turn and inspect it:

```sh
second="$(turn 'What is the project codename?')"
api "$base/v1/runs/$second" | jq '{status, output, error}'
api "$base/v1/sessions/$session_id/runs" | jq .
```

Poll the second run until terminal. Successful earlier turns contribute to
conversation continuity; turns are admitted FIFO, with one active run per
session. A terminal failure of the active run pauses the session. Inspect the
failure and explicitly resume before sending more turns. Resume does not retry
the failed turn. See the [session guide](m4_sessions.md).

## 6. Stop the local roles

When both runs have completed, stop the three processes started above:

```sh
kill -TERM "$worker_pid" "$coordinator_pid" "$api_pid"
wait "$worker_pid" "$coordinator_pid" "$api_pid"
unset AGENTICVERSE_API_KEY
docker compose stop
```

Stop the independent El Capitan stack separately, following its operations
guide. Retain volumes. Revoke disposable tenant credentials when no longer
needed. The local setup is for development, not a production deployment.
