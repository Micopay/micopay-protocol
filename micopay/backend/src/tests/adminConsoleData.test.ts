/**
 * Rutas de datos de la consola (B5 /trades, B6 readiness, B7 /agents y mapa)
 * conectadas dentro de /api/admin.
 *
 * - Pasan por la autenticación de Access: sin identidad, 401.
 * - Parámetros malos → 400 con `{ message }`; operación o agente inexistente → 404.
 * - Una operación se abre con la red de su fila, sin que la consola la mande.
 * - Abrir la lista de agentes o el mapa deja un evento con su red y sin datos.
 *
 * Corre con PostgreSQL real. Sin MOCK_STELLAR no se usa: el agente de prueba
 * no tiene dirección, así que no se consulta Horizon por él.
 */
import { strictEqual, ok, deepStrictEqual } from 'assert';
import { randomUUID } from 'crypto';
import Fastify from 'fastify';
import db, { pool } from '../db/schema.js';
import { addStaffMember } from '../services/staff.service.js';
import { AccessTokenError } from '../lib/cfAccess.js';
import { adminConsoleRoutes, ACCESS_HEADER } from '../routes/adminConsole.js';

const ISSUER = 'https://micopay-test.cloudflareaccess.com';
const RUN = Date.now().toString(36);

async function main() {
  if (!pool) throw new Error('Esta prueba necesita DATABASE_URL (PostgreSQL).');

  const subject = `datos-${RUN}`;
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
  const get = (url: string, token = 'ok') => app.inject({ method: 'GET', url: `/api/admin${url}`, headers: { [ACCESS_HEADER]: token } });

  const agent = (await db.getOne<{ id: string }>(
    `INSERT INTO users (username, provider_status) VALUES ($1, 'active') RETURNING id`, [`agente_${RUN}`],
  ))!.id;
  const client = (await db.getOne<{ id: string }>(
    `INSERT INTO users (username, stellar_address) VALUES ($1, $2) RETURNING id`,
    [`cliente_${RUN}`, `G${RUN.toUpperCase().padEnd(55, 'C')}`],
  ))!.id;
  const tradeId = (await db.getOne<{ id: string }>(
    `INSERT INTO trades (seller_id, buyer_id, flow, provider_id, amount_mxn, amount_stroops, secret_hash, status, network)
     VALUES ($1, $2, 'deposit', $1, 300, 156330869, $3, 'pending', 'testnet') RETURNING id`,
    [agent, client, randomUUID().replace(/-/g, '').padEnd(64, '0')],
  ))!.id;

  try {
    console.log('1. Sin identidad de Access no hay datos');
    strictEqual((await get('/trades', 'malo')).statusCode, 401);
    strictEqual((await get('/agents', 'malo')).statusCode, 401);
    console.log('   ✓ 401\n');

    console.log('2. /trades por red, con no-store');
    const list = await get('/trades?network=testnet');
    strictEqual(list.statusCode, 200);
    strictEqual(list.headers['cache-control'], 'no-store');
    const page = list.json();
    ok(page.items.some((t: any) => t.id === tradeId), 'la operación de testnet aparece en testnet');
    ok(!(await get('/trades?network=public')).json().items.some((t: any) => t.id === tradeId), 'y no en public');
    console.log('   ✓ 200\n');

    console.log('3. Parámetros malos → 400 con mensaje');
    for (const url of ['/trades?network=marte', '/trades?filter=todo', '/trades?cursor=basura', '/agents?network=marte', '/agents/map?network=x']) {
      const r = await get(url);
      strictEqual(r.statusCode, 400, url);
      ok(r.json().message, url);
    }
    console.log('   ✓ 400\n');

    console.log('4. Detalle con la red de la fila; inexistente → 404');
    const detail = await get(`/trades/${tradeId}`);
    strictEqual(detail.statusCode, 200);
    strictEqual(detail.json().network, 'testnet');
    strictEqual(detail.json().amount, '15.6330869');
    strictEqual((await get(`/trades/${randomUUID()}`)).statusCode, 404);
    strictEqual((await get('/trades/no-es-uuid')).statusCode, 404);
    console.log('   ✓ detalle\n');

    console.log('5. Agentes, mapa y veredicto');
    const agents = await get('/agents?network=testnet');
    strictEqual(agents.statusCode, 200);
    const mine = agents.json().items.find((a: any) => a.userId === agent);
    ok(mine, 'el agente aparece');
    strictEqual('lat' in mine, false, 'la lista no lleva coordenadas');
    strictEqual(agents.json().nextCursor, null);
    const map = await get('/agents/map?network=testnet');
    strictEqual(map.statusCode, 200);
    deepStrictEqual(
      Object.keys(map.json().find((a: any) => a.userId === agent)).filter((k) => k === 'lat' || k === 'lng'),
      ['lat', 'lng'],
    );
    const readiness = await get(`/agents/${agent}/readiness?network=testnet`);
    strictEqual(readiness.statusCode, 200);
    strictEqual(readiness.json().network, 'testnet');
    ok(['ready', 'blocked', 'unverifiable'].includes(readiness.json().verdict));
    strictEqual((await get(`/agents/${client}/readiness?network=testnet`)).statusCode, 404, 'quien no es agente');
    console.log('   ✓ agentes\n');

    console.log('6. Abrir agentes y mapa queda en la actividad (T13)');
    const activity = await db.getMany<{ action: string; network: string | null; entity_type: string | null; detail: Record<string, unknown> }>(
      `SELECT a.action, a.network, a.entity_type, a.detail
         FROM staff_activity a JOIN staff_members s ON s.id = a.staff_id
        WHERE s.subject = $1 AND a.action LIKE 'agents.%'
        ORDER BY a.created_at`,
      [subject],
    );
    deepStrictEqual(activity.map((a) => [a.action, a.network]), [['agents.viewed', 'testnet'], ['agents.map_viewed', 'testnet']],
      'un evento por apertura, con su red; los 400 no cuentan');
    for (const a of activity) {
      strictEqual(a.entity_type, null);
      deepStrictEqual(a.detail, {}, 'sin coordenadas, zona ni texto');
    }
    console.log('   ✓ actividad\n');

    console.log('🎉 Rutas de datos de la consola OK');
  } finally {
    await app.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
