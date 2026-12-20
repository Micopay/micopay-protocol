-- Rollback de 20261211120000_console_personas.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    REVOKE SELECT (deleted_username, email, created_at, etherfuse_kyc_status, etherfuse_kyc_updated_at,
                   availability, kyc_level, kyc_provider)
      ON users FROM micopay_console;
    REVOKE SELECT (terms_confirmed_at, rate_percent, min_trade_mxn, max_trade_mxn, daily_cap_mxn)
      ON merchant_configs FROM micopay_console;
    REVOKE ALL ON kyc_didit_sessions FROM micopay_console;
  END IF;
END $$;

DROP FUNCTION IF EXISTS console_users_by_phone(TEXT[]);
DROP FUNCTION IF EXISTS console_phone_on_file(UUID[]);
