/**
 * B3 (micopay-admin#13): inventario de operaciones por red. SOLO LECTURA.
 *
 * Produccion opera en mainnet, pero `trades` conserva operaciones de testnet y
 * no guarda la red. Aqui se acredita la red de cada operacion:
 *
 * - Con `escrow_contract_id`: la red sale del contrato (listas conocidas).
 * - Sin el: el contrato de su activo en la configuracion de la red en que se
 *   creo. Antes de `mainnetSince` solo existia testnet.
 * - Si no se puede acreditar: `unverified` («No verificable»).
 *
 * Las operaciones con fondos posiblemente en el contrato (abiertas, vencidas
 * o canceladas sin liquidacion, con o sin `lock_tx_hash`) se leen en cadena:
 * `cancelled` en PostgreSQL no prueba el resultado en cadena.
 */
import { createHash } from 'crypto';

export type InventoryNetwork = 'public' | 'testnet' | 'unverified';

export interface InventoryConfig {
  /** Contratos del escrow por red (todas las instancias, actuales y viejas). */
  contracts: { public: readonly string[]; testnet: readonly string[] };
  /** Contrato de testnet de las operaciones anteriores a `escrow_contract_id`. */
  testnetLegacyContract: string | null;
  /** Activo -> contrato de testnet, para las anteriores sin legacy. */
  testnetContractByAsset: Readonly<Record<string, string>>;
  /** Desde cuando produccion opera en mainnet. */
  mainnetSince: Date;
}

export interface InventoryTradeRow {
  id: string;
  status: string;
  asset_code: string | null;
  escrow_contract_id: string | null;
  secret_hash: string | null;
  lock_tx_hash: string | null;
  release_tx_hash: string | null;
  created_at: string | Date;
}

export type ChainReading =
  | { state: 'Locked' | 'Released' | 'Refunded' }
  /** El contrato no conoce ese trade_id (`TradeNotFound`). */
  | { state: 'not_found' }
  | { state: 'error'; detail: string };

export interface InventoryEntry {
  tradeId: string;
  status: string;
  asset: string;
  createdAt: string;
  network: InventoryNetwork;
  contractId: string | null;
  /** De donde sale la red. */
  basis: 'contract' | 'config_at_creation' | 'none';
  reason: string | null;
  /** Solo en las que pueden tener fondos en el contrato. */
  chain: ChainReading | null;
}

/**
 * Operaciones cuyo resultado en cadena hay que leer: las que no tienen
 * liquidacion registrada y no se cerraron como completada o reembolsada.
 *
 * No se exige `lock_tx_hash`: un lock que llego a la red pero que la app nunca
 * confirmo (N1, lock huerfano) deja la fila en `pending` o `cancelled` sin hash
 * y con los fondos en el contrato. Antes de WP2 ni siquiera se guardaba el hash
 * del envio, asi que la cadena es la unica forma de saberlo. Si nunca hubo
 * lock, `get_trade` responde `not_found`.
 */
export function needsChainRead(t: InventoryTradeRow): boolean {
  if (t.release_tx_hash) return false;
  return ['pending', 'locked', 'revealing', 'cancelled', 'expired', 'disputed'].includes(t.status);
}

/** trade_id del contrato: sha256 de los bytes de `secret_hash`. */
export function contractTradeId(secretHash: string | null): Buffer | null {
  if (!secretHash || !/^[0-9a-f]{64}$/i.test(secretHash)) return null;
  return createHash('sha256').update(Buffer.from(secretHash, 'hex')).digest();
}

export function classifyTrade(
  t: InventoryTradeRow,
  cfg: InventoryConfig,
): Omit<InventoryEntry, 'chain'> {
  const createdAt = new Date(t.created_at);
  const base = {
    tradeId: t.id,
    status: t.status,
    asset: (t.asset_code ?? 'XLM').toUpperCase(),
    createdAt: createdAt.toISOString(),
  };

  if (t.escrow_contract_id) {
    const c = t.escrow_contract_id;
    const inPublic = cfg.contracts.public.includes(c);
    const inTestnet = cfg.contracts.testnet.includes(c);
    if (inPublic && !inTestnet) return { ...base, network: 'public', contractId: c, basis: 'contract', reason: null };
    if (inTestnet && !inPublic) return { ...base, network: 'testnet', contractId: c, basis: 'contract', reason: null };
    return {
      ...base, network: 'unverified', contractId: c, basis: 'none',
      reason: inPublic ? 'contrato en las dos listas' : 'contrato desconocido',
    };
  }

  if (createdAt < cfg.mainnetSince) {
    const c = cfg.testnetLegacyContract ?? cfg.testnetContractByAsset[base.asset] ?? null;
    if (c) return { ...base, network: 'testnet', contractId: c, basis: 'config_at_creation', reason: null };
    return { ...base, network: 'unverified', contractId: null, basis: 'none', reason: `sin contrato de testnet para ${base.asset}` };
  }

  return {
    ...base, network: 'unverified', contractId: null, basis: 'none',
    reason: 'sin escrow_contract_id y creada con mainnet activo',
  };
}

export async function buildInventory(
  trades: readonly InventoryTradeRow[],
  cfg: InventoryConfig,
  readChain: (network: 'public' | 'testnet', contractId: string, tradeId: Buffer) => Promise<ChainReading>,
): Promise<InventoryEntry[]> {
  const out: InventoryEntry[] = [];
  for (const t of trades) {
    const entry: InventoryEntry = { ...classifyTrade(t, cfg), chain: null };
    if (needsChainRead(t)) {
      const id = contractTradeId(t.secret_hash);
      if (entry.network === 'unverified' || !entry.contractId) {
        entry.chain = { state: 'error', detail: 'red no acreditada' };
      } else if (!id) {
        entry.chain = { state: 'error', detail: 'secret_hash invalido' };
      } else {
        try {
          entry.chain = await readChain(entry.network, entry.contractId, id);
        } catch (err: any) {
          entry.chain = { state: 'error', detail: String(err?.message ?? err) };
        }
      }
    }
    out.push(entry);
  }
  return out;
}

export function summarize(entries: readonly InventoryEntry[]) {
  const byNetwork: Record<string, Record<string, number>> = {};
  const chain: Record<string, Record<string, number>> = {};
  for (const e of entries) {
    byNetwork[e.network] ??= {};
    byNetwork[e.network][e.status] = (byNetwork[e.network][e.status] ?? 0) + 1;
    if (e.chain) {
      const key = `${e.network}:${e.status}`;
      chain[key] ??= {};
      chain[key][e.chain.state] = (chain[key][e.chain.state] ?? 0) + 1;
    }
  }
  return { total: entries.length, byNetwork, chain };
}
