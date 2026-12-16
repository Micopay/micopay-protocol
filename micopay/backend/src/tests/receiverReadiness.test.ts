/**
 * Quien recibe del escrow tiene que poder recibir antes de crear la operacion.
 *
 * Hallazgo del 2026-10-09 (pruebas de Raul): la cuenta `Macuin` no existia en
 * la red (Horizon 404), no tenia XLM ni trustline, y aun asi creo tres
 * depositos. Si un agente hubiera bloqueado, Raul no habria podido liberar y,
 * al vencer, el contrato le devolvia el cripto al agente con el efectivo ya
 * entregado.
 *
 *   npm run test:receiver-readiness
 */

import { strictEqual, ok, rejects } from 'assert';
import { config } from '../config.js';
import {
  evaluateReceiverAccount,
  assertReceiverCanReceive,
  setReceiverReadinessFetchForTests,
  ReceiverNotReadyError,
  RELEASE_FEE_BUFFER_XLM,
} from '../services/receiverReadiness.service.js';
import { UpstreamError } from '../utils/errors.js';

let passed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

function account(xlm: string, opts: { subentries?: number; usdc?: boolean; liabilities?: string } = {}) {
  const balances: any[] = [{ asset_type: 'native', balance: xlm, selling_liabilities: opts.liabilities ?? '0' }];
  if (opts.usdc) balances.unshift({ asset_type: 'credit_alphanum4', asset_code: 'USDC', balance: '0' });
  return { balances, subentry_count: opts.subentries ?? (opts.usdc ? 1 : 0) };
}

const ADDRESS = 'GCXVBZUJXP5KIPMPMCPPVOTIRFIJ4HDQH5WZ6C7AENCLAWUJKXQR3NZ2';

async function main() {
  console.log('evaluateReceiverAccount');

  await test('cuenta inexistente: no lista (el caso de Macuin)', () => {
    const r = evaluateReceiverAccount(null, 'XLM');
    strictEqual(r.ready, false);
    strictEqual(!r.ready && r.reason, 'account_not_found');
  });

  await test('XLM: cuenta con 1 XLM libre sobre la reserva esta lista', () => {
    strictEqual(evaluateReceiverAccount(account('2'), 'XLM').ready, true);
  });

  await test('XLM: cuenta justo en la reserva minima no alcanza para la comision', () => {
    const r = evaluateReceiverAccount(account('1'), 'XLM');
    strictEqual(r.ready, false);
    strictEqual(!r.ready && r.reason, 'insufficient_xlm');
    strictEqual(!r.ready && r.requiredXlm, RELEASE_FEE_BUFFER_XLM);
  });

  await test('USDC con trustline y XLM para la comision: lista', () => {
    // reserva = (2 + 1) * 0.5 = 1.5; libre = 0.2
    strictEqual(evaluateReceiverAccount(account('1.7', { usdc: true }), 'USDC').ready, true);
  });

  await test('USDC sin trustline: necesita 0.5 XLM extra para que la app la cree', () => {
    const corto = evaluateReceiverAccount(account('1.5'), 'USDC'); // libre 0.5 < 0.6
    strictEqual(corto.ready, false);
    strictEqual(!corto.ready && corto.requiredXlm, RELEASE_FEE_BUFFER_XLM + 0.5);
    strictEqual(evaluateReceiverAccount(account('1.7'), 'USDC').ready, true); // libre 0.7
  });

  await test('WP6: USDC de otro emisor no cuenta como la trustline del escrow', () => {
    const ESCROW_USDC = 'GADK7SUSESCROWTESTISSUER';
    const CIRCLE = 'GBBD47IFCIRCLETESTISSUER';
    const withCircle = {
      balances: [
        { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: CIRCLE, balance: '0' },
        { asset_type: 'native', balance: '1.7', selling_liabilities: '0' },
      ],
      subentry_count: 1,
    };
    // reserva (2 + 1) * 0.5 = 1.5; libre 0.2: alcanza para liberar, no para otra trustline.
    const r = evaluateReceiverAccount(withCircle, 'USDC', ESCROW_USDC);
    strictEqual(r.ready, false);
    strictEqual(!r.ready && r.requiredXlm, RELEASE_FEE_BUFFER_XLM + 0.5);
    // Con el emisor correcto, la misma cuenta esta lista.
    withCircle.balances[0].asset_issuer = ESCROW_USDC;
    strictEqual(evaluateReceiverAccount(withCircle, 'USDC', ESCROW_USDC).ready, true);
    // Sin emisor configurado se compara solo por codigo, como antes.
    withCircle.balances[0].asset_issuer = CIRCLE;
    strictEqual(evaluateReceiverAccount(withCircle, 'USDC').ready, true);
  });

  await test('los selling liabilities no cuentan como XLM disponible', () => {
    strictEqual(evaluateReceiverAccount(account('2', { liabilities: '0.95' }), 'XLM').ready, false);
  });

  // Ensayo F2 (testnet, 2026-12-06): con la trustline ya creada, el `lock`
  // pasa y el `release` falla en el token si esta congelada o sin espacio.
  const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
  const withLine = (line: Record<string, unknown>, more: Record<string, unknown>[] = []) => ({
    balances: [
      { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, balance: '0', limit: '922337203685.4775807', is_authorized: true, ...line },
      ...more,
      { asset_type: 'native', balance: '5', selling_liabilities: '0' },
    ],
    subentry_count: 1 + more.length,
  });

  await test('F2: trustline congelada por el emisor no esta lista', () => {
    const r = evaluateReceiverAccount(withLine({ is_authorized: false }), 'USDC', ISSUER, 1n);
    strictEqual(r.ready, false);
    strictEqual(!r.ready && r.reason, 'trustline_frozen');
  });

  await test('F2: limite sin espacio para el monto no esta listo', () => {
    // limite 0.5, recibe 1.0 (10 000 000 stroops)
    const r = evaluateReceiverAccount(withLine({ limit: '0.5000000' }), 'USDC', ISSUER, 10_000_000n);
    strictEqual(r.ready, false);
    strictEqual(!r.ready && r.reason, 'trustline_limit');
  });

  await test('F2: el espacio descuenta saldo y buying liabilities, al stroop', () => {
    const line = { limit: '10.0000000', balance: '8.9500000', buying_liabilities: '0.0499999' };
    // espacio = 10 - 8.95 - 0.0499999 = 1.0000001
    strictEqual(evaluateReceiverAccount(withLine(line), 'USDC', ISSUER, 10_000_001n).ready, true);
    strictEqual(evaluateReceiverAccount(withLine(line), 'USDC', ISSUER, 10_000_002n).ready, false);
  });

  await test('F2: sin monto solo se revisa la autorizacion', () => {
    strictEqual(evaluateReceiverAccount(withLine({ limit: '0.0000001' }), 'USDC', ISSUER).ready, true);
  });

  await test('F2: sin emisor configurado basta una trustline del codigo que pueda recibir', () => {
    const other = { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: 'GOTHER', balance: '0', limit: '100', is_authorized: true };
    const acc = withLine({ is_authorized: false }, [other]);
    strictEqual(evaluateReceiverAccount(acc, 'USDC', undefined, 1n).ready, true);
    // con el emisor de Circle configurado, la otra no cuenta
    strictEqual(evaluateReceiverAccount(acc, 'USDC', ISSUER, 1n).ready, false);
  });

  await test('F2: XLM no revisa trustlines', () => {
    strictEqual(evaluateReceiverAccount(withLine({ is_authorized: false }), 'XLM', undefined, 1n).ready, true);
  });

  console.log('token congelado (#11)');
  const { frozenTokenError } = await import('../services/trade.service.js');
  const trade = { id: 't-1', asset_code: 'USDC' };
  const sim = 'HostError: Error(Contract, #11)';

  await test('#11 en la simulacion se explica como cuenta congelada', () => {
    for (const action of ['lock', 'release', 'decline', 'refund'] as const) {
      const err = frozenTokenError(sim, trade, action);
      ok(err, action);
      strictEqual(err!.code, 'ESCROW_ACCOUNT_FROZEN');
      strictEqual(err!.httpStatus, 422);
      ok(err!.userMessage.includes('congelada'), action);
    }
  });

  await test('otros errores no se tocan', () => {
    strictEqual(frozenTokenError('HostError: Error(Contract, #10)', trade, 'lock'), null);
    strictEqual(frozenTokenError('Error(Contract, #1)', trade, 'release'), null);
  });

  await test('mensaje del agente con trustline congelada', () => {
    const r = evaluateReceiverAccount(withLine({ is_authorized: false }), 'USDC', ISSUER, 1n);
    ok(!r.ready);
    const err = new ReceiverNotReadyError(r as any, false);
    ok(err.userMessage.includes('agente') && err.userMessage.includes('USDC'));
    ok(new ReceiverNotReadyError(r as any, true).userMessage.includes('congelada'));
  });

  console.log('assertReceiverCanReceive');
  const savedMock = config.mockStellar;
  (config as any).mockStellar = false;
  try {
    await test('Horizon 404 -> 422 RECEIVER_NOT_READY con mensaje para quien pide', async () => {
      setReceiverReadinessFetchForTests(async () => ({ ok: false, status: 404, json: async () => ({}) }));
      await rejects(
        assertReceiverCanReceive({ stellarAddress: ADDRESS, assetCode: 'XLM', receiverIsCaller: true }),
        (err: any) => {
          ok(err instanceof ReceiverNotReadyError);
          strictEqual(err.code, 'RECEIVER_NOT_READY');
          strictEqual(err.httpStatus, 422);
          ok(err.userMessage.includes('Tu cuenta'));
          return true;
        },
      );
    });

    await test('el mensaje cambia cuando quien no puede recibir es el agente', async () => {
      setReceiverReadinessFetchForTests(async () => ({ ok: false, status: 404, json: async () => ({}) }));
      await rejects(
        assertReceiverCanReceive({ stellarAddress: ADDRESS, assetCode: 'USDC', receiverIsCaller: false }),
        (err: any) => err.code === 'RECEIVER_NOT_READY' && err.userMessage.includes('agente'),
      );
    });

    await test('cuenta lista -> no lanza y consulta la cuenta correcta', async () => {
      let url = '';
      setReceiverReadinessFetchForTests(async (u) => { url = u; return { ok: true, status: 200, json: async () => account('5') }; });
      await assertReceiverCanReceive({ stellarAddress: ADDRESS, assetCode: 'XLM', receiverIsCaller: true });
      ok(url.endsWith(`/accounts/${ADDRESS}`));
    });

    await test('Horizon caido -> 502 RECEIVER_CHECK_FAILED (no se crea a ciegas)', async () => {
      setReceiverReadinessFetchForTests(async () => { throw new Error('ECONNRESET'); });
      await rejects(
        assertReceiverCanReceive({ stellarAddress: ADDRESS, assetCode: 'XLM', receiverIsCaller: true }),
        (err: any) => err instanceof UpstreamError && err.code === 'RECEIVER_CHECK_FAILED' && err.httpStatus === 502,
      );
    });

    await test('Horizon 500 -> 502 RECEIVER_CHECK_FAILED', async () => {
      setReceiverReadinessFetchForTests(async () => ({ ok: false, status: 500, json: async () => ({}) }));
      await rejects(
        assertReceiverCanReceive({ stellarAddress: ADDRESS, assetCode: 'XLM', receiverIsCaller: true }),
        (err: any) => err.code === 'RECEIVER_CHECK_FAILED',
      );
    });

    await test('MOCK_STELLAR=true no consulta Horizon', async () => {
      (config as any).mockStellar = true;
      let called = false;
      setReceiverReadinessFetchForTests(async () => { called = true; return { ok: false, status: 404, json: async () => ({}) }; });
      await assertReceiverCanReceive({ stellarAddress: ADDRESS, assetCode: 'XLM', receiverIsCaller: true });
      strictEqual(called, false);
    });
  } finally {
    (config as any).mockStellar = savedMock;
    setReceiverReadinessFetchForTests(null);
  }

  await testCreateTradeIntegration();

  console.log(`\n${passed} pruebas OK`);
}

/**
 * POST /trades de punta a punta: la validacion tiene que estar conectada en
 * createTrade, antes de que exista la operacion. Corre con la base en memoria.
 */
async function testCreateTradeIntegration() {
  console.log('POST /trades');
  const { default: Fastify } = await import('fastify');
  const { default: fastifyJwt } = await import('@fastify/jwt');
  const { default: db } = await import('../db/schema.js');
  const { approveKycSession } = await import('./kycFixtures.js');
  const { tradeRoutes } = await import('../routes/trades.js');
  const { AppError } = await import('../utils/errors.js');

  const app = Fastify({ logger: false });
  app.register(fastifyJwt, { secret: config.jwtSecret });
  app.setErrorHandler((error: any, _req: any, reply: any) => {
    if (error instanceof AppError) {
      reply.status(error.httpStatus).send({ code: error.code, message: error.userMessage });
      return;
    }
    reply.status(error.statusCode ?? 500).send({ code: 'ERROR', message: error.message });
  });
  app.register(tradeRoutes);
  await app.ready();

  const RUN = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
  let seq = 0;
  const createUser = async () => {
    seq++;
    const suffix = `${RUN}${String(seq).padStart(3, '0')}`;
    const row = await db.getOne<{ id: string }>(
      `INSERT INTO users (stellar_address, username, phone_hash, merchant_available, availability, is_suspended, provider_status)
       VALUES ($1, $2, $3, $4, $5, $6, 'active') RETURNING id`,
      [`G${'R'.repeat(46)}${suffix}`, `rr_${suffix}`, `hash_rr_${suffix}`, true, 'online', false],
    );
    // C0: un agente activo necesita KYC vigente para recibir operaciones.
    await approveKycSession(row!.id, 1);
    return row!.id;
  };
  const countTrades = async () => (await db.getMany('SELECT id FROM trades')).length;

  const savedMock = config.mockStellar;
  (config as any).mockStellar = false;
  try {
    await test('deposito con cuenta inexistente -> 422 y no se crea la operacion', async () => {
      const callerId = await createUser();
      const agentId = await createUser();
      const token = app.jwt.sign({ id: callerId, stellar_address: 'GCALLER' });
      setReceiverReadinessFetchForTests(async () => ({ ok: false, status: 404, json: async () => ({}) }));
      const before = await countTrades();
      const res = await app.inject({
        method: 'POST',
        url: '/trades',
        headers: { authorization: `Bearer ${token}` },
        payload: { counterparty_id: agentId, amount_mxn: 500, flow: 'deposit' },
      });
      strictEqual(res.statusCode, 422, res.body);
      strictEqual(res.json().code, 'RECEIVER_NOT_READY');
      strictEqual(await countTrades(), before);
    });

    await test('cash-out revisa al agente (buyer), no al cliente', async () => {
      const callerId = await createUser();
      const agentId = await createUser();
      const agent = await db.getOne<{ stellar_address: string }>('SELECT stellar_address FROM users WHERE id = $1', [agentId]);
      const token = app.jwt.sign({ id: callerId, stellar_address: 'GCALLER' });
      let checked = '';
      setReceiverReadinessFetchForTests(async (u) => { checked = u; return { ok: false, status: 404, json: async () => ({}) }; });
      const res = await app.inject({
        method: 'POST',
        url: '/trades',
        headers: { authorization: `Bearer ${token}` },
        payload: { counterparty_id: agentId, amount_mxn: 500, flow: 'cashout' },
      });
      strictEqual(res.json().code, 'RECEIVER_NOT_READY', res.body);
      ok(res.json().message.includes('agente'));
      ok(checked.endsWith(`/accounts/${agent!.stellar_address}`));
    });
  } finally {
    (config as any).mockStellar = savedMock;
    setReceiverReadinessFetchForTests(null);
    await app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
