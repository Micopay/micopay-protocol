/**
 * B5 y A10 · Casos de la consola: la lista «Por atender», tomar y cerrar
 * (Micopay/micopay-admin#15 y #11).
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - Los casos se derivan al consultarlos, como acordaron Raúl y José en #11:
 *   | kind          | fuente                                                         | id                     |
 *   | discrepancy   | trades.chain_review_reason no nulo                             | discrepancy:<trade_id> |
 *   | dispute       | trade_disputes abierta                                         | dispute:<dispute_id>   |
 *   | claim         | trade_cash_claims abierto                                      | claim:<trade_id>       |
 *   | cash_report   | constancia de efectivo en una operación con lock sin terminar  | cash_report:<trade_id> |
 *   La constancia es la misma regla que `hasCashConfirmation`: entrega
 *   escaneada o, en un depósito, el reveal pedido.
 * - `support_cases` solo guarda lo que agrega soporte. Sin fila = sin tomar.
 *   Un caso tomado sigue en la lista hasta cerrarse, aunque su fuente se haya
 *   resuelto sola. Una discrepancia cerrada que la conciliación vuelve a marcar
 *   después del cierre aparece otra vez sin tomar, y tomarla reabre la fila.
 * - Tomar y cerrar solo escriben `support_cases` y su evento de actividad, en
 *   una transacción. Nunca tocan la operación, sus fuentes ni los fondos.
 * - Ninguna lista cruza redes: la red es la de la operación.
 */
import type { TxClient } from '../db/schema.js';
import type { AdminNetwork, Reader } from './adminTrades.service.js';
import { recordActivity } from './consoleActivity.service.js';
import { canCloseCase, caseId, parseCaseId, type CaseKind } from './supportCases.rules.js';
import type { StaffMember } from './staff.service.js';

export type CaseStatus = 'open' | 'in_progress' | 'closed';
export type CloseReason = 'resolved_with_person' | 'resolved_on_chain' | 'not_applicable';
export const CLOSE_REASONS: readonly CloseReason[] = ['resolved_with_person', 'resolved_on_chain', 'not_applicable'];
export const CASE_STATUSES: readonly CaseStatus[] = ['open', 'in_progress', 'closed'];
export const CLOSE_NOTE_MAX = 2000;
/** Pocos casos: una sola página. */
export const CASES_MAX = 50;

export interface CaseItem {
  id: string;
  kind: CaseKind;
  network: AdminNetwork | null;
  tradeId: string;
  user: { id: string; username: string };
  summary: string;
  since: string;
  status: CaseStatus;
  assignee: { id: string; name: string } | null;
  closedReason: CloseReason | null;
  canClose: boolean;
}

export class CaseConflict extends Error {
  constructor(public readonly userMessage: string) {
    super(userMessage);
  }
}

// La persona del caso: quien abrió la disputa o el reclamo; si no, el cliente.
const CLIENT = 'CASE WHEN t.provider_id = t.seller_id THEN t.buyer_id ELSE t.seller_id END';

/** Los casos que existen hoy por sus fuentes, con la red de su operación. */
const DERIVED = `
  SELECT 'discrepancy'::text AS kind, t.id::text AS source_id, t.id AS trade_id, t.network::text AS network,
         ${CLIENT} AS user_id, COALESCE(t.chain_review_at, t.created_at) AS since,
         'MicoPay y Stellar no coinciden: ' || t.chain_review_reason AS summary
    FROM trades t WHERE t.chain_review_reason IS NOT NULL
  UNION ALL
  SELECT 'dispute', d.id::text, t.id, t.network::text, d.opener_id, d.created_at, 'Disputa abierta'
    FROM trade_disputes d JOIN trades t ON t.id = d.trade_id WHERE d.status = 'open'
  UNION ALL
  SELECT 'claim', t.id::text, t.id, t.network::text, cc.claimant_id, cc.created_at,
         'Reclamo: pagó en efectivo y no le confirmaron'
    FROM trade_cash_claims cc JOIN trades t ON t.id = cc.trade_id WHERE cc.status = 'open'
  UNION ALL
  SELECT 'cash_report', t.id::text, t.id, t.network::text, ${CLIENT},
         COALESCE(h.confirmed_at, t.reveal_requested_at, t.created_at),
         'Efectivo entregado; el reembolso automático no aplica'
    FROM trades t LEFT JOIN trade_cash_handoffs h ON h.trade_id = t.id
   WHERE t.lock_tx_hash IS NOT NULL AND t.release_tx_hash IS NULL
     AND t.status IN ('locked', 'revealing')
     AND (h.trade_id IS NOT NULL OR (t.flow = 'deposit' AND t.reveal_requested_at IS NOT NULL))`;

/** Derivados unidos al registro de soporte, con su estado vigente. */
const CASES = `
  WITH derived AS (${DERIVED}),
  joined AS (
    SELECT COALESCE(d.kind, sc.kind) AS kind,
           COALESCE(d.source_id, sc.source_id) AS source_id,
           COALESCE(d.trade_id, sc.trade_id) AS trade_id,
           COALESCE(d.network, sc.network::text) AS network,
           d.user_id, d.since, d.summary,
           sc.status AS sc_status, sc.closed_at, sc.taken_at, sc.close_reason, sc.created_at AS sc_created_at,
           sc.assignee_staff_id,
           -- Cerrado, pero la fuente volvió a aparecer después: otra vez sin tomar.
           (sc.status = 'closed' AND d.since IS NOT NULL AND d.since > sc.closed_at) AS reopened
      FROM derived d
      FULL JOIN support_cases sc ON sc.kind = d.kind AND sc.source_id = d.source_id
  )
  SELECT j.kind, j.source_id, j.trade_id, j.network, j.summary, j.close_reason,
         CASE WHEN j.sc_status IS NULL OR j.reopened THEN 'open' ELSE j.sc_status END AS status,
         COALESCE(j.since, j.taken_at, j.sc_created_at) AS since,
         t.chain_review_reason,
         COALESCE(j.user_id, ${CLIENT}) AS user_id,
         COALESCE(u.username, u.deleted_username) AS username,
         s.id AS assignee_id, s.name AS assignee_name
    FROM joined j
    JOIN trades t ON t.id = j.trade_id
    JOIN users u ON u.id = COALESCE(j.user_id, ${CLIENT})
    LEFT JOIN staff_members s ON s.id = j.assignee_staff_id AND NOT j.reopened`;

const SUMMARY_BY_KIND: Record<CaseKind, string> = {
  discrepancy: 'MicoPay y Stellar no coincidían',
  dispute: 'Disputa',
  claim: 'Reclamo de efectivo',
  cash_report: 'Efectivo entregado',
};

function toCase(r: any): CaseItem {
  const kind = r.kind as CaseKind;
  const status = r.status as CaseStatus;
  return {
    id: caseId(kind, r.source_id),
    kind,
    network: r.network === 'public' || r.network === 'testnet' ? r.network : null,
    tradeId: r.trade_id,
    user: { id: r.user_id, username: r.username ?? '' },
    // Un caso cuya fuente ya se resolvió sola no tiene resumen vigente.
    summary: r.summary ?? SUMMARY_BY_KIND[kind],
    since: new Date(r.since).toISOString(),
    status,
    assignee: status === 'open' || !r.assignee_id ? null : { id: r.assignee_id, name: r.assignee_name },
    closedReason: status === 'closed' ? r.close_reason : null,
    canClose: status !== 'closed' && canCloseCase(kind, { chainReviewReason: r.chain_review_reason }),
  };
}

export async function listCases(
  db: Reader,
  opts: { network: AdminNetwork; kind?: CaseKind | null; status?: CaseStatus | null },
): Promise<{ items: CaseItem[]; nextCursor: null }> {
  const params: any[] = [opts.network];
  const where = ['c.network = $1'];
  if (opts.kind) {
    params.push(opts.kind);
    where.push(`c.kind = $${params.length}`);
  }
  if (opts.status) {
    params.push(opts.status);
    where.push(`c.status = $${params.length}`);
  } else {
    where.push(`c.status <> 'closed'`);
  }
  params.push(CASES_MAX);
  const rows = await db.getMany(
    `SELECT * FROM (${CASES}) c WHERE ${where.join(' AND ')} ORDER BY c.since DESC, c.source_id LIMIT $${params.length}`,
    params,
  );
  return { items: rows.map(toCase), nextCursor: null };
}

export async function getCase(db: Reader, id: string): Promise<CaseItem | null> {
  const parsed = parseCaseId(id);
  if (!parsed) return null;
  const row = await db.getOne(`SELECT * FROM (${CASES}) c WHERE c.kind = $1 AND c.source_id = $2`, [
    parsed.kind,
    parsed.sourceId,
  ]);
  return row ? toCase(row) : null;
}

/**
 * Toma un caso. Si dos operadores lo toman a la vez, queda uno solo. Un caso
 * ya en atención se puede reasignar a quien lo pide; uno cerrado no, salvo que
 * su fuente haya vuelto a aparecer (entonces se reabre).
 */
export async function takeCase(tx: TxClient, staff: StaffMember, current: CaseItem): Promise<void> {
  const { kind, sourceId } = parseCaseId(current.id)!;
  if (current.status === 'closed') throw new CaseConflict('El caso ya está cerrado.');
  if (!current.network) throw new CaseConflict('La operación no tiene red verificada.');
  const row = await tx.getOne(
    `INSERT INTO support_cases (kind, source_id, trade_id, network, status, assignee_staff_id, taken_at)
     VALUES ($1, $2, $3, $4, 'in_progress', $5, NOW())
     ON CONFLICT (kind, source_id) DO UPDATE
        SET status = 'in_progress', assignee_staff_id = EXCLUDED.assignee_staff_id, taken_at = NOW(),
            closed_by_staff_id = NULL, closed_at = NULL, close_reason = NULL, close_note = NULL,
            updated_at = NOW()
      -- Solo reabre lo que está en la lista: uno cerrado que nadie volvió a marcar no.
      WHERE support_cases.status = 'in_progress' OR $6
     RETURNING id`,
    [kind, sourceId, current.tradeId, current.network, staff.id, current.status === 'open'],
  );
  if (!row) throw new CaseConflict('El caso ya está cerrado.');
  await recordActivity(tx, staff, {
    action: 'case.taken',
    entity: { type: 'case', id: current.id },
    userId: current.user.id,
    network: current.network,
  });
}

/** Cierra un caso en atención, con motivo y nota. */
export async function closeCase(
  tx: TxClient,
  staff: StaffMember,
  current: CaseItem,
  reason: CloseReason,
  note: string,
): Promise<void> {
  const { kind, sourceId } = parseCaseId(current.id)!;
  if (current.status !== 'in_progress') {
    throw new CaseConflict(current.status === 'closed' ? 'El caso ya está cerrado.' : 'Primero toma el caso.');
  }
  if (!current.canClose) throw new CaseConflict('Todavía no se puede cerrar: MicoPay y Stellar siguen sin coincidir.');
  const row = await tx.getOne(
    `UPDATE support_cases
        SET status = 'closed', closed_by_staff_id = $3, closed_at = NOW(), close_reason = $4, close_note = $5,
            updated_at = NOW()
      WHERE kind = $1 AND source_id = $2 AND status = 'in_progress'
      RETURNING id`,
    [kind, sourceId, staff.id, reason, note],
  );
  if (!row) throw new CaseConflict('El caso cambió mientras lo cerrabas. Vuelve a abrirlo.');
  await recordActivity(tx, staff, {
    action: 'case.closed',
    entity: { type: 'case', id: current.id },
    userId: current.user.id,
    network: current.network,
    detail: CLOSE_LABEL[reason],
  });
}

const CLOSE_LABEL: Record<CloseReason, string> = {
  resolved_with_person: 'Resuelto con la persona',
  resolved_on_chain: 'Resuelto en la cadena',
  not_applicable: 'No aplica',
};
