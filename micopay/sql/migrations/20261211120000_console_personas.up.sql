-- Migration 20261211120000 — la consola lee personas (A5) y busca por teléfono (A8).
--
-- `micopay_console` ya lee operaciones y agentes (20261210120000). La ficha
-- de una persona (services/adminUsers.service.ts) lee además su KYC, su alta
-- como agente y su correo, que el contrato de la consola muestra al equipo
-- (micopay-admin docs/API.md, «Datos personales en la ficha»).
--
-- El teléfono no se concede: la huella SHA-256 de un número de 10 dígitos se
-- revierte por fuerza bruta, así que leerla es leer el teléfono. La consola
-- solo puede preguntar dos cosas, con funciones que corren con los permisos
-- de su dueño:
-- - `console_phone_on_file(ids)`: si cada persona dio teléfono (sí o no).
-- - `console_users_by_phone(hashes)`: qué personas tienen alguna de esas
--   huellas. Quien busca ya conoce el número.

CREATE OR REPLACE FUNCTION console_phone_on_file(ids UUID[])
RETURNS TABLE (id UUID, phone_on_file BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, (u.phone_hash IS NOT NULL OR u.deleted_phone_hash IS NOT NULL)
    FROM users u
   WHERE u.id = ANY(ids)
$$;

CREATE OR REPLACE FUNCTION console_users_by_phone(hashes TEXT[])
RETURNS TABLE (id UUID)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id
    FROM users u
   WHERE u.phone_hash = ANY(hashes) OR u.deleted_phone_hash = ANY(hashes)
   LIMIT 20
$$;

REVOKE ALL ON FUNCTION console_phone_on_file(UUID[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION console_users_by_phone(TEXT[]) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    GRANT SELECT (deleted_username, email, created_at, etherfuse_kyc_status, etherfuse_kyc_updated_at,
                  availability, kyc_level, kyc_provider)
      ON users TO micopay_console;
    GRANT SELECT (terms_confirmed_at, rate_percent, min_trade_mxn, max_trade_mxn, daily_cap_mxn)
      ON merchant_configs TO micopay_console;
    GRANT SELECT (user_id, environment, status, requested_level, approved_at, created_at)
      ON kyc_didit_sessions TO micopay_console;
    GRANT EXECUTE ON FUNCTION console_phone_on_file(UUID[]), console_users_by_phone(TEXT[])
      TO micopay_console;
  END IF;
END $$;
