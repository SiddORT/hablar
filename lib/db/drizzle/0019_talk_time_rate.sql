-- Minutes of talk time that 1 HABLAR coin is worth, and every change to that number.
-- Additive only. The rate is recorded only: nothing uses it yet.
CREATE TABLE talk_time_rate (
    id smallint PRIMARY KEY DEFAULT 1,
    -- NULL until the superadmin saves a first rate; there is no default.
    minutes integer,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT talk_time_rate_single_check CHECK (id = 1),
    CONSTRAINT talk_time_rate_minutes_check CHECK (minutes BETWEEN 1 AND 1440)
);
CREATE TABLE talk_time_rate_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    -- NULL for the first save.
    previous_value integer,
    new_value integer NOT NULL,
    changed_by uuid NOT NULL REFERENCES users(id),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT talk_time_rate_history_values_check CHECK (
        previous_value BETWEEN 1 AND 1440 AND new_value BETWEEN 1 AND 1440
        AND previous_value IS DISTINCT FROM new_value)
);
CREATE FUNCTION talk_time_rate_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Talk time rate history records are append-only';
END;
$$;
CREATE TRIGGER talk_time_rate_history_no_changes BEFORE UPDATE OR DELETE ON talk_time_rate_history
    FOR EACH ROW EXECUTE FUNCTION talk_time_rate_history_immutable();
CREATE TRIGGER talk_time_rate_history_no_truncate BEFORE TRUNCATE ON talk_time_rate_history
    FOR EACH STATEMENT EXECUTE FUNCTION talk_time_rate_history_immutable();
