-- Distinguish an invitation from a password reset in the shared per-agent link slot.
ALTER TABLE agent_invitations ADD COLUMN link_type bytea;
