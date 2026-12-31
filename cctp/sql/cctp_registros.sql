-- Envios y enlaces de pago del servicio de CCTP. Una tabla en la base de cada red.
-- El login se crea aparte, con su contrasena en SSM, y se dice cual es antes de aplicar:
--   SET cctp.login = 'micopay_cctp_testnet';   -- o 'micopay_cctp_public'
CREATE TABLE IF NOT EXISTS cctp_registros (
  tipo        text        NOT NULL CHECK (tipo IN ('envios', 'cobros')),
  id          text        NOT NULL,
  datos       jsonb       NOT NULL,
  creado      timestamptz NOT NULL DEFAULT now(),
  actualizado timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tipo, id)
);
DO $$
DECLARE login text := current_setting('cctp.login');
BEGIN
  IF login NOT IN ('micopay_cctp_testnet', 'micopay_cctp_public') THEN
    RAISE EXCEPTION 'cctp.login no reconocido: %', login;
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', login);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON cctp_registros TO %I', login);
END $$;
