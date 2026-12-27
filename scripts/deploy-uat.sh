#!/usr/bin/env bash
# Streamed to the UAT VPS by .github/workflows/containers.yaml:
# bash -s -- <full-commit-sha>
set -Eeuo pipefail

APP_DIR="/var/www/uat-landing.hablar.co.in"
REGISTRY="ghcr.io/siddort"
COMMIT_SHA="${1:-}"

if [[ ! "$COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: deploy-uat.sh <full-40-character-commit-sha>" >&2
  exit 2
fi

cd "$APP_DIR"

echo "==> Starting deployment for commit $COMMIT_SHA"

exec 9>/tmp/hablar-deploy.lock
flock -n 9 || {
  echo "Another deployment is already running." >&2
  exit 1
}

export API_IMAGE="$REGISTRY/hablar-api:sha-$COMMIT_SHA"
export WEBSITE_IMAGE="$REGISTRY/hablar-website:sha-$COMMIT_SHA"

echo "==> Pulling published images"
docker compose pull api website

echo "==> Applying database migrations"
docker compose run --rm --no-deps api python migrate.py apply

echo "==> Starting application services"
docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 api website

echo "==> Checking website health"
curl --fail --silent --show-error \
  --retry 5 --retry-delay 2 --retry-connrefused \
  http://127.0.0.1:8080/healthz

echo
echo "==> Checking public HTTPS endpoint"
curl --fail --silent --show-error \
  --retry 5 --retry-delay 2 --retry-connrefused \
  https://uat-landing.hablar.co.in/ -o /dev/null

echo "==> Deployment successful"
docker compose ps
