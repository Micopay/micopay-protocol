/**
 * Conexión de la consola de administración (plan de testnet, criterio 2 de 1C).
 *
 * Con `CONSOLE_DATABASE_URL` la consola usa su propio login, `micopay_console`:
 * solo lectura y, después del corte, las dos redes. Los logins de la app solo
 * ven la suya. Sin la variable (desarrollo, pruebas) usa la conexión de siempre.
 *
 * Las escrituras de la consola (notas, actividad y casos) van por
 * `consoleWrite`, con `CONSOLE_WRITER_DATABASE_URL` → `micopay_console_writer`,
 * que solo puede escribir en esas tres tablas (migración 20261211140000).
 */
import pg from 'pg';
import db, { withTransaction, type TxClient } from './schema.js';
import { config } from '../config.js';

const { Pool } = pg;

export interface ConsoleReader {
  getOne<T = any>(text: string, params?: any[]): Promise<T | null>;
  getMany<T = any>(text: string, params?: any[]): Promise<T[]>;
}

function consolePool(url: string) {
  const p = new Pool({
    connectionString: url,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    max: 3,
    // Aunque el login ya solo tiene SELECT: cada transacción nace de solo lectura.
    options: '-c default_transaction_read_only=on',
  });
  p.on('error', (err) => {
    console.error('⚠️  Pool de la consola (se reconecta en la siguiente consulta):', err.message);
  });
  return p;
}

const p = config.consoleDatabaseUrl ? consolePool(config.consoleDatabaseUrl) : null;

export const consoleDb: ConsoleReader = p
  ? {
      getOne: async (text, params) => (await p.query(text, params)).rows[0] ?? null,
      getMany: async (text, params) => (await p.query(text, params)).rows,
    }
  : { getOne: db.getOne, getMany: db.getMany };

function writerPool(url: string) {
  const p = new Pool({ connectionString: url, connectionTimeoutMillis: 15_000, keepAlive: true, max: 3 });
  p.on('error', (err) => {
    console.error('⚠️  Pool de escritura de la consola (se reconecta en la siguiente consulta):', err.message);
  });
  return p;
}

const w = config.consoleWriterDatabaseUrl ? writerPool(config.consoleWriterDatabaseUrl) : null;

/** Una transacción de la consola: la escritura y su evento de actividad, juntos o ninguno. */
export async function consoleWrite<T>(fn: (tx: TxClient) => Promise<T>): Promise<T> {
  if (!w) return withTransaction(fn);
  const client = await w.connect();
  const run = (text: string, params?: any[]) => client.query(text, params);
  const tx: TxClient = {
    query: run,
    execute: run,
    getOne: async (text, params) => (await run(text, params)).rows[0] ?? null,
    getMany: async (text, params) => (await run(text, params)).rows,
  };
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const result = await fn(tx);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((e: unknown) => {
      broken = e instanceof Error ? e : new Error(String(e));
    });
    throw err;
  } finally {
    client.release(broken);
  }
}
