-- Migration 20261208120000 — B4 (Micopay/micopay-admin#14): eventos del escrow.
--
-- 1. `escrow_events`: cada evento que el listener lee del contrato, aunque la
--    operación ya estuviera actualizada. Se guarda en la misma transacción que
--    aplica su efecto; la llave (red, contrato, evento) lo hace idempotente.
-- 2. `escrow_coverage`: tramos de ledgers que el listener leyó completos, por
--    red y contrato. Un tramo cubre los ledgers `from_ledger + 1 .. to_ledger`.
--    Fuera de los tramos no estábamos escuchando: la ausencia de eventos ahí no
--    prueba nada. Un hueco del RPC abre un tramo nuevo.
--
-- `escrow_events` es evidencia de lo que pasó en la cadena: solo inserción,
-- como las constancias y los reclamos, y su operación no se puede borrar.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS escrow_events (
  id                BIGSERIAL PRIMARY KEY,
  network           micopay_network NOT NULL CHECK (network IN ('public', 'testnet')),
  contract_id       VARCHAR(56) NOT NULL,
  event_id          TEXT NOT NULL,
  type              TEXT NOT NULL
                    CHECK (type IN ('locked', 'released', 'refunded', 'declined', 'reported')),
  contract_trade_id CHAR(64) NOT NULL,
  -- La operación de MicoPay a la que se aplicó; NULL si no es de esta base.
  trade_id          UUID REFERENCES trades(id),
  ledger            INTEGER NOT NULL,
  tx_hash           VARCHAR(64) NOT NULL,
  -- `locked`: seller, buyer, amount, timeout_ledger · `reported`: buyer, until.
  payload           JSONB NOT NULL DEFAULT '{}'::jsonb,
  recorded_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_escrow_events_event UNIQUE (network, contract_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_escrow_events_trade
  ON escrow_events (trade_id) WHERE trade_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_escrow_events_contract_trade
  ON escrow_events (contract_id, contract_trade_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'enforce_append_only_escrow_events') THEN
    CREATE TRIGGER enforce_append_only_escrow_events
      BEFORE UPDATE OR DELETE ON escrow_events
      FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS escrow_coverage (
  id          BIGSERIAL PRIMARY KEY,
  network     micopay_network NOT NULL CHECK (network IN ('public', 'testnet')),
  contract_id VARCHAR(56) NOT NULL,
  from_ledger INTEGER NOT NULL,
  to_ledger   INTEGER NOT NULL,
  -- 'bootstrap' (primer arranque), 'resume' (cursor sin tramo) o 'gap' (hueco del RPC).
  opened_by   TEXT NOT NULL CHECK (opened_by IN ('bootstrap', 'resume', 'gap')),
  opened_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (to_ledger >= from_ledger),
  -- Dos tareas que abren el mismo tramo a la vez dejan uno solo.
  CONSTRAINT uq_escrow_coverage_start UNIQUE (network, contract_id, from_ledger)
);

CREATE INDEX IF NOT EXISTS idx_escrow_coverage_contract
  ON escrow_coverage (network, contract_id, id DESC);
