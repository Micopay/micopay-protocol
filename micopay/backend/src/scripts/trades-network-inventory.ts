/**
 * B3 (micopay-admin#13): inventario de operaciones por red. SOLO LECTURA.
 *
 * No escribe en la base ni firma nada: abre la sesion de PostgreSQL en modo
 * READ ONLY y lee la cadena simulando `get_trade` (sin cuenta real ni llaves).
 *
 * Uso:
 *   DATABASE_URL=... \
 *   INVENTORY_CONTRACTS_PUBLIC=C...,C... \
 *   INVENTORY_CONTRACTS_TESTNET=C...,C... \
 *   INVENTORY_TESTNET_LEGACY_CONTRACT=C...            (opcional)
 *   INVENTORY_TESTNET_CONTRACTS_BY_ASSET=XLM=C...,USDC=C...   (opcional)
 *   INVENTORY_MAINNET_SINCE=2026-11-27T00:00:00Z \
 *   INVENTORY_RPC_PUBLIC=https://...                  (para leer las de mainnet)
 *   INVENTORY_RPC_TESTNET=https://soroban-testnet.stellar.org   (por defecto)
 *   npx tsx src/scripts/trades-network-inventory.ts > inventario.json
 *
 * Salida: JSON con el resumen y una entrada por operacion. Revisarlo con Eric
 * antes de escribir nada en `trades`.
 */
import pg from 'pg';
import {
  buildInventory,
  summarize,
  type ChainReading,
  type InventoryConfig,
  type InventoryTradeRow,
} from '../services/tradeNetworkInventory.js';

function list(name: string): string[] {
  return (process.env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

function pairs(name: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of list(name)) {
    const [k, v] = p.split('=');
    if (!k || !v) throw new Error(`${name} mal formado: "${p}"`);
    out[k.trim().toUpperCase()] = v.trim();
  }
  return out;
}

/** `EscrowError::TradeNotFound`. */
const TRADE_NOT_FOUND = 3;

/**
 * Lee `get_trade` por simulacion con una cuenta de origen ficticia: no firma,
 * no envia, no necesita llaves. A diferencia de getLedgerEntries, la simulacion
 * tambien lee registros archivados (las operaciones viejas lo estan: TTL ~30 dias).
 */
export async function readTradeOnChain(
  network: 'public' | 'testnet',
  rpcUrl: string,
  contractId: string,
  tradeId: Buffer,
): Promise<ChainReading> {
  const {
    rpc, Contract, TransactionBuilder, Networks, Account, Keypair, nativeToScVal, scValToNative,
  } = await import('@stellar/stellar-sdk');
  const source = new Account(Keypair.random().publicKey(), '0');
  const tx = new TransactionBuilder(source, {
    fee: '100',
    networkPassphrase: network === 'public' ? Networks.PUBLIC : Networks.TESTNET,
  })
    .addOperation(new Contract(contractId).call('get_trade', nativeToScVal(tradeId, { type: 'bytes' })))
    .setTimeout(30)
    .build();
  const sim = await new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') }).simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    if (sim.error.includes(`Error(Contract, #${TRADE_NOT_FOUND})`)) return { state: 'not_found' };
    return { state: 'error', detail: sim.error.slice(0, 200) };
  }
  if (!sim.result) return { state: 'error', detail: 'simulacion sin resultado' };
  const raw = scValToNative(sim.result.retval) as Record<string, unknown>;
  const status = Array.isArray(raw.status) ? String(raw.status[0]) : String(raw.status);
  if (status !== 'Locked' && status !== 'Released' && status !== 'Refunded') {
    return { state: 'error', detail: `estado desconocido: ${status}` };
  }
  return { state: status };
}

async function main() {
  const since = process.env.INVENTORY_MAINNET_SINCE;
  if (!since || Number.isNaN(Date.parse(since))) throw new Error('INVENTORY_MAINNET_SINCE (fecha ISO) es obligatorio');
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL es obligatorio');

  const cfg: InventoryConfig = {
    contracts: { public: list('INVENTORY_CONTRACTS_PUBLIC'), testnet: list('INVENTORY_CONTRACTS_TESTNET') },
    testnetLegacyContract: process.env.INVENTORY_TESTNET_LEGACY_CONTRACT || null,
    testnetContractByAsset: pairs('INVENTORY_TESTNET_CONTRACTS_BY_ASSET'),
    mainnetSince: new Date(since),
  };
  const rpcUrls = {
    public: process.env.INVENTORY_RPC_PUBLIC || '',
    testnet: process.env.INVENTORY_RPC_TESTNET || 'https://soroban-testnet.stellar.org',
  };

  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  let trades: InventoryTradeRow[];
  try {
    // Toda la sesion en solo lectura: PostgreSQL rechaza cualquier escritura.
    await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    const res = await client.query<InventoryTradeRow>(
      `SELECT id, status, asset_code, escrow_contract_id, secret_hash,
              lock_tx_hash, release_tx_hash, created_at
         FROM trades
        ORDER BY created_at`,
    );
    trades = res.rows;
  } finally {
    await client.end();
  }

  const entries = await buildInventory(trades, cfg, async (network, contractId, tradeId) => {
    const url = rpcUrls[network];
    if (!url) return { state: 'error', detail: `sin RPC de ${network}` };
    return readTradeOnChain(network, url, contractId, tradeId);
  });

  process.stdout.write(JSON.stringify({
    generatedAt: new Date().toISOString(),
    config: { ...cfg, mainnetSince: cfg.mainnetSince.toISOString() },
    summary: summarize(entries),
    entries,
  }, null, 2) + '\n');
}

if (process.argv[1] && /trades-network-inventory\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(`❌ ${err?.message ?? err}`);
    process.exit(1);
  });
}
