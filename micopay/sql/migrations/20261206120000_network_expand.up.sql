-- Migration 20261206120000 — red por fila, expansión compatible.
--
-- Prepara la base para que mainnet y testnet compartan la misma base sin
-- mezclarse. Esta migración no cambia nada de lo que se ve:
--
-- 1. El dominio `micopay_network` ('public', 'testnet', 'unverified').
-- 2. Una columna `network` en cada tabla de dinero, opcional y agregada SIN
--    default: el histórico queda en NULL hasta que se clasifique con evidencia,
--    en vez de quedar etiquetado según quién corrió la migración.
-- 3. Después, un default SOLO para las inserciones nuevas, según el login que
--    escribe: `micopay_public` etiqueta 'public' y `micopay_testnet` 'testnet'.
--    Cualquier otro login (desarrollo, pruebas) deja NULL.
-- 4. Tablas nuevas, vacías: `agent_networks`, `record_network_attribution`,
--    `kyc_verifications` y `ramp_accounts`. Nadie las usa todavía.
--
-- `compliance_filings` no lleva columna: es de solo inserción y se reemplaza
-- por una tabla con la red física en un paso posterior.

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'micopay_network') THEN
    CREATE DOMAIN micopay_network AS TEXT
      CHECK (VALUE IN ('public', 'testnet', 'unverified'));
  END IF;
END $$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'trades', 'audit_log', 'trade_messages', 'trade_disputes',
    'trade_cash_handoffs', 'trade_cash_claims', 'trade_claim_tokens',
    'kyc_volume_reservations', 'secret_access_log', 'user_monthly_volume',
    'ramp_orders', 'ramp_quotes', 'sign_requests', 'offline_mutations',
    'offline_mutations_audit', 'platform_risk_events', 'compliance_alerts',
    'processed_tx', 'event_cursor'
  ] LOOP
    -- Sin default: ADD COLUMN no toca las filas que ya existen ni dispara
    -- los triggers de solo inserción.
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS network micopay_network', t);
    EXECUTE format(
      'ALTER TABLE %I ALTER COLUMN network SET DEFAULT '
      '((CASE current_user WHEN ''micopay_public'' THEN ''public'' '
      'WHEN ''micopay_testnet'' THEN ''testnet'' END)::micopay_network)', t);
  END LOOP;
END $$;

-- Estado del agente por red. La pausa automática por cancelaciones o
-- disputas será por red: la actividad de demo no saca del mapa a un agente
-- real. La afiliación (`users.provider_status`) y el veto (`is_banned`,
-- `is_suspended`) siguen siendo globales.
CREATE TABLE IF NOT EXISTS agent_networks (
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  network           micopay_network NOT NULL CHECK (network IN ('public', 'testnet')),
  status            TEXT NOT NULL DEFAULT 'paused' CHECK (status IN ('active', 'paused')),
  availability      VARCHAR(16) NOT NULL DEFAULT 'online',
  auto_paused_at    TIMESTAMPTZ,
  auto_pause_reason TEXT,
  activated_at      TIMESTAMPTZ,
  activated_by      UUID,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, network)
);

-- A qué red pertenece un registro histórico que no puede llevar la red en la
-- fila (tablas de solo inserción). Solo inserción: una corrección es una fila
-- nueva que reemplaza (`supersedes`) a la anterior, y solo hay una vigente.
CREATE TABLE IF NOT EXISTS record_network_attribution (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  record_table  TEXT NOT NULL,
  record_id     TEXT NOT NULL,
  scope         TEXT NOT NULL CHECK (scope IN ('public', 'testnet', 'global')),
  evidence      JSONB NOT NULL,
  classified_by TEXT NOT NULL,
  classified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  supersedes    UUID REFERENCES record_network_attribution(id)
);
-- Una sola atribución original por registro, y cada una se reemplaza a lo
-- más una vez: la vigente es la que nadie reemplaza.
CREATE UNIQUE INDEX IF NOT EXISTS uq_record_network_attribution_root
  ON record_network_attribution (record_table, record_id) WHERE supersedes IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_record_network_attribution_supersedes
  ON record_network_attribution (supersedes) WHERE supersedes IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'enforce_append_only_record_network_attribution'
  ) THEN
    CREATE TRIGGER enforce_append_only_record_network_attribution
      BEFORE UPDATE OR DELETE ON record_network_attribution
      FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();
  END IF;
END $$;

-- La verificación de identidad es de la persona, pero cada resultado viene
-- de un entorno del proveedor (live o sandbox) y no valen lo mismo.
CREATE TABLE IF NOT EXISTS kyc_verifications (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider            TEXT NOT NULL,
  environment         TEXT NOT NULL CHECK (environment IN ('live', 'sandbox')),
  level               SMALLINT NOT NULL CHECK (level BETWEEN 0 AND 3),
  status              TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'review')),
  provider_session_id TEXT,
  verified_at         TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, environment, provider_session_id)
);
CREATE INDEX IF NOT EXISTS idx_kyc_verifications_user
  ON kyc_verifications (user_id, environment, status, verified_at DESC);

-- Cuentas con proveedores de rampa (p. ej. Etherfuse), una por entorno.
CREATE TABLE IF NOT EXISTS ramp_accounts (
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL,
  environment       TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  customer_id       TEXT,
  bank_account_id   TEXT,
  wallet_account_id TEXT,
  kyc_status        TEXT,
  kyc_message       TEXT,
  kyc_checked_at    TIMESTAMPTZ,
  clabe_last4       CHAR(4),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, provider, environment)
);

-- Solo el clasificador escribe atribuciones; el backend, si las necesita,
-- las lee. Donde no existe el login del backend (desarrollo) no hay nada que
-- quitar.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_public') THEN
    REVOKE INSERT, UPDATE, DELETE ON record_network_attribution FROM micopay_public;
  END IF;
END $$;
