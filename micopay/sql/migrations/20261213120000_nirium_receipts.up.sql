-- Migration 20261202120000 — recibos anclados con Nirium.
--
-- Cada evento de `audit_log` (trades) y de `platform_risk_events` (KYC, antiabuso,
-- admin, disputas) se vuelve un recibo: su registro se firma con una llave de
-- MicoPay y solo su sha-256 se ancla en Nirium. Aqui se guarda el CID, el hash y
-- el registro exacto, para mostrarlo en el panel de admin y recalcular el hash.
--
-- Tabla aparte y de solo agregar: las bitacoras son append-only (20260721130000)
-- y no se modifican. `id` = '<source>:<event_id>' hace cada recibo unico.
-- No mueve fondos; el contrato no cambia.
CREATE TABLE IF NOT EXISTS nirium_receipts (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL CHECK (source IN ('audit_log', 'platform_risk_events')),
  event_id    UUID NOT NULL,
  trade_id    UUID,
  cid         TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  record      JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nirium_receipts_trade ON nirium_receipts (trade_id, created_at);
CREATE INDEX IF NOT EXISTS idx_nirium_receipts_source_time ON nirium_receipts (source, created_at);

DROP TRIGGER IF EXISTS enforce_append_only_nirium_receipts ON nirium_receipts;
CREATE TRIGGER enforce_append_only_nirium_receipts
  BEFORE UPDATE OR DELETE ON nirium_receipts
  FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();
