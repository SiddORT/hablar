-- Verified agent registration, caller passwords and caller sign-in. Additive only.

-- One emailed code per address, as for listener_verifications. Keyed digests only.
CREATE TABLE agent_verifications (
    email_lookup_hash bytea PRIMARY KEY,
    code_digest bytea,
    expires_at timestamptz,
    attempts smallint NOT NULL DEFAULT 0,
    sent_at timestamptz,
    window_started_at timestamptz NOT NULL,
    sends smallint NOT NULL
);
CREATE TABLE caller_sign_in_codes (
    email_lookup_hash bytea PRIMARY KEY,
    code_digest bytea,
    expires_at timestamptz,
    attempts smallint NOT NULL DEFAULT 0,
    sent_at timestamptz,
    window_started_at timestamptz NOT NULL,
    sends smallint NOT NULL
);

-- id is the caller's id. The salted scrypt value, each part encrypted (auth_crypto.py).
CREATE TABLE caller_credentials (
    id uuid PRIMARY KEY REFERENCES listeners(id) ON DELETE CASCADE,
    password_algorithm bytea,
    password_salt bytea,
    password_digest bytea,
    key_version smallint NOT NULL
);

-- Kept apart from superadmin and agent sessions. Only a keyed digest of the token.
CREATE TABLE caller_sessions (
    token_hash bytea PRIMARY KEY,
    listener_id uuid NOT NULL REFERENCES listeners(id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    idle_expires_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX caller_sessions_listener_idx ON caller_sessions (listener_id);
