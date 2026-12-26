-- What a self-registering applicant agreed to; empty for earlier and admin-added agents.
ALTER TABLE agents ADD COLUMN consent_at timestamptz, ADD COLUMN privacy_notice_version varchar(40);
