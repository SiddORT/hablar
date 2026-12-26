-- One HABLAR coin wallet per caller (stored as "listeners"), and every credit made to it.
-- Additive only. Callers who registered earlier get an empty wallet and no credit record.
CREATE TABLE caller_wallets (
    listener_id uuid PRIMARY KEY REFERENCES listeners(id),
    balance integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT caller_wallets_balance_check CHECK (balance >= 0)
);
CREATE TABLE caller_wallet_credits (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    listener_id uuid NOT NULL REFERENCES caller_wallets(listener_id),
    kind varchar(16) NOT NULL,
    coins integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT caller_wallet_credits_kind_check CHECK (kind IN ('signup')),
    CONSTRAINT caller_wallet_credits_coins_check CHECK (coins >= 0)
);
CREATE UNIQUE INDEX caller_wallet_credits_one_signup_unique
    ON caller_wallet_credits (listener_id) WHERE kind = 'signup';
CREATE FUNCTION caller_wallet_credits_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Wallet credit records are append-only';
END;
$$;
CREATE TRIGGER caller_wallet_credits_no_changes BEFORE UPDATE OR DELETE ON caller_wallet_credits
    FOR EACH ROW EXECUTE FUNCTION caller_wallet_credits_immutable();
CREATE TRIGGER caller_wallet_credits_no_truncate BEFORE TRUNCATE ON caller_wallet_credits
    FOR EACH STATEMENT EXECUTE FUNCTION caller_wallet_credits_immutable();
INSERT INTO caller_wallets (listener_id) SELECT id FROM listeners;
