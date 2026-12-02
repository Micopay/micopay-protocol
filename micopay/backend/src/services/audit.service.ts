import db from "../db/schema.js";
import { firePlatformEventReceipt } from "./niriumReceipt.service.js";

export interface AuditEventInput {
  action: string;
  actorUserId: string | null;
  entityType: string;
  entityId: string;
  details?: Record<string, unknown>;
}

/** Platform-wide risk and admin audit trail (#82). */
export async function logAuditEvent(input: AuditEventInput) {
  const { action, actorUserId, entityType, entityId, details = {} } = input;

  const row = await db.getOne<{ id: string }>(
    `INSERT INTO platform_risk_events (action, actor_user_id, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [action, actorUserId, entityType, entityId, details],
  );

  // Recibo de Nirium de este evento (cadena de plataforma): en segundo plano, nunca
  // frena ni rompe al que llama. Sin NIRIUM_RECEIPT_SECRET no hace nada.
  if (row?.id) firePlatformEventReceipt(row);
}
