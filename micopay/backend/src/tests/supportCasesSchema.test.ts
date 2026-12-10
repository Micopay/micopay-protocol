/**
 * A10 · Esquema de `support_cases` y regla `canClose` (Micopay/micopay-admin#11).
 *
 * Lo que fija este archivo:
 * - La migración baja y sube limpia.
 * - Un caso, una fila: dos operadores que lo toman a la vez dejan una sola.
 * - La base rechaza estados incoherentes: en atención sin operador, cerrado
 *   sin motivo o sin nota, campos de cierre en un caso abierto, valores fuera
 *   de lista y notas de más de 2000 caracteres.
 * - `canCloseCase`: una discrepancia abierta no se cierra; lo demás sí.
 *
 * Las rutas take / close (con su evento y su 409) vienen en el PR de A10 que
 * sigue; aquí solo el esquema y la regla, para que B5 pueda hacer su JOIN.
 *
 *   DATABASE_URL=postgres://... npm run test:support-cases-schema
 */
import { strictEqual, ok, rejects, deepStrictEqual } from 'assert';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'crypto';
import db, { pool } from '../db/schema.js';
import { addStaffMember } from '../services/staff.service.js';
import { canCloseCase, caseId, parseCaseId } from '../services/supportCases.rules.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATION = resolve(HERE, '../../../sql/migrations/20261211130000_support_cases');
const RUN = Date.now().toString(36);

const isCode = (code: string) => (e: any) => e?.code === code;

async function main() {
  if (!pool) throw new Error('Esta prueba necesita PostgreSQL real (DATABASE_URL).');
  console.log('A10 · support_cases y canClose\n');

  // ── Migración ────────────────────────────────────────────────────────────
  {
    const sql = (dir: 'up' | 'down') => readFileSync(`${MIGRATION}.${dir}.sql`, 'utf-8');
    const client = await pool.connect();
    const exists = async () =>
      (await client.query("SELECT to_regclass('support_cases')::text AS t")).rows[0].t === 'support_cases';
    try {
      // Dentro de una transacción que se revierte: no toca datos reales.
      await client.query('BEGIN');
      await client.query(sql('down'));
      strictEqual(await exists(), false, 'down borra la tabla');
      await client.query(sql('up'));
      ok(await exists(), 'up la crea');
      await client.query(sql('up'));
      ok(await exists(), 'up se puede repetir');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    console.log('  ✓ la migración baja limpia y vuelve a subir');
  }

  // ── Datos de prueba ──────────────────────────────────────────────────────
  const staff = await addStaffMember({
    issuer: 'https://micopay-test.cloudflareaccess.com', subject: `casos-${RUN}`,
    name: 'Soporte', email: `casos.${RUN}@micopay.com.mx`, requestedBy: 'test A10',
  });
  const user = (await db.getOne<{ id: string }>(
    'INSERT INTO users (username) VALUES ($1) RETURNING id', [`casos_${RUN}`],
  ))!.id;
  const trade = (await db.getOne<{ id: string }>(
    `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash, status, network)
     VALUES ($1, $1, 'deposit', $1, 300, 156330869, $2, 'pending', 'testnet') RETURNING id`,
    [user, randomUUID().replace(/-/g, '').padEnd(64, '0')],
  ))!.id;

  const take = (kind: string, source: string) =>
    db.getOne(
      `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at)
       VALUES ($1, $2, $3, 'testnet', 'in_progress', $4, NOW())
       ON CONFLICT (kind, source_id) DO NOTHING RETURNING id`,
      [kind, source, trade, staff.id],
    );

  // ── Un caso, una fila ────────────────────────────────────────────────────
  {
    const results = await Promise.all([take('discrepancy', trade), take('discrepancy', trade)]);
    strictEqual(results.filter(Boolean).length, 1, 'de dos tomas simultáneas, solo una inserta');
    const n = await db.getOne<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM support_cases WHERE kind = 'discrepancy' AND source_id = $1", [trade],
    );
    strictEqual(n?.n, '1');
    ok(await take('claim', trade), 'otro tipo de caso sobre la misma operación es otra fila');
    console.log('  ✓ un caso, una fila: dos tomas a la vez dejan una sola');
  }

  // ── La base rechaza estados incoherentes ─────────────────────────────────
  {
    const insert = (fields: Record<string, unknown>) => {
      const row = { kind: 'dispute', source_id: randomUUID(), trade_id: trade, network: 'testnet', status: 'in_progress',
        assignee_staff_id: staff.id, taken_at: new Date(), ...fields };
      const cols = Object.keys(row);
      return db.execute(
        `INSERT INTO support_cases (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(row),
      );
    };
    const closed = { status: 'closed', closed_by_staff_id: staff.id, closed_at: new Date(),
      close_reason: 'resolved_with_person', close_note: 'Se habló con la persona.' };

    await insert({});
    await insert(closed);
    await rejects(insert({ assignee_staff_id: null }), isCode('23514'), 'en atención sin operador');
    await rejects(insert({ ...closed, close_note: null }), isCode('23514'), 'cerrado sin nota');
    await rejects(insert({ ...closed, close_reason: null }), isCode('23514'), 'cerrado sin motivo');
    await rejects(insert({ close_reason: 'not_applicable' }), isCode('23514'), 'motivo en un caso abierto');
    await rejects(insert({ status: 'open' }), isCode('23514'), "'open' no se guarda: es la ausencia de fila");
    await rejects(insert({ kind: 'otro' }), isCode('23514'), 'tipo fuera de lista');
    await rejects(insert({ network: 'mainnet' }), isCode('23514'), 'red fuera de lista');
    await rejects(insert({ ...closed, close_reason: 'porque_si' }), isCode('23514'), 'motivo fuera de lista');
    await rejects(insert({ ...closed, close_note: 'x'.repeat(2001) }), isCode('23514'), 'nota de más de 2000');
    await rejects(insert({ ...closed, close_note: '' }), isCode('23514'), 'nota vacía');
    await rejects(insert({ trade_id: randomUUID() }), isCode('23503'), 'operación que no existe');
    await rejects(insert({ network: 'public' }), isCode('23503'), 'una red distinta a la de su operación');
    await rejects(insert({ network: null }), isCode('23502'), 'sin red');
    console.log('  ✓ la base rechaza estados incoherentes, valores fuera de lista y notas inválidas');
  }

  // ── canClose ─────────────────────────────────────────────────────────────
  {
    strictEqual(canCloseCase('discrepancy', { chainReviewReason: 'status_mismatch' }), false);
    strictEqual(canCloseCase('discrepancy', { chainReviewReason: null }), true);
    for (const kind of ['dispute', 'claim', 'cash_report'] as const) {
      strictEqual(canCloseCase(kind, { chainReviewReason: 'status_mismatch' }), true, kind);
    }
    deepStrictEqual(parseCaseId(caseId('claim', trade)), { kind: 'claim', sourceId: trade });
    for (const bad of ['', 'claim', ':x', 'otro:x', 'claim:']) strictEqual(parseCaseId(bad), null, bad);
    console.log('  ✓ canClose: una discrepancia abierta no se cierra; ids de caso <kind>:<source_id>');
  }

  // ── Nada escribe en trades ───────────────────────────────────────────────
  {
    const before = await db.getOne('SELECT status, chain_review_reason, chain_review_at, completed_at FROM trades WHERE id = $1', [trade]);
    await take('cash_report', trade);
    const after = await db.getOne('SELECT status, chain_review_reason, chain_review_at, completed_at FROM trades WHERE id = $1', [trade]);
    deepStrictEqual(after, before, 'tomar un caso no cambia la operación');
    console.log('  ✓ tomar un caso no cambia la operación');
  }

  console.log('\nAll A10 support_cases schema tests passed.\n');
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
