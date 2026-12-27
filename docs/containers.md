# HABLAR production containers

This packages the website and the **existing Python/FastAPI API**, without
changing application behavior. The original Node API packaging plan was updated
with approval because this repository no longer contains that server.
No host is deployed and no production database is created.

## Requirements and configuration

- Docker Engine with Compose **2.30+**.
- Linux **amd64** images only. The pnpm workspace deliberately excludes native
  build dependencies for other architectures. ARM hosts need amd64 emulation.
- A PostgreSQL database. `compose.yaml` starts its own `db` service (data in the
  `postgres_data` volume) and the API connects to whatever `DATABASE_URL` names.
  `localhost` in a database URL means the container, not the Docker host.
- Apply the existing schema in `lib/db/src/schema/` through your normal,
  reviewed database migration process before accepting signups. Startup does
  not create tables, and a healthy API does not prove the signup schema exists.
- A database created before `0009_encrypted_columns.sql` must be converted with
  `python migrate.py apply` (never a schema push) before this API version starts.
  See [Converting an existing database](admin-auth.md#converting-an-existing-database).
  An API-only update must not skip this step.
- A stable `SESSION_SECRET` of at least 32 bytes. For an existing database, use
  its **existing secret**. Changing it makes encrypted contacts unreadable and
  changes duplicate-detection hashes; rotation requires a coordinated data
  migration. For a new installation, generate a random secret in your host's
  secret manager, not in source control.

`compose.yaml` reads every setting from the shell environment or from the `.env`
file beside it, and passes only the variables it lists into the containers. It
does **not** read `.env.api` or `API_ENV_FILE`. `.env.api.example` is only a
reference for the API setting names; put the values in `.env`, restrict it with
`chmod 600 .env`, and never commit it. `.env` is ignored by Git and the Docker
build context. Never run `docker compose config` without `--quiet` in shared logs
because the expanded configuration includes credentials.

| Setting | Meaning |
| --- | --- |
| `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` | Required. Used by the `db` service. |
| `DATABASE_URL` | Required. PostgreSQL URL; TLS required by default. `sslmode=disable` is only appropriate for a trusted local database, such as the `db` service. |
| `SESSION_SECRET` | Required. Stable contact-encryption source secret, at least 32 bytes. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_EMAIL` | Optional; empty when unset. All five are needed for email delivery. Port 465 uses implicit TLS; other ports require STARTTLS. |
| `ADMIN_NOTIFICATION_EMAIL` | Optional. Recipient for one notification per newly saved signup and per new agent self-registration. |
| `ADMIN_BOOTSTRAP_PASSWORD`, `PUBLIC_APP_URL`, `AUTH_*` | Optional; see `docs/admin-auth.md`. |
| `WEBSITE_IMAGE`, `API_IMAGE` | Default to the `:main` images on GHCR; set both to a commit or release tag to pin them. |
| `SITE_ORIGIN` | Website **build** argument / GitHub repository variable, not read by `compose.yaml`. Verified public HTTPS origin, without a path. Used for canonical URLs, social URLs and the sitemap. Blank produces a noindex build with crawling disabled and an empty sitemap. |

`compose.yaml` publishes ports `80` and `443`, plus `127.0.0.1:8080` for local
health checks, and mounts TLS certificates from
`/var/www/uat-landing.hablar.co.in/deploy/certs`.

The superadmin can instead save SMTP configurations in the app (Settings →
Communication → Email). Once one is saved, the default configuration replaces all
of the SMTP and administrator-address variables above and chooses STARTTLS or
SSL/TLS itself; see `docs/admin-auth.md`.

Only nginx is exposed on the host. It serves the SPA at `/`, serves
route-specific HTML heads for `/privacy` and `/terms`, and proxies `/api` without stripping
the prefix. Missing API URLs return API errors, not HTML. Static assets under
`/brand` are included. The website's `BASE_PATH=/`, `NODE_ENV=production` and
config-required `PORT=8080` are supplied **at build time**. The static website
does not read runtime Vite variables; don't put secrets in Vite settings.

### Search and sharing configuration

No production domain has been verified in this repository. Once the owner has
verified the public origin, pass `--build-arg SITE_ORIGIN="$SITE_ORIGIN"` to
`docker build`. GHCR builds use the GitHub repository variable `SITE_ORIGIN` (not a secret). For a direct Vite
build, supply `SITE_ORIGIN` in the build environment or the website artifact's
`.env.production.local`. The value must be an HTTPS origin only; preview hosts,
credentials, ports, paths, queries and fragments are rejected.

Rebuild the website after changing the origin; setting a runtime variable on an
existing static image cannot change its metadata. With an origin configured,
`/robots.txt` allows public pages and points to `/sitemap.xml`, which lists `/`,
`/privacy` and `/terms`. Without it, all page heads are `noindex`, robots disallows
crawling, and the valid sitemap has no entries. This explicitly prevents
indexing the wrong host while the public domain is undecided.

SEO checks: `pnpm --filter @workspace/hablar-coming-soon run test:seo`.

The API defaults to `PORT=8080` and binds `0.0.0.0`. Compose fixes that port
to match nginx. Standalone API containers can set another `PORT`; their
health check follows it. Standalone website containers accept `API_UPSTREAM`
(default `http://api:8080`) on a Docker network, and listen on `8080`.
Compose trusts forwarded client addresses only because nginx overwrites the
header and the API is not host-published. Do not publish the API directly or
attach untrusted containers to its network with this trust setting.

Both application containers run as non-root users, with dropped capabilities
and read-only roots in Compose. Only temporary runtime files are writable.
Contact data lives in the database, not in the application containers. Never
remove the `postgres_data` volume.
If SMTP settings are missing or invalid, API startup logs the setting names
that need attention and signups remain saveable; email delivery is skipped.
The owner must confirm the configured SMTP provider's identity before naming it
in the Privacy Notice.

## Build, operate, and check

Build individually from the **repository root**, never an artifact subdirectory:

```sh
docker build --platform linux/amd64 -f docker/website.Dockerfile -t hablar-website:local .
docker build --platform linux/amd64 -f docker/api.Dockerfile -t hablar-api:local .
docker compose up -d --no-build --wait   # set API_IMAGE/WEBSITE_IMAGE to use local tags
curl --fail http://127.0.0.1:8080/healthz
curl --fail http://127.0.0.1:8080/api/healthz
docker compose ps
docker compose logs --tail 100 website api
docker compose down
```

The website health endpoint returns `ok`; the proxied API health endpoint
returns `{"status":"ok"}`. API startup fails explicitly if the database cannot
connect or required configuration is missing. Health checks run every 30
seconds. `depends_on: service_healthy` gates initial startup only; Docker does
not automatically restart a live-but-unhealthy process. Restart policies act
on process exits. Monitor health and errors on your chosen host.

Dependency installs use `pnpm@10.26.1 --frozen-lockfile` and
`uv@0.13.4 sync --locked --no-dev` with the committed lockfiles. The API image
contains its Python environment, source, and branded email PNG under
`/app/assets/`, not the Node workspace.
The website runtime contains only nginx, its configuration, and built assets.

Run the disposable container checks on a normal Docker host:

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
bash scripts/container-smoke.sh
```

The script builds both production Dockerfiles from the current checkout's
repository root with unique local-only image tags and a unique Compose project.
It ignores the checkout's `.env`, removes inherited host certificate mounts and
published ports, and replaces the API environment with synthetic settings (no
SMTP credentials). Before starting services, it runs
`docker/check-email-assets.py` inside the built API image with no network,
mounts, database, or user override. That check requires UID/GID `10001:10001`,
reads nonempty PNG bytes at `/app/assets/hablar-email-logo.png`, and constructs
and serializes all three branded messages through the real email asset loader.

The script then uses a temporary test-only PostgreSQL container
and synthetic credentials, verifies health, SPA routes, real static assets,
API error/POST forwarding, and non-root users, then removes only its uniquely
named containers, local image tags, and disposable resources.
It never connects to your external database, applies schema, or submits real
contact data. The test override `docker/compose.smoke.yaml` is **not** a
production Compose file. Containers need working Docker exec/health-check
support; restricted nested-container environments may not support those.

## GitHub Actions and image tags

`.github/workflows/containers.yaml` validates all workspace types, runs the
offline waitlist/launch email unit tests with locked Python dependencies, and runs the
container checks on pull requests, pushes to `main`, pushes of `v*` tags, and
manual runs. Publication happens **only on pushes to `main` or `v*` tags**,
after validation succeeds. Manual runs validate without publishing.

Images are:

```text
ghcr.io/<lowercase-owner>/<lowercase-repository>-website:<tag>
ghcr.io/<lowercase-owner>/<lowercase-repository>-api:<tag>
```

- Every published build: `sha-<full-40-character-commit-sha>`.
- Main branch: `main` (moving tag).
- Release tag, e.g. `v1.2.3`: `v1.2.3` (exact Git tag).
- No implicit `latest`. Pin both services to the same commit or release.
  For stronger immutability, use each image's registry digest.

Only the publish job has `packages: write`; validation and PR jobs get
`contents: read`. Login uses the built-in `GITHUB_TOKEN`, not a stored PAT.
Repository/organization settings must allow Actions to publish packages.
For an existing GHCR package, grant this repository Actions access to it.
Tags don't require a host or a deploy credential. Never include runtime
database credentials in GitHub build arguments.

## Pull and start on a chosen host

Copy `compose.yaml` to the operator host (or check out this repository), create
the protected `.env` beside it, and set both image references, for example:

```dotenv
WEBSITE_IMAGE=ghcr.io/example/hablar-website:v1.2.3
API_IMAGE=ghcr.io/example/hablar-api:v1.2.3
```

For private packages, authenticate interactively using an operator credential
with `read:packages` and package access; never put it in this repository:

```sh
docker login ghcr.io
docker compose pull
docker compose up -d --no-build --wait --wait-timeout 180
docker compose ps
curl --fail http://127.0.0.1:8080/api/healthz
```

`--no-build` is important: running published images needs no source/build
context on the host. To update or revert, set **both** image references to the
desired known-good version, pull, and repeat `up`. Preserve the encryption
secret and database; verify database-schema compatibility before reverting.

nginx terminates TLS with the mounted certificates. Certificate renewal, domain
routing, database backups, secret delivery and host monitoring remain operator
responsibilities. The existing workflow also deploys successful `main` pushes to
UAT, as described below. It does not target LIVE.

## UAT deployment checks

After validation and publication on `main`, the `deploy` job SSHs on port `3141`
and streams the reviewed, version-controlled `scripts/deploy-uat.sh` to Bash in
`/var/www/uat-landing.hablar.co.in`. In order, the script:

1. validates the full commit SHA and locks against concurrent deployments;
2. pulls `ghcr.io/siddort/hablar-api:sha-<full-commit-sha>` and
   `ghcr.io/siddort/hablar-website:sha-<full-commit-sha>`;
3. stops, before any migration or container change, unless both images carry
   that SHA in `org.opencontainers.image.revision`;
4. tags the images of the running `api` and `website` containers as
   `hablar-rollback-api:previous` and `hablar-rollback-website:previous`;
5. applies migrations, then recreates `api` and `website` without building;
6. checks website health locally, then the public website and `/api/healthz`.

If starting the services or any of those checks fails, the script recreates
**both** services from the previous images and the run still fails.
**Database migrations are not reversed**, so the previous release then runs
against the migrated database. There is nothing to restore if either service had
no container beforehand. A restore that fails prints `RESTORE FAILED` and needs
an operator. The workflow's own verification steps, which run after the script
succeeds, report failures but do not restore.

It uses the VPS's existing Compose file and `.env`; it does not replace the VPS
script file, settings, certificate mount, or volumes. The legacy
`deployscripts/deploy.sh` remains untouched and is no longer called by this
workflow.

Because the script is streamed to Bash on standard input, keep all of it inside
its outer braces, so that no command can consume the remaining steps.
`bash scripts/test-deploy-uat.sh` checks this, the revision check and the
restore behaviour with stand-in commands; CI runs it before publishing.
The workflow fails unless:

- `scripts/verify-deployment.sh`, piped to the VPS over SSH, finds exactly one
  `api` and one `website` container in Compose project `hablar`, both healthy and
  both labelled with the deployed commit
  (`org.opencontainers.image.revision`); and
- `https://uat-landing.hablar.co.in/` and `/api/healthz` respond successfully.

The check prints only container state, restart count, exit code and revision,
never logs or environment values. A newer push waits for a running deployment
instead of cancelling it.

For a deployment, an operator with VPS access should confirm:

1. The deploy user can run `docker` and `flock` without `sudo`.
2. The VPS `compose.yaml` matches this repository's copy, and its `.env` has
   the required settings. The script does not rewrite existing environment
   values.
3. Which migrations in `lib/db/drizzle/` (through
   `0026_signup_coin_validity_unit.sql`) are pending on the UAT database. Applied ones
   are listed in `public.hablar_schema_migrations`:
   `SELECT name FROM public.hablar_schema_migrations ORDER BY name;`
4. The checked-in UAT script retains the existing behavior of applying
   pending migrations automatically during deployment. It does not verify that
   a database backup exists. Confirm a verified backup before a `main` push
   that may apply migrations. The script runs
   `docker compose run --rm --no-deps -T api python migrate.py apply` using the
   commit-tagged API image. Never use a schema push, and keep the existing
   `SESSION_SECRET`. A database that has tables but no migration history needs
   `migrate.py setup`; see `docs/admin-auth.md`.

The API reads database tables at startup, so missing migrations can make the
health verification fail.

## Recovering the UAT run that stopped after migrations (commit 48f6504)

The deploy of `48f6504` reported success but stopped at the migration step,
leaving revision `7fa0001` running. Re-running that CI run would use the old
script and fail again. A new push to `main` deploys the new commit, not
`48f6504`.

First, check the database and current site. That run very likely applied pending
migrations while the old API kept running.

1. On the VPS, list applied migrations and compare them with `lib/db/drizzle/`:
   `SELECT name FROM public.hablar_schema_migrations ORDER BY name;`
2. Confirm a verified database backup.
3. Check `https://uat-landing.hablar.co.in/` and its `/api/healthz`, and that
   sign-in works.

To deploy exactly `48f6504`, run this from a checkout that contains the fixed
script, using the deploy user and host. Skip it if a newer commit has since been
deployed, because it would move UAT back.

```sh
SHA=48f6504747790b680f1bf6dc94769c99c495aaff
ssh -p 3141 "$VPS_USER@$VPS_HOST" "bash -s -- '$SHA'" < scripts/deploy-uat.sh
ssh -p 3141 "$VPS_USER@$VPS_HOST" "bash -s -- '$SHA'" < scripts/verify-deployment.sh
```

The first command should include these lines, in order, and exit 0:

```text
==> Starting deployment for commit 48f6504747790b680f1bf6dc94769c99c495aaff
==> Pulling published images
==> Checking image revisions
==> Recording the running images
==> Applying database migrations
==> Starting application services
==> Checking website health
==> Checking public HTTPS endpoint
==> Checking public API health
==> Deployment successful for 48f6504747790b680f1bf6dc94769c99c495aaff
```

The second should print the following (restart counts should be 0) and exit 0:

```text
api: state=running/healthy restarts=0 exit_code=0 revision=48f6504747790b680f1bf6dc94769c99c495aaff
website: state=running/healthy restarts=0 exit_code=0 revision=48f6504747790b680f1bf6dc94769c99c495aaff
Containers are healthy and built from commit 48f6504747790b680f1bf6dc94769c99c495aaff.
```

## UAT API email-asset rollout (operator action only)

The asset packaging fix did not authorize a VPS or LIVE deployment, and no
rollout was performed as part of it.

Use the **final merged `main` SHA**, not a task-branch SHA or pre-merge base SHA.
The normal push workflow publishes
`ghcr.io/siddort/hablar-api:sha-<full-40-character-merged-sha>` only after its
validation job (including the checkout-built API smoke test) passes. A manual
workflow run validates but does not publish. Wait for the matching push run to
finish successfully; do not substitute the moving `main` image tag. Obtain the
API image digest from that publication for a strictly immutable image reference.

For an explicitly authorized **API-only** manual UAT update, use the existing
UAT Compose project and its existing protected configuration. Do not copy
example secrets, change `SESSION_SECRET`, apply schemas/migrations, change
database settings, remove volumes, or run `down`. The checked-in `compose.yaml`
reads API settings from its environment or Compose `.env`. Preserve the host's
actual existing configuration mechanism.

Example operator commands (replace both placeholders with verified values;
`UAT_ENV_FILE` must be the current protected Compose environment file, not a new
file, and preserve any existing project-name/override flags):

```sh
cd /var/www/uat-landing.hablar.co.in
UAT_ENV_FILE=/absolute/path/to/existing/uat-compose.env
# Digest from the successful publication for the final merged SHA:
export API_IMAGE='ghcr.io/siddort/hablar-api@sha256:<verified-api-digest>'
# Persist that same API_IMAGE reference in the existing UAT configuration
# without changing any other values.
docker compose --env-file "$UAT_ENV_FILE" -f compose.yaml config --quiet
docker compose --env-file "$UAT_ENV_FILE" -f compose.yaml pull api
docker compose --env-file "$UAT_ENV_FILE" -f compose.yaml up \
  -d --no-build --no-deps --force-recreate --wait --wait-timeout 180 api

# Confirm the running container uses the pulled image ID and default user.
cid="$(docker compose --env-file "$UAT_ENV_FILE" -f compose.yaml ps -q api)"
test -n "$cid"
test "$(docker inspect --format '{{.Image}}' "$cid")" = \
  "$(docker image inspect --format '{{.Id}}' "$API_IMAGE")"
test "$(docker inspect --format '{{.Config.User}}' "$cid")" = 10001:10001

# Use the check file from a checkout of the same final merged SHA.
CHECKOUT=/absolute/path/to/verified/merged-checkout
docker compose --env-file "$UAT_ENV_FILE" -f compose.yaml exec -T api \
  python - < "$CHECKOUT/docker/check-email-assets.py"
curl --fail https://uat-landing.hablar.co.in/api/healthz
```

The expected offline result is
`Email assets readable as UID/GID 10001; all three branded templates rendered offline.`
The check runs as the container's default non-root user, verifies the exact logo
path and embedded bytes, imports only the email module, and never invokes SMTP
or the API/database lifecycle. Do not submit signups or call launch-send routes
for this verification. Confirm API health is `{"status":"ok"}` and check UAT
website availability. `restart api` alone is insufficient: it cannot replace
the old image or supply a missing asset.

### Packaging-fix verification handoff

Changed files: `.dockerignore`, `docker/api.Dockerfile`,
`docker/compose.smoke.yaml`, `docker/check-email-assets.py`,
`scripts/container-smoke.sh`, `.github/workflows/containers.yaml`, and this
document. API source, email delivery behavior, logo artwork, database schemas,
stored contacts, encryption secrets, and existing persistent volumes are
unchanged.

Executed in the development workspace:

- `bash -n scripts/container-smoke.sh` — passed.
- `uv run --locked python -m unittest discover -s artifacts/api-server/tests -p 'test_waitlist_email.py'`
  — 11 passed, with mocked database and SMTP.
- `uv run --locked python -m unittest discover -s artifacts/api-server/tests -p 'test_launch_update.py'`
  — 6 passed, with mocked database and SMTP.
- Merged Compose configuration assertions — passed: checkout API Dockerfile,
  unique local image, only disposable database dependency, synthetic-only API
  environment even with a sentinel SMTP value set, no API mounts, one loopback
  website port, and no inherited host certificate mount.
- `bash scripts/container-smoke.sh` — both production images built; the
  network-disabled, default-user API image check passed for the exact logo
  path and all three branded templates. The full service/HTTP checks could
  not finish because this nested Docker host rejects container exec, including
  PostgreSQL health checks, with `OCI runtime exec failed` / `setns`.
  This is **not** a passing full smoke run. The same unchanged health gates
  must pass on a capable Docker host/normal CI before image publication.

The existing CI publication uses the same repository-root production
Dockerfiles and remains gated on validation; the UAT invocation is unchanged.
No remote CI run or host-side deployment script was verified here, no image
was published, and no UAT/LIVE deployment was performed. Use the task handoff
for the actual task-branch commit SHA; the final merge/publication SHA is only
available after merge and must be taken from the successful `main` push run.
