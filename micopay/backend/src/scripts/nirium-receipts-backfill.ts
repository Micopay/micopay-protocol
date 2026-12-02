/**
 * Ancla, en orden, los eventos que todavia no tienen recibo de Nirium: los que
 * quedaron pendientes porque Nirium no respondio, porque hubo limite de peticiones
 * o porque el recibo se encendio con eventos ya existentes.
 *
 *   npm run nirium:receipts-backfill
 *   NIRIUM_BACKFILL_DELAY_MS=3500 NIRIUM_BACKFILL_LIMIT=500 npm run nirium:receipts-backfill
 *
 * Trades: evento por evento en el orden de la bitacora; si uno falla, el resto de
 * ese trade espera a la siguiente corrida (la cadena no se salta eslabones).
 * Plataforma: en orden de created_at. Nunca modifica las bitacoras.
 */

import db from "../db/schema.js";
import { receiptsEnabled, recordTradeEventReceipt, recordPlatformEventReceipt, sortTradeEvents } from "../services/niriumReceipt.service.js";

const delayMs = Number(process.env.NIRIUM_BACKFILL_DELAY_MS ?? 3500);
const limit = Number(process.env.NIRIUM_BACKFILL_LIMIT ?? 500);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!receiptsEnabled()) {
    console.log("Recibos apagados: falta NIRIUM_RECEIPT_SECRET (o NIRIUM_RECEIPTS_ENABLED=false).");
    return;
  }
  const done = new Set((await db.getMany<{ id: string }>("SELECT id FROM nirium_receipts", [])).map((r) => r.id));
  let anchored = 0;
  let failed = 0;

  const events = await db.getMany<{ id: string; trade_id: string; occurred_at: unknown }>("SELECT id, trade_id, occurred_at FROM audit_log", []);
  const byTrade = new Map<string, typeof events>();
  for (const e of events) if (!done.has(`audit_log:${e.id}`)) byTrade.set(e.trade_id, [...(byTrade.get(e.trade_id) ?? []), e]);

  for (const [tradeId, pending] of byTrade) {
    for (const e of sortTradeEvents(pending)) {
      if (anchored >= limit) break;
      const r = await recordTradeEventReceipt(e.id);
      if (r.ok) { anchored++; await sleep(delayMs); continue; }
      if (!("detail" in r) || r.detail !== "already_anchored") { failed++; console.warn(`trade ${tradeId}: ${"detail" in r ? r.detail : r.reason}`); break; }
    }
  }

  const platform = await db.getMany<{ id: string; created_at: unknown }>("SELECT id, created_at FROM platform_risk_events", []);
  for (const e of platform.filter((p) => !done.has(`platform_risk_events:${p.id}`))
    .sort((a, b) => new Date(String(a.created_at)).getTime() - new Date(String(b.created_at)).getTime())) {
    if (anchored >= limit) break;
    const r = await recordPlatformEventReceipt(e.id);
    if (r.ok) { anchored++; await sleep(delayMs); } else { failed++; console.warn(`platform ${e.id}: ${"detail" in r ? r.detail : r.reason}`); break; }
  }

  console.log(`Anclados: ${anchored}. Pendientes por error: ${failed}.`);
}

main().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
