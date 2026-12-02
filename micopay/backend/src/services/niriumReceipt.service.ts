/**
 * Recibos de trade anclados con Nirium (opcional, apagado por defecto).
 *
 * POR QUE
 * -------
 * El acuerdo real de un trade es en pesos: dos personas quedan por "quinientos
 * pesos", no por "159.9 XLM" (ver assetRate.service.ts). La cadena solo ve el
 * activo bloqueado; la tasa, su fuente y quien confirmo cada paso viven en la
 * base de MicoPay. Si hay una disputa, la unica prueba es una tabla que el
 * propio MicoPay puede editar.
 *
 * Este servicio arma un registro del trade, calcula su sha-256 sobre JSON
 * canonico, lo firma con UNA LLAVE DE MICOPAY (no de Nirium, no del usuario) y
 * ancla solo el hash en Nirium Audit Trail. Despues cualquiera (un comercio, un
 * usuario, un auditor) puede comprobar que el registro que MicoPay guarda es el
 * mismo que se firmo ese dia: si alguien cambia un campo, el hash ya no coincide.
 *
 * QUE SALE DE MICOPAY
 * -------------------
 * Solo el hash (64 hex), la llave publica que firmo, la firma, un tag y, si se
 * pasa, el hash de la tx. El registro completo NO sale: se queda en MicoPay.
 * Por eso no viaja ningun dato personal, y por eso el registro debe guardarse
 * tal cual (o poder reconstruirse) para verificar despues.
 *
 * QUE NO HACE
 * -----------
 * No toca el escrow, no firma ni libera fondos, no tiene llaves de usuarios y
 * nunca lanza: si Nirium no responde, el trade sigue igual y se devuelve
 * `{ ok: false, reason }` para que quien llame lo registre.
 *
 * Firma: ed25519 sobre el texto exacto `nirium-audit-v1:<sha256>` (el formato que
 * verifica POST /api/audit/log de Nirium).
 */

import { createHash } from 'crypto';
import { Keypair } from '@stellar/stellar-sdk';

export const STATEMENT_PREFIX = 'nirium-audit-v1:';
export const RECORD_VERSION = 'micopay-trade-receipt-v1';
/** Nodo de testnet por defecto: nada va a mainnet sin configurarlo a proposito. */
export const DEFAULT_NODE_URL = 'https://nirium-agent.fly.dev';

export type ReceiptRecord = Record<string, unknown>;

export interface LockReceiptInput {
  tradeId: string;
  /** El acuerdo en pesos, tal como lo guarda `trades.amount_mxn`. */
  amountMxn: number | string;
  assetCode: string;
  /** Tasa congelada al crear el trade (`trades.rate_mxn`), como texto para no perder decimales. */
  rateMxn: string;
  rateSource?: string | null;
  rateLockedAt?: string | null;
  /** Lo que el escrow bloqueo, en stroops (`trades.amount_stroops`). */
  amountStroops: string;
  platformFeeMxn?: number | string | null;
  lockTxHash?: string | null;
  network: 'testnet' | 'mainnet';
}

export interface AuditEventLike {
  from_state: string;
  to_state: string;
  actor: string;
  occurred_at: string;
}

export interface CloseReceiptInput {
  tradeId: string;
  finalState: 'completed' | 'refunded' | 'cancelled';
  lockTxHash?: string | null;
  releaseTxHash?: string | null;
  /** Las filas de `audit_log` del trade (getTradeAuditTrail). `metadata` se omite a proposito. */
  events: AuditEventLike[];
  network: 'testnet' | 'mainnet';
}

/** Registro al bloquear: el acuerdo en pesos junto a lo que vio la cadena. */
export function buildLockRecord(t: LockReceiptInput): ReceiptRecord {
  return {
    v: RECORD_VERSION,
    kind: 'trade.lock',
    network: t.network,
    trade_id: t.tradeId,
    agreement: {
      amount_mxn: String(t.amountMxn),
      platform_fee_mxn: t.platformFeeMxn === undefined || t.platformFeeMxn === null ? null : String(t.platformFeeMxn),
    },
    rate: {
      asset: t.assetCode,
      rate_mxn: t.rateMxn,
      source: t.rateSource ?? null,
      locked_at: t.rateLockedAt ?? null,
    },
    escrow: {
      amount_stroops: t.amountStroops,
      lock_tx: t.lockTxHash ?? null,
    },
  };
}

/**
 * Registro al cerrar: la secuencia de estados del trade. `metadata` del audit_log
 * no entra, porque puede traer datos que no hace falta comprometer en un hash.
 */
export function buildCloseRecord(t: CloseReceiptInput): ReceiptRecord {
  return {
    v: RECORD_VERSION,
    kind: 'trade.close',
    network: t.network,
    trade_id: t.tradeId,
    final_state: t.finalState,
    lock_tx: t.lockTxHash ?? null,
    release_tx: t.releaseTxHash ?? null,
    events: t.events.map((e) => ({ from: e.from_state, to: e.to_state, actor: e.actor, at: e.occurred_at })),
  };
}

/** JSON con llaves ordenadas: el mismo registro da siempre el mismo hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function contentSha256(record: ReceiptRecord): string {
  return createHash('sha256').update(canonicalJson(record), 'utf8').digest('hex');
}

export function signStatement(contentSha: string, secret: string) {
  const kp = Keypair.fromSecret(secret);
  const statement = `${STATEMENT_PREFIX}${contentSha}`;
  const signature = Buffer.from(kp.sign(Buffer.from(statement, 'utf8'))).toString('base64');
  return { key: kp.publicKey(), signature, statement };
}

export function receiptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NIRIUM_RECEIPTS_ENABLED === 'true' && typeof env.NIRIUM_RECEIPT_SECRET === 'string' && env.NIRIUM_RECEIPT_SECRET.length > 0;
}

export type AnchorResult =
  | { ok: true; cid: string; gatewayUrl: string | null; contentSha256: string; key: string }
  | { ok: false; reason: string; contentSha256: string };

export interface AnchorOptions {
  /** Si no se pasa, se leen NIRIUM_RECEIPTS_ENABLED / NIRIUM_RECEIPT_SECRET / NIRIUM_NODE_URL. */
  env?: NodeJS.ProcessEnv;
  /** Etiqueta corta (max 64): p. ej. `micopay:lock:<trade_id>`. */
  tag?: string;
  /** Hash de la tx relacionada (lock o release), si existe. */
  txHash?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Firma y ancla el hash de `record`. Nunca lanza. */
export async function anchorReceipt(record: ReceiptRecord, opts: AnchorOptions = {}): Promise<AnchorResult> {
  const env = opts.env ?? process.env;
  const sha = contentSha256(record);
  if (!receiptsEnabled(env)) return { ok: false, reason: 'disabled', contentSha256: sha };

  let signed: ReturnType<typeof signStatement>;
  try {
    signed = signStatement(sha, env.NIRIUM_RECEIPT_SECRET as string);
  } catch {
    return { ok: false, reason: 'invalid_secret', contentSha256: sha };
  }

  const node = (env.NIRIUM_NODE_URL || DEFAULT_NODE_URL).replace(/\/+$/, '');
  const body: Record<string, unknown> = {
    hash: sha,
    agent: { key: signed.key, signature: signed.signature },
    ...(opts.tag ? { tag: opts.tag.slice(0, 64) } : {}),
    ...(opts.txHash ? { txHash: opts.txHash } : {}),
  };
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${node}/api/audit/log`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof json.cid !== 'string') {
      return { ok: false, reason: `http_${res.status}${typeof json.error === 'string' ? `: ${json.error}` : ''}`, contentSha256: sha };
    }
    return { ok: true, cid: json.cid, gatewayUrl: typeof json.gatewayUrl === 'string' ? json.gatewayUrl : null, contentSha256: sha, key: signed.key };
  } catch (err) {
    return { ok: false, reason: `unreachable: ${(err as Error).name}`, contentSha256: sha };
  }
}

/** Link para que cualquiera compruebe el recibo en el navegador. */
export const verifyUrl = (cid: string) => `https://nirium.xyz/verify?cid=${cid}`;
