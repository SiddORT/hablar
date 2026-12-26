-- Agent sign-in. bytea columns are encrypted or keyed hashes made by the API.
-- id is the agent's id: one password and one invitation link per agent.
CREATE TABLE agent_credentials (
    id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    password_algorithm bytea,
    password_salt bytea,
    password_digest bytea,
    key_version smallint NOT NULL
);
-- token_hash is NULL once the link is used or invalidated. sent_at stays NULL
-- until the mail server accepts an invitation.
CREATE TABLE agent_invitations (
    id uuid PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
    token_hash bytea UNIQUE,
    sent_at bytea,
    expires_at bytea,
    key_version smallint NOT NULL
);
-- A session and its sign-in and sign-out events belong to a user or to an agent.
ALTER TABLE auth_sessions ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE auth_sessions ADD COLUMN agent_id uuid REFERENCES agents(id);
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_owner_check CHECK (num_nonnulls(user_id, agent_id) = 1);
CREATE INDEX auth_sessions_agent_idx ON auth_sessions (agent_id);
ALTER TABLE auth_audit ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE auth_audit ADD COLUMN agent_id uuid REFERENCES agents(id);
ALTER TABLE auth_audit ADD CONSTRAINT auth_audit_owner_check CHECK (num_nonnulls(user_id, agent_id) = 1);
