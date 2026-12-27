#!/usr/bin/env bash
# Streamed to the UAT VPS by .github/workflows/containers.yaml:
# bash -s -- <full-commit-sha>
#
# Bash reads a streamed script from standard input as it runs, so a command that
# reads input can swallow the remaining steps and Bash still exits 0. The outer
# braces make Bash parse the whole script before running any of it (a partly
# delivered script is a syntax error), and main gets no access to the stream.
# Keep everything inside the braces.
{
set -Eeuo pipefail

APP_DIR="/var/www/uat-landing.hablar.co.in"
REGISTRY="ghcr.io/siddort"
SITE="https://uat-landing.hablar.co.in"
PROJECT="${COMPOSE_PROJECT:-hablar}" # "name:" in compose.yaml
# Local-only tags that keep the images running before this update.
PREVIOUS_API="hablar-rollback-api:previous"
PREVIOUS_WEBSITE="hablar-rollback-website:previous"

completed=0
update_started=0
can_restore=0

start_services() {
  docker compose up -d --no-build "$@" --force-recreate --wait --wait-timeout 120 api website
}

check_health() {
  echo "==> Checking website health" &&
    curl --fail --silent --show-error \
      --retry 5 --retry-delay 2 --retry-connrefused \
      http://127.0.0.1:8080/healthz &&
    echo &&
    echo "==> Checking public HTTPS endpoint" &&
    curl --fail --silent --show-error \
      --retry 5 --retry-delay 2 --retry-connrefused \
      "$SITE/" -o /dev/null &&
    echo "==> Checking public API health" &&
    curl --fail --silent --show-error \
      --retry 5 --retry-delay 2 --retry-connrefused \
      "$SITE/api/healthz" -o /dev/null
}

restore_previous() {
  if [ "$can_restore" -ne 1 ]; then
    echo "RESTORE NOT POSSIBLE: there was no previous api and website pair to return to." >&2
    return
  fi
  echo "==> Restoring the previous api and website images" >&2
  if API_IMAGE="$PREVIOUS_API" WEBSITE_IMAGE="$PREVIOUS_WEBSITE" start_services --pull never &&
    check_health; then
    echo "Previous api and website images restored and healthy." >&2
  else
    echo "RESTORE FAILED: check the UAT services on the VPS now." >&2
  fi
}

# Any exit before the last step is a failure, even one with status 0.
on_exit() {
  local status=$?
  trap - EXIT
  trap '' HUP INT TERM PIPE # do not let a dropped connection stop the restore
  set +e
  [ "$completed" -eq 1 ] && exit 0
  echo "DEPLOYMENT FAILED: the script stopped before completing." >&2
  if [ "$update_started" -eq 1 ]; then
    restore_previous </dev/null
    echo "Database migrations were NOT reversed." >&2
  fi
  [ "$status" -ne 0 ] || status=1
  exit "$status"
}

require_revision() {
  local revision
  revision="$(docker image inspect \
    --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1")"
  if [ "$revision" != "$COMMIT_SHA" ]; then
    echo "Image $1 has revision '${revision:-none}', expected $COMMIT_SHA. Nothing was changed." >&2
    exit 1
  fi
}

# Prints the image ID of the service's only container, or nothing.
running_image() {
  local cid
  cid="$(docker ps --all --quiet \
    --filter "label=com.docker.compose.project=$PROJECT" \
    --filter "label=com.docker.compose.service=$1" \
    --filter "label=com.docker.compose.oneoff=False")"
  if [ -n "$cid" ] && [ "$(printf '%s\n' "$cid" | wc -l)" -eq 1 ]; then
    docker inspect --format '{{.Image}}' "$cid"
  fi
}

main() {
  COMMIT_SHA="${1:-}"

  if [[ ! "$COMMIT_SHA" =~ ^[0-9a-f]{40}$ ]]; then
    echo "Usage: deploy-uat.sh <full-40-character-commit-sha>" >&2
    exit 2
  fi

  trap on_exit EXIT
  trap 'exit 1' HUP INT TERM PIPE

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

  echo "==> Checking image revisions"
  require_revision "$API_IMAGE"
  require_revision "$WEBSITE_IMAGE"

  echo "==> Recording the running images"
  local api_before website_before
  api_before="$(running_image api)"
  website_before="$(running_image website)"
  if [ -n "$api_before" ] && [ -n "$website_before" ]; then
    docker tag "$api_before" "$PREVIOUS_API"
    docker tag "$website_before" "$PREVIOUS_WEBSITE"
    can_restore=1
    echo "Previous images: api=$api_before website=$website_before"
  else
    echo "WARNING: no previous api and website pair found; a failed update cannot be restored." >&2
  fi

  echo "==> Applying database migrations"
  docker compose run --rm --no-deps -T api python migrate.py apply </dev/null

  echo "==> Starting application services"
  update_started=1
  start_services

  check_health

  completed=1
  echo "==> Deployment successful for $COMMIT_SHA"
  docker compose ps || true
}

main "$@" </dev/null
exit
}
