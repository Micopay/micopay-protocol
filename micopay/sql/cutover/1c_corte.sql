-- Corte 1C del plan de testnet en paralelo: cada login ve solo su red.
--
-- NO es una migración: el runner no lo aplica. Se corre a mano, en la ventana
-- del corte, con el login dueño (`micopay_migrator`), después de detener los
-- escritores viejos y con la migración 20261209120000_network_keys aplicada.
-- Si algo falla, la transacción entera se deshace.
--
-- Lo que hace:
-- 1. Se niega a seguir si queda una fila de dinero sin red.
-- 2. Llaves con red en `event_cursor`, `processed_tx` y `user_monthly_volume`.
-- 3. `network` obligatorio en las tablas de dinero.
-- 4. Las hijas de `trades` apuntan a `(trade_id, network)`: una FK solo al
--    `id` no comprueba la red. Diferibles, para que el clasificador mueva padre
--    e hijas en una transacción. Igual la orden de retiro con su cotización.
--    (El entorno del proveedor se ata cuando exista `provider_environment`.)
-- 5. RLS con FORCE y políticas literales por login (nunca un parámetro de
--    sesión, que cualquier sesión puede cambiar). La consola
--    (`micopay_console`) lee las dos redes.
-- 6. Eventos de la persona (`platform_risk_events`, `compliance_alerts`): la
--    red puede ser NULL; esas filas se ven según su atribución vigente. Sin
--    atribución quedan ocultas, nunca globales por omisión.
-- 7. `compliance_filings` (la vieja) queda fuera del alcance de los runtimes.
--
-- Se deshace con 1c_reverso.sql y se puede volver a correr después.
--
-- Probado por src/tests/rls1cPg.test.ts contra el esquema real.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── 1. Nada sin red ─────────────────────────────────────────────────────────
DO $$
DECLARE
  t TEXT;
  n BIGINT;
  pending TEXT := '';
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'trades', 'audit_log', 'trade_messages', 'trade_disputes',
    'trade_cash_handoffs', 'trade_cash_claims', 'trade_claim_tokens',
    'kyc_volume_reservations', 'secret_access_log', 'user_monthly_volume',
    'ramp_orders', 'ramp_quotes', 'sign_requests', 'offline_mutations',
    'offline_mutations_audit', 'processed_tx', 'event_cursor'
  ] LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE network IS NULL', t) INTO n;
    IF n > 0 THEN pending := pending || format(' %s=%s', t, n); END IF;
  END LOOP;
  IF pending <> '' THEN
    RAISE EXCEPTION 'Filas sin red:%', pending;
  END IF;
END $$;

-- ── 2. Llaves con red ───────────────────────────────────────────────────────
-- Si el corte ya corrió (y se deshizo con 1c_reverso.sql), las llaves ya
-- tienen la red: no se tocan.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'event_cursor_network_contract_key') THEN
    ALTER TABLE event_cursor DROP CONSTRAINT event_cursor_pkey;
    ALTER TABLE event_cursor ADD CONSTRAINT event_cursor_pkey
      PRIMARY KEY USING INDEX event_cursor_network_contract_key;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class WHERE relname = 'processed_tx_network_tx_key') THEN
    ALTER TABLE processed_tx DROP CONSTRAINT processed_tx_pkey;
    ALTER TABLE processed_tx ADD CONSTRAINT processed_tx_pkey
      PRIMARY KEY USING INDEX processed_tx_network_tx_key;
  END IF;
END $$;

ALTER TABLE user_monthly_volume DROP CONSTRAINT IF EXISTS user_monthly_volume_user_id_month_key_key;

-- ── 3 y 5. Red obligatoria, RLS y políticas por login ──────────────────────
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'trades', 'audit_log', 'trade_messages', 'trade_disputes',
    'trade_cash_handoffs', 'trade_cash_claims', 'trade_claim_tokens',
    'kyc_volume_reservations', 'secret_access_log', 'user_monthly_volume',
    'ramp_orders', 'ramp_quotes', 'sign_requests', 'offline_mutations',
    'offline_mutations_audit', 'processed_tx', 'event_cursor',
    'agent_networks', 'escrow_events', 'escrow_coverage', 'compliance_filings_net'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN network SET NOT NULL', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_public', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_testnet', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I TO micopay_public USING (network = ''public'') WITH CHECK (network = ''public'')',
      t || '_public', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I TO micopay_testnet USING (network = ''testnet'') WITH CHECK (network = ''testnet'')',
      t || '_testnet', t);
  END LOOP;

  -- Cuarentena: solo lectura de lo que no tiene red comprobada.
  FOREACH t IN ARRAY ARRAY[
    'trades', 'audit_log', 'trade_messages', 'trade_disputes',
    'trade_cash_handoffs', 'trade_cash_claims', 'trade_claim_tokens',
    'kyc_volume_reservations', 'secret_access_log'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_quarantine', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR SELECT TO micopay_quarantine_ro USING (network = ''unverified'')',
      t || '_quarantine', t);
  END LOOP;

  -- Consola: lee las dos redes y la cuarentena; escribir no puede (solo
  -- tiene SELECT, migración 20261210120000).
  FOREACH t IN ARRAY ARRAY['trades', 'audit_log', 'trade_cash_handoffs', 'trade_cash_claims'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_console', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO micopay_console USING (true)', t || '_console', t);
  END LOOP;
END $$;

-- ── 4. Hijas de trades con la red del padre ────────────────────────────────
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('audit_log', 'CASCADE'), ('trade_messages', 'CASCADE'), ('trade_disputes', 'CASCADE'),
    ('secret_access_log', 'NO ACTION'), ('trade_claim_tokens', 'NO ACTION'),
    ('trade_cash_handoffs', 'NO ACTION'), ('kyc_volume_reservations', 'NO ACTION'),
    ('trade_cash_claims', 'NO ACTION'), ('escrow_events', 'NO ACTION')
  ) AS v(tbl, on_delete) LOOP
    EXECUTE format('ALTER TABLE %I DROP CONSTRAINT IF EXISTS %I', c.tbl, c.tbl || '_trade_network_fkey');
    EXECUTE format(
      'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (trade_id, network) REFERENCES trades (id, network) '
      'ON DELETE %s DEFERRABLE INITIALLY IMMEDIATE',
      c.tbl, c.tbl || '_trade_network_fkey', c.on_delete);
  END LOOP;
END $$;

ALTER TABLE ramp_orders DROP CONSTRAINT IF EXISTS ramp_orders_quote_network_fkey;
ALTER TABLE ramp_orders ADD CONSTRAINT ramp_orders_quote_network_fkey
  FOREIGN KEY (quote_id, network) REFERENCES ramp_quotes (quote_id, network)
  DEFERRABLE INITIALLY IMMEDIATE;

-- ── 6. Eventos de la persona: red o atribución vigente ─────────────────────
-- Corre con los privilegios del dueño: el runtime no lee la tabla de
-- atribuciones. Solo responde si el registro es visible PARA QUIEN PREGUNTA
-- (la red sale del login, no de un argumento), y solo para estas dos tablas:
-- no distingue una atribución ajena de una inexistente.
DROP FUNCTION IF EXISTS micopay_record_scope(TEXT, TEXT);
CREATE OR REPLACE FUNCTION micopay_record_visible(p_table TEXT, p_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_table IN ('platform_risk_events', 'compliance_alerts') AND EXISTS (
    SELECT 1
      FROM public.record_network_attribution a
     WHERE a.record_table = p_table
       AND a.record_id = p_id
       -- session_user: dentro de SECURITY DEFINER, current_user es el dueño.
       AND a.scope IN ('global', CASE session_user
                                   WHEN 'micopay_public' THEN 'public'
                                   WHEN 'micopay_testnet' THEN 'testnet' END)
       AND NOT EXISTS (SELECT 1 FROM public.record_network_attribution s WHERE s.supersedes = a.id)
  )
$$;
REVOKE ALL ON FUNCTION micopay_record_visible(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION micopay_record_visible(TEXT, TEXT) TO micopay_public, micopay_testnet;

DO $$
DECLARE
  t TEXT;
  r TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['platform_risk_events', 'compliance_alerts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    FOREACH r IN ARRAY ARRAY['public', 'testnet'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_' || r, t);
      EXECUTE format(
        'CREATE POLICY %I ON %I TO %I '
        'USING (network = %L OR (network IS NULL AND micopay_record_visible(%L, id::text))) '
        'WITH CHECK (network = %L)',
        t || '_' || r, t, 'micopay_' || r, r, t, r);
    END LOOP;
  END LOOP;
END $$;

-- ── 7. La tabla de informes vieja deja de ser de los runtimes ──────────────
REVOKE ALL ON compliance_filings FROM micopay_public, micopay_testnet;

COMMIT;
