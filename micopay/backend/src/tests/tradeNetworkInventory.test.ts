/**
 * B3 (micopay-admin#13): clasificacion por red del inventario de operaciones.
 * Logica pura, sin base ni red.
 */
import { deepStrictEqual, ok, strictEqual } from 'assert';
import {
  buildInventory,
  classifyTrade,
  contractTradeId,
  needsChainRead,
  summarize,
  type InventoryConfig,
  type InventoryTradeRow,
} from '../services/tradeNetworkInventory.js';

const PUB_XLM = 'CPUBXLM';
const TEST_XLM = 'CTESTXLM';
const TEST_USDC = 'CTESTUSDC';
const TEST_LEGACY = 'CTESTLEGACY';
const HASH = 'ab'.repeat(32);

const cfg: InventoryConfig = {
  contracts: { public: [PUB_XLM], testnet: [TEST_XLM, TEST_USDC, TEST_LEGACY] },
  testnetLegacyContract: TEST_LEGACY,
  testnetContractByAsset: { XLM: TEST_XLM, USDC: TEST_USDC },
  mainnetSince: new Date('2026-11-27T00:00:00Z'),
};

function row(over: Partial<InventoryTradeRow>): InventoryTradeRow {
  return {
    id: 't', status: 'completed', asset_code: 'XLM', escrow_contract_id: null, secret_hash: HASH,
    lock_tx_hash: 'lock', release_tx_hash: 'rel', created_at: '2026-10-01T00:00:00Z', ...over,
  };
}

function testContractDecidesNetwork() {
  strictEqual(classifyTrade(row({ escrow_contract_id: PUB_XLM }), cfg).network, 'public');
  strictEqual(classifyTrade(row({ escrow_contract_id: TEST_USDC }), cfg).network, 'testnet');
  const unknown = classifyTrade(row({ escrow_contract_id: 'COTHER' }), cfg);
  strictEqual(unknown.network, 'unverified');
  strictEqual(unknown.reason, 'contrato desconocido');
  const both = classifyTrade(row({ escrow_contract_id: PUB_XLM }), {
    ...cfg, contracts: { public: [PUB_XLM], testnet: [PUB_XLM] },
  });
  strictEqual(both.network, 'unverified', 'A contract in both lists is not credited');
  console.log('  ✓ escrow_contract_id decides the network');
}

function testLegacyWithoutContract() {
  const old = classifyTrade(row({ created_at: '2026-09-01T00:00:00Z' }), cfg);
  strictEqual(old.network, 'testnet');
  strictEqual(old.contractId, TEST_LEGACY);
  strictEqual(old.basis, 'config_at_creation');

  const byAsset = classifyTrade(row({ asset_code: 'usdc' }), { ...cfg, testnetLegacyContract: null });
  strictEqual(byAsset.contractId, TEST_USDC, 'Without legacy, the asset contract of testnet');

  const noConfig = classifyTrade(row({ asset_code: 'EURC' }), { ...cfg, testnetLegacyContract: null });
  strictEqual(noConfig.network, 'unverified');

  const afterMainnet = classifyTrade(row({ created_at: '2026-12-01T00:00:00Z' }), cfg);
  strictEqual(afterMainnet.network, 'unverified', 'No contract after mainnet → not credited');
  console.log('  ✓ trades without escrow_contract_id use the config at creation');
}

function testWhichTradesAreReadOnChain() {
  ok(needsChainRead(row({ status: 'locked', release_tx_hash: null })));
  ok(needsChainRead(row({ status: 'cancelled', release_tx_hash: null })), 'cancelled does not prove the chain result');
  // N1: un lock que llego a la red sin que la app lo confirmara deja la fila
  // sin lock_tx_hash y con los fondos en el contrato.
  ok(needsChainRead(row({ status: 'pending', lock_tx_hash: null, release_tx_hash: null })), 'orphan lock: pending without lock_tx_hash is read');
  ok(needsChainRead(row({ status: 'cancelled', lock_tx_hash: null, release_tx_hash: null })), 'orphan lock: cancelled without lock_tx_hash is read');
  ok(needsChainRead(row({ status: 'expired', release_tx_hash: null })), 'expired is allowed by the CHECK and may hold funds');
  ok(!needsChainRead(row({ status: 'refunded', release_tx_hash: null })), 'refunded is settled');
  ok(!needsChainRead(row({ status: 'cancelled' })), 'Settled (release_tx_hash) → not read');
  ok(!needsChainRead(row({ status: 'completed', release_tx_hash: null })));
  console.log('  ✓ only trades that may hold funds are read on chain');
}

function testContractTradeId() {
  strictEqual(contractTradeId(HASH)?.length, 32);
  strictEqual(contractTradeId('hash_test_1'), null);
  strictEqual(contractTradeId(null), null);
  console.log('  ✓ contract trade_id from secret_hash');
}

async function testBuildInventory() {
  const calls: string[] = [];
  const entries = await buildInventory([
    row({ id: 'a', status: 'locked', release_tx_hash: null, escrow_contract_id: PUB_XLM, created_at: '2026-12-01T00:00:00Z' }),
    row({ id: 'b', status: 'cancelled', release_tx_hash: null }),
    row({ id: 'c', status: 'revealing', release_tx_hash: null, escrow_contract_id: 'COTHER' }),
    row({ id: 'd', status: 'locked', release_tx_hash: null, escrow_contract_id: TEST_XLM }),
    row({ id: 'e', status: 'completed' }),
  ], cfg, async (network, contractId) => {
    calls.push(`${network}:${contractId}`);
    if (contractId === TEST_XLM) throw new Error('rpc down');
    return network === 'public' ? { state: 'Locked' } : { state: 'Refunded' };
  });

  deepStrictEqual(calls, [`public:${PUB_XLM}`, `testnet:${TEST_LEGACY}`, `testnet:${TEST_XLM}`]);
  deepStrictEqual(entries.map((e) => e.chain?.state ?? null), ['Locked', 'Refunded', 'error', 'error', null]);
  strictEqual(entries[2].chain && 'detail' in entries[2].chain ? entries[2].chain.detail : '', 'red no acreditada');
  strictEqual(entries[3].chain && 'detail' in entries[3].chain ? entries[3].chain.detail : '', 'rpc down',
    'A failed read is an error, never a state');

  const s = summarize(entries);
  strictEqual(s.total, 5);
  deepStrictEqual(s.byNetwork.public, { locked: 1 });
  deepStrictEqual(s.chain['testnet:cancelled'], { Refunded: 1 });
  console.log('  ✓ buildInventory reads only what it can credit and reports failures');
}

async function main() {
  testContractDecidesNetwork();
  testLegacyWithoutContract();
  testWhichTradesAreReadOnChain();
  testContractTradeId();
  await testBuildInventory();
  console.log('\nAll trade network inventory tests passed.');
}

main().catch((err) => {
  console.error('❌', err);
  process.exit(1);
});
