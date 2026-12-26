-- Agent sign-in with a one-time code. Additive only.
-- One row per email or mobile number typed (matching an account or not), for the
-- resend limits. Holds keyed digests only: no address, number or code.
CREATE TABLE agent_sign_in_codes (
    lookup_hash bytea PRIMARY KEY,
    agent_id uuid REFERENCES agents(id) ON DELETE CASCADE,
    code_digest bytea,
    expires_at timestamptz,
    attempts smallint NOT NULL DEFAULT 0,
    sent_at timestamptz,
    window_started_at timestamptz NOT NULL,
    sends smallint NOT NULL
);
CREATE INDEX agent_sign_in_codes_agent_idx ON agent_sign_in_codes (agent_id);
