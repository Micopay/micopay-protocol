/**
 * A5 · Personas en la consola de administración (Micopay/micopay-admin#6).
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - Es: las formas `UserSummary`, `UserDetail` y `SearchResult` del contrato
 *   (micopay-admin `src/api/types.ts`), leídas con SQL paginado por cursor,
 *   máximo 50 por página. Nunca se cargan tablas completas ni filas enteras de
 *   `users`: solo las columnas que la consola muestra.
 * - El KYC sale de las mismas funciones que usa la app (`getEffectiveKyc`,
 *   `getProviderReadiness`): la consola no puede decir algo distinto de lo que
 *   la app aplica.
 * - `merchant_configs` se lee con un LEFT JOIN. No se usa el GET de
 *   configuración de comerciante, que crea la fila si falta: abrir una ficha no
 *   puede escribir nada.
 * - Ninguna lista mezcla redes: las operaciones de una persona se piden por red
 *   (`listTrades`), y `attention` se cuenta por red.
 * - No es: el teléfono (A8), el nombre real de Didit (A9) ni el registro de
 *   consultas (A7). Mientras no existan, `phone` y `legalName` van en `null`.
 */
import { currentDiditEnvironment } from './didit.service.js';
import { getEffectiveKyc } from './kyc-gate.service.js';
import { getProviderReadiness } from './providerEnrollment.service.js';
import {
  ATTENTION,
  PAGE_MAX,
  decodeCursor,
  encodeCursor,
  findTradeSummary,
  type AdminNetwork,
  type Reader,
  type TradeSummary,
} from './adminTrades.service.js';

export type ProviderStatus = 'none' | 'pending' | 'active' | 'suspended';

export interface UserSummary {
  id: string;
  username: string;
  displayName: string | null;
  legalName: string | null;
  stellarAddress: string;
  phone: string | null;
  phoneOnFile: boolean;
  account: { deleted: boolean; suspended: boolean; banned: boolean };
  providerStatus: ProviderStatus;
  kycSummary: string;
  createdAt: string;
}

export interface UserDetail extends UserSummary {
  email: string | null;
  provider: {
    available: boolean | null;
    pausedUntil: string | null;
    areaLabel: string | null;
    pendingRequirements: string[];
  };
  kyc: {
    didit: { level: number | null; status: string | null; verifiedAt: string | null };
    etherfuse: { status: string | null; updatedAt: string | null };
  };
  tradeCount: number;
  attention: Record<AdminNetwork, number>;
}

export interface SearchResult {
  users: UserSummary[];
  trades: TradeSummary[];
}

/** Personas que devuelve una búsqueda: es para encontrar a alguien, no para listar. */
export const SEARCH_USERS_MAX = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STELLAR_ADDRESS = /^G[A-Z2-7]{55}$/i;

const PROVIDER_STATUS: Record<string, ProviderStatus> = {
  not_enrolled: 'none',
  pending_verification: 'pending',
  active: 'active',
  suspended: 'suspended',
};

/** Texto de cada requisito de alta de `getProviderReadiness`, como lo muestra la consola. */
const REQUIREMENT_LABEL: Record<string, string> = {
  kyc: 'Verificar identidad (Didit)',
  location: 'Indicar la zona donde entrega o recibe efectivo',
  limits: 'Aceptar términos de agente',
};

const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : new Date(d).toISOString();

// Una cuenta borrada conserva su username, dirección y huella en `deleted_*`:
// el equipo tiene que poder encontrarla y saber quién era.
const USERNAME = 'COALESCE(u.username, u.deleted_username)';
const ADDRESS = 'COALESCE(u.stellar_address, u.deleted_stellar_address)';
const CREATED = "COALESCE(u.created_at, 'epoch'::timestamptz)";

const SUMMARY_COLUMNS = `
  u.id, ${USERNAME} AS username, ${ADDRESS} AS stellar_address,
  (u.phone_hash IS NOT NULL OR u.deleted_phone_hash IS NOT NULL) AS phone_on_file,
  u.deleted_at, u.is_suspended, u.is_banned, u.provider_status,
  u.etherfuse_kyc_status, u.etherfuse_kyc_updated_at, u.created_at,
  to_char(${CREATED} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_cursor`;

interface SummaryRow {
  id: string;
  username: string | null;
  stellar_address: string | null;
  phone_on_file: boolean;
  deleted_at: Date | null;
  is_suspended: boolean;
  is_banned: boolean;
  provider_status: string;
  etherfuse_kyc_status: string | null;
  etherfuse_kyc_updated_at: Date | null;
  created_at: Date | null;
  created_cursor: string;
}

function etherfuseStatus(raw: string | null): string | null {
  return !raw || raw === 'not_started' ? null : raw;
}

export function kycSummaryText(diditLevel: number, etherfuse: string | null): string {
  const parts: string[] = [];
  if (diditLevel > 0) parts.push(`Didit nivel ${diditLevel}`);
  if (etherfuse === 'approved') parts.push('Etherfuse aprobado');
  return parts.length ? parts.join(' · ') : 'Sin verificar';
}

async function toSummary(db: Reader, r: SummaryRow): Promise<UserSummary> {
  const kyc = await getEffectiveKyc(r.id, db);
  return {
    id: r.id,
    username: r.username ?? '',
    // users no guarda un nombre de negocio (ver el PR de A5).
    displayName: null,
    legalName: null, // A9
    stellarAddress: r.stellar_address ?? '',
    phone: null, // MicoPay solo guarda la huella del teléfono; A8 busca por ella.
    phoneOnFile: !!r.phone_on_file,
    account: { deleted: r.deleted_at !== null, suspended: !!r.is_suspended, banned: !!r.is_banned },
    providerStatus: PROVIDER_STATUS[r.provider_status] ?? 'none',
    kycSummary: kycSummaryText(kyc.level, etherfuseStatus(r.etherfuse_kyc_status)),
    createdAt: iso(r.created_at ?? new Date(0))!,
  };
}

// En serie: el lector puede ser un solo cliente (transacción), que no admite
// consultas en paralelo. Son a lo más 50 filas.
async function toSummaries(db: Reader, rows: SummaryRow[]): Promise<UserSummary[]> {
  const out: UserSummary[] = [];
  for (const r of rows) out.push(await toSummary(db, r));
  return out;
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Condición de búsqueda de personas: ID exacto, dirección Stellar exacta o
 * parte del username. El nombre del negocio no existe todavía en `users`.
 */
function userQueryClause(q: string, params: any[]): string {
  const s = q.trim();
  if (UUID.test(s)) {
    params.push(s);
    return `u.id = $${params.length}::uuid`;
  }
  if (STELLAR_ADDRESS.test(s)) {
    params.push(s.toUpperCase());
    return `upper(${ADDRESS}) = $${params.length}`;
  }
  params.push(`%${escapeLike(s.toLowerCase())}%`);
  return `lower(${USERNAME}) LIKE $${params.length} ESCAPE '\\'`;
}

export async function listUsers(
  db: Reader,
  opts: { q?: string | null; cursor?: string | null; limit?: number },
): Promise<{ items: UserSummary[]; nextCursor: string | null }> {
  const asked = Number.isFinite(opts.limit) ? Math.floor(opts.limit!) : PAGE_MAX;
  const limit = Math.min(Math.max(asked, 1), PAGE_MAX);
  const params: any[] = [];
  const where: string[] = [];
  if (opts.q && opts.q.trim()) where.push(userQueryClause(opts.q, params));
  const after = decodeCursor(opts.cursor);
  if (after) {
    params.push(after.createdAt, after.id);
    where.push(`(${CREATED}, u.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(limit + 1);
  const rows = await db.getMany<SummaryRow>(
    `SELECT ${SUMMARY_COLUMNS} FROM users u
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${CREATED} DESC, u.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: await toSummaries(db, page),
    nextCursor: rows.length > limit && last ? encodeCursor(last.created_cursor, last.id) : null,
  };
}

export async function search(db: Reader, q: string): Promise<SearchResult> {
  const s = q.trim();
  if (!s) return { users: [], trades: [] };
  const { items } = await listUsers(db, { q: s, limit: SEARCH_USERS_MAX });
  const trade = UUID.test(s) ? await findTradeSummary(db, s) : null;
  return { users: items, trades: trade ? [trade] : [] };
}

/** Existe la persona (borrada o no). */
export async function userExists(db: Reader, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  return !!(await db.getOne('SELECT 1 FROM users WHERE id = $1', [id]));
}

export async function getUserDetail(db: Reader, id: string): Promise<UserDetail | null> {
  if (!UUID.test(id)) return null;
  const row = await db.getOne<SummaryRow & {
    email: string | null;
    merchant_available: boolean;
    area_label: string | null;
  }>(
    `SELECT ${SUMMARY_COLUMNS}, u.email, u.merchant_available, mc.area_label
       FROM users u
       LEFT JOIN merchant_configs mc ON mc.user_id = u.id
      WHERE u.id = $1`,
    [id],
  );
  if (!row) return null;

  const summary = await toSummary(db, row);
  const kyc = await getEffectiveKyc(id, db);
  const lastSession = await db.getOne<{ status: string }>(
    `SELECT status FROM kyc_didit_sessions
      WHERE user_id = $1 AND environment = $2
      ORDER BY created_at DESC LIMIT 1`,
    [id, currentDiditEnvironment()],
  );

  const isProvider = summary.providerStatus !== 'none';
  let pendingRequirements: string[] = [];
  // Solo un alta en curso tiene requisitos pendientes; una cuenta borrada no se da de alta.
  if (summary.providerStatus === 'pending' && !summary.account.deleted) {
    const readiness = await getProviderReadiness(id);
    pendingRequirements = readiness.items
      .filter((i) => !i.done)
      .map((i) => REQUIREMENT_LABEL[i.key] ?? i.key);
  }

  const count = await db.getOne<{ n: string }>(
    'SELECT COUNT(*)::text AS n FROM trades WHERE seller_id = $1 OR buyer_id = $1',
    [id],
  );
  const attentionRows = await db.getMany<{ network: string; n: string }>(
    `SELECT t.network, COUNT(*)::text AS n
       FROM trades t
      WHERE (t.seller_id = $1 OR t.buyer_id = $1)
        AND t.network IN ('public', 'testnet')
        AND ${ATTENTION}
      GROUP BY t.network`,
    [id],
  );
  const attention: Record<AdminNetwork, number> = { public: 0, testnet: 0 };
  for (const r of attentionRows) attention[r.network as AdminNetwork] = Number(r.n);

  return {
    ...summary,
    email: row.email ?? null,
    provider: {
      available: isProvider ? !!row.merchant_available : null,
      pausedUntil: null, // MicoPay no guarda una pausa con fecha de fin.
      areaLabel: isProvider ? row.area_label ?? null : null,
      pendingRequirements,
    },
    kyc: {
      didit: {
        level: lastSession || kyc.level > 0 ? kyc.level : null,
        status: lastSession?.status ?? null,
        verifiedAt: iso(kyc.verifiedAt),
      },
      etherfuse: {
        status: etherfuseStatus(row.etherfuse_kyc_status),
        updatedAt: iso(row.etherfuse_kyc_updated_at),
      },
    },
    tradeCount: Number(count?.n ?? 0),
    attention,
  };
}
