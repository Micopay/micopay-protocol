/**
 * Red por fila, expansión compatible (20261206120000_network_expand), contra
 * PostgreSQL real.
 *
 * - Las filas que existían antes de la migración quedan con `network` NULL.
 * - Lo que inserta el login `micopay_public` queda 'public'; otro login, NULL.
 * - `record_network_attribution` es de solo inserción, con una sola
 *   atribución vigente por registro, y el login del backend no la escribe.
 *
 * NECESITA POSTGRESQL REAL (crea y borra su propia base y su rol):
 *
 *   docker run -d --name mp-pg -e POSTGRES_PASSWORD=x -p 55432:5432 postgres:16-alpine
 *   ADMIN_DATABASE_URL=postgres://postgres:x@localhost:55432/postgres npm run test:network-expand-pg
 */

import { strictEqual, ok, rejects } from 'assert';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { pendingMigrations, runMigrations } from '../db/migrate.js';

const admin = process.env.ADMIN_DATABASE_URL;
if (!admin) {
  console.error('ADMIN_DATABASE_URL es obligatorio (PostgreSQL real).');
  process.exit(1);
}

const RUN = Math.random().toString(36).slice(2, 8);
const DB = `network_test_${RUN}`;
const ROLE_PW = `pw_${RUN}`;
const NETWORK_MIGRATION = 'migrations/20261206120000_network_expand.up.sql';
// Posteriores que dependen del dominio de red; se deshacen primero.
const LATER_MIGRATIONS = [
  'migrations/20261207120000_network_history_staging.up.sql',
  'migrations/20261208120000_escrow_events.up.sql',
];

function urlFor(user?: string, password?: string): string {
  const u = new URL(admin!);
  u.pathname = `/${DB}`;
  if (user) {
    u.username = user;
    u.password = password ?? '';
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

async function main(): Promise<void> {
  await withClient(admin!, (c) => c.query(`CREATE DATABASE ${DB}`));
  const createdRole = await withClient(admin!, async (c) => {
    const { rowCount } = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = 'micopay_public'`);
    if (rowCount) return false;
    await c.query(`CREATE ROLE micopay_public LOGIN PASSWORD '${ROLE_PW}'`);
    return true;
  });
  process.env.DATABASE_URL = urlFor();
  delete process.env.MIGRATION_DATABASE_URL;

  try {
    // Todo menos la migración de red, para tener histórico de "antes".
    const pending = await pendingMigrations(urlFor());
    ok(pending.includes(NETWORK_MIGRATION), 'la imagen trae la migración de red');
    await runMigrations();
    await withClient(urlFor(), async (c) => {
      // Se deshace la de red (antes, las que dependen de ella) y se vuelve a
      // aplicar con filas viejas presentes.
      const sqlDir = join(process.cwd(), '..', 'sql', 'migrations');
      for (const later of [...LATER_MIGRATIONS].reverse()) {
        const file = later.replace('migrations/', '').replace('.up.sql', '.down.sql');
        await c.query(readFileSync(join(sqlDir, file), 'utf-8'));
        await c.query('DELETE FROM schema_migrations WHERE filename = $1', [later]);
      }
      const down = readdirSync(sqlDir).find((f) => f === '20261206120000_network_expand.down.sql');
      ok(down, 'existe el rollback');
      await c.query(readFileSync(join(sqlDir, down!), 'utf-8'));
      await c.query('DELETE FROM schema_migrations WHERE filename = $1', [NETWORK_MIGRATION]);
      await c.query(
        `INSERT INTO platform_risk_events (action, entity_type, entity_id) VALUES ('antes', 'user', 'x')`,
      );
    });
    await runMigrations();

    await withClient(urlFor(), async (c) => {
      const old = await c.query(`SELECT network FROM platform_risk_events WHERE action = 'antes'`);
      strictEqual(old.rows[0].network, null, 'el histórico queda sin red');

      await c.query(
        `INSERT INTO platform_risk_events (action, entity_type, entity_id) VALUES ('como_postgres', 'user', 'x')`,
      );
      const other = await c.query(`SELECT network FROM platform_risk_events WHERE action = 'como_postgres'`);
      strictEqual(other.rows[0].network, null, 'un login desconocido no etiqueta');

      await rejects(
        c.query(`UPDATE platform_risk_events SET network = 'mainnet'`),
        /micopay_network|check/i,
        'el dominio solo acepta public, testnet y unverified',
      );

      const cols = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_schema = 'public' AND column_name = 'network' AND domain_name = 'micopay_network'
            -- Tablas de migraciones posteriores, que nacen con la red explícita.
            AND table_name NOT IN ('compliance_filings_net', 'escrow_events', 'escrow_coverage')`,
      );
      strictEqual(cols.rows[0].n, 20, '19 tablas de dinero + agent_networks');

      await c.query(`GRANT USAGE ON SCHEMA public TO micopay_public`);
      await c.query(`GRANT SELECT, INSERT ON platform_risk_events, record_network_attribution TO micopay_public`);
      // La migración se corrió antes del GRANT; la revocación se repite aquí
      // como la haría la migración con el rol ya existente.
      await c.query(`REVOKE INSERT, UPDATE, DELETE ON record_network_attribution FROM micopay_public`);

      const a = await c.query<{ id: string }>(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by)
         VALUES ('compliance_alerts', '1', 'testnet', '{}'::jsonb, 'prueba') RETURNING id`,
      );
      await rejects(
        c.query(
          `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by)
           VALUES ('compliance_alerts', '1', 'public', '{}'::jsonb, 'prueba')`,
        ),
        /uq_record_network_attribution_root/,
        'una sola atribución original por registro',
      );
      await c.query(
        `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by, supersedes)
         VALUES ('compliance_alerts', '1', 'public', '{}'::jsonb, 'prueba', $1)`,
        [a.rows[0].id],
      );
      await rejects(
        c.query(
          `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by, supersedes)
           VALUES ('compliance_alerts', '1', 'global', '{}'::jsonb, 'prueba', $1)`,
          [a.rows[0].id],
        ),
        /uq_record_network_attribution_supersedes/,
        'cada atribución se reemplaza a lo más una vez',
      );
      await rejects(
        c.query(`UPDATE record_network_attribution SET scope = 'global'`),
        /append-only|not allowed|prevent/i,
        'las atribuciones son de solo inserción',
      );
    });

    await withClient(urlFor('micopay_public', ROLE_PW), async (c) => {
      await c.query(
        `INSERT INTO platform_risk_events (action, entity_type, entity_id) VALUES ('como_public', 'user', 'x')`,
      );
      const r = await c.query(`SELECT network FROM platform_risk_events WHERE action = 'como_public'`);
      strictEqual(r.rows[0].network, 'public', 'el login de mainnet etiqueta public');
      await rejects(
        c.query(
          `INSERT INTO record_network_attribution (record_table, record_id, scope, evidence, classified_by)
           VALUES ('x', '2', 'public', '{}'::jsonb, 'backend')`,
        ),
        /permission denied/,
        'el backend no escribe atribuciones',
      );
    });

    console.log('✅ networkExpandPg: histórico sin red, default por login y atribuciones OK');
  } finally {
    await withClient(admin!, async (c) => {
      await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      if (createdRole) await c.query('DROP ROLE IF EXISTS micopay_public');
    });
  }
}

main().catch((err) => {
  console.error('❌ networkExpandPg', err);
  process.exit(1);
});
