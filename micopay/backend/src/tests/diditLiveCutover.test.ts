/**
 * C0 · Paso de datos del cambio a Didit live.
 *
 * NECESITA POSTGRESQL REAL: cada persona va en su transacción con su fila
 * tomada, y el registro de riesgo es solo de inserción.
 *
 *   DATABASE_URL=postgres://... npm run test:didit-cutover
 */
import { strictEqual, ok, rejects } from "assert";
import db from "../db/schema.js";
import { approveKycSession } from "./kycFixtures.js";
import { applyDiditLiveCutover, planDiditLiveCutover } from "../services/diditLiveCutover.service.js";

const RUN = Math.random().toString(36).slice(2, 8);
let seq = 0;

async function createUser(label: string, providerStatus: string, cacheLevel = 0): Promise<string> {
  seq++;
  const suffix = `${RUN}${String(seq).padStart(2, "0")}`;
  const row = await db.getOne<{ id: string }>(
    `INSERT INTO users (stellar_address, username, phone_hash, provider_status, availability, merchant_available, kyc_level)
     VALUES ($1, $2, $3, $4, 'online', $5, $6) RETURNING id`,
    [`G${"V".repeat(47)}${suffix}`, `cut_${label}_${suffix}`, `h_cut_${label}_${suffix}`, providerStatus, providerStatus === "active", cacheLevel],
  );
  if (!row?.id) throw new Error(`seed ${label}`);
  return row.id;
}

async function userOf(id: string) {
  return db.getOne<{ provider_status: string; availability: string; merchant_available: boolean; kyc_level: number; kyc_provider: string | null }>(
    "SELECT provider_status, availability, merchant_available, kyc_level, kyc_provider FROM users WHERE id = $1",
    [id],
  );
}

async function riskEventsOf(id: string): Promise<number> {
  const row = await db.getOne<{ n: string }>(
    "SELECT COUNT(*)::text AS n FROM platform_risk_events WHERE entity_id = $1 AND action = 'kyc.didit_live_cutover'",
    [id],
  );
  return Number(row?.n ?? 0);
}

async function main() {
  console.log("\n  C0 · cambio a Didit live:\n");

  delete process.env.DIDIT_ENVIRONMENT;
  await rejects(() => planDiditLiveCutover(), /DIDIT_ENVIRONMENT=live/, "fuera de live no corre");
  console.log("  ✓ no corre si el backend no está en live");

  // Agentes con KYC de sandbox, con nivel solo en la caché y sin KYC; una
  // persona que no es agente con caché de sandbox; y un agente que ya hizo
  // su KYC live.
  const sandboxAgent = await createUser("sandbox_agent", "active", 1);
  await approveKycSession(sandboxAgent, 1, { environment: "sandbox" });
  const manualAgent = await createUser("manual_agent", "active", 1);
  const noKycAgent = await createUser("nokyc_agent", "active", 0);
  const client = await createUser("client", "not_enrolled", 2);
  await approveKycSession(client, 2, { environment: "sandbox" });
  const liveAgent = await createUser("live_agent", "active", 1);
  await approveKycSession(liveAgent, 1, { environment: "live" });

  process.env.DIDIT_ENVIRONMENT = "live";
  try {
    const plan = await planDiditLiveCutover();
    const planned = new Set(plan.map((p) => p.user_id));
    ok([sandboxAgent, manualAgent, noKycAgent, client].every((id) => planned.has(id)), "el plan incluye a los cuatro");
    ok(!planned.has(liveAgent), "y no al agente con KYC live");
    strictEqual(await userOf(sandboxAgent).then((u) => u?.provider_status), "active", "el plan no escribe nada");
    console.log("  ✓ el plan lista a quien no tiene KYC live y no escribe");

    await rejects(() => applyDiditLiveCutover(" "), /actor/, "sin actor no aplica");

    await applyDiditLiveCutover("prueba");

    for (const id of [sandboxAgent, manualAgent, noKycAgent]) {
      const u = await userOf(id);
      strictEqual(u?.provider_status, "pending_verification", "agente sin KYC live: pendiente");
      strictEqual(u?.availability, "paused");
      strictEqual(u?.merchant_available, false, "fuera del mapa");
      strictEqual(Number(u?.kyc_level), 0, "y sin nivel en caché");
      strictEqual(await riskEventsOf(id), 1, "con su registro");
    }
    const c = await userOf(client);
    strictEqual(c?.provider_status, "not_enrolled", "a quien no es agente no se le cambia el estado");
    strictEqual(Number(c?.kyc_level), 0, "solo la caché");
    strictEqual(c?.kyc_provider, null);
    const l = await userOf(liveAgent);
    strictEqual(l?.provider_status, "active", "el agente con KYC live sigue activo");
    strictEqual(await riskEventsOf(liveAgent), 0);
    const sessions = await db.getOne<{ n: string }>(
      "SELECT COUNT(*)::text AS n FROM kyc_didit_sessions WHERE user_id = ANY($1)",
      [[sandboxAgent, client]],
    );
    strictEqual(Number(sessions?.n), 2, "las sesiones de sandbox no se borran: son evidencia");
    console.log("  ✓ pausa a los agentes sin KYC live, limpia la caché y deja registro");

    await applyDiditLiveCutover("prueba");
    for (const id of [sandboxAgent, manualAgent, noKycAgent]) {
      strictEqual(await riskEventsOf(id), 1, "repetirlo no vuelve a registrar");
    }
    console.log("  ✓ repetirlo no cambia nada");
  } finally {
    delete process.env.DIDIT_ENVIRONMENT;
  }

  console.log("\nAll C0 cutover tests passed.\n");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
