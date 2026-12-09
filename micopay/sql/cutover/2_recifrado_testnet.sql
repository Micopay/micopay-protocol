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
-- Qué se aplica:
-- - HTLC: solo operaciones de testnet.
-- - Llaves demo (`users`, sin red): solo de quien no es agente activo en
--   mainnet. Mainnet no descifra llaves demo (solo las escribe el seed, que en
--   producción está apagado).
-- - En los dos casos, solo si la fila sigue igual que cuando se recifró (misma
--   huella del texto cifrado) y no tiene versión. Un secreto que ya se retiró
--   (NULL) se salta: es una omisión explicada.
-- Cualquier otra diferencia aborta todo: no se aplica a medias.
--
-- Con FORCE, el dueño sin política no ve filas: se abren políticas estrechas
-- solo dentro de esta transacción. Se puede volver a correr: la segunda vez no
-- encuentra nada pendiente.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE POLICY trades_recifrado_fase2 ON trades TO micopay_migrator
  USING (network = 'testnet') WITH CHECK (network = 'testnet');
CREATE POLICY agent_networks_recifrado_fase2 ON agent_networks FOR SELECT TO micopay_migrator
  USING (true);

CREATE TEMP TABLE recifrado_resultado (tipo TEXT, pendientes INT, aplicadas INT) ON COMMIT DROP;

-- Pendientes: lo que debería aplicarse si nada cambió desde el recifrado.
INSERT INTO recifrado_resultado
SELECT 'htlc', count(*), 0
  FROM htlc_secret_staging s
  JOIN trades t ON t.id = s.trade_id
 WHERE t.network = 'testnet' AND t.secret_key_version IS NULL AND t.secret_enc IS NOT NULL;

INSERT INTO recifrado_resultado
SELECT 'demo', count(*), 0
  FROM demo_key_staging s
  JOIN users u ON u.id = s.user_id
 WHERE u.demo_secret_key_version IS NULL AND u.demo_secret_enc IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM agent_networks an
                    WHERE an.user_id = u.id AND an.network = 'public' AND an.status = 'active');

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
UPDATE recifrado_resultado SET aplicadas = (SELECT count(*) FROM aplicadas) WHERE tipo = 'htlc';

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
     AND NOT EXISTS (SELECT 1 FROM agent_networks an
                      WHERE an.user_id = u.id AND an.network = 'public' AND an.status = 'active')
  RETURNING u.id
)
UPDATE recifrado_resultado SET aplicadas = (SELECT count(*) FROM aplicadas) WHERE tipo = 'demo';

-- Una fila pendiente que no se aplicó cambió después del recifrado: no se
-- sabe por qué, así que no se aplica nada.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN SELECT * FROM recifrado_resultado WHERE pendientes <> aplicadas LOOP
    RAISE EXCEPTION 'Recifrado %: % pendientes, % aplicadas. Nada se aplicó.', r.tipo, r.pendientes, r.aplicadas;
  END LOOP;
END $$;

DROP POLICY trades_recifrado_fase2 ON trades;
DROP POLICY agent_networks_recifrado_fase2 ON agent_networks;

SELECT * FROM recifrado_resultado ORDER BY tipo;

COMMIT;
