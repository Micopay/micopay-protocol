/**
 * Idempotent SQL migration runner.
 *
 * Applies `micopay/sql/init.sql` first, then every file in `micopay/sql/migrations/`
 * EXCEPT the `*.down.sql` rollbacks, in lexicographic order. Each file is applied at most
 * once — tracked in a `schema_migrations` table — so the runner is safe to re-run and works
 * even though the migration set is heterogeneous (some files are not `IF NOT EXISTS`).
 *
 * Usage: `npm run migrate` (needs DATABASE_URL). Intended as Render's preDeploy step so the
 * schema exists before the backend boots (otherwise seedData crashes on a missing `trades`).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

// src/db/migrate.ts and dist/db/migrate.js are both 3 levels under micopay/ → ../../../sql.
const SQL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../sql');
const MIGRATIONS_DIR = join(SQL_DIR, 'migrations');

interface SqlFile {
  name: string;
  path: string;
}

function orderedFiles(): SqlFile[] {
  const migrations = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
    .sort();

  return [
    { name: 'init.sql', path: join(SQL_DIR, 'init.sql') },
    ...migrations.map((f) => ({ name: `migrations/${f}`, path: join(MIGRATIONS_DIR, f) })),
  ];
}

/**
 * Llave del candado de sesión (`pg_advisory_lock`) que toma el runner. Dos
 * runners a la vez (dos tareas arrancando, o la tarea de migración y un
 * arranque viejo) se esperan en vez de aplicar el mismo archivo dos veces.
 */
export const MIGRATION_LOCK_KEY = 4_242_001;

/** Los archivos que esta imagen trae, en el orden en que se aplican. */
export function expectedMigrations(): string[] {
  return orderedFiles().map((f) => f.name);
}

/**
 * Archivos de esta imagen que la base todavía no tiene. Vacío = la base
 * está al día o más adelante: una base con migraciones que esta imagen no
 * conoce (de una versión más nueva) sí le sirve, para que un despliegue
 * solapado no tumbe a la versión anterior.
 */
export async function pendingMigrations(databaseUrl = process.env.DATABASE_URL): Promise<string[]> {
  if (!databaseUrl) throw new Error('DATABASE_URL is not set — cannot check the schema version.');
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 15_000, max: 1 });
  try {
    const exists = await pool.query(`SELECT to_regclass('schema_migrations') IS NOT NULL AS ok`);
    if (!exists.rows[0]?.ok) return expectedMigrations();
    const { rows } = await pool.query<{ filename: string }>('SELECT filename FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.filename));
    return expectedMigrations().filter((name) => !applied.has(name));
  } finally {
    await pool.end();
  }
}

/**
 * Apply all pending migrations. Idempotent. Holds a session advisory lock on
 * one dedicated connection for the whole run, and records each file in the
 * same transaction that applies it.
 *
 * Uses MIGRATION_DATABASE_URL when set (the migrator login, plan de testnet
 * 1A), else DATABASE_URL. Throws on failure (caller decides whether to exit).
 */
export async function runMigrations(): Promise<void> {
  const databaseUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set — cannot run migrations.');
  }

  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 15_000, max: 1 });
  const client = await pool.connect();

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         filename   TEXT PRIMARY KEY,
         applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
    );

    let applied = 0;
    for (const file of orderedFiles()) {
      // Se lee con el candado tomado: otro runner que terminó mientras
      // esperábamos ya dejó su registro.
      const seen = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file.name]);
      if (seen.rowCount && seen.rowCount > 0) {
        console.log(`⏭️  skip   ${file.name} (already applied)`);
        continue;
      }

      const sql = readFileSync(file.path, 'utf-8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file.name]);
        await client.query('COMMIT');
        console.log(`✅ apply  ${file.name}`);
        applied++;
      } catch (err) {
        await client.query('ROLLBACK');
        console.error(`❌ failed ${file.name}:`, err instanceof Error ? err.message : err);
        throw err;
      }
    }

    console.log(`🎉 Migrations complete (${applied} applied this run).`);
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => undefined);
    client.release();
    await pool.end();
  }
}

// CLI entrypoint: only run + exit when invoked directly (e.g. `npm run migrate`),
// not when imported by the server for boot-time migrations.
const invokedDirectly =
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (invokedDirectly) {
  runMigrations()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
