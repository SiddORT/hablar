-- Agent training: materials, per-agent assignments, progress and history. Additive only.

CREATE TABLE training_materials (
    id uuid PRIMARY KEY,
    kind varchar(8) NOT NULL,
    title varchar(150) NOT NULL,
    description varchar(1000) NOT NULL DEFAULT '',
    display_order integer NOT NULL DEFAULT 0,
    status varchar(8) NOT NULL DEFAULT 'Active',
    url varchar(500),
    provider varchar(8),
    video_id varchar(80),
    duration_seconds double precision,
    file_name varchar(200),
    file_type varchar(4),
    file_size integer,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz,
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    CONSTRAINT training_materials_status_check CHECK (status IN ('Active', 'Inactive')),
    CONSTRAINT training_materials_content_check CHECK (
        (kind = 'video' AND url IS NOT NULL AND provider IN ('youtube', 'vimeo', 'other') AND file_type IS NULL)
        OR (kind = 'document' AND url IS NULL AND file_name IS NOT NULL
            AND file_type IN ('pdf', 'doc', 'docx', 'ppt', 'pptx')))
);

-- The uploaded document, encrypted by the API (auth_crypto.py).
CREATE TABLE training_material_files (
    material_id uuid PRIMARY KEY REFERENCES training_materials(id),
    content bytea NOT NULL,
    key_version smallint NOT NULL
);

CREATE TABLE training_material_changes (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    material_id uuid NOT NULL REFERENCES training_materials(id),
    field varchar(32) NOT NULL,
    previous_value text,
    new_value text,
    changed_by uuid REFERENCES users(id),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX training_material_changes_material_idx ON training_material_changes (material_id, id);

CREATE TABLE training_assignments (
    id uuid PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(id),
    material_id uuid NOT NULL REFERENCES training_materials(id),
    assigned_by uuid REFERENCES users(id),
    assigned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    removed_by uuid REFERENCES users(id),
    removed_at timestamptz
);
CREATE UNIQUE INDEX training_assignments_current_unique
    ON training_assignments (agent_id, material_id) WHERE removed_at IS NULL;
CREATE INDEX training_assignments_material_idx ON training_assignments (material_id);

CREATE TABLE training_progress (
    assignment_id uuid PRIMARY KEY REFERENCES training_assignments(id),
    first_opened_at timestamptz,
    last_viewed_at timestamptz,
    -- When the document was fetched, or the outside video link followed.
    content_opened_at timestamptz,
    seconds_spent double precision NOT NULL DEFAULT 0,
    -- How far real time has been credited, so reports cannot claim the same time twice.
    clock_at timestamptz,
    watched jsonb NOT NULL DEFAULT '[]',
    duration_seconds double precision,
    position_seconds double precision NOT NULL DEFAULT 0,
    completed_at timestamptz
);

-- One sitting with one material: what was opened, when and for how long.
CREATE TABLE training_views (
    id uuid PRIMARY KEY,
    assignment_id uuid NOT NULL REFERENCES training_assignments(id),
    started_at timestamptz NOT NULL,
    seconds double precision NOT NULL DEFAULT 0
);
CREATE INDEX training_views_assignment_idx ON training_views (assignment_id);

-- One row per email due to an agent for one assignment action.
CREATE TABLE training_notices (
    id uuid PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(id),
    status varchar(8) NOT NULL DEFAULT 'pending',
    failure varchar(300),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    attempted_at timestamptz,
    CONSTRAINT training_notices_status_check CHECK (status IN ('pending', 'sent', 'failed'))
);
CREATE INDEX training_notices_agent_idx ON training_notices (agent_id, created_at);

CREATE TABLE training_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(id),
    assignment_id uuid REFERENCES training_assignments(id),
    view_id uuid REFERENCES training_views(id),
    event varchar(16) NOT NULL,
    user_id uuid REFERENCES users(id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT training_events_event_check CHECK (event IN
        ('assigned', 'removed', 'opened', 'completed', 'email_sent', 'email_failed'))
);
CREATE INDEX training_events_agent_idx ON training_events (agent_id, id);

CREATE FUNCTION training_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Training history records are append-only';
END;
$$;
CREATE TRIGGER training_events_no_changes BEFORE UPDATE OR DELETE ON training_events
    FOR EACH ROW EXECUTE FUNCTION training_history_immutable();
CREATE TRIGGER training_events_no_truncate BEFORE TRUNCATE ON training_events
    FOR EACH STATEMENT EXECUTE FUNCTION training_history_immutable();
CREATE TRIGGER training_material_changes_no_changes BEFORE UPDATE OR DELETE ON training_material_changes
    FOR EACH ROW EXECUTE FUNCTION training_history_immutable();
CREATE TRIGGER training_material_changes_no_truncate BEFORE TRUNCATE ON training_material_changes
    FOR EACH STATEMENT EXECUTE FUNCTION training_history_immutable();
