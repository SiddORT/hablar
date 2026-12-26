-- Several named Email (SMTP) and SMS configurations, one of them the default.
-- The saved row keeps its id, so its encrypted values (bound to table, id and
-- column) stay readable. Column defaults alone turn it into the first, default
-- configuration, so a schema-only change carries it over too. A NULL security
-- mode means the earlier behaviour: TLS on port 465, otherwise STARTTLS.
ALTER TABLE smtp_settings
    DROP CONSTRAINT smtp_settings_single_check,
    ALTER COLUMN id DROP DEFAULT,
    ADD COLUMN name varchar(100) NOT NULL DEFAULT 'Email (SMTP)',
    ADD COLUMN sender_name varchar(100) NOT NULL DEFAULT 'HABLAR',
    ADD COLUMN security varchar(8),
    ADD COLUMN is_default boolean NOT NULL DEFAULT true,
    ADD CONSTRAINT smtp_settings_security_check CHECK (security IN ('starttls', 'tls'));
CREATE UNIQUE INDEX smtp_settings_default_unique ON smtp_settings (is_default) WHERE is_default;

ALTER TABLE sms_settings
    DROP CONSTRAINT sms_settings_single_check,
    ALTER COLUMN id DROP DEFAULT,
    ADD COLUMN name varchar(100) NOT NULL DEFAULT 'SMS',
    ADD COLUMN is_default boolean NOT NULL DEFAULT true;
CREATE UNIQUE INDEX sms_settings_default_unique ON sms_settings (is_default) WHERE is_default;
