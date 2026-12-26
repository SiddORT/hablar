-- One encrypted column per field. The old documents are converted and dropped by
-- artifacts/api-server/encrypted_columns.py, inside this migration's transaction.
ALTER TABLE agents
    ADD COLUMN name bytea,
    ADD COLUMN date_of_birth bytea,
    ADD COLUMN pincode bytea,
    ADD COLUMN city bytea,
    ADD COLUMN state bytea,
    ADD COLUMN country bytea,
    ADD COLUMN address_line1 bytea,
    ADD COLUMN address_line2 bytea,
    ADD COLUMN email bytea,
    ADD COLUMN mobile_country bytea,
    ADD COLUMN mobile bytea;
ALTER TABLE users
    ADD COLUMN email bytea,
    ADD COLUMN name bytea,
    ADD COLUMN display_name bytea,
    ADD COLUMN enabled bytea,
    ADD COLUMN created_at bytea,
    ADD COLUMN password_algorithm bytea,
    ADD COLUMN password_salt bytea,
    ADD COLUMN password_digest bytea;
ALTER TABLE roles
    ADD COLUMN label bytea,
    ADD COLUMN created_at bytea;
ALTER TABLE auth_sessions
    ADD COLUMN start_time bytea,
    ADD COLUMN last_activity bytea,
    ADD COLUMN idle_deadline bytea,
    ADD COLUMN absolute_deadline bytea,
    ADD COLUMN stop_time bytea,
    ADD COLUMN stop_reason bytea,
    ADD COLUMN processed_at bytea,
    ADD COLUMN login_event_id bytea,
    ADD COLUMN logout_event_id bytea,
    ADD COLUMN pending_logout_event bytea,
    ADD COLUMN pending_logout_timestamp bytea,
    ADD COLUMN pending_logout_ip bytea,
    ADD COLUMN pending_logout_user_agent bytea;
ALTER TABLE auth_audit
    ADD COLUMN event bytea,
    ADD COLUMN occurred_at bytea,
    ADD COLUMN ip bytea,
    ADD COLUMN user_agent bytea;
CREATE TABLE auth_throttle_attempts (
    id uuid PRIMARY KEY,
    throttle_lookup_hash bytea NOT NULL REFERENCES auth_throttles(lookup_hash) ON DELETE CASCADE,
    attempted_at bytea,
    key_version smallint NOT NULL
);
CREATE INDEX auth_throttle_attempts_throttle_idx ON auth_throttle_attempts (throttle_lookup_hash);
