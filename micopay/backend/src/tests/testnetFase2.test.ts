/**
 * Fase 2 de testnet · lo que deja a testnet correr junto a mainnet sin tocarlo.
 *
 * 1. El host de testnet se pasa al contenedor de al lado; cualquier otro host
 *    es de mainnet. Si testnet no responde, 503: nunca cae a mainnet (H11).
 * 2. En producción, un backend con el login de la otra red no arranca (§2.2.6).
 * 3. Testnet no genera informes al SAT, ni con la ruta manual (§2.6).
 */
import { strictEqual, ok, rejects } from "assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import { config } from "../config.js";
import { createTestnetProxy } from "../testnetProxy.js";
import { assertDbLoginForNetwork, expectedDbLogin } from "../db/networkLogin.js";
import { adminRoutes } from "../routes/admin.js";
import { AppError } from "../utils/errors.js";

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

async function testDbLoginMustMatchNetwork() {
  strictEqual(expectedDbLogin("public"), "micopay_public");
  strictEqual(expectedDbLogin("testnet"), "micopay_testnet");

  await assertDbLoginForNetwork(async () => "micopay_public", "public", "production");
  await assertDbLoginForNetwork(async () => "micopay_testnet", "testnet", "production");
  await rejects(assertDbLoginForNetwork(async () => "micopay_public", "testnet", "production"), /micopay_testnet/);
  await rejects(assertDbLoginForNetwork(async () => "micopay_testnet", "public", "production"), /micopay_public/);
  await rejects(assertDbLoginForNetwork(async () => "micopay", "public", "production"), /micopay_public/);
  console.log("  ✓ en producción, el login de la otra red (o el maestro) no arranca");

  await assertDbLoginForNetwork(async () => "postgres", "testnet", "development");
  console.log("  ✓ en desarrollo no se exige");
}

async function testComplianceTriggerIsMainnetOnly() {
  Object.assign(config, { adminApiKey: "test-admin-key" });
  const app = Fastify();
  app.setErrorHandler((err, _req, reply) => {
    const status = err instanceof AppError ? err.httpStatus : 500;
    reply.status(status).send({ code: (err as AppError).code ?? "ERR" });
  });
  await app.register(adminRoutes);

  const original = config.stellarNetwork;
  try {
    Object.assign(config, { stellarNetwork: "TESTNET" });
    const r = await app.inject({
      method: "POST",
      url: "/admin/compliance/filings/trigger",
      headers: { "x-admin-api-key": "test-admin-key" },
      payload: { year: 2026, month: 11 },
    });
    strictEqual(r.statusCode, 409, "testnet no genera informes");
    strictEqual(r.json().code, "COMPLIANCE_MAINNET_ONLY");
    console.log("  ✓ la ruta manual de informes se niega en testnet");
  } finally {
    Object.assign(config, { stellarNetwork: original });
    await app.close();
  }
}

async function main() {
  await testProxyRoutesByHost();
  await testDbLoginMustMatchNetwork();
  await testComplianceTriggerIsMainnetOnly();
  console.log("\nAll testnet fase 2 tests passed.\n");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
