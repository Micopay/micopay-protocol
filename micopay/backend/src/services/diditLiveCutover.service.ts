import db, { pool, withTransaction, type TxClient } from '../db/schema.js';
import { currentDiditEnvironment } from './didit.service.js';
import { getEffectiveKycLevel } from './kyc-gate.service.js';

/**
 * C0 · Paso de datos del cambio a Didit live.
 *
 * Con el backend ya en `DIDIT_ENVIRONMENT=live`, el nivel vigente de cada
 * persona solo sale de sus aprobaciones live. Esto deja los datos de acuerdo
 * con eso, persona por persona:
 *
 *  - Agente activo sin nivel live → vuelve a `pending_verification`, en pausa
 *    y fuera del mapa. Se reactiva con el flujo
 *    normal (`activateProvider`), que exige el KYC live. Sus operaciones
 *    abiertas no se tocan.
 *  - Caché `users.kyc_level` > 0 sin nivel live → a 0, sin proveedor ni fecha.
 *    Ninguna decisión la lee ya; se limpia para que nadie la confunda.
 *
 * Cada persona va en su propia transacción, con su fila tomada y el nivel
 * recalculado DENTRO: si justo se aprobó en live, no se le toca. Cada cambio
 * deja una fila en `platform_risk_events`. Repetirlo no cambia nada.
 */

export interface CutoverCandidate {
  user_id: string;
  username: string | null;
  provider_status: string | null;
  kyc_level: number;
  pause: boolean;
  clear_cache: boolean;
}

export interface CutoverResult {
  user_id: string;
  username: string | null;
  paused: boolean;
  cache_cleared: boolean;
  skipped_reason?: string;
}

const FOR_UPDATE = pool ? ' FOR UPDATE' : '';

function assertLive(): void {
  if (currentDiditEnvironment() !== 'live') {
    throw new Error('El cambio a live solo corre con DIDIT_ENVIRONMENT=live.');
  }
}

interface UserRow {
  id: string;
  username: string | null;
  provider_status: string | null;
  kyc_level: number | string | null;
}

/** Solo lectura: a quién tocaría y qué. */
export async function planDiditLiveCutover(): Promise<CutoverCandidate[]> {
  assertLive();
  const users = await db.getMany<UserRow>(
    `SELECT id, username, provider_status, kyc_level FROM users
      WHERE deleted_at IS NULL AND (provider_status = 'active' OR kyc_level > 0)
      ORDER BY username`,
  );

  const plan: CutoverCandidate[] = [];
  for (const u of users) {
    if ((await getEffectiveKycLevel(u.id)) > 0) continue;
    const kycLevel = Number(u.kyc_level ?? 0);
    plan.push({
      user_id: u.id,
      username: u.username,
      provider_status: u.provider_status,
      kyc_level: kycLevel,
      pause: u.provider_status === 'active',
      clear_cache: kycLevel > 0,
    });
  }
  return plan;
}

async function logRiskEvent(tx: TxClient, actor: string, userId: string, details: Record<string, unknown>) {
  await tx.execute(
    `INSERT INTO platform_risk_events (action, actor_user_id, entity_type, entity_id, details)
     VALUES ($1, NULL, 'user', $2, $3)`,
    ['kyc.didit_live_cutover', userId, JSON.stringify({ ...details, operator: actor })],
  );
}

async function cutoverOne(tx: TxClient, userId: string, actor: string): Promise<CutoverResult> {
  const user = await tx.getOne<UserRow>(
    `SELECT id, username, provider_status, kyc_level FROM users WHERE id = $1${FOR_UPDATE}`,
    [userId],
  );
  if (!user) return { user_id: userId, username: null, paused: false, cache_cleared: false, skipped_reason: 'not_found' };

  const liveLevel = await getEffectiveKycLevel(userId, tx);
  if (liveLevel > 0) {
    return { user_id: userId, username: user.username, paused: false, cache_cleared: false, skipped_reason: 'has_live_kyc' };
  }

  const pause = user.provider_status === 'active';
  const previousLevel = Number(user.kyc_level ?? 0);
  const clearCache = previousLevel > 0;

  if (pause) {
    await tx.execute(
      `UPDATE users
          SET provider_status = 'pending_verification', availability = 'paused', merchant_available = false
        WHERE id = $1 AND provider_status = 'active'`,
      [userId],
    );
  }
  if (clearCache) {
    await tx.execute(
      `UPDATE users SET kyc_level = 0, kyc_provider = NULL, kyc_level_verified_at = NULL WHERE id = $1`,
      [userId],
    );
  }
  if (pause || clearCache) {
    await logRiskEvent(tx, actor, userId, {
      reason: 'Sin KYC de Didit vigente en el entorno live (C0).',
      paused: pause,
      previous_provider_status: user.provider_status,
      cache_cleared: clearCache,
      previous_kyc_level: previousLevel,
    });
  }
  return { user_id: userId, username: user.username, paused: pause, cache_cleared: clearCache };
}

/** Aplica el plan persona por persona. `actor` es quien lo corre, para el registro. */
export async function applyDiditLiveCutover(actor: string): Promise<CutoverResult[]> {
  assertLive();
  if (!actor.trim()) throw new Error('Falta quién corre el cambio (actor).');
  const plan = await planDiditLiveCutover();
  const results: CutoverResult[] = [];
  for (const c of plan) {
    results.push(await withTransaction((tx) => cutoverOne(tx, c.user_id, actor)));
  }
  return results;
}
