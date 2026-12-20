import type { TradeData, TradeFlow } from '../services/api';
import { ESCROW_CATALOG, findEscrowEntry, type EscrowCatalogEntry } from '../constants/escrowCatalog';

/** Estados de una operación que sigue abierta. */
export const OPEN_TRADE_STATUSES = ['pending', 'locked', 'revealing'];

/**
 * La operación es del activo elegido y su contrato es del catálogo de este
 * build para ese activo. Una `pending` todavía se tiene que bloquear, así que
 * su contrato además tiene que aceptar operaciones nuevas.
 */
function fitsChosenEscrow(
  trade: TradeData,
  assetCode: string | null | undefined,
  catalog: readonly EscrowCatalogEntry[],
): boolean {
  if (!assetCode) return false;
  const code = assetCode.toUpperCase();
  if ((trade.asset_code ?? 'XLM').toUpperCase() !== code) return false;
  const entry = trade.escrow_contract_id ? findEscrowEntry(trade.escrow_contract_id, catalog) : undefined;
  if (!entry || entry.asset !== code) return false;
  return trade.status !== 'pending' || entry.create;
}

/**
 * WP3: decide si se retoma una operación en vez de crear otra.
 *
 *   · `retry`: la que se creó y no se pudo bloquear. Mientras siga `pending`,
 *     reintentar la usa a ella (cada reintento creaba una nueva).
 *   · `active`: las abiertas del usuario. Una con el mismo agente, flujo y
 *     monto se OFRECE (`offer`); se retoma solo cuando la persona ya la acepto
 *     (`acceptedOfferId`). Con otro monto es un conflicto que la persona decide.
 *
 * En los dos casos la operación tiene que ser del activo elegido y de un
 * contrato del catálogo; si no, es un conflicto: mismo monto en MXN no la hace
 * la misma operación.
 */
export function pickReusableTrade(input: {
  retry: TradeData | null;
  active: TradeData[];
  counterpartyId: string;
  flow: TradeFlow;
  amountMxn: number;
  /** Código del activo elegido (`trades.asset_code`); sin él no se retoma nada. */
  assetCode: string | null | undefined;
  /** Operacion que la persona ya acepto retomar. */
  acceptedOfferId?: string | null;
  catalog?: readonly EscrowCatalogEntry[];
}): { trade: TradeData | null; conflict: TradeData | null; offer: TradeData | null } {
  const { retry, active, counterpartyId, flow, amountMxn, assetCode, acceptedOfferId } = input;
  const catalog = input.catalog ?? ESCROW_CATALOG;
  if (retry && retry.status === 'pending' && fitsChosenEscrow(retry, assetCode, catalog)) {
    return { trade: retry, conflict: null, offer: null };
  }

  const sameAgent = active.find((t) =>
    (t.seller_id === counterpartyId || t.buyer_id === counterpartyId)
    && (t.flow ?? 'deposit') === flow
    && OPEN_TRADE_STATUSES.includes(t.status));
  if (!sameAgent) return { trade: null, conflict: null, offer: null };
  if (Number(sameAgent.amount_mxn) !== Number(amountMxn) || !fitsChosenEscrow(sameAgent, assetCode, catalog)) {
    return { trade: null, conflict: sameAgent, offer: null };
  }
  return sameAgent.id === acceptedOfferId
    ? { trade: sameAgent, conflict: null, offer: null }
    : { trade: null, conflict: null, offer: sameAgent };
}
