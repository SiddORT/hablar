-- Allow the Rainbow Arrow coin. The saved design is not changed.
ALTER TABLE coin_design
    DROP CONSTRAINT coin_design_value_check,
    ADD CONSTRAINT coin_design_value_check CHECK (design IN ('gold', 'rainbow-ring', 'petals', 'glass', 'rainbow-arrow'));
