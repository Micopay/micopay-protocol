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
 * - Suspender, reactivar y el informe manual guardan el cambio y su evento de
 *   auditoría juntos: si el evento falla, nada cambia (T2b).
 *
 * Corre contra PostgreSQL real (users, revoked_tokens, platform_risk_events).
 *
 *   DATABASE_URL=postgres://... npm run test:admin-access
 */
import { strictEqual, rejects } from 'assert';
import { randomUUID } from 'crypto';
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import db, { pool } from '../db/schema.js';
import { config } from '../config.js';
import { adminRoutes } from '../routes/admin.js';
import { revokeToken } from '../services/tokenRevocation.service.js';
import { AppError } from '../utils/errors.js';
import { pauseUser } from '../services/abuse.service.js';

const SHARED_KEY = `llave-compartida-${randomUUID()}`;
const RUN = randomUUID().slice(0, 8);

// Todas las rutas del plugin /admin. Si se agrega una, va aquí, con lo que
// responde a un admin activo: un 500 no cuenta como «pasó el acceso».
// El backend de la prueba es testnet (ver main): el informe manual da 409.
const ROUTES: Array<{ method: 'GET' | 'POST' | 'DELETE'; url: (victim: string) => string; body?: object; expect: number }> = [
  { method: 'GET', url: () => '/admin/disputes', expect: 200 },
  { method: 'POST', url: () => `/admin/disputes/${randomUUID()}/resolve`, body: { resolution: 'x', outcome: 'refund_buyer' }, expect: 503 },
  { method: 'POST', url: (v) => `/admin/users/${v}/suspend`, body: { reason: 'prueba' }, expect: 200 },
  { method: 'GET', url: () => `/admin/users/by-username/nadie_${RUN}`, expect: 404 },
  { method: 'DELETE', url: (v) => `/admin/users/${v}/suspend`, expect: 200 },
  { method: 'GET', url: () => '/admin/analytics/overview', expect: 200 },
  { method: 'GET', url: () => '/admin/kyc/audit', expect: 200 },
  { method: 'GET', url: () => '/admin/compliance/alerts', expect: 200 },
  { method: 'GET', url: () => '/admin/compliance/filings', expect: 200 },
  { method: 'POST', url: () => '/admin/compliance/filings/trigger', body: { year: 2026, month: 11 }, expect: 409 },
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

type Signer = (id: string, extra?: Record<string, unknown>) => string;

/**
 * T2b: el cambio y su evento en una transacción. Un trigger de la prueba hace
 * fallar el INSERT del evento elegido; entonces la cuenta o el informe no
 * deben cambiar, ni quedar un evento suelto.
 */
async function testChangeAndAuditTogether(app: ReturnType<typeof Fastify>, admin: string, sign: Signer) {
  const auth = { authorization: `Bearer ${sign(admin)}` };
  const failTable = `test_audit_fail_${RUN}`;
  await db.execute(`CREATE TABLE ${failTable} (action TEXT NOT NULL, entity_id TEXT)`);
  await db.execute(
    `CREATE FUNCTION ${failTable}_fn() RETURNS trigger LANGUAGE plpgsql AS $$
     BEGIN
       IF EXISTS (SELECT 1 FROM ${failTable} f
                   WHERE f.action = NEW.action AND (f.entity_id IS NULL OR f.entity_id = NEW.entity_id)) THEN
         RAISE EXCEPTION 'fallo de auditoría forzado por la prueba';
       END IF;
       RETURN NEW;
     END $$`,
  );
  await db.execute(
    `CREATE TRIGGER ${failTable}_trg BEFORE INSERT ON platform_risk_events
     FOR EACH ROW EXECUTE FUNCTION ${failTable}_fn()`,
  );
  const failNext = (action: string, entityId: string | null) =>
    db.execute(`INSERT INTO ${failTable} (action, entity_id) VALUES ($1, $2)`, [action, entityId]);
  const events = (action: string, entityId: string) =>
    db.getMany<{ actor_user_id: string | null; details: Record<string, unknown> }>(
      `SELECT actor_user_id, details FROM platform_risk_events WHERE action = $1 AND entity_id = $2`,
      [action, entityId],
    );
  const account = (id: string) =>
    db.getOne<{ is_suspended: boolean | null; suspension_reason: string | null; availability: string | null }>(
      'SELECT is_suspended, suspension_reason, availability FROM users WHERE id = $1',
      [id],
    );

  const originalNetwork = config.stellarNetwork;
  try {
    // ── Suspender ──────────────────────────────────────────────────────────
    const target = await seedUser('t2b_suspender', { availability: 'available' });
    await failNext('admin.user.suspended', target);
    const failed = await app.inject({ method: 'POST', url: `/admin/users/${target}/suspend`, headers: auth, payload: { reason: 'falla' } });
    strictEqual(failed.statusCode, 500, 'si la auditoría falla, la suspensión falla');
    const untouched = await account(target);
    strictEqual(untouched?.is_suspended ?? false, false, 'la cuenta no quedó suspendida');
    strictEqual(untouched?.suspension_reason, null, 'sin motivo de suspensión');
    strictEqual(untouched?.availability, 'available', 'sigue disponible');
    strictEqual((await events('admin.user.suspended', target)).length, 0, 'sin evento suelto');
    await db.execute(`DELETE FROM ${failTable}`);

    const suspended = await app.inject({ method: 'POST', url: `/admin/users/${target}/suspend`, headers: auth, payload: { reason: 'ahora sí' } });
    strictEqual(suspended.statusCode, 200);
    strictEqual((await account(target))?.is_suspended, true);
    const suspendedEvents = await events('admin.user.suspended', target);
    strictEqual(suspendedEvents.length, 1, 'un evento por cambio');
    strictEqual(suspendedEvents[0].actor_user_id, admin);
    strictEqual(suspendedEvents[0].details.source, 'operator');
    console.log('  ✓ suspender: si la auditoría falla nada cambia; si no, un evento a nombre del operador');

    // ── Reactivar ──────────────────────────────────────────────────────────
    await failNext('admin.user.unsuspended', target);
    const failedUnpause = await app.inject({ method: 'DELETE', url: `/admin/users/${target}/suspend`, headers: auth });
    strictEqual(failedUnpause.statusCode, 500, 'si la auditoría falla, la reactivación falla');
    const stillSuspended = await account(target);
    strictEqual(stillSuspended?.is_suspended, true, 'sigue suspendida');
    strictEqual(stillSuspended?.suspension_reason, 'ahora sí', 'conserva su motivo');
    strictEqual((await events('admin.user.unsuspended', target)).length, 0, 'sin evento suelto');
    await db.execute(`DELETE FROM ${failTable}`);

    const reactivatedRes = await app.inject({ method: 'DELETE', url: `/admin/users/${target}/suspend`, headers: auth });
    strictEqual(reactivatedRes.statusCode, 200);
    const reactivated = await account(target);
    strictEqual(reactivated?.is_suspended, false);
    strictEqual(reactivated?.availability, 'paused', 'reactivar no la vuelve a publicar');
    const unsuspendedEvents = await events('admin.user.unsuspended', target);
    strictEqual(unsuspendedEvents.length, 1);
    strictEqual(unsuspendedEvents[0].actor_user_id, admin);
    console.log('  ✓ reactivar: igual, y la cuenta vuelve en pausa');

    // ── Pausa automática y cuenta inexistente ──────────────────────────────
    const autoPaused = await seedUser('t2b_auto');
    await pauseUser(autoPaused, 'auto_pause_excessive_cancellations', null);
    const autoEvents = await events('admin.user.suspended', autoPaused);
    strictEqual(autoEvents.length, 1);
    strictEqual(autoEvents[0].actor_user_id, null, 'la pausa automática no se atribuye a una persona');
    strictEqual(autoEvents[0].details.source, 'automatic');
    const ghost = randomUUID();
    await rejects(pauseUser(ghost, 'x', admin), (e: any) => e?.code === 'USER_NOT_FOUND');
    strictEqual((await events('admin.user.suspended', ghost)).length, 0, 'sin evento para una cuenta que no existe');
    console.log('  ✓ la pausa automática queda sin persona; una cuenta inexistente no deja evento');

    // ── Informe manual (solo mainnet) ──────────────────────────────────────
    Object.assign(config as any, { stellarNetwork: 'PUBLIC' });
    const invalid = await app.inject({ method: 'POST', url: '/admin/compliance/filings/trigger', headers: auth, payload: {} });
    strictEqual(invalid.statusCode, 400, 'sin año ni mes es un error de validación, no un 500');
    strictEqual(invalid.json().code, 'INVALID_FILING_PERIOD');

    // Un periodo que nadie más usa: el índice único es por red y periodo.
    const year = 3000 + Math.floor(Math.random() * 5000);
    const periodStart = new Date(Date.UTC(year, 0, 1)).toISOString();
    const filingsFor = () =>
      db.getMany<{ id: string }>(
        `SELECT id::text AS id FROM compliance_filings_net WHERE period_start = $1 AND filing_type = 'monthly_sat'`,
        [periodStart],
      );
    await failNext('admin.compliance.filing_generated', null);
    const failedFiling = await app.inject({ method: 'POST', url: '/admin/compliance/filings/trigger', headers: auth, payload: { year, month: 1 } });
    strictEqual(failedFiling.statusCode, 500, 'si la auditoría falla, no hay informe');
    strictEqual((await filingsFor()).length, 0, 'ningún informe nuevo');
    await db.execute(`DELETE FROM ${failTable}`);

    const filingRes = await app.inject({ method: 'POST', url: '/admin/compliance/filings/trigger', headers: auth, payload: { year, month: 1 } });
    strictEqual(filingRes.statusCode, 200);
    const filings = await filingsFor();
    strictEqual(filings.length, 1);
    const filingEvents = await events('admin.compliance.filing_generated', filings[0].id);
    strictEqual(filingEvents.length, 1, 'un evento por informe');
    strictEqual(filingEvents[0].actor_user_id, admin, 'el informe manual queda a nombre del operador');
    console.log('  ✓ informe manual: 400 sin periodo; si la auditoría falla no hay informe; si no, uno con su operador');
  } finally {
    Object.assign(config as any, { stellarNetwork: originalNetwork });
    await db.execute(`DROP TRIGGER IF EXISTS ${failTable}_trg ON platform_risk_events`);
    await db.execute(`DROP FUNCTION IF EXISTS ${failTable}_fn()`);
    await db.execute(`DROP TABLE IF EXISTS ${failTable}`);
  }
}

async function main() {
  if (!pool) throw new Error('Esta prueba necesita PostgreSQL real (DATABASE_URL).');

  // La variable sigue en el entorno, como en un despliegue que no la borró:
  // aun así nada debe aceptarla.
  process.env.ADMIN_API_KEY = SHARED_KEY;
  Object.assign(config as any, { adminApiKey: SHARED_KEY, stellarNetwork: 'TESTNET' });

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
      strictEqual(res.statusCode, route.expect, `admin activo en ${route.method} ${route.url(victim)}`);
    }
    // La ruta de suspender corrió arriba: quedó a nombre del admin.
    const ev = await db.getOne<{ actor_user_id: string | null }>(
      `SELECT actor_user_id FROM platform_risk_events
        WHERE action = 'admin.user.suspended' AND entity_id = $1
        ORDER BY created_at DESC LIMIT 1`,
      [victim],
    );
    strictEqual(ev?.actor_user_id, admin, 'la suspensión queda a nombre de la cuenta admin');
    console.log('  ✓ admin activo recibe la respuesta esperada en cada ruta, y la suspensión queda a su nombre');
  }

  await testChangeAndAuditTogether(app, admin, sign);

  await app.close();
  console.log('\nAll admin access tests passed.\n');
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
