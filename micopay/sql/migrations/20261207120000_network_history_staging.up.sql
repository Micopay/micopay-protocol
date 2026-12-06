-- Migration 20261207120000 — red por fila, preparación del histórico.
--
-- Solo agrega estructura; no mueve datos ni cambia lo que lee el backend.
--
-- 1. `compliance_filings_net`: reemplazo de `compliance_filings` con la red
--    física en la fila. La original es de solo inserción y no admite el
--    UPDATE que la etiquetaría. El clasificador la llena; los consumidores
--    se cambian en el corte.
-- 2. Versión de la llave con que se cifró cada secreto (HTLC de operaciones y
--    llaves de agentes demo). NULL = la llave original del backend.
-- 3. Staging del recifrado: testnet tendrá su propia llave. El texto cifrado
--    con la llave nueva espera aquí hasta el corte; ningún backend lo lee.

SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS compliance_filings_net (
  id              UUID PRIMARY KEY,
  network         micopay_network NOT NULL CHECK (network IN ('public', 'testnet')),
  period_start    TIMESTAMPTZ NOT NULL,
  period_end      TIMESTAMPTZ NOT NULL,
  filing_type     VARCHAR(32) NOT NULL DEFAULT 'monthly_sat',
  report_data     JSONB NOT NULL,
  is_zero_report  BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, network)
);
CREATE INDEX IF NOT EXISTS idx_compliance_filings_net_period
  ON compliance_filings_net (network, period_start DESC, period_end DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'enforce_append_only_compliance_filings_net'
  ) THEN
    CREATE TRIGGER enforce_append_only_compliance_filings_net
      BEFORE UPDATE OR DELETE ON compliance_filings_net
      FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();
  END IF;
END $$;

ALTER TABLE trades ADD COLUMN IF NOT EXISTS secret_key_version TEXT;
ALTER TABLE users  ADD COLUMN IF NOT EXISTS demo_secret_key_version TEXT;

-- Un registro por secreto recifrado. `source_sha256` es la huella del texto
-- cifrado original: al aplicar en el corte solo se reemplaza si la fila
-- sigue igual (una liberación concurrente pudo haber borrado el secreto).
CREATE TABLE IF NOT EXISTS htlc_secret_staging (
  trade_id       UUID PRIMARY KEY REFERENCES trades(id) ON DELETE CASCADE,
  key_version    TEXT NOT NULL,
  secret_enc     BYTEA NOT NULL,
  secret_nonce   BYTEA NOT NULL,
  source_sha256  TEXT NOT NULL,
  verified_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS demo_key_staging (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_version    TEXT NOT NULL,
  secret_enc     BYTEA NOT NULL,
  secret_nonce   BYTEA NOT NULL,
  source_sha256  TEXT NOT NULL,
  verified_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- El backend no toca nada de esto hasta el corte. Donde no existe su login
-- (desarrollo) no hay nada que quitar.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_public') THEN
    REVOKE ALL ON compliance_filings_net, htlc_secret_staging, demo_key_staging FROM micopay_public;
  END IF;
END $$;
