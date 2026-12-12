/**
 * Recibos anclados con Nirium para todo el flujo de MicoPay.
 *
 * POR QUE
 * -------
 * El acuerdo real de un trade es en pesos: dos personas quedan por "quinientos
 * pesos", no por "159.9 XLM" (ver assetRate.service.ts). La cadena solo ve el
 * activo bloqueado. Todo lo demas vive en la base de MicoPay: la tasa y su
 * fuente, quien confirmo la entrega del efectivo, los reclamos, las disputas y
 * como se resolvieron, las decisiones del filtro de KYC y de antiabuso. Si hay
 * una disputa, la unica prueba es una tabla que el propio MicoPay puede editar.
 *
 * QUE HACE
 * --------
 * Cada evento de las dos bitacoras se vuelve un recibo:
 *   - `audit_log` (cada transicion o accion de un trade) -> `trade.event`, con una
 *     foto del acuerdo en ese momento (pesos, tasa, comisiones, stroops, txs);
 *   - `platform_risk_events` (KYC, antiabuso, admin, disputas) -> `platform.event`.
 * Cada recibo lleva el sha-256 del recibo anterior de su cadena (por trade, o la
 * cadena global de plataforma): si alguien borra, cambia o reordena un evento, la
 * cadena se rompe y se nota.
 *
 * El registro se arma, se calcula su sha-256 sobre JSON canonico, se firma con
 * UNA LLAVE DE MICOPAY (no de Nirium, no del usuario) y se ancla SOLO EL HASH en
 * Nirium Audit Trail. El CID, el hash y el registro exacto se guardan en la tabla
 * `nirium_receipts` (de solo agregar, como las bitacoras): `audit_log` y
 * `platform_risk_events` no se modifican.
 *
 * QUE SALE DE MICOPAY
 * -------------------
 * El hash (64 hex), la llave publica que firmo, la firma, un tag sin datos de
 * personas y, en eventos de trade con tx, el hash de la tx. El registro NO sale,
 * y con el ningun dato personal.
 *
 * QUE NO HACE
 * -----------
 * No toca el escrow, no firma ni libera fondos, no usa llaves de usuarios, no
 * frena ningun flujo (corre despues, en segundo plano, en orden por cadena) y
 * nunca lanza. Lo que no se pudo anclar (Nirium caido, limite de peticiones) lo
 * ancla en orden `npm run nirium:receipts-backfill`.
 * Se enciende cuando existe NIRIUM_RECEIPT_SECRET; NIRIUM_RECEIPTS_ENABLED=false
 * lo apaga aunque la llave exista.
 *
 * Firma: ed25519 sobre el texto exacto `nirium-audit-v1:<sha256>` (el formato que
 * verifica POST /api/audit/log de Nirium).
 */

import { createHash, randomBytes } from 'crypto';
import { Keypair } from '@stellar/stellar-sdk';

export const STATEMENT_PREFIX = 'nirium-audit-v1:';
export const RECORD_VERSION = 'micopay-receipt-v1';

/**
 * 32 bytes al azar en cada registro. Sin esto, el hash de un registro con pocos valores
 * posibles (un monto, una fecha, una tasa) se puede adivinar probando valores. Con el
 * nonce, el hash no dice nada hasta que alguien tenga el registro completo. Es el mismo
 * criterio que `sealRecord()` de nirium 0.24.0.
 */
export function newNonce(): string {
  return randomBytes(32).toString('hex');
}
/** Nodo de testnet por defecto: nada va a mainnet sin configurarlo a proposito. */
export const DEFAULT_NODE_URL = 'https://nirium-agent.fly.dev';

export type ReceiptRecord = Record<string, unknown>;
export type Network = 'testnet' | 'mainnet';

// ── Registro, hash y firma ────────────────────────────────────────────────

const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
/** Fechas de PostgreSQL llegan como Date: siempre ISO, para que el hash sea reproducible. */
export const iso = (v: unknown): string | null => {
  if (v === undefined || v === null || v === '') return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
};

/** JSON con llaves ordenadas: el mismo registro da siempre el mismo hash. Las fechas van en ISO. */
export function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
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

/** Encendido si existe la llave de recibos; `NIRIUM_RECEIPTS_ENABLED=false` lo apaga. */
export function receiptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.NIRIUM_RECEIPTS_ENABLED === 'false') return false;
  return typeof env.NIRIUM_RECEIPT_SECRET === 'string' && env.NIRIUM_RECEIPT_SECRET.length > 0;
}

/** Lo que el trade dice en este momento: el acuerdo en pesos y lo que vio la cadena. */
export interface TradeSnapshotRow {
  id: string;
  status?: string | null;
  amount_mxn?: unknown;
  platform_fee_mxn?: unknown;
  provider_fee_mxn?: unknown;
  payout_mxn?: unknown;
  asset_code?: string | null;
  rate_mxn?: unknown;
  rate_source?: string | null;
  rate_locked_at?: unknown;
  amount_stroops?: unknown;
  lock_tx_hash?: string | null;
  release_tx_hash?: string | null;
}

export function tradeSnapshot(t: TradeSnapshotRow): ReceiptRecord {
  return {
    status: str(t.status),
    agreement: {
      amount_mxn: str(t.amount_mxn),
      platform_fee_mxn: str(t.platform_fee_mxn),
      provider_fee_mxn: str(t.provider_fee_mxn),
      payout_mxn: str(t.payout_mxn),
    },
    rate: { asset: str(t.asset_code), rate_mxn: str(t.rate_mxn), source: str(t.rate_source), locked_at: iso(t.rate_locked_at) },
    escrow: { amount_stroops: str(t.amount_stroops), lock_tx: str(t.lock_tx_hash), release_tx: str(t.release_tx_hash) },
  };
}

export interface TradeEventRow {
  id: string;
  trade_id: string;
  from_state: string;
  to_state: string;
  actor: string;
  metadata?: unknown;
  occurred_at: unknown;
}

/** Recibo de un evento de `audit_log`, encadenado al anterior del mismo trade. */
export function buildTradeEventRecord(p: { network: Network; event: TradeEventRow; trade: TradeSnapshotRow; prevSha256: string | null; nonce?: string }): ReceiptRecord {
  const e = p.event;
  return {
    v: RECORD_VERSION,
    kind: 'trade.event',
    network: p.network,
    trade_id: e.trade_id,
    event: {
      id: e.id,
      from: e.from_state,
      to: e.to_state,
      actor: e.actor,
      at: iso(e.occurred_at),
      metadata: typeof e.metadata === 'string' ? JSON.parse(e.metadata) : e.metadata ?? {},
    },
    trade: tradeSnapshot(p.trade),
    prev: p.prevSha256,
    nonce: p.nonce ?? newNonce(),
  };
}

export interface PlatformEventRow {
  id: string;
  action: string;
  actor_user_id?: string | null;
  entity_type: string;
  entity_id: string;
  details?: unknown;
  created_at: unknown;
}

/** Recibo de un evento de `platform_risk_events` (KYC, antiabuso, admin, disputas), en la cadena global. */
export function buildPlatformEventRecord(p: { network: Network; event: PlatformEventRow; prevSha256: string | null; nonce?: string }): ReceiptRecord {
  const e = p.event;
  return {
    v: RECORD_VERSION,
    kind: 'platform.event',
    network: p.network,
    event: {
      id: e.id,
      action: e.action,
      actor_user_id: str(e.actor_user_id),
      entity_type: e.entity_type,
      entity_id: e.entity_id,
      at: iso(e.created_at),
      details: typeof e.details === 'string' ? JSON.parse(e.details) : e.details ?? {},
    },
    prev: p.prevSha256,
    nonce: p.nonce ?? newNonce(),
  };
}

// ── Anclaje ───────────────────────────────────────────────────────────────

export type AnchorResult =
  | { ok: true; cid: string; gatewayUrl: string | null; contentSha256: string; key: string }
  | { ok: false; reason: string; contentSha256: string };

export interface AnchorOptions {
  env?: NodeJS.ProcessEnv;
  /** Etiqueta corta (max 64), sin datos de personas: p. ej. `micopay:trade:<trade_id>`. */
  tag?: string;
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

// ── Almacen (la base real o, en tests, uno falso) ─────────────────────────

type Anchored = { nirium_cid?: string | null; nirium_sha256?: string | null };

export interface ReceiptStore {
  network(): Promise<Network>;
  getTradeEvent(eventId: string): Promise<(TradeEventRow & Anchored) | null>;
  /**
   * El hash del ultimo recibo anclado de ese trade. La cadena sigue el orden en que
   * se anclan (el orden de insercion: la cola por trade es secuencial), no el orden
   * de `occurred_at`, porque NOW() repite la hora dentro de una misma transaccion.
   */
  getLastTradeSha(tradeId: string): Promise<string | null>;
  getTrade(tradeId: string): Promise<TradeSnapshotRow | null>;
  saveTradeEvent(eventId: string, cid: string, sha256: string, record: ReceiptRecord): Promise<void>;
  getPlatformEvent(eventId: string): Promise<(PlatformEventRow & Anchored) | null>;
  /** El hash del ultimo recibo de plataforma anclado: la cadena global sigue el orden de anclaje. */
  getLastPlatformSha(): Promise<string | null>;
  savePlatformEvent(eventId: string, cid: string, sha256: string, record: ReceiptRecord): Promise<void>;
  anchor?: (record: ReceiptRecord, opts: AnchorOptions) => Promise<AnchorResult>;
  log?: (msg: string, data: Record<string, unknown>) => void;
}

export type ReceiptSource = 'audit_log' | 'platform_risk_events';
const receiptId = (source: ReceiptSource, eventId: string) => `${source}:${eventId}`;
const ms = (v: unknown) => new Date(v instanceof Date ? v : String(v)).getTime();

/** Eventos de un trade en orden (occurred_at, id). Se ordena aqui para no depender del motor. */
export function sortTradeEvents<T extends { id: string; occurred_at: unknown }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => ms(a.occurred_at) - ms(b.occurred_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** El almacen real. La base se importa aqui y no arriba: `db/schema` conecta al importarse. */
export async function dbStore(): Promise<ReceiptStore> {
  const { default: db } = await import('../db/schema.js');
  const { config } = await import('../config.js');
  const receiptOf = async (source: ReceiptSource, eventId: string) =>
    db.getOne<{ cid: string; sha256: string }>('SELECT cid, sha256 FROM nirium_receipts WHERE id = $1', [receiptId(source, eventId)]);
  const withReceipt = async <T extends { id: string }>(source: ReceiptSource, row: T | null) => {
    if (!row) return null;
    const r = await receiptOf(source, row.id);
    return { ...row, nirium_cid: r?.cid ?? null, nirium_sha256: r?.sha256 ?? null };
  };
  const save = (source: ReceiptSource) => async (eventId: string, cid: string, sha: string, record: ReceiptRecord) => {
    await db.insertUnique(
      `INSERT INTO nirium_receipts (id, source, event_id, trade_id, cid, sha256, record, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [receiptId(source, eventId), source, eventId, (record as { trade_id?: string }).trade_id ?? null, cid, sha, JSON.stringify(record), new Date().toISOString()],
      'id',
    );
  };
  /** La punta de una cadena: el recibo cuyo hash no es `prev` de ningun otro. */
  const tail = (rows: { sha256: string; record: unknown }[]) => {
    const referenced = new Set(rows.map((r) => (parseRecord(r.record) as { prev?: string | null } | null)?.prev).filter(Boolean));
    return rows.find((r) => !referenced.has(r.sha256))?.sha256 ?? null;
  };
  return {
    network: async () => (/^(public|mainnet)$/i.test(String(config.stellarNetwork)) ? 'mainnet' : 'testnet'),
    getTradeEvent: async (id) => withReceipt('audit_log', await db.getOne<TradeEventRow>('SELECT * FROM audit_log WHERE id = $1', [id])),
    getLastTradeSha: async (tradeId) => tail(await db.getMany<{ sha256: string; record: unknown }>(
      `SELECT sha256, record FROM nirium_receipts WHERE trade_id = $1 AND source = 'audit_log'`, [tradeId])),
    getTrade: (id) => db.getOne<TradeSnapshotRow>(
      `SELECT id, status, amount_mxn, platform_fee_mxn, provider_fee_mxn, payout_mxn, asset_code, rate_mxn,
              rate_source, rate_locked_at, amount_stroops, lock_tx_hash, release_tx_hash
         FROM trades WHERE id = $1`, [id]),
    saveTradeEvent: save('audit_log'),
    getPlatformEvent: async (id) => withReceipt('platform_risk_events', await db.getOne<PlatformEventRow>('SELECT * FROM platform_risk_events WHERE id = $1', [id])),
    getLastPlatformSha: async () => {
      const r = await db.getOne<{ sha256: string }>(
        `SELECT sha256 FROM nirium_receipts WHERE source = 'platform_risk_events' ORDER BY created_at DESC LIMIT 1`, []);
      return r?.sha256 ?? null;
    },
    savePlatformEvent: save('platform_risk_events'),
    log: (msg, data) => console.warn(msg, data),
  };
}

export type ReceiptOutcome = AnchorResult | { ok: false; reason: 'skipped'; detail: string };
const skip = (detail: string): ReceiptOutcome => ({ ok: false, reason: 'skipped', detail });

/**
 * Ancla el recibo de un evento de trade, encadenado al ultimo recibo de ese trade.
 * Lo que falle lo vuelve a intentar el backfill. Nunca lanza.
 */
export async function recordTradeEventReceipt(eventId: string, store?: ReceiptStore, env: NodeJS.ProcessEnv = process.env): Promise<ReceiptOutcome> {
  try {
    if (!receiptsEnabled(env)) return skip('disabled');
    const s = store ?? await dbStore();
    const event = await s.getTradeEvent(eventId);
    if (!event) return skip('event_not_found');
    if (event.nirium_cid) return skip('already_anchored');
    const trade = await s.getTrade(event.trade_id);
    if (!trade) return skip('trade_not_found');

    const record = buildTradeEventRecord({ network: await s.network(), event, trade, prevSha256: await s.getLastTradeSha(event.trade_id) });
    const result = await (s.anchor ?? anchorReceipt)(record, {
      env,
      tag: `micopay:trade:${event.trade_id}`,
      txHash: trade.release_tx_hash ?? trade.lock_tx_hash ?? null,
    });
    if (!result.ok) {
      s.log?.('[nirium-receipt] trade event not anchored', { event_id: eventId, reason: result.reason });
      return result;
    }
    await s.saveTradeEvent(eventId, result.cid, result.contentSha256, record);
    return result;
  } catch (err) {
    return skip(`error: ${(err as Error).message}`);
  }
}

/** Igual que el de trade, para `platform_risk_events` (cadena global). Nunca lanza. */
export async function recordPlatformEventReceipt(eventId: string, store?: ReceiptStore, env: NodeJS.ProcessEnv = process.env): Promise<ReceiptOutcome> {
  try {
    if (!receiptsEnabled(env)) return skip('disabled');
    const s = store ?? await dbStore();
    const event = await s.getPlatformEvent(eventId);
    if (!event) return skip('event_not_found');
    if (event.nirium_cid) return skip('already_anchored');

    const record = buildPlatformEventRecord({ network: await s.network(), event, prevSha256: await s.getLastPlatformSha() });
    const result = await (s.anchor ?? anchorReceipt)(record, { env, tag: `micopay:platform:${event.action}` });
    if (!result.ok) {
      s.log?.('[nirium-receipt] platform event not anchored', { event_id: eventId, reason: result.reason });
      return result;
    }
    await s.savePlatformEvent(eventId, result.cid, result.contentSha256, record);
    return result;
  } catch (err) {
    return skip(`error: ${(err as Error).message}`);
  }
}

// ── Disparo en segundo plano, en orden por cadena ─────────────────────────

const queues = new Map<string, Promise<unknown>>();

/** Corre `job` despues de lo que ya este en la cola `key`. Nunca rechaza. */
function enqueue(key: string, job: () => Promise<unknown>): Promise<unknown> {
  const next = (queues.get(key) ?? Promise.resolve())
    .then(() => new Promise((r) => setImmediate(r)))
    .then(job)
    .catch(() => undefined);
  queues.set(key, next);
  void next.then(() => { if (queues.get(key) === next) queues.delete(key); });
  return next;
}

/**
 * `insertTradeAuditEvent` y `logAuditEvent` pueden correr dentro de `withTransaction`: el
 * evento solo existe para otras conexiones despues del COMMIT. El recibo lee el evento con
 * su propia conexion, asi que si todavia no lo ve, espera y lo vuelve a buscar. Si la
 * transaccion hizo ROLLBACK, nunca aparece y no se ancla nada (lo que falte lo cubre el
 * backfill).
 */
export const NOT_FOUND_RETRY_MS = [200, 1000, 3000];

async function withCommitRetry(job: () => Promise<ReceiptOutcome>, delays: number[] = NOT_FOUND_RETRY_MS): Promise<ReceiptOutcome> {
  let out = await job();
  for (const ms of delays) {
    if (!(out.ok === false && out.reason === 'skipped' && 'detail' in out && out.detail === 'event_not_found')) break;
    await new Promise((r) => setTimeout(r, ms));
    out = await job();
  }
  return out;
}

/** Lo llama `insertTradeAuditEvent` despues de guardar el evento. Nunca frena ni rompe al que llama. */
export function fireTradeEventReceipt(ev: { id: string; trade_id: string }, store?: ReceiptStore, env: NodeJS.ProcessEnv = process.env, retryMs: number[] = NOT_FOUND_RETRY_MS): Promise<unknown> | void {
  try {
    if (!receiptsEnabled(env) || !ev?.id) return;
    return enqueue(`trade:${ev.trade_id}`, () => withCommitRetry(() => recordTradeEventReceipt(ev.id, store, env), retryMs));
  } catch {
    /* nunca afecta al flujo */
  }
}

/** Lo llama `logAuditEvent` despues de guardar el evento. Nunca frena ni rompe al que llama. */
export function firePlatformEventReceipt(ev: { id: string }, store?: ReceiptStore, env: NodeJS.ProcessEnv = process.env, retryMs: number[] = NOT_FOUND_RETRY_MS): Promise<unknown> | void {
  try {
    if (!receiptsEnabled(env) || !ev?.id) return;
    return enqueue('platform', () => withCommitRetry(() => recordPlatformEventReceipt(ev.id, store, env), retryMs));
  } catch {
    /* nunca afecta al flujo */
  }
}

// ── Para el panel de administracion ───────────────────────────────────────

export function parseRecord(v: unknown): ReceiptRecord | null {
  if (v === null || v === undefined) return null;
  return (typeof v === 'string' ? JSON.parse(v) : v) as ReceiptRecord;
}

export function receiptView(row: { nirium_cid?: string | null; nirium_sha256?: string | null; nirium_record?: unknown }) {
  if (!row.nirium_cid) return null;
  return { cid: row.nirium_cid, sha256: row.nirium_sha256 ?? null, verify_url: verifyUrl(row.nirium_cid), record: parseRecord(row.nirium_record) };
}

/** Los eventos de un trade, en orden, cada uno con su recibo, y el estado de la cadena. */
export async function tradeReceipts(tradeId: string) {
  const { default: db } = await import('../db/schema.js');
  const events = sortTradeEvents(await db.getMany<TradeEventRow>('SELECT * FROM audit_log WHERE trade_id = $1', [tradeId]));
  const receipts = await db.getMany<{ event_id: string; cid: string; sha256: string; record: unknown }>(
    `SELECT event_id, cid, sha256, record FROM nirium_receipts WHERE trade_id = $1 AND source = 'audit_log'`, [tradeId]);
  const byEvent = new Map(receipts.map((r) => [String(r.event_id), r]));
  const rows = events.map((e) => {
    const r = byEvent.get(String(e.id));
    return { id: e.id, nirium_cid: r?.cid ?? null, nirium_sha256: r?.sha256 ?? null, nirium_record: r?.record ?? null, event: e };
  });
  return {
    events: rows.map((r) => ({ event_id: r.id, from: r.event.from_state, to: r.event.to_state, at: iso(r.event.occurred_at), receipt: receiptView(r) })),
    chain: checkChain(rows),
  };
}

/**
 * Comprueba la cadena de recibos de un trade, siguiendo `prev` desde el primero:
 *   - cada registro recalcula su propio hash (si alguien lo edito, no coincide);
 *   - todos quedan en una sola cadena, sin ramas ni huecos (si alguien borro o metio uno, se rompe);
 *   - cada evento de la bitacora tiene su recibo (`missing` cuenta los que faltan).
 * `broken_at` es el id del primer recibo que no cuadra.
 */
export function checkChain(rows: { id: string; nirium_sha256?: string | null; nirium_record?: unknown }[]): { ok: boolean; broken_at: string | null; missing: number } {
  const anchored = rows.filter((r) => r.nirium_sha256);
  const missing = rows.length - anchored.length;
  for (const r of anchored) {
    const record = parseRecord(r.nirium_record);
    if (!record || contentSha256(record) !== r.nirium_sha256) return { ok: false, broken_at: r.id, missing };
  }
  const byPrev = new Map<string | null, typeof anchored>();
  for (const r of anchored) {
    const prev = (parseRecord(r.nirium_record) as { prev?: string | null }).prev ?? null;
    byPrev.set(prev, [...(byPrev.get(prev) ?? []), r]);
  }
  const reached = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    const next = byPrev.get(cursor) ?? [];
    if (next.length === 0) break;
    if (next.length > 1) return { ok: false, broken_at: next[1].id, missing };
    reached.add(next[0].id);
    cursor = next[0].nirium_sha256 as string;
  }
  if (reached.size !== anchored.length) {
    return { ok: false, broken_at: anchored.find((r) => !reached.has(r.id))?.id ?? null, missing };
  }
  return { ok: missing === 0, broken_at: null, missing };
}
