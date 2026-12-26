-- Additive only: who created and last updated each record. Existing rows stay unknown.
ALTER TABLE languages
    ADD COLUMN created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN updated_at timestamptz;
ALTER TABLE issues
    ADD COLUMN created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN updated_at timestamptz;
-- Agents already have updated_at; it equals created_at until the first change.
ALTER TABLE agents
    ADD COLUMN created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN updated_by uuid REFERENCES users(id) ON DELETE SET NULL;
