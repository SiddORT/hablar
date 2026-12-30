# HABLAR private portals and authentication

`/portals` and `/portal` select a portal; Admin sign-in, agent registration
(`/portals/agent-registration`) and agent sign-in (`/portals/agent-login`) are
available. `/admin` is the superadmin workspace.

## Agents

Apply all migrations, through `0016_communication_configurations.sql`, before starting the
new API. Each personal field is encrypted in its own column (see
[Encrypted columns](#encrypted-columns)), with keyed lookup hashes for email and
mobile (both unique), using the authentication derivation; contact-data
encryption and `SESSION_SECRET` are unchanged. Search decrypts rows before
paging. Public registrations (`POST /api/agents/register`) are always stored as
self-registered and Inactive, require `consent: true`
and store the consent time and privacy notice version (both empty for admin-added
and earlier agents); admin-added agents are Active. There is no delete.

`GET /api/pincodes/{pincode}` and both save paths call India Post's public
service (`api.postalpincode.in`), so the API needs outbound HTTPS to it. If it
is unavailable, city and state are typed manually and the country is India.

## Agent invitation and sign-in

Apply `0013_agent_sign_in.sql` and `0021_agent_sign_in_codes.sql` before starting
this API version, and set
`PUBLIC_APP_URL` to the site's public `https://` address (a base path is
allowed). Links are built only from it, never from request headers. Without it,
**Send invitation** explains that it cannot send.

- **Send invitation** (`POST /api/auth/agents/{id}/invitation`, superadmin only)
  works for Active agents. It also explains why it cannot send when the Agent
  invitation email template is inactive or unreadable, or email is not set up.
  The Agents page shows when the mail server last accepted an invitation.
- The Agents page also shows when each agent first set a password. Resets and new
  invitations keep that date; passwords set before
  `0021_agent_first_password_set.sql` have none. Apply that migration before
  starting the API.
- The email links to `/portals/agent-set-password#token=…`. Only a keyed hash of
  the token is stored. The link works once and lasts 72 hours
  (`AGENT_INVITE_SECONDS`, up to 604800). A new invitation replaces earlier
  links; changing the agent's email or making them Inactive invalidates the link.
- Setting a password (8–1024 characters) ends the agent's sessions. Passwords
  use the same scrypt and per-column encryption as the superadmin's.
  **Forgot password?** on the sign-in screen emails a one-time reset link that
  lasts one hour.
- `/api/agent/set-password`, `password-reset-requests`, `reset-password`,
  `login`, `sign-in-code-requests`, `code-login`, `session` and `logout`. Writes require
  `X-Hablar-Intent: agent` and an approved Origin. The `hablar_agent` cookie is
  scoped to `/api/agent`. Agent sessions have an agent id and no user id, so no
  admin operation accepts them, and agent operations do not accept admin
  sessions. Lifetimes are the `AUTH_IDLE_SECONDS` and `AUTH_ABSOLUTE_SECONDS`
  values; the welcome page does not extend the idle time.
- **Remember me** (either sign-in method, `remember: true`) gives a session and
  cookie of 30 days, with no idle expiry and no sliding renewal. It is not
  configurable. Signing out, making the agent Inactive, and setting or resetting
  the password still end it at once.
- Attempts are limited to 10 per email (or link) and 30 per IP in 15 minutes, in
  buckets separate from the superadmin's. Sign-in errors are the same for an
  unknown email, a wrong password and an Inactive agent.
- **OTP sign-in:** an Active agent who has set a password enters their email
  address or mobile number (ten digits are read as Indian; otherwise include the
  country code). A six-digit code is **emailed to the account address**; SMS is
  not sent. The reply is the same when nothing matches and names no address. The
  code works once, for 10 minutes, and allows 5 wrong attempts. An agent has one
  live code at a time. Each email or mobile typed may ask once a minute and 5
  times an hour; requests and attempts are also limited per value and IP as
  below. Only keyed digests are kept (`agent_sign_in_codes`). Making the agent
  Inactive, changing their email, or setting or resetting the password cancels a
  pending code. The **Agent sign-in code** email template can be edited; while it
  is inactive, or email is not set up, no code can be requested. A sign-in by
  code appears in Activity Logs like a password sign-in.
- Making an agent Inactive ends their sessions immediately. Reactivating does not
  restore sessions or links.
- Activity Logs shows agent sessions as "Name (Agent)" with sign-in and sign-out,
  and `agent_invitation_requested`, `_sent` or `_failed` under the superadmin's
  session. No passwords, links or addresses are recorded.

Disposable-schema checks, no real email:
`cd artifacts/api-server && COMMUNICATION_POSTGRES_TESTS=1 PYTHONPATH=.:tests uv run --locked python -m unittest test_agent_sign_in -v`.

## Download Logs

Apply `0015_download_logs.sql` before starting this API version; without it,
exports are refused. The superadmin's account menu opens **Download Logs**
(`/api/auth/download-logs/view`, `/export`, `/export/count`). Every file is
returned through `logged_download()` in `download_log.py`: if its record cannot
be saved, no file is sent. Record details are encrypted per column; the download
time and owner ids stay plain for ordering and filtering, and a database trigger
blocks UPDATE and DELETE. Exporting the log is itself recorded.

At each start the API copies any waitlist export found only in the audit history
(for example, one made before this version) into the log, so this also works
where `migrate.py` is not run. It is safe to repeat. File name and record count
were never recorded for those, and older ones have no date scope; they show as
"Not recorded".

## Setup (no production action is automatic)

Apply migrations through the existing reviewed process before starting the new
API. `uv run --locked python artifacts/api-server/migrate.py apply` works in the
workspace; in the API image use `python migrate.py apply`. For a legacy database
without migration history, run `baseline` first: it verifies the existing
waitlist schema and records the original migration's checksum without changing
its tables. Do not modify an applied migration. Startup does not migrate.
The development post-merge script runs `migrate.py setup`: this baselines a
verified legacy waitlist schema only when migration history is absent, then
applies tracked SQL migrations. It does not use schema push, which would omit
the audit immutability trigger. Production still requires an operator-approved
migration; no production changes are made by this task.

Set `ADMIN_BOOTSTRAP_PASSWORD` in workspace/container secrets to the initial
password supplied by the owner (8–1024 characters). Never place its value in
source, SQL, command arguments, docs or logs. Restart the API. Provisioning is
transactional and serialized, creates `superadmin` and `admin@hablar.co.in`, and
never resets an existing user's password. Missing configuration creates no
default account/password. Remove the bootstrap secret after provisioning if
desired; keep it available securely for a new, empty environment.

### One-time operator password reset

The API deliberately has no public admin-password reset route. For an existing
UAT superadmin, deploy the matching API image first, then run the interactive
operator command from the directory containing the UAT Compose configuration:

```sh
docker compose run --rm --no-deps api python reset_admin_password.py
```

Run it from a terminal without `-T`. It requires confirmation of the fixed
superadmin email, prompts for the new password twice without echoing either
entry, and refuses non-interactive input. It connects only to the `DATABASE_URL`
and `SESSION_SECRET` already supplied to the API service. The transaction updates
the encrypted password verifier and revokes every session token for that account
together; a database failure rolls back both. It does not create a missing admin,
enable a disabled account, or change any other account. For a missing admin, use
the bootstrap procedure above instead.

The reset command writes no password to arguments or logs and exposes no HTTP
endpoint. Record the operator and reset time in the VPS change log. Afterward,
verify signed-out `GET /api/auth/session` returns 401 rather than 404, then sign
in at `/admin` using the new password. Do not change `SESSION_SECRET`.

Keep the **existing** `SESSION_SECRET` unchanged. Auth uses new HKDF domain
separation, independent of contact protection, and AES-256-GCM with fresh 96-bit
nonces and table/record/column/version binding. Email, role label, scrypt
verifier, enabled flag and timestamps are all encrypted. Scrypt uses a fresh
128-bit salt, N=131072, r=8, p=1, 32-byte output. It is one-way; encrypting the
stored verifier is an additional at-rest layer, not password encryption.
Key versions are validated; unknown versions fail closed. Future key rotation
requires a coordinated decrypt/re-encrypt and lookup-hash migration, never a
casual secret change. Existing waitlist encryption/derivation is unmodified.

Opaque UUIDs, foreign keys, keyed lookup hashes (including session token
digests), nullable token lookup for revocation, and key-version metadata remain
operational columns. No plaintext authentication dates or role labels are
stored in those columns. Migration history is operational metadata, not
authentication content.

## Encrypted columns

No table stores a JSON document. Every field of `agents`, `users`, `roles`,
`auth_sessions` and `auth_audit` has its own `bytea` column, including the
password verifier parts and pending sign-out details. A missing value is NULL.
Recent sign-in attempts are one `auth_throttle_attempts` row each. The column
list is `FIELDS` in `artifacts/api-server/auth_crypto.py`; a new field needs a
new migration, a schema entry and an entry there. Each value is encrypted
separately, bound to its table, record id, column and key version.

### Converting an existing database

`0009_encrypted_columns.sql` adds the columns. In the same transaction,
`migrate.py` (`apply` or `setup`) decrypts each old document, writes and
verifies the columns, then drops the old `payload` column. The audit update
trigger is disabled only inside that transaction. Any unreadable record,
unknown field, or missing or different `SESSION_SECRET` rolls everything back.
Rerunning after success does nothing.

- Stop the old API, run `python migrate.py apply` with the existing
  `SESSION_SECRET`, then start the new API. Neither version works against the
  other's schema.
- Take a database backup first. There is no reverse conversion, so returning to
  an older API image means restoring that backup.
- Do not convert with a schema push, which would drop the documents. The Drizzle
  config refuses to run while any `payload` column remains. A Replit Publish
  does not run this conversion either.

Check the conversion against disposable old-format records:
`CONVERSION_POSTGRES_TESTS=1 uv run --locked python -m unittest discover -s artifacts/api-server/tests -p test_encrypted_columns.py -v`.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `AUTH_IDLE_SECONDS` | `1800` | Server-enforced inactivity lifetime |
| `AUTH_ABSOLUTE_SECONDS` | `28800` | Non-sliding maximum lifetime |
| `AUTH_COOKIE_SECURE` | `true` | Secure cookie; use `false` only for isolated HTTP development |
| `AUTH_ALLOWED_ORIGINS` | empty | Optional comma-separated exact allowed browser origins when the reverse proxy changes Host |
| `AUTH_TRUSTED_PROXY_CIDRS` | empty | Explicit direct-peer proxy IPs/CIDRs permitted to supply one overwritten X-Forwarded-For address |

Lifetimes must be 1–604800 seconds. Configure known, narrow proxy CIDRs only;
never `0.0.0.0/0` or `::/0`. Uvicorn proxy-header rewriting is disabled so
untrusted forwarding headers cannot change the security principal's address.
Without trusted proxy configuration audits intentionally record the direct
peer. Nginx overwrites X-Forwarded-For; do not attach untrusted containers to a
trusted network. Cookies are HttpOnly, SameSite=Strict, host-only, scoped to
`/api/auth`; set and clear attributes match. Use HTTPS publicly.

Writes require `X-Hablar-Intent: admin` and an approved Origin; cross-site
Fetch Metadata is rejected. No permissive CORS is enabled. Payloads are bounded.
The application emits `SameSite=Strict`. In this workspace the external Replit
Preview proxy was observed rewriting it to `SameSite=None` while preserving
Secure and HttpOnly, to support the embedded preview. Origin/intent enforcement
is therefore mandatory even when the application asks for Strict. The direct
application response was verified as Strict; do not weaken production cookie
configuration to reproduce the preview's transport behavior.
Login errors do not disclose whether the email exists. Durable keyed account
and IP attempt windows limit attempts to 10/account and 30/IP per 15 minutes.
Counters survive restarts; they expire logically rather than locking accounts
permanently. Password KDF concurrency is bounded per process.

## Lifecycle and audit

- Login rotates the cookie and revokes any previous session in that browser.
  Session creation and login audit commit together, or neither succeeds.
- `GET /api/auth/session` authorizes without extending idle time. Only deliberate
  authenticated `POST /api/auth/activity` extends it. The minimal current UI has
  no keep-alive action or background activity writes.
- Each authorized request rejects expiry/revocation immediately. Startup and a
  30-second background reconciliation scan encrypted session histories in
  bounded batches. Row locks and deterministic event IDs make repeats safe.
- History stores start, last activity, idle/absolute deadlines, stop reason,
  effective stop time and processing time. Actual timeout is the earlier
  deadline, not the next request or cleanup time. Active stops are null.
  Timeout creates no invented logout event or end IP/browser. Closing a tab
  does nothing server-side.
- Explicit logout first commits token invalidation and an encrypted pending
  audit event. It then appends the audit and clears the pending copy. An audit
  failure returns 503 **after invalidation**, clears the cookie, and leaves the
  pending record for restart-safe reconciliation. A database failure before
  invalidation is not claimed as successful logout; the client offers retry.
- Audit records hold server UTC timestamp, event type, peer/trusted client IP,
  bounded user agent and relational user/session associations. Database trigger
  blocks audit UPDATE/DELETE. No audit viewer or management API is exposed.
- `auth_store.revoke_session(pool, session_id)` is a server-side operator
  primitive for exact-time revocation, not an HTTP endpoint. Do not manually
  delete session rows or edit token digests as a replacement for this primitive.

Launch-email bearer authorization remains separate and unchanged.

## Language Master

Signed-in superadmins can open `/admin/masters/languages` from Masters in the
workspace sidebar. Activity Logs remains available from navigation and the
profile menu. Language names are trimmed, limited to 100 characters, and unique
case-insensitively; new languages are Active. Deleting requires confirmation.
Status filters apply before pagination; server responses clamp unavailable pages.

The additive `0002_languages.sql` migration creates only the language catalog;
it does not alter contacts, authentication, or encryption. Apply it through the
same migration process above before starting this API version. Catalog names,
status and creation metadata are not authentication or personal data and are
stored as ordinary columns. There is no initial catalog.

Management endpoints live at `/api/auth/languages` (GET/POST),
`/api/auth/languages/{id}` (PUT/DELETE), and
`/api/auth/languages/{id}/status` (PATCH with an explicit status).
All require an active, enabled superadmin; writes reuse Origin, Fetch Metadata
and intent checks. The cookie path and session expiry policy are unchanged.

Focused disposable-schema checks:
`LANGUAGE_POSTGRES_TESTS=1 uv run --locked python -m unittest discover -s artifacts/api-server/tests -p test_languages.py -v`.
They exercise real PostgreSQL constraints and the ASGI endpoints, without
reading or changing the application's catalog or waitlist records.

## Waitlist contacts

`/admin/waitlist` shows signups (email, phone, signup date), newest first, to
the superadmin only. It reads `POST /api/auth/waitlist/view`, which requires an
active session plus the same Origin and intent checks as other writes. Each
successful call, including every page change and refresh, appends a
`contacts_viewed` audit event (no contact details) in the same transaction, so
contacts are not returned if the event cannot be saved. The events appear under
the viewing session in Activity Logs. There is no edit or delete.

Export CSV and Export Excel call `POST /api/auth/waitlist/export` with the same
superadmin, Origin and intent checks, and download every contact, newest first.
Each call appends `contacts_exported_csv` or `contacts_exported_xlsx` in the same
transaction. Files are built in memory and sent with `Cache-Control: no-store`.
In the CSV, a valid phone number is written as the constant formula
`="+919876543210"` so Excel keeps the `+` and every digit; other tools reading
the CSV will see that wrapper. Other values starting with a formula character get
a leading apostrophe. The workbook stores every contact value as a text cell.
A downloaded file holds readable contacts and is outside the application's
encryption and audit protection. No migration is needed.

## Settings

`/admin/settings` (from the profile menu) has three sections; the third,
**Templates**, is described [below](#message-templates). **General** holds the
system timezone, date format and time format. **Communication** is one screen with
**Email** and **SMS** tabs.

Apply `0010_communication_settings.sql` and
`0016_communication_configurations.sql` through the migration process above
before starting this API version. Without them the API cannot tell what is
saved, so it sends no email at all.

### Configurations

Each tab lists its saved configurations as cards. **Add configuration** and
**Edit** open a popup; **Load latest settings** reads them again. A channel can
hold several configurations with exactly one default. The first one added
becomes the default, and **Set as default** moves it. Configurations cannot be
deleted or disabled. Saving never connects to a server or sends a message, so a
card does not say whether a connection works.

An Email configuration has a name, SMTP host and port, security (STARTTLS or
SSL/TLS), username, password, sender name, sender email and an optional
administrator notification address. SMTP is the only connection type. An SMS
configuration has a name, provider name, API URL, API key, optional API secret
and sender ID.

The settings saved before this version are the first, default configuration on
each tab, named "Email (SMTP)" and "SMS", with sender name HABLAR. The rows are
unchanged, so their encrypted values need no conversion. An email configuration
with no stored security mode uses TLS on port 465 and STARTTLS otherwise, as
before. Column defaults alone carry the old row over, so this also holds where
the production schema is applied by Replit Publish instead of `migrate.py`.

### API

Every operation needs an active superadmin session, and every write also needs
the same Origin and intent checks as other writes. Replace `{channel}` with
`email` or `sms`:

| Request | Activity Logs event |
| --- | --- |
| `GET /api/auth/settings/{channel}` | none |
| `POST /api/auth/settings/{channel}` | `{channel}_configuration_created` |
| `PUT /api/auth/settings/{channel}/{id}` | `{channel}_settings_updated` |
| `POST /api/auth/settings/{channel}/{id}/default` | `{channel}_default_changed` |

The event holds no setting values and is written in the same transaction, so
nothing is saved if it cannot be written.

SMTP username, password, from address and administrator address, and the SMS API
key, API secret and sender ID, are encrypted with the authentication derivation
(they depend on the same unchanged `SESSION_SECRET`). Each value is bound to
its table, row id and column. Names, sender name, SMTP host, port and security,
and the SMS provider name and API URL, are ordinary columns.

Passwords, keys and secrets are write-only: responses only say whether one is
saved, and a blank field keeps it. Changing the SMTP host requires the password
again. Changing the SMS API URL requires the key again, and the secret if one is
saved. A saved API secret can be replaced but not removed from this screen.

### Which email settings are used

- No Email configuration saved: the `SMTP_*` and `ADMIN_NOTIFICATION_EMAIL`
  environment secrets, as before. The Email tab says so, without showing their
  values.
- Saved: only the default configuration, for every email, from the next send
  without a restart. Nothing is taken from the environment or another
  configuration, so a blank administrator address means no administrator notices.
- A default that cannot be read: no email is sent and there is no fallback.
  Signups and agent registrations are still saved.

SMS settings are stored only. The app does not send SMS; SMS sending, when
added, is to use the default SMS configuration.

Disposable-schema checks with test data and no real email:
`COMMUNICATION_POSTGRES_TESTS=1 uv run --locked python -m unittest discover -s artifacts/api-server/tests -p test_communication_settings.py -v`.

## Message templates

`/admin/settings/templates` lists an email and an SMS template for each event,
filtered by audience, channel and event.

| Event | Audience filter | Sent to | Placeholders |
|---|---|---|---|
| Waitlist confirmation | All audiences only | The person signing up | `{{signup_time}}` |
| Admin new-signup notice | Admin | Administrator notification address | `{{submission_time}}` |
| New agent registration notice | Admin | Administrator notification address | `{{registration_time}}` |
| Agent invitation | Agents | The invited agent | `{{agent_name}}`, `{{invitation_link}}`, `{{link_expiry}}` |
| Agent sign-in code (email only) | Agents | The agent signing in | `{{verification_code}}`, `{{expiry_minutes}}` |

An invitation email must keep `{{invitation_link}}` in both versions. Its preview
and test send use a sample link that does not work. There are no Callers events.
The one-time launch update is not a template and cannot be edited here.

Apply `0012_message_templates.sql` through the migration process above before
starting this API version. Without the table the API cannot read the toggles, so
these three emails are skipped (signups and registrations are still saved).

- **Defaults** are in `artifacts/api-server/email_delivery.py`. Only changes are
  stored, so applying the migration alters nothing about what is sent, and
  **Restore default** removes the saved wording (the toggle stays as it is). The
  agent registration notice is plain text by default; adding HTML sends both.
- **Editing:** subject (one line, up to 200 characters), HTML (up to 50,000) and
  plain text (up to 10,000); an SMS has a message of up to 1,000. Only the
  event's placeholders are accepted, and their values are escaped in HTML.
  Templates are ordinary (unencrypted) columns: do not put personal data or
  secrets in them.
- **Logo:** the inline logo is attached when the HTML refers to
  `cid:hablar-email-logo`.
- **Preview** renders what is on screen with the current time as sample data, in
  a sandboxed frame that cannot run scripts. Remote images in edited HTML do load.
- **Test send** sends what is on screen to one address with the settings every
  email uses (saved, otherwise environment), even if the template is inactive.
  Limited to 5 a minute and 30 an hour per superadmin; the count is held in
  memory and resets on restart.
- **Inactive** email is not sent. The waitlist delivery log records `skipped`
  with reason `template_inactive`. Agent registrations have no delivery log, so
  the skip appears only in the server log.
- **Failures:** if a template cannot be read, the email is skipped
  (`template_unavailable`). If saved wording is unusable, the default is sent.
  Neither affects the saved signup or registration.
- **SMS is not sent.** Its wording and toggle are stored for later.

`/api/auth/templates` operations require an active superadmin session; all but
reads also require the Origin and intent checks. Saving, restoring, turning on or
off and requesting a test each append a `template_*` audit event naming the
template, with no wording or addresses, and do nothing if it cannot be written.
A test event means a send was requested, not that the mail server accepted it.

Disposable-schema checks, no real email:
`cd artifacts/api-server && COMMUNICATION_POSTGRES_TESTS=1 PYTHONPATH=.:tests uv run --locked python -m unittest test_message_templates -v`.

## Crawler handling

All three route roots and descendants receive initial noindex metadata in Vite
development. Static generation emits private route HTML; Vite preview and nginx
serve the private head rather than the public home fallback for descendants.
Client navigation also updates metadata. Robots disallows these roots; the
public sitemap remains limited to `/` and `/privacy`. Other static hosts must
rewrite private roots/descendants to `/admin/index.html`, not `/index.html`.
Crawler directives are not access control; the API enforces sessions/roles.

No regression suites, release checks or release builds are authorized for this
change. Use only direct feature-specific verification, with disposable
authentication fixtures for invalid passwords/throttling.

### Verification performed

- Direct isolated-schema checks passed for provisioning, bounded input, CSRF,
  login and cookie attributes, read-only refresh, deliberate activity, rotation,
  idle/absolute expiry, restart-style reconciliation, revocation, logout,
  encrypted history/audits, throttling and audit immutability.
- Injected audit failures verified atomic login rollback, committed logout
  invalidation, and idempotent recovery of the encrypted pending logout event.
  Disposable schema was removed afterward; the requested account was not used
  for invalid-password or throttling checks.
- The requested account completed browser login, refresh and logout. An aborted
  logout kept the signed-in screen with an honest retry message; retry cleared
  the cookie and refresh stayed logged out.
- Browser checks found no horizontal overflow or unnamed controls on portal,
  login and signed-in screens at 320, 768 and 1280 pixels wide.
- Direct private-route HTML/robots/sitemap checks passed, including descendants.
  The static-head generator and preview middleware were checked directly,
  without a release build.
- Not verified: a built production image/nginx runtime or deployed production
  behavior. No deployment, release builds, regression suites or release checks
  were run. The browser's login-Origin measurement was inconclusive, but login
  succeeded through the server's mandatory Origin check and isolated cross-origin
  requests were rejected.
