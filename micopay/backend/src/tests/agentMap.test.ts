/**
 * B7 (micopay-admin#17): puntos del mapa de agentes.
 */
import { deepStrictEqual, ok, strictEqual } from 'assert';
import { AGENT_MAP_SQL, listAgentMap, roundCoord, type AgentMapRow } from '../services/agentMap.service.js';

const ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const USDC = { code: 'USDC', issuer: ISSUER };

const row = (over: Partial<AgentMapRow>): AgentMapRow => ({
  user_id: 'u1', username: 'ana', stellar_address: 'GANA', provider_status: 'active',
  merchant_available: true, is_suspended: false, is_banned: false, deleted_at: null,
  area_label: 'Roma Norte', latitude: '19.4194567', longitude: '-99.1623449',
  kyc_provider: 'didit', effective_kyc_level: 1, terms_confirmed_at: '2026-11-01T00:00:00Z', ...over,
});

const funded = {
  balances: [
    { asset_type: 'native', balance: '20', selling_liabilities: '0' },
    { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: ISSUER, balance: '50', is_authorized: true },
  ] as any,
  subentry_count: 1,
};

function testRoundCoord() {
  strictEqual(roundCoord('19.4194567'), 19.419);
  strictEqual(roundCoord(-99.1625), -99.162);
  strictEqual(roundCoord(null), null);
  strictEqual(roundCoord(''), null);
  strictEqual(roundCoord('x'), null);
  console.log('  ✓ redondeo a 3 decimales');
}

function testSqlReadsConfigDirectly() {
  ok(/LEFT JOIN merchant_configs/.test(AGENT_MAP_SQL), 'Agents without a config row still appear');
  ok(/provider_status <> 'not_enrolled'/.test(AGENT_MAP_SQL));
  ok(!/\b(INSERT|UPDATE|DELETE)\b/i.test(AGENT_MAP_SQL), 'Read only');
  ok(/kyc_didit_sessions/.test(AGENT_MAP_SQL) && /terms_confirmed_at/.test(AGENT_MAP_SQL),
    'Enrollment comes in the same query, not one read per agent');
  console.log('  ✓ consulta de solo lectura, sin crear filas');
}

async function testPoints() {
  const rows = [
    row({}),
    row({ user_id: 'u2', username: 'beto', latitude: null, longitude: null, area_label: null, merchant_available: false }),
    row({ user_id: 'u3', username: 'caro', is_banned: true }),
    row({ user_id: 'u4', username: 'dani', stellar_address: 'GDOWN' }),
    row({ user_id: 'u5', username: 'eli', latitude: '19.4', longitude: null }),
    row({ user_id: 'u6', username: 'fer', effective_kyc_level: 0 }),
    row({ user_id: 'u7', username: 'gaby', merchant_available: false }),
  ];
  let queries = 0;
  const seen: string[] = [];
  const points = await listAgentMap({
    network: 'testnet', asset: USDC, concurrency: 2,
    query: async (sql, params) => {
      queries++;
      strictEqual(sql, AGENT_MAP_SQL);
      strictEqual(params.length, 2, 'Didit environment and expiry');
      strictEqual(params[0], 'sandbox');
      return rows;
    },
    readHorizon: async (network, address) => {
      strictEqual(network, 'testnet', 'Never crosses networks');
      seen.push(address);
      return address === 'GDOWN' ? 'error' : funded;
    },
    now: () => new Date('2026-12-04T12:00:00Z'),
  });

  strictEqual(points.length, 7);
  strictEqual(queries, 1, 'One query for the whole map');
  deepStrictEqual(points.map((p) => p.username), ['ana', 'beto', 'caro', 'dani', 'eli', 'fer', 'gaby'], 'Order kept');
  deepStrictEqual(points[0], {
    userId: 'u1', username: 'ana', displayName: null, areaLabel: 'Roma Norte', available: true,
    account: { deleted: false, suspended: false, banned: false },
    verdict: 'ready', headline: 'Puede operar', lat: 19.419, lng: -99.162,
  });
  strictEqual(points[1].lat, null, 'No location → null');
  strictEqual(points[1].available, false);
  strictEqual(points[2].verdict, 'blocked');
  strictEqual(points[2].headline, 'Cuenta bloqueada');
  strictEqual(points[3].verdict, 'unverifiable', 'Horizon down → unverifiable');
  strictEqual(points[4].lat, null, 'Half a location is no location');
  strictEqual(points[4].lng, null);
  strictEqual(points[1].headline, 'Alta incompleta', 'No location → enrollment incomplete');
  strictEqual(points[5].verdict, 'blocked', 'Expired KYC is never ready (T14)');
  strictEqual(points[5].headline, 'Identidad sin verificar o vencida');
  strictEqual(points[6].verdict, 'ready', 'Paused: the wallet can be ready…');
  strictEqual(points[6].available, false, '…while not taking operations');
  strictEqual(seen.length, 7);
  console.log('  ✓ puntos con veredicto, disponibilidad y ubicación');
}

async function testNoAddress() {
  const [p] = await listAgentMap({
    network: 'public', asset: { code: 'XLM', issuer: null },
    query: async () => [row({ stellar_address: null })],
    readHorizon: async () => { throw new Error('should not read'); },
  });
  strictEqual(p.verdict, 'blocked', 'No wallet → cannot operate');
  console.log('  ✓ agente sin wallet');
}

async function testDeadlineWithHorizonHung() {
  // Horizon colgado: sin plazo, 20 agentes tardaban 25 s (5 s cada 4).
  const rows = Array.from({ length: 20 }, (_, i) => row({ user_id: `u${i}`, username: `ag${i}` }));
  const t0 = Date.now();
  const pts = await listAgentMap({
    network: 'testnet', asset: { code: 'XLM', issuer: null }, query: async () => rows,
    readHorizon: () => new Promise((res) => setTimeout(() => res('error'), 5000)),
    deadlineMs: 300,
  });
  const ms = Date.now() - t0;
  ok(ms < 1500, `el mapa respeta el plazo (tardó ${ms} ms)`);
  strictEqual(pts.length, 20, 'todos los agentes salen');
  ok(pts.every((p) => p.verdict === 'unverifiable'), 'los no leídos quedan No verificable');
  console.log('  ✓ plazo total con Horizon colgado');
}

async function testDeadlineKeepsFastReads() {
  // Las lecturas que llegan a tiempo se usan (cuenta inexistente → blocked, no unverifiable).
  const rows = [row({ user_id: 'rapido', username: 'rapido' }), row({ user_id: 'lento', username: 'lento' })];
  const pts = await listAgentMap({
    network: 'testnet', asset: { code: 'XLM', issuer: null }, query: async () => rows,
    readHorizon: () => new Promise((res) => setTimeout(() => res(null), 10)),
    deadlineMs: 2000,
  });
  ok(pts.every((p) => p.verdict !== 'unverifiable'), 'con Horizon a tiempo no se pierde ninguna lectura');
  console.log('  ✓ el plazo no afecta lecturas rápidas');
}

async function main() {
  testRoundCoord();
  testSqlReadsConfigDirectly();
  await testPoints();
  await testNoAddress();
  await testDeadlineWithHorizonHung();
  await testDeadlineKeepsFastReads();
  console.log('\nAll agent map tests passed.');
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
