/**
 * T7 · La consola de testnet arranca cerrada.
 *
 * 1. `consoleBoot` (pura): mainnet siempre; testnet solo con la variable y con
 *    toda su configuración propia. Los problemas se nombran sin valores.
 * 2. Arranque real del backend de testnet, tres veces: sin la variable, con la
 *    variable y sin el login de escritura, y completo. Solo el último registra
 *    /api/admin, y aun así sin token responde 401. /admin sigue sin existir.
 *
 *   npm run test:testnet-console-boot
 */
import { deepStrictEqual, ok, strictEqual } from 'assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { consoleBoot } from '../routes/consoleBoot.js';

const RUNTIME = 'postgresql://micopay_testnet:x@127.0.0.1:9/micopay_testnet';
const FULL: NodeJS.ProcessEnv = {
  TESTNET_CONSOLE_ENABLED: 'true',
  CF_ACCESS_TEAM_DOMAIN: 'https://micopay-test.cloudflareaccess.com',
  CF_ACCESS_AUD: 'aud-de-testnet',
  CONSOLE_ORIGIN: 'https://admin-testnet.micopay.com.mx',
  DATABASE_URL: RUNTIME,
  CONSOLE_DATABASE_URL: 'postgresql://micopay_console_testnet:x@127.0.0.1:9/micopay_testnet',
  CONSOLE_WRITER_DATABASE_URL: 'postgresql://micopay_console_writer_testnet:x@127.0.0.1:9/micopay_testnet',
};

function testPure() {
  deepStrictEqual(consoleBoot('public', {}), { state: 'on', problems: [] }, 'mainnet como siempre');
  deepStrictEqual(consoleBoot('testnet', {}), { state: 'off', problems: [] }, 'testnet sin la variable: apagada');
  deepStrictEqual(consoleBoot('testnet', { ...FULL, TESTNET_CONSOLE_ENABLED: '1' }).state, 'off', 'solo "true" la enciende');
  deepStrictEqual(consoleBoot('testnet', FULL), { state: 'on', problems: [] });

  const without = (name: string) => consoleBoot('testnet', { ...FULL, [name]: '' });
  for (const name of ['CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'CONSOLE_ORIGIN', 'CONSOLE_DATABASE_URL', 'CONSOLE_WRITER_DATABASE_URL']) {
    const r = without(name);
    strictEqual(r.state, 'misconfigured', name);
    ok(r.problems.includes(`${name} sin poner`), name);
  }
  const cases: Array<[NodeJS.ProcessEnv, string]> = [
    [{ CONSOLE_ORIGIN: 'https://admin.micopay.com.mx/' }, 'CONSOLE_ORIGIN es el de la consola de mainnet'],
    [{ CONSOLE_DATABASE_URL: RUNTIME }, 'CONSOLE_DATABASE_URL usa el login del runtime'],
    [{ CONSOLE_WRITER_DATABASE_URL: RUNTIME }, 'CONSOLE_WRITER_DATABASE_URL usa el login del runtime'],
    [{ CONSOLE_WRITER_DATABASE_URL: FULL.CONSOLE_DATABASE_URL }, 'la consola usa el mismo login para leer y escribir'],
    [{ CONSOLE_DATABASE_URL: 'no es una url' }, 'CONSOLE_DATABASE_URL sin usuario'],
  ];
  for (const [over, problem] of cases) {
    const r = consoleBoot('testnet', { ...FULL, ...over });
    strictEqual(r.state, 'misconfigured', problem);
    ok(r.problems.includes(problem), `${problem}: ${r.problems.join(' | ')}`);
  }
  // Los problemas nunca llevan valores (contraseñas, AUD, hosts).
  const leaky = consoleBoot('testnet', { ...FULL, CONSOLE_DATABASE_URL: RUNTIME, CF_ACCESS_AUD: '' });
  ok(!leaky.problems.join(' ').includes('x@'), 'sin la URL');
  console.log('  ✓ consoleBoot: mainnet siempre; testnet solo con todo explícito y logins propios');
}

async function boot(port: number, extra: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    STELLAR_NETWORK: 'TESTNET',
    NODE_ENV: 'development',
    ALLOW_IN_MEMORY_DB: 'true',
    MOCK_STELLAR: 'true',
    SECRET_ENCRYPTION_KEY: '0'.repeat(64),
    JWT_SECRET: 'testnet-console-boot',
    EVENT_LISTENER_ENABLED: 'false',
    ESCROW_RECONCILIATION_ENABLED: 'false',
    // Lo de la consola solo viene de `extra`.
    TESTNET_CONSOLE_ENABLED: '',
    CF_ACCESS_TEAM_DOMAIN: '',
    CF_ACCESS_AUD: '',
    CONSOLE_ORIGIN: '',
    CONSOLE_DATABASE_URL: '',
    CONSOLE_WRITER_DATABASE_URL: '',
    // Sin base: el backend cae a la memoria. El puerto 9 no responde.
    DATABASE_URL: RUNTIME,
    ...extra,
  };
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { env, stdio: 'ignore' });
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`el backend terminó al arrancar (${child.exitCode})`);
    const up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok).catch(() => false);
    if (up) return child;
    await new Promise((r) => setTimeout(r, 1000));
  }
  child.kill();
  throw new Error('el backend no respondió /health a tiempo');
}

async function check(port: number, extra: NodeJS.ProcessEnv, expected: { console: string; me: number }) {
  const child = await boot(port, extra);
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    strictEqual(health.network, 'TESTNET');
    strictEqual(health.console, expected.console);
    strictEqual((await fetch(`http://127.0.0.1:${port}/api/admin/me`)).status, expected.me, '/api/admin/me');
    strictEqual((await fetch(`http://127.0.0.1:${port}/api/admin/trades`)).status, expected.me, '/api/admin/trades');
    strictEqual((await fetch(`http://127.0.0.1:${port}/admin/disputes`)).status, 404, '/admin sigue fuera de testnet');
  } finally {
    child.kill();
  }
}

async function main() {
  console.log('T7 · arranque de la consola de testnet\n');
  testPure();

  await check(47395, {}, { console: 'off', me: 404 });
  console.log('  ✓ sin TESTNET_CONSOLE_ENABLED: no hay consola (404) y /health dice off');

  const { CONSOLE_WRITER_DATABASE_URL: _w, ...noWriter } = FULL;
  await check(47396, noWriter, { console: 'misconfigured', me: 404 });
  console.log('  ✓ con la variable y sin el login de escritura: no se registra y /health dice misconfigured');

  await check(47397, FULL, { console: 'on', me: 401 });
  console.log('  ✓ completa: la consola existe y sin token de Access no deja pasar (401)');

  console.log('\nAll testnet console boot tests passed.');
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
