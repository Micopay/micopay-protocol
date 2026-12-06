-- Rollback de 20261202120000 — recibos anclados con Nirium.
DROP TRIGGER IF EXISTS enforce_append_only_nirium_receipts ON nirium_receipts;
DROP TABLE IF EXISTS nirium_receipts;
