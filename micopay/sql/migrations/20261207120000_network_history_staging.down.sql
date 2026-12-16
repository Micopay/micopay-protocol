-- Rollback de 20261207120000_network_history_staging. Solo antes del corte.

DROP TABLE IF EXISTS demo_key_staging;
DROP TABLE IF EXISTS htlc_secret_staging;
ALTER TABLE users  DROP COLUMN IF EXISTS demo_secret_key_version;
ALTER TABLE trades DROP COLUMN IF EXISTS secret_key_version;
DROP TABLE IF EXISTS compliance_filings_net;
