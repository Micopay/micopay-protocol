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
 * - El upsert propio cancela la operación y libera sus dos reservas; el
 *   trigger de reservas KYC solo toca la red de la operación.
 * - Llaves con red: el mismo contrato, tx o mes en las dos redes no choca.
 * - Eventos de la persona: se ven por su red o su atribución vigente; sin
 *   atribución, ocultos.
 * - El dueño, sin política, ve cero filas (FORCE).
 * - El aislamiento se mantiene entre conexiones del pool y al reconectar.
 * - Puente: el escritor del cursor adopta un cursor viejo sin red.
 * - La consola (`micopay_console`) lee las tres redes con las consultas de
 *   sus rutas y no escribe; ningún runtime borra personas.
 * - Los logins de la consola de testnet (T7, migración 20261222130000) solo
 *   ven y escriben testnet, y sin CONNECT a la base no reciben nada.
 * - El reverso (sql/cutover/1c_reverso.sql) devuelve la base de antes y el
 *   corte se puede volver a correr.
 *
 * NECESITA UN POSTGRESQL DESECHABLE: los roles son del clúster, no de la
 * base. Se niega a correr si alguno de sus roles ya existe:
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
const ROLES = ['micopay_migrator', 'micopay_public', 'micopay_testnet', 'micopay_quarantine_ro', 'micopay_console',
  'micopay_console_writer', 'micopay_console_testnet', 'micopay_console_writer_testnet'];
const TESTNET_LOGINS = sqlFile('20261222130000_console_testnet_logins');

function sqlFile(name: string, dir: 'up' | 'down' = 'up'): string {
  return readFileSync(join(process.cwd(), '..', 'sql', 'migrations', `${name}.${dir}.sql`), 'utf-8');
}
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

// Lo que escribe setEventCursor (db/event-cursor.model.ts), con el puente.
async function setCursor(p: pg.Pool, network: string, contract: string, ledger: number): Promise<void> {
  await p.query('UPDATE event_cursor SET network = $2 WHERE contract_id = $1 AND network IS NULL', [contract, network]);
  await p.query(
    `INSERT INTO event_cursor (network, contract_id, last_ledger, updated_at) VALUES ($3, $1, $2, NOW())
     ON CONFLICT (network, contract_id) DO UPDATE SET last_ledger = EXCLUDED.last_ledger, updated_at = NOW()`,
    [contract, ledger, network]);
}

async function main(): Promise<void> {
  const created: string[] = [];
  await withClient(admin!, async (c) => {
    const existing = await c.query('SELECT rolname FROM pg_roles WHERE rolname = ANY($1)', [ROLES]);
    if (existing.rowCount) {
      throw new Error(`Ya existen ${existing.rows.map((r) => r.rolname).join(', ')}: usa un PostgreSQL desechable.`);
    }
    await c.query(`CREATE DATABASE ${DB}`);
    for (const role of ROLES) {
      await c.query(`CREATE ROLE ${role} LOGIN PASSWORD '${PW}'`);
      created.push(role);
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
    const alert = { global: randomUUID(), none: randomUUID() };
    const OLD_CONTRACT = 'C'.padEnd(56, 'B');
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
      await c.query(`GRANT SELECT ON trades, trade_messages TO micopay_quarantine_ro`);
      // En prod la migración de la consola corre después de los permisos de 1A.
      await c.query(readFileSync(join(process.cwd(), '..', 'sql', 'migrations', '20261210120000_console_login.up.sql'), 'utf-8'));
      await c.query(readFileSync(join(process.cwd(), '..', 'sql', 'migrations', '20261211120000_console_personas.up.sql'), 'utf-8'));
      await c.query(readFileSync(join(process.cwd(), '..', 'sql', 'migrations', '20261211140000_console_writer.up.sql'), 'utf-8'));
      await c.query(TESTNET_LOGINS);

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
      for (const id of [alert.global, alert.none]) {
        await c.query(`INSERT INTO compliance_alerts (id, user_id, reason) VALUES ($1, $2, 'prueba')`, [id, seller]);
      }
      await c.query(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by)
         VALUES ('compliance_alerts', $1, 'global', '{}', 'prueba')`, [alert.global]);
      // Un cursor de antes de la red por fila.
      await c.query(`INSERT INTO event_cursor (contract_id, last_ledger) VALUES ($1, 7)`, [OLD_CONTRACT]);
      // La vigente es la última: 'public' corregida a 'testnet'.
      await c.query(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by, supersedes)
         SELECT 'platform_risk_events', $1, 'testnet', '{}', 'prueba', id
           FROM record_network_attribution WHERE record_id = $1`,
        [ev.attTest],
      );
    });

    const pool = (role: string) => {
      const p = new pg.Pool({ connectionString: urlFor(role), max: 3 });
      pools.push(p);
      return p;
    };
    const pub = pool('micopay_public');

    console.log('0. Puente: el escritor adopta un cursor viejo sin red');
    await setCursor(pub, 'public', OLD_CONTRACT, 8);
    const adopted = await withClient(urlFor(), (c) => c.query('SELECT network, last_ledger FROM event_cursor'));
    deepStrictEqual(adopted.rows.map((r) => [r.network, Number(r.last_ledger)]), [['public', 8]]);
    console.log('   ✓\n');

    // El corte, como lo correría el migrador en la ventana.
    const cut = readFileSync(join(process.cwd(), '..', 'sql', 'cutover', '1c_corte.sql'), 'utf-8');
    await withClient(urlFor('micopay_migrator'), (c) => c.query(cut));
    const test = pool('micopay_testnet');
    const quarantine = pool('micopay_quarantine_ro');

    console.log('1. Cada login ve solo su red');
    deepStrictEqual(ids((await pub.query('SELECT id FROM trades')).rows), [T.pub, T.pub2].sort());
    deepStrictEqual(ids((await test.query('SELECT id FROM trades')).rows), [T.test]);
    deepStrictEqual(ids((await quarantine.query('SELECT id FROM trades')).rows), [T.unv], 'la cuarentena solo ve unverified');
    strictEqual((await quarantine.query('SELECT 1 FROM trade_messages')).rowCount, 1, 'y sus hijas');
    strictEqual(await code(quarantine.query(`UPDATE trades SET status = 'completed'`)), '42501', 'sin escribir');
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

    console.log('4. Upsert propio y trigger de reservas por red');
    const upsert = await test.query(
      `INSERT INTO trades (id, seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash)
       VALUES ($1, $2, $3, 'deposit', $2, 1, 1, 'h')
       ON CONFLICT (id) DO UPDATE SET status = 'cancelled' RETURNING status, network`, [T.test, seller, buyer]);
    deepStrictEqual(upsert.rows[0], { status: 'cancelled', network: 'testnet' }, 'el upsert propio cancela');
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
      await setCursor(p, network, contract, ledger);
    }
    const ledgerOf = async (p: pg.Pool) =>
      Number((await p.query('SELECT last_ledger FROM event_cursor WHERE contract_id = $1', [contract])).rows[0].last_ledger);
    strictEqual(await ledgerOf(pub), 11);
    strictEqual(await ledgerOf(test), 20);
    strictEqual((await test.query('SELECT 1 FROM event_cursor WHERE contract_id = $1', [OLD_CONTRACT])).rowCount, 0,
      'el cursor adoptado es de public');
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
    deepStrictEqual(ids((await pub.query('SELECT id FROM compliance_alerts')).rows), [alert.global], 'alertas igual');
    deepStrictEqual(ids((await test.query('SELECT id FROM compliance_alerts')).rows), [alert.global]);
    const visible = async (p: pg.Pool, table: string, id: string) =>
      (await p.query('SELECT micopay_record_visible($1, $2) AS v', [table, id])).rows[0].v;
    strictEqual(await visible(pub, 'platform_risk_events', ev.attTest), false, 'responde por quien pregunta');
    strictEqual(await visible(test, 'platform_risk_events', ev.attTest), true);
    strictEqual(await visible(pub, 'platform_risk_events', ev.none), false, 'ajena e inexistente se ven igual');
    strictEqual(await visible(test, 'trades', T.test), false, 'solo para las dos tablas de eventos');
    strictEqual(await code(pub.query(
      `INSERT INTO platform_risk_events (action, entity_type, entity_id, network) VALUES ('x', 'user', 'y', NULL)`)),
      '42501', 'el runtime no crea eventos sin red');
    strictEqual(await code(pub.query('SELECT 1 FROM record_network_attribution')), '42501', 'ni lee las atribuciones');
    strictEqual(await code(pub.query('SELECT 1 FROM compliance_filings')), '42501', 'la tabla vieja de informes ya no es suya');
    // Lo que escribe generateMonthlyFiling (compliance.service.ts).
    const filing = (p: pg.Pool, network: string) => p.query(
      `INSERT INTO compliance_filings_net (network, period_start, period_end, filing_type, report_data, is_zero_report)
       VALUES ($1, '2026-11-01', '2026-12-01', 'monthly_sat', '{}', true)`, [network]);
    await filing(pub, 'public');
    await filing(test, 'testnet');
    strictEqual(await code(filing(test, 'public')), '42501', 'un informe no se escribe en la otra red');
    deepStrictEqual((await pub.query('SELECT network FROM compliance_filings_net')).rows, [{ network: 'public' }]);
    deepStrictEqual((await test.query('SELECT network FROM compliance_filings_net')).rows, [{ network: 'testnet' }]);
    console.log('   ✓\n');

    console.log('7. El dueño sin política ve cero filas (FORCE)');
    strictEqual((await withClient(urlFor('micopay_migrator'), (c) => c.query('SELECT 1 FROM trades'))).rowCount, 0);
    console.log('   ✓\n');

    console.log('8. Pool: muchas conexiones y reconexión');
    // Cada consulta sabe de antemano qué login y qué red le tocan.
    const expect = (p: pg.Pool, who: string, net: string) =>
      p.query('SELECT current_user AS who, array_agg(DISTINCT network::text) AS nets FROM trades')
        .then((r) => deepStrictEqual(r.rows[0], { who, nets: [net] }));
    await Promise.all(Array.from({ length: 12 }, (_, i) =>
      i % 2 ? expect(test, 'micopay_testnet', 'testnet') : expect(pub, 'micopay_public', 'public')));
    // Una conexión prestada con el parámetro cambiado vuelve al pool sin efecto.
    const borrowed = await test.connect();
    await borrowed.query(`SET micopay.network = 'public'`);
    borrowed.release();
    await Promise.all(Array.from({ length: 6 }, () => expect(test, 'micopay_testnet', 'testnet')));
    await test.end();
    pools.splice(pools.indexOf(test), 1);
    const again = pool('micopay_testnet');
    await expect(again, 'micopay_testnet', 'testnet');
    await expect(pub, 'micopay_public', 'public');
    await rejects(again.query(`UPDATE trades SET network = 'public'`), { code: '42501' });
    console.log('   ✓\n');

    console.log('9. Consola: lee las tres redes y no escribe; la app no borra personas');
    const consola = pool('micopay_console');
    const reader = {
      getOne: async (text: string, params?: any[]) => (await consola.query(text, params)).rows[0] ?? null,
      getMany: async (text: string, params?: any[]) => (await consola.query(text, params)).rows,
    };
    const { listTrades, getTradeDetail } = await import('../services/adminTrades.service.js');
    const { AGENT_MAP_SQL, agentMapParams } = await import('../services/agentMap.service.js');
    // Las consultas de las rutas (adminConsoleData.ts), tal cual.
    for (const [network, id] of [['public', T.pub], ['testnet', T.test], ['unverified', T.unv]] as const) {
      const page = await listTrades(reader, { network, filter: 'all', cursor: null });
      ok(page.items.some((t: any) => t.id === id), `la consola lista ${network}`);
      // Con contrato, el detalle también lee escrow_events (T15).
      const deps = network === 'unverified' ? {} : { legacyContract: () => `C${'X'.repeat(55)}` };
      strictEqual((await getTradeDetail(reader, id, network, deps))?.id, id, `y abre el detalle de ${network}`);
    }
    await consola.query(AGENT_MAP_SQL, agentMapParams());
    // Personas (adminConsoleUsers.ts): la ficha, la búsqueda y el teléfono, sin leer la huella.
    const { getUserDetail, search: searchPeople } = await import('../services/adminUsers.service.js');
    strictEqual((await getUserDetail(reader, buyer))?.id, buyer, 'la consola abre la ficha');
    ok((await searchPeople(reader, `cliente_${RUN}`)).users.some((u: any) => u.id === buyer), 'y busca personas');
    await searchPeople(reader, '5512345678');
    await consola.query(`SELECT id, issuer, subject, name, email, status, created_at, updated_at, disabled_at
                           FROM staff_members WHERE issuer = 'x' AND subject = 'y'`);
    strictEqual(await code(consola.query(`UPDATE trades SET status = 'completed' WHERE id = $1`, [T.test])), '42501', 'sin escribir');
    strictEqual(await code(consola.query(`INSERT INTO audit_log (trade_id, network, from_state, to_state, actor)
                                          VALUES ($1, 'testnet', 'a', 'b', 'consola')`, [T.test])), '42501');
    strictEqual(await code(consola.query('SELECT phone_hash FROM users')), '42501', 'sin columnas sensibles');
    strictEqual(await code(consola.query('SELECT 1 FROM trade_messages')), '42501', 'sin mensajes');
    strictEqual(await code(consola.query('SELECT payload FROM escrow_events')), '42501', 'sin el payload de los eventos');
    // Escrituras de la consola (A6, A7, A10): solo notas, actividad y casos.
    const writer = pool('micopay_console_writer');
    const staffId = (await withClient(urlFor('micopay_migrator'), (c) => c.query(
      `INSERT INTO staff_members (issuer, subject, name, email) VALUES ('https://x.cloudflareaccess.com', $1, 'Soporte', $2)
       RETURNING id`, [`rls-${RUN}`, `rls-${RUN}@micopay.com.mx`]))).rows[0].id;
    await writer.query(`INSERT INTO user_admin_notes (user_id, author_staff_id, body) VALUES ($1, $2, 'nota')`, [buyer, staffId]);
    await writer.query(`INSERT INTO staff_activity (staff_id, action, network) VALUES ($1, 'case.taken', 'testnet')`, [staffId]);
    await writer.query(
      `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at)
       VALUES ('discrepancy', $1::text, $1::uuid, 'testnet', 'in_progress', $2, NOW())`, [T.test, staffId]);
    strictEqual(await code(writer.query(
      `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at)
       VALUES ('claim', $1::text, $1::uuid, 'public', 'in_progress', $2, NOW())`, [T.test, staffId])), '23503',
      'un caso no puede decir otra red que su operación');
    strictEqual(await code(writer.query(`UPDATE trades SET status = 'completed' WHERE id = $1`, [T.test])), '42501', 'el escritor no toca operaciones');
    strictEqual(await code(writer.query('SELECT 1 FROM users')), '42501', 'ni lee personas');
    strictEqual(await code(writer.query('UPDATE support_cases SET kind = $1', ['claim'])), '42501', 'ni cambia de qué es el caso');
    strictEqual(await code(writer.query('DELETE FROM user_admin_notes')), '42501');
    // Alta por correo: el escritor vincula a un pendiente solo con console_link_staff.
    const pendingId = (await withClient(urlFor('micopay_migrator'), (c) => c.query(
      `INSERT INTO staff_members (issuer, name, email) VALUES ('https://x.cloudflareaccess.com', 'Pendiente', $1)
       RETURNING id`, [`pend-${RUN}@micopay.com.mx`]))).rows[0].id;
    strictEqual(await code(writer.query(`UPDATE staff_members SET subject = 'x' WHERE id = $1`, [pendingId])), '42501',
      'el escritor no cambia operadores directo');
    strictEqual(await code(consola.query(`SELECT * FROM console_link_staff('https://x.cloudflareaccess.com', 'y', $1)`,
      [`pend-${RUN}@micopay.com.mx`])), '42501', 'la consola de lectura no vincula');
    const link = (sub: string, email: string) =>
      writer.query(`SELECT id, subject FROM console_link_staff('https://x.cloudflareaccess.com', $1, $2)`, [sub, email]);
    deepStrictEqual((await link(`pend-sub-${RUN}`, `PEND-${RUN}@micopay.com.mx`)).rows, [{ id: pendingId, subject: `pend-sub-${RUN}` }],
      'el escritor vincula al pendiente con su correo');
    strictEqual((await link(`otro-sub-${RUN}`, `pend-${RUN}@micopay.com.mx`)).rowCount, 0, 'y no lo reasigna después');
    strictEqual((await link(`x-${RUN}`, `rls-${RUN}@micopay.com.mx`)).rowCount, 0, 'ni toca a un operador ya vinculado');
    strictEqual((await consola.query('SELECT 1 FROM user_admin_notes WHERE user_id = $1', [buyer])).rowCount, 1, 'la consola lee las notas');
    strictEqual((await consola.query('SELECT 1 FROM support_cases WHERE trade_id = $1', [T.test])).rowCount, 1, 'y los casos');
    // La lista de casos (adminConsoleCases.ts) tal cual: une disputas, reclamos y personas.
    const { listCases } = await import('../services/supportCases.service.js');
    ok((await listCases(reader, { network: 'testnet', status: 'in_progress' })).items.some((c: any) => c.tradeId === T.test),
      'la consola lista los casos');
    strictEqual(await code(consola.query(`INSERT INTO user_admin_notes (user_id, author_staff_id, body) VALUES ($1, $2, 'x')`, [buyer, staffId])),
      '42501', 'la consola de lectura no escribe notas');
    for (const app of [pub, again]) {
      for (const t of ['user_admin_notes', 'staff_activity', 'support_cases']) {
        const r = await app.query(`SELECT 1 FROM ${t}`).catch((e: any) => e);
        ok(r.code === '42501' || r.rowCount === 0, `la app no ve ${t}`);
      }
    }
    strictEqual(await code(pub.query('DELETE FROM users WHERE id = $1', [buyer])), '42501', 'la app no borra personas');
    strictEqual(await code(again.query('DELETE FROM users WHERE id = $1', [buyer])), '42501');
    console.log('   ✓\n');

    console.log('9b. Consola de testnet (T7): sus logins solo ven y escriben testnet');
    const ctest = pool('micopay_console_testnet');
    const wtest = pool('micopay_console_writer_testnet');
    const treader = {
      getOne: async (text: string, params?: any[]) => (await ctest.query(text, params)).rows[0] ?? null,
      getMany: async (text: string, params?: any[]) => (await ctest.query(text, params)).rows,
    };
    const CT = `C${'X'.repeat(55)}`;
    // Filas de las dos redes, sembradas con el usuario maestro (se salta RLS).
    await withClient(urlFor(), async (c) => {
      for (const [network, trade] of [['public', T.pub], ['testnet', T.test]]) {
        await c.query(
          `INSERT INTO escrow_events (network, contract_id, event_id, type, contract_trade_id, trade_id, ledger, tx_hash)
           VALUES ($1, $2, $3, 'locked', $4, $5, 10, $6)`,
          [network, CT, `t7-${network}-${RUN}`, 'c'.repeat(64), trade, (network === 'public' ? 'a' : 'b').repeat(64)]);
      }
      await c.query(`INSERT INTO staff_activity (staff_id, action, network) VALUES ($1, 'trade.viewed', 'public')`, [staffId]);
      await c.query(
        `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at)
         VALUES ('discrepancy', $1::text, $1::uuid, 'public', 'in_progress', $2, NOW())`, [T.pub, staffId]);
    });
    deepStrictEqual((await ctest.query('SELECT DISTINCT network::text AS n FROM trades')).rows, [{ n: 'testnet' }], 'solo operaciones de testnet');
    deepStrictEqual(ids((await ctest.query('SELECT id FROM trades WHERE id = ANY($1)', [[T.pub, T.test, T.unv]])).rows), [T.test]);
    deepStrictEqual((await ctest.query('SELECT DISTINCT network::text AS n FROM escrow_events')).rows, [{ n: 'testnet' }]);
    strictEqual((await ctest.query(`SELECT 1 FROM audit_log WHERE network <> 'testnet'`)).rowCount, 0);
    strictEqual((await ctest.query(`SELECT 1 FROM support_cases WHERE network <> 'testnet'`)).rowCount, 0);
    strictEqual((await ctest.query(`SELECT 1 FROM staff_activity WHERE network = 'public'`)).rowCount, 0, 'ni actividad de mainnet');
    ok((await ctest.query('SELECT 1 FROM user_admin_notes WHERE user_id = $1', [buyer])).rowCount === 1, 'las notas de la persona sí');
    // Las consultas de las rutas, tal cual, con la red de este proceso.
    const tpage = await listTrades(treader, { network: 'testnet', filter: 'all', cursor: null });
    ok(tpage.items.some((t: any) => t.id === T.test) && tpage.items.every((t: any) => t.network === 'testnet'));
    const tdetail = await getTradeDetail(treader, T.test, 'testnet', { legacyContract: () => CT });
    strictEqual(tdetail?.id, T.test);
    strictEqual(await getTradeDetail(treader, T.pub, 'public', { legacyContract: () => CT }), null, 'una de mainnet no existe');
    await ctest.query(AGENT_MAP_SQL, agentMapParams());
    strictEqual((await getUserDetail(treader, buyer))?.id, buyer);
    ok((await searchPeople(treader, `cliente_${RUN}`)).users.some((u: any) => u.id === buyer));
    await searchPeople(treader, '5512345678');
    ok((await listCases(treader, { network: 'testnet', status: 'in_progress' })).items.some((c: any) => c.tradeId === T.test));
    strictEqual((await listCases(treader, { network: 'public', status: 'in_progress' })).items.length, 0);
    await ctest.query(`SELECT id, issuer, subject, name, email, status FROM staff_members WHERE issuer = 'x'`);
    strictEqual(await code(ctest.query('SELECT payload FROM escrow_events')), '42501', 'sin el payload');
    strictEqual(await code(ctest.query('SELECT phone_hash FROM users')), '42501', 'sin columnas sensibles');
    strictEqual(await code(ctest.query('SELECT 1 FROM trade_messages')), '42501', 'sin mensajes');
    strictEqual(await code(ctest.query(`UPDATE trades SET status = 'completed' WHERE id = $1`, [T.test])), '42501', 'sin escribir');
    strictEqual(await code(ctest.query(`INSERT INTO user_admin_notes (user_id, author_staff_id, body) VALUES ($1, $2, 'x')`, [buyer, staffId])), '42501');
    strictEqual(await code(ctest.query(`SELECT * FROM console_link_staff('https://x.cloudflareaccess.com', 'y', 'z@x')`)), '42501');

    await wtest.query(`INSERT INTO user_admin_notes (user_id, author_staff_id, body) VALUES ($1, $2, 'nota testnet')`, [buyer, staffId]);
    await wtest.query(`INSERT INTO staff_activity (staff_id, action, network) VALUES ($1, 'case.taken', 'testnet')`, [staffId]);
    await wtest.query(`INSERT INTO staff_activity (staff_id, action, user_id) VALUES ($1, 'user.viewed', $2)`, [staffId, buyer]);
    strictEqual(await code(wtest.query(`INSERT INTO staff_activity (staff_id, action, network) VALUES ($1, 'case.taken', 'public')`, [staffId])),
      '42501', 'el escritor de testnet no deja actividad de mainnet');
    strictEqual(await code(wtest.query(
      `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at)
       VALUES ('claim', $1::text, $1::uuid, 'public', 'in_progress', $2, NOW())`, [T.pub, staffId])), '42501',
      'ni abre casos de mainnet');
    // El caso de testnet que abrió el escritor de mainnet arriba se toca; el de mainnet no se ve.
    strictEqual((await wtest.query(`UPDATE support_cases SET status = 'closed' WHERE trade_id = $1 RETURNING 1`, [T.pub])).rowCount, 0,
      'un caso de mainnet no se toca');
    strictEqual((await wtest.query(`UPDATE support_cases SET updated_at = NOW() WHERE trade_id = $1 RETURNING 1`, [T.test])).rowCount, 1);
    strictEqual(await code(wtest.query(`UPDATE support_cases SET network = 'public' WHERE trade_id = $1`, [T.test])), '42501',
      'ni se cambia de red');
    strictEqual(await code(wtest.query('SELECT 1 FROM trades')), '42501', 'el escritor no lee operaciones');
    strictEqual(await code(wtest.query('SELECT 1 FROM users')), '42501', 'ni personas');
    strictEqual(await code(wtest.query('DELETE FROM user_admin_notes')), '42501');
    strictEqual(await code(wtest.query(`UPDATE staff_members SET subject = 'x' WHERE id = $1`, [staffId])), '42501');
    strictEqual((await wtest.query(`SELECT id FROM console_link_staff('https://x.cloudflareaccess.com', $1, $2)`,
      [`t7-${RUN}`, `nadie-${RUN}@micopay.com.mx`])).rowCount, 0, 'vincula con la misma función que mainnet');
    // La consola de mainnet no ve lo que no es suyo de más: sigue viendo las tres redes, como antes.
    deepStrictEqual(ids((await consola.query('SELECT id FROM trades WHERE id = ANY($1)', [[T.pub, T.test]])).rows), [T.pub, T.test].sort());

    // Sin CONNECT a la base, la migración no les da nada; con CONNECT, otra vez todo.
    const privs = async () => (await withClient(urlFor(), (c) => c.query(
      `SELECT has_table_privilege('micopay_console_testnet', 'trades', 'SELECT') AS r,
              has_table_privilege('micopay_console_writer_testnet', 'support_cases', 'INSERT') AS w`))).rows[0];
    await withClient(urlFor(), async (c) => {
      await c.query(sqlFile('20261222130000_console_testnet_logins', 'down'));
      await c.query(`REVOKE CONNECT ON DATABASE ${DB} FROM PUBLIC`);
      await c.query(TESTNET_LOGINS);
    });
    deepStrictEqual(await privs(), { r: false, w: false }, 'sin CONNECT: nada');
    await withClient(urlFor(), async (c) => {
      await c.query(`GRANT CONNECT ON DATABASE ${DB} TO micopay_console_testnet, micopay_console_writer_testnet`);
      await c.query(TESTNET_LOGINS);
    });
    deepStrictEqual(await privs(), { r: true, w: true }, 'con CONNECT: lo de antes');
    await withClient(urlFor(), (c) => c.query(`GRANT CONNECT ON DATABASE ${DB} TO PUBLIC`));
    console.log('   ✓\n');

    console.log('10. Reverso del corte y otra vez el corte');
    const reverso = readFileSync(join(process.cwd(), '..', 'sql', 'cutover', '1c_reverso.sql'), 'utf-8');
    const nets = async (p: pg.Pool) =>
      (await p.query('SELECT array_agg(DISTINCT network::text ORDER BY network::text) AS n FROM trades')).rows[0].n;
    await withClient(urlFor('micopay_migrator'), (c) => c.query(reverso));
    deepStrictEqual(await nets(pub), ['public', 'testnet', 'unverified'], 'sin RLS la app ve todo, como antes');
    await pub.query('SELECT 1 FROM compliance_filings');
    await withClient(urlFor('micopay_migrator'), (c) => c.query(cut));
    deepStrictEqual(await nets(pub), ['public'], 'el corte se puede volver a correr');
    deepStrictEqual(await nets(again), ['testnet']);
    deepStrictEqual(await nets(consola), ['public', 'testnet', 'unverified']);
    strictEqual(await code(pub.query('SELECT 1 FROM compliance_filings')), '42501');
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
