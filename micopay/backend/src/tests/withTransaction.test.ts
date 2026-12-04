/**
 * A1 · withTransaction: o se guardan todas las escrituras, o ninguna.
 *
 * El hueco que fija: con `db.execute` suelto, si la segunda escritura falla la
 * primera ya quedó guardada. La consola de administración guarda cada cambio
 * junto con su evento de actividad (notas, casos, historial) y no puede dejar
 * uno sin el otro. El borrado de cuenta ya sufrió esto: anonimizaba la fila de
 * users y borraba la wallet, y después reventaba con la cuenta a medias.
 *
 * Corre contra PostgreSQL REAL a propósito: el store en memoria no tiene
 * transacciones, y una prueba que pase ahí no demuestra nada. Sin PostgreSQL
 * este archivo falla en vez de pasar en falso.
 *
 *   DATABASE_URL=postgres://... npm run test:with-transaction
 */
import { strictEqual, ok, rejects } from "assert";
import db, { pool, withTransaction } from "../db/schema.js";
import { deleteAccount } from "../services/account.service.js";

const PROBE = "a1_tx_probe";

async function count(label: string): Promise<number> {
  const r = await db.getOne<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ${PROBE} WHERE label = $1`,
    [label],
  );
  return Number(r?.n ?? 0);
}

async function testCommitGuardaTodo() {
  const result = await withTransaction(async (tx) => {
    await tx.execute(`INSERT INTO ${PROBE} (label) VALUES ($1)`, ["commit-1"]);
    const row = await tx.getOne<{ label: string }>(
      `INSERT INTO ${PROBE} (label) VALUES ($1) RETURNING label`,
      ["commit-2"],
    );
    return row?.label;
  });
  strictEqual(result, "commit-2", "devuelve lo que devuelve fn");
  strictEqual(await count("commit-1"), 1, "la primera escritura se guardó");
  strictEqual(await count("commit-2"), 1, "la segunda escritura se guardó");
  console.log("  ✓ sin errores, las dos escrituras se guardan y se devuelve el resultado");
}

async function testSiFallaLaSegundaNoSeGuardaLaPrimera() {
  // La segunda escritura choca con el UNIQUE de label: falla en PostgreSQL,
  // no en nuestro código.
  await rejects(
    withTransaction(async (tx) => {
      await tx.execute(`INSERT INTO ${PROBE} (label) VALUES ($1)`, ["rollback-1"]);
      await tx.execute(`INSERT INTO ${PROBE} (label) VALUES ($1)`, ["rollback-1"]);
    }),
    (err: any) => err?.code === "23505",
    "el error de PostgreSQL sale tal cual hacia quien llamó",
  );
  strictEqual(await count("rollback-1"), 0, "la primera escritura NO se guardó");
  console.log("  ✓ si falla la segunda escritura, la primera no se guarda");
}

async function testUnErrorDelCodigoTambienRevierte() {
  const boom = new Error("falla del servicio, no de la base");
  await rejects(
    withTransaction(async (tx) => {
      await tx.execute(`INSERT INTO ${PROBE} (label) VALUES ($1)`, ["throw-1"]);
      throw boom;
    }),
    (err) => err === boom,
    "se relanza el mismo error",
  );
  strictEqual(await count("throw-1"), 0, "lo escrito antes del throw no se guardó");
  console.log("  ✓ un error lanzado por fn también revierte y se relanza igual");
}

async function testNoFugaConexiones() {
  // El pool tiene max 10. Si una transacción fallida no liberara su cliente,
  // la número 11 se quedaría esperando conexión para siempre.
  for (let i = 0; i < 15; i++) {
    await rejects(
      withTransaction(async (tx) => {
        await tx.execute("SELECT 1/0");
      }),
    );
  }
  ok(pool, "hay pool");
  strictEqual(pool.waitingCount, 0, "nadie espera conexión");
  strictEqual(pool.idleCount, pool.totalCount, "todas las conexiones volvieron al pool");
  console.log("  ✓ 15 transacciones fallidas seguidas no agotan el pool");
}

async function testBorradoDeCuentaNoQuedaAMedias() {
  const userId = "a1a1a1a1-0000-4000-8000-000000000001";
  const username = "a1_tx_user";
  const address = "GA1TX" + "A".repeat(51);

  await db.execute("DELETE FROM wallets WHERE user_id = $1", [userId]);
  await db.execute("DELETE FROM users WHERE id = $1", [userId]);
  await db.execute(
    "INSERT INTO users (id, username, stellar_address) VALUES ($1, $2, $3)",
    [userId, username, address],
  );
  await db.execute(
    "INSERT INTO wallets (user_id, stellar_address) VALUES ($1, $2)",
    [userId, address],
  );

  // Hacemos fallar el ÚLTIMO paso del borrado (secret_access_log). Para
  // entonces la fila de users ya se anonimizó y la wallet ya se borró dentro
  // de la transacción.
  await db.execute(`
    CREATE OR REPLACE FUNCTION a1_fail_step() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'paso 6 falla a propósito'; END $$ LANGUAGE plpgsql`);
  await db.execute(`
    CREATE TRIGGER a1_fail_step BEFORE UPDATE ON secret_access_log
    FOR EACH STATEMENT EXECUTE FUNCTION a1_fail_step()`);
  try {
    await rejects(deleteAccount(userId, username), /paso 6 falla a propósito/);
  } finally {
    await db.execute("DROP TRIGGER IF EXISTS a1_fail_step ON secret_access_log");
    await db.execute("DROP FUNCTION IF EXISTS a1_fail_step()");
  }

  const after = await db.getOne<{ username: string | null; deleted_at: Date | null }>(
    "SELECT username, deleted_at FROM users WHERE id = $1",
    [userId],
  );
  strictEqual(after?.username, username, "el usuario NO quedó anonimizado");
  strictEqual(after?.deleted_at, null, "el usuario NO quedó marcado como borrado");
  const wallet = await db.getOne("SELECT id FROM wallets WHERE user_id = $1", [userId]);
  ok(wallet, "la wallet NO se borró");

  // Sin la falla, el mismo borrado sí se completa.
  await deleteAccount(userId, username);
  const deleted = await db.getOne<{ username: string | null; deleted_at: Date | null }>(
    "SELECT username, deleted_at FROM users WHERE id = $1",
    [userId],
  );
  strictEqual(deleted?.username, null, "ahora sí se anonimizó");
  ok(deleted?.deleted_at, "ahora sí quedó marcado como borrado");
  strictEqual(
    await db.getOne("SELECT id FROM wallets WHERE user_id = $1", [userId]),
    null,
    "ahora sí se borró la wallet",
  );
  console.log("  ✓ el borrado de cuenta, que ya usa withTransaction, no queda a medias");
}

async function main() {
  if (!pool) {
    throw new Error(
      "Esta prueba necesita PostgreSQL real (DATABASE_URL). En memoria no hay transacciones que probar.",
    );
  }
  console.log("A1 · withTransaction contra PostgreSQL\n");
  await db.execute(
    `CREATE TABLE IF NOT EXISTS ${PROBE} (id SERIAL PRIMARY KEY, label TEXT UNIQUE NOT NULL)`,
  );
  await db.execute(`TRUNCATE ${PROBE}`);
  try {
    await testCommitGuardaTodo();
    await testSiFallaLaSegundaNoSeGuardaLaPrimera();
    await testUnErrorDelCodigoTambienRevierte();
    await testNoFugaConexiones();
    await testBorradoDeCuentaNoQuedaAMedias();
  } finally {
    await db.execute(`DROP TABLE IF EXISTS ${PROBE}`);
  }
  console.log("\nAll A1 withTransaction tests passed.\n");
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
