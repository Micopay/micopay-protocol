/**
 * Plan de testnet 1B (§2.5): recifra con la llave de testnet los secretos de
 * las operaciones de testnet y las llaves de los agentes demo, y los deja en
 * staging. El backend de testnet nunca recibe la llave de producción.
 *
 * - Solo operaciones que no han terminado: el secreto de una terminada ya no
 *   mueve fondos.
 * - Cada secreto se verifica en memoria antes de guardarlo: el HTLC contra su
 *   `secret_hash` y la llave demo contra la dirección pública del agente.
 * - Nada del material sale de este proceso: ni logs ni reporte, solo IDs y
 *   resultados.
 * - `source_sha256` es la huella del texto cifrado original. En el corte solo
 *   se aplica si la fila sigue igual.
 * - Idempotente: lo que ya está en staging con la misma huella se salta.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import type pg from 'pg';

export interface ReencryptKeys {
  /** Llave con que se cifró originalmente (la del backend actual). */
  sourceKeyHex: string;
  /** Llave nueva de testnet. */
  targetKeyHex: string;
  /** Etiqueta de la llave nueva, p. ej. 'testnet-v1'. */
  targetVersion: string;
}

export interface ReencryptReport {
  trades: { staged: number; skipped: number; failed: string[] };
  demoKeys: { staged: number; skipped: number; failed: string[] };
}

function key(hex: string, name: string): Buffer {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`${name} debe ser de 64 caracteres hex`);
  return Buffer.from(hex, 'hex');
}

export function decryptWith(k: Buffer, encrypted: Buffer, nonce: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', k, nonce);
  decipher.setAuthTag(encrypted.subarray(-16));
  return decipher.update(encrypted.subarray(0, -16)).toString('utf8') + decipher.final('utf8');
}

export function encryptWith(k: Buffer, plain: string): { encrypted: Buffer; nonce: Buffer } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', k, nonce);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { encrypted, nonce };
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export async function reencryptTestnetSecrets(
  client: pg.ClientBase,
  keys: ReencryptKeys,
  derivePublicKey: (secretSeed: string) => string,
): Promise<ReencryptReport> {
  if (keys.sourceKeyHex.toLowerCase() === keys.targetKeyHex.toLowerCase()) {
    throw new Error('La llave de testnet no puede ser la misma que la de origen');
  }
  const source = key(keys.sourceKeyHex, 'la llave de origen');
  const target = key(keys.targetKeyHex, 'la llave de testnet');
  const report: ReencryptReport = {
    trades: { staged: 0, skipped: 0, failed: [] },
    demoKeys: { staged: 0, skipped: 0, failed: [] },
  };

  const trades = await client.query<{ id: string; secret_hash: string; secret_enc: Buffer; secret_nonce: Buffer }>(
    `SELECT id, secret_hash, secret_enc, secret_nonce FROM trades
      WHERE network = 'testnet' AND secret_enc IS NOT NULL AND secret_nonce IS NOT NULL
        AND secret_key_version IS NULL
        AND status NOT IN ('completed', 'cancelled', 'refunded')`,
  );
  for (const t of trades.rows) {
    const fingerprint = sha256(t.secret_enc);
    const prev = await client.query(
      `SELECT 1 FROM htlc_secret_staging WHERE trade_id = $1 AND source_sha256 = $2 AND key_version = $3`,
      [t.id, fingerprint, keys.targetVersion],
    );
    if (prev.rowCount) { report.trades.skipped++; continue; }
    try {
      const secret = decryptWith(source, t.secret_enc, t.secret_nonce);
      if (sha256(Buffer.from(secret, 'hex')) !== t.secret_hash) throw new Error('hash');
      const out = encryptWith(target, secret);
      const back = decryptWith(target, out.encrypted, out.nonce);
      if (sha256(Buffer.from(back, 'hex')) !== t.secret_hash) throw new Error('roundtrip');
      await client.query(
        `INSERT INTO htlc_secret_staging (trade_id, key_version, secret_enc, secret_nonce, source_sha256)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (trade_id) DO UPDATE SET key_version = EXCLUDED.key_version,
           secret_enc = EXCLUDED.secret_enc, secret_nonce = EXCLUDED.secret_nonce,
           source_sha256 = EXCLUDED.source_sha256, verified_at = NOW()`,
        [t.id, keys.targetVersion, out.encrypted, out.nonce, fingerprint],
      );
      report.trades.staged++;
    } catch {
      report.trades.failed.push(t.id);
    }
  }

  // Los agentes demo solo existen en testnet.
  const demos = await client.query<{ id: string; stellar_address: string; demo_secret_enc: Buffer; demo_secret_nonce: Buffer }>(
    `SELECT id, stellar_address, demo_secret_enc, demo_secret_nonce FROM users
      WHERE demo_secret_enc IS NOT NULL AND demo_secret_nonce IS NOT NULL
        AND demo_secret_key_version IS NULL`,
  );
  for (const u of demos.rows) {
    const fingerprint = sha256(u.demo_secret_enc);
    const prev = await client.query(
      `SELECT 1 FROM demo_key_staging WHERE user_id = $1 AND source_sha256 = $2 AND key_version = $3`,
      [u.id, fingerprint, keys.targetVersion],
    );
    if (prev.rowCount) { report.demoKeys.skipped++; continue; }
    try {
      const seed = decryptWith(source, u.demo_secret_enc, u.demo_secret_nonce);
      if (derivePublicKey(seed) !== u.stellar_address) throw new Error('address');
      const out = encryptWith(target, seed);
      if (derivePublicKey(decryptWith(target, out.encrypted, out.nonce)) !== u.stellar_address) {
        throw new Error('roundtrip');
      }
      await client.query(
        `INSERT INTO demo_key_staging (user_id, key_version, secret_enc, secret_nonce, source_sha256)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (user_id) DO UPDATE SET key_version = EXCLUDED.key_version,
           secret_enc = EXCLUDED.secret_enc, secret_nonce = EXCLUDED.secret_nonce,
           source_sha256 = EXCLUDED.source_sha256, verified_at = NOW()`,
        [u.id, keys.targetVersion, out.encrypted, out.nonce, fingerprint],
      );
      report.demoKeys.staged++;
    } catch {
      report.demoKeys.failed.push(u.id);
    }
  }
  return report;
}
