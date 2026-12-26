-- SMTP and SMS settings, one column per value. bytea columns are encrypted by
-- the API with the authentication derivation (auth_crypto.py). No row means
-- nothing has been saved: email then uses the environment secrets.
CREATE TABLE smtp_settings (
    id smallint PRIMARY KEY DEFAULT 1,
    host varchar(253) NOT NULL,
    port integer NOT NULL,
    username bytea NOT NULL,
    password bytea NOT NULL,
    from_address bytea NOT NULL,
    admin_address bytea,
    key_version smallint NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT smtp_settings_single_check CHECK (id = 1),
    CONSTRAINT smtp_settings_port_check CHECK (port BETWEEN 1 AND 65535)
);
CREATE TABLE sms_settings (
    id smallint PRIMARY KEY DEFAULT 1,
    provider_name varchar(100) NOT NULL,
    api_url varchar(500) NOT NULL,
    api_key bytea NOT NULL,
    api_secret bytea,
    sender_id bytea NOT NULL,
    key_version smallint NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT sms_settings_single_check CHECK (id = 1)
);
