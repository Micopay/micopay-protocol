import db, { type TxClient } from './schema.js';
import { fireTradeEventReceipt } from '../services/niriumReceipt.service.js';

export interface TradeAuditEventInput {
  tradeId: string;
  fromState: string;
  toState: string;
  actor: string;
  metadata?: Record<string, unknown>;
  requestId?: string;
}

export interface TradeAuditEvent {
  id: string;
  trade_id: string;
  from_state: string;
  to_state: string;
  actor: string;
  metadata: Record<string, unknown>;
  request_id: string | null;
  occurred_at: string;
}

/** `q`: el cliente de una transaccion (`withTransaction`) para guardarlo junto con su cambio. */
export async function insertTradeAuditEvent(input: TradeAuditEventInput, q: Pick<TxClient, 'getOne'> = db): Promise<TradeAuditEvent> {
  const { tradeId, fromState, toState, actor, metadata = {}, requestId = null } = input;

  const event = await q.getOne<TradeAuditEvent>(
    `INSERT INTO audit_log (trade_id, from_state, to_state, actor, metadata, request_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, trade_id, from_state, to_state, actor, metadata, request_id, occurred_at`,
    [tradeId, fromState, toState, actor, metadata, requestId],
  );

  if (!event) {
    throw new Error('Failed to insert trade audit event');
  }

  // Recibo de Nirium de este evento: en segundo plano y en orden por trade; nunca
  // frena ni rompe la transicion. Sin NIRIUM_RECEIPT_SECRET no hace nada.
  fireTradeEventReceipt(event);

  return event;
}

export async function getAuditEventsByRequestId(requestId: string): Promise<TradeAuditEvent[]> {
  return db.getMany<TradeAuditEvent>(
    `SELECT id, trade_id, from_state, to_state, actor, metadata, request_id, occurred_at
     FROM audit_log
     WHERE request_id = $1
     ORDER BY occurred_at ASC, id ASC`,
    [requestId],
  );
}

export async function getTradeAuditTrail(tradeId: string): Promise<TradeAuditEvent[]> {
  return db.getMany<TradeAuditEvent>(
    `SELECT id, trade_id, from_state, to_state, actor, metadata, request_id, occurred_at
     FROM audit_log
     WHERE trade_id = $1
     ORDER BY occurred_at ASC, id ASC`,
    [tradeId],
  );
}
