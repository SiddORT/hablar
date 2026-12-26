CREATE TABLE system_settings (
    id smallint PRIMARY KEY DEFAULT 1,
    timezone varchar(64) NOT NULL DEFAULT 'Asia/Kolkata',
    date_format varchar(16) NOT NULL DEFAULT 'DD MMM YYYY',
    time_format varchar(3) NOT NULL DEFAULT '12h',
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT system_settings_single_check CHECK (id = 1),
    CONSTRAINT system_settings_date_check CHECK (date_format IN ('DD MMM YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD', 'MMM DD, YYYY')),
    CONSTRAINT system_settings_time_check CHECK (time_format IN ('12h', '24h'))
);
