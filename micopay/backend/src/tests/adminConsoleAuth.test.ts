/**
 * A4 · /api/admin con Cloudflare Access (Micopay/micopay-admin#5).
 *
 * Lo que fija este archivo:
 * - Sin JWT, JWT de otra aplicación, vencido, con firma inválida, de otro
 *   emisor o con otro algoritmo → 401.
 * - Un usuario de la app con su token normal no entra, ni en Authorization
 *   ni metido en la cabecera de Access.
 * - Operador dado de baja → 403 en la siguiente petición, con el mismo token.
 * - Alta solo con el correo: el primer acceso con ese correo guarda el
 *   `subject` y deja el evento `staff.linked`, una sola vez. Correo sin alta,
 *   operador dado de baja, otro emisor o un correo que ya tiene otro `subject`
 *   → 403, sin vincular nada.
 * - Si la consulta a staff_members falla, o no hay llaves/config → se niega.
 * - Rotación: un `kid` nuevo hace que se vuelvan a pedir las llaves.
 * - Cache-Control: no-store en todas las respuestas, errores incluidos.
 *
 * Corre con PostgreSQL real (staff_members) y llaves RSA de prueba; nunca
 * habla con Cloudflare.
 *
 *   DATABASE_URL=postgres://... npm run test:admin-console-auth
 */
import { strictEqual, ok, deepStrictEqual } from 'assert';
import {
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import Fastify from 'fastify';
import db, { pool } from '../db/schema.js';
import { addStaffMember, disableStaffMember, STAFF_LINKED } from '../services/staff.service.js';
import { createAccessVerifier, type AccessVerifierOptions } from '../lib/cfAccess.js';
import { adminConsoleRoutes, ACCESS_HEADER } from '../routes/adminConsole.js';

const TEAM = 'https://micopay-test.cloudflareaccess.com';
const AUD = 'aud-consola-micopay';
const RUN = Date.now().toString(36);

function rsaKey(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid, alg: 'RS256', use: 'sig' };
  return { kid, privateKey, jwk };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function signRs256(header: object, payload: object, key: KeyObject): string {
  const data = `${b64(header)}.${b64(payload)}`;
  return `${data}.${cryptoSign('sha256', Buffer.from(data), key).toString('base64url')}`;
}

function accessJwt(
  k: { kid: string; privateKey: KeyObject },
  sub: string,
  over: Record<string, unknown> = {},
): string {
  const t = now();
  return signRs256(
    { alg: 'RS256', kid: k.kid, typ: 'JWT' },
    { iss: TEAM, aud: [AUD], sub, email: `${sub}@micopay.com.mx`, iat: t, nbf: t, exp: t + 600, ...over },
    k.privateKey,
  );
}

const K1 = rsaKey('kid-1');
const K2 = rsaKey('kid-2'); // la llave "rotada"
const ATTACKER = rsaKey('kid-1'); // mismo kid, otra llave

let published: JsonWebKey[] = [K1.jwk];
let certsUp = true;
let certsCalls = 0;

async function buildApp(extra: Partial<AccessVerifierOptions> = {}) {
  const app = Fastify({ logger: false });
  const verifier = createAccessVerifier({
    teamDomain: TEAM,
    audience: AUD,
    minRefreshMs: -1,
    fetchJwks: async () => {
      certsCalls++;
      if (!certsUp) throw new Error('Cloudflare caído');
      return { keys: published };
    },
    ...extra,
  });
  await app.register(adminConsoleRoutes, { prefix: '/api/admin', verifier });
  await app.ready();
  return app;
}

type App = Awaited<ReturnType<typeof buildApp>>;

async function call(app: App, headers: Record<string, string> = {}, url = '/api/admin/me') {
  const res = await app.inject({ method: 'GET', url, headers });
  strictEqual(res.headers['cache-control'], 'no-store', `no-store en ${res.statusCode} ${url}`);
  const body = res.body ? JSON.parse(res.body) : null;
  if (res.statusCode >= 400) ok(typeof body?.message === 'string', 'error con { message }');
  return { status: res.statusCode, body };
}

const asAccess = (jwt: string) => ({ [ACCESS_HEADER]: jwt });

async function operador(tag: string) {
  const subject = `sub-${tag}-${RUN}`;
  const m = await addStaffMember({
    issuer: TEAM,
    subject,
    name: `Operador ${tag}`,
    email: `${tag}.${RUN}@micopay.com.mx`,
    requestedBy: 'test A4',
  });
  return { ...m, subject };
}

async function main() {
  if (!pool) throw new Error('Esta prueba necesita PostgreSQL real (DATABASE_URL).');
  console.log('A4 · /api/admin con Cloudflare Access\n');
  const app = await buildApp();
  const activo = await operador('activo');

  // ── Camino feliz ────────────────────────────────────────────────────────
  {
    const r = await call(app, asAccess(accessJwt(K1, activo.subject)));
    strictEqual(r.status, 200);
    deepStrictEqual(r.body, {
      id: activo.id,
      name: activo.name,
      email: activo.email,
      permissions: ['read', 'notes'],
      network: 'testnet', // la del proceso (STELLAR_NETWORK sin poner = TESTNET)
    });
    console.log('  ✓ operador activo con JWT válido → 200 con Me y la red del proceso');
  }

  // ── 401 ─────────────────────────────────────────────────────────────────
  {
    strictEqual((await call(app)).status, 401);
    strictEqual((await call(app, asAccess(''))).status, 401);
    strictEqual((await call(app, asAccess('no.es.jwt'))).status, 401);
    console.log('  ✓ sin JWT (o basura) → 401');

    const otraApp = accessJwt(K1, activo.subject, { aud: ['otra-aplicacion'] });
    strictEqual((await call(app, asAccess(otraApp))).status, 401);
    console.log('  ✓ JWT de otra aplicación (aud) → 401');

    const vencido = accessJwt(K1, activo.subject, { iat: now() - 7200, nbf: now() - 7200, exp: now() - 300 });
    strictEqual((await call(app, asAccess(vencido))).status, 401);
    const futuro = accessJwt(K1, activo.subject, { nbf: now() + 600 });
    strictEqual((await call(app, asAccess(futuro))).status, 401);
    console.log('  ✓ JWT vencido o que todavía no vale → 401');

    const falsificado = accessJwt(ATTACKER, activo.subject);
    strictEqual((await call(app, asAccess(falsificado))).status, 401);
    const valido = accessJwt(K1, activo.subject);
    const [h, , s] = valido.split('.');
    const payloadCambiado = b64({ iss: TEAM, aud: [AUD], sub: `otro-${RUN}`, exp: now() + 600 });
    strictEqual((await call(app, asAccess(`${h}.${payloadCambiado}.${s}`))).status, 401);
    console.log('  ✓ firma inválida (otra llave, o payload alterado) → 401');

    const otroEmisor = accessJwt(K1, activo.subject, { iss: 'https://atacante.cloudflareaccess.com' });
    strictEqual((await call(app, asAccess(otroEmisor))).status, 401);
    const none = `${b64({ alg: 'none', kid: 'kid-1' })}.${b64({ iss: TEAM, aud: [AUD], sub: activo.subject, exp: now() + 600 })}.`;
    strictEqual((await call(app, asAccess(none))).status, 401);
    console.log('  ✓ otro emisor o alg none → 401');
  }

  // ── Token de la app ─────────────────────────────────────────────────────
  {
    // Así firma la app sus tokens: HS256 con su secreto (@fastify/jwt).
    const hd = b64({ alg: 'HS256', typ: 'JWT' });
    const pl = b64({ id: activo.id, iss: TEAM, aud: [AUD], sub: activo.subject, exp: now() + 600 });
    const appToken = `${hd}.${pl}.${createHmac('sha256', 'secreto-de-la-app').update(`${hd}.${pl}`).digest('base64url')}`;
    strictEqual((await call(app, { authorization: `Bearer ${appToken}` })).status, 401);
    strictEqual((await call(app, asAccess(appToken))).status, 401);
    // Ni con un JWT de Access válido sirve de algo mandar además el de la app:
    // la identidad sale solo de Access.
    const desconocido = accessJwt(K1, `no-operador-${RUN}`);
    strictEqual(
      (await call(app, { ...asAccess(desconocido), authorization: `Bearer ${appToken}` })).status,
      403,
    );
    console.log('  ✓ el token normal de la app no entra (ni en Authorization ni en la cabecera de Access)');
  }

  // ── 403 ─────────────────────────────────────────────────────────────────
  {
    const sinRegistro = accessJwt(K1, `no-operador-${RUN}`);
    strictEqual((await call(app, asAccess(sinRegistro))).status, 403);
    console.log('  ✓ identidad válida que no es operador → 403');

    const baja = await operador('baja');
    const token = accessJwt(K1, baja.subject);
    strictEqual((await call(app, asAccess(token))).status, 200, 'antes de la baja entra');
    await disableStaffMember({ email: baja.email, requestedBy: 'test A4' });
    strictEqual((await call(app, asAccess(token))).status, 403, 'después de la baja, mismo token → 403');
    console.log('  ✓ operador dado de baja → 403 en la siguiente petición, con el mismo token');
  }

  // ── Vínculo en el primer acceso (alta solo con el correo) ───────────────
  {
    const subjectOf = async (id: string) =>
      (await db.getOne<{ subject: string | null }>('SELECT subject FROM staff_members WHERE id = $1', [id]))?.subject;
    const linkedEvents = async (id: string) =>
      Number(
        (await db.getOne<{ n: string }>(
          'SELECT COUNT(*)::text AS n FROM staff_activity WHERE staff_id = $1 AND action = $2',
          [id, STAFF_LINKED],
        ))?.n,
      );
    const pendiente = (tag: string, issuer = TEAM) =>
      addStaffMember({ issuer, name: `Operador ${tag}`, email: `${tag}.${RUN}@micopay.com.mx`, requestedBy: 'test A4' });

    // Correo correcto: entra, queda vinculado y deja un solo evento.
    const nuevo = await pendiente('nuevo');
    const subNuevo = `sub-nuevo-${RUN}`;
    // Mayúsculas en el token: el correo se compara sin ellas.
    const tokenNuevo = accessJwt(K1, subNuevo, { email: nuevo.email.toUpperCase() });
    const r = await call(app, asAccess(tokenNuevo));
    strictEqual(r.status, 200, 'el primer acceso con el correo dado de alta entra');
    strictEqual(r.body.id, nuevo.id, 'como ese operador');
    strictEqual(await subjectOf(nuevo.id), subNuevo, 'y su subject queda guardado');
    strictEqual((await call(app, asAccess(tokenNuevo))).status, 200, 'la siguiente petición entra por el subject');
    strictEqual(await linkedEvents(nuevo.id), 1, 'un solo evento de vínculo');
    console.log('  ✓ alta por correo: el primer acceso vincula el subject y deja un solo evento');

    // Dos peticiones del primer acceso a la vez: las dos entran, un vínculo.
    const doble = await pendiente('doble');
    const tokenDoble = accessJwt(K1, `sub-doble-${RUN}`, { email: doble.email });
    const both = await Promise.all([call(app, asAccess(tokenDoble)), call(app, asAccess(tokenDoble))]);
    deepStrictEqual(both.map((x) => x.status), [200, 200], 'las dos peticiones simultáneas entran');
    strictEqual(await linkedEvents(doble.id), 1, 'y se vincula una sola vez');
    console.log('  ✓ dos peticiones simultáneas del primer acceso: entran las dos, un solo vínculo');

    // Correo sin alta.
    const nadie = accessJwt(K1, `sub-nadie-${RUN}`, { email: `nadie.${RUN}@micopay.com.mx` });
    strictEqual((await call(app, asAccess(nadie))).status, 403);
    const creados = await db.getOne<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM staff_members WHERE subject = $1 OR lower(email) = $2`,
      [`sub-nadie-${RUN}`, `nadie.${RUN}@micopay.com.mx`],
    );
    strictEqual(creados?.n, '0', 'no crea ni vincula nada');
    console.log('  ✓ correo sin alta → 403, sin crear nada');

    // Operador dado de baja antes de su primer acceso.
    const baja = await pendiente('baja-pendiente');
    await disableStaffMember({ email: baja.email, requestedBy: 'test A4' });
    strictEqual((await call(app, asAccess(accessJwt(K1, `sub-baja-pendiente-${RUN}`, { email: baja.email })))).status, 403);
    strictEqual(await subjectOf(baja.id), null, 'el dado de baja no se vincula');
    console.log('  ✓ operador dado de baja antes de entrar → 403, sin vincular');

    // Pendiente de otro emisor (otro equipo de Access) con el mismo correo.
    const otroEquipo = await pendiente('otro-equipo', 'https://otro-equipo.cloudflareaccess.com');
    strictEqual((await call(app, asAccess(accessJwt(K1, `sub-otro-equipo-${RUN}`, { email: otroEquipo.email })))).status, 403);
    strictEqual(await subjectOf(otroEquipo.id), null, 'no se vincula con otro emisor');
    console.log('  ✓ pendiente de otro emisor → 403, sin vincular');

    // Correo que ya tiene otro subject: no se reasigna.
    const intruso = accessJwt(K1, `sub-intruso-${RUN}`, { email: activo.email });
    strictEqual((await call(app, asAccess(intruso))).status, 403);
    strictEqual(await subjectOf(activo.id), activo.subject, 'el subject del operador no cambia');
    strictEqual((await call(app, asAccess(accessJwt(K1, activo.subject)))).status, 200, 'y él sigue entrando');
    strictEqual((await call(app, asAccess(accessJwt(K1, subNuevo, { email: activo.email })))).status, 200,
      'un subject ya vinculado entra por su subject, sin importar el correo del token');
    strictEqual(await subjectOf(nuevo.id), subNuevo);
    console.log('  ✓ correo que ya tiene otro subject → 403, nunca se reasigna');
  }

  // ── Fallos de infraestructura: se niega ─────────────────────────────────
  {
    const token = accessJwt(K1, activo.subject);
    await db.execute('ALTER TABLE staff_members RENAME TO staff_members_a4_tmp');
    try {
      strictEqual((await call(app, asAccess(token))).status, 503);
    } finally {
      await db.execute('ALTER TABLE staff_members_a4_tmp RENAME TO staff_members');
    }
    strictEqual((await call(app, asAccess(token))).status, 200, 'vuelve cuando vuelve la base');
    console.log('  ✓ si la consulta a staff_members falla → se niega (503), no se deja pasar');

    const sinConfig = await buildApp({ teamDomain: '', audience: '' });
    strictEqual((await call(sinConfig, asAccess(token))).status, 503);
    await sinConfig.close();

    certsUp = false;
    const sinLlaves = await buildApp();
    strictEqual((await call(sinLlaves, asAccess(token))).status, 503);
    await sinLlaves.close();
    certsUp = true;
    console.log('  ✓ sin CF_ACCESS_* o sin llaves de Cloudflare → se niega (503)');
  }

  // ── Rotación de llaves ──────────────────────────────────────────────────
  {
    const antes = certsCalls;
    const conNueva = accessJwt(K2, activo.subject);
    strictEqual((await call(app, asAccess(conNueva))).status, 401, 'kid-2 aún no publicado');
    published = [K1.jwk, K2.jwk];
    strictEqual((await call(app, asAccess(conNueva))).status, 200, 'tras rotar, kid-2 entra');
    ok(certsCalls > antes, 'volvió a pedir las llaves');
    published = [K2.jwk];
    const fresh = await buildApp();
    strictEqual((await call(fresh, asAccess(accessJwt(K1, activo.subject)))).status, 401, 'kid-1 retirada ya no entra');
    await fresh.close();
    console.log('  ✓ rotación: un kid nuevo vuelve a pedir las llaves; una llave retirada deja de valer');
    published = [K1.jwk];
  }

  // ── Cloudflare caído con llaves vencidas en caché ───────────────────────
  {
    // Llaves siempre "viejas" (TTL negativo): cada petición querría refrescar.
    published = [K1.jwk];
    const conCache = await buildApp({ jwksTtlMs: -1 });
    strictEqual((await call(conCache, asAccess(accessJwt(K1, activo.subject)))).status, 200, 'carga las llaves');

    certsUp = false;
    strictEqual(
      (await call(conCache, asAccess(accessJwt(K1, activo.subject)))).status,
      200,
      'con Cloudflare caído, la llave en caché sigue valiendo',
    );
    strictEqual(
      (await call(conCache, asAccess(accessJwt(K2, activo.subject)))).status,
      503,
      'kid que no está en caché y Cloudflare caído → 503, no 401',
    );
    await conCache.close();

    // Con caída, no se le pregunta a Cloudflare en cada petición.
    certsUp = true;
    const throttled = await buildApp({ jwksTtlMs: -1, minRefreshMs: 60_000 });
    strictEqual((await call(throttled, asAccess(accessJwt(K1, activo.subject)))).status, 200);
    certsUp = false;
    const antes = certsCalls;
    for (let i = 0; i < 5; i++) {
      strictEqual((await call(throttled, asAccess(accessJwt(K1, activo.subject)))).status, 200);
      strictEqual((await call(throttled, asAccess(accessJwt(K2, activo.subject)))).status, 503);
    }
    strictEqual(certsCalls, antes, 'durante la caída no hubo más pedidos de llaves (intervalo mínimo)');
    await throttled.close();
    certsUp = true;
    console.log('  ✓ Cloudflare caído: la caché sigue valiendo, un kid desconocido da 503, y no se reintenta en cada petición');
  }

  // ── kid vacío ───────────────────────────────────────────────────────────
  {
    const fresh = await buildApp();
    const antes = certsCalls;
    const sinKid = signRs256(
      { alg: 'RS256', kid: '', typ: 'JWT' },
      { iss: TEAM, aud: [AUD], sub: activo.subject, exp: now() + 600 },
      K1.privateKey,
    );
    strictEqual((await call(fresh, asAccess(sinKid))).status, 401);
    strictEqual(certsCalls, antes, 'un kid vacío ni siquiera pide las llaves');
    await fresh.close();
    console.log('  ✓ kid vacío → 401 sin pedir llaves');
  }

  // ── Rutas desconocidas ──────────────────────────────────────────────────
  {
    strictEqual((await call(app, {}, '/api/admin/no-existe')).status, 401, 'sin JWT ni se confirma la ruta');
    strictEqual((await call(app, asAccess(accessJwt(K1, activo.subject)), '/api/admin/no-existe')).status, 404);
    console.log('  ✓ ruta inexistente: 401 sin identidad, 404 con ella (siempre no-store)');
  }

  await app.close();
  console.log('\nAll A4 admin console auth tests passed.\n');
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  await pool?.end().catch(() => {});
  process.exit(1);
});
