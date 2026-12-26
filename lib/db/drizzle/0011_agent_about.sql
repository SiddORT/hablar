-- The applicant's own introduction, encrypted like the other personal agent details.
ALTER TABLE agents ADD COLUMN about bytea;
