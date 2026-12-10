-- Rollback de 20261211140000_console_writer.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    DROP POLICY IF EXISTS trade_disputes_console ON trade_disputes;
    REVOKE ALL ON trade_disputes FROM micopay_console;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_writer') THEN
    REVOKE ALL ON support_cases FROM micopay_console_writer;
    DROP POLICY IF EXISTS support_cases_writer ON support_cases;
    DROP POLICY IF EXISTS support_cases_console ON support_cases;
    ALTER TABLE support_cases NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE support_cases DISABLE ROW LEVEL SECURITY;
  END IF;
END $$;

DROP TABLE IF EXISTS staff_activity;
DROP TABLE IF EXISTS user_admin_notes;
