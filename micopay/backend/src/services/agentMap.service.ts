/**
 * B7 (micopay-admin#17): puntos del mapa de agentes para la consola.
 *
 * - Lee `merchant_configs` directo (LEFT JOIN), nunca por el GET de
 *   configuracion de comerciante, que crea una fila si falta.
 * - Coordenadas redondeadas a 3 decimales (~100 m), igual que el
 *   descubrimiento publico (merchant.service.ts). `null` si no hay ubicacion.
 * - Cada punto lleva el veredicto de B6 (`evaluateAgentReadiness`) para la red
 *   y el activo pedidos, y la disponibilidad (`merchant_available`).
 * - El alta (nivel de KYC vigente, zona y terminos) sale de la MISMA consulta:
 *   nada de una lectura por agente en cada recarga del mapa. El nivel vigente
 *   se calcula como `getEffectiveKyc` (kyc-gate.service.ts): el mayor nivel
 *   aprobado en el entorno de Didit de este backend y dentro del vencimiento.
 *
 * La forma es `AgentMapPoint` de micopay-admin (src/api/types.ts).
 */
import {
  evaluateAgentReadiness,
  readHorizonAccount,
  type Network,
  type Verdict,
} from './agentReadiness.service.js';
import type { HorizonAccount } from './receiverReadiness.service.js';
import type { AgentAccountState } from './agentReadiness.service.js';
import { currentDiditEnvironment } from './didit.service.js';
import { config } from '../config.js';

export interface AgentMapPoint {
  userId: string;
  username: string;
  displayName: string | null;
  areaLabel: string | null;
  available: boolean | null;
  account: { deleted: boolean; suspended: boolean; banned: boolean };
  verdict: Verdict;
  headline: string;
  lat: number | null;
  lng: number | null;
}

export interface AgentMapRow {
  user_id: string;
  username: string;
  stellar_address: string | null;
  provider_status: string;
  merchant_available: boolean | null;
  is_suspended: boolean | null;
  is_banned: boolean | null;
  deleted_at: string | Date | null;
  area_label: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  kyc_provider: string | null;
  effective_kyc_level: string | number | null;
  terms_confirmed_at: string | Date | null;
}

/**
 * Agentes = quien entro a la Red alguna vez (no `not_enrolled`). Solo lectura.
 * $1 = entorno de Didit, $2 = desde cuando cuenta una aprobacion
 * (`agentMapParams`). Una cuenta borrada no lee sus sesiones.
 */
export const AGENT_MAP_SQL = `
  SELECT u.id AS user_id, u.username, u.stellar_address, u.provider_status,
         u.merchant_available, u.is_suspended, u.is_banned, u.deleted_at,
         mc.area_label, mc.latitude, mc.longitude, mc.terms_confirmed_at, u.kyc_provider,
         CASE WHEN u.deleted_at IS NOT NULL THEN 0 ELSE
           COALESCE((SELECT MAX(s.requested_level) FROM kyc_didit_sessions s
                      WHERE s.user_id = u.id AND s.environment = $1
                        AND s.status = 'approved' AND s.approved_at > $2), 0)
         END AS effective_kyc_level
    FROM users u
    LEFT JOIN merchant_configs mc ON mc.user_id = u.id
   WHERE u.provider_status <> 'not_enrolled'
   ORDER BY u.username ASC`;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Parametros de AGENT_MAP_SQL, con el mismo vencimiento que `getEffectiveKyc`. */
export function agentMapParams(now = new Date()): [string, string] {
  return [currentDiditEnvironment(), new Date(now.getTime() - config.kycLevelExpiryDays * DAY_MS).toISOString()];
}

/** Estado de cuenta y alta con el que se juzga a un agente (lista, mapa y detalle). */
export function agentAccountState(row: AgentMapRow): AgentAccountState {
  return {
    deleted: row.deleted_at !== null,
    suspended: !!row.is_suspended,
    banned: !!row.is_banned,
    providerStatus: row.provider_status,
    enrollment: {
      effectiveKycLevel: Number(row.effective_kyc_level) || 0,
      kycProvider: row.kyc_provider ?? null,
      hasLocation: row.latitude !== null && row.latitude !== undefined
        && row.longitude !== null && row.longitude !== undefined,
      termsConfirmed: !!row.terms_confirmed_at,
    },
  };
}

export function roundCoord(v: string | number | null): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

export function toAgentMapPoint(row: AgentMapRow, verdict: Verdict, headline: string): AgentMapPoint {
  const lat = roundCoord(row.latitude);
  const lng = roundCoord(row.longitude);
  const located = lat !== null && lng !== null;
  return {
    userId: row.user_id,
    username: row.username,
    displayName: null, // users no tiene nombre visible propio
    areaLabel: row.area_label ?? null,
    available: row.merchant_available ?? null,
    account: { deleted: row.deleted_at !== null, suspended: !!row.is_suspended, banned: !!row.is_banned },
    verdict,
    headline,
    lat: located ? lat : null,
    lng: located ? lng : null,
  };
}

export interface ListAgentMapDeps {
  network: Network;
  asset: { code: string; issuer: string | null };
  query: (sql: string, params: unknown[]) => Promise<AgentMapRow[]>;
  readHorizon?: (network: Network, address: string) => Promise<HorizonAccount | null | 'error'>;
  now?: () => Date;
  /** Lecturas de Horizon en paralelo; bajo porque la tarea tiene 0.25 vCPU. */
  concurrency?: number;
  /**
   * Tiempo total para leer Horizon. Al vencer, los agentes que faltan quedan
   * «No verificable» en vez de alargar la respuesta: con Horizon colgado cada
   * lectura tarda 5 s y el mapa crecia linealmente con los agentes.
   */
  deadlineMs?: number;
}

export const MAP_DEADLINE_MS = 8_000;

export async function listAgentMap(deps: ListAgentMapDeps): Promise<AgentMapPoint[]> {
  const readHorizon = deps.readHorizon ?? ((n, a) => readHorizonAccount(n, a));
  const now = deps.now ?? (() => new Date());
  const concurrency = Math.max(1, deps.concurrency ?? 4);
  const rows = await deps.query(AGENT_MAP_SQL, agentMapParams(now()));
  const deadline = Date.now() + (deps.deadlineMs ?? MAP_DEADLINE_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'error'>((res) => {
    timer = setTimeout(() => res('error'), Math.max(0, deadline - Date.now()));
  });
  const readBounded = (address: string): Promise<HorizonAccount | null | 'error'> =>
    Date.now() >= deadline ? Promise.resolve('error') : Promise.race([readHorizon(deps.network, address), expired]);

  const out: AgentMapPoint[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i += concurrency) {
    await Promise.all(rows.slice(i, i + concurrency).map(async (row, j) => {
      const horizon = row.stellar_address ? await readBounded(row.stellar_address) : null;
      const r = evaluateAgentReadiness({
        network: deps.network,
        asset: deps.asset,
        account: agentAccountState(row),
        horizon,
        checkedAt: now(),
      });
      out[i + j] = toAgentMapPoint(row, r.verdict, r.headline);
    }));
  }
  clearTimeout(timer);
  return out;
}
