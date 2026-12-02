/**
 * Recibos de trade anclados con Nirium. Que se fija aqui:
 *   - el mismo registro da el mismo hash sin importar el orden de las llaves;
 *   - cambiar el acuerdo en pesos o la tasa cambia el hash (eso es lo que una disputa necesita);
 *   - la firma es de la llave de MicoPay y verifica sobre `nirium-audit-v1:<sha256>`;
 *   - apagado por defecto: sin la variable no se llama a la red;
 *   - si Nirium falla o no responde, no lanza: el trade sigue igual;
 *   - solo sale el hash, nunca el registro.
 *
 * No necesita PostgreSQL ni red: el fetch se inyecta.
 */

import { strictEqual, ok, notStrictEqual, deepStrictEqual } from "assert";
import { Keypair } from "@stellar/stellar-sdk";
import {
  buildLockRecord,
  buildCloseRecord,
  canonicalJson,
  contentSha256,
  signStatement,
  receiptsEnabled,
  anchorReceipt,
  STATEMENT_PREFIX,
} from "../services/niriumReceipt.service.js";

const lockInput = {
  tradeId: "00000000-0000-4000-8000-000000000001",
  amountMxn: 500,
  assetCode: "XLM",
  rateMxn: "3.1268270",
  rateSource: "stellar-dex",
  rateLockedAt: "2026-12-01T18:00:00.000Z",
  amountStroops: "1599065000",
  platformFeeMxn: 5,
  lockTxHash: "a".repeat(64),
  network: "testnet" as const,
};

const secret = Keypair.random().secret();
const enabledEnv = { NIRIUM_RECEIPTS_ENABLED: "true", NIRIUM_RECEIPT_SECRET: secret } as NodeJS.ProcessEnv;

function testCanonicalHashIgnoresKeyOrder() {
  strictEqual(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  strictEqual(contentSha256({ b: 1, a: 2 }), contentSha256({ a: 2, b: 1 }));
  console.log("  ✓ el hash no depende del orden de las llaves");
}

function testPesoAgreementIsInTheHash() {
  const base = contentSha256(buildLockRecord(lockInput));
  notStrictEqual(contentSha256(buildLockRecord({ ...lockInput, amountMxn: 501 })), base, "otro monto en pesos, otro hash");
  notStrictEqual(contentSha256(buildLockRecord({ ...lockInput, rateMxn: "3.1268271" })), base, "otra tasa, otro hash");
  notStrictEqual(contentSha256(buildLockRecord({ ...lockInput, amountStroops: "5000000000" })), base, "otro bloqueo, otro hash");
  const rec = buildLockRecord(lockInput) as { agreement: { amount_mxn: string }; rate: { rate_mxn: string } };
  strictEqual(rec.agreement.amount_mxn, "500");
  strictEqual(rec.rate.rate_mxn, "3.1268270", "la tasa va como texto, sin perder decimales");
  console.log("  ✓ el acuerdo en pesos, la tasa y el bloqueo entran en el hash");
}

function testCloseRecordDropsMetadata() {
  const rec = buildCloseRecord({
    tradeId: lockInput.tradeId,
    finalState: "completed",
    lockTxHash: lockInput.lockTxHash,
    releaseTxHash: "b".repeat(64),
    network: "testnet",
    events: [
      { from_state: "unknown", to_state: "pending", actor: "buyer", occurred_at: "2026-12-01T18:00:00Z", metadata: { phone: "x" } } as never,
      { from_state: "pending", to_state: "completed", actor: "seller", occurred_at: "2026-12-01T18:20:00Z" },
    ],
  }) as { events: Record<string, unknown>[] };
  deepStrictEqual(Object.keys(rec.events[0]).sort(), ["actor", "at", "from", "to"], "metadata no entra al registro");
  ok(!canonicalJson(rec).includes("phone"));
  console.log("  ✓ el registro de cierre lleva la secuencia de estados sin metadata");
}

function testSignatureIsMicopaysAndVerifies() {
  const sha = contentSha256(buildLockRecord(lockInput));
  const s = signStatement(sha, secret);
  strictEqual(s.statement, `${STATEMENT_PREFIX}${sha}`);
  strictEqual(s.key, Keypair.fromSecret(secret).publicKey());
  ok(Keypair.fromPublicKey(s.key).verify(Buffer.from(s.statement, "utf8"), Buffer.from(s.signature, "base64")), "la firma verifica");
  ok(!Keypair.fromPublicKey(s.key).verify(Buffer.from(`${STATEMENT_PREFIX}${"0".repeat(64)}`, "utf8"), Buffer.from(s.signature, "base64")), "no verifica para otro hash");
  console.log("  ✓ firma ed25519 de la llave de MicoPay sobre nirium-audit-v1:<sha256>");
}

async function testOffByDefaultNeverCallsTheNetwork() {
  strictEqual(receiptsEnabled({} as NodeJS.ProcessEnv), false);
  strictEqual(receiptsEnabled({ NIRIUM_RECEIPTS_ENABLED: "true" } as NodeJS.ProcessEnv), false, "sin llave sigue apagado");
  let calls = 0;
  const r = await anchorReceipt(buildLockRecord(lockInput), { env: {} as NodeJS.ProcessEnv, fetchImpl: (async () => { calls++; return new Response("{}"); }) as typeof fetch });
  strictEqual(r.ok, false);
  strictEqual(calls, 0, "apagado no toca la red");
  console.log("  ✓ apagado por defecto: no llama a la red");
}

async function testSendsOnlyTheHash() {
  let sent: Record<string, unknown> = {};
  let url = "";
  const fetchImpl = (async (u: string, init: RequestInit) => {
    url = u; sent = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ cid: "QmExample", gatewayUrl: "https://gw/ipfs/QmExample" }), { status: 201 });
  }) as typeof fetch;
  const record = buildLockRecord(lockInput);
  const r = await anchorReceipt(record, { env: enabledEnv, tag: `micopay:lock:${lockInput.tradeId}`, txHash: lockInput.lockTxHash, fetchImpl });
  ok(r.ok && r.cid === "QmExample");
  strictEqual(url, "https://nirium-agent.fly.dev/api/audit/log", "testnet por defecto");
  strictEqual(sent.hash, contentSha256(record));
  ok(!("record" in sent), "el registro completo no sale de MicoPay");
  ok(!JSON.stringify(sent).includes("500"), "el monto no viaja, solo su hash");
  strictEqual((sent.agent as { key: string }).key, Keypair.fromSecret(secret).publicKey());
  console.log("  ✓ solo viajan el hash, la llave publica, la firma, el tag y la tx");
}

async function testFailuresNeverThrow() {
  const down = await anchorReceipt(buildLockRecord(lockInput), { env: enabledEnv, fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  ok(!down.ok && down.reason.startsWith("unreachable"));
  const refused = await anchorReceipt(buildLockRecord(lockInput), { env: enabledEnv, fetchImpl: (async () => new Response(JSON.stringify({ error: "bad signature" }), { status: 400 })) as typeof fetch });
  ok(!refused.ok && refused.reason === "http_400: bad signature");
  const badKey = await anchorReceipt(buildLockRecord(lockInput), { env: { NIRIUM_RECEIPTS_ENABLED: "true", NIRIUM_RECEIPT_SECRET: "not-a-secret" } as NodeJS.ProcessEnv });
  ok(!badKey.ok && badKey.reason === "invalid_secret");
  console.log("  ✓ si Nirium falla, no responde o la llave es invalida, no lanza");
}

async function main() {
  testCanonicalHashIgnoresKeyOrder();
  testPesoAgreementIsInTheHash();
  testCloseRecordDropsMetadata();
  testSignatureIsMicopaysAndVerifies();
  await testOffByDefaultNeverCallsTheNetwork();
  await testSendsOnlyTheHash();
  await testFailuresNeverThrow();
  console.log("\nAll nirium-receipt tests passed.\n");
}

main().catch((err) => { console.error(err); process.exit(1); });
