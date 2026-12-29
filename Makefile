# Runs the local stack. Docker Compose settings such as COMPOSE_PROJECT_NAME apply as usual.
.PHONY: env up down logs ps reset infra-up

platform_network := dark-platform
# Limits the wait for running containers, not the image build.
start_timeout_seconds := 120
# Attestations give every build a new image ID, so an unchanged stack would restart each time.
export BUILDX_NO_DEFAULT_ATTESTATIONS := 1

# Creates .env with a new encryption key. Never changes an existing file.
env:
	@sh scripts/generate_env.sh .env

# Another product may create the network at the same moment, so a failed creation checks again.
up:
	@sh scripts/check_encryption_key.sh
	@docker network inspect $(platform_network) >/dev/null 2>&1 \
		|| error=$$(docker network create --driver bridge $(platform_network) 2>&1) \
		|| docker network inspect $(platform_network) >/dev/null 2>&1 \
		|| { echo "Could not create the Docker network $(platform_network): $$error" >&2; exit 1; }
	@{ docker compose up --detach --build --wait --wait-timeout $(start_timeout_seconds) --remove-orphans \
		&& sh scripts/check_roles.sh; } \
		|| { docker compose ps --all; \
			echo 'The stack did not become ready. See make logs and docs/local_deployment.md#troubleshooting' >&2; exit 1; }

down:
	docker compose down --remove-orphans

logs:
	docker compose logs --follow --tail 200

ps:
	docker compose ps --all

# Deletes this project's data. Without a terminal it needs CONFIRM=<project name>.
reset:
	@sh scripts/reset_stack.sh '$(CONFIRM)'

# Only PostgreSQL, on a loopback port, for `npm run dev` and the integration tests.
infra-up:
	docker compose --file compose.yaml --file compose.dev.yaml up --detach --wait postgres
