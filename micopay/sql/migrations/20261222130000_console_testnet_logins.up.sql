-- Migration 20261222130000 — logins propios de la consola de testnet (T7).
--
-- La consola de testnet corre en el backend de testnet, contra la base
-- `micopay_testnet`, con sus propios logins: `micopay_console_testnet` (lee)
-- y `micopay_console_writer_testnet` (notas, actividad y casos). Son los
-- mismos permisos que `micopay_console` y `micopay_console_writer`
-- (migraciones 20261210120000 a 20261222120000), pero cada política dice
-- testnet: aunque una fila de mainnet llegara a esta base, no se ve ni se
-- escribe con estos logins.
--
-- Solo se concede donde el rol existe Y puede conectarse a esta base. Los
-- roles son del clúster y esta migración corre en las dos bases; en la de
-- mainnet no tienen CONNECT y aquí no se les da nada. Los roles, sus
-- contraseñas y el CONNECT los pone el usuario maestro antes, a mano.
--
-- No se activa RLS en ninguna tabla: eso lo hicieron el corte 1C y la
-- migración 20261211140000. Activarlo aquí dejaría sin acceso a otros logins.

DO $$
DECLARE
  t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_testnet')
     AND has_database_privilege('micopay_console_testnet', current_database(), 'CONNECT') THEN
    GRANT USAGE ON SCHEMA public TO micopay_console_testnet;
    GRANT SELECT ON staff_members, trades, audit_log, trade_cash_handoffs, trade_cash_claims,
                    user_admin_notes, staff_activity, support_cases
      TO micopay_console_testnet;
    GRANT SELECT (id, username, stellar_address, deleted_stellar_address, provider_status,
                  merchant_available, is_suspended, is_banned, deleted_at,
                  deleted_username, email, created_at, etherfuse_kyc_status, etherfuse_kyc_updated_at,
                  availability, kyc_level, kyc_provider)
      ON users TO micopay_console_testnet;
    GRANT SELECT (user_id, area_label, latitude, longitude,
                  terms_confirmed_at, rate_percent, min_trade_mxn, max_trade_mxn, daily_cap_mxn)
      ON merchant_configs TO micopay_console_testnet;
    GRANT SELECT (user_id, environment, status, requested_level, approved_at, created_at)
      ON kyc_didit_sessions TO micopay_console_testnet;
    GRANT SELECT (id, trade_id, network, status, reason, created_at, opener_id)
      ON trade_disputes TO micopay_console_testnet;
    -- Sin payload, como la consola de mainnet (20261222120000).
    GRANT SELECT (id, network, contract_id, event_id, type, contract_trade_id, trade_id, ledger, tx_hash, recorded_at)
      ON escrow_events TO micopay_console_testnet;
    GRANT EXECUTE ON FUNCTION console_phone_on_file(UUID[]), console_users_by_phone(TEXT[])
      TO micopay_console_testnet;

    FOREACH t IN ARRAY ARRAY['trades', 'audit_log', 'trade_cash_handoffs', 'trade_cash_claims',
                             'trade_disputes', 'escrow_events', 'support_cases'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_console_testnet', t);
      EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO micopay_console_testnet USING (network = ''testnet'')',
                     t || '_console_testnet', t);
    END LOOP;
    -- La actividad de una persona no tiene red.
    DROP POLICY IF EXISTS staff_activity_console_testnet ON staff_activity;
    CREATE POLICY staff_activity_console_testnet ON staff_activity FOR SELECT TO micopay_console_testnet
      USING (network IS NULL OR network = 'testnet');
    -- Las notas son de la persona, no de una red.
    DROP POLICY IF EXISTS user_admin_notes_console_testnet ON user_admin_notes;
    CREATE POLICY user_admin_notes_console_testnet ON user_admin_notes FOR SELECT TO micopay_console_testnet
      USING (true);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_writer_testnet')
     AND has_database_privilege('micopay_console_writer_testnet', current_database(), 'CONNECT') THEN
    GRANT USAGE ON SCHEMA public TO micopay_console_writer_testnet;
    -- SELECT para RETURNING y ON CONFLICT; sin UPDATE ni DELETE en las de solo inserción.
    GRANT SELECT, INSERT ON user_admin_notes, staff_activity, support_cases TO micopay_console_writer_testnet;
    GRANT UPDATE (status, assignee_staff_id, taken_at, closed_by_staff_id, closed_at,
                  close_reason, close_note, updated_at)
      ON support_cases TO micopay_console_writer_testnet;
    GRANT EXECUTE ON FUNCTION console_link_staff(TEXT, TEXT, TEXT) TO micopay_console_writer_testnet;

    DROP POLICY IF EXISTS user_admin_notes_writer_testnet ON user_admin_notes;
    CREATE POLICY user_admin_notes_writer_testnet ON user_admin_notes TO micopay_console_writer_testnet
      USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS staff_activity_writer_testnet ON staff_activity;
    CREATE POLICY staff_activity_writer_testnet ON staff_activity TO micopay_console_writer_testnet
      USING (network IS NULL OR network = 'testnet') WITH CHECK (network IS NULL OR network = 'testnet');
    DROP POLICY IF EXISTS support_cases_writer_testnet ON support_cases;
    CREATE POLICY support_cases_writer_testnet ON support_cases TO micopay_console_writer_testnet
      USING (network = 'testnet') WITH CHECK (network = 'testnet');
  END IF;
END $$;
