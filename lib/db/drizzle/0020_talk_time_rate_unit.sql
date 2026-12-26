-- The talk time rate is a number plus the unit it was saved in: seconds or minutes.
-- Additive: rows saved before this get 'minutes' from the column defaults, so no history row is rewritten.
-- talk_time_rate.minutes keeps its name (a rename risks losing data) and now holds the number in `unit`.
ALTER TABLE talk_time_rate
    ADD COLUMN unit varchar(7) NOT NULL DEFAULT 'minutes',
    DROP CONSTRAINT talk_time_rate_minutes_check,
    ADD CONSTRAINT talk_time_rate_value_unit_check CHECK (
        unit IN ('seconds', 'minutes')
        AND minutes BETWEEN 1 AND CASE unit WHEN 'seconds' THEN 86400 ELSE 1440 END);
ALTER TABLE talk_time_rate_history
    -- Means nothing where previous_value is NULL (the first save).
    ADD COLUMN previous_unit varchar(7) DEFAULT 'minutes',
    ADD COLUMN new_unit varchar(7) NOT NULL DEFAULT 'minutes',
    DROP CONSTRAINT talk_time_rate_history_values_check,
    ADD CONSTRAINT talk_time_rate_history_value_unit_check CHECK (
        new_unit IN ('seconds', 'minutes')
        AND new_value BETWEEN 1 AND CASE new_unit WHEN 'seconds' THEN 86400 ELSE 1440 END
        AND (previous_value IS NULL OR (
            previous_unit IS NOT NULL AND previous_unit IN ('seconds', 'minutes')
            AND previous_value BETWEEN 1 AND CASE previous_unit WHEN 'seconds' THEN 86400 ELSE 1440 END
            AND (previous_value <> new_value OR previous_unit <> new_unit))));
