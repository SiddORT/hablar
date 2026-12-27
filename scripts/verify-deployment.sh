#!/usr/bin/env bash
# Runs on the VPS after deploy.sh (piped over SSH): bash -s -- <commit-sha>
# Read-only. Never prints container logs, environment variables or config files,
# because any of those can contain credentials.
set -euo pipefail

expected="${1:?Usage: verify-deployment.sh <commit-sha>}"
project="${COMPOSE_PROJECT:-hablar}" # "name:" in compose.yaml
attempts="${VERIFY_ATTEMPTS:-36}"    # 36 x 5s = up to 3 minutes

fail() {
  echo "DEPLOY VERIFICATION FAILED: $*" >&2
  exit 1
}

docker info >/dev/null 2>&1 || fail "the deploy user cannot run docker on the VPS."

field() {
  docker inspect --format "$2" "$1" 2>/dev/null || echo unknown
}

failed=0
for service in api website; do
  cid="$(docker ps --all --quiet \
    --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.service=$service" \
    --filter "label=com.docker.compose.oneoff=False")"
  if [ -z "$cid" ] || [ "$(printf '%s\n' "$cid" | wc -l)" -ne 1 ]; then
    echo "DEPLOY VERIFICATION FAILED: expected exactly one '$service' container in Compose project '$project'." >&2
    failed=1
    continue
  fi

  state=unknown
  for ((i = 1; i <= attempts; i++)); do
    state="$(field "$cid" '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}')"
    [ "$state" = running/healthy ] && break
    [ "$i" -lt "$attempts" ] && sleep 5
  done

  revision="$(field "$cid" '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
  echo "$service: state=$state restarts=$(field "$cid" '{{.RestartCount}}') exit_code=$(field "$cid" '{{.State.ExitCode}}') revision=${revision:-none}"

  if [ "$state" != running/healthy ]; then
    echo "DEPLOY VERIFICATION FAILED: the '$service' container is not healthy." >&2
    failed=1
  fi
  if [ "$revision" != "$expected" ]; then
    echo "DEPLOY VERIFICATION FAILED: the '$service' container was not built from commit $expected." >&2
    failed=1
  fi
done

[ "$failed" -eq 0 ] || fail "see the messages above; inspect the VPS directly for logs."
echo "Containers are healthy and built from commit $expected."
