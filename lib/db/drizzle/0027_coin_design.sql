-- The HABLAR coin design shown everywhere. No row means the original gold coin.
CREATE TABLE coin_design (
    id smallint PRIMARY KEY DEFAULT 1,
    design varchar(16) NOT NULL DEFAULT 'gold',
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT coin_design_single_check CHECK (id = 1),
    CONSTRAINT coin_design_value_check CHECK (design IN ('gold', 'rainbow-ring', 'petals', 'glass'))
);
