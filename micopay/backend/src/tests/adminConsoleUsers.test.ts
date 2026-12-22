/**
 * A5 · Rutas de personas en /api/admin (Micopay/micopay-admin#6).
 *
 * Lo que fija este archivo:
 * - Pasan por Access (sin identidad: 401) y responden con `no-store`.
 * - Las formas exactas de `UserSummary`, `UserDetail` y `SearchResult`, sin
 *   columnas de más (nada de filas completas de `users`).
 * - Búsqueda por ID, username, dirección Stellar e ID exacto de operación; un
 *   comodín de LIKE no se vuelve "todo".
 * - Paginación por cursor, máximo 50, sin repetidos ni huecos.
 * - Ninguna lista mezcla redes: las operaciones de una persona son de una red,
 *   y `attention` se cuenta por red.
 * - Abrir la ficha de un agente sin `merchant_configs` no crea la fila.
 * - T13: la ficha trae las disputas abiertas donde la persona es compradora o
 *   vendedora (no solo las que abrió), y la identidad cuenta como verificada
 *   solo con un nivel de Didit vigente.
 *
 * Corre con PostgreSQL real.
 *
 *   DATABASE_URL=postgres://... npm run test:admin-console-users
 */
import { strictEqual, ok, deepStrictEqual } from 'assert';
import { createHash, randomUUID } from 'crypto';
import Fastify from 'fastify';
import db, { pool } from '../db/schema.js';
import { addStaffMember } from '../services/staff.service.js';
import { AccessTokenError } from '../lib/cfAccess.js';
import { adminConsoleRoutes, ACCESS_HEADER } from '../routes/adminConsole.js';
import { currentDiditEnvironment } from '../services/didit.service.js';

const ISSUER = 'https://micopay-test.cloudflareaccess.com';
const RUN = Date.now().toString(36);

const SUMMARY_KEYS = [
  'account', 'createdAt', 'displayName', 'id', 'kycSummary', 'legalName', 'phone',
  'phoneOnFile', 'providerStatus', 'stellarAddress', 'username',
].sort();
const DETAIL_KEYS = [...SUMMARY_KEYS, 'attention', 'email', 'kyc', 'openDisputes', 'provider', 'tradeCount'].sort();
const TRADE_KEYS = [
  'agent', 'amount', 'asset', 'chain', 'client', 'createdAt', 'flow', 'id', 'network', 'reviewReason', 'status',
].sort();

// Dirección con forma de Stellar (G + 55 caracteres base32), distinta por etiqueta.
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const address = (tag: string) =>
  'G' + [...createHash('sha256').update(tag + RUN).digest(), ...createHash('sha256').update(RUN + tag).digest()]
    .slice(0, 55).map((b) => B32[b % 32]).join('');

async function user(tag: string, fields: Record<string, unknown> = {}): Promise<string> {
  const cols = ['username', 'stellar_address', ...Object.keys(fields)];
  const vals = [`${tag}_${RUN}`.slice(0, 30), address(tag), ...Object.values(fields)];
  return (await db.getOne<{ id: string }>(
    `INSERT INTO users (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    vals,
  ))!.id;
}

async function trade(seller: string, buyer: string, network: string, extra: Record<string, unknown> = {}): Promise<string> {
  const row: Record<string, unknown> = {
    seller_id: seller, buyer_id: buyer, flow: 'deposit', provider_id: seller, amount_mxn: 300,
    amount_stroops: 156330869, secret_hash: randomUUID().replace(/-/g, '').padEnd(64, '0'),
    status: 'pending', network, ...extra,
  };
  const cols = Object.keys(row);
  const vals = Object.values(row);
  return (await db.getOne<{ id: string }>(
    `INSERT INTO trades (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    vals,
  ))!.id;
}

async function main() {
  if (!pool) throw new Error('Esta prueba necesita DATABASE_URL (PostgreSQL).');

  const subject = `personas-${RUN}`;
  await addStaffMember({ issuer: ISSUER, subject, name: 'Prueba', email: `${subject}@micopay.com.mx`, requestedBy: 'test' });
  const app = Fastify({ logger: false });
  await app.register(adminConsoleRoutes, {
    prefix: '/api/admin',
    verifier: async (token?: string) => {
      if (token !== 'ok') throw new AccessTokenError('firma');
      return { issuer: ISSUER, subject, email: null };
    },
  });
  await app.ready();
  const get = async (url: string, token = 'ok') => {
    const r = await app.inject({ method: 'GET', url: `/api/admin${url}`, headers: { [ACCESS_HEADER]: token } });
    strictEqual(r.headers['cache-control'], 'no-store', `no-store en ${url}`);
    return r;
  };

  // ── Personas de prueba ──────────────────────────────────────────────────
  const agent = await user('agente', {
    provider_status: 'active', merchant_available: true, phone_hash: `h${RUN}`.padEnd(64, '0'), email: `agente_${RUN}@example.com`,
  });
  await db.execute(`INSERT INTO merchant_configs (user_id, area_label) VALUES ($1, 'Roma Norte')`, [agent]);
  const pending = await user('pendiente', { provider_status: 'pending_verification' });
  const client = await user('cliente', { etherfuse_kyc_status: 'approved', etherfuse_kyc_updated_at: new Date() });
  await db.execute(
    `INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, approved_at)
     VALUES ($1, $2, 1, 'approved', $3, NOW())`,
    [`ses-${RUN}`, client, currentDiditEnvironment()],
  );
  const deleted = (await db.getOne<{ id: string }>(
    `INSERT INTO users (deleted_username, deleted_stellar_address, deleted_phone_hash, deleted_at)
     VALUES ($1, $2, $3, NOW()) RETURNING id`,
    [`borrada_${RUN}`, address('borrada'), `d${RUN}`.padEnd(64, '0')],
  ))!.id;

  // Operaciones del cliente: una en testnet, una en public marcada por la conciliación.
  const tTestnet = await trade(agent, client, 'testnet');
  const tFlagged = await trade(agent, client, 'public', { chain_review_reason: 'status_mismatch', chain_review_at: new Date() });
  const tDone = await trade(agent, client, 'public', { status: 'completed', completed_at: new Date() });

  // T13: disputas. Abre el agente (vendedor) en testnet; abre el cliente en
  // public, con su caso de soporte ya cerrado; una resuelta no cuenta.
  const dispute = async (tradeId: string, opener: string, network: string, status = 'open') =>
    (await db.getOne<{ id: string }>(
      `INSERT INTO trade_disputes (trade_id, opener_id, reason, status, network)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [tradeId, opener, `motivo ${status} ${network}`, status, network],
    ))!.id;
  const dOpenTestnet = await dispute(tTestnet, agent, 'testnet');
  const dOpenPublic = await dispute(tFlagged, client, 'public');
  await dispute(tDone, client, 'public', 'resolved');
  const staffId = (await db.getOne<{ id: string }>('SELECT id FROM staff_members WHERE subject = $1', [subject]))!.id;
  await db.execute(
    `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at,
                                closed_by_staff_id, closed_at, close_reason, close_note)
     VALUES ('dispute', $1, $2, 'public', 'closed', $3, NOW(), $3, NOW(), 'not_applicable', 'cerrado en soporte')`,
    [dOpenPublic, tFlagged, staffId],
  );

  try {
    console.log('A5 · Personas en /api/admin\n');

    for (const url of ['/search?q=x', '/users', `/users/${client}`, `/users/${client}/trades`]) {
      strictEqual((await get(url, 'malo')).statusCode, 401, url);
    }
    console.log('  ✓ sin identidad de Access: 401 en las 4 rutas, siempre con no-store');

    // ── Búsqueda ─────────────────────────────────────────────────────────
    const byId = (await get(`/search?q=${client}`)).json();
    deepStrictEqual(byId.users.map((u: any) => u.id), [client], 'por ID');
    deepStrictEqual(Object.keys(byId.users[0]).sort(), SUMMARY_KEYS, 'forma exacta de UserSummary');
    deepStrictEqual(byId.trades, [], 'un ID de persona no trae operaciones');

    const byName = (await get(`/search?q=CLIENTE_${RUN}`)).json();
    ok(byName.users.some((u: any) => u.id === client), 'por parte del username, sin importar mayúsculas');

    const byAddress = (await get(`/search?q=${address('cliente').toLowerCase()}`)).json();
    deepStrictEqual(byAddress.users.map((u: any) => u.id), [client], 'por dirección Stellar exacta');

    const byTrade = (await get(`/search?q=${tFlagged}`)).json();
    deepStrictEqual(byTrade.users, []);
    deepStrictEqual(byTrade.trades.map((t: any) => t.id), [tFlagged], 'por ID exacto de operación');
    deepStrictEqual(Object.keys(byTrade.trades[0]).sort(), TRADE_KEYS, 'forma exacta de TradeSummary');
    strictEqual(byTrade.trades[0].network, 'public', 'la operación dice su red');
    deepStrictEqual((await get(`/search?q=${tTestnet}`)).json().trades, [], 'una operación de testnet no existe en la consola de mainnet (T7)');

    const wildcard = (await get('/search?q=%25')).json();
    ok(!wildcard.users.some((u: any) => u.id === client), 'un % no busca todo');
    ok((await get(`/search?q=borrada_${RUN}`)).json().users.some((u: any) => u.id === deleted), 'encuentra cuentas borradas');

    // A8: el teléfono se registró como `+52 55 …` y la app guardó la huella de `+5255…`.
    const local = `55${String(Date.now()).slice(-8)}`;
    const phoned = await user('telefono', { phone_hash: createHash('sha256').update(`+52${local}`).digest('hex') });
    for (const q of [local, `+52${local}`, `${local.slice(0, 2)} ${local.slice(2, 6)} ${local.slice(6)}`]) {
      deepStrictEqual((await get(`/search?q=${encodeURIComponent(q)}`)).json().users.map((u: any) => u.id), [phoned], `teléfono ${q}`);
    }
    strictEqual((await get(`/search?q=${client}`)).json().users[0].phoneOnFile, false);
    strictEqual((await get(`/users/${phoned}`)).json().phoneOnFile, true, 'dio teléfono');
    strictEqual((await get(`/users/${phoned}`)).json().phone, null, 'pero el número nunca sale');

    strictEqual((await get('/search?q=')).statusCode, 400);
    strictEqual((await get(`/search?q=${'x'.repeat(101)}`)).statusCode, 400);
    console.log('  ✓ búsqueda por ID, username, dirección Stellar, teléfono e ID de operación; comodines escapados; 400 sin texto');

    // ── Directorio paginado ──────────────────────────────────────────────
    const tag = `pag${RUN}`;
    for (let i = 0; i < 52; i++) await user(`${tag}_${i}`);
    const p1 = (await get(`/users?q=${tag}`)).json();
    strictEqual(p1.items.length, 50, 'máximo 50 por página');
    ok(p1.nextCursor, 'hay siguiente página');
    const p2 = (await get(`/users?q=${tag}&cursor=${encodeURIComponent(p1.nextCursor)}`)).json();
    strictEqual(p2.items.length, 2);
    strictEqual(p2.nextCursor, null, 'última página: nextCursor null');
    const ids = [...p1.items, ...p2.items].map((u: any) => u.id);
    strictEqual(new Set(ids).size, 52, 'sin repetidos ni huecos');
    strictEqual((await get('/users?cursor=basura')).statusCode, 400);
    console.log('  ✓ /users pagina por cursor: 50 + 2, sin repetidos; cursor malo → 400');

    // ── Ficha ────────────────────────────────────────────────────────────
    const c = (await get(`/users/${client}`)).json();
    deepStrictEqual(Object.keys(c).sort(), DETAIL_KEYS, 'forma exacta de UserDetail');
    deepStrictEqual(c.attention, { public: 1, testnet: 0 }, 'atención contada por red');
    deepStrictEqual(c.tradeCount, { public: 2, testnet: 1 }, 'operaciones contadas por red');
    strictEqual(c.kycSummary, 'Didit nivel 1 · Etherfuse aprobado');
    strictEqual(c.kyc.didit.level, 1);
    strictEqual(c.kyc.didit.status, 'approved');
    ok(c.kyc.didit.verifiedAt);
    strictEqual(c.kyc.etherfuse.status, 'approved');
    strictEqual(c.kyc.verified, true, 'nivel 1 vigente: identidad verificada');
    ok(c.kyc.validUntil && new Date(c.kyc.validUntil) > new Date(), 'con fecha de vencimiento futura');
    strictEqual(typeof c.kyc.agent.requiredLevel, 'number');
    strictEqual(c.providerStatus, 'none');
    deepStrictEqual(c.provider, { available: null, pausedUntil: null, areaLabel: null, pendingRequirements: [] });
    strictEqual(c.legalName, null);
    strictEqual(c.phone, null);

    const a = (await get(`/users/${agent}`)).json();
    strictEqual(a.providerStatus, 'active');
    strictEqual(a.provider.available, true);
    strictEqual(a.provider.areaLabel, 'Roma Norte');
    strictEqual(a.phoneOnFile, true, 'tiene huella de teléfono');
    strictEqual(a.phone, null, 'pero no teléfono en claro');
    strictEqual(a.email, `agente_${RUN}@example.com`);

    // T13 · disputas abiertas por operación, no por quien abrió
    const disputesById = (list: any[]) => Object.fromEntries(list.map((d: any) => [d.id, d]));
    const cd = disputesById(c.openDisputes);
    deepStrictEqual(Object.keys(cd).sort(), [dOpenTestnet, dOpenPublic].sort(), 'cliente: las dos abiertas, no la resuelta');
    deepStrictEqual(
      Object.keys(cd[dOpenTestnet]).sort(),
      ['id', 'network', 'openedAt', 'openedByThisPerson', 'reason', 'role', 'tradeId'],
      'forma exacta de OpenDispute',
    );
    strictEqual(cd[dOpenTestnet].network, 'testnet');
    strictEqual(cd[dOpenTestnet].role, 'buyer');
    strictEqual(cd[dOpenTestnet].openedByThisPerson, false, 'la abrió la otra parte y aun así sale');
    strictEqual(cd[dOpenPublic].network, 'public');
    strictEqual(cd[dOpenPublic].openedByThisPerson, true);
    strictEqual(cd[dOpenPublic].tradeId, tFlagged, 'su caso de soporte cerrado no la esconde');
    const ad = disputesById(a.openDisputes);
    deepStrictEqual(Object.keys(ad).sort(), [dOpenTestnet, dOpenPublic].sort(), 'agente: las mismas, desde el otro lado');
    strictEqual(ad[dOpenTestnet].role, 'seller');
    strictEqual(ad[dOpenTestnet].openedByThisPerson, true);
    deepStrictEqual((await get(`/users/${pending}`)).json().openDisputes, [], 'una tercera persona no ve disputas ajenas');
    console.log('  ✓ disputas abiertas de compradora y vendedora, por red; sin las resueltas; un caso cerrado no las esconde');

    // T13 · identidad: solo un nivel vigente cuenta; Etherfuse no
    strictEqual(a.kyc.verified, false, 'sin sesión de Didit no hay identidad verificada');
    strictEqual(a.kyc.validUntil, null);
    strictEqual(a.kyc.agent.meetsLevel, false, 'el agente no cumple el nivel exigido');
    const efOnly = await user('solo_etherfuse', { etherfuse_kyc_status: 'approved', etherfuse_kyc_updated_at: new Date() });
    strictEqual((await get(`/users/${efOnly}`)).json().kyc.verified, false, 'solo Etherfuse no verifica la identidad');
    const expired = await user('vencido');
    await db.execute(
      `INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, approved_at)
       VALUES ($1, $2, 2, 'approved', $3, NOW() - INTERVAL '400 days')`,
      [`ses-venc-${RUN}`, expired, currentDiditEnvironment()],
    );
    const ex = (await get(`/users/${expired}`)).json();
    strictEqual(ex.kyc.verified, false, 'una aprobación vencida no cuenta');
    const otherEnv = await user('otro_entorno');
    await db.execute(
      `INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, approved_at)
       VALUES ($1, $2, 2, 'approved', $3, NOW())`,
      [`ses-otro-${RUN}`, otherEnv, currentDiditEnvironment() === 'live' ? 'sandbox' : 'live'],
    );
    strictEqual((await get(`/users/${otherEnv}`)).json().kyc.verified, false, 'una sesión de otro entorno no cuenta');
    const pendingNew = await user('vigente_y_pendiente');
    await db.execute(
      `INSERT INTO kyc_didit_sessions (session_id, user_id, requested_level, status, environment, approved_at, created_at)
       VALUES ($1, $2, 1, 'approved', $4, NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days'),
              ($3, $2, 2, 'pending', $4, NULL, NOW())`,
      [`ses-vig-${RUN}`, pendingNew, `ses-pend-${RUN}`, currentDiditEnvironment()],
    );
    const vp = (await get(`/users/${pendingNew}`)).json();
    strictEqual(vp.kyc.verified, true, 'un trámite nuevo pendiente no borra el nivel vigente');
    strictEqual(vp.kyc.didit.level, 1);
    strictEqual(vp.kyc.didit.status, 'pending', 'el último trámite se ve aparte');
    console.log('  ✓ identidad verificada solo con nivel de Didit vigente: sin Etherfuse, sin vencidas, sin otro entorno');

    const p = (await get(`/users/${pending}`)).json();
    strictEqual(p.providerStatus, 'pending');
    ok(p.provider.pendingRequirements.includes('Verificar identidad (Didit)'), JSON.stringify(p.provider.pendingRequirements));
    strictEqual(p.provider.pendingRequirements.length, 3);
    strictEqual(
      await db.getOne('SELECT 1 FROM merchant_configs WHERE user_id = $1', [pending]),
      null,
      'abrir la ficha no crea merchant_configs',
    );

    const d = (await get(`/users/${deleted}`)).json();
    strictEqual(d.account.deleted, true);
    strictEqual(d.username, `borrada_${RUN}`);
    strictEqual(d.phoneOnFile, true);

    strictEqual((await get(`/users/${randomUUID()}`)).statusCode, 404);
    strictEqual((await get('/users/no-es-uuid')).statusCode, 404);
    console.log('  ✓ ficha: forma exacta, atención por red, KYC, agente, alta pendiente sin crear filas, cuenta borrada, 404');

    // ── Operaciones de una persona, por red ──────────────────────────────
    // T7: este proceso es de mainnet; testnet no se pide aquí.
    strictEqual((await get(`/users/${client}/trades?network=testnet`)).statusCode, 400, 'otra red → 400');
    const pub = (await get(`/users/${client}/trades`)).json();
    deepStrictEqual(pub.items.map((t: any) => t.id).sort(), [tFlagged, tDone].sort(), 'sin red = la del proceso');
    deepStrictEqual((await get(`/users/${client}/trades?network=public`)).json().items.length, 2);
    ok(pub.items.every((t: any) => t.network === 'public'), 'una lista, una red');
    deepStrictEqual((await get(`/users/${client}/trades?filter=attention`)).json().items.map((t: any) => t.id), [tFlagged]);
    deepStrictEqual((await get(`/users/${client}/trades?filter=open`)).json().items.map((t: any) => t.id), [tFlagged]);

    const busy = await user('ocupado');
    for (let i = 0; i < 55; i++) await trade(agent, busy, i % 5 === 0 ? 'testnet' : 'public');
    const b1 = (await get(`/users/${busy}/trades`)).json();
    strictEqual(b1.items.length, 44, '44 de public caben en una página');
    strictEqual(b1.nextCursor, null);
    ok(b1.items.every((t: any) => t.network === 'public'), 'ninguna de testnet se cuela');
    for (let i = 0; i < 10; i++) await trade(agent, busy, 'public');
    const c1 = (await get(`/users/${busy}/trades`)).json();
    strictEqual(c1.items.length, 50);
    const c2 = (await get(`/users/${busy}/trades?cursor=${encodeURIComponent(c1.nextCursor)}`)).json();
    strictEqual(c2.items.length, 4);
    strictEqual(new Set([...c1.items, ...c2.items].map((t: any) => t.id)).size, 54);
    ok([...c1.items, ...c2.items].every((t: any) => t.network === 'public'));

    for (const url of [`/users/${client}/trades?network=marte`, `/users/${client}/trades?network=unverified`,
      `/users/${client}/trades?network=`, `/users/${client}/trades?network=public&network=public`,
      `/users/${client}/trades?filter=todo`, `/users/${client}/trades?cursor=basura`]) {
      strictEqual((await get(url)).statusCode, 400, url);
    }
    strictEqual((await get(`/users/${randomUUID()}/trades`)).statusCode, 404);
    console.log('  ✓ operaciones de la red del proceso: filtros all/open/attention, 50 + 4 sin repetidos; otra red, vacía o repetida → 400');

    console.log('\nAll A5 admin users tests passed.\n');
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
