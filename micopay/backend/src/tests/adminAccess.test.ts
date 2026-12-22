/**
 * Acceso a /admin/*: solo la sesión de una cuenta admin activa.
 *
 * Lo que fija este archivo:
 * - Ninguna ruta /admin/* acepta una llave compartida, ni en `x-admin-api-key`
 *   ni como `Authorization: Bearer`, aunque ADMIN_API_KEY siga en el entorno.
 *   Se prueba ruta por ruta, lecturas incluidas, y que el handler no corrió.
 * - Una cuenta admin suspendida, borrada o bloqueada recibe 403 con un token
 *   vigente; un token revocado recibe 401.
 * - `is_admin` sale de la base, no del token.
 * - Las acciones quedan a nombre de la cuenta que las hizo, no de 'admin'.
 *
 * Corre contra PostgreSQL real (users, revoked_tokens, platform_risk_events).
 *
 *   DATABASE_URL=postgres://... npm run test:admin-access
 */
import { strictEqual, ok } from 'assert';
import { randomUUID } from 'crypto';
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import db, { pool } from '../db/schema.js';
import { config } from '../config.js';
import { adminRoutes } from '../routes/admin.js';
import { revokeToken } from '../services/tokenRevocation.service.js';
import { AppError } from '../utils/errors.js';

const SHARED_KEY = `llave-compartida-${randomUUID()}`;
const RUN = randomUUID().slice(0, 8);

// Todas las rutas del plugin /admin. Si se agrega una, va aquí.
const ROUTES: Array<{ method: 'GET' | 'POST' | 'DELETE'; url: (victim: string) => string; body?: object }> = [
  { method: 'GET', url: () => '/admin/disputes' },
  { method: 'POST', url: () => `/admin/disputes/${randomUUID()}/resolve`, body: { resolution: 'x', outcome: 'refund_buyer' } },
  { method: 'POST', url: (v) => `/admin/users/${v}/suspend`, body: { reason: 'prueba' } },
  { method: 'GET', url: () => `/admin/users/by-username/nadie_${RUN}` },
  { method: 'DELETE', url: (v) => `/admin/users/${v}/suspend` },
  { method: 'GET', url: () => '/admin/analytics/overview' },
  { method: 'GET', url: () => '/admin/kyc/audit' },
  { method: 'GET', url: () => '/admin/compliance/alerts' },
  { method: 'GET', url: () => '/admin/compliance/filings' },
  { method: 'POST', url: () => '/admin/compliance/filings/trigger', body: {} },
];

async function seedUser(tag: string, fields: Record<string, unknown> = {}): Promise<string> {
  const cols = ['username', 'stellar_address', ...Object.keys(fields)];
  const vals = [`${tag}_${RUN}`, `G${tag.toUpperCase()}${RUN}`.padEnd(56, 'X'), ...Object.values(fields)];
  const row = await db.getOne<{ id: string }>(
    `INSERT INTO users (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    vals,
  );
  return row!.id;
}

async function isPaused(userId: string): Promise<boolean> {
  const r = await db.getOne<{ is_suspended: boolean | null }>('SELECT is_suspended FROM users WHERE id = $1', [userId]);
  return !!r?.is_suspended;
}

async function main() {
  if (!pool) throw new Error('Esta prueba necesita PostgreSQL real (DATABASE_URL).');

  // La variable sigue en el entorno, como en un despliegue que no la borró:
  // aun así nada debe aceptarla.
  process.env.ADMIN_API_KEY = SHARED_KEY;
  Object.assign(config as any, { adminApiKey: SHARED_KEY });

  const app = Fastify({ logger: false });
  await app.register(fastifyJwt, { secret: config.jwtSecret });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AppError) return reply.status(error.httpStatus).send({ code: error.code });
    return reply.status((error as any).statusCode ?? 500).send({ message: error.message });
  });
  await app.register(adminRoutes);
  await app.ready();

  const sign = (id: string, extra: Record<string, unknown> = {}) =>
    app.jwt.sign({ id, stellar_address: 'G...', ...extra });

  const admin = await seedUser('admin', { is_admin: true });
  const victim = await seedUser('victima');
  const call = (route: (typeof ROUTES)[number], headers: Record<string, string>) =>
    app.inject({ method: route.method, url: route.url(victim), headers, payload: route.body });

  console.log('Acceso a /admin/*\n');

  // ── La llave no abre ninguna ruta ──────────────────────────────────────
  for (const route of ROUTES) {
    for (const headers of [
      { 'x-admin-api-key': SHARED_KEY },
      { authorization: `Bearer ${SHARED_KEY}` },
    ]) {
      const res = await call(route, headers);
      strictEqual(res.statusCode, 401, `${route.method} ${route.url(victim)} con la llave → 401`);
    }
  }
  strictEqual(await isPaused(victim), false, 'con la llave no se suspendió a nadie');
  console.log(`  ✓ la llave compartida no abre ninguna de las ${ROUTES.length} rutas (lecturas incluidas), en ninguna cabecera`);

  // ── Sin sesión ─────────────────────────────────────────────────────────
  for (const route of ROUTES) {
    strictEqual((await call(route, {})).statusCode, 401, `${route.method} sin token → 401`);
  }
  console.log('  ✓ sin token → 401 en todas las rutas');

  // ── Cuentas admin que ya no deben entrar ───────────────────────────────
  const cases: Array<[string, Record<string, unknown>]> = [
    ['suspendida', { is_admin: true, is_suspended: true }],
    ['borrada', { is_admin: true, deleted_at: new Date().toISOString() }],
    ['bloqueada', { is_admin: true, is_banned: true }],
  ];
  for (const [label, fields] of cases) {
    const id = await seedUser(`admin_${label}`, fields);
    const token = sign(id, { is_admin: true });
    for (const route of ROUTES) {
      const res = await call(route, { authorization: `Bearer ${token}` });
      strictEqual(res.statusCode, 403, `admin ${label}: ${route.method} ${route.url(victim)} → 403`);
    }
    console.log(`  ✓ cuenta admin ${label} con token vigente → 403 en todas las rutas`);
  }
  strictEqual(await isPaused(victim), false, 'ninguna cuenta inactiva suspendió a nadie');

  // ── is_admin sale de la base ───────────────────────────────────────────
  {
    const normal = await seedUser('normal');
    const token = sign(normal, { is_admin: true }); // el token miente
    for (const route of ROUTES) {
      strictEqual((await call(route, { authorization: `Bearer ${token}` })).statusCode, 403);
    }
    console.log('  ✓ cuenta sin is_admin en la base → 403, aunque el token diga is_admin');
  }

  // ── Token revocado ─────────────────────────────────────────────────────
  {
    const jti = randomUUID();
    const token = sign(admin, { jti });
    strictEqual((await call(ROUTES[0], { authorization: `Bearer ${token}` })).statusCode, 200, 'antes de revocar entra');
    await revokeToken(jti, admin, new Date(Date.now() + 3600_000));
    strictEqual((await call(ROUTES[0], { authorization: `Bearer ${token}` })).statusCode, 401, 'revocado → 401');
    console.log('  ✓ token revocado (logout) → 401');
  }

  // ── Admin activo, y las acciones quedan a su nombre ───────────────────
  {
    const token = sign(admin);
    const auth = { authorization: `Bearer ${token}` };
    for (const route of ROUTES) {
      const res = await call(route, auth);
      ok(![401, 403].includes(res.statusCode), `admin activo pasa el acceso en ${route.method} ${route.url(victim)} (${res.statusCode})`);
    }
    // La ruta de suspender corrió arriba: quedó a nombre del admin.
    const ev = await db.getOne<{ actor_user_id: string | null }>(
      `SELECT actor_user_id FROM platform_risk_events
        WHERE action = 'admin.user.suspended' AND entity_id = $1
        ORDER BY created_at DESC LIMIT 1`,
      [victim],
    );
    strictEqual(ev?.actor_user_id, admin, 'la suspensión queda a nombre de la cuenta admin');
    console.log('  ✓ admin activo pasa en todas las rutas, y la suspensión queda a su nombre');
  }

  await app.close();
  console.log('\nAll admin access tests passed.\n');
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
