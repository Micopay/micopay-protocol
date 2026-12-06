/**
 * Plan de testnet 1B (§2.5): recifra a staging los secretos de testnet con su
 * propia llave. Ver services/secretReencrypt.service.ts.
 *
 * Corre en una tarea aislada (sin ECS Exec) con el login del migrador y las
 * dos llaves inyectadas por ECS. No imprime material, solo conteos e IDs.
 *
 *   MIGRATION_DATABASE_URL=...
 *   SECRET_ENCRYPTION_KEY=...            llave actual (origen)
 *   TESTNET_SECRET_ENCRYPTION_KEY=...    llave de testnet (destino)
 *   [TESTNET_KEY_VERSION=testnet-v1]
 *   node dist/scripts/reencrypt-testnet-secrets.js
 */
import pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import { reencryptTestnetSecrets } from '../services/secretReencrypt.service.js';

async function main(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  const sourceKeyHex = process.env.SECRET_ENCRYPTION_KEY;
  const targetKeyHex = process.env.TESTNET_SECRET_ENCRYPTION_KEY;
  if (!url || !sourceKeyHex || !targetKeyHex) {
    throw new Error('Faltan MIGRATION_DATABASE_URL, SECRET_ENCRYPTION_KEY o TESTNET_SECRET_ENCRYPTION_KEY');
  }
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const report = await reencryptTestnetSecrets(
      client,
      { sourceKeyHex, targetKeyHex, targetVersion: process.env.TESTNET_KEY_VERSION || 'testnet-v1' },
      (seed) => Keypair.fromSecret(seed).publicKey(),
    );
    console.log(JSON.stringify(report, null, 2));
    if (report.trades.failed.length || report.demoKeys.failed.length) process.exitCode = 2;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && /reencrypt-testnet-secrets\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
