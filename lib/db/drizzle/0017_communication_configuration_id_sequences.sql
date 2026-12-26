-- Configuration IDs are part of the encryption context. Keep the allocation
-- counters outside the rows so deleting the highest ID cannot reuse it.
CREATE SEQUENCE smtp_settings_id_seq AS integer MINVALUE 1 MAXVALUE 32767 START 1;
SELECT setval(
    'smtp_settings_id_seq',
    COALESCE(max(id), 1),
    max(id) IS NOT NULL
) FROM smtp_settings;

CREATE SEQUENCE sms_settings_id_seq AS integer MINVALUE 1 MAXVALUE 32767 START 1;
SELECT setval(
    'sms_settings_id_seq',
    COALESCE(max(id), 1),
    max(id) IS NOT NULL
) FROM sms_settings;
