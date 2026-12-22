-- Rollback de 20261222120000_console_escrow_events.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    DROP POLICY IF EXISTS escrow_events_console ON escrow_events;
    REVOKE SELECT (id, network, contract_id, event_id, type, contract_trade_id, trade_id, ledger, tx_hash, recorded_at)
      ON escrow_events FROM micopay_console;
  END IF;
END $$;
