import pino from 'pino';
import db, { type TxClient } from '../db/schema.js';
import { config } from '../config.js';
import { insertTradeAuditEvent } from '../db/audit-log.model.js';
import { escrowContractForTrade } from './escrowContract.js';
import { markLockConfirmed } from './lockAttempt.service.js';

const logger = pino({ name: 'event-dispatcher' });

// ── Types ─────────────────────────────────────────────────────────────────

/** Raw event shape from Stellar RPC getEvents. */
export interface RawContractEvent {
  id: string;
  /**
   * Contrato que emitio el evento. El `trade_id` es sha256(secret_hash) y el
   * hash es publico: cualquiera puede repetirlo en OTRA instancia del escrow.
   * Sin el contrato, un refund en B cerraba la fila de A (H1 de
   * docs/audits/AUDITORIA_ESCROW_REFERENCIA_XRPL_2026-10-29.md).
   */
  contractId?: string;
  /** False si la llamada que emitio el evento fallo: no es una liquidacion. */
  inSuccessfulContractCall?: boolean;
  topic: unknown[];
  value: unknown;
  txHash: string;
  ledger: number;
}

/** Parsed, XDR-free representation of a known escrow event. */
export interface ParsedEscrowEvent {
  type: 'locked' | 'released' | 'refunded' | 'declined' | 'reported';
  /** Contrato que emitio el evento: la identidad es contrato + trade_id. */
  contractId: string;
  /** 64-char hex of the contract's trade_id (sha256 of secret_hash). */
  contractTradeIdHex: string;
  /** Stellar RPC event ID — used in audit metadata for traceability. */
  eventId: string;
  txHash: string;
  ledger: number;
  /** Solo en `locked`: lo que el contrato bloqueo, para compararlo con la fila. */
  lock?: { seller: string; buyer: string; amount: bigint; timeoutLedger?: number };
  /** Solo en `reported`: constancia de efectivo del comprador y hasta qué ledger protege. */
  report?: { buyer: string; protectedUntilLedger: number };
}

// ── Parsing ───────────────────────────────────────────────────────────────

/**
 * Convert a raw Soroban contract event to a ParsedEscrowEvent.
 *
 * The escrow contract emits three event types:
 *   locked   → topic[0] = Symbol("locked"),   value = (trade_id, seller, buyer, amount, timeout_ledger)
 *   released → topic[0] = Symbol("released"), value = (trade_id, seller, buyer)
 *   refunded → topic[0] = Symbol("refunded"), value = (trade_id, seller)
 *   declined → topic[0] = Symbol("declined"), value = (trade_id, seller)
 *   reported → topic[0] = Symbol("reported"), value = (trade_id, buyer, until)
 *              (constancia de efectivo; solo el escrow XLM de mainnet)
 *
 * `scValToNative` is injected so this function is pure and unit-testable.
 *
 * Returns null for unknown or malformed events (caller should skip them), for
 * events without their contract, and for events of a failed contract call.
 */
export function parseEscrowEvent(
  event: RawContractEvent,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scValToNative: (v: any) => any,
): ParsedEscrowEvent | null {
  if (!event.contractId) return null;
  if (event.inSuccessfulContractCall === false) return null;

  let eventType: string;
  try {
    eventType = String(scValToNative(event.topic[0]));
  } catch {
    return null;
  }

  if (
    eventType !== 'locked' && eventType !== 'released' && eventType !== 'refunded'
    && eventType !== 'declined' && eventType !== 'reported'
  ) {
    return null;
  }

  let tradeIdBytes: Buffer;
  let lock: ParsedEscrowEvent['lock'];
  let report: ParsedEscrowEvent['report'];
  try {
    const values = scValToNative(event.value) as unknown[];
    const raw = values[0];
    if (!raw || typeof raw !== 'object') return null;
    tradeIdBytes = Buffer.from(raw as ArrayBufferLike);
    if (tradeIdBytes.length !== 32) return null;
    if (eventType === 'locked') {
      if (values.length < 4) return null;
      lock = { seller: String(values[1]), buyer: String(values[2]), amount: BigInt(values[3] as bigint) };
      if (values.length >= 5) lock.timeoutLedger = Number(values[4]);
    }
    if (eventType === 'reported') {
      if (values.length < 3) return null;
      report = { buyer: String(values[1]), protectedUntilLedger: Number(values[2]) };
    }
  } catch {
    return null;
  }

  return {
    type: eventType,
    contractId: event.contractId,
    contractTradeIdHex: tradeIdBytes.toString('hex'),
    eventId: event.id,
    txHash: event.txHash,
    ledger: event.ledger,
    ...(lock ? { lock } : {}),
    ...(report ? { report } : {}),
  };
}

// ── DB mutations (idempotent) ─────────────────────────────────────────────

const ACTOR_SYSTEM = 'system:event-listener';

/** Lo que usan los handlers: `db` o el cliente de una transaccion. */
type Q = Pick<TxClient, 'getOne' | 'getMany' | 'execute'>;

export type EventNetwork = 'public' | 'testnet';

/** Red del proceso, con los valores de `micopay_network`. */
export function processNetwork(): EventNetwork {
  return config.stellarNetwork === 'TESTNET' ? 'testnet' : 'public';
}

/**
 * Estados en los que el escrow YA se liquido: los fondos salieron del contrato.
 *
 * Antes eran `completed` y `cancelled`. Pero `cancelled` no es una liquidacion:
 * cancelar detiene la app y NO toca el contrato (CASH-2). Una operacion
 * cancelada con bloqueo sigue teniendo los fondos dentro hasta que alguien
 * llama a `refund()` o `release()`, y ese evento era justo el que se ignoraba.
 * Y `refunded` no estaba, asi que un evento tardio podia degradar a `cancelled`
 * una operacion que el refund HTTP o el sweep ya habian liquidado.
 * (Hallazgo H1 de docs/AUDITORIA_IMPLEMENTACION_SELECTOR_ACTIVO_2026-09-14.md.)
 */
const SETTLED_STATES = new Set(['completed', 'refunded']);

/**
 * Apply a parsed escrow event to the database.
 *
 * Mutations are guarded with NOT IN ('completed', 'refunded') so re-delivering
 * the same event is a safe no-op, and a settled trade is never rewritten.
 *
 * - released  → completed, with the tx hash (clears encrypted secret).
 * - refunded  → refunded, with the tx hash in `release_tx_hash`, the same
 *               column the HTTP refund and the sweep use (clears secret).
 *               Also from `cancelled`: that is where refunds usually happen.
 * - locked    → confirma un lock que la ruta HTTP no alcanzo a registrar
 *               (WP2, N1), solo si seller, buyer y monto coinciden.
 * - reported  → no cambia la operacion: la constancia no liquida nada. Se
 *               guarda en `escrow_events` (B4).
 *
 * Devuelve la operacion de MicoPay que corresponde al evento, o null.
 */
export async function applyEscrowEvent(
  parsed: ParsedEscrowEvent,
  q: Q = db,
  /** Lo que debe correr despues del COMMIT (avisos, lecturas de red). */
  afterCommit?: Array<() => Promise<void>>,
): Promise<string | null> {
  if (parsed.type === 'released') return handleReleased(parsed, q);
  if (parsed.type === 'refunded' || parsed.type === 'declined') return handleRefunded(parsed, q);
  if (parsed.type === 'locked') return handleLocked(parsed, q, afterCommit);
  return (await findTradeForEvent(parsed, q))?.id ?? null;
}

// ── Full pipeline ─────────────────────────────────────────────────────────

/**
 * Parse a raw RPC event, guarda el evento y aplica su efecto.
 * Called by EscrowEventListener for each deduplicated event.
 *
 * B4: el evento se guarda en `escrow_events` en la MISMA transaccion que
 * aplica su efecto, aunque la operacion ya estuviera actualizada. Si el evento
 * ya estaba guardado (reinicio despues del COMMIT y antes de la marca del
 * listener), no se vuelve a aplicar: 'duplicate'.
 */
export async function dispatchEscrowEvent(
  event: RawContractEvent,
  network: EventNetwork = processNetwork(),
): Promise<'applied' | 'duplicate' | 'skipped'> {
  const { scValToNative } = await import('@stellar/stellar-sdk');

  const parsed = parseEscrowEvent(event, scValToNative);
  if (!parsed) {
    logger.debug({ event_id: event.id }, '[dispatcher] Unknown or malformed event — skipped');
    return 'skipped';
  }

  return recordAndApplyEscrowEvent(parsed, network);
}

/** Guarda el evento y aplica su efecto, todo o nada. */
export async function recordAndApplyEscrowEvent(
  parsed: ParsedEscrowEvent,
  network: EventNetwork,
): Promise<'applied' | 'duplicate'> {
  let afterCommit: Array<() => Promise<void>> = [];
  const result = await db.withTransaction(async (tx) => {
    const seen = await tx.getOne(
      'SELECT id FROM escrow_events WHERE network = $1 AND contract_id = $2 AND event_id = $3',
      [network, parsed.contractId, parsed.eventId],
    );
    if (seen) return 'duplicate';

    const tradeId = await applyEscrowEvent(parsed, tx, afterCommit);
    const payload = parsed.lock
      ? { seller: parsed.lock.seller, buyer: parsed.lock.buyer, amount: String(parsed.lock.amount),
          timeout_ledger: parsed.lock.timeoutLedger ?? null }
      : parsed.report
        ? { buyer: parsed.report.buyer, protected_until_ledger: parsed.report.protectedUntilLedger }
        : {};
    // Si dos ciclos llegan a la vez, la llave unica hace fallar a uno y su
    // transaccion entera se deshace; abajo se reporta como duplicado.
    await tx.execute(
      `INSERT INTO escrow_events
         (network, contract_id, event_id, type, contract_trade_id, trade_id, ledger, tx_hash, payload)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [network, parsed.contractId, parsed.eventId, parsed.type, parsed.contractTradeIdHex,
        tradeId, parsed.ledger, parsed.txHash, JSON.stringify(payload)],
    );
    return 'applied' as const;
  }).catch(async (err: unknown) => {
    // Otra tarea guardo el mismo evento mientras tanto: lo suyo ya quedo
    // aplicado y lo nuestro se deshizo. Cualquier otro error sigue su curso.
    if ((err as { code?: string })?.code !== '23505') throw err;
    const saved = await db.getOne(
      'SELECT id FROM escrow_events WHERE network = $1 AND contract_id = $2 AND event_id = $3',
      [network, parsed.contractId, parsed.eventId],
    );
    if (!saved) throw err;
    afterCommit = [];
    return 'duplicate' as const;
  });
  // Ya guardado: ahora si, lo que sale de la base. Un fallo aqui no deshace
  // nada ni hace reintentar el evento.
  for (const run of afterCommit) {
    await run().catch((err: unknown) => logger.error(
      { err, event_id: parsed.eventId, category: 'event-dispatcher' },
      '[dispatcher] After-commit step failed',
    ));
  }
  return result;
}

// ── Handlers ──────────────────────────────────────────────────────────────

/**
 * La fila de ESTE contrato con ese trade_id, o null.
 *
 * El `trade_id` solo es unico dentro de una instancia del escrow, asi que se
 * filtra por el contrato de cada fila con la misma regla que usan lock,
 * release y refund (`escrowContractForTrade`, que tambien resuelve las filas
 * legacy sin `escrow_contract_id`). Si dos filas del mismo contrato tienen el
 * mismo trade_id no se adivina: se registra y no se toca ninguna.
 */
async function findTradeForEvent(ev: ParsedEscrowEvent, q: Q = db): Promise<{ id: string; status: string } | null> {
  const candidates = await q.getMany<{
    id: string; status: string; escrow_contract_id: string | null; asset_code: string | null;
  }>(
    'SELECT id, status, escrow_contract_id, asset_code FROM trades WHERE contract_trade_id = $1',
    [ev.contractTradeIdHex],
  );

  const matches = candidates.filter((row) => {
    try {
      return escrowContractForTrade(row) === ev.contractId;
    } catch {
      return false;
    }
  });

  if (matches.length === 1) return matches[0];

  if (matches.length > 1) {
    logger.error(
      { contract_id: ev.contractId, contract_trade_id: ev.contractTradeIdHex, rows: matches.map((m) => m.id), category: 'event-dispatcher' },
      '[dispatcher] Several trades share contract + trade_id — event not applied',
    );
  } else if (candidates.length > 0) {
    // El trade_id existe, pero en OTRO contrato: justo el caso de H1.
    logger.warn(
      { contract_id: ev.contractId, contract_trade_id: ev.contractTradeIdHex, event_id: ev.eventId, ledger: ev.ledger, category: 'event-dispatcher' },
      '[dispatcher] Event from a contract that does not hold this trade — ignored',
    );
  }
  return null;
}

/**
 * WP2 (N1): si la confirmacion HTTP se agoto, la fila sigue `pending` (o se
 * cancelo mientras tanto). El evento del contrato correcto la confirma, pero
 * solo si lo bloqueado es exactamente lo pactado: cualquier diferencia se
 * registra y no se aplica.
 */
async function handleLocked(ev: ParsedEscrowEvent, q: Q, afterCommit?: Array<() => Promise<void>>): Promise<string | null> {
  const found = await findTradeForEvent(ev, q);
  if (!found || !ev.lock) return found?.id ?? null;

  const trade = await q.getOne<{
    id: string; status: string; lock_tx_hash: string | null; amount_stroops: string;
    seller_id: string; buyer_id: string;
  }>(
    'SELECT id, status, lock_tx_hash, amount_stroops, seller_id, buyer_id FROM trades WHERE id = $1',
    [found.id],
  );
  if (!trade || trade.lock_tx_hash) return found.id; // ya registrado
  if (trade.status !== 'pending' && trade.status !== 'cancelled') return found.id;

  const seller = await q.getOne<{ stellar_address: string }>('SELECT stellar_address FROM users WHERE id = $1', [trade.seller_id]);
  const buyer = await q.getOne<{ stellar_address: string }>('SELECT stellar_address FROM users WHERE id = $1', [trade.buyer_id]);
  const matches = ev.lock.seller === seller?.stellar_address
    && ev.lock.buyer === buyer?.stellar_address
    && ev.lock.amount === BigInt(trade.amount_stroops);
  if (!matches) {
    logger.error(
      {
        trade_id: trade.id, contract_id: ev.contractId, event_id: ev.eventId, tx_hash: ev.txHash,
        on_chain: { seller: ev.lock.seller, buyer: ev.lock.buyer, amount: String(ev.lock.amount) },
        category: 'event-dispatcher',
      },
      '[dispatcher] locked event does not match the trade — not applied',
    );
    return found.id;
  }

  const result = await markLockConfirmed({
    tradeId: trade.id,
    lockTxHash: ev.txHash,
    actor: ACTOR_SYSTEM,
    source: 'event',
    // El ledger del evento como referencia: si el listener va atrasado, la
    // estimacion sale tarde, nunca temprano.
    fundsTimeout: ev.lock.timeoutLedger != null ? { timeoutLedger: ev.lock.timeoutLedger, latestLedger: ev.ledger } : undefined,
    ...(q === db ? {} : { client: q as TxClient, afterCommit }),
  });
  logger.info(
    { trade_id: trade.id, result, ledger: ev.ledger, tx_hash: ev.txHash, category: 'event-dispatcher' },
    '[dispatcher] Lock confirmed via on-chain locked event',
  );
  return trade.id;
}

async function handleReleased(ev: ParsedEscrowEvent, q: Q): Promise<string | null> {
  const trade = await findTradeForEvent(ev, q);

  if (!trade) {
    // Expected when the on-chain release was performed by a different environment or
    // before this server had the contract_trade_id populated.
    logger.info(
      { contract_trade_id: ev.contractTradeIdHex, ledger: ev.ledger, category: 'event-dispatcher' },
      '[dispatcher] released event for untracked trade — skipped',
    );
    return null;
  }

  if (SETTLED_STATES.has(trade.status)) {
    // Idempotent: already settled — no mutation required.
    return trade.id;
  }

  await q.execute(
    `UPDATE trades
        SET status       = 'completed',
            release_tx_hash = $2,
            completed_at = NOW(),
            secret_enc   = NULL,
            secret_nonce = NULL
      WHERE id     = $1
        AND status NOT IN ('completed', 'refunded')`,
    [trade.id, ev.txHash],
  );

  await insertTradeAuditEvent({
    tradeId: trade.id,
    fromState: trade.status,
    toState: 'completed',
    actor: ACTOR_SYSTEM,
    metadata: {
      source: 'soroban_event',
      contract_id: ev.contractId,
      event_id: ev.eventId,
      release_tx_hash: ev.txHash,
      ledger: ev.ledger,
    },
  }, q);

  logger.info(
    { trade_id: trade.id, ledger: ev.ledger, tx_hash: ev.txHash, category: 'event-dispatcher' },
    '[dispatcher] Trade completed via on-chain released event',
  );
  return trade.id;
}

async function handleRefunded(ev: ParsedEscrowEvent, q: Q): Promise<string | null> {
  const trade = await findTradeForEvent(ev, q);

  if (!trade) {
    logger.info(
      { contract_trade_id: ev.contractTradeIdHex, ledger: ev.ledger, category: 'event-dispatcher' },
      '[dispatcher] refunded event for untracked trade — skipped',
    );
    return null;
  }

  if (SETTLED_STATES.has(trade.status)) {
    return trade.id;
  }

  // Antes pasaba a `cancelled` sin guardar el hash: la fila quedaba con
  // `lock_tx_hash` y sin liquidacion, exactamente lo que la app lee como "en
  // garantia", con el dinero ya devuelto. Ahora queda como lo deja el refund
  // HTTP (`executeRefundOnChain`): `refunded` y el hash en `release_tx_hash`.
  await q.execute(
    `UPDATE trades
        SET status          = 'refunded',
            release_tx_hash = $2,
            completed_at    = NOW(),
            secret_enc      = NULL,
            secret_nonce    = NULL
      WHERE id     = $1
        AND status NOT IN ('completed', 'refunded')`,
    [trade.id, ev.txHash],
  );

  await insertTradeAuditEvent({
    tradeId: trade.id,
    fromState: trade.status,
    toState: 'refunded',
    actor: ACTOR_SYSTEM,
    metadata: {
      source: 'soroban_event',
      contract_id: ev.contractId,
      // Mismo valor que escribe el decline HTTP: la pantalla de la operacion
      // (refund_kind) y las metricas del agente buscan 'decline'.
      settlement: ev.type === 'declined' ? 'decline' : ev.type,
      event_id: ev.eventId,
      refund_tx_hash: ev.txHash,
      ledger: ev.ledger,
    },
  }, q);

  logger.info(
    { trade_id: trade.id, ledger: ev.ledger, tx_hash: ev.txHash, category: 'event-dispatcher' },
    `[dispatcher] Trade refunded via on-chain ${ev.type} event`,
  );
  return trade.id;
}
