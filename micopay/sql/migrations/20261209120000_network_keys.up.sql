-- Migration 20261209120000 — red por fila, llaves compuestas antes del corte.
--
-- Prepara el corte 1C sin cambiar lo que ve ningún backend: agrega llaves y
-- deja intactas las que existen. El corte (sql/cutover/1c_corte.sql) quita
-- después las llaves viejas.
--
-- 1. `trades (id, network)` único: padre de las FK compuestas de las hijas.
-- 2. `event_cursor (network, contract_id)`, `processed_tx (network, tx_hash)` y
--    `user_monthly_volume (user_id, network, month_key)`: con RLS, un
--    ON CONFLICT contra la llave vieja chocaría con la fila de la otra red sin
--    poder verla. El código ya usa las llaves nuevas.
--    `ramp_quotes (quote_id, network)`: padre de la FK compuesta de las órdenes.
-- 3. El trigger de reservas KYC solo toca las reservas de la red de la
--    operación (Codex, revisión v0.4 §10.1). Corre con los privilegios de quien
--    lo invoca: sin el filtro, una reserva mal etiquetada se quedaría
--    reservada sin error.

SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS trades_id_network_key ON trades (id, network);
CREATE UNIQUE INDEX IF NOT EXISTS event_cursor_network_contract_key ON event_cursor (network, contract_id);
CREATE UNIQUE INDEX IF NOT EXISTS processed_tx_network_tx_key ON processed_tx (network, tx_hash);
CREATE UNIQUE INDEX IF NOT EXISTS user_monthly_volume_user_network_month_key
  ON user_monthly_volume (user_id, network, month_key);
CREATE UNIQUE INDEX IF NOT EXISTS ramp_quotes_quote_network_key ON ramp_quotes (quote_id, network);

CREATE OR REPLACE FUNCTION settle_kyc_volume_on_trade_terminal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'completed' THEN
      UPDATE kyc_volume_reservations
      SET status = 'finalized', updated_at = NOW()
      WHERE trade_id = NEW.id AND network IS NOT DISTINCT FROM NEW.network AND status = 'reserved';
    ELSIF NEW.status IN ('cancelled', 'expired', 'refunded') THEN
      UPDATE kyc_volume_reservations
      SET status = 'released', updated_at = NOW()
      WHERE trade_id = NEW.id AND network IS NOT DISTINCT FROM NEW.network AND status = 'reserved';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
