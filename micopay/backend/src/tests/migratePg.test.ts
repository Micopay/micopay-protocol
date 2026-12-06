/**
 * Plan de testnet 1A · runner de migraciones fuera del arranque, contra
 * PostgreSQL real.
 *
 * Comprueba que dos runners a la vez no aplican el mismo archivo dos veces
 * (candado de sesión), que `pendingMigrations` lista lo que falta y que una
 * base con migraciones más nuevas que la imagen sigue sirviendo.
 *
 * NECESITA POSTGRESQL REAL Y UNA BASE VACÍA (crea y borra su propia base):
 *
 *   docker run -d --name mp-pg -e POSTGRES_PASSWORD=x -p 55432:5432 postgres:16-alpine
 *   ADMIN_DATABASE_URL=postgres://postgres:x@localhost:55432/postgres npm run test:migrate-pg
 */

import { strictEqual, ok, deepStrictEqual } from 'assert';
import pg from 'pg';
import { expectedMigrations, pendingMigrations, runMigrations } from '../db/migrate.js';

const admin = process.env.ADMIN_DATABASE_URL;
if (!admin) {
  console.error('ADMIN_DATABASE_URL es obligatorio (PostgreSQL real).');
  process.exit(1);
}

const DB = `migrate_test_${Math.random().toString(36).slice(2, 8)}`;
const url = new URL(admin);
url.pathname = `/${DB}`;
const testUrl = url.toString();

async function adminQuery(sql: string): Promise<void> {
  const c = new pg.Client({ connectionString: admin });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

async function main(): Promise<void> {
  await adminQuery(`CREATE DATABASE ${DB}`);
  process.env.DATABASE_URL = testUrl;
  delete process.env.MIGRATION_DATABASE_URL;
  try {
    const all = expectedMigrations();
    deepStrictEqual(await pendingMigrations(testUrl), all, 'base vacía: falta todo');

    // Dos runners a la vez: el segundo espera el candado y luego salta todo.
    await Promise.all([runMigrations(), runMigrations()]);
    deepStrictEqual(await pendingMigrations(testUrl), [], 'al día después de migrar');

    const c = new pg.Client({ connectionString: testUrl });
    await c.connect();
    try {
      const { rows } = await c.query<{ n: number }>('SELECT count(*)::int AS n FROM schema_migrations');
      strictEqual(rows[0].n, all.length, 'cada archivo registrado una sola vez');

      // Una migración que esta imagen no conoce (de una versión más nueva)
      // no impide servir.
      await c.query(`INSERT INTO schema_migrations (filename) VALUES ('migrations/9999_mas_nueva.sql')`);
      deepStrictEqual(await pendingMigrations(testUrl), [], 'base más nueva sigue sirviendo');

      // Si falta una de la imagen, se reporta.
      const last = all[all.length - 1];
      await c.query('DELETE FROM schema_migrations WHERE filename = $1', [last]);
      deepStrictEqual(await pendingMigrations(testUrl), [last], 'falta la última');

      const lock = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      );
      strictEqual(lock.rows[0].n, 0, 'el candado se suelta al terminar');
    } finally {
      await c.end();
    }
    ok(true);
    console.log(`✅ migratePg: ${all.length} archivos, candado y versión de esquema OK`);
  } finally {
    await adminQuery(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  }
}

main().catch((err) => {
  console.error('❌ migratePg', err);
  process.exit(1);
});
