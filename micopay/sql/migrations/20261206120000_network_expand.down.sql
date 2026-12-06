-- Rollback de 20261206120000_network_expand. Borra la red de cada fila: solo
-- antes de clasificar el histórico.

DROP TABLE IF EXISTS ramp_accounts;
DROP TABLE IF EXISTS kyc_verifications;
DROP TABLE IF EXISTS record_network_attribution;
DROP TABLE IF EXISTS agent_networks;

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
    EXECUTE format('ALTER TABLE %I DROP COLUMN IF EXISTS network', t);
  END LOOP;
END $$;

DROP DOMAIN IF EXISTS micopay_network;
