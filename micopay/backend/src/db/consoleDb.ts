/**
 * Conexión de la consola de administración (plan de testnet, criterio 2 de 1C).
 *
 * Con `CONSOLE_DATABASE_URL` la consola usa su propio login, `micopay_console`:
 * solo lectura y, después del corte, las dos redes. Los logins de la app solo
 * ven la suya. Sin la variable (desarrollo, pruebas) usa la conexión de siempre.
 */
import pg from 'pg';
import db from './schema.js';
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
