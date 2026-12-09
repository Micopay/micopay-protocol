-- Migration 20261210120000 — login propio de la consola y sin DELETE de users.
--
-- Plan de testnet, criterio 2 de 1C:
-- 1. `micopay_console` solo lee lo que piden la consola (routes/adminConsole.ts
--    y routes/adminConsoleData.ts): operadores, operaciones con su bitácora,
--    entrega y reclamo, y de users y merchant_configs solo las columnas del
--    detalle y del mapa. Después del corte ve las dos redes (políticas en
--    sql/cutover/1c_corte.sql); los logins de la app solo la suya.
-- 2. Ningún runtime borra personas: cerrar una cuenta anonimiza
--    (account.service.ts) y un DELETE cascadería a hijas de las dos redes.
--
-- El rol lo crea el usuario maestro antes (no hay CREATEROLE aquí). Donde no
-- existe (desarrollo, CI sin roles) no hay nada que conceder.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    GRANT USAGE ON SCHEMA public TO micopay_console;
    GRANT SELECT ON staff_members, trades, audit_log, trade_cash_handoffs, trade_cash_claims
      TO micopay_console;
    GRANT SELECT (id, username, stellar_address, deleted_stellar_address, provider_status,
                  merchant_available, is_suspended, is_banned, deleted_at)
      ON users TO micopay_console;
    GRANT SELECT (user_id, area_label, latitude, longitude) ON merchant_configs TO micopay_console;
  END IF;
END $$;

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['micopay_public', 'micopay_testnet'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE DELETE ON users FROM %I', r);
    END IF;
  END LOOP;
END $$;
