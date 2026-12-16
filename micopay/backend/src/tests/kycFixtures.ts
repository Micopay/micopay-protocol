/**
 * C0 · Dar nivel de KYC a un usuario de prueba.
 *
 * Desde C0 el nivel vigente se calcula con las sesiones de Didit aprobadas del
 * entorno del backend (`getEffectiveKycLevel`); `users.kyc_level` es solo una
 * caché. Una prueba que quiera un usuario verificado tiene que crear esa
 * sesión, no escribir la columna. Sirve igual contra PostgreSQL y contra el
 * store en memoria.
 */
import { randomUUID } from "crypto";
import db from "../db/schema.js";
import type { DiditEnvironment } from "../services/didit.service.js";

export async function approveKycSession(
  userId: string,
  level: number,
  opts: { environment?: DiditEnvironment; approvedAt?: string | Date } = {},
): Promise<string> {
  const environment = opts.environment ?? (process.env.DIDIT_ENVIRONMENT === "live" ? "live" : "sandbox");
  const approvedAt = new Date(opts.approvedAt ?? new Date()).toISOString();
  const sessionId = `fx_${randomUUID()}`;
  await db.execute(
    `INSERT INTO kyc_didit_sessions
       (session_id, user_id, requested_level, status, environment, approved_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'approved', $4, $5, $5, $5)`,
    [sessionId, userId, level, environment, approvedAt],
  );
  return sessionId;
}
