-- Coin plans, signup coin validity, and expiring coin batches. Additive only:
-- coins already in wallets keep no expiry and no balance changes.
CREATE TABLE coin_plans (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name varchar(100) NOT NULL,
    price_rupees integer NOT NULL,
    coins integer NOT NULL,
    bonus_coins integer NOT NULL DEFAULT 0,
    validity_days integer NOT NULL,
    display_order integer NOT NULL,
    status varchar(8) NOT NULL DEFAULT 'Active',
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
    updated_at timestamptz,
    CONSTRAINT coin_plans_name_check CHECK (length(btrim(name)) > 0 AND name = btrim(name)),
    CONSTRAINT coin_plans_price_check CHECK (price_rupees BETWEEN 1 AND 1000000),
    CONSTRAINT coin_plans_coins_check CHECK (coins BETWEEN 1 AND 1000000),
    CONSTRAINT coin_plans_bonus_check CHECK (bonus_coins BETWEEN 0 AND 1000000),
    CONSTRAINT coin_plans_validity_check CHECK (validity_days BETWEEN 1 AND 3650),
    CONSTRAINT coin_plans_order_check CHECK (display_order BETWEEN 0 AND 10000),
    CONSTRAINT coin_plans_status_check CHECK (status IN ('Active', 'Inactive'))
);
CREATE UNIQUE INDEX coin_plans_name_unique ON coin_plans (lower(btrim(name)));
CREATE FUNCTION coin_plans_keep() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Coin plans are deactivated, never deleted';
END;
$$;
CREATE TRIGGER coin_plans_no_delete BEFORE DELETE ON coin_plans
    FOR EACH ROW EXECUTE FUNCTION coin_plans_keep();
CREATE TRIGGER coin_plans_no_truncate BEFORE TRUNCATE ON coin_plans
    FOR EACH STATEMENT EXECUTE FUNCTION coin_plans_keep();

CREATE TABLE coin_plan_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    plan_id uuid NOT NULL REFERENCES coin_plans(id),
    action varchar(16) NOT NULL,
    changes jsonb NOT NULL,
    changed_by uuid NOT NULL REFERENCES users(id),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT coin_plan_history_action_check CHECK (action IN ('created', 'updated', 'activated', 'deactivated'))
);
CREATE INDEX coin_plan_history_plan_idx ON coin_plan_history (plan_id, id);
CREATE FUNCTION coin_plan_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Coin plan history records are append-only';
END;
$$;
CREATE TRIGGER coin_plan_history_no_changes BEFORE UPDATE OR DELETE ON coin_plan_history
    FOR EACH ROW EXECUTE FUNCTION coin_plan_history_immutable();
CREATE TRIGGER coin_plan_history_no_truncate BEFORE TRUNCATE ON coin_plan_history
    FOR EACH STATEMENT EXECUTE FUNCTION coin_plan_history_immutable();

-- Days that new signup coins last; no row until the superadmin sets it (no expiry).
CREATE TABLE signup_coin_validity (
    id smallint PRIMARY KEY DEFAULT 1,
    days integer,
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT signup_coin_validity_single_check CHECK (id = 1),
    CONSTRAINT signup_coin_validity_days_check CHECK (days BETWEEN 1 AND 3650)
);
CREATE TABLE signup_coin_validity_history (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    previous_value integer,
    new_value integer NOT NULL,
    changed_by uuid NOT NULL REFERENCES users(id),
    changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT signup_coin_validity_history_values_check CHECK (
        new_value BETWEEN 1 AND 3650
        AND (previous_value IS NULL OR (previous_value BETWEEN 1 AND 3650 AND previous_value <> new_value)))
);
CREATE FUNCTION signup_coin_validity_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Signup coin validity history records are append-only';
END;
$$;
CREATE TRIGGER signup_coin_validity_history_no_changes BEFORE UPDATE OR DELETE ON signup_coin_validity_history
    FOR EACH ROW EXECUTE FUNCTION signup_coin_validity_history_immutable();
CREATE TRIGGER signup_coin_validity_history_no_truncate BEFORE TRUNCATE ON signup_coin_validity_history
    FOR EACH STATEMENT EXECUTE FUNCTION signup_coin_validity_history_immutable();

-- Wallet history also records expiries. An expiry entry names the credit that expired.
ALTER TABLE caller_wallet_credits
    ADD COLUMN expires_at timestamptz,
    ADD COLUMN batch_id bigint REFERENCES caller_wallet_credits(id),
    DROP CONSTRAINT caller_wallet_credits_kind_check,
    ADD CONSTRAINT caller_wallet_credits_kind_check CHECK (kind IN ('signup', 'expiry')),
    ADD CONSTRAINT caller_wallet_credits_batch_check CHECK ((kind = 'expiry') = (batch_id IS NOT NULL));
CREATE UNIQUE INDEX caller_wallet_credits_one_expiry_unique
    ON caller_wallet_credits (batch_id) WHERE kind = 'expiry';

-- What is left of each credit, and when it expires. Only `remaining` may change.
CREATE TABLE caller_coin_batches (
    credit_id bigint PRIMARY KEY REFERENCES caller_wallet_credits(id),
    listener_id uuid NOT NULL REFERENCES caller_wallets(listener_id),
    remaining integer NOT NULL,
    expires_at timestamptz,
    CONSTRAINT caller_coin_batches_remaining_check CHECK (remaining >= 0)
);
CREATE INDEX caller_coin_batches_open_idx
    ON caller_coin_batches (listener_id, expires_at) WHERE remaining > 0;
CREATE FUNCTION caller_coin_batches_fixed_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.expires_at IS NOT DISTINCT FROM OLD.expires_at
           AND NEW.credit_id = OLD.credit_id AND NEW.listener_id = OLD.listener_id THEN
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'A coin batch keeps its owner and expiry, and is never deleted';
END;
$$;
CREATE TRIGGER caller_coin_batches_fixed BEFORE UPDATE OR DELETE ON caller_coin_batches
    FOR EACH ROW EXECUTE FUNCTION caller_coin_batches_fixed_expiry();
CREATE TRIGGER caller_coin_batches_no_truncate BEFORE TRUNCATE ON caller_coin_batches
    FOR EACH STATEMENT EXECUTE FUNCTION caller_coin_batches_fixed_expiry();
INSERT INTO caller_coin_batches (credit_id, listener_id, remaining)
    SELECT id, listener_id, coins FROM caller_wallet_credits WHERE coins > 0;
