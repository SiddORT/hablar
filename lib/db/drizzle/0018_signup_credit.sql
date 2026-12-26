-- HABLAR coins a caller will receive on registration, and every change to that number.
-- Additive only. No coins are granted by these tables.
CREATE TABLE signup_credit (
    id smallint PRIMARY KEY DEFAULT 1,
    coins integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT signup_credit_single_check CHECK (id = 1),
    CONSTRAINT signup_credit_coins_check CHECK (coins BETWEEN 0 AND 1000000)
);
CREATE TABLE signup_credit_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    previous_value integer NOT NULL,
    new_value integer NOT NULL,
    changed_by uuid NOT NULL REFERENCES users(id),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT signup_credit_history_values_check CHECK (
        previous_value BETWEEN 0 AND 1000000 AND new_value BETWEEN 0 AND 1000000
        AND previous_value <> new_value)
);
CREATE FUNCTION signup_credit_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Signup credit history records are append-only';
END;
$$;
CREATE TRIGGER signup_credit_history_no_changes BEFORE UPDATE OR DELETE ON signup_credit_history
    FOR EACH ROW EXECUTE FUNCTION signup_credit_history_immutable();
CREATE TRIGGER signup_credit_history_no_truncate BEFORE TRUNCATE ON signup_credit_history
    FOR EACH STATEMENT EXECUTE FUNCTION signup_credit_history_immutable();
