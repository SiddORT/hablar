-- Listeners who registered publicly and verified their email. Additive only.
-- Each personal field is encrypted in its own column (auth_crypto.py).
CREATE TABLE listeners (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    first_name bytea,
    last_name bytea,
    email bytea,
    mobile_country bytea,
    mobile bytea,
    gender bytea,
    date_of_birth bytea,
    -- No foreign key: the preference outlives a deleted language, under the name it had.
    language_id bytea,
    language_name bytea,
    key_version smallint NOT NULL,
    email_lookup_hash bytea NOT NULL,
    mobile_lookup_hash bytea,
    consent_at timestamptz NOT NULL,
    privacy_notice_version varchar(40) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX listeners_email_lookup_hash_unique ON listeners (email_lookup_hash);
CREATE UNIQUE INDEX listeners_mobile_lookup_hash_unique ON listeners (mobile_lookup_hash);
CREATE INDEX listeners_order_idx ON listeners (created_at, id);

-- One emailed code per address, kept apart from listeners until it is verified.
-- Holds keyed digests only: no address, code or registration details.
CREATE TABLE listener_verifications (
    email_lookup_hash bytea PRIMARY KEY,
    code_digest bytea,
    expires_at timestamptz,
    attempts smallint NOT NULL DEFAULT 0,
    sent_at timestamptz,
    window_started_at timestamptz NOT NULL,
    sends smallint NOT NULL
);
