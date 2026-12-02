/**
 * Ejemplo de punta a punta, contra el nodo de TESTNET de Nirium:
 * un trade de 500 pesos a una tasa congelada, su registro de bloqueo, el hash,
 * la firma con una llave de prueba creada en memoria (no se guarda) y el anclaje.
 * Imprime el CID y el link para verificarlo en el navegador.
 *
 *   npm run nirium:receipt-example
 *
 * Es un ejemplo: no hay trade real ni tx real detras; el tag lo dice.
 */

import { Keypair } from "@stellar/stellar-sdk";
import { stroopsAtFrozenRate } from "../services/assetRate.service.js";
import { buildLockRecord, canonicalJson, contentSha256, anchorReceipt, verifyUrl } from "../services/niriumReceipt.service.js";

async function main() {
  const rateMxn = "3.1268270";
  const record = buildLockRecord({
    tradeId: "example-0001",
    amountMxn: 500,
    assetCode: "XLM",
    rateMxn,
    rateSource: "example",
    rateLockedAt: new Date().toISOString(),
    amountStroops: stroopsAtFrozenRate(500, rateMxn).toString(),
    platformFeeMxn: 5,
    lockTxHash: null,
    network: "testnet",
  });

  console.log("Registro (se queda en MicoPay):\n" + canonicalJson(record) + "\n");
  console.log("sha-256 (lo unico que sale):", contentSha256(record));

  const key = Keypair.random();
  const r = await anchorReceipt(record, {
    env: { NIRIUM_RECEIPTS_ENABLED: "true", NIRIUM_RECEIPT_SECRET: key.secret(), NIRIUM_NODE_URL: "https://nirium-agent.fly.dev" } as NodeJS.ProcessEnv,
    tag: "micopay:example",
  });
  if (!r.ok) {
    console.error("No se anclo:", r.reason);
    process.exit(1);
  }
  console.log("Firmado por:", r.key);
  console.log("CID:", r.cid);
  console.log("Verificar:", verifyUrl(r.cid));
}

main().catch((err) => { console.error(err); process.exit(1); });
