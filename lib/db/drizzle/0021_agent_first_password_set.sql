-- When the agent first set a password, encrypted by the API. Carried over when the
-- password is replaced. Existing passwords stay NULL: the real date is unknown.
ALTER TABLE agent_credentials ADD COLUMN first_set_at bytea;
