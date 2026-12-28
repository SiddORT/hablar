-- Agent self-service profile: change codes and chosen call issues. Additive only.

-- One row per agent and kind of change (email or mobile), for the code and its
-- resend limits. Holds keyed digests only: no address, number or code.
CREATE TABLE agent_profile_codes (
    email_lookup_hash bytea PRIMARY KEY,
    code_digest bytea,
    expires_at timestamptz,
    attempts smallint NOT NULL DEFAULT 0,
    sent_at timestamptz,
    window_started_at timestamptz NOT NULL,
    sends smallint NOT NULL
);

-- The issues each agent wants to take calls for. A deleted issue drops out.
CREATE TABLE agent_issues (
    agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    PRIMARY KEY (agent_id, issue_id)
);
CREATE INDEX agent_issues_issue_idx ON agent_issues (issue_id);

-- Set when the agent made the last change, so it is never credited to an admin.
ALTER TABLE agents ADD COLUMN updated_by_agent boolean NOT NULL DEFAULT false;
