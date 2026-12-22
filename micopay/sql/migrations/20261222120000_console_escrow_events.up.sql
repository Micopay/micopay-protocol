-- Migration 20261222120000 — la consola lee los eventos del escrow (T15).
--
-- El detalle de una operación completa los enlaces de sus transacciones con
-- `escrow_events` (adminTrades.service.ts): el hash, el tipo y el ledger de
-- cada evento del contrato. `payload` (direcciones y montos del lock) no se da:
-- la consola ya los lee de la operación.
--
-- Las dos redes, como `trades`: la consola filtra por la red de la operación.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    GRANT SELECT (id, network, contract_id, event_id, type, contract_trade_id, trade_id, ledger, tx_hash, recorded_at)
      ON escrow_events TO micopay_console;
    DROP POLICY IF EXISTS escrow_events_console ON escrow_events;
    CREATE POLICY escrow_events_console ON escrow_events FOR SELECT TO micopay_console USING (true);
  END IF;
END $$;
