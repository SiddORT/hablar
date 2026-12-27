#!/usr/bin/env bash
# Regression check for scripts/deploy-uat.sh. Uses stand-in docker, curl and
# flock commands: no VPS, Docker daemon or network is needed.
# Usage: test-deploy-uat.sh [path-to-deploy-script]
set -euo pipefail
cd "$(dirname "$0")/.."
script="${1:-scripts/deploy-uat.sh}"
sha=0123456789abcdef0123456789abcdef01234567
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/bin"

# Every stand-in drains standard input, as "docker compose run" does.
cat >"$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
case "$1 ${2:-}" in
  "compose pull") echo pull >>"$CALLS" ;;
  "compose run") echo migrate >>"$CALLS"; exit "${MIGRATE_STATUS:-0}" ;;
  "compose ps") ;;
  "compose up")
    echo "up $API_IMAGE $WEBSITE_IMAGE" >>"$CALLS"
    case "$API_IMAGE" in
      hablar-rollback-*) exit "${RESTORE_STATUS:-0}" ;;
      *) exit "${UP_STATUS:-0}" ;;
    esac ;;
  "image inspect")
    case "${*: -1}" in
      *hablar-api:*) echo "${API_REVISION-$SHA}" ;;
      *) echo "${WEBSITE_REVISION-$SHA}" ;;
    esac ;;
  "ps --all") [ -n "${NO_CONTAINERS:-}" ] || echo container ;;
  "inspect --format") echo sha256:previous ;;
  tag\ *) echo "tag $3" >>"$CALLS" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
STUB

cat >"$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
cat >/dev/null
url=""
for arg in "$@"; do [[ "$arg" == http* ]] && url="$arg"; done
echo "curl $url" >>"$CALLS"
# Fail this URL the first time only, so the restored release is healthy.
if [ "$url" = "${FAIL_URL:-}" ] && [ ! -e "$CALLS.failed" ]; then
  : >"$CALLS.failed"
  exit 22
fi
STUB

printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/bin/flock"
chmod +x "$tmp/bin/"*

sed "s|^APP_DIR=.*|APP_DIR=\"$tmp\"|" "$script" >"$tmp/deploy.sh"

site=https://uat-landing.hablar.co.in
new="up ghcr.io/siddort/hablar-api:sha-$sha ghcr.io/siddort/hablar-website:sha-$sha"
old="up hablar-rollback-api:previous hablar-rollback-website:previous"
failures=0

# run <file> [VAR=value...]: pipes the script into Bash, as SSH does.
run() {
  local file="$1"
  shift
  rm -f "$tmp/calls" "$tmp/calls.failed"
  : >"$tmp/calls"
  status=0
  cat "$file" | env PATH="$tmp/bin:$PATH" CALLS="$tmp/calls" SHA="$sha" "$@" \
    bash -s -- "$sha" >"$tmp/output" 2>&1 || status=$?
}

check() {
  local name="$1"
  shift
  if "$@"; then
    echo "ok - $name"
  else
    echo "FAIL - $name (exit $status)"
    sed 's/^/    calls: /' "$tmp/calls"
    sed 's/^/    output: /' "$tmp/output"
    failures=$((failures + 1))
  fi
}

called() { grep -qxF -- "$1" "$tmp/calls"; }
not_called() { ! grep -q -- "^$1" "$tmp/calls"; }
said() { grep -qF -- "$1" "$tmp/output"; }
failed() { [ "$status" -ne 0 ]; }
ups() { grep '^up ' "$tmp/calls" || true; }

every_step_ran() {
  [ "$status" -eq 0 ] && called pull && called migrate && called "$new" &&
    called "curl http://127.0.0.1:8080/healthz" && called "curl $site/" &&
    called "curl $site/api/healthz" && [ "$(ups)" = "$new" ] &&
    said "==> Deployment successful for $sha"
}
run "$tmp/deploy.sh"
check "every step runs when commands read standard input" every_step_ran

untouched() { failed && not_called migrate && not_called "up " && not_called "tag "; }
for bad in API_REVISION=ffff WEBSITE_REVISION=ffff API_REVISION= WEBSITE_REVISION=; do
  run "$tmp/deploy.sh" "$bad"
  check "revision mismatch changes nothing ($bad)" untouched
done

restored() {
  failed && [ "$(ups)" = "$new"$'\n'"$old" ] &&
    said "restored and healthy" && said "migrations were NOT reversed"
}
run "$tmp/deploy.sh" UP_STATUS=1
check "failed start restores both services and fails" restored
for url in http://127.0.0.1:8080/healthz "$site/" "$site/api/healthz"; do
  run "$tmp/deploy.sh" "FAIL_URL=$url"
  check "failed health check restores both services ($url)" restored
done

restore_failure_reported() { failed && said "RESTORE FAILED"; }
run "$tmp/deploy.sh" UP_STATUS=1 RESTORE_STATUS=1
check "failed restore is reported" restore_failure_reported

nothing_to_restore() { failed && [ "$(ups)" = "$new" ] && said "RESTORE NOT POSSIBLE"; }
run "$tmp/deploy.sh" UP_STATUS=1 NO_CONTAINERS=1
check "failure without previous containers still fails" nothing_to_restore

stopped_before_start() { failed && not_called "up "; }
run "$tmp/deploy.sh" MIGRATE_STATUS=1
check "failed migration stops before the services change" stopped_before_start

sed '/migrate\.py apply/a exit 0' "$tmp/deploy.sh" >"$tmp/early.sh"
run "$tmp/early.sh"
check "early exit with status 0 is a failure" stopped_before_start

# Cut the delivery off after each line from the opening brace onwards.
truncation_fails() {
  local opening total lines
  opening="$(grep -n -m1 -x '{' "$tmp/deploy.sh" | cut -d: -f1)"
  [ -n "$opening" ] || return 1
  total="$(wc -l <"$tmp/deploy.sh")"
  for ((lines = opening; lines < total; lines++)); do
    head -n "$lines" "$tmp/deploy.sh" >"$tmp/partial.sh"
    run "$tmp/partial.sh"
    failed && [ ! -s "$tmp/calls" ] || return 1
  done
}
check "partly delivered script runs nothing and fails" truncation_fails

if [ "$failures" -ne 0 ]; then
  echo "$failures deploy script check(s) failed."
  exit 1
fi
echo "All deploy script checks passed."
