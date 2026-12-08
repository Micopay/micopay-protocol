-- Migration 20261209130000 — los informes del SAT pasan a `compliance_filings_net`.
--
-- Criterio 4 del plan de testnet (§2.3): la tabla de reemplazo, con la red
-- física en la fila, ya la llenó el clasificador de 1B con huellas idénticas.
-- Desde esta versión el backend escribe y lee ahí; la tabla vieja se conserva
-- intacta y el corte 1C se la quita a los runtimes.
--
-- 1. Se niega a seguir si falta en la nueva algún informe de la vieja: el
--    último delta lo atribuye el clasificador, nunca esta migración.
-- 2. `id` con default, para los informes nuevos.
-- 3. Un informe por red, tipo y período (antes solo lo evitaba un SELECT
--    previo, sin candado).
-- 4. Los runtimes leen e insertan; UPDATE y DELETE ya los bloquea el trigger
--    de solo inserción.

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  missing BIGINT;
BEGIN
  SELECT count(*) INTO missing
    FROM compliance_filings f
   WHERE NOT EXISTS (SELECT 1 FROM compliance_filings_net n WHERE n.id = f.id);
  IF missing > 0 THEN
    RAISE EXCEPTION '% informes de compliance_filings sin copiar a compliance_filings_net: corre el clasificador antes', missing;
  END IF;
END $$;

ALTER TABLE compliance_filings_net ALTER COLUMN id SET DEFAULT gen_random_uuid();

CREATE UNIQUE INDEX IF NOT EXISTS compliance_filings_net_period_key
  ON compliance_filings_net (network, filing_type, period_start);

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['micopay_public', 'micopay_testnet'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('GRANT SELECT, INSERT ON compliance_filings_net TO %I', r);
    END IF;
  END LOOP;
END $$;
