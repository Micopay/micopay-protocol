-- Reverso del corte 1C: vuelve a la base de antes, donde cada login ve todo.
--
-- NO es una migración. Se corre a mano con `micopay_migrator` si después del
-- corte la app falla por la RLS. El backend no cambia: el que corre antes y
-- después del corte es el mismo (escribe la red explícita o por el default
-- del login), así que basta con quitar el aislamiento.
--
-- Quita: RLS, FORCE y las políticas de las 23 tablas, y devuelve la tabla vieja
-- de informes a `micopay_public`.
-- Conserva, porque el backend ya trabaja con ellas: la red obligatoria, las
-- llaves con red, las FK compuestas y la función de visibilidad (sin
-- políticas nadie la usa).
--
-- Después se puede volver a correr 1c_corte.sql.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  t TEXT;
  p TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'trades', 'audit_log', 'trade_messages', 'trade_disputes',
    'trade_cash_handoffs', 'trade_cash_claims', 'trade_claim_tokens',
    'kyc_volume_reservations', 'secret_access_log', 'user_monthly_volume',
    'ramp_orders', 'ramp_quotes', 'sign_requests', 'offline_mutations',
    'offline_mutations_audit', 'processed_tx', 'event_cursor',
    'agent_networks', 'escrow_events', 'escrow_coverage', 'compliance_filings_net',
    'platform_risk_events', 'compliance_alerts'
  ] LOOP
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = t LOOP
      EXECUTE format('DROP POLICY %I ON %I', p, t);
    END LOOP;
    EXECUTE format('ALTER TABLE %I NO FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I DISABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON compliance_filings TO micopay_public;

COMMIT;
