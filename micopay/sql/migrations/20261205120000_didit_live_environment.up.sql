-- Migration 20261205120000 — C0: KYC de Didit live para mainnet.
--
-- Didit tiene dos entornos, sandbox y live, y una aprobación de sandbox no es
-- una verificación real. Cada sesión guarda de qué entorno salió, y el nivel
-- vigente se calcula solo con las sesiones aprobadas del entorno que tiene
-- configurado el backend (DIDIT_ENVIRONMENT). `users.kyc_level` queda como
-- caché de ese cálculo; ninguna decisión la lee.
--
-- Las filas que ya existen se marcan como sandbox y no se borran: son la
-- evidencia de lo que pasó antes de este cambio.

ALTER TABLE kyc_didit_sessions
  ADD COLUMN IF NOT EXISTS environment VARCHAR(8) NOT NULL DEFAULT 'sandbox',
  ADD COLUMN IF NOT EXISTS workflow_id TEXT,
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_kyc_didit_sessions_environment'
  ) THEN
    ALTER TABLE kyc_didit_sessions
      ADD CONSTRAINT chk_kyc_didit_sessions_environment
      CHECK (environment IN ('sandbox', 'live'));
  END IF;
END $$;

-- La fecha de aprobación de las sesiones viejas es la mejor evidencia que hay:
-- el webhook escribía `updated_at` en el mismo momento en que las aprobaba.
UPDATE kyc_didit_sessions
   SET approved_at = updated_at
 WHERE status = 'approved' AND approved_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_kyc_didit_sessions_effective
  ON kyc_didit_sessions (user_id, environment, status, approved_at DESC);

-- Cada aviso firmado de Didit queda registrado, con lo que se hizo con él.
-- Solo inserción: un aviso cuya sesión todavía no existe localmente (la carrera
-- entre que Didit crea la sesión y nuestro INSERT) se guarda como
-- 'unknown_session' y se aplica cuando la sesión aparece, con una fila nueva.
-- Didit solo reintenta dos veces en unos cinco minutos; sin esto se perdía.
-- Los avisos con firma inválida no se guardan: cualquiera podría llenar la tabla.
CREATE TABLE IF NOT EXISTS kyc_webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT,
  session_id TEXT NOT NULL,
  -- El entorno que dice el cuerpo firmado; NULL si no venía.
  environment TEXT,
  status TEXT NOT NULL,
  decision_reason TEXT,
  -- `created_at` del aviso: cuándo cambió el registro en Didit, no la entrega.
  record_changed_at TIMESTAMPTZ,
  outcome TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_kyc_webhook_deliveries_outcome CHECK (outcome IN (
    'applied',
    'applied_late',
    'duplicate',
    'unknown_session',
    'environment_mismatch',
    'refused_downgrade'
  ))
);

CREATE INDEX IF NOT EXISTS idx_kyc_webhook_deliveries_session
  ON kyc_webhook_deliveries (session_id, received_at DESC);

DROP TRIGGER IF EXISTS enforce_append_only_kyc_webhook_deliveries ON kyc_webhook_deliveries;
CREATE TRIGGER enforce_append_only_kyc_webhook_deliveries
  BEFORE UPDATE OR DELETE ON kyc_webhook_deliveries
  FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();
