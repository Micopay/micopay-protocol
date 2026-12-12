/**
 * Recibos anclados con Nirium para todo el flujo. Que se fija aqui:
 *   - el mismo registro da el mismo hash sin importar el orden de las llaves ni el tipo de fecha;
 *   - cada evento del trade lleva la foto del acuerdo: cambiar pesos, tasa o bloqueo cambia el hash;
 *   - la firma es de la llave de MicoPay y verifica sobre `nirium-audit-v1:<sha256>`;
 *   - se enciende solo con la llave; NIRIUM_RECEIPTS_ENABLED=false lo apaga;
 *   - solo sale el hash; si Nirium falla, no lanza y no se guarda nada;
 *   - cada evento queda encadenado al ultimo recibo de su cadena, una sola vez y en orden;
 *   - cambiar, borrar o meter un recibo rompe la cadena y se detecta;
 *   - el disparo corre en segundo plano y nunca frena ni rompe el flujo.
 *
 * No necesita PostgreSQL ni red: el fetch y el almacen se inyectan.
 */

import { strictEqual, ok, notStrictEqual, deepStrictEqual } from "assert";
import { Keypair } from "@stellar/stellar-sdk";
import {
  canonicalJson,
  contentSha256,
  signStatement,
  receiptsEnabled,
  anchorReceipt,
  buildTradeEventRecord,
  buildPlatformEventRecord,
  recordTradeEventReceipt,
  recordPlatformEventReceipt,
  fireTradeEventReceipt,
  firePlatformEventReceipt,
  checkChain,
  receiptView,
  sortTradeEvents,
  STATEMENT_PREFIX,
  type ReceiptStore,
  type TradeEventRow,
  type PlatformEventRow,
  type TradeSnapshotRow,
  type ReceiptRecord,
} from "../services/niriumReceipt.service.js";

const secret = Keypair.random().secret();
const enabledEnv = { NIRIUM_RECEIPT_SECRET: secret } as NodeJS.ProcessEnv;
const TRADE = "00000000-0000-4000-8000-000000000001";
const N = "0".repeat(63) + "1"; // nonce fijo solo para comparar hashes en pruebas

const trade: TradeSnapshotRow = {
  id: TRADE, status: "locked", amount_mxn: "500.00", platform_fee_mxn: "5.00", provider_fee_mxn: "2.50", payout_mxn: "492.50",
  asset_code: "XLM", rate_mxn: "3.1268270", rate_source: "stellar-dex", rate_locked_at: new Date("2026-12-01T18:00:00Z"),
  amount_stroops: "1599065000", lock_tx_hash: "a".repeat(64), release_tx_hash: null,
};
const ev = (n: number, from: string, to: string, metadata: Record<string, unknown> = {}): TradeEventRow & { nirium_cid?: string | null; nirium_sha256?: string | null; nirium_record?: unknown } => ({
  id: `e${n}`, trade_id: TRADE, from_state: from, to_state: to, actor: n % 2 ? "buyer" : "seller", metadata,
  occurred_at: new Date(Date.UTC(2026, 11, 1, 18, n)),
});

/** Almacen falso en memoria con el mismo contrato que el real. */
function memStore(opts: { fail?: boolean } = {}) {
  const tradeEvents = [ev(1, "unknown", "pending"), ev(2, "pending", "locked"), ev(3, "locked", "locked", { event: "cash_handoff_confirmed" }), ev(4, "revealing", "completed")];
  const platform: (PlatformEventRow & { nirium_cid?: string | null; nirium_sha256?: string | null; nirium_record?: unknown })[] = [
    { id: "p1", action: "kyc_gate.decision", actor_user_id: "u1", entity_type: "user", entity_id: "u1", details: { allowed: true }, created_at: new Date("2026-12-01T18:00:00Z") },
    { id: "p2", action: "DISPUTE_RESOLVED", actor_user_id: "admin", entity_type: "trade", entity_id: TRADE, details: { resolution: "release" }, created_at: new Date("2026-12-01T19:00:00Z") },
  ];
  let anchors = 0;
  let lastPlatformSha: string | null = null;
  let lastTradeSha: string | null = null;
  const store: ReceiptStore = {
    network: async () => "testnet",
    getTradeEvent: async (id) => tradeEvents.find((e) => e.id === id) ?? null,
    getLastTradeSha: async () => lastTradeSha,
    getTrade: async () => trade,
    saveTradeEvent: async (id, cid, sha, record) => { Object.assign(tradeEvents.find((e) => e.id === id)!, { nirium_cid: cid, nirium_sha256: sha, nirium_record: record }); lastTradeSha = sha; },
    getPlatformEvent: async (id) => platform.find((e) => e.id === id) ?? null,
    getLastPlatformSha: async () => lastPlatformSha,
    savePlatformEvent: async (id, cid, sha, record) => { Object.assign(platform.find((e) => e.id === id)!, { nirium_cid: cid, nirium_sha256: sha, nirium_record: record }); lastPlatformSha = sha; },
    anchor: async (record) => {
      anchors++;
      const sha = contentSha256(record);
      return opts.fail ? { ok: false, reason: "unreachable: TypeError", contentSha256: sha } : { ok: true, cid: `Qm${sha.slice(0, 8)}`, gatewayUrl: null, contentSha256: sha, key: "G" };
    },
  };
  return { store, tradeEvents, platform, anchors: () => anchors };
}

// ── Registro, hash y firma ────────────────────────────────────────────────

function testCanonicalHash() {
  strictEqual(contentSha256({ b: 1, a: { d: 2, c: 3 } }), contentSha256({ a: { c: 3, d: 2 }, b: 1 }));
  strictEqual(canonicalJson({ at: new Date("2026-12-01T18:00:00Z") }), canonicalJson({ at: "2026-12-01T18:00:00.000Z" }), "Date y su ISO dan lo mismo");
  console.log("  ✓ el hash no depende del orden de las llaves ni del tipo de fecha");
}

function testAgreementSnapshotIsInEveryEvent() {
  const base = buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade, prevSha256: null, nonce: N });
  const rec = base as { trade: { agreement: { amount_mxn: string }; rate: { rate_mxn: string; locked_at: string } }; event: { metadata: unknown } };
  strictEqual(rec.trade.agreement.amount_mxn, "500.00");
  strictEqual(rec.trade.rate.rate_mxn, "3.1268270");
  strictEqual(rec.trade.rate.locked_at, "2026-12-01T18:00:00.000Z");
  const h = contentSha256(base);
  notStrictEqual(contentSha256(buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade: { ...trade, amount_mxn: "501.00" }, prevSha256: null, nonce: N })), h, "otro monto, otro hash");
  notStrictEqual(contentSha256(buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade: { ...trade, rate_mxn: "3.1268271" }, prevSha256: null, nonce: N })), h, "otra tasa, otro hash");
  notStrictEqual(contentSha256(buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked", { confirmed_by: "rpc" }), trade, prevSha256: null, nonce: N })), h, "otra metadata, otro hash");
  console.log("  ✓ cada evento lleva la foto del acuerdo en pesos, la tasa y su metadata");
}

function testNonceMakesHashUnguessable() {
  const a = buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade, prevSha256: null }) as { nonce: string };
  const b = buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade, prevSha256: null }) as { nonce: string };
  ok(/^[0-9a-f]{64}$/.test(a.nonce), "nonce de 32 bytes en hex");
  notStrictEqual(a.nonce, b.nonce, "cada registro lleva su propio nonce");
  notStrictEqual(contentSha256(a), contentSha256(b), "mismo evento, otro hash");
  const p = buildPlatformEventRecord({ network: "testnet", event: { id: "p1", action: "kyc_gate.decision", actor_user_id: "u1", entity_type: "user", entity_id: "u1", details: { allowed: true }, created_at: new Date("2026-12-01T18:00:00Z") }, prevSha256: null }) as { nonce: string };
  ok(/^[0-9a-f]{64}$/.test(p.nonce), "los de plataforma tambien");
  // Quien solo ve el hash e intenta adivinar el monto en pesos no lo encuentra sin el nonce.
  const target = contentSha256(a);
  let found = false;
  for (let mxn = 1; mxn <= 5000; mxn++) {
    const guess = buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade: { ...trade, amount_mxn: `${mxn}.00` }, prevSha256: null, nonce: "0".repeat(64) });
    if (contentSha256(guess) === target) found = true;
  }
  ok(!found, "probar montos no encuentra el registro");
  console.log("  ✓ cada registro lleva un nonce: el hash no se puede adivinar probando montos");
}

async function testReceiptWaitsForCommit() {
  // Evento guardado dentro de una transaccion: las primeras lecturas no lo ven (todavia no hay COMMIT).
  const m = memStore();
  const realGet = m.store.getTradeEvent;
  let reads = 0;
  m.store.getTradeEvent = async (id) => (++reads < 3 ? null : realGet(id));
  await fireTradeEventReceipt(m.tradeEvents[0], m.store, enabledEnv, [5, 5, 5]);
  strictEqual(m.anchors(), 1, "se ancla cuando el evento ya existe");
  ok(m.tradeEvents[0].nirium_cid, "y se guarda");
  // ROLLBACK: el evento nunca aparece, no se ancla nada.
  const r = memStore();
  r.store.getTradeEvent = async () => null;
  await fireTradeEventReceipt(r.tradeEvents[0], r.store, enabledEnv, [5, 5, 5]);
  strictEqual(r.anchors(), 0, "un evento que nunca se confirmo no lleva recibo");
  console.log("  ✓ dentro de una transaccion espera el COMMIT; si hubo ROLLBACK no ancla nada");
}

function testSignature() {
  const sha = contentSha256({ x: 1 });
  const s = signStatement(sha, secret);
  strictEqual(s.statement, `${STATEMENT_PREFIX}${sha}`);
  ok(Keypair.fromPublicKey(s.key).verify(Buffer.from(s.statement, "utf8"), Buffer.from(s.signature, "base64")));
  ok(!Keypair.fromPublicKey(s.key).verify(Buffer.from(`${STATEMENT_PREFIX}${"0".repeat(64)}`, "utf8"), Buffer.from(s.signature, "base64")));
  console.log("  ✓ firma ed25519 de la llave de MicoPay sobre nirium-audit-v1:<sha256>");
}

function testEnabled() {
  strictEqual(receiptsEnabled({} as NodeJS.ProcessEnv), false);
  strictEqual(receiptsEnabled({ NIRIUM_RECEIPT_SECRET: secret } as NodeJS.ProcessEnv), true, "con la llave se enciende");
  strictEqual(receiptsEnabled({ NIRIUM_RECEIPT_SECRET: secret, NIRIUM_RECEIPTS_ENABLED: "false" } as NodeJS.ProcessEnv), false, "false lo apaga");
  console.log("  ✓ se enciende con la llave y NIRIUM_RECEIPTS_ENABLED=false lo apaga");
}

async function testOnlyTheHashLeaves() {
  let sent: Record<string, unknown> = {};
  let url = "";
  const fetchImpl = (async (u: string, init: RequestInit) => { url = u; sent = JSON.parse(String(init.body)); return new Response(JSON.stringify({ cid: "QmX" }), { status: 201 }); }) as typeof fetch;
  const record = buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade, prevSha256: null });
  const r = await anchorReceipt(record, { env: enabledEnv, tag: `micopay:trade:${TRADE}`, fetchImpl });
  ok(r.ok);
  strictEqual(url, "https://nirium-agent.fly.dev/api/audit/log", "testnet por defecto");
  strictEqual(sent.hash, contentSha256(record));
  ok(!("record" in sent) && !JSON.stringify(sent).includes("500.00"), "ni el registro ni el monto salen");
  console.log("  ✓ solo viajan el hash, la llave publica, la firma, el tag y la tx");
}

async function testAnchorFailuresNeverThrow() {
  const record = { x: 1 };
  ok(!(await anchorReceipt(record, { env: enabledEnv, fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch })).ok);
  const r = await anchorReceipt(record, { env: enabledEnv, fetchImpl: (async () => new Response(JSON.stringify({ error: "rate limited" }), { status: 429 })) as typeof fetch });
  ok(!r.ok && r.reason === "http_429: rate limited");
  ok(!(await anchorReceipt(record, { env: { NIRIUM_RECEIPT_SECRET: "nope" } as NodeJS.ProcessEnv })).ok);
  console.log("  ✓ si Nirium falla, limita o la llave es invalida, no lanza");
}

// ── Cadena por trade y de plataforma ──────────────────────────────────────

async function testTradeEventsChainInOrder() {
  const m = memStore();
  for (const e of ["e1", "e2", "e3", "e4"]) ok((await recordTradeEventReceipt(e, m.store, enabledEnv)).ok, e);
  const recs = m.tradeEvents.map((e) => e.nirium_record as { prev: string | null; event: { to: string; metadata: { event?: string } } });
  strictEqual(recs[0].prev, null, "el primero no tiene anterior");
  strictEqual(recs[1].prev, m.tradeEvents[0].nirium_sha256, "cada uno apunta al anterior");
  strictEqual(recs[2].event.metadata.event, "cash_handoff_confirmed", "las acciones sin cambio de estado tambien");
  strictEqual(recs[3].event.to, "completed");
  deepStrictEqual(checkChain(m.tradeEvents), { ok: true, broken_at: null, missing: 0 });
  console.log("  ✓ todos los eventos del trade (creacion, lock, efectivo, cierre) quedan encadenados");
}

async function testOncePerEventChainedInAnchorOrder() {
  const m = memStore();
  await recordTradeEventReceipt("e1", m.store, enabledEnv);
  const again = await recordTradeEventReceipt("e1", m.store, enabledEnv);
  ok(!again.ok && "detail" in again && again.detail === "already_anchored");
  strictEqual(m.anchors(), 1, "cada evento una sola vez");
  await recordTradeEventReceipt("e3", m.store, enabledEnv);
  strictEqual((m.tradeEvents[2].nirium_record as { prev: string }).prev, m.tradeEvents[0].nirium_sha256, "encadena al ultimo anclado, en orden de anclaje");
  console.log("  ✓ una sola vez por evento, encadenado al ultimo recibo anclado del trade");
}

async function testFailedAnchorSavesNothing() {
  const m = memStore({ fail: true });
  ok(!(await recordTradeEventReceipt("e1", m.store, enabledEnv)).ok);
  strictEqual(m.tradeEvents[0].nirium_cid, undefined, "sin CID no se guarda nada; el backfill lo reintenta");
  const broken = { ...m.store, getTradeEvent: async () => { throw new Error("db down"); } } as ReceiptStore;
  ok(!(await recordTradeEventReceipt("e1", broken, enabledEnv)).ok, "si la base falla tampoco lanza");
  console.log("  ✓ si Nirium o la base fallan, no se guarda nada y no lanza");
}

async function testPlatformEventsChain() {
  const m = memStore();
  ok((await recordPlatformEventReceipt("p1", m.store, enabledEnv)).ok);
  ok((await recordPlatformEventReceipt("p2", m.store, enabledEnv)).ok);
  const p2 = m.platform[1].nirium_record as { kind: string; prev: string; event: { action: string } };
  strictEqual(p2.kind, "platform.event");
  strictEqual(p2.event.action, "DISPUTE_RESOLVED");
  strictEqual(p2.prev, m.platform[0].nirium_sha256);
  console.log("  ✓ KYC, antiabuso, admin y disputas quedan en su propia cadena");
}

function testTamperingBreaksTheChain() {
  const rows = (records: ReceiptRecord[]) => records.map((r, i) => ({ id: `e${i + 1}`, nirium_sha256: contentSha256(r), nirium_record: r }));
  const r1 = buildTradeEventRecord({ network: "testnet", event: ev(1, "unknown", "pending"), trade, prevSha256: null });
  const r2 = buildTradeEventRecord({ network: "testnet", event: ev(2, "pending", "locked"), trade, prevSha256: contentSha256(r1) });
  const r3 = buildTradeEventRecord({ network: "testnet", event: ev(4, "revealing", "completed"), trade, prevSha256: contentSha256(r2) });
  ok(checkChain(rows([r1, r2, r3])).ok);
  const edited = rows([r1, r2, r3].map((r) => structuredClone(r)));
  (edited[1].nirium_record as { trade: { agreement: { amount_mxn: string } } }).trade.agreement.amount_mxn = "5000.00";
  strictEqual(checkChain(edited).broken_at, "e2", "cambiar el monto guardado se detecta");
  strictEqual(checkChain(rows([r1, r3])).broken_at, "e2", "borrar un recibo de en medio se detecta");
  ok(checkChain(rows([r3, r1, r2])).ok, "la cadena se sigue por prev, no por el orden en que llegan las filas");
  const fork = buildTradeEventRecord({ network: "testnet", event: ev(9, "locked", "refunded"), trade, prevSha256: contentSha256(r1) });
  strictEqual(checkChain(rows([r1, r2, r3, fork])).ok, false, "un recibo metido despues, colgado de uno viejo, se detecta");
  const withGap = rows([r1, r2]).concat([{ id: "e3", nirium_sha256: null, nirium_record: null } as never]);
  deepStrictEqual(checkChain(withGap), { ok: false, broken_at: null, missing: 1 }, "un evento sin recibo cuenta como faltante");
  console.log("  ✓ cambiar, borrar o meter un recibo rompe la cadena; los faltantes se cuentan");
}

async function testFireIsBackgroundOrderedAndSafe() {
  const m = memStore();
  const p = [fireTradeEventReceipt(m.tradeEvents[0], m.store, enabledEnv), fireTradeEventReceipt(m.tradeEvents[1], m.store, enabledEnv)];
  strictEqual(m.anchors(), 0, "no corre en la misma llamada: el flujo no lo espera");
  await Promise.all(p);
  strictEqual(m.anchors(), 2, "dos eventos seguidos se anclan en orden, sin saltarse");
  strictEqual((m.tradeEvents[1].nirium_record as { prev: string }).prev, m.tradeEvents[0].nirium_sha256);
  strictEqual(fireTradeEventReceipt(m.tradeEvents[2], m.store, {} as NodeJS.ProcessEnv), undefined, "sin llave no hace nada");
  const angry = { ...m.store, getPlatformEvent: async () => { throw new Error("boom"); } } as ReceiptStore;
  await firePlatformEventReceipt({ id: "p1" }, angry, enabledEnv);
  console.log("  ✓ el disparo corre en segundo plano, en orden, y nunca rompe el flujo");
}

function testEventOrder() {
  const rows = [
    { id: "b", occurred_at: new Date("2026-12-01T18:01:00Z") },
    { id: "a", occurred_at: "2026-12-01T18:01:00.000Z" },
    { id: "c", occurred_at: new Date("2026-12-01T18:00:00Z") },
  ];
  deepStrictEqual(sortTradeEvents(rows).map((r) => r.id), ["c", "a", "b"], "por fecha y, si empatan, por id");
  console.log("  ✓ los eventos se ordenan igual que la bitacora (occurred_at, id)");
}

function testAdminView() {
  strictEqual(receiptView({ nirium_cid: null }), null);
  const v = receiptView({ nirium_cid: "QmX", nirium_sha256: "ab", nirium_record: JSON.stringify({ kind: "trade.event" }) });
  strictEqual(v?.verify_url, "https://nirium.xyz/verify?cid=QmX");
  deepStrictEqual(v?.record, { kind: "trade.event" });
  console.log("  ✓ el panel recibe CID, hash, link de verificacion y registro");
}

async function main() {
  testCanonicalHash();
  testAgreementSnapshotIsInEveryEvent();
  testNonceMakesHashUnguessable();
  testSignature();
  testEnabled();
  await testOnlyTheHashLeaves();
  await testAnchorFailuresNeverThrow();
  await testTradeEventsChainInOrder();
  await testOncePerEventChainedInAnchorOrder();
  await testFailedAnchorSavesNothing();
  await testPlatformEventsChain();
  testTamperingBreaksTheChain();
  await testFireIsBackgroundOrderedAndSafe();
  await testReceiptWaitsForCommit();
  testEventOrder();
  testAdminView();
  console.log("\nAll nirium-receipt tests passed.\n");
}

main().catch((err) => { console.error(err); process.exit(1); });
