/**
 * Plan de testnet 1B: etiquetado del histórico y recifrado a staging, contra
 * PostgreSQL real.
 *
 * - El ensayo no deja nada escrito.
 * - Operaciones por contrato y fecha; hijas por su operación; lo demás por la
 *   hora, sin adivinar lo escrito durante el corte.
 * - Tablas de solo inserción por atribución lateral, sin tocar el registro.
 * - Repetirlo no cambia nada.
 * - El recifrado verifica cada secreto y no repite lo ya hecho.
 *
 * NECESITA POSTGRESQL REAL (crea y borra su propia base):
 *
 *   docker run -d --name mp-pg -e POSTGRES_PASSWORD=x -p 127.0.0.1:47432:5432 postgres:16-alpine
 *   ADMIN_DATABASE_URL=postgres://postgres:x@localhost:47432/postgres npm run test:network-backfill-pg
 */

import { deepStrictEqual, strictEqual, ok } from 'assert';
import { createHash } from 'crypto';
import pg from 'pg';
import { Keypair } from '@stellar/stellar-sdk';
import { runMigrations } from '../db/migrate.js';
import { runNetworkBackfill, type BackfillConfig } from '../services/networkBackfill.service.js';
import { decryptWith, encryptWith, reencryptTestnetSecrets } from '../services/secretReencrypt.service.js';

const admin = process.env.ADMIN_DATABASE_URL;
if (!admin) {
  console.error('ADMIN_DATABASE_URL es obligatorio (PostgreSQL real).');
  process.exit(1);
}

const RUN = Math.random().toString(36).slice(2, 8);
const DB = `backfill_test_${RUN}`;
const MAINNET = 'CMAINNET';
const TESTNET = 'CTESTNET';
const SOURCE_KEY = '11'.repeat(32);
const TARGET_KEY = '22'.repeat(32);

const cfg: BackfillConfig = {
  publicContracts: [MAINNET],
  testnetContracts: [TESTNET],
  cutoverStart: new Date('2026-11-27T19:58:42Z'),
  cutoverEnd: new Date('2026-11-27T20:15:00Z'),
  diditLiveSince: new Date('2026-12-05T21:02:23Z'),
};
const BEFORE = '2026-11-01T00:00:00Z';
const DURING = '2026-11-27T20:05:00Z';
const AFTER = '2026-12-01T00:00:00Z';

function dbUrl(): string {
  const u = new URL(admin!);
  u.pathname = `/${DB}`;
  return u.toString();
}

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function main(): Promise<void> {
  await withClient(admin!, (c) => c.query(`CREATE DATABASE ${DB}`));
  process.env.DATABASE_URL = dbUrl();
  delete process.env.MIGRATION_DATABASE_URL;

  try {
    await runMigrations();
    await withClient(dbUrl(), async (c) => {
      const user = async (label: string) => {
        const { rows } = await c.query(
          `INSERT INTO users (stellar_address, username, phone_hash) VALUES ($1, $2, $3) RETURNING id`,
          [Keypair.random().publicKey(), `bf_${label}_${RUN}`, `hash_bf_${label}_${RUN}`],
        );
        return rows[0].id as string;
      };
      const seller = await user('seller');
      const buyer = await user('buyer');
      await c.query(`UPDATE users SET provider_status = 'active' WHERE id = $1`, [buyer]);
      const secret = Buffer.alloc(32, 7).toString('hex');
      const secretHash = sha(Buffer.from(secret, 'hex'));
      const trade = async (contract: string | null, at: string, withSecret = false, hash = secretHash) => {
        const enc = withSecret ? encryptWith(Buffer.from(SOURCE_KEY, 'hex'), secret) : null;
        const { rows } = await c.query(
          `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, platform_fee_mxn,
                              secret_hash, secret_enc, secret_nonce, status, expires_at,
                              escrow_contract_id, created_at)
           VALUES ($1, $2, 'cashout', $2, 100, 1000000, 1, $3, $4, $5, 'pending', $6::timestamptz + interval '1 hour', $7, $6)
           RETURNING id`,
          [seller, buyer, hash, enc?.encrypted ?? null, enc?.nonce ?? null, at, contract],
        );
        return rows[0].id as string;
      };
      const tTestnet = await trade(TESTNET, BEFORE, true);
      const tLegacy = await trade(null, BEFORE);
      const tPublic = await trade(MAINNET, AFTER);
      const tOdd = await trade(MAINNET, BEFORE); // contrato de mainnet antes del corte
      const tBadSecret = await trade(TESTNET, BEFORE, true, 'f'.repeat(64));

      await c.query(
        `INSERT INTO audit_log (trade_id, from_state, to_state, actor) VALUES
           ($1, 'pending', 'locked', 'x'), ($2, 'pending', 'locked', 'x'), ($3, 'pending', 'locked', 'x')`,
        [tTestnet, tPublic, tOdd],
      );
      await c.query(
        `INSERT INTO processed_tx (tx_hash, source_route, user_id, processed_at) VALUES
           ('a1', 'trade/lock', $1, $2), ('a2', 'trade/lock', $1, $3), ('a3', 'trade/lock', $1, $4)`,
        [seller, BEFORE, DURING, AFTER],
      );
      await c.query(
        `INSERT INTO user_monthly_volume (user_id, month_key, amount_mxn) VALUES
           ($1, '2026-10', 10), ($1, '2026-11', 20), ($1, '2026-12', 30)`,
        [seller],
      );
      await c.query(
        `INSERT INTO platform_risk_events (action, entity_type, entity_id, details, created_at) VALUES
           ('kyc_gate.decision', 'kyc_gate', 'x', jsonb_build_object('trade_id', $1::text), $3),
           ('account.deleted', 'user', 'u', '{}', $3),
           ('abuse.cancel_cooldown', 'user', 'u', '{}', $4),
           ('abuse.cancel_cooldown', 'user', 'u', '{}', $5),
           ('trade.cancelled', 'trade', $2::text, '{}', $3)`,
        [tTestnet, tOdd, AFTER, BEFORE, DURING],
      );
      await c.query(
        `INSERT INTO compliance_filings (period_start, period_end, report_data, is_zero_report) VALUES
           ('2026-10-01', '2026-11-01', '{"n":0}', true), ('2026-11-01', '2026-12-01', '{"n":0}', true)`,
      );
      await c.query(
        `INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, approved_at, created_at) VALUES
           ('s-sandbox', $1, 2, 'approved', 'sandbox', $2, $2),
           ('s-live', $1, 2, 'approved', 'live', '2026-12-05T22:00:00Z', '2026-12-05T21:30:00Z'),
           ('s-live-early', $1, 1, 'pending', 'live', NULL, $2)`,
        [buyer, BEFORE],
      );
      const demoSeed = Keypair.random();
      const demoEnc = encryptWith(Buffer.from(SOURCE_KEY, 'hex'), demoSeed.secret());
      await c.query(
        `UPDATE users SET stellar_address = $2, demo_secret_enc = $3, demo_secret_nonce = $4 WHERE id = $1`,
        [seller, demoSeed.publicKey(), demoEnc.encrypted, demoEnc.nonce],
      );

      const nulls = async () => (await c.query(`SELECT count(*)::int n FROM trades WHERE network IS NULL`)).rows[0].n;

      // Ensayo: reporta lo mismo que el real y no deja nada.
      const dry = await runNetworkBackfill(c, cfg, false);
      strictEqual(dry.applied, false);
      strictEqual(dry.updated.trades, 5);
      strictEqual(await nulls(), 5, 'el ensayo no escribe en trades');
      strictEqual((await c.query(`SELECT count(*)::int n FROM record_network_attribution`)).rows[0].n, 0);
      strictEqual((await c.query(`SELECT count(*)::int n FROM compliance_filings_net`)).rows[0].n, 0);
      strictEqual((await c.query(`SELECT count(*)::int n FROM kyc_verifications`)).rows[0].n, 0);

      const real = await runNetworkBackfill(c, cfg, true);
      strictEqual(real.applied, true);
      deepStrictEqual(dry.byNetwork, real.byNetwork, 'el ensayo y el real coinciden');

      const net = async (table: string, where: string, params: unknown[]) =>
        (await c.query(`SELECT network FROM ${table} WHERE ${where}`, params)).rows.map((r) => r.network);
      deepStrictEqual(await net('trades', 'id = $1', [tTestnet]), ['testnet']);
      deepStrictEqual(await net('trades', 'id = $1', [tLegacy]), ['testnet']);
      deepStrictEqual(await net('trades', 'id = $1', [tPublic]), ['public']);
      deepStrictEqual(await net('trades', 'id = $1', [tOdd]), ['unverified']);
      deepStrictEqual(await net('audit_log', 'trade_id = $1', [tPublic]), ['public']);
      deepStrictEqual(await net('audit_log', 'trade_id = $1', [tOdd]), ['unverified']);
      deepStrictEqual(Object.values(real.childMismatches).filter((n) => n > 0), []);
      deepStrictEqual(await net('processed_tx', `tx_hash = 'a1'`, []), ['testnet']);
      deepStrictEqual(await net('processed_tx', `tx_hash = 'a2'`, []), [null], 'el corte no se adivina');
      deepStrictEqual(await net('processed_tx', `tx_hash = 'a3'`, []), ['public']);
      deepStrictEqual(
        (await c.query(`SELECT month_key, network FROM user_monthly_volume ORDER BY 1`)).rows.map((r) => `${r.month_key}:${r.network}`),
        ['2026-10:testnet', '2026-11:null', '2026-12:public'],
      );

      const scopes = (await c.query(
        `SELECT e.action, e.created_at, a.scope, a.evidence->>'rule' AS rule
           FROM platform_risk_events e
           LEFT JOIN record_network_attribution a ON a.record_table = 'platform_risk_events' AND a.record_id = e.id::text
          ORDER BY e.action, e.created_at`,
      )).rows.map((r) => `${r.action}:${r.scope}:${r.rule}`);
      deepStrictEqual(scopes, [
        'abuse.cancel_cooldown:testnet:backend_network_at_time',
        'abuse.cancel_cooldown:null:null', // escrito durante el corte
        'account.deleted:global:person_event',
        'kyc_gate.decision:testnet:trade', // la operación manda sobre la hora
        'trade.cancelled:null:null', // su operación no está verificada
      ]);
      deepStrictEqual(
        (await c.query(`SELECT network, period_start FROM compliance_filings_net`)).rows.map((r) => r.network),
        ['testnet'],
      );
      ok(real.filings.fingerprintsMatch, 'la copia de informes es idéntica');
      ok(real.unresolved.some((u) => u.table === 'compliance_filings'), 'el informe que cruza el corte queda pendiente');
      deepStrictEqual(
        (await c.query(`SELECT provider_session_id, environment, status FROM kyc_verifications ORDER BY 1`)).rows
          .map((r) => `${r.provider_session_id}:${r.environment}:${r.status}`),
        ['s-live:live:approved', 's-live-early:live:review', 's-sandbox:sandbox:approved'],
      );

      // Agentes: en mainnet en pausa; en testnet activo quien operó ahí.
      deepStrictEqual(real.agentNetworks, { public: 1, testnet: 1 });
      deepStrictEqual(
        (await c.query(`SELECT user_id = $1 AS es_agente, network, status FROM agent_networks ORDER BY network`, [buyer])).rows
          .map((r) => `${r.es_agente}:${r.network}:${r.status}`),
        ['true:public:paused', 'true:testnet:active'],
      );

      // Repetirlo no cambia nada.
      const again = await runNetworkBackfill(c, cfg, true);
      deepStrictEqual(again.byNetwork, real.byNetwork);
      strictEqual(again.updated.trades, 0);
      deepStrictEqual(Object.values(again.attributions).reduce((a, b) => a + b, 0), 0);
      strictEqual(again.filings.copied, 0);
      deepStrictEqual(again.agentNetworks, { public: 0, testnet: 0 });
      strictEqual((await c.query(`SELECT count(*)::int n FROM kyc_verifications`)).rows[0].n, 3);

      // Recifrado: el secreto bueno pasa, el que no cuadra con su hash no.
      const derive = (s: string) => Keypair.fromSecret(s).publicKey();
      const keys = { sourceKeyHex: SOURCE_KEY, targetKeyHex: TARGET_KEY, targetVersion: 'testnet-v1' };
      const r1 = await reencryptTestnetSecrets(c, keys, derive);
      deepStrictEqual(r1, {
        trades: { staged: 1, skipped: 0, failed: [tBadSecret] },
        demoKeys: { staged: 1, skipped: 0, failed: [] },
      });
      const staged = (await c.query(`SELECT secret_enc, secret_nonce FROM htlc_secret_staging WHERE trade_id = $1`, [tTestnet])).rows[0];
      strictEqual(decryptWith(Buffer.from(TARGET_KEY, 'hex'), staged.secret_enc, staged.secret_nonce), secret);
      const demo = (await c.query(`SELECT secret_enc, secret_nonce FROM demo_key_staging WHERE user_id = $1`, [seller])).rows[0];
      strictEqual(derive(decryptWith(Buffer.from(TARGET_KEY, 'hex'), demo.secret_enc, demo.secret_nonce)), demoSeed.publicKey());
      const r2 = await reencryptTestnetSecrets(c, keys, derive);
      strictEqual(r2.trades.skipped, 1);
      strictEqual(r2.demoKeys.skipped, 1);
      let refused = false;
      await reencryptTestnetSecrets(c, { ...keys, targetKeyHex: SOURCE_KEY }, derive).catch(() => { refused = true; });
      ok(refused, 'no acepta la misma llave de origen y destino');
    });
    console.log('networkBackfillPg: OK');
  } finally {
    await withClient(admin!, (c) => c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
