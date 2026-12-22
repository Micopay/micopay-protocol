/**
 * B6 (micopay-admin#16): veredicto de preparacion de agentes. Logica pura.
 * Los cinco casos del issue: listo, sin trustline de USDC, sin XLM, suspendido
 * y bloqueado; mas Horizon caido, cuenta inexistente, no autorizado y XLM nativo.
 */
import { deepStrictEqual, ok, strictEqual } from 'assert';
import { evaluateAgentReadiness, readHorizonAccount, type EvaluateInput } from '../services/agentReadiness.service.js';

const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const OTHER_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
const AT = new Date('2026-12-04T12:00:00Z');
const ENROLLED = { effectiveKycLevel: 1, kycProvider: 'didit', hasLocation: true, termsConfirmed: true };
const ACTIVE = { deleted: false, suspended: false, banned: false, providerStatus: 'active', enrollment: ENROLLED };

const account = (xlm: string, lines: Array<Record<string, unknown>> = [], subentries = lines.length) => ({
  balances: [{ asset_type: 'native', balance: xlm, selling_liabilities: '0' }, ...lines] as any,
  subentry_count: subentries,
});
const usdc = (balance: string, extra: Record<string, unknown> = {}) =>
  ({ asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, balance, is_authorized: true, ...extra });

const base = (over: Partial<EvaluateInput>): EvaluateInput => ({
  network: 'testnet', asset: { code: 'USDC', issuer: ISSUER }, account: ACTIVE,
  horizon: account('20', [usdc('100')]), checkedAt: AT, ...over,
});

function testReady() {
  const r = evaluateAgentReadiness(base({}));
  strictEqual(r.verdict, 'ready');
  strictEqual(r.headline, 'Puede operar');
  strictEqual(r.action, null);
  strictEqual(r.perFlow.cashout.verdict, 'ready');
  strictEqual(r.perFlow.deposit.verdict, 'ready');
  // 20 XLM - (2 + 1 subentrada) * 0.5 = 18.5 gastables
  deepStrictEqual(r.xlm, { balance: '20.0000000', spendable: '18.5000000', required: '0.1000000' });
  strictEqual(r.asset.spendable, '100.0000000');
  ok(r.checks.every((c) => c.ok === true), 'All checks pass');
  strictEqual(r.checkedAt, AT.toISOString());
  console.log('  ✓ listo');
}

function testNoUsdcTrustline() {
  const r = evaluateAgentReadiness(base({ horizon: account('20') }));
  strictEqual(r.verdict, 'blocked');
  strictEqual(r.headline, 'Solo retiros');
  strictEqual(r.perFlow.cashout.verdict, 'ready', 'The app creates the trustline when releasing');
  strictEqual(r.perFlow.cashout.reason, 'La app activa USDC al liberar');
  strictEqual(r.perFlow.deposit.verdict, 'blocked');
  strictEqual(r.perFlow.deposit.reason, 'Falta activar USDC');
  strictEqual(r.action, 'Activar USDC en su wallet');
  strictEqual(r.xlm.required, '0.6000000', 'Cashout needs the trustline reserve');

  const wrongIssuer = evaluateAgentReadiness(base({ horizon: account('20', [usdc('100', { asset_issuer: OTHER_ISSUER })]) }));
  strictEqual(wrongIssuer.perFlow.deposit.reason, 'Falta activar USDC', 'A USDC of another issuer does not count');
  console.log('  ✓ sin trustline de USDC (y USDC de otro emisor)');

  // Sin emisor configurado, una trustline de cualquier emisor no prueba nada.
  const noIssuer = evaluateAgentReadiness(base({
    asset: { code: 'USDC', issuer: null },
    horizon: account('20', [usdc('100', { asset_issuer: OTHER_ISSUER })]),
  }));
  strictEqual(noIssuer.verdict, 'unverifiable', 'Without issuer the trustline cannot be verified');
  strictEqual(noIssuer.perFlow.cashout.verdict, 'unverifiable');
  strictEqual(noIssuer.perFlow.deposit.verdict, 'unverifiable');
  strictEqual(noIssuer.checks.find((c) => c.key === 'trustline')?.ok, null);
  strictEqual(noIssuer.action, null);
  const noIssuerBanned = evaluateAgentReadiness(base({
    asset: { code: 'USDC', issuer: null },
    account: { ...ACTIVE, banned: true },
    horizon: account('20', [usdc('100')]),
  }));
  strictEqual(noIssuerBanned.verdict, 'blocked', 'A blocked account stays blocked');
  console.log('  ✓ sin emisor del activo → no verificable');
}

function testNoXlm() {
  const r = evaluateAgentReadiness(base({ horizon: account('1.5', [usdc('100')]) })); // 1.5 - 1.5 = 0
  strictEqual(r.verdict, 'blocked');
  strictEqual(r.headline, 'No puede operar');
  strictEqual(r.perFlow.cashout.reason, 'Faltan XLM');
  strictEqual(r.perFlow.deposit.reason, 'Faltan XLM');
  strictEqual(r.action, 'Agregar XLM a su wallet');
  strictEqual(r.xlm.spendable, '0.0000000');
  console.log('  ✓ sin XLM');
}

function testSuspendedAndBanned() {
  for (const [flag, label] of [['suspended', 'Cuenta suspendida'], ['banned', 'Cuenta bloqueada'], ['deleted', 'Cuenta borrada']] as const) {
    const r = evaluateAgentReadiness(base({ account: { ...ACTIVE, [flag]: true } }));
    strictEqual(r.verdict, 'blocked', `${flag} is never ready`);
    strictEqual(r.headline, label);
    strictEqual(r.perFlow.cashout.reason, label);
    strictEqual(r.action, null, 'Support resolves it, not the agent wallet');
    strictEqual(r.xlm.spendable, '18.5000000', 'Figures are still returned');
  }
  const pending = evaluateAgentReadiness(base({ account: { ...ACTIVE, providerStatus: 'pending_verification' } }));
  strictEqual(pending.verdict, 'blocked');
  strictEqual(pending.headline, 'No es agente activo');
  console.log('  ✓ suspendido, bloqueado, borrado y alta pendiente');
}

// T14: la misma regla que el alta. Wallet lista no basta.
function testEnrollmentRule() {
  const cases: Array<[string, Partial<typeof ENROLLED>, string, string, string]> = [
    ['KYC vencido (nivel vigente 0)', { effectiveKycLevel: 0 }, 'Identidad sin verificar o vencida', 'kyc',
      'Sin verificación de identidad vigente; se exige nivel 1'],
    ['solo Etherfuse', { effectiveKycLevel: 0, kycProvider: 'etherfuse' }, 'Identidad sin verificar o vencida', 'kyc',
      'Sin verificación de identidad vigente; se exige nivel 1'],
    ['sin zona', { hasLocation: false }, 'Alta incompleta', 'profile', 'Falta la zona'],
    ['sin términos', { termsConfirmed: false }, 'Alta incompleta', 'profile', 'Faltan los términos'],
  ];
  for (const [name, over, headline, key, detail] of cases) {
    const r = evaluateAgentReadiness(base({ account: { ...ACTIVE, enrollment: { ...ENROLLED, ...over } } }));
    strictEqual(r.verdict, 'blocked', `${name}: never ready`);
    strictEqual(r.headline, headline, name);
    strictEqual(r.perFlow.cashout.verdict, 'blocked', name);
    strictEqual(r.perFlow.deposit.verdict, 'blocked', name);
    strictEqual(r.action, null, `${name}: not a wallet action`);
    const check = r.checks.find((c) => c.key === key)!;
    strictEqual(check.ok, false, name);
    strictEqual(check.detail, detail, name);
    strictEqual(r.checks.find((c) => c.key === 'micopay')!.ok, true, `${name}: account itself is fine`);
    strictEqual(r.xlm.spendable, '18.5000000', `${name}: figures still returned`);
  }
  // Horizon caído o cuenta inexistente: el KYC sigue mandando sobre «No verificable».
  const down = evaluateAgentReadiness(base({ horizon: 'error', account: { ...ACTIVE, enrollment: { ...ENROLLED, effectiveKycLevel: 0 } } }));
  strictEqual(down.verdict, 'blocked');
  strictEqual(down.headline, 'Identidad sin verificar o vencida');
  strictEqual(down.checks.find((c) => c.key === 'kyc')!.ok, false);
  const missing = evaluateAgentReadiness(base({ horizon: null, account: { ...ACTIVE, enrollment: { ...ENROLLED, effectiveKycLevel: 0 } } }));
  strictEqual(missing.headline, 'Identidad sin verificar o vencida');
  strictEqual(missing.action, null);
  // Suspendido manda sobre el KYC.
  const both = evaluateAgentReadiness(base({ account: { ...ACTIVE, suspended: true, enrollment: { ...ENROLLED, effectiveKycLevel: 0 } } }));
  strictEqual(both.headline, 'Cuenta suspendida');
  // Listo: las tres casillas de MicoPay en verde.
  const ready = evaluateAgentReadiness(base({}));
  deepStrictEqual(ready.checks.slice(0, 3).map((c) => [c.key, c.ok]), [['micopay', true], ['kyc', true], ['profile', true]]);
  console.log('  ✓ KYC vencido, solo Etherfuse, sin zona y sin términos nunca dicen «Listo»');
}

function testHorizonDown() {
  const r = evaluateAgentReadiness(base({ horizon: 'error' }));
  strictEqual(r.verdict, 'unverifiable', 'Horizon down is never ready');
  strictEqual(r.headline, 'No verificable');
  strictEqual(r.checkedAt, null);
  deepStrictEqual(r.xlm, { balance: null, spendable: null, required: null });
  // Lo de MicoPay (cuenta, KYC, alta) sale de la base; lo de la red queda sin saber.
  ok(r.checks.filter((c) => !['micopay', 'kyc', 'profile'].includes(c.key)).every((c) => c.ok === null));

  const banned = evaluateAgentReadiness(base({ horizon: 'error', account: { ...ACTIVE, banned: true } }));
  strictEqual(banned.verdict, 'blocked', 'A banned account is blocked even without Horizon');
  console.log('  ✓ Horizon caído');
}

function testAccountNotFound() {
  const r = evaluateAgentReadiness(base({ horizon: null }));
  strictEqual(r.verdict, 'blocked');
  strictEqual(r.perFlow.cashout.reason, 'La cuenta no existe en la red');
  strictEqual(r.action, 'Fondear su wallet con XLM para activarla');
  console.log('  ✓ cuenta inexistente');
}

function testNotAuthorized() {
  const r = evaluateAgentReadiness(base({ horizon: account('20', [usdc('100', { is_authorized: false })]) }));
  strictEqual(r.verdict, 'blocked');
  strictEqual(r.perFlow.cashout.reason, 'USDC no autorizado por el emisor');
  strictEqual(r.perFlow.deposit.reason, 'USDC no autorizado por el emisor');
  strictEqual(r.action, 'Pedir al emisor que autorice USDC');
  strictEqual(r.checks.find((c) => c.key === 'authorized')?.ok, false);
  console.log('  ✓ trustline no autorizada');
}

function testDepositAmount() {
  const short = evaluateAgentReadiness(base({ lockAmount: 150 }));
  strictEqual(short.perFlow.deposit.verdict, 'blocked');
  strictEqual(short.perFlow.deposit.reason, 'Saldo de USDC menor al importe más la comisión');
  strictEqual(short.headline, 'Solo retiros');
  strictEqual(short.action, 'Agregar USDC a su wallet');

  const enough = evaluateAgentReadiness(base({ lockAmount: 100 }));
  strictEqual(enough.perFlow.deposit.verdict, 'ready');

  const empty = evaluateAgentReadiness(base({ horizon: account('20', [usdc('0')]) }));
  strictEqual(empty.perFlow.deposit.reason, 'Sin saldo de USDC');
  console.log('  ✓ depósito: saldo contra importe más comisión');
}

function testNativeXlm() {
  const r = evaluateAgentReadiness(base({ asset: { code: 'XLM', issuer: null }, horizon: account('20', [], 0) }));
  strictEqual(r.verdict, 'ready');
  ok(!r.checks.some((c) => c.key === 'trustline'), 'Native XLM needs no trustline');
  // 20 - 2*0.5 = 19 gastables; para bloquear se reserva la comision: 18.9
  strictEqual(r.asset.spendable, '18.9000000');
  const short = evaluateAgentReadiness(base({ asset: { code: 'XLM', issuer: null }, horizon: account('20', [], 0), lockAmount: 19 }));
  strictEqual(short.perFlow.deposit.verdict, 'blocked', 'The lock fee comes out of the same XLM');
  console.log('  ✓ XLM nativo');
}

async function testReadHorizonAccount() {
  const res = (status: number, body: unknown = {}) => async () => ({ ok: status < 400, status, json: async () => body });
  strictEqual(await readHorizonAccount('public', 'G', res(404)), null);
  strictEqual(await readHorizonAccount('public', 'G', res(503)), 'error');
  strictEqual(await readHorizonAccount('public', 'G', async () => { throw new Error('down'); }), 'error');
  let url = '';
  await readHorizonAccount('testnet', 'GABC', async (u) => { url = u; return { ok: true, status: 200, json: async () => account('1') }; });
  strictEqual(url, 'https://horizon-testnet.stellar.org/accounts/GABC', 'Reads the Horizon of the requested network');
  console.log('  ✓ lectura de Horizon por red, sin lanzar');
}

async function main() {
  testReady();
  testNoUsdcTrustline();
  testNoXlm();
  testSuspendedAndBanned();
  testEnrollmentRule();
  testHorizonDown();
  testAccountNotFound();
  testNotAuthorized();
  testDepositAmount();
  testNativeXlm();
  await testReadHorizonAccount();
  console.log('\nAll agent readiness tests passed.');
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
