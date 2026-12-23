/**
 * Fase 2 de testnet · lo que deja a testnet correr junto a mainnet sin tocarlo.
 *
 * 1. El host de testnet se pasa al contenedor de al lado; cualquier otro host
 *    es de mainnet. Si testnet no responde, 503: nunca cae a mainnet (H11).
 * 2. En producción, un backend con la base o el login de la otra red no
 *    arranca (§2.2.6).
 * 3. Testnet no genera informes al SAT, ni con la ruta manual (§2.6).
 * 4. Mainnet no espera a testnet: tope de peticiones en curso, plazo total y
 *    respuesta cortada sin completar (revisión de Codex, fase 2).
 * 5. El perfil no lleva material secreto.
 * 6. Una sola app con selector de red (plan §6.5): el mismo token recibe avisos
 *    de los dos backends. Los de testnet se distinguen, y un token que falla no
 *    borra el que la app guardó mientras tanto (Codex §10.11).
 */
import { strictEqual, ok, rejects } from "assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { config } from "../config.js";
import { createTestnetProxy, forwardable } from "../testnetProxy.js";
import fastifyJwt from "@fastify/jwt";
import db from "../db/schema.js";
import { userRoutes } from "../routes/users.js";
import { assertDbForNetwork, expectedDbLogin, expectedDbName } from "../db/networkLogin.js";
import { adminRoutes } from "../routes/admin.js";
import { AppError } from "../utils/errors.js";
import { setMessagingForTests, sendTradeUpdateNotification } from "../services/push.service.js";

const TESTNET_HOST = "api-testnet.micopay.app";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Petición al frente con el Host que mande el ALB. */
function send(port: number, host: string, opts: { method?: string; path?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/", headers: { host, ...opts.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on("close", () => { if (!res.complete) reject(new Error("respuesta cortada")); });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function testProxyRoutesByHost() {
  // Testnet de mentira: devuelve lo que recibió.
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(201, { "content-type": "application/json", "x-red": "testnet" });
      res.end(JSON.stringify({ method: req.method, url: req.url, host: req.headers.host, xff: req.headers["x-forwarded-for"], body }));
    });
  });
  const upstreamPort = await listen(upstream);

  const handleTestnet = createTestnetProxy({ host: TESTNET_HOST, upstream: `http://127.0.0.1:${upstreamPort}` });
  const front = http.createServer((req, res) => {
    if (handleTestnet(req, res)) return;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("mainnet");
  });
  const port = await listen(front);

  try {
    const t = await send(port, TESTNET_HOST, {
      method: "POST",
      path: "/trades?x=1",
      body: '{"monto":100}',
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
    });
    strictEqual(t.status, 201, "el estado de testnet llega tal cual");
    strictEqual(t.headers["x-red"], "testnet");
    const seen = JSON.parse(t.body);
    strictEqual(seen.method, "POST");
    strictEqual(seen.url, "/trades?x=1", "ruta y query sin cambios");
    strictEqual(seen.body, '{"monto":100}', "el cuerpo pasa sin leerse");
    strictEqual(seen.host, TESTNET_HOST, "testnet ve su propio host");
    strictEqual(seen.xff, "203.0.113.7", "la IP del cliente que puso el ALB no cambia");
    console.log("  ✓ el host de testnet llega al contenedor de testnet sin cambios");

    strictEqual((await send(port, `${TESTNET_HOST}:443`)).status, 201);
    strictEqual((await send(port, "API-TESTNET.micopay.app")).status, 201);
    console.log("  ✓ el host se reconoce con puerto y sin importar mayúsculas");

    const m = await send(port, "api.micopay.app", { path: "/health" });
    strictEqual(m.body, "mainnet", "mainnet no pasa por testnet");
    strictEqual((await send(port, "api-testnet.micopay.app.evil.com")).body, "mainnet");
    console.log("  ✓ cualquier otro host es de mainnet");

    await close(upstream);
    const down = await send(port, TESTNET_HOST, { path: "/health" });
    strictEqual(down.status, 503, "testnet caído responde 503");
    strictEqual(JSON.parse(down.body).code, "TESTNET_UNAVAILABLE");
    ok(!down.body.includes("mainnet"), "nunca cae a mainnet");
    strictEqual((await send(port, "api.micopay.app")).body, "mainnet", "mainnet sigue sirviendo");
    console.log("  ✓ con testnet caído: 503 en su host y mainnet sin cambios");
  } finally {
    await close(front);
    if (upstream.listening) await close(upstream);
  }
}

async function testProxyNeverWaitsForTestnet() {
  // Testnet colgado: acepta y no contesta nunca.
  const hung: http.ServerResponse[] = [];
  const upstream = http.createServer((_req, res) => { hung.push(res); });
  const upstreamPort = await listen(upstream);
  const handleTestnet = createTestnetProxy({
    host: TESTNET_HOST, upstream: `http://127.0.0.1:${upstreamPort}`, maxInFlight: 1, deadlineMs: 300,
  });
  const front = http.createServer((req, res) => {
    if (!handleTestnet(req, res)) res.end("mainnet");
  });
  const port = await listen(front);
  try {
    const first = send(port, TESTNET_HOST);
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    const second = await send(port, TESTNET_HOST);
    strictEqual(second.status, 503, "con el tope lleno, 503 sin esperar");
    ok(Date.now() - t0 < 200, "sin cola");
    strictEqual((await send(port, "api.micopay.app")).body, "mainnet", "mainnet atiende mientras testnet cuelga");
    strictEqual((await first).status, 503, "el plazo total corta la petición colgada");
    hung.forEach((r) => r.destroy());
    console.log("  ✓ testnet colgado: tope sin cola, plazo total y mainnet sin esperar");

    // Respuesta cortada a la mitad: el cliente ve el corte, no un 200 completo.
    const partial = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write('{"a":');
      setTimeout(() => res.socket?.destroy(), 20);
    });
    const partialPort = await listen(partial);
    const p2 = createTestnetProxy({ host: TESTNET_HOST, upstream: `http://127.0.0.1:${partialPort}` });
    const front2 = http.createServer((req, res) => { if (!p2(req, res)) res.end("mainnet"); });
    const port2 = await listen(front2);
    await rejects(send(port2, TESTNET_HOST), "una respuesta cortada no llega como completa");
    await close(front2);
    await close(partial);
    console.log("  ✓ una respuesta cortada de testnet se corta también hacia el cliente");
  } finally {
    await close(front);
    upstream.closeAllConnections();
    await close(upstream);
  }

  const out = forwardable({ connection: "keep-alive, x-secreto", "x-secreto": "1", "x-normal": "2", expect: "100-continue" });
  ok(!("x-secreto" in out) && !("connection" in out) && !("expect" in out));
  strictEqual(out["x-normal"], "2");
  console.log("  ✓ no pasan los encabezados de un salto ni los que nombra Connection");

  for (const bad of ["http://10.0.0.5:3001", "https://127.0.0.1:3001", "http://127.0.0.1"]) {
    let threw = false;
    try { createTestnetProxy({ host: TESTNET_HOST, upstream: bad }); } catch { threw = true; }
    ok(threw, `destino rechazado: ${bad}`);
  }
  let self = false;
  try { createTestnetProxy({ host: TESTNET_HOST, upstream: "http://127.0.0.1:3000", selfPort: 3000 }); } catch { self = true; }
  ok(self, "el destino no puede ser este mismo proceso");
  console.log("  ✓ el destino solo puede ser otro puerto en loopback");
}

async function testDbLoginMustMatchNetwork() {
  strictEqual(expectedDbLogin("public"), "micopay_public");
  strictEqual(expectedDbLogin("testnet"), "micopay_testnet");
  strictEqual(expectedDbName("public"), "micopay");
  strictEqual(expectedDbName("testnet"), "micopay_testnet");

  const as = (user: string, database: string) => async () => ({ user, database });
  await assertDbForNetwork(as("micopay_public", "micopay"), "public", "production");
  await assertDbForNetwork(as("micopay_testnet", "micopay_testnet"), "testnet", "production");
  await rejects(assertDbForNetwork(as("micopay_public", "micopay"), "testnet", "production"), /micopay_testnet/);
  await rejects(assertDbForNetwork(as("micopay_testnet", "micopay_testnet"), "public", "production"), /micopay_public/);
  await rejects(assertDbForNetwork(as("micopay", "micopay"), "public", "production"), /micopay_public/);
  console.log("  ✓ en producción, el login de la otra red (o el maestro) no arranca");

  // El login correcto en la base equivocada tampoco: los defaults de `network`
  // salen del login y etiquetarían bien filas que caen en la base de la otra red.
  await rejects(assertDbForNetwork(as("micopay_testnet", "micopay"), "testnet", "production"), /micopay_testnet/);
  await rejects(assertDbForNetwork(as("micopay_public", "micopay_testnet"), "public", "production"), /"micopay"/);
  await rejects(assertDbForNetwork(async () => null, "public", "production"), /unknown/);
  console.log("  ✓ en producción, la base de la otra red no arranca aunque el login sea el correcto");

  await assertDbForNetwork(as("postgres", "otra"), "testnet", "development");
  console.log("  ✓ en desarrollo no se exige");
}

async function testComplianceTriggerIsMainnetOnly() {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof AppError ? err.httpStatus : 500;
    reply.status(status).send({ code: (err as AppError).code ?? "ERR" });
  });
  await app.register(fastifyJwt, { secret: "fase2-test-secret" });
  await app.register(adminRoutes);
  // /admin ya no acepta la llave compartida: entra un admin activo con su sesión.
  const admin = await db.getOne<{ id: string }>(
    `INSERT INTO users (stellar_address, username, is_admin, is_suspended)
     VALUES ($1, $2, true, false) RETURNING id`,
    ["GFASE2ADMINADDRESS", "fase2_admin"],
  );
  const token = app.jwt.sign({ id: admin!.id, stellar_address: "GFASE2ADMINADDRESS" });

  const original = config.stellarNetwork;
  try {
    Object.assign(config, { stellarNetwork: "TESTNET" });
    const trigger = (headers: Record<string, string>) =>
      app.inject({
        method: "POST",
        url: "/admin/compliance/filings/trigger",
        headers,
        payload: { year: 2026, month: 11 },
      });
    const r = await trigger({ authorization: `Bearer ${token}` });
    strictEqual(r.statusCode, 409, "testnet no genera informes");
    strictEqual(r.json().code, "COMPLIANCE_MAINNET_ONLY");
    strictEqual((await trigger({ "x-admin-api-key": "test-admin-key" })).statusCode, 401, "la llave vieja ya no entra");
    console.log("  ✓ la ruta manual de informes se niega en testnet (y la llave vieja ya no entra)");
  } finally {
    Object.assign(config, { stellarNetwork: original });
    await app.close();
  }
}

async function testProfileHasNoSecrets() {
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof AppError ? err.httpStatus : 500;
    reply.status(status).send({ code: (err as AppError).code ?? "ERR" });
  });
  await app.register(fastifyJwt, { secret: "fase2-test-secret" });
  await app.register(userRoutes);
  const user = await db.getOne<{ id: string }>(
    `INSERT INTO users (stellar_address, username, demo_secret_enc, demo_secret_nonce, push_token)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    ["GFASE2TESTADDRESS", "fase2_persona", Buffer.from("x"), Buffer.from("n"), "token-push"],
  );
  const token = app.jwt.sign({ id: user!.id, stellar_address: "GFASE2TESTADDRESS" });
  const headers = { authorization: `Bearer ${token}` };

  const original = config.stellarNetwork;
  try {
    Object.assign(config, { stellarNetwork: "TESTNET" });
    const me = await app.inject({ method: "GET", url: "/users/me", headers });
    strictEqual(me.statusCode, 200);
    const profile = me.json().user;
    strictEqual(profile.username, "fase2_persona");
    for (const k of ["demo_secret_enc", "demo_secret_nonce", "demo_secret_key_version", "push_token"]) {
      ok(!(k in profile), `el perfil no lleva ${k}`);
    }
    console.log("  ✓ el perfil no lleva material secreto ni el token de push");
  } finally {
    Object.assign(config, { stellarNetwork: original });
    await app.close();
  }
}

async function testPushWithOneAppForBothNetworks() {
  const suffix = Math.random().toString(36).slice(2, 8);
  const user = await db.getOne<{ id: string }>(
    `INSERT INTO users (stellar_address, username, phone_hash, is_suspended, push_token)
     VALUES ($1, $2, $3, false, $4) RETURNING id`,
    [`G${"T".repeat(49)}${suffix}`, `fase2_push_${suffix}`, `h_push_${suffix}`, "tok_viejo"],
  );
  const tokenOf = async () =>
    (await db.getOne<{ push_token: string | null }>("SELECT push_token FROM users WHERE id = $1", [user!.id]))?.push_token ?? null;
  const notRegistered = () => Object.assign(new Error("not registered"), { code: "messaging/registration-token-not-registered" });
  const payload = { tradeId: "t-push", kind: "completed" as const, amountMxn: 100 };

  const sent: any[] = [];
  const original = config.stellarNetwork;
  try {
    setMessagingForTests({ send: async (msg: any) => { sent.push(msg); return "id"; } });
    Object.assign(config, { stellarNetwork: "TESTNET" });
    ok(await sendTradeUpdateNotification(user!.id, payload));
    strictEqual(sent[0].notification.title, "[Testnet] Operación completada");
    strictEqual(sent[0].data.network, "testnet");
    Object.assign(config, { stellarNetwork: "PUBLIC" });
    ok(await sendTradeUpdateNotification(user!.id, payload));
    strictEqual(sent[1].notification.title, "Operación completada");
    strictEqual(sent[1].data.network, "public");
    console.log("  ✓ el aviso dice su red, y el de testnet se distingue en el título");

    // Mientras el envío al token viejo iba y venía, la app guardó uno nuevo.
    setMessagingForTests({
      send: async () => {
        await db.execute("UPDATE users SET push_token = $1 WHERE id = $2", ["tok_nuevo", user!.id]);
        throw notRegistered();
      },
    });
    strictEqual(await sendTradeUpdateNotification(user!.id, payload), false);
    strictEqual(await tokenOf(), "tok_nuevo", "el token nuevo no se borra");

    // Sin carrera, el token muerto sí se limpia.
    setMessagingForTests({ send: async () => { throw notRegistered(); } });
    strictEqual(await sendTradeUpdateNotification(user!.id, payload), false);
    strictEqual(await tokenOf(), null, "el token que falló se limpia");
    console.log("  ✓ un token que falla solo se borra si sigue siendo el guardado");
  } finally {
    Object.assign(config, { stellarNetwork: original });
    setMessagingForTests(null);
  }
}

async function main() {
  await testProxyRoutesByHost();
  await testProxyNeverWaitsForTestnet();
  await testDbLoginMustMatchNetwork();
  await testComplianceTriggerIsMainnetOnly();
  await testProfileHasNoSecrets();
  await testPushWithOneAppForBothNetworks();
  console.log("\nAll testnet fase 2 tests passed.\n");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
