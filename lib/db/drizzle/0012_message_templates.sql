-- Superadmin changes to email and SMS templates. No row, or a NULL body, means
-- the default wording in the API (email_delivery.py), so applying this changes
-- nothing about what is sent. A new row is active.
CREATE TABLE message_templates (
    event varchar(40) NOT NULL,
    channel varchar(8) NOT NULL,
    subject varchar(200),
    html text,
    body text,
    active boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT message_templates_pkey PRIMARY KEY (event, channel),
    CONSTRAINT message_templates_channel_check CHECK (channel IN ('email', 'sms'))
);
