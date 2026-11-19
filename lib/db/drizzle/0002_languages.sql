CREATE TABLE languages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name varchar(100) NOT NULL,
    status varchar(8) NOT NULL DEFAULT 'Active',
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT languages_name_check CHECK (length(btrim(name)) > 0 AND name = btrim(name)),
    CONSTRAINT languages_status_check CHECK (status IN ('Active', 'Inactive'))
);
CREATE UNIQUE INDEX languages_name_unique ON languages (lower(btrim(name)));
CREATE INDEX languages_order_idx ON languages (created_at, id);
