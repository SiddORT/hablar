CREATE TABLE issues (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name varchar(100) NOT NULL,
    description varchar(2000) NOT NULL,
    status varchar(8) NOT NULL DEFAULT 'Active',
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT issues_name_check CHECK (length(btrim(name)) > 0 AND name = btrim(name)),
    CONSTRAINT issues_description_check CHECK (length(btrim(description)) > 0 AND description = btrim(description)),
    CONSTRAINT issues_status_check CHECK (status IN ('Active', 'Inactive'))
);
CREATE UNIQUE INDEX issues_name_unique ON issues (lower(btrim(name)));
CREATE INDEX issues_order_idx ON issues (created_at, id);
