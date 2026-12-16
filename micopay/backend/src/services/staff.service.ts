/**
 * A3 · Alta y baja de operadores de la consola (`staff_members`).
 *
 * LO QUE ESTO ES, Y LO QUE NO
 * - Es: la única puerta para crear o dar de baja un operador. En el MVP no hay
 *   pantalla de equipo; se usa desde `scripts/staff-members.ts`, que pasa por
 *   revisión de código como cualquier otro cambio.
 * - Cada cambio se guarda JUNTO con su evento de actividad en
 *   `platform_risk_events`, en la misma transacción (A1). Si el evento no se
 *   puede escribir, el cambio tampoco: no puede existir un operador nuevo, o
 *   uno dado de baja, sin rastro de quién lo hizo.
 * - Dar de baja es `status = 'disabled'`, nunca un DELETE. La tabla además
 *   rechaza el DELETE con un trigger.
 * - El alta puede ser solo con el correo: el operador queda pendiente
 *   (`subject` NULL) y su primer acceso lo vincula (`linkPendingStaff`).
 * - No es: autenticación. Validar el token de Cloudflare Access contra esta
 *   tabla es A4.
 */
import { withTransaction, type TxClient } from "../db/schema.js";
import { AppError } from "../utils/errors.js";
import { recordActivity as recordConsoleActivity } from "./consoleActivity.service.js";

export type StaffStatus = "active" | "disabled";

export interface StaffMember {
  id: string;
  issuer: string;
  /** NULL: dado de alta por correo, pendiente de su primer acceso. */
  subject: string | null;
  name: string;
  email: string;
  status: StaffStatus;
  created_at: Date;
  updated_at: Date;
  disabled_at: Date | null;
}

export interface AddStaffInput {
  issuer: string;
  /**
   * Sin él, el operador queda pendiente: su `subject` se guarda en su primer
   * acceso a la consola, si el correo del token de Access coincide
   * (routes/adminConsole.ts).
   */
  subject?: string | null;
  name: string;
  email: string;
  /** Quién pidió el cambio. Queda en el evento de actividad. */
  requestedBy: string;
}

export interface DisableStaffInput {
  email: string;
  requestedBy: string;
}

export const STAFF_ADDED = "staff.added";
export const STAFF_DISABLED = "staff.disabled";
export const STAFF_LINKED = "staff.linked";

const COLUMNS =
  "id, issuer, subject, name, email, status, created_at, updated_at, disabled_at";

function invalid(field: string, why: string): AppError {
  return new AppError(
    "STAFF_INVALID_INPUT",
    `Dato inválido en ${field}: ${why}`,
    `staff ${field}: ${why}`,
    400,
  );
}

function required(field: string, value: string | undefined): string {
  const v = (value ?? "").trim();
  if (!v) throw invalid(field, "es obligatorio");
  return v;
}

function normalizeEmail(raw: string | undefined): string {
  const email = required("email", raw).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid("email", "no es un correo");
  return email;
}

function normalizeIssuer(raw: string | undefined): string {
  const issuer = required("issuer", raw);
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    throw invalid("issuer", "no es una URL");
  }
  // El emisor de Cloudflare Access es siempre https. Un http aquí es un error
  // de dedo que después haría que ningún token coincida.
  if (url.protocol !== "https:") throw invalid("issuer", "tiene que ser https");
  // Sin la diagonal final: el claim `iss` no la trae y la comparación es exacta.
  return issuer.replace(/\/+$/, "");
}

export async function addStaffMember(input: AddStaffInput): Promise<StaffMember> {
  const issuer = normalizeIssuer(input.issuer);
  // Ausente = pendiente de vincular. Presente pero vacío es un error de dedo.
  const subject = input.subject == null ? null : required("subject", input.subject);
  const name = required("name", input.name);
  const email = normalizeEmail(input.email);
  const requestedBy = required("requestedBy", input.requestedBy);

  return withTransaction(async (tx) => {
    const existing = await tx.getOne<StaffMember>(
      `SELECT ${COLUMNS} FROM staff_members
        WHERE (issuer = $1 AND subject = $2) OR lower(email) = $3
        LIMIT 1`,
      [issuer, subject, email],
    );
    if (existing) {
      // Reactivar a alguien dado de baja no es parte del MVP: se rechaza en
      // vez de crear un segundo registro de la misma persona.
      throw new AppError(
        "STAFF_ALREADY_EXISTS",
        existing.status === "disabled"
          ? "Ese operador existe y está dado de baja. Reactivarlo no está disponible."
          : "Ese operador ya existe.",
        `staff_members ${existing.id} ya tiene esa identidad o ese correo`,
        409,
      );
    }

    const member = await tx.getOne<StaffMember>(
      `INSERT INTO staff_members (issuer, subject, name, email)
       VALUES ($1, $2, $3, $4)
       RETURNING ${COLUMNS}`,
      [issuer, subject, name, email],
    );
    await recordActivity(tx, STAFF_ADDED, member!, requestedBy);
    return member!;
  });
}

export async function disableStaffMember(input: DisableStaffInput): Promise<StaffMember> {
  const email = normalizeEmail(input.email);
  const requestedBy = required("requestedBy", input.requestedBy);

  return withTransaction(async (tx) => {
    // FOR UPDATE: dos bajas simultáneas de la misma persona no dejan dos eventos.
    const current = await tx.getOne<StaffMember>(
      `SELECT ${COLUMNS} FROM staff_members WHERE lower(email) = $1 FOR UPDATE`,
      [email],
    );
    if (!current) {
      throw new AppError(
        "STAFF_NOT_FOUND",
        "No hay ningún operador con ese correo.",
        `staff_members sin ${email}`,
        404,
      );
    }
    if (current.status === "disabled") {
      throw new AppError(
        "STAFF_ALREADY_DISABLED",
        "Ese operador ya estaba dado de baja.",
        `staff_members ${current.id} ya está disabled`,
        409,
      );
    }

    const member = await tx.getOne<StaffMember>(
      `UPDATE staff_members
          SET status = 'disabled', disabled_at = NOW(), updated_at = NOW()
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [current.id],
    );
    await recordActivity(tx, STAFF_DISABLED, member!, requestedBy);
    return member!;
  });
}

/**
 * Primer acceso de un operador dado de alta solo con su correo: guarda el
 * `subject` del token de Access y deja el evento en la actividad del equipo,
 * en la misma transacción (`consoleWrite`).
 *
 * El correo ya lo validó Cloudflare al emitir el token. La función de la base
 * solo vincula operadores activos, pendientes y del mismo emisor: un correo
 * que ya tiene `subject` nunca se reasigna. Devuelve null si no hubo vínculo.
 */
export async function linkPendingStaff(
  tx: TxClient,
  identity: { issuer: string; subject: string; email: string },
): Promise<StaffMember | null> {
  const member = await tx.getOne<StaffMember>(
    `SELECT ${COLUMNS} FROM console_link_staff($1, $2, $3)`,
    [identity.issuer, identity.subject, identity.email],
  );
  if (member) await recordConsoleActivity(tx, member, { action: STAFF_LINKED });
  return member;
}

async function recordActivity(
  tx: { execute(text: string, params?: any[]): Promise<unknown> },
  action: string,
  member: StaffMember,
  requestedBy: string,
) {
  // actor_user_id es NULL: quien corre el script no es un usuario de la app.
  // El tipo de actor (staff / system / user) llega con A7; mientras, el
  // evento dice de dónde vino y quién lo pidió.
  await tx.execute(
    `INSERT INTO platform_risk_events (action, actor_user_id, entity_type, entity_id, details)
     VALUES ($1, NULL, 'staff_member', $2, $3)`,
    [
      action,
      member.id,
      {
        via: "script",
        requestedBy,
        name: member.name,
        email: member.email,
        issuer: member.issuer,
        subject: member.subject,
        status: member.status,
      },
    ],
  );
}
