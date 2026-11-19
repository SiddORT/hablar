-- Additive only: existing contact storage and migration checksums are unchanged.
CREATE TABLE roles (
    id uuid PRIMARY KEY,
    lookup_hash bytea NOT NULL UNIQUE,
    payload bytea NOT NULL,
    key_version smallint NOT NULL
);
CREATE TABLE users (
    id uuid PRIMARY KEY,
    role_id uuid NOT NULL REFERENCES roles(id),
    email_lookup_hash bytea NOT NULL UNIQUE,
    payload bytea NOT NULL,
    key_version smallint NOT NULL
);
CREATE TABLE auth_sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id),
    token_hash bytea UNIQUE,
    payload bytea NOT NULL,
    key_version smallint NOT NULL
);
CREATE INDEX auth_sessions_user_idx ON auth_sessions(user_id);
CREATE TABLE auth_audit (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users(id),
    session_id uuid NOT NULL REFERENCES auth_sessions(id),
    payload bytea NOT NULL,
    key_version smallint NOT NULL
);
CREATE INDEX auth_audit_session_idx ON auth_audit(session_id);
CREATE TABLE auth_throttles (
    lookup_hash bytea PRIMARY KEY,
    payload bytea NOT NULL,
    key_version smallint NOT NULL
);
CREATE FUNCTION auth_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Authentication audit records are append-only';
END;
$$;
CREATE TRIGGER auth_audit_no_changes BEFORE UPDATE OR DELETE ON auth_audit
    FOR EACH ROW EXECUTE FUNCTION auth_audit_immutable();
