-- Rollback de 20261209120000_network_keys. Solo antes del corte: después,
-- las FK compuestas dependen de trades_id_network_key.

DROP INDEX IF EXISTS ramp_quotes_quote_network_key;
DROP INDEX IF EXISTS user_monthly_volume_user_network_month_key;
DROP INDEX IF EXISTS processed_tx_network_tx_key;
DROP INDEX IF EXISTS event_cursor_network_contract_key;
DROP INDEX IF EXISTS trades_id_network_key;

CREATE OR REPLACE FUNCTION settle_kyc_volume_on_trade_terminal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'completed' THEN
      UPDATE kyc_volume_reservations
      SET status = 'finalized', updated_at = NOW()
      WHERE trade_id = NEW.id AND status = 'reserved';
    ELSIF NEW.status IN ('cancelled', 'expired', 'refunded') THEN
      UPDATE kyc_volume_reservations
      SET status = 'released', updated_at = NOW()
      WHERE trade_id = NEW.id AND status = 'reserved';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
