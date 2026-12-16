/**
 * Fase 3 de testnet · el servidor dice de que red es.
 *
 * Una sola app habla con dos backends. La app compara la red que anuncia cada
 * respuesta con la elegida, y trata una respuesta SIN anuncio como de otra red.
 * Por eso esto fija:
 * 1. Todas las respuestas llevan `X-Micopay-Network`: las buenas, los errores
 *    y los 404.
 * 2. El navegador y la WebView pueden leerlo (CORS `exposedHeaders`); si no,
 *    la app lo ve vacio y corta todo.
 * 3. `/health` dice la red.
 * 4. El 503 del proxy cuando testnet no responde habla como testnet.
 */
import { strictEqual, ok } from "assert";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import fastifyCors from "@fastify/cors";
import { config, getCorsOptions } from "../config.js";
import { NETWORK_HEADER, announcedNetwork, registerNetworkAnnounce } from "../networkAnnounce.js";
import { createTestnetProxy } from "../testnetProxy.js";

async function testEveryResponseAnnouncesTheNetwork() {
  const original = config.stellarNetwork;
  try {
    for (const network of ["PUBLIC", "TESTNET"] as const) {
      Object.assign(config, { stellarNetwork: network });
      const app = Fastify();
      registerNetworkAnnounce(app);
      app.get("/ok", async () => ({ ok: true }));
      app.get("/boom", async () => { throw new Error("x"); });
      await app.ready();

      for (const [path, status] of [["/ok", 200], ["/boom", 500], ["/no-existe", 404]] as const) {
        const res = await app.inject({ method: "GET", url: path });
        strictEqual(res.statusCode, status, path);
        strictEqual(res.headers[NETWORK_HEADER.toLowerCase()], network, `${network} ${path}`);
      }
      strictEqual(announcedNetwork(), network);
      await app.close();
    }
    console.log("  ✓ cada respuesta (200, 500 y 404) dice la red del servidor");
  } finally {
    Object.assign(config, { stellarNetwork: original });
  }
}

async function testCorsExposesTheHeader() {
  const originalOrigins = config.corsAllowedOrigins;
  try {
    Object.assign(config, { corsAllowedOrigins: ["https://app.micopay.com.mx"] });
    const app = Fastify();
    app.register(fastifyCors, getCorsOptions());
    registerNetworkAnnounce(app);
    app.get("/ok", async () => ({ ok: true }));
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/ok", headers: { origin: "https://app.micopay.com.mx" } });
    ok(
      String(res.headers["access-control-expose-headers"] ?? "").toLowerCase().includes("x-micopay-network"),
      "el navegador deja leer el encabezado a la app",
    );
    await app.close();
    console.log("  ✓ CORS expone X-Micopay-Network a la app");
  } finally {
    Object.assign(config, { corsAllowedOrigins: originalOrigins });
  }
}

async function testHealthSaysTheNetwork() {
  // index.ts arranca el servidor al importarse; se revisa el codigo de la ruta.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
  const health = src.slice(src.indexOf("app.get('/health'"), src.indexOf("app.get('/account/balance'"));
  ok(/network:\s*announcedNetwork\(\)/.test(health), "/health incluye network");
  ok(/registerNetworkAnnounce\(app\)/.test(src), "el anuncio se registra en el servidor real");
  console.log("  ✓ /health dice la red y el anuncio se registra en index.ts");
}

async function testProxyUnavailableSpeaksAsTestnet() {
  const handle = createTestnetProxy({ host: "api-testnet.micopay.app", upstream: "http://127.0.0.1:9" });
  const front = http.createServer((req, res) => { if (!handle(req, res)) res.end("mainnet"); });
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", () => r()));
  const port = (front.address() as AddressInfo).port;
  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/health", headers: { host: "api-testnet.micopay.app" } }, (r) => {
        r.resume();
        r.on("end", () => resolve(r));
      });
      req.on("error", reject);
      req.end();
    });
    strictEqual(res.statusCode, 503);
    strictEqual(res.headers["x-micopay-network"], "TESTNET");
    console.log("  ✓ el 503 de testnet caido habla como testnet");
  } finally {
    await new Promise<void>((r) => front.close(() => r()));
  }
}

async function main() {
  await testEveryResponseAnnouncesTheNetwork();
  await testCorsExposesTheHeader();
  await testHealthSaysTheNetwork();
  await testProxyUnavailableSpeaksAsTestnet();
  console.log("\nAll testnet fase 3 tests passed.\n");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
