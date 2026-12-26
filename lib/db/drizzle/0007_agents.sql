CREATE TABLE agents (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    payload bytea NOT NULL,
    key_version smallint NOT NULL,
    email_lookup_hash bytea NOT NULL,
    mobile_lookup_hash bytea NOT NULL,
    source varchar(5) NOT NULL,
    status varchar(8) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT agents_source_check CHECK (source IN ('self', 'admin')),
    CONSTRAINT agents_status_check CHECK (status IN ('Active', 'Inactive'))
);
CREATE UNIQUE INDEX agents_email_lookup_hash_unique ON agents (email_lookup_hash);
CREATE UNIQUE INDEX agents_mobile_lookup_hash_unique ON agents (mobile_lookup_hash);
CREATE INDEX agents_order_idx ON agents (created_at, id);
