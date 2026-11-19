ALTER TABLE issues DROP CONSTRAINT issues_description_check;
ALTER TABLE issues ALTER COLUMN description SET DEFAULT '';
ALTER TABLE issues ADD CONSTRAINT issues_description_check CHECK (description = btrim(description));
