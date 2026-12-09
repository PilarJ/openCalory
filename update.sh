#!/usr/bin/env bash
# Deploy of the testing instance on srv (run by manage_repos with INSTANCE_* and COMPOSE_PROJECT_NAME).
# Only the 'testing' instance runs from this repo (opencalory.pilarj.cz is a testing domain); any other instance is refused.
# Never removes volumes: existing instance data must not be deleted or overwritten.
set -euo pipefail
cd "$(dirname "$0")"

if [ "${INSTANCE_NAME:-}" != "testing" ]; then
  echo "refusing to deploy instance '${INSTANCE_NAME:-}': only 'testing' runs from this repo" >&2
  exit 1
fi
# manage_repos derives names from the repo name (openCalory): project openCalory-testing, container openCalory-web-testing.
# Compare case-insensitively; Docker Compose itself needs the lowercase project name.
project_lc="$(printf '%s' "${COMPOSE_PROJECT_NAME:-}" | tr '[:upper:]' '[:lower:]')"
container_lc="$(printf '%s' "${INSTANCE_CONTAINER:-}" | tr '[:upper:]' '[:lower:]')"
if [ "$project_lc" != "opencalory-testing" ]; then
  echo "refusing to deploy testing into compose project '${COMPOSE_PROJECT_NAME:-}': it must be exactly opencalory-testing (any letter case)" >&2
  exit 1
fi
if [ "$container_lc" != "opencalory-web-testing" ]; then
  echo "refusing to deploy testing into container '${INSTANCE_CONTAINER:-}': it must be exactly opencalory-web-testing (any letter case)" >&2
  exit 1
fi
if [ -z "${INSTANCE_PORT:-}" ]; then
  echo "INSTANCE_PORT is not set (port: in .deploys.yml)" >&2
  exit 1
fi

# INSTANCE_CONTAINER keeps the dispatcher spelling so the proxy (install.sh) and post-deploy check find the same container.
export INSTANCE_CONTAINER
dc=(docker compose --project-name opencalory-testing -f docker-compose.testing.yml --env-file .env)
"${dc[@]}" build
"${dc[@]}" up -d
