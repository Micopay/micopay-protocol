-- Rollback de 20261205120000 — C0.
-- OJO: revertir el código a una versión anterior a C0 vuelve a leer
-- `users.kyc_level` como fuente. Después del cambio a live, eso solo es seguro
-- si la caché ya se limpió de los niveles de sandbox.
DROP TABLE IF EXISTS kyc_webhook_deliveries;
DROP INDEX IF EXISTS idx_kyc_didit_sessions_effective;
ALTER TABLE kyc_didit_sessions DROP CONSTRAINT IF EXISTS chk_kyc_didit_sessions_environment;
ALTER TABLE kyc_didit_sessions
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS workflow_id,
  DROP COLUMN IF EXISTS environment;
