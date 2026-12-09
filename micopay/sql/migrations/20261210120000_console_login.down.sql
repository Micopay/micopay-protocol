-- Rollback de 20261210120000_console_login.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    REVOKE ALL ON staff_members, trades, audit_log, trade_cash_handoffs, trade_cash_claims,
                  users, merchant_configs FROM micopay_console;
  END IF;
END $$;

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['micopay_public', 'micopay_testnet'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT DELETE ON users TO %I', r);
    END IF;
  END LOOP;
END $$;
