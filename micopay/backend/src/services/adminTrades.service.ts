/**
 * B5 (micopay-admin#15): operaciones para la consola de soporte.
 *
 * Solo lectura. Las listas usan el ultimo estado conciliado que ya guarda la
 * fila (`chain_checked_at`, `chain_review_reason`); `get_trade` en vivo solo al
 * abrir una operacion, y solo si quien llama inyecta el lector (la ruta lo hace
 * cuando la red pedida es la del backend: ninguna lectura cruza redes).
 *
 * Fuera de este archivo: la ruta (espera A4) y `/cases` (espera A10).
 */

import { decideReconciliation } from './escrowReconciliation.service.js';
import type { OnChainEscrowTrade } from './stellar.service.js';

export type AdminNetwork = 'public' | 'testnet';
export type TradeFilter = 'all' | 'open' | 'attention';
export type ChainState = 'Locked' | 'Released' | 'Refunded' | null;

export interface ChainView {
  state: ChainState;
  source: 'event' | 'rpc' | 'unknown';
  checkedAt: string | null;
  matches: boolean | null;
}

export interface TradeSummary {
  id: string;
  network: AdminNetwork | null;
  flow: 'deposit' | 'cashout';
  asset: string;
  amount: string;
  status: string;
  chain: ChainView;
  reviewReason: string | null;
  client: { id: string; username: string };
  agent: { id: string; username: string } | null;
  createdAt: string;
}

export type TxKind = 'lock' | 'release' | 'refund' | 'decline' | 'report';

export interface TradeDetail extends TradeSummary {
  contractId: string | null;
  capabilities: { decline: boolean; reportPaid: boolean };
  txs: Array<{ kind: TxKind; hash: string; at: string }>;
  cashHandoff: { at: string } | null;
  claim: { status: string; at: string } | null;
  paidReport: { ledger: number; protectedUntilLedger: number } | null;
  refundStartedAt: string | null;
  refundCause: 'decline' | 'timeout' | 'unknown' | null;
  timeoutLedger: number | null;
}

export interface Reader {
  getOne<T = any>(text: string, params?: any[]): Promise<T | null>;
  getMany<T = any>(text: string, params?: any[]): Promise<T[]>;
}

export const OPEN_STATUSES = ['pending', 'locked', 'revealing'] as const;
export const PAGE_MAX = 50;

const UNKNOWN: ChainView = { state: null, source: 'unknown', checkedAt: null, matches: null };
const STATE_BY_STATUS: Record<string, Exclude<ChainState, null>> = {
  locked: 'Locked',
  revealing: 'Locked',
  completed: 'Released',
  refunded: 'Refunded',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : new Date(d).toISOString();

/** Stroops a cadena decimal: al menos 2 decimales, sin ceros de mas. */
export function formatStroops(stroops: bigint | string | number): string {
  const v = BigInt(stroops);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / 10_000_000n;
  let frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  if (frac.length < 2) frac = frac.padEnd(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/**
 * Lo que se sabe de la cadena sin leerla: lo que dejo la conciliacion.
 * - Marcada para revision: no coincide; el estado en cadena no se guarda.
 * - Leida sin marca: la conciliacion corrige o marca toda diferencia, asi que
 *   el contrato esta en el estado que implica la fila.
 * - Leida antes del ultimo cambio de estado de la fila: lo leido ya no dice
 *   nada del estado actual; no verificable hasta la siguiente lectura.
 * - Nunca leida: no verificable.
 */
export function chainViewFromRow(row: {
  status: string;
  chain_review_reason?: string | null;
  chain_review_at?: Date | string | null;
  chain_checked_at?: Date | string | null;
  /** Ultimo cambio de estado de la fila (auditoria o completed_at). */
  status_changed_at?: Date | string | null;
}): ChainView {
  if (row.chain_review_reason) {
    return { state: null, source: 'rpc', checkedAt: iso(row.chain_review_at ?? row.chain_checked_at), matches: false };
  }
  if (!row.chain_checked_at) return UNKNOWN;
  const checkedAt = iso(row.chain_checked_at)!;
  if (row.status_changed_at && new Date(row.status_changed_at) > new Date(checkedAt)) {
    return { state: null, source: 'rpc', checkedAt, matches: null };
  }
  const state = STATE_BY_STATUS[row.status] ?? null;
  return { state, source: 'rpc', checkedAt: iso(row.chain_checked_at), matches: state ? true : null };
}

/** Lectura en vivo: misma regla que la conciliacion para decidir si coincide. */
export function chainViewFromLive(
  row: { status: string; lock_tx_hash?: string | null; funds_timeout_ledger?: number | null },
  onChain: OnChainEscrowTrade | null,
  expected: { seller: string | null; buyer: string | null; amountStroops: bigint },
  at: Date,
): ChainView {
  const action = decideReconciliation(row, onChain, expected);
  // Sin escrow en cadena y nada que reclamar (p. ej. pending sin lock): no hay con que comparar.
  const matches = !onChain && action.kind === 'none' ? null : action.kind === 'none' || action.kind === 'capture_timeout';
  return { state: onChain?.status ?? null, source: 'rpc', checkedAt: at.toISOString(), matches };
}

/**
 * Causa del reembolso segun la auditoria. `decline` lo escriben la ruta y el
 * listener; un refund con hash y sin decline es el de vencimiento (el contrato
 * solo lo acepta pasado el plazo); si solo la conciliacion vio `Refunded`, no
 * se sabe.
 */
export function refundCauseFrom(status: string, events: Array<Record<string, any> | null>): TradeDetail['refundCause'] {
  if (status !== 'refunded') return null;
  if (events.some((m) => m?.settlement === 'decline' || m?.refund_kind === 'decline')) return 'decline';
  if (events.some((m) => m?.refund_tx_hash)) return 'timeout';
  return 'unknown';
}

// Con microsegundos, como los guarda Postgres: con milisegundos se saltaban
// las filas del mismo milisegundo que la ultima de la pagina.
const CURSOR_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/** `createdAt` es `created_cursor` de la consulta (texto UTC con microsegundos). */
export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`).toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined): { createdAt: string; id: string } | null {
  if (!cursor) return null;
  const [createdAt, id] = Buffer.from(cursor, 'base64url').toString().split('|');
  if (!createdAt || !id || !CURSOR_TS.test(createdAt) || Number.isNaN(Date.parse(createdAt)) || !UUID.test(id)) {
    throw new Error('INVALID_CURSOR');
  }
  return { createdAt, id };
}

const SELECT = `
  SELECT t.id, t.network, t.flow, t.asset_code, t.amount_stroops, t.status,
         t.chain_review_reason, t.chain_review_at, t.chain_checked_at, t.created_at,
         to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_cursor,
         GREATEST(t.completed_at, (SELECT max(al.occurred_at) FROM audit_log al
                                    WHERE al.trade_id = t.id AND al.from_state <> al.to_state)) AS status_changed_at,
         t.provider_id, t.escrow_contract_id, t.lock_tx_hash, t.release_tx_hash,
         t.locked_at, t.completed_at, t.funds_timeout_ledger, t.refund_started_at,
         t.secret_hash, t.seller_id, t.buyer_id,
         c.id AS client_id, c.username AS client_username,
         a.id AS agent_id, a.username AS agent_username,
         -- Una cuenta borrada conserva su direccion en deleted_stellar_address: el escrow se pacto con ella.
         COALESCE(s.stellar_address, s.deleted_stellar_address) AS seller_address,
         COALESCE(b.stellar_address, b.deleted_stellar_address) AS buyer_address
    FROM trades t
    JOIN users c ON c.id = CASE WHEN t.provider_id = t.seller_id THEN t.buyer_id ELSE t.seller_id END
    LEFT JOIN users a ON a.id = t.provider_id
    JOIN users s ON s.id = t.seller_id
    JOIN users b ON b.id = t.buyer_id`;

// Una operacion pide atencion si la conciliacion la marco o tiene un reclamo abierto.
// Exportada: la ficha de una persona (A5) cuenta con la misma regla que esta lista.
export const ATTENTION = `(t.chain_review_reason IS NOT NULL
  OR EXISTS (SELECT 1 FROM trade_cash_claims cc WHERE cc.trade_id = t.id AND cc.status = 'open'))`;

function toSummary(r: any): TradeSummary {
  return {
    id: r.id,
    network: r.network === 'public' || r.network === 'testnet' ? r.network : null,
    flow: r.flow,
    asset: r.asset_code,
    amount: formatStroops(r.amount_stroops),
    status: r.status,
    chain: chainViewFromRow(r),
    reviewReason: r.chain_review_reason ?? null,
    client: { id: r.client_id, username: r.client_username ?? '' },
    agent: r.agent_id ? { id: r.agent_id, username: r.agent_username ?? '' } : null,
    createdAt: iso(r.created_at)!,
  };
}

/** `unverified` = sin red acreditada (NULL o marcada asi). */
function networkClause(network: AdminNetwork | 'unverified', params: any[]): string {
  if (network === 'unverified') return `(t.network IS NULL OR t.network = 'unverified')`;
  params.push(network);
  return `t.network = $${params.length}`;
}

export async function listTrades(
  db: Reader,
  opts: { network?: AdminNetwork | 'unverified'; filter?: TradeFilter; cursor?: string | null; userId?: string; limit?: number },
): Promise<{ items: TradeSummary[]; nextCursor: string | null }> {
  const asked = Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : PAGE_MAX;
  const limit = Math.min(Math.max(asked, 1), PAGE_MAX);
  const params: any[] = [];
  const where = [networkClause(opts.network ?? 'public', params)];

  if (opts.filter === 'open') {
    params.push([...OPEN_STATUSES]);
    where.push(`t.status = ANY($${params.length})`);
  } else if (opts.filter === 'attention') {
    where.push(ATTENTION);
  }
  if (opts.userId) {
    params.push(opts.userId);
    where.push(`(t.seller_id = $${params.length} OR t.buyer_id = $${params.length})`);
  }
  const after = decodeCursor(opts.cursor);
  if (after) {
    params.push(after.createdAt, after.id);
    where.push(`(t.created_at, t.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(limit + 1);

  const rows = await db.getMany(
    `${SELECT} WHERE ${where.join(' AND ')} ORDER BY t.created_at DESC, t.id DESC LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toSummary),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_cursor, last.id) : null,
  };
}

/**
 * Una operacion por su ID exacto, en la red que sea: la busqueda de la consola
 * (A5) no sabe la red. `network` viene en el resumen (null = sin red acreditada).
 */
export async function findTradeSummary(db: Reader, id: string): Promise<TradeSummary | null> {
  if (!UUID.test(id)) return null;
  const row = await db.getOne(`${SELECT} WHERE t.id = $1`, [id]);
  return row ? toSummary(row) : null;
}

export interface DetailDeps {
  /** Funciones del contrato; solo las conoce el backend de esa red. */
  capabilities?: (row: { escrow_contract_id: string | null; asset_code: string }) => { decline: boolean; reportPaid: boolean };
  /** `get_trade` en vivo. Si lanza, la cadena queda como no verificable. */
  readChain?: (row: Record<string, any>) => Promise<OnChainEscrowTrade | null>;
  now?: () => Date;
}

/**
 * Detalle de una operacion de esa red; null si no existe en esa red.
 * `unverified` abre las que no tienen red acreditada; la ruta no inyecta
 * lector ni capacidades para ellas (no se sabe a que red preguntar).
 */
export async function getTradeDetail(
  db: Reader,
  id: string,
  network: AdminNetwork | 'unverified',
  deps: DetailDeps = {},
): Promise<TradeDetail | null> {
  if (!UUID.test(id)) return null;
  const params: any[] = [id];
  const row = await db.getOne(`${SELECT} WHERE t.id = $1 AND ${networkClause(network, params)}`, params);
  if (!row) return null;

  // En serie: el lector puede ser un solo cliente (transaccion), que no admite consultas en paralelo.
  const audit = await db.getMany<{ to_state: string; metadata: any; occurred_at: Date }>(
    `SELECT to_state, metadata, occurred_at FROM audit_log WHERE trade_id = $1 ORDER BY occurred_at ASC`,
    [id],
  );
  const handoff = await db.getOne<{ confirmed_at: Date }>('SELECT confirmed_at FROM trade_cash_handoffs WHERE trade_id = $1', [id]);
  const claim = await db.getOne<{ status: string; created_at: Date }>('SELECT status, created_at FROM trade_cash_claims WHERE trade_id = $1', [id]);
  const metas = audit.map((e) => ({
    ...e,
    metadata: (typeof e.metadata === 'string' ? JSON.parse(e.metadata) : e.metadata) as Record<string, any> | null,
  }));

  const txs: TradeDetail['txs'] = [];
  if (row.lock_tx_hash) txs.push({ kind: 'lock', hash: row.lock_tx_hash, at: iso(row.locked_at ?? row.created_at)! });
  for (const e of metas) {
    const m = e.metadata;
    if (m?.paid_report_tx_hash) txs.push({ kind: 'report', hash: m.paid_report_tx_hash, at: iso(e.occurred_at)! });
    if (e.to_state === 'refunded' && m?.refund_tx_hash) {
      const kind: TxKind = m.settlement === 'decline' || m.refund_kind === 'decline' ? 'decline' : 'refund';
      txs.push({ kind, hash: m.refund_tx_hash, at: iso(e.occurred_at)! });
    }
  }
  // En un reembolso la ruta guarda el hash del refund en release_tx_hash: solo es release si se completo.
  if (row.status === 'completed' && row.release_tx_hash) {
    txs.push({ kind: 'release', hash: row.release_tx_hash, at: iso(row.completed_at ?? row.created_at)! });
  }
  const seen = new Set<string>();
  const uniqueTxs = txs
    .filter((t) => (seen.has(`${t.kind}:${t.hash}`) ? false : (seen.add(`${t.kind}:${t.hash}`), true)))
    .sort((a, b) => a.at.localeCompare(b.at));

  let chain = chainViewFromRow(row);
  let timeoutLedger: number | null = row.funds_timeout_ledger ?? null;
  if (deps.readChain) {
    try {
      const onChain = await deps.readChain(row);
      chain = chainViewFromLive(
        row,
        onChain,
        { seller: row.seller_address, buyer: row.buyer_address, amountStroops: BigInt(row.amount_stroops) },
        (deps.now ?? (() => new Date()))(),
      );
      timeoutLedger = onChain?.timeoutLedger ?? timeoutLedger;
    } catch {
      chain = UNKNOWN; // RPC caido: «No verificable», nunca un 500 de toda la respuesta.
    }
  }

  return {
    ...toSummary(row),
    chain,
    contractId: row.escrow_contract_id ?? null,
    capabilities: deps.capabilities?.(row) ?? { decline: false, reportPaid: false },
    txs: uniqueTxs,
    cashHandoff: handoff ? { at: iso(handoff.confirmed_at)! } : null,
    claim: claim ? { status: claim.status, at: iso(claim.created_at)! } : null,
    // El ledger de la constancia no se guarda en la base; llega con los eventos de B4.
    paidReport: null,
    refundStartedAt: iso(row.refund_started_at),
    refundCause: refundCauseFrom(row.status, metas.filter((e) => e.to_state === 'refunded').map((e) => e.metadata)),
    timeoutLedger,
  };
}
