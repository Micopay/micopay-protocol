-- Migration 20261212120000 — la consola lee quién abrió cada disputa.
--
-- La lista de casos (B5, supportCases.service.ts) toma la persona de una
-- disputa de `trade_disputes.opener_id`, pero 20261211140000 solo dio a
-- `micopay_console` las columnas id, trade_id, network, status, reason y
-- created_at. Sin esta columna, «Por atender» respondía 42501 en producción.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    GRANT SELECT (opener_id) ON trade_disputes TO micopay_console;
  END IF;
END $$;
