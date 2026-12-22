/**
 * Arranque real: el backend de testnet no expone /admin ni la consola.
 *
 * Las rutas se registran al cargar index.ts según la red (mainnetOnly), así que
 * se prueba levantando el proceso completo, una vez por red, y preguntándole.
 * Testnet: 404 en todo /admin y /api/admin. Mainnet: las rutas existen y no
 * dejan pasar, para que la prueba no pase por un backend que no arrancó.
 *
 *   npm run test:testnet-boot
 */
import { strictEqual } from 'assert';
import { spawn, type ChildProcess } from 'node:child_process';

// [método, ruta, respuesta en mainnet sin sesión]. /admin pide sesión (401);
// la consola sin Cloudflare Access configurado se niega (503), nunca deja pasar.
const ADMIN_PATHS: Array<[string, string, number]> = [
  ['GET', '/admin/disputes', 401],
  ['POST', '/admin/disputes/x/resolve', 401],
  ['POST', '/admin/users/x/suspend', 401],
  ['DELETE', '/admin/users/x/suspend', 401],
  ['GET', '/admin/analytics/overview', 401],
  ['GET', '/admin/kyc/audit', 401],
  ['GET', '/admin/compliance/alerts', 401],
  ['GET', '/admin/compliance/filings', 401],
  ['POST', '/admin/compliance/filings/trigger', 401],
  ['GET', '/api/admin/me', 503],
];

async function boot(network: 'TESTNET' | 'PUBLIC', port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(port),
      LISTEN_HOST: '127.0.0.1',
      STELLAR_NETWORK: network,
      NODE_ENV: 'development',
      ALLOW_IN_MEMORY_DB: 'true',
      MOCK_STELLAR: 'true',
      // Sin base: el backend cae a la memoria. El puerto 9 no responde.
      DATABASE_URL: 'postgresql://127.0.0.1:9/none',
      SECRET_ENCRYPTION_KEY: '0'.repeat(64),
      JWT_SECRET: 'testnet-boot-secret',
      EVENT_LISTENER_ENABLED: 'false',
      ESCROW_RECONCILIATION_ENABLED: 'false',
    },
    stdio: 'ignore',
  });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`el backend de ${network} terminó al arrancar (${child.exitCode})`);
    const ok = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (ok) return child;
    await new Promise((r) => setTimeout(r, 1000));
  }
  child.kill();
  throw new Error(`el backend de ${network} no respondió /health a tiempo`);
}

async function statuses(port: number): Promise<number[]> {
  const out: number[] = [];
  for (const [method, path] of ADMIN_PATHS) {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : '{}',
    });
    out.push(res.status);
  }
  return out;
}

async function main() {
  console.log('Arranque por red: /admin y la consola\n');

  const testnet = await boot('TESTNET', 47393);
  try {
    const got = await statuses(47393);
    ADMIN_PATHS.forEach(([method, path], i) => strictEqual(got[i], 404, `testnet: ${method} ${path} no existe`));
    console.log(`  ✓ testnet arrancó y no expone ninguna de las ${ADMIN_PATHS.length} rutas de /admin y la consola`);
  } finally {
    testnet.kill();
  }

  const mainnet = await boot('PUBLIC', 47394);
  try {
    const got = await statuses(47394);
    ADMIN_PATHS.forEach(([method, path, expected], i) => strictEqual(got[i], expected, `mainnet: ${method} ${path} existe y no deja pasar`));
    console.log('  ✓ mainnet arrancó y las mismas rutas existen (401 sin sesión; la consola sin Access, 503)');
  } finally {
    mainnet.kill();
  }

  console.log('\nAll testnet boot tests passed.\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
