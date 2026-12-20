-- Rollback de 20261209130000_compliance_filings_net_writer. Los informes que
-- el backend haya escrito en compliance_filings_net se quedan ahí: la tabla es
-- de solo inserción y la evidencia no se borra.

DO $$
DECLARE
  r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['micopay_public', 'micopay_testnet'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON compliance_filings_net FROM %I', r);
    END IF;
  END LOOP;
END $$;

DROP INDEX IF EXISTS compliance_filings_net_period_key;
ALTER TABLE compliance_filings_net ALTER COLUMN id DROP DEFAULT;
