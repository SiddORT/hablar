-- Starting list for Issue Master. Runs once, so later edits and deletions are kept.
-- Names that already exist (in any letter case) are left untouched.
INSERT INTO issues (name, created_at)
SELECT seed.name, now() + seed.position * interval '1 microsecond'
FROM unnest(ARRAY[
    'Relationships', 'Heartbreak', 'Friendships', 'Family', 'Sex', 'Guilt', 'Financial',
    'Work', 'Marriage', 'Grief', 'Loss', 'Trauma', 'Shame'
]) WITH ORDINALITY AS seed(name, position)
ON CONFLICT DO NOTHING;
