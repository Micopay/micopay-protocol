/**
 * A6, A7, A10 y B5 · Lo que escribe la consola: notas, actividad y casos
 * (Micopay/micopay-admin#7, #8, #11 y #15).
 *
 * Lo que fija este archivo:
 * - Una escritura sin el `Origin` exacto de la consola → 403, sin escribir.
 * - Una nota se guarda con su evento `note.created`; aparece en la ficha y en
 *   Actividad con el nombre del operador. Vacía o de más de 2000 → 400.
 * - Abrir una ficha, una operación o buscar deja su evento; la búsqueda guarda
 *   el tipo y los resultados, nunca el texto buscado.
 * - Los casos se derivan de sus fuentes, por red. Tomar y cerrar solo cambian
 *   el registro de soporte: `trades` y las fuentes quedan igual.
 * - Una discrepancia que sigue abierta no se cierra (409); un caso cerrado no
 *   se vuelve a tomar (409).
 *
 * Corre con PostgreSQL real.
 *
 *   DATABASE_URL=postgres://... npm run test:admin-console-writes
 */
import { strictEqual, ok, deepStrictEqual } from 'assert';
import { randomUUID } from 'crypto';
import Fastify from 'fastify';
import db, { pool } from '../db/schema.js';
import { config } from '../config.js';
import { addStaffMember } from '../services/staff.service.js';
import { AccessTokenError } from '../lib/cfAccess.js';
import { adminConsoleRoutes, ACCESS_HEADER } from '../routes/adminConsole.js';

const ISSUER = 'https://micopay-test.cloudflareaccess.com';
const RUN = Date.now().toString(36);

async function user(tag: string): Promise<string> {
  return (await db.getOne<{ id: string }>('INSERT INTO users (username) VALUES ($1) RETURNING id', [
    `${tag}_${RUN}`.slice(0, 30),
  ]))!.id;
}

async function trade(seller: string, buyer: string, network: string, extra: Record<string, unknown> = {}): Promise<string> {
  const row: Record<string, unknown> = {
    seller_id: seller, buyer_id: buyer, flow: 'deposit', provider_id: seller, amount_mxn: 300,
    amount_stroops: 156330869, secret_hash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
    status: 'pending', network, ...extra,
  };
  const cols = Object.keys(row);
  return (await db.getOne<{ id: string }>(
    `INSERT INTO trades (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(row),
  ))!.id;
}

async function main() {
  if (!pool) throw new Error('Esta prueba necesita DATABASE_URL (PostgreSQL).');

  const subject = `escrituras-${RUN}`;
  const staff = await addStaffMember({
    issuer: ISSUER, subject, name: `Soporte ${RUN}`, email: `${subject}@micopay.com.mx`, requestedBy: 'test',
  });
  const app = Fastify({ logger: false });
  await app.register(adminConsoleRoutes, {
    prefix: '/api/admin',
    verifier: async (token?: string) => {
      if (token !== 'ok') throw new AccessTokenError('firma');
      return { issuer: ISSUER, subject, email: null };
    },
  });
  await app.ready();
  const headers = (origin: string | null = config.consoleOrigin) =>
    ({ [ACCESS_HEADER]: 'ok', ...(origin ? { origin } : {}) });
  const get = (url: string) => app.inject({ method: 'GET', url: `/api/admin${url}`, headers: headers(null) });
  const post = (url: string, body: unknown, origin?: string | null) =>
    app.inject({ method: 'POST', url: `/api/admin${url}`, headers: headers(origin), payload: body as any });

  const activityOf = async (userId?: string) =>
    (await get(`/activity${userId ? `?userId=${userId}` : ''}`)).json().items as any[];
  const countRows = async (sql: string, params: any[]) => Number((await db.getOne<{ n: string }>(sql, params))!.n);

  const agent = await user('agente');
  const client = await user('cliente');

  try {
    console.log('A6/A7/A10/B5 · Escrituras de la consola\n');

    // ── Origin ───────────────────────────────────────────────────────────
    const before = await countRows('SELECT COUNT(*)::text AS n FROM user_admin_notes WHERE user_id = $1', [client]);
    strictEqual((await post(`/users/${client}/notes`, { text: 'x' }, 'https://otro.example')).statusCode, 403);
    strictEqual((await post(`/users/${client}/notes`, { text: 'x' }, null)).statusCode, 403, 'sin Origin');
    strictEqual(await countRows('SELECT COUNT(*)::text AS n FROM user_admin_notes WHERE user_id = $1', [client]), before);
    console.log('  ✓ escritura desde otro origen o sin Origin → 403, sin escribir');

    // ── Notas ────────────────────────────────────────────────────────────
    strictEqual((await post(`/users/${client}/notes`, { text: '   ' })).statusCode, 400);
    strictEqual((await post(`/users/${client}/notes`, { text: 'x'.repeat(2001) })).statusCode, 400);
    strictEqual((await post(`/users/${randomUUID()}/notes`, { text: 'hola' })).statusCode, 404);
    const r1 = await post(`/users/${client}/notes`, { text: 'Llamó el martes.' });
    strictEqual(r1.statusCode, 201);
    const n1 = r1.json();
    deepStrictEqual(Object.keys(n1).sort(), ['author', 'createdAt', 'id', 'text', 'userId']);
    deepStrictEqual(n1.author, { id: staff.id, name: staff.name });
    await post(`/users/${client}/notes`, { text: 'Se le explicó el retiro.' });
    const notes = (await get(`/users/${client}/notes`)).json();
    deepStrictEqual(notes.map((n: any) => n.text), ['Se le explicó el retiro.', 'Llamó el martes.'], 'más recientes primero');
    const noteEvents = (await activityOf(client)).filter((a) => a.action === 'note.created');
    strictEqual(noteEvents.length, 2, 'cada nota con su evento');
    deepStrictEqual(noteEvents[0].actor, { type: 'staff', name: staff.name });
    deepStrictEqual(noteEvents[0].entity, { type: 'user', id: client, label: `cliente_${RUN}` });
    console.log('  ✓ notas: se guardan con su evento, más recientes primero; vacía, larga o de alguien que no existe → 400/404');

    // ── Lecturas que dejan evento ────────────────────────────────────────
    strictEqual((await get(`/users/${client}`)).statusCode, 200);
    ok((await activityOf(client)).some((a) => a.action === 'user.viewed'), 'abrir la ficha deja user.viewed');
    const tPub = await trade(agent, client, 'public', { chain_review_reason: 'status_mismatch', chain_review_at: new Date() });
    strictEqual((await get(`/trades/${tPub}`)).statusCode, 200);
    ok((await activityOf()).some((a) => a.action === 'trade.viewed' && a.entity.id === tPub), 'abrir una operación deja trade.viewed');
    const secret = '5598765432';
    await get(`/search?q=${secret}`);
    const search = (await activityOf()).find((a) => a.action === 'search.performed');
    ok(search, 'buscar deja search.performed');
    strictEqual(search.detail, 'Teléfono · 0 resultados');
    const raw = await db.getMany<{ detail: unknown }>('SELECT detail FROM staff_activity WHERE staff_id = $1', [staff.id]);
    ok(!JSON.stringify(raw).includes(secret), 'el texto buscado no se guarda');
    console.log('  ✓ ficha, operación y búsqueda dejan su evento; la búsqueda sin el texto buscado');

    // ── Casos ────────────────────────────────────────────────────────────
    const tTest = await trade(agent, client, 'testnet', { chain_review_reason: 'status_mismatch', chain_review_at: new Date() });
    const tClaim = await trade(agent, client, 'public', { status: 'locked', lock_tx_hash: 'a'.repeat(64) });
    await db.execute(`INSERT INTO trade_cash_claims (trade_id, claimant_id, status, network) VALUES ($1, $2, 'open', 'public')`, [tClaim, client]);

    const pubCases = (await get('/cases?network=public')).json().items as any[];
    const disc = pubCases.find((c) => c.id === `discrepancy:${tPub}`);
    ok(disc, 'la discrepancia aparece');
    strictEqual(disc.status, 'open');
    strictEqual(disc.canClose, false, 'una discrepancia abierta no se puede cerrar');
    deepStrictEqual(disc.user, { id: client, username: `cliente_${RUN}` });
    ok(pubCases.some((c) => c.id === `claim:${tClaim}`), 'el reclamo aparece');
    ok(!pubCases.some((c) => c.tradeId === tTest), 'testnet no sale en public');
    deepStrictEqual((await get('/cases')).json().items.map((c: any) => c.id), pubCases.map((c) => c.id), 'sin red = la del proceso');
    // T7: este proceso es de mainnet. Un caso de testnet no existe aquí, ni para leerlo ni para tomarlo.
    strictEqual((await get('/cases?network=testnet')).statusCode, 400);
    strictEqual((await post(`/cases/discrepancy:${tTest}/take`, {})).statusCode, 404);
    strictEqual((await get(`/trades/${tTest}`)).statusCode, 404);
    strictEqual((await get('/cases?network=otra')).statusCode, 400);
    console.log('  ✓ los casos se derivan de sus fuentes, solo de la red del proceso');

    const tradesBefore = await db.getMany('SELECT * FROM trades WHERE id = ANY($1) ORDER BY id', [[tPub, tClaim]]);
    const claimsBefore = await db.getMany('SELECT * FROM trade_cash_claims WHERE trade_id = $1', [tClaim]);

    strictEqual((await post(`/cases/discrepancy:${tPub}/take`, {}, 'https://otro.example')).statusCode, 403);
    const taken = await post(`/cases/discrepancy:${tPub}/take`, {});
    strictEqual(taken.statusCode, 200);
    strictEqual(taken.json().status, 'in_progress');
    deepStrictEqual(taken.json().assignee, { id: staff.id, name: staff.name });
    const close = (id: string, body: unknown) => post(`/cases/${id}/close`, body);
    strictEqual((await close(`discrepancy:${tPub}`, { reason: 'resolved_on_chain', note: 'Revisado.' })).statusCode, 409,
      'MicoPay y Stellar siguen sin coincidir → 409');

    strictEqual((await close(`claim:${tClaim}`, { reason: 'resolved_with_person', note: 'Ok' })).statusCode, 409,
      'sin tomar no se cierra');
    await post(`/cases/claim:${tClaim}/take`, {});
    strictEqual((await close(`claim:${tClaim}`, { reason: 'otro', note: 'x' })).statusCode, 400);
    strictEqual((await close(`claim:${tClaim}`, { reason: 'resolved_with_person', note: ' ' })).statusCode, 400);
    const closed = await close(`claim:${tClaim}`, { reason: 'resolved_with_person', note: 'Se habló con el agente.' });
    strictEqual(closed.statusCode, 200);
    strictEqual(closed.json().status, 'closed');
    strictEqual(closed.json().closedReason, 'resolved_with_person');
    strictEqual(closed.json().canClose, false);
    strictEqual((await post(`/cases/claim:${tClaim}/take`, {})).statusCode, 409, 'un caso cerrado no se vuelve a tomar');
    ok(!(await get('/cases?network=public')).json().items.some((c: any) => c.id === `claim:${tClaim}`), 'sin filtro, los cerrados no salen');
    ok((await get('/cases?network=public&status=closed')).json().items.some((c: any) => c.id === `claim:${tClaim}`));
    strictEqual((await post(`/cases/claim:${randomUUID()}/take`, {})).statusCode, 404);
    strictEqual((await post('/cases/basura/take', {})).statusCode, 404);

    deepStrictEqual(await db.getMany('SELECT * FROM trades WHERE id = ANY($1) ORDER BY id', [[tPub, tClaim]]), tradesBefore,
      'tomar y cerrar no tocan trades');
    deepStrictEqual(await db.getMany('SELECT * FROM trade_cash_claims WHERE trade_id = $1', [tClaim]), claimsBefore,
      'ni las fuentes');
    const caseEvents = (await activityOf(client)).filter((a) => a.action.startsWith('case.')).map((a) => a.action);
    deepStrictEqual(caseEvents, ['case.closed', 'case.taken', 'case.taken'], 'cada cambio con su evento');
    console.log('  ✓ tomar y cerrar: 409 si no se puede, 400 sin motivo o nota; nunca tocan trades ni las fuentes');

    // Una discrepancia resuelta se cierra; si la conciliación la vuelve a marcar, reaparece sin tomar.
    await db.execute('UPDATE trades SET chain_review_reason = NULL WHERE id = $1', [tPub]);
    strictEqual((await close(`discrepancy:${tPub}`, { reason: 'resolved_on_chain', note: 'Ya coincide.' })).statusCode, 200,
      'resuelta en la cadena: ahora sí se cierra');
    await db.execute(`UPDATE trades SET chain_review_reason = 'status_mismatch', chain_review_at = NOW() + interval '1 second' WHERE id = $1`, [tPub]);
    const again = (await get('/cases?network=public')).json().items.find((c: any) => c.id === `discrepancy:${tPub}`);
    strictEqual(again?.status, 'open', 'marcada otra vez después del cierre: sin tomar');
    strictEqual(again?.assignee, null);
    strictEqual((await post(`/cases/discrepancy:${tPub}/take`, {})).json().status, 'in_progress', 'y se vuelve a tomar');
    console.log('  ✓ una discrepancia que vuelve a aparecer después del cierre se reabre');

    // La base no deja editar ni borrar notas ni actividad.
    const appendOnly = async (sql: string) => {
      try {
        await db.execute(sql, [staff.id]);
        return false;
      } catch {
        return true;
      }
    };
    ok(await appendOnly('UPDATE user_admin_notes SET body = $1::text WHERE author_staff_id = $1'));
    ok(await appendOnly('DELETE FROM staff_activity WHERE staff_id = $1'));
    console.log('  ✓ notas y actividad solo se agregan');

    console.log('\nAll console write tests passed.\n');
  } finally {
    await app.close();
    await pool.end();
  }
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
