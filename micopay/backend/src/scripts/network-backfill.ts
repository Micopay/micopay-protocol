/**
 * Plan de testnet 1B: etiqueta el histórico con su red. Ver
 * services/networkBackfill.service.ts para la evidencia que usa.
 *
 * Por omisión es un ENSAYO: hace todo en una transacción, imprime el reporte y
 * la deshace. Solo escribe con BACKFILL_APPLY=true.
 *
 * Corre con el login del migrador (MIGRATION_DATABASE_URL), en la tarea de
 * migración:
 *
 *   BACKFILL_PUBLIC_CONTRACTS=C...      contratos de mainnet
 *   BACKFILL_TESTNET_CONTRACTS=C...,C...  contratos de testnet
 *   BACKFILL_CUTOVER_START=2026-11-27T19:58:42Z
 *   BACKFILL_CUTOVER_END=2026-11-27T20:15:00Z
 *   BACKFILL_DIDIT_LIVE_SINCE=2026-12-05T21:02:23Z
 *   [BACKFILL_APPLY=true]
 *   node dist/scripts/network-backfill.js
 */
import pg from 'pg';
import { runNetworkBackfill } from '../services/networkBackfill.service.js';

function list(name: string): string[] {
  return (process.env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

function date(name: string): Date {
  const v = process.env[name];
  if (!v || Number.isNaN(Date.parse(v))) throw new Error(`${name} (fecha ISO) es obligatorio`);
  return new Date(v);
}

async function main(): Promise<void> {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('MIGRATION_DATABASE_URL o DATABASE_URL es obligatorio');
  const cfg = {
    publicContracts: list('BACKFILL_PUBLIC_CONTRACTS'),
    testnetContracts: list('BACKFILL_TESTNET_CONTRACTS'),
    cutoverStart: date('BACKFILL_CUTOVER_START'),
    cutoverEnd: date('BACKFILL_CUTOVER_END'),
    diditLiveSince: date('BACKFILL_DIDIT_LIVE_SINCE'),
  };
  if (!cfg.publicContracts.length || !cfg.testnetContracts.length) {
    throw new Error('BACKFILL_PUBLIC_CONTRACTS y BACKFILL_TESTNET_CONTRACTS son obligatorios');
  }
  if (cfg.cutoverEnd < cfg.cutoverStart) throw new Error('BACKFILL_CUTOVER_END es anterior al inicio');
  const apply = process.env.BACKFILL_APPLY === 'true';

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const report = await runNetworkBackfill(client, cfg, apply);
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', ...report }, null, 2));
  } finally {
    await client.end();
  }
}

if (process.argv[1] && /network-backfill\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
