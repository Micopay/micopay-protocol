/**
 * A6 y A7 · Notas internas y actividad del equipo en la consola
 * (Micopay/micopay-admin#7 y #8).
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - Cada acción de un operador deja su fila en `staff_activity`, en la misma
 *   transacción que la escritura que la causa (`consoleWrite`): no puede
 *   existir una nota sin su evento.
 * - Las lecturas sensibles también dejan evento (plan de la consola §7.6):
 *   abrir una ficha, abrir una operación y buscar. Si el evento no se puede
 *   guardar, la lectura no se entrega.
 * - De una búsqueda se guarda el tipo y cuántos resultados hubo, nunca el texto
 *   buscado (puede ser un teléfono).
 * - Las notas solo se agregan; la base rechaza editarlas o borrarlas.
 * - No es: la actividad del sistema o de la app (`platform_risk_events`). La
 *   lista de Actividad muestra al equipo.
 */
import type { TxClient } from '../db/schema.js';
import { decodeCursor, encodeCursor, PAGE_MAX, type AdminNetwork, type Reader } from './adminTrades.service.js';
import type { StaffMember } from './staff.service.js';

export const NOTE_MAX = 2000;

export interface Note {
  id: string;
  userId: string;
  author: { id: string; name: string };
  text: string;
  createdAt: string;
}

export interface ActivityEntry {
  id: string;
  actor: { type: 'staff' | 'system' | 'user'; name: string };
  action: string;
  entity: { type: 'user' | 'trade' | 'case' | null; id: string | null; label: string | null };
  detail: string | null;
  at: string;
}

export interface ActivityInput {
  action: string;
  entity?: { type: 'user' | 'trade' | 'case'; id: string } | null;
  /** La persona de la que trata, para la actividad de su ficha. */
  userId?: string | null;
  network?: AdminNetwork | null;
  /** Texto corto para el operador; nunca datos personales. */
  detail?: string | null;
}

type Writer = Pick<TxClient, 'execute'>;

export async function recordActivity(tx: Writer, staff: Pick<StaffMember, 'id'>, input: ActivityInput) {
  await tx.execute(
    `INSERT INTO staff_activity (staff_id, action, entity_type, entity_id, user_id, network, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      staff.id,
      input.action,
      input.entity?.type ?? null,
      input.entity?.id ?? null,
      input.userId ?? null,
      input.network ?? null,
      input.detail ? { text: input.detail } : {},
    ],
  );
}

const iso = (d: Date | string) => new Date(d).toISOString();

const NOTE_SELECT = `
  SELECT n.id, n.user_id, n.body, n.created_at, s.id AS author_id, s.name AS author_name
    FROM user_admin_notes n JOIN staff_members s ON s.id = n.author_staff_id`;

function toNote(r: any): Note {
  return {
    id: r.id,
    userId: r.user_id,
    author: { id: r.author_id, name: r.author_name },
    text: r.body,
    createdAt: iso(r.created_at),
  };
}

/** Las notas de una persona, más recientes primero. */
export async function listNotes(db: Reader, userId: string): Promise<Note[]> {
  const rows = await db.getMany(`${NOTE_SELECT} WHERE n.user_id = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT 200`, [userId]);
  return rows.map(toNote);
}

/** Agrega una nota y su evento `note.created`, juntos. */
export async function addNote(tx: TxClient, staff: StaffMember, userId: string, text: string): Promise<Note> {
  const row = await tx.getOne<{ id: string; created_at: Date }>(
    `INSERT INTO user_admin_notes (user_id, author_staff_id, body) VALUES ($1, $2, $3) RETURNING id, created_at`,
    [userId, staff.id, text],
  );
  await recordActivity(tx, staff, { action: 'note.created', entity: { type: 'user', id: userId }, userId });
  return { id: row!.id, userId, author: { id: staff.id, name: staff.name }, text, createdAt: iso(row!.created_at) };
}

/** Actividad del equipo, más reciente primero; de una persona si se pide. */
export async function listActivity(
  db: Reader,
  opts: { userId?: string | null; cursor?: string | null },
): Promise<{ items: ActivityEntry[]; nextCursor: string | null }> {
  const params: any[] = [];
  const where: string[] = [];
  if (opts.userId) {
    params.push(opts.userId);
    where.push(`a.user_id = $${params.length}`);
  }
  const after = decodeCursor(opts.cursor);
  if (after) {
    params.push(after.createdAt, after.id);
    where.push(`(a.created_at, a.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  params.push(PAGE_MAX + 1);
  const rows = await db.getMany(
    `SELECT a.id, a.action, a.entity_type, a.entity_id, a.detail, a.created_at,
            to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
            s.name AS staff_name,
            COALESCE(u.username, u.deleted_username) AS username
       FROM staff_activity a
       JOIN staff_members s ON s.id = a.staff_id
       LEFT JOIN users u ON a.entity_type = 'user' AND u.id::text = a.entity_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const page = rows.slice(0, PAGE_MAX);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({
      id: r.id,
      actor: { type: 'staff' as const, name: r.staff_name },
      action: r.action,
      entity: {
        type: r.entity_type,
        id: r.entity_id,
        label: r.entity_type === 'user' ? r.username ?? r.entity_id : r.entity_id,
      },
      detail: r.detail?.text ?? null,
      at: iso(r.created_at),
    })),
    nextCursor: rows.length > PAGE_MAX && last ? encodeCursor(last.cursor_at, last.id) : null,
  };
}
