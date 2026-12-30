-- Envios y enlaces de pago del servicio de CCTP. Solo en la base de TESTNET.
CREATE TABLE IF NOT EXISTS cctp_registros (
  tipo        text        NOT NULL CHECK (tipo IN ('envios', 'cobros')),
  id          text        NOT NULL,
  datos       jsonb       NOT NULL,
  creado      timestamptz NOT NULL DEFAULT now(),
  actualizado timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tipo, id)
);
GRANT SELECT, INSERT, UPDATE ON cctp_registros TO micopay_testnet;
