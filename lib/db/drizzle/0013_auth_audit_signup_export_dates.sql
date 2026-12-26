-- Record export scope without storing any contact values.
ALTER TABLE auth_audit
    ADD COLUMN start_date bytea,
    ADD COLUMN end_date bytea,
    ADD COLUMN date_range_recorded bytea;
