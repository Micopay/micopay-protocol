-- Rollback de 20261212120000_console_cases_opener.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    REVOKE SELECT (opener_id) ON trade_disputes FROM micopay_console;
  END IF;
END $$;
