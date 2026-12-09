-- Fase 2 del plan de testnet: aplicar el recifrado que 1B dejó en staging.
--
-- NO es una migración: se corre a mano, una vez, con el login dueño
-- (`micopay_migrator`), antes de arrancar el backend de testnet. Si algo
-- falla, la transacción entera se deshace.
--
-- En 1B, la tarea aislada `micopay-reencrypt` descifró con la llave de
-- producción los secretos HTLC de testnet y las llaves de los agentes demo, y
-- los cifró con la llave de testnet (`/micopay/testnet/SECRET_ENCRYPTION_KEY`).
-- Quedaron en `htlc_secret_staging` y `demo_key_staging`. El backend de
-- testnet nunca recibe la llave de producción: sin este paso no podría
-- descifrarlos.
--
-- Solo se reemplaza una fila que sigue igual que cuando se recifró (misma
-- huella del texto cifrado) y que no tiene versión todavía. Así no se pisa un
-- secreto que una liberación ya retiró ni se aplica dos veces.
--
-- Con FORCE, el dueño sin política no ve filas de `trades`: se abre una
-- política estrecha solo dentro de esta transacción.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE POLICY trades_recifrado_fase2 ON trades TO micopay_migrator
  USING (network = 'testnet') WITH CHECK (network = 'testnet');

CREATE TEMP TABLE recifrado_resultado (tipo TEXT, en_staging INT, aplicadas INT) ON COMMIT DROP;

WITH aplicadas AS (
  UPDATE trades t
     SET secret_enc = s.secret_enc,
         secret_nonce = s.secret_nonce,
         secret_key_version = s.key_version
    FROM htlc_secret_staging s
   WHERE t.id = s.trade_id
     AND t.network = 'testnet'
     AND t.secret_key_version IS NULL
     AND t.secret_enc IS NOT NULL
     AND encode(sha256(t.secret_enc), 'hex') = s.source_sha256
  RETURNING t.id
)
INSERT INTO recifrado_resultado
SELECT 'htlc', (SELECT count(*) FROM htlc_secret_staging), (SELECT count(*) FROM aplicadas);

WITH aplicadas AS (
  UPDATE users u
     SET demo_secret_enc = s.secret_enc,
         demo_secret_nonce = s.secret_nonce,
         demo_secret_key_version = s.key_version
    FROM demo_key_staging s
   WHERE u.id = s.user_id
     AND u.demo_secret_key_version IS NULL
     AND u.demo_secret_enc IS NOT NULL
     AND encode(sha256(u.demo_secret_enc), 'hex') = s.source_sha256
  RETURNING u.id
)
INSERT INTO recifrado_resultado
SELECT 'demo', (SELECT count(*) FROM demo_key_staging), (SELECT count(*) FROM aplicadas);

DROP POLICY trades_recifrado_fase2 ON trades;

SELECT * FROM recifrado_resultado ORDER BY tipo;

COMMIT;
