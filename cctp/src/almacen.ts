import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

/** Donde se guardan envios y enlaces: PostgreSQL si hay `DATABASE_URL`, archivos si no. */
export interface Almacen {
  cargar<T extends { id: string }>(tipo: string): Promise<Map<string, T>>;
  guardar(tipo: string, dato: { id: string }): Promise<void>;
}

function enArchivos(dir: string): Almacen {
  const datos = new Map<string, Map<string, { id: string }>>();
  const ruta = (tipo: string) => join(dir, `${tipo}.json`);
  return {
    async cargar<T extends { id: string }>(tipo: string) {
      const lista = existsSync(ruta(tipo)) ? (JSON.parse(readFileSync(ruta(tipo), 'utf8')) as T[]) : [];
      const mapa = new Map(lista.map((x) => [x.id, x]));
      datos.set(tipo, new Map(mapa));
      return mapa;
    },
    async guardar(tipo, dato) {
      const mapa = datos.get(tipo) ?? new Map<string, { id: string }>();
      datos.set(tipo, mapa.set(dato.id, dato));
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${ruta(tipo)}.tmp`, JSON.stringify([...mapa.values()], null, 2));
      renameSync(`${ruta(tipo)}.tmp`, ruta(tipo));
    },
  };
}

/** Tabla en `sql/cctp_registros.sql`; la crea quien administra la base, no este proceso. */
function enPostgres(url: string): Almacen {
  // Con limites: una conexion que se queda muda detendria la cola entera.
  const pool = new pg.Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 10_000, query_timeout: 10_000, keepAlive: true });
  pool.on('error', (e) => console.error(`base: ${e.message}`));
  return {
    async cargar<T extends { id: string }>(tipo: string) {
      const { rows } = await pool.query<{ datos: T }>('SELECT datos FROM cctp_registros WHERE tipo = $1 ORDER BY creado', [tipo]);
      return new Map(rows.map(({ datos }) => [datos.id, datos]));
    },
    async guardar(tipo, dato) {
      await pool.query(
        'INSERT INTO cctp_registros (tipo, id, datos) VALUES ($1, $2, $3) ON CONFLICT (tipo, id) DO UPDATE SET datos = EXCLUDED.datos, actualizado = now()',
        [tipo, dato.id, JSON.stringify(dato)],
      );
    },
  };
}

export const abrirAlmacen = (dir: string): Almacen =>
  process.env.DATABASE_URL ? enPostgres(process.env.DATABASE_URL) : enArchivos(dir);
