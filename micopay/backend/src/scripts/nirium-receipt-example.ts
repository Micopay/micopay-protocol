/**
 * Ejemplo de punta a punta, contra el nodo de TESTNET de Nirium: tres eventos de
 * un trade de 500 pesos (creado con la tasa congelada, bloqueado, completado), cada
 * uno encadenado al anterior, firmados con una llave de prueba creada en memoria
 * (no se guarda). Imprime el CID de cada uno y el link para verificarlo.
 *
 *   npm run nirium:receipt-example
 *
 * Es un ejemplo: no hay trade real ni tx real detras; el tag lo dice.
 */

import { Keypair } from "@stellar/stellar-sdk";
import { stroopsAtFrozenRate } from "../services/assetRate.service.js";
import { buildTradeEventRecord, canonicalJson, anchorReceipt, verifyUrl, type TradeSnapshotRow } from "../services/niriumReceipt.service.js";

async function main() {
  const rate = "3.1268270";
  const trade: TradeSnapshotRow = {
    id: "example-0001", status: "pending", amount_mxn: "500.00", platform_fee_mxn: "5.00", provider_fee_mxn: "2.50", payout_mxn: "492.50",
    asset_code: "XLM", rate_mxn: rate, rate_source: "example", rate_locked_at: new Date().toISOString(),
    amount_stroops: stroopsAtFrozenRate(500, rate).toString(), lock_tx_hash: null, release_tx_hash: null,
  };
  const steps: [string, string, Partial<TradeSnapshotRow>][] = [
    ["unknown", "pending", {}],
    ["pending", "locked", { status: "locked", lock_tx_hash: "example-lock" }],
    ["revealing", "completed", { status: "completed", lock_tx_hash: "example-lock", release_tx_hash: "example-release" }],
  ];
  const env = { NIRIUM_RECEIPT_SECRET: Keypair.random().secret(), NIRIUM_NODE_URL: "https://nirium-agent.fly.dev" } as NodeJS.ProcessEnv;

  let prev: string | null = null;
  for (const [i, [from, to, change]] of steps.entries()) {
    const record = buildTradeEventRecord({
      network: "testnet",
      event: { id: `example-event-${i + 1}`, trade_id: trade.id, from_state: from, to_state: to, actor: "example", metadata: {}, occurred_at: new Date().toISOString() },
      trade: { ...trade, ...change },
      prevSha256: prev,
    });
    const r = await anchorReceipt(record, { env, tag: "micopay:example" });
    if (!r.ok) { console.error(`${to}: no se anclo (${r.reason})`); process.exit(1); }
    console.log(`${from} -> ${to}`);
    console.log("  registro (se queda en MicoPay):", canonicalJson(record).slice(0, 140) + "…");
    console.log("  sha-256 (lo unico que sale):", r.contentSha256, "| prev:", prev ?? "null");
    console.log("  CID:", r.cid, "|", verifyUrl(r.cid));
    prev = r.contentSha256;
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
