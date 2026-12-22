-- Reverso de 20261222130000: quita políticas y permisos de los logins de la
-- consola de testnet. Los roles no se borran (son del clúster).

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['trades', 'audit_log', 'trade_cash_handoffs', 'trade_cash_claims',
                           'trade_disputes', 'escrow_events', 'support_cases', 'staff_activity',
                           'user_admin_notes'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_console_testnet', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['user_admin_notes', 'staff_activity', 'support_cases'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_writer_testnet', t);
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_testnet') THEN
    REVOKE ALL ON staff_members, trades, audit_log, trade_cash_handoffs, trade_cash_claims,
                  user_admin_notes, staff_activity, support_cases, users, merchant_configs,
                  kyc_didit_sessions, trade_disputes, escrow_events
      FROM micopay_console_testnet;
    REVOKE ALL ON FUNCTION console_phone_on_file(UUID[]), console_users_by_phone(TEXT[])
      FROM micopay_console_testnet;
    REVOKE USAGE ON SCHEMA public FROM micopay_console_testnet;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_writer_testnet') THEN
    REVOKE ALL ON user_admin_notes, staff_activity, support_cases FROM micopay_console_writer_testnet;
    REVOKE ALL ON FUNCTION console_link_staff(TEXT, TEXT, TEXT) FROM micopay_console_writer_testnet;
    REVOKE USAGE ON SCHEMA public FROM micopay_console_writer_testnet;
  END IF;
END $$;
