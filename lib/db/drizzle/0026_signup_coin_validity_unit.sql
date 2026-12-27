-- Signup coin validity is a number plus the unit it was saved in: days or months.
-- Additive: rows saved before this get 'days' from the column defaults, so no history row is rewritten.
-- signup_coin_validity.days keeps its name (a rename risks losing data) and now holds the number in `unit`.
-- A null number means no expiry, so a history entry may now record that the expiry was cleared.
ALTER TABLE signup_coin_validity
    ADD COLUMN unit varchar(6) NOT NULL DEFAULT 'days',
    DROP CONSTRAINT signup_coin_validity_days_check,
    ADD CONSTRAINT signup_coin_validity_value_unit_check CHECK (
        unit IN ('days', 'months')
        AND days BETWEEN 1 AND CASE unit WHEN 'days' THEN 3650 ELSE 120 END);
ALTER TABLE signup_coin_validity_history
    -- A unit means nothing where its value is NULL.
    ADD COLUMN previous_unit varchar(6) NOT NULL DEFAULT 'days',
    ADD COLUMN new_unit varchar(6) NOT NULL DEFAULT 'days',
    ALTER COLUMN new_value DROP NOT NULL,
    DROP CONSTRAINT signup_coin_validity_history_values_check,
    ADD CONSTRAINT signup_coin_validity_history_value_unit_check CHECK (
        previous_unit IN ('days', 'months') AND new_unit IN ('days', 'months')
        AND previous_value BETWEEN 1 AND CASE previous_unit WHEN 'days' THEN 3650 ELSE 120 END
        AND new_value BETWEEN 1 AND CASE new_unit WHEN 'days' THEN 3650 ELSE 120 END);
ALTER TABLE signup_coin_validity_history
    -- Separate, because a NULL in the range check above must not hide an unchanged entry.
    ADD CONSTRAINT signup_coin_validity_history_changed_check CHECK (
        previous_value IS DISTINCT FROM new_value
        OR (new_value IS NOT NULL AND previous_unit <> new_unit));
