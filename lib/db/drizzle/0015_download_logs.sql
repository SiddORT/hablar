-- One row per file handed out. bytea columns are encrypted by the API.
-- downloaded_at stays plain so the list can be ordered, filtered and paged.
-- Earlier waitlist exports are copied from auth_audit by the API at startup.
CREATE TABLE download_logs (
    id uuid PRIMARY KEY,
    user_id uuid REFERENCES users(id),
    agent_id uuid REFERENCES agents(id),
    downloaded_at timestamptz NOT NULL,
    file_name bytea,
    file_type bytea,
    source bytea,
    record_count bytea,
    start_date bytea,
    end_date bytea,
    date_range_recorded bytea,
    ip bytea,
    user_agent bytea,
    key_version smallint NOT NULL,
    CONSTRAINT download_logs_owner_check CHECK (num_nonnulls(user_id, agent_id) = 1)
);
CREATE INDEX download_logs_downloaded_at_idx ON download_logs (downloaded_at, id);
CREATE FUNCTION download_logs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Download log records are append-only';
END;
$$;
CREATE TRIGGER download_logs_no_changes BEFORE UPDATE OR DELETE ON download_logs
    FOR EACH ROW EXECUTE FUNCTION download_logs_immutable();
