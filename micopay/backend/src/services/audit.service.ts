import db, { type TxClient } from "../db/schema.js";

export interface AuditEventInput {
  action: string;
  actorUserId: string | null;
  entityType: string;
  entityId: string;
  details?: Record<string, unknown>;
}

/**
 * Platform-wide risk and admin audit trail (#82).
 *
 * `tx`: el cliente de la transacción que hizo el cambio, para que el cambio y
 * su evento se guarden juntos o ninguno. Sin él, el evento va por su cuenta.
 */
export async function logAuditEvent(input: AuditEventInput, tx: Pick<TxClient, "execute"> = db) {
  const { action, actorUserId, entityType, entityId, details = {} } = input;

  await tx.execute(
    `INSERT INTO platform_risk_events (action, actor_user_id, entity_type, entity_id, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [action, actorUserId, entityType, entityId, details],
  );
}
