import db, { pool, withTransaction, type TxClient } from '../db/schema.js';
import {
  currentDiditEnvironment,
  type DiditDecisionStatus,
  type DiditEnvironment,
} from './didit.service.js';
import { getEffectiveKyc } from './kyc-gate.service.js';

/**
 * C0 · Qué se hace con un aviso de Didit YA autenticado (la firma se revisa
 * antes, en la ruta). Vive aquí y no en la ruta para que las pruebas ejerciten
 * este mismo código, no una copia.
 *
 * Reglas, en orden:
 *  1. Tres entornos tienen que coincidir: el del backend, el del cuerpo firmado
 *     y el de la sesión. Si alguno falta o difiere, se registra y no se aplica.
 *     Así una aprobación de sandbox nunca da nivel en live, aunque llegue tarde.
 *  2. La decisión se ata a NUESTRA sesión (KYC-1): el aviso dice qué sesión y
 *     con qué resultado; a quién y a qué nivel lo dice la base.
 *  3. Una sesión aprobada no vuelve atrás.
 *  4. Sesión y caché `users.kyc_level` se escriben en una sola transacción, con
 *     la sesión y el usuario tomados. La fecha de aprobación es la del registro
 *     en Didit y se fija una sola vez: un reintento no estira la vigencia.
 *  5. Si la sesión todavía no existe aquí, el aviso se guarda y se aplica
 *     cuando aparece (`applyPendingDiditDeliveries`).
 *
 * Todo aviso deja una fila en `kyc_webhook_deliveries` con lo que se hizo.
 */

export type DiditDeliveryOutcome =
  | 'applied'
  | 'applied_late'
  | 'duplicate'
  | 'unknown_session'
  | 'environment_mismatch'
  | 'refused_downgrade';

export interface DiditDelivery {
  eventId: string | null;
  sessionId: string;
  /** El entorno que dice el cuerpo firmado; null si no venía. */
  payloadEnvironment: DiditEnvironment | null;
  status: DiditDecisionStatus;
  reason: string | null;
  /** Cuándo cambió el registro en Didit (ver `diditRecordChangedAt`). */
  changedAt: Date;
}

interface LockedSession {
  session_id: string;
  user_id: string;
  requested_level: number | string;
  status: DiditDecisionStatus;
  environment: string;
}

// En el store en memoria (tests sin PostgreSQL) no hay locks y su intérprete
// de SQL no entiende FOR UPDATE; ahí se omite, igual que en trade.service.
const FOR_UPDATE = pool ? ' FOR UPDATE' : '';

async function recordDelivery(
  tx: TxClient,
  delivery: DiditDelivery,
  outcome: DiditDeliveryOutcome,
): Promise<DiditDeliveryOutcome> {
  await tx.execute(
    `INSERT INTO kyc_webhook_deliveries
       (event_id, session_id, environment, status, decision_reason, record_changed_at, outcome, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      delivery.eventId,
      delivery.sessionId,
      delivery.payloadEnvironment,
      delivery.status,
      delivery.reason,
      delivery.changedAt.toISOString(),
      outcome,
      new Date().toISOString(),
    ],
  );
  return outcome;
}

/**
 * Recalcula la caché del usuario desde sus sesiones, con su fila tomada para
 * que dos aprobaciones simultáneas de sesiones distintas no se pisen.
 * Idempotente: sirve también para reparar una caché incompleta.
 */
async function refreshKycLevelCache(tx: TxClient, userId: string): Promise<void> {
  await tx.getOne(`SELECT id FROM users WHERE id = $1${FOR_UPDATE}`, [userId]);
  const { level, verifiedAt } = await getEffectiveKyc(userId, tx);
  if (level === 0) return;
  await tx.execute(
    `UPDATE users SET kyc_level = $1, kyc_provider = 'didit', kyc_level_verified_at = $2 WHERE id = $3`,
    [level, verifiedAt ? verifiedAt.toISOString() : null, userId],
  );
}

async function applyInTx(
  tx: TxClient,
  delivery: DiditDelivery,
  appliedOutcome: 'applied' | 'applied_late',
): Promise<DiditDeliveryOutcome> {
  const backendEnvironment = currentDiditEnvironment();
  if (delivery.payloadEnvironment !== backendEnvironment) {
    return recordDelivery(tx, delivery, 'environment_mismatch');
  }

  const session = await tx.getOne<LockedSession>(
    `SELECT session_id, user_id, requested_level, status, environment
       FROM kyc_didit_sessions WHERE session_id = $1${FOR_UPDATE}`,
    [delivery.sessionId],
  );
  if (!session) {
    return recordDelivery(tx, delivery, 'unknown_session');
  }
  if (session.environment !== backendEnvironment) {
    return recordDelivery(tx, delivery, 'environment_mismatch');
  }

  if (session.status === 'approved' && delivery.status !== 'approved') {
    return recordDelivery(tx, delivery, 'refused_downgrade');
  }

  if (session.status === delivery.status) {
    // Que la sesión ya diga "aprobada" no prueba que la caché se escribió:
    // antes eran dos sentencias sueltas. Reparar es idempotente.
    if (delivery.status === 'approved') await refreshKycLevelCache(tx, session.user_id);
    return recordDelivery(tx, delivery, 'duplicate');
  }

  await tx.execute(
    `UPDATE kyc_didit_sessions SET status = $1, decision_reason = $2, updated_at = NOW() WHERE session_id = $3`,
    [delivery.status, delivery.reason, delivery.sessionId],
  );

  if (delivery.status === 'approved') {
    // La fecha de aprobación se fija la primera vez y no se mueve.
    await tx.execute(
      `UPDATE kyc_didit_sessions SET approved_at = $1 WHERE session_id = $2 AND approved_at IS NULL`,
      [delivery.changedAt.toISOString(), delivery.sessionId],
    );
    await refreshKycLevelCache(tx, session.user_id);
  }

  return recordDelivery(tx, delivery, appliedOutcome);
}

export async function applyDiditDelivery(delivery: DiditDelivery): Promise<DiditDeliveryOutcome> {
  return withTransaction((tx) => applyInTx(tx, delivery, 'applied'));
}

interface StoredDelivery {
  event_id: string | null;
  session_id: string;
  environment: string | null;
  status: DiditDecisionStatus;
  decision_reason: string | null;
  record_changed_at: string | Date;
  received_at: string | Date;
}

/**
 * Aplica los avisos que llegaron antes que la sesión local. Se llama justo
 * después de crear la sesión; cada aviso se aplica en orden de llegada y deja
 * su propia fila nueva (la tabla es solo de inserción).
 */
export async function applyPendingDiditDeliveries(sessionId: string): Promise<DiditDeliveryOutcome[]> {
  const pending = await db.getMany<StoredDelivery>(
    `SELECT event_id, session_id, environment, status, decision_reason, record_changed_at, received_at
       FROM kyc_webhook_deliveries
      WHERE session_id = $1 AND outcome = 'unknown_session'
      ORDER BY received_at ASC`,
    [sessionId],
  );

  const outcomes: DiditDeliveryOutcome[] = [];
  for (const row of pending) {
    const environment = row.environment === 'live' || row.environment === 'sandbox' ? row.environment : null;
    outcomes.push(
      await withTransaction((tx) =>
        applyInTx(
          tx,
          {
            eventId: row.event_id,
            sessionId: row.session_id,
            payloadEnvironment: environment,
            status: row.status,
            reason: row.decision_reason,
            changedAt: new Date(row.record_changed_at),
          },
          'applied_late',
        ),
      ),
    );
  }
  return outcomes;
}
