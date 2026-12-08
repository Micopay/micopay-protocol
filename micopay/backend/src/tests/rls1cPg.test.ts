/**
 * Corte 1C del plan de testnet: cada login ve y escribe solo su red.
 *
 * Criterio 1 del §10 del plan: la prueba de RLS de Codex (revisión v0.4, §7)
 * sobre el esquema REAL (todas las migraciones + sql/cutover/1c_corte.sql) y
 * con el pool de `pg` de Node conectado como cada login, no solo con psql.
 *
 * - Lectura ajena: vacía. UPDATE y DELETE ajenos: 0 filas.
 * - INSERT y reetiquetado ajenos, y upsert sobre una operación ajena: 42501.
 * - Una hija que apunta a la operación de la otra red: 23503 (FK compuesta).
 * - Cambiar parámetros de sesión no cambia nada.
 * - El trigger de reservas KYC solo toca la red de la operación.
 * - Llaves con red: el mismo contrato, tx o mes en las dos redes no choca.
 * - Eventos de la persona: se ven por su red o su atribución vigente; sin
 *   atribución, ocultos.
 * - El dueño, sin política, ve cero filas (FORCE).
 * - El aislamiento se mantiene entre conexiones del pool y al reconectar.
 *
 * NECESITA POSTGRESQL REAL (crea y borra su base y sus roles):
 *
 *   ADMIN_DATABASE_URL=postgres://postgres:x@localhost:5432/postgres npm run test:rls-1c-pg
 */

import { strictEqual, ok, deepStrictEqual, rejects } from 'assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runMigrations } from '../db/migrate.js';

const admin = process.env.ADMIN_DATABASE_URL;
if (!admin) {
  console.error('ADMIN_DATABASE_URL es obligatorio (PostgreSQL real).');
  process.exit(1);
}

const RUN = Math.random().toString(36).slice(2, 8);
const DB = `rls1c_test_${RUN}`;
const PW = `pw_${RUN}`;
const ROLES = ['micopay_migrator', 'micopay_public', 'micopay_testnet', 'micopay_quarantine_ro'];
// Tablas de solo inserción (trigger prevent_update_or_delete).
const APPEND_ONLY = [
  'platform_risk_events', 'compliance_alerts', 'compliance_filings', 'compliance_filings_net',
  'kyc_webhook_deliveries', 'escrow_events',
];

function urlFor(user?: string): string {
  const u = new URL(admin!);
  u.pathname = `/${DB}`;
  if (user) {
    u.username = user;
    u.password = PW;
  }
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

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

async function main(): Promise<void> {
  await withClient(admin!, (c) => c.query(`CREATE DATABASE ${DB}`));
  const created: string[] = [];
  await withClient(admin!, async (c) => {
    for (const role of ROLES) {
      const { rowCount } = await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (!rowCount) {
        await c.query(`CREATE ROLE ${role} LOGIN PASSWORD '${PW}'`);
        created.push(role);
      } else {
        await c.query(`ALTER ROLE ${role} LOGIN PASSWORD '${PW}'`);
      }
    }
  });

  process.env.DATABASE_URL = urlFor();
  delete process.env.MIGRATION_DATABASE_URL;
  const pools: pg.Pool[] = [];

  try {
    await runMigrations();

    // Como en producción (1A): todo es del migrador; los runtimes tienen DML,
    // solo SELECT/INSERT en las de solo inserción y solo leen la versión.
    const T = { pub: randomUUID(), test: randomUUID(), unv: randomUUID(), pub2: randomUUID() };
    const ev = { pub: randomUUID(), test: randomUUID(), global: randomUUID(), attTest: randomUUID(), none: randomUUID() };
    let seller = '';
    let buyer = '';
    await withClient(urlFor(), async (c) => {
      await c.query(`GRANT USAGE, CREATE ON SCHEMA public TO micopay_migrator`);
      await c.query(`DO $$ DECLARE r RECORD; BEGIN
        FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'r' LOOP
          EXECUTE format('ALTER TABLE %I OWNER TO micopay_migrator', r.relname);
        END LOOP;
        FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                  WHERE n.nspname = 'public' AND p.prokind = 'f' AND NOT EXISTS (
                    SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') LOOP
          EXECUTE format('ALTER FUNCTION %s OWNER TO micopay_migrator', r.f);
        END LOOP;
      END $$`);
      for (const role of ['micopay_public', 'micopay_testnet']) {
        await c.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await c.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
        await c.query(`REVOKE UPDATE, DELETE ON ${APPEND_ONLY.join(', ')} FROM ${role}`);
        await c.query(`REVOKE ALL ON record_network_attribution, schema_migrations FROM ${role}`);
        await c.query(`GRANT SELECT ON schema_migrations TO ${role}`);
      }
      await c.query(`GRANT USAGE ON SCHEMA public TO micopay_quarantine_ro`);
      await c.query(`GRANT SELECT ON trades TO micopay_quarantine_ro`);

      // Histórico antes del corte, ya etiquetado (1B).
      seller = (await c.query(`INSERT INTO users (username) VALUES ($1) RETURNING id`, [`agente_${RUN}`])).rows[0].id;
      buyer = (await c.query(`INSERT INTO users (username) VALUES ($1) RETURNING id`, [`cliente_${RUN}`])).rows[0].id;
      const trade = (id: string, network: string) => c.query(
        `INSERT INTO trades (id, seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash, network)
         VALUES ($1, $2, $3, 'deposit', $2, 300, 1000, $4, $5)`,
        [id, seller, buyer, randomUUID().replace(/-/g, '').padEnd(64, '0'), network],
      );
      await trade(T.pub, 'public');
      await trade(T.pub2, 'public');
      await trade(T.test, 'testnet');
      await trade(T.unv, 'unverified');
      for (const [id, network] of [[T.pub, 'public'], [T.test, 'testnet']]) {
        await c.query(
          `INSERT INTO kyc_volume_reservations (trade_id, user_id, month_key, amount_mxn, network)
           VALUES ($1, $2, '2026-12', 300, $4), ($1, $3, '2026-12', 300, $4)`,
          [id, seller, buyer, network],
        );
        await c.query(
          `INSERT INTO audit_log (trade_id, from_state, to_state, actor, network) VALUES ($1, 'a', 'b', 'x', $2)`,
          [id, network],
        );
      }
      await c.query(`INSERT INTO trade_messages (trade_id, sender_id, body, network) VALUES ($1, $2, 'hola', 'unverified')`, [T.unv, seller]);

      // Eventos de la persona: red explícita, o NULL con atribución.
      const risk = (id: string, network: string | null) => c.query(
        `INSERT INTO platform_risk_events (id, action, entity_type, entity_id, network) VALUES ($1, 'x', 'user', $2, $3)`,
        [id, seller, network],
      );
      await risk(ev.pub, 'public');
      await risk(ev.test, 'testnet');
      await risk(ev.global, null);
      await risk(ev.attTest, null);
      await risk(ev.none, null);
      const attribute = (id: string, scope: string) => c.query(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by)
         VALUES ('platform_risk_events', $1, $2, '{}', 'prueba')`,
        [id, scope],
      );
      await attribute(ev.global, 'global');
      await attribute(ev.attTest, 'public');
      // La vigente es la última: 'public' corregida a 'testnet'.
      await c.query(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by, supersedes)
         SELECT 'platform_risk_events', $1, 'testnet', '{}', 'prueba', id
           FROM record_network_attribution WHERE record_id = $1`,
        [ev.attTest],
      );
    });

    // El corte, como lo correría el migrador en la ventana.
    const cut = readFileSync(join(process.cwd(), '..', 'sql', 'cutover', '1c_corte.sql'), 'utf-8');
    await withClient(urlFor('micopay_migrator'), (c) => c.query(cut));

    const pool = (role: string) => {
      const p = new pg.Pool({ connectionString: urlFor(role), max: 3 });
      pools.push(p);
      return p;
    };
    const pub = pool('micopay_public');
    const test = pool('micopay_testnet');

    console.log('1. Cada login ve solo su red');
    deepStrictEqual(ids((await pub.query('SELECT id FROM trades')).rows), [T.pub, T.pub2].sort());
    deepStrictEqual(ids((await test.query('SELECT id FROM trades')).rows), [T.test]);
    const quarantine = await withClient(urlFor('micopay_quarantine_ro'), (c) => c.query('SELECT id FROM trades'));
    deepStrictEqual(ids(quarantine.rows), [T.unv], 'la cuarentena solo ve unverified');
    strictEqual((await pub.query('SELECT 1 FROM kyc_volume_reservations')).rowCount, 2);
    strictEqual((await test.query('SELECT 1 FROM audit_log')).rowCount, 1);
    console.log('   ✓\n');

    console.log('2. Un parámetro de sesión no cambia la red');
    await withClient(urlFor('micopay_testnet'), async (c) => {
      await c.query(`SET micopay.network = 'public'`);
      await c.query(`SELECT set_config('app.network', 'public', false)`);
      deepStrictEqual(ids((await c.query('SELECT id FROM trades')).rows), [T.test]);
    });
    console.log('   ✓\n');

    console.log('3. Escrituras ajenas: 0 filas o rechazo');
    strictEqual((await test.query(`UPDATE trades SET status = 'completed' WHERE id = $1`, [T.pub])).rowCount, 0);
    strictEqual((await test.query(`DELETE FROM trades WHERE id = $1`, [T.pub])).rowCount, 0);
    strictEqual(await code(test.query(`UPDATE trades SET network = 'public' WHERE id = $1`, [T.test])), '42501', 'reetiquetar');
    strictEqual(await code(test.query(
      `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash, network)
       VALUES ($1, $2, 'deposit', $1, 1, 1, 'h', 'public')`, [seller, buyer])), '42501', 'insertar en la otra red');
    strictEqual(await code(test.query(
      `INSERT INTO trades (id, seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash)
       VALUES ($1, $2, $3, 'deposit', $2, 1, 1, 'h')
       ON CONFLICT (id) DO UPDATE SET status = 'completed'`, [T.pub, seller, buyer])), '42501', 'upsert sobre una ajena');
    strictEqual(await code(test.query(
      `INSERT INTO trade_messages (trade_id, sender_id, body) VALUES ($1, $2, 'x')`, [T.pub, seller])), '23503', 'hija de una ajena');
    const own = await test.query(
      `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash)
       VALUES ($1, $2, 'deposit', $1, 1, 1, 'h') RETURNING network`, [seller, buyer]);
    strictEqual(own.rows[0].network, 'testnet', 'lo propio se etiqueta solo');
    console.log('   ✓\n');

    console.log('4. El trigger de reservas solo toca la red de la operación');
    await test.query(`UPDATE trades SET status = 'cancelled' WHERE id = $1`, [T.test]);
    await pub.query(`UPDATE trades SET status = 'completed' WHERE id = $1`, [T.pub]);
    const reservations = await withClient(urlFor(), (c) => c.query(
      `SELECT network, status, count(*)::int AS n FROM kyc_volume_reservations GROUP BY 1, 2 ORDER BY 1`));
    deepStrictEqual(reservations.rows, [
      { network: 'public', status: 'finalized', n: 2 },
      { network: 'testnet', status: 'released', n: 2 },
    ]);
    console.log('   ✓\n');

    console.log('5. Llaves con red: lo mismo en las dos redes no choca');
    const contract = 'C'.padEnd(56, 'A');
    for (const [p, network, ledger] of [[pub, 'public', 10], [test, 'testnet', 20], [pub, 'public', 11]] as const) {
      await p.query(
        `INSERT INTO event_cursor (network, contract_id, last_ledger, updated_at) VALUES ($3, $1, $2, NOW())
         ON CONFLICT (network, contract_id) DO UPDATE SET last_ledger = EXCLUDED.last_ledger, updated_at = NOW()`,
        [contract, ledger, network]);
    }
    strictEqual(Number((await pub.query('SELECT last_ledger FROM event_cursor')).rows[0].last_ledger), 11);
    strictEqual(Number((await test.query('SELECT last_ledger FROM event_cursor')).rows[0].last_ledger), 20);
    const mark = (p: pg.Pool, network: string) => p.query(
      `INSERT INTO processed_tx (network, tx_hash, source_route, user_id, processed_at) VALUES ($3, $1, 'x', $2, NOW())
       ON CONFLICT (network, tx_hash) DO NOTHING RETURNING tx_hash`, ['abc', seller, network]);
    strictEqual((await mark(pub, 'public')).rowCount, 1);
    strictEqual((await mark(test, 'testnet')).rowCount, 1, 'la otra red no cuenta como repetición');
    strictEqual((await mark(pub, 'public')).rowCount, 0, 'la repetición en la misma red sí');
    for (const p of [pub, test]) {
      await p.query(`INSERT INTO user_monthly_volume (user_id, month_key, amount_mxn) VALUES ($1, '2026-12', 5)`, [seller]);
    }
    console.log('   ✓\n');

    console.log('6. Eventos de la persona: red o atribución vigente');
    deepStrictEqual(ids((await pub.query('SELECT id FROM platform_risk_events')).rows), [ev.pub, ev.global].sort());
    deepStrictEqual(ids((await test.query('SELECT id FROM platform_risk_events')).rows), [ev.test, ev.global, ev.attTest].sort());
    strictEqual(await code(pub.query(
      `INSERT INTO platform_risk_events (action, entity_type, entity_id, network) VALUES ('x', 'user', 'y', NULL)`)),
      '42501', 'el runtime no crea eventos sin red');
    strictEqual(await code(pub.query('SELECT 1 FROM record_network_attribution')), '42501', 'ni lee las atribuciones');
    strictEqual(await code(pub.query('SELECT 1 FROM compliance_filings')), '42501', 'la tabla vieja de informes ya no es suya');
    console.log('   ✓\n');

    console.log('7. El dueño sin política ve cero filas (FORCE)');
    strictEqual((await withClient(urlFor('micopay_migrator'), (c) => c.query('SELECT 1 FROM trades'))).rowCount, 0);
    console.log('   ✓\n');

    console.log('8. Pool: muchas conexiones y reconexión');
    const seen = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      (i % 2 ? test : pub).query('SELECT current_user AS who, array_agg(DISTINCT network::text) AS nets FROM trades')));
    for (const r of seen) {
      const { who, nets } = r.rows[0];
      deepStrictEqual(nets, [who === 'micopay_public' ? 'public' : 'testnet'], who);
    }
    await test.end();
    pools.splice(pools.indexOf(test), 1);
    const again = pool('micopay_testnet');
    const nets = (await again.query('SELECT DISTINCT network FROM trades')).rows.map((r) => r.network);
    deepStrictEqual(nets, ['testnet']);
    await rejects(again.query(`UPDATE trades SET network = 'public'`), { code: '42501' });
    console.log('   ✓\n');

    console.log('🎉 Corte 1C: aislamiento por red OK');
  } finally {
    await Promise.all(pools.map((p) => p.end().catch(() => {})));
    await withClient(admin!, async (c) => {
      await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      for (const role of created.reverse()) await c.query(`DROP ROLE IF EXISTS ${role}`);
    });
  }
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
